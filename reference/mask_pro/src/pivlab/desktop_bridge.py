"""File-based handoff between a browser session and its native Mask Pro window."""
from copy import deepcopy
import importlib.util
from pathlib import Path
import subprocess
import hashlib
import sys
from uuid import uuid4

from src.tecplot.task_store import atomic_json, read_json


class DesktopBridge:
    def __init__(self, store):
        self.store = Path(store).resolve()
        self.sessions = self.store / 'mask_pro' / 'desktop'
        self.processes = {}

    def prepare(self, root, selected, current_mat=''):
        from src.core.services import case_images, selected_paths
        root = str(Path(root).resolve())
        image = ''
        if selected:
            case, = selected_paths({'root': root, 'selected': selected}, first_only=True)
            candidate = next(case_images(case), None)
            if candidate is None:
                raise ValueError('所选工况没有可编辑的底图。')
            image = str(candidate)
        project = ''
        if current_mat and selected:
            mat = Path(current_mat)
            if not mat.is_absolute(): mat = Path(root) / mat
            candidate = mat.resolve().with_name('piv_mask_project.json')
            if candidate.is_file(): project = str(candidate)
        folder = self.sessions / uuid4().hex
        folder.mkdir(parents=True)
        atomic_json(folder / 'request.json', dict(session=folder.name, root=root,
                    selected=sorted(selected or []), image=image, project=project))
        return folder

    def start(self, root, selected, current_mat=''):
        if importlib.util.find_spec('PySide6') is None:
            raise ValueError('缺少桌面依赖，请重启启动器自动安装，或运行 python -m pip install -e ".[mask-pro]"。')
        folder = self.prepare(root, selected, current_mat)
        executable = Path(sys.executable)
        if sys.platform == 'win32' and executable.with_name('pythonw.exe').is_file():
            executable = executable.with_name('pythonw.exe')
        with (folder / 'desktop.log').open('wb') as log:
            process = subprocess.Popen([str(executable), '-B', '-m', 'src.pivlab.mask_desktop',
                                      '--session', str(folder)], cwd=Path(__file__).resolve().parents[2],
                                      stdout=log, stderr=subprocess.STDOUT)
        atomic_json(folder / 'process.json', dict(pid=process.pid))
        self.processes[str(folder)] = process
        return folder

    def finished(self, folder):
        return self.exit_code(folder) is not None

    def exit_code(self, folder):
        process = self.processes.get(str(folder))
        return process.poll() if process is not None else None

    def _folder(self, folder):
        folder = Path(folder).resolve()
        if folder.parent != self.sessions.resolve() or not (folder / 'request.json').is_file():
            raise ValueError('不是本工作站创建的桌面编辑会话。')
        return folder

    def read(self, folder):
        folder = self._folder(folder)
        path = folder / 'result.json'
        if not path.exists(): return None
        result = read_json(path)
        if (result.get('session') != folder.name or type(result.get('sequence')) is not int
                or result['sequence'] < 1):
            raise ValueError('桌面结果的会话或版本无效。')
        paths = {}
        for key in ('mat', 'project'):
            value = Path(result[key]).resolve()
            if not value.is_relative_to(folder / 'geometry') or not value.is_file():
                raise ValueError('桌面结果文件缺失或不属于本次会话。')
            paths[key] = str(value)
        if Path(paths['project']).parent != Path(paths['mat']).parent:
            raise ValueError('MAT 与工程文件不是同一次应用的结果。')
        from .mask_pro.project import load_project
        from .mask_pro.core import pivlab_roi
        import hdf5storage
        import h5py
        import numpy as np
        project = load_project(paths['project'])
        try:
            if not h5py.is_hdf5(paths['mat']):
                raise ValueError('桌面结果不是完整的 MATLAB v7.3 文件。')
            data = hdf5storage.loadmat(paths['mat'])
            rectangle = pivlab_roi(project)
            expected_roi = np.array([rectangle], dtype=float) if rectangle else np.empty((0, 0))
            if (not np.array_equal(data.get('roirect'), expected_roi)
                    or not np.array_equal(data.get('expected_image_size'), [[project.height, project.width]])
                    or 'masks_in_frame' not in data):
                raise ValueError('MAT 与可编辑工程的 ROI / 图像尺寸不一致。')
        except (OSError, TypeError, KeyError) as exc:
            raise ValueError(f'桌面生成的 MAT 无法读取：{exc}') from exc
        request = read_json(folder / 'request.json')
        expected = (Path(request['root'])/'00_config'/'roi_mask.mat').resolve()
        if Path(result['workflow_mat']).resolve() != expected or not expected.is_file():
            raise ValueError('工况配置 MAT 路径无效。')
        if hashlib.sha256(expected.read_bytes()).digest() != hashlib.sha256(Path(paths['mat']).read_bytes()).digest():
            raise ValueError('配置 MAT 已被更新，请采用最新应用结果。')
        preview_path = Path(result['preview']).resolve()
        if preview_path != Path(paths['mat']).with_name('preview.png') or not preview_path.is_file():
            raise ValueError('预览结果缺失。')
        return dict(result, **paths)

    def consume(self, folder, root, selected, last_sequence):
        result = self.read(folder)
        if result is None or result['sequence'] <= last_sequence: return None
        request = read_json(Path(folder) / 'request.json')
        if request['root'] != str(Path(root).resolve()) or request['selected'] != sorted(selected or []):
            raise ValueError('实验目录或工况已改变，桌面结果未自动应用；请下载结果后明确选择 MAT，或重新打开编辑器。')
        return result


def publish_project(project, folder):
    """Only publish a receipt after both immutable geometry files are complete."""
    from .mask_editor import Editor, apply_geometry
    from .mask_pro.imaging import load_image
    folder = Path(folder).resolve()
    request = read_json(folder / 'request.json')
    if request['session'] != folder.name:
        raise ValueError('编辑器会话无效。')
    if not request['selected']:
        raise ValueError('请先在工作站选择工况，再启动编辑器应用；当前窗口仍可手动导入和编辑图像。')
    mat, json_path = apply_geometry(Editor(load_image(project.image_path), deepcopy(project)), folder / 'geometry')
    from .mask_pro.project import save_project
    from .mask_editor import preview
    from src.tecplot.task_store import atomic_copy
    destination = Path(request['root']) / '00_config'
    destination.mkdir(parents=True, exist_ok=True)
    workflow_mat = destination / 'roi_mask.mat'
    workflow_project = destination / 'piv_mask_project.json'
    save_project(project, workflow_project)
    atomic_copy(mat, workflow_mat)
    preview_path = mat.with_name('preview.png')
    preview(Editor(load_image(project.image_path), deepcopy(project))).save(preview_path)
    previous = read_json(folder / 'result.json') if (folder / 'result.json').exists() else {}
    result = dict(session=folder.name, sequence=previous.get('sequence', 0) + 1,
                  mat=str(mat), project=str(json_path), workflow_mat=str(workflow_mat), preview=str(preview_path))
    atomic_json(folder / 'result.json', result)
    return result


def apply_result(result, store):
    """Persist geometry references while retaining every unrelated saved option."""
    store = Path(store).resolve()
    verified = DesktopBridge(store).read(Path(result['mat']).parents[2])
    if verified != result:
        raise ValueError('桌面结果已改变，请重新读取。')
    from src.core.services import SETTINGS_LOCK
    with SETTINGS_LOCK:
        path = store / 'settings.json'
        if path.exists(): settings = read_json(path)
        else:
            from src.core.services import defaults
            settings = defaults()
        settings.setdefault('piv', {}).update(roiSource='session', roiMaskSession=result['workflow_mat'], maskSourceFrame=1)
        atomic_json(path, settings)
