"""Validated, portable JSON projects and staged mask export."""
from dataclasses import asdict
from datetime import datetime
import json
import os
from pathlib import Path
import shutil
import tempfile
from uuid import uuid4

import h5py
import hdf5storage
import numpy as np
from PIL import Image
from shapely import box, get_parts, union_all

from . import __version__
from .core import Project, Polygon, SEMANTICS, pivlab_roi, validate_project, rasterize

VERSION=5
EXPORT_NAMES=("pivlab_mask.tif","pivlab_mask.png","valid_region.png",
              "piv_mask_project.json","piv_mask.mat","README.txt")


class ExportRecoveryError(OSError):
    """An exceptional rollback failure; retain the staging directory for recovery."""


def _protect_inputs(project: Project, destinations) -> None:
    sources=[Path(p).resolve() for p in (project.image_path,project.validation_path) if p]
    for destination in destinations:
        if any(destination==source or (destination.exists() and source.exists() and os.path.samefile(destination,source))
               for source in sources):
            raise ValueError("输出文件会覆盖原图，请选择其他目录。")


def _publish(directory: Path, stage: Path) -> None:
    backup=stage/'previous'
    backup.mkdir()
    for name in EXPORT_NAMES:
        if (directory/name).exists():
            shutil.copy2(directory/name,backup/name)
    installed=[]
    try:
        for name in EXPORT_NAMES:
            os.replace(stage/name,directory/name)
            installed.append(name)
    except OSError as error:
        failures=[]
        for name in reversed(installed):
            try:
                if (backup/name).exists():
                    os.replace(backup/name,directory/name)
                else:
                    (directory/name).unlink()
            except OSError as rollback_error:
                failures.append(f'{name}: {rollback_error}')
        if failures:
            raise ExportRecoveryError(f'导出失败且部分文件无法恢复，请勿使用此输出包。旧文件备份保留在 {backup}。'
                                      + '\n'.join(failures)) from error
        raise OSError(f'导出失败，已恢复原有输出包：{error}') from error


def _portable(path: str, folder: Path) -> str:
    if not path:
        return ""
    try:
        return os.path.relpath(Path(path).resolve(),folder)
    except ValueError:  # e.g. different Windows drives
        return str(Path(path).resolve())


def save_project(project: Project, path) -> None:
    validate_project(project)
    path=Path(path).resolve()
    _protect_inputs(project,[path])
    path.parent.mkdir(parents=True,exist_ok=True)
    data=asdict(project)
    data.update(version=VERSION,mask_semantics=SEMANTICS)
    for key in ('image_path','validation_path'):
        data[key]=_portable(data[key],path.parent)
    fd,tmp=tempfile.mkstemp(prefix='.piv-',suffix='.json',dir=path.parent)
    try:
        with os.fdopen(fd,'w',encoding='utf-8') as f:
            json.dump(data,f,ensure_ascii=False,indent=2,allow_nan=False)
            f.write('\n')
        os.replace(tmp,path)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def load_project(path) -> Project:
    path=Path(path).resolve()
    try:
        data=json.loads(path.read_text(encoding='utf-8-sig'))
        version=data['version']
        if type(version) is not int or version not in (1,2,3,4,VERSION):
            raise ValueError("不支持此工程版本。")
        if data['mask_semantics']!=SEMANTICS:
            raise ValueError("遮罩黑白语义与当前软件不一致。")
        polygons=[Polygon(p['kind'],[tuple(v) for v in p['points']],
                          p['fixed_vertices'] if version>=3 else []) for p in data['polygons']
                  if version>=5 or p['kind']!='keep']
        def image_path(key):
            value=data.get(key,'')
            if not isinstance(value,str):
                raise ValueError("图像路径必须为字符串。")
            return str((path.parent/value).resolve()) if value else ''
        roi = data.get('roi') if version >= 4 else None
        project=Project(data['width'],data['height'],image_path('image_path'),polygons,
                        data['safety_px'],image_path('validation_path'),data.get('sequence_note',''),
                        roi=tuple(roi) if roi is not None else None)
        validate_project(project)
        return project
    except (KeyError,TypeError,AttributeError,OverflowError) as e:
        raise ValueError(f"工程字段缺失或格式错误：{e}") from e


def _native_mask_records(mask: np.ndarray) -> np.ndarray:
    """Trace excluded pixel boundaries into PIVlab polygon records.

    PIVlab combines polygon coverage by parity, so export union boundaries
    and interior rings instead of overlapping input polygons.
    """
    active = {}
    rectangles = []
    for y, row in enumerate(mask):
        boundaries = np.flatnonzero(np.diff(row, prepend=0, append=0)).tolist()
        spans = zip(boundaries[::2], boundaries[1::2])
        current = {span: active.pop(span, y) for span in spans}
        rectangles.extend((left, top, right, y) for (left, right), top in active.items())
        active = current
    rectangles.extend((left, top, right, len(mask)) for (left, right), top in active.items())

    if not rectangles:
        return np.empty((0, 5), dtype=object)
    left, top, right, bottom = np.asarray(rectangles).T
    polygons = get_parts(union_all(box(left, top, right, bottom)))
    rings = [ring for polygon in polygons for ring in (polygon.exterior, *polygon.interiors)]
    records = np.empty((len(rings), 5), dtype=object)
    color = np.array([[0.2422, 0.1504, 0.6603]])
    for index, ring in enumerate(rings):
        # MATLAB pixel centers are 1-based. The outline follows pixel edges.
        positions = np.asarray(ring.coords)[:-1] + 0.5
        records[index] = ('ROI_object_polygon', positions, color, '', f'tp{uuid4().hex}')
    return records


def _save_native_mat(path: Path, project: Project, mask: np.ndarray, template: Path | None = None) -> None:
    image_size = np.array([[project.height, project.width]], dtype=float)
    frames = np.empty((1, 1), dtype=object)
    if template is not None:
        with template.open('rb') as source:
            if not source.read(19).startswith(b'MATLAB 7.3 MAT-file'):
                raise ValueError('PIVlab 会话模板必须是 MATLAB v7.3 文件。')
        with h5py.File(template, 'r') as session_file:
            required = {'filepath', 'resultslist', 'wasdisabled', 'sequencer'}
            if not required.issubset(session_file):
                raise ValueError('请选择使用 PIVlab 的 Save session 保存的会话模板。')
        session = hdf5storage.loadmat(template, variable_names=['expected_image_size', 'masks_in_frame'])
        if not np.array_equal(session.get('expected_image_size'), image_size):
            raise ValueError('PIVlab 会话模板的图像尺寸与当前图像不一致。')
        previous = session.get('masks_in_frame')
        if isinstance(previous, np.ndarray) and previous.dtype == object and previous.size:
            frames = previous.copy()
        shutil.copyfile(template, path)
    frames.flat[0] = _native_mask_records(mask)
    roi = pivlab_roi(project)
    hdf5storage.savemat(path, {
        'masks_in_frame': frames,
        'roirect': np.array([roi], dtype=float) if roi is not None else np.empty((0, 0)),
        'expected_image_size': image_size,
    }, appendmat=False, fmt='7.3', store_python_metadata=False, truncate_existing=template is None)


def export_pivlab_mat(project: Project, path, *, overwrite: bool = False, session_template=None) -> None:
    """Export ROI and first-pair mask to one v7.3 MAT file."""
    path = Path(path).resolve()
    template = Path(session_template).resolve() if session_template is not None else None
    _protect_inputs(project, [path])
    if template is not None and (path == template or (path.exists() and path.samefile(template))):
        raise ValueError('请将会话导出到新文件，以保留模板原件。')
    if path.exists() and not overwrite:
        raise FileExistsError(f'输出文件已存在：{path}')
    mask = rasterize(project)
    fd, temp_name = tempfile.mkstemp(prefix='.piv-', suffix='.mat', dir=path.parent)
    os.close(fd)
    stage = Path(temp_name)
    try:
        _save_native_mat(stage, project, mask, template)
        if overwrite:
            os.replace(stage, path)
        elif os.name == 'nt':
            os.rename(stage, path)
        else:
            os.link(stage, path)
    finally:
        stage.unlink(missing_ok=True)


def export_bundle(project: Project, directory, overwrite: bool=False) -> None:
    directory=Path(directory).resolve()
    _protect_inputs(project,[directory/name for name in EXPORT_NAMES])
    if not overwrite and any((directory/n).exists() for n in EXPORT_NAMES):
        raise FileExistsError("目标目录已有遮罩输出，请选择新目录或确认覆盖。")
    mask=rasterize(project)
    if mask.shape!=(project.height,project.width) or mask.dtype!=np.uint8 or not np.isin(mask,[0,255]).all():
        raise ValueError("遮罩未通过尺寸/位深/像素值检查。")
    directory.mkdir(parents=True,exist_ok=True)
    stage=Path(tempfile.mkdtemp(prefix='.piv-export-',dir=directory))
    preserve=False
    try:
        Image.fromarray(mask).save(stage/'pivlab_mask.tif',compression='raw')
        Image.fromarray(mask).save(stage/'pivlab_mask.png')
        Image.fromarray(255-mask).save(stage/'valid_region.png')
        # JSON paths must be relative to the final directory, not the staging folder.
        save_project(project,stage/'piv_mask_project.json')
        data=json.loads((stage/'piv_mask_project.json').read_text(encoding='utf-8'))
        data['image_path']=_portable(project.image_path,directory)
        data['validation_path']=_portable(project.validation_path,directory)
        (stage/'piv_mask_project.json').write_text(json.dumps(data,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
        _save_native_mat(stage/'piv_mask.mat',project,mask)
        (stage/'README.txt').write_text(
            f"PIV 遮罩编辑工具 {__version__}\n制作时间：{datetime.now().astimezone().isoformat(timespec='seconds')}\n"
            f"图像：{project.image_path}\n"
            + (f"历史附图路径：{project.validation_path}\n" if project.validation_path else "")
            +
            f"尺寸：{project.width} × {project.height} px\n边界安全距离：{project.safety_px} px\n"
            f"适用序列：{project.sequence_note or '未填写；请确认拍摄几何一致'}\n工程版本：{VERSION}\n"
            "pivlab_mask.tif/png：8 位二值，0 黑色=有效，255 白色=排除。\n"
            "valid_region.png：白色=有效。piv_mask.mat 包含 PIVlab 遮罩及分析 ROI。\n"
            "分析 ROI 定义计算范围，遮罩只排除该范围内被排除多边形覆盖的像素。\n"
            "PIVlab：载入图像 → Load mask(s) → 选择 MAT → 检查边界及帧范围。\n"
            "必须人工检查固体壁面、近壁粒子及序列开头/中间/结尾的对齐；相同尺寸不代表几何对齐。\n",
            encoding='utf-8')
        for name in EXPORT_NAMES:
            if (directory/name).is_dir():
                raise IsADirectoryError(f"输出路径被同名目录占用：{name}")
        _publish(directory,stage)
    except ExportRecoveryError:
        preserve=True
        raise
    finally:
        if not preserve:
            shutil.rmtree(stage)
