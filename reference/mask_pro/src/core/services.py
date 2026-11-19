"""Local workstation services. Existing scientific engines remain authoritative."""
from __future__ import annotations

import copy
from datetime import datetime
from itertools import islice
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import threading
import uuid
import html
from src.core.paths import normalize_path
from src.core.layout import LAYOUT_FILE, RAW, PIVLAB, TECPLOT, RESULTS, VIDEO_OUTPUT, EXPERIMENT_CONFIG, stage_path, normalized_tec

PACKAGE = Path(__file__).resolve().parents[1]
CONFIG_DIR = PACKAGE / 'config'
HERE = Path(os.environ.get('CAVITY_HOME', str(Path.cwd()))).expanduser().resolve()
WORKSPACE = HERE
PIV_ENGINE = PACKAGE / 'pivlab/matlab'
TEC_ENGINE = PACKAGE / 'tecplot'
STORE = Path(os.environ.get('CAVITY_STATE_DIR', str(HERE / 'workstation_state'))).expanduser().resolve()
QUEUE_MODULES = ('src.tecplot.tecplot_queue', 'cavity_workstation.tecplot.tecplot_queue')
SETTINGS_LOCK = threading.RLock()


def delete_empty_case_folders(root):
    """Delete direct child folders that contain no files anywhere below them."""
    root = Path(directory(root)).resolve()
    if not root.is_dir():
        raise ValueError(f'实验目录不存在：{root}')
    protected = {EXPERIMENT_CONFIG, '05_archive', VIDEO_OUTPUT}
    removed = []
    for case in sorted(root.iterdir(), key=lambda path: path.name.lower()):
        if not case.is_dir() or case.name in protected:
            continue
        if any(path.is_file() for path in case.rglob('*')):
            continue
        shutil.rmtree(case)
        removed.append(case.name)
    if not removed:
        return '没有发现空工况文件夹。'
    return '已删除空工况文件夹：' + '、'.join(removed)


def archive_case_artifacts(root, cases, include_dat=True, include_png=True):
    """Delete selected generated stages while preserving each case's raw images."""
    root = Path(directory(root)).resolve()
    if not root.is_dir():
        raise ValueError(f'实验目录不存在：{root}')
    selected = [str(name) for name in (cases or [])]
    if not selected:
        raise ValueError('请至少选择一个工况。')
    stages = []
    if include_dat: stages.append('tecplot')
    if include_png: stages.append('results')
    if not stages:
        raise ValueError('请至少选择 DAT 或处理结果图片。')
    removed = []
    if MANAGER.busy() and MANAGER.current and str(root) == MANAGER.current['settings'].get('root') and set(selected) & set(MANAGER.current['settings'].get('selected', [])):
        raise ValueError('所选工况正在运行，请先暂停或急停后再清理。')
    for name in selected:
        case = (root / name).resolve()
        if case.parent != root or not case.is_dir():
            raise ValueError(f'工况不存在或不属于实验目录：{name}')
        for stage in stages:
            source = stage_path(case, stage)
            if source.is_symlink() or not source.resolve().is_relative_to(case):
                raise ValueError('生成目录必须位于当前工况内，不能是链接。')
            source.mkdir(parents=True, exist_ok=True)
            count = sum(1 for path in source.rglob('*') if path.is_file())
            for path in source.rglob('*'):
                if path.is_file() or path.is_symlink():
                    path.unlink()
            removed.append(f'{name}/{source.name}（{count} 个文件）')
    if not removed:
        raise ValueError('所选工况没有可删除的 DAT 或处理结果目录。')
    return '已清空生成文件，目录结构保留，原始图片 00_raw 未改动。\n' + '\n'.join(removed), len(removed)
from src.tecplot.task_store import atomic_json, create_task, update_task, read_json
from src.core.directories import generator as folders
from src.tecplot.color_scale import normalize_ranges
from src.tecplot.result_browser import iter_result_pngs


PIV_SETTINGS = dict(maxImages=0, clahe=True, claheSize=64, autoContrast=True,
                    roiSource='manual', roiEnabled=True, roiStart=[1, 1], roiEnd=[], roiMaskSession='', roiPath='',
                    maskPath='', maskSourceFrame=1, passWindows=[64, 32, 16], firstStep=32,
                    velocityAuto=True, imageCorrelation=True, correlationThreshold=0.5,
                    interpolate=True, medianFilter=False, medianThreshold=3)


def piv_settings(settings):
    """Keep the settings exposed by the PIVlab panel for new jobs."""
    return {key: value for key, value in settings.items() if key in PIV_SETTINGS}


def tec_case_settings(cases):
    """Retain case-specific drawing parameters using the shared template and calibration."""
    shared = {'template', 'instant_templates', 'calibration_session', 'unit_mode',
              'vorticity_overlay', 'vorticity_vectors', 'moving_vectors'}
    return {name: {key: value for key, value in options.items() if key not in shared}
            for name, options in cases.items()}


def roi_source(settings):
    return settings.get('roiSource', 'session' if normalize_path(settings.get('roiMaskSession', '')) else 'manual')


def piv_job_parameters(settings):
    cfg = piv_settings(settings)
    source = roi_source(cfg)
    if source not in ('manual', 'session'):
        raise ValueError('请选择 ROI 与 Mask 来源。')
    cfg.pop('roiSource', None)
    if source == 'session':
        if not normalize_path(cfg.get('roiMaskSession', '')):
            raise ValueError('请导入 ROI + Mask Session MAT。')
        cfg.update(roiEnabled=False, roiStart=[1, 1], roiEnd=[], maskPath='')
        cfg.pop('roiPath', None)
    else:
        cfg['roiMaskSession'] = ''
        roi_path = normalize_path(cfg.pop('roiPath', ''))
        if roi_path:
            if Path(roi_path).suffix.lower() != '.mat':
                raise ValueError('独立 ROI 文件必须为 MAT。')
            cfg.update(roiPath=roi_path, roiEnabled=False, roiStart=[1, 1], roiEnd=[])
        elif not cfg.get('roiEnabled', True):
            cfg.update(roiStart=[1, 1], roiEnd=[])
        if Path(normalize_path(cfg.get('maskPath', ''))).suffix.lower() != '.mat':
            cfg['maskSourceFrame'] = 1
    validate_median_filter(cfg)
    threshold = cfg.get('correlationThreshold', 0.5)
    if isinstance(threshold, bool) or not isinstance(threshold, (int, float)) or not 0 <= threshold <= 1:
        raise ValueError('图像相关系数阈值必须在 0–1 之间。')
    frame = cfg.get('maskSourceFrame', 1)
    if isinstance(frame, bool) or not isinstance(frame, (int, float)) or not 1 <= frame < float('inf') or int(frame) != frame:
        raise ValueError('Mask 源图像对必须为正整数。')
    cfg['maskSourceFrame'] = int(frame)
    return cfg


def defaults():
    root = Path(os.environ.get('CAVITY_EXPERIMENT_ROOT', str(HERE/'experiments'))).expanduser().resolve()
    root.mkdir(parents=True,exist_ok=True)
    tec = json.loads((CONFIG_DIR / 'default_queue.json').read_text(encoding='utf-8-sig'))
    tec = normalized_tec(tec)
    tec['experiment_root'] = str(root)
    return dict(root=str(root), selected=[], matlab=shutil.which('matlab') or '',
                pivlab=str(Path(os.environ.get('APPDATA', '')) / 'MathWorks/MATLAB Add-Ons/Toolboxes/PIVlab'),
                piv=copy.deepcopy(PIV_SETTINGS), tec=tec)


def load_settings():
    path = STORE / 'settings.json'
    if path.exists():
        settings = json.loads(path.read_text(encoding='utf-8'))
        settings['tec'] = normalized_tec(settings['tec'])
        settings['piv'] = piv_settings(settings['piv'])
        settings.pop('piv_overrides', None)
        return settings
    return defaults()


def save_settings(settings):
    with SETTINGS_LOCK:
        atomic_json(STORE / 'settings.json', settings)


def directory(value):
    value=normalize_path(value)
    if not value:
        raise ValueError('请填写目录。')
    path = Path(normalize_path(value)).resolve()
    if not path.is_dir():
        raise ValueError(f'目录不存在：{path}')
    return path


def natural(value):
    return [int(p) if p.isdigit() else p.lower() for p in re.split(r'(\d+)', str(value))]


IMAGE_EXT = {'.tif', '.tiff', '.png', '.jpg', '.jpeg', '.bmp'}


def background_process_options():
    """Minimize this launch without activating it; keep console workers hidden."""
    if os.name != 'nt':
        return {}
    startup = subprocess.STARTUPINFO()
    startup.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    startup.wShowWindow = 7  # SW_SHOWMINNOACTIVE: leave browser in foreground.
    return dict(startupinfo=startup, creationflags=subprocess.CREATE_NO_WINDOW)


def scan(root):
    root = directory(root)
    rows = []
    for case in sorted(root.iterdir(), key=lambda p: natural(p.name)):
        if not case.is_dir() or not (case / RAW).is_dir():
            continue
        raw = stage_path(case, 'raw')
        images = sum(p.is_file() and p.suffix.lower() in IMAGE_EXT for p in raw.rglob('*')) if raw.is_dir() else 0
        if images == 0:
            continue
        dat = len(list(stage_path(case, 'tecplot').rglob('*.dat')))
        png = sum(1 for _ in iter_result_pngs(stage_path(case, 'results')))
        rows.append([case.name, images, dat, png, '已有出图' if png else '可出图' if dat else '可分析' if images >= 2 else '图片不足 2 张'])
    atomic_json(root / 'scan_record.json', {
        'scanned_at': datetime.now().astimezone().isoformat(timespec='seconds'),
        'source': 'live recursive disk scan',
        'rows': rows,
    })
    return rows


def settings_for_folders(date, angle, start, maximum, step, repeats, modes, output, config):
    numbers = [angle, start, maximum, step, repeats]
    if any(float(n) != int(n) for n in numbers):
        raise ValueError('角度、功率、步长、组数必须为整数。')
    result = folders.Settings(str(date).strip(), *(int(n) for n in numbers), tuple(modes), directory(output), bool(config))
    result.validate()
    return result


def folder_preview(*args):
    s = settings_for_folders(*args)
    lines = [str(s.output / s.date) + '/', f'  {EXPERIMENT_CONFIG}/' if s.config else '']
    lines.append(f'  {VIDEO_OUTPUT}/  （Raw 视频输出，按工况命名）')
    for name in s.names()[:12]:
        lines += [f'  {name}/', *[f'    {p.name}/' for p in folders.stage_paths(s.output/s.date/name)]]
    if len(s.names()) > 12:
        lines += [f'  … 共 {len(s.names())} 组']
    return f'{len(s.names())} 组工况 · {len(s.paths())} 个目录\n' + '\n'.join(lines)


def selected_paths(settings, *, first_only=False):
    root = directory(settings['root'])
    selected = settings.get('selected', [])
    if not selected:
        raise ValueError('请先扫描并勾选至少一个工况。')
    result = []
    for name in (selected[:1] if first_only else selected):
        if Path(name).name != name or name in ('.', '..'):
            raise ValueError('非法工况名称。')
        path = (root / name).resolve()
        if path.parent != root or not path.is_dir():
            raise ValueError(f'工况不存在或不属于实验目录：{name}')
        result.append(path)
    return result


def validate_median_filter(cfg):
    enabled = cfg.get('medianFilter', False)
    threshold = cfg.get('medianThreshold', 3)
    if not isinstance(enabled, bool):
        raise ValueError('Local median filter 必须为勾选或取消勾选。')
    if isinstance(threshold, bool) or not isinstance(threshold, (int, float)) or not 0.5 <= threshold <= 10:
        raise ValueError('Local median filter 阈值必须为 0.5–10 的有限数值。')


def case_images(case):
    raw = directory(str(stage_path(case, 'raw')))
    return (path for path in sorted(raw.iterdir(), key=natural)
            if path.suffix.lower() in IMAGE_EXT and path.is_file())


def piv_payload(settings, jobdir, *, preview_only=False):
    if not Path(normalize_path(settings['matlab'])).is_file():
        raise ValueError('请设置有效的 MATLAB 可执行文件路径。')
    if not (Path(normalize_path(settings['pivlab'])) / 'PIVlab_GUI.m').is_file():
        raise ValueError('PIVlab 安装目录中找不到 PIVlab_GUI.m。')
    parameters = piv_job_parameters(settings['piv'])
    roi = None
    if parameters.get('roiPath'):
        from src.pivlab.roi_file import check_roi_image, read_roi_mat
        roi = read_roi_mat(parameters['roiPath'], settings['root'])
        parameters['roiPath'] = str(roi[0])
    jobs = []
    for case in selected_paths(settings, first_only=preview_only):
        cfg = dict(parameters)
        cfg['pivlabDir'] = normalize_path(settings['pivlab'])
        cfg['imageDir'] = str(stage_path(case, 'raw'))
        cfg['showPivlab'] = False
        candidates = case_images(case)
        images = list(islice(candidates, 1) if preview_only else candidates)
        if not preview_only and cfg.get('maxImages',0):
            images=images[:int(cfg['maxImages'])]
        if preview_only and not images:
            raise ValueError(f'{case.name} 没有可预览的图像。')
        if not preview_only and len(images)<2:
            raise ValueError(f'{case.name} 至少需要两张图像。')
        if roi is not None:
            check_roi_image(roi, images[0])
        cfg['selectedImages']=[str(Path(normalize_path(p)).resolve()) for p in images]
        for key in ('roiMaskSession', 'roiPath', 'maskPath'):
            if cfg.get(key):
                path = Path(normalize_path(cfg[key]))
                cfg[key] = str((Path(settings['root']) / path).resolve()) if not path.is_absolute() else str(path)
                if not Path(cfg[key]).is_file():
                    raise ValueError(f'{key} 文件不存在：{cfg[key]}')
        jobs.append(cfg)
    return dict(jobs=jobs, project=str(jobdir / 'project.mat'), stop=str(jobdir / 'pause.request'),
                result=str(jobdir / 'piv_result.json'), preview=str(jobdir / 'preview.png'),
                continueOnError=True, layout=str(LAYOUT_FILE), progress=str(jobdir/'piv_progress.json'))


def tec_config(settings):
    cases = selected_paths(settings)
    config = normalized_tec(copy.deepcopy(settings['tec']))
    config['cases'] = tec_case_settings(config.get('cases', {}))
    if config.get('unit_mode') == 'pixel':
        config['calibration_session'] = ''
        if config.get('export_mode') == 'mean_four':
            raise ValueError('像素模式当前用于瞬态出图。')
    config['mean_ranges']=normalize_ranges(config.get('mean_ranges',{}))
    for key in ('template','calibration_session','tecplot_exe'):
        if config.get(key):config[key]=normalize_path(config[key])
    for options in config['cases'].values():
        if 'mean_ranges' in options:options['mean_ranges']=normalize_ranges(options['mean_ranges'])
        if options.get('tecplot_exe'):
            options['tecplot_exe'] = normalize_path(options['tecplot_exe'])
    config['experiment_root'] = str(directory(settings['root']))
    chosen = {c.name for c in cases}
    overrides = config.get('cases', {})
    config['cases'] = {p.name: dict(normalized_tec(overrides.get(p.name, {})), enabled=p.name in chosen,
                                   input_folder=stage_path(p,'tecplot').name, output_folder=stage_path(p,'results').name)
                       for p in Path(config['experiment_root']).iterdir() if p.is_dir()}
    for case in cases:
        if not list(stage_path(case, 'tecplot').glob('*.dat')):
            raise ValueError(f'{case.name} 没有 DAT，请先完成 PIVlab 导出。')
    return config


class TaskManager:
    """One local worker; a durable snapshot and logs survive browser/server restarts."""
    def __init__(self, store=STORE):
        self.store = Path(store)
        self.lock = threading.RLock()
        self.thread = None
        self.current = None
        self.refreshed_tasks = set()
        self.case_context = None

    def refresh_cases(self, root, selected, rows):
        """Reset the idle display after a disk scan, without rewriting history."""
        with self.lock:
            if self.busy():
                return
            self.case_context = dict(root=str(root), selected=list(selected),
                                     dat={row[0]: row[2] for row in rows})
            for task in [self.current, self._last_saved_task(),
                         self._last_saved_task('pivlab'), self._last_saved_task('tecplot')]:
                if task is not None:
                    self.refreshed_tasks.add(task['folder'])

    def _refreshed_detail(self):
        context = self.case_context
        names = context['selected']
        detail = f"已刷新工况 · 当前选择 {len(names)} 个工况"
        if names:
            detail += '：' + '、'.join(names)
        else:
            detail += '，请选择工况。'
        missing = [name for name in names if not context['dat'].get(name)]
        if missing:
            detail += '；尚无 DAT，请先完成 PIVlab 导出：' + '、'.join(missing)
        return detail

    def update_case_selection(self, root, selected):
        with self.lock:
            if self.case_context and self.case_context['root'] == str(root):
                self.case_context['selected'] = list(selected or [])

    def _use_refreshed_display(self, task):
        return (self.case_context is not None
                and (task is None or task['folder'] in self.refreshed_tasks))

    def busy(self):
        return self.thread is not None and self.thread.is_alive()

    def _read_task(self, value):
        folder = Path(value).resolve()
        jobs = (self.store / 'jobs').resolve()
        # A browser left open during relocation may still submit its old choice.
        if not folder.is_relative_to(jobs):
            if folder.exists() or folder.parent.name != 'jobs':
                raise ValueError('请选择本工作站保存的项目。')
            folder = jobs / folder.name
        try:
            task = read_json(folder / 'workstation_task.json')
        except FileNotFoundError as exc:
            raise ValueError('历史任务文件已移走或删除，请刷新项目列表或新建任务。') from exc
        if (not isinstance(task, dict) or not {'kind', 'status', 'settings'} <= task.keys()
                or not isinstance(task['settings'], dict)):
            raise ValueError('历史任务记录不完整，请刷新项目列表或新建任务。')
        task['folder'] = str(folder)
        return task

    def _last_saved_task(self, engine=None):
        pointer = self.store / (f'last_{engine}.json' if engine else 'last_task.json')
        try:
            return self._read_task(read_json(pointer)['folder'])
        except (OSError, ValueError, KeyError, TypeError):
            # Missing history must not break the UI's recurring progress poll.
            return None

    def _persist(self, update_pointers=True):
        atomic_json(self.current['folder'] + '/workstation_task.json', self.current)
        if update_pointers and self.current['kind'] in ('PIVlab 分析', 'Tecplot 出图', '完整流程'):
            atomic_json(self.store / 'last_task.json', {'folder': self.current['folder']})
            for engine in self.engines(self.current):
                atomic_json(self.store/f'last_{engine}.json',{'folder':self.current['folder']})

    @staticmethod
    def engines(task):
        return ['pivlab','tecplot'] if task['kind']=='完整流程' else ['pivlab'] if task['kind']=='PIVlab 分析' else ['tecplot'] if task['kind']=='Tecplot 出图' else []

    def _launch(self, task):
        self.refreshed_tasks.discard(task['folder'])
        self.current = task
        self.current['status'] = '运行中'
        self.current.pop('error', None)
        self._persist()
        self.thread = threading.Thread(target=self._work, daemon=True)
        self.thread.start()
        return f"任务已启动：{task['kind']}\n{task['folder']}"

    def start(self, settings, kind, run=True):
        with self.lock:
            if kind == '生成样例宏':
                raise ValueError('样例宏入口已移除，请使用查看队列计划或开始 Tecplot 出图。')
            if self.busy():
                raise ValueError('已有任务运行中，请等待完成或保存后暂停。')
            preview_only = kind == '预览 ROI / Mask'
            selected_paths(settings, first_only=preview_only)
            stamp = datetime.now().strftime('%Y%m%d_%H%M%S') + '_' + uuid.uuid4().hex[:6]
            folder = self.store / 'jobs' / stamp
            folder.mkdir(parents=True)
            settings = copy.deepcopy(settings)
            settings.pop('piv_overrides', None)
            settings['piv'] = piv_settings(settings['piv'])
            if 'tec' in settings:
                tec = settings['tec']
                tec['cases'] = tec_case_settings(tec.get('cases', {}))
                if tec.get('unit_mode') == 'pixel':
                    tec['calibration_session'] = ''
            task = dict(folder=str(folder), kind=kind, settings=settings, stage='', status='准备中')
            if kind in ('检查输入', '预览 ROI / Mask', 'PIVlab 分析', '完整流程'):
                payload=piv_payload(settings, folder, preview_only=preview_only)
                atomic_json(folder / 'piv_input.json', payload)
                task['piv_inputs']=[dict(path=p,size=Path(p).stat().st_size,mtime_ns=Path(p).stat().st_mtime_ns) for cfg in payload['jobs'] for p in cfg['selectedImages']]
            if kind == '完整流程':
                config = settings['tec']
                root = Path(settings['root'])
                for case in selected_paths(settings):
                    options = config | config.get('cases', {}).get(case.name, {})
                    for key in ('template', 'calibration_session'):
                        if options.get(key):
                            path = Path(options[key])
                            if not (path if path.is_absolute() else root/path).is_file():
                                raise ValueError(f'{case.name} 的 {key} 不存在，请先配置出图输入。')
                if not Path(config.get('tecplot_exe', '')).is_file():
                    raise ValueError('请先设置有效的 tec360.exe 路径。')
            if kind in ('Tecplot 计划', 'Tecplot 出图'):
                config = tec_config(settings)
                from src.tecplot.tecplot_queue import load_jobs
                atomic_json(folder / 'tec_config.json', config)
                load_jobs(folder / 'tec_config.json', settings['selected'])
                if kind=='Tecplot 出图':
                    frozen=create_task(folder,config,'run',int(config.get('limit',0)))
                    task['tec_task']=str(Path(frozen['task_dir'])/'task.json')
            atomic_json(folder / 'settings.json', settings)
            if not run:
                self.current=task
                task['status']='已保存'
                self._persist()
                return f'项目已保存，可在本模块选择后继续：{folder}'
            return self._launch(task)

    def _run(self, command, folder):
        launched_at=datetime.now().timestamp()
        env = dict(os.environ, PYTHONIOENCODING='utf-8', PYTHONUNBUFFERED='1',
                   PIVLAB_WORKFLOW_STATE_DIR=str(self.store / 'pivlab_recovery'),
                   TECPLOT_MATLAB_EXE=self.current.get('settings',{}).get('matlab',''))
        with (folder / 'console.log').open('a', encoding='utf-8') as log:
            log.write('\n>>> ' + subprocess.list2cmdline(command) + '\n')
            log.flush()
            process = subprocess.Popen(command, cwd=HERE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                       env=env, **background_process_options())
            progress_save_failed=False
            for line in process.stdout:
                try:
                    decoded = line.decode('utf-8')
                except UnicodeDecodeError:
                    decoded = line.decode('gb18030', errors='replace')
                log.write(decoded)
                log.flush()
                marker=decoded.find('@@QUEUE@@')
                if marker>=0:
                    try:
                        with self.lock:
                            self.current['tec_progress']=json.loads(decoded[marker+len('@@QUEUE@@'):])
                            self._persist(update_pointers=False)
                            progress_save_failed=False
                    except ValueError:
                        pass
                    except OSError as exc:
                        # A UI snapshot failure must not close the stdout pipe and
                        # abort native workers. The next event retries persistence;
                        # frame checkpoints are written independently by the queue.
                        if not progress_save_failed:
                            log.write('\nWARNING: 进度显示暂存失败，后台继续运行，下次汇报重试：'+str(exc)+'\n')
                            log.flush()
                        progress_save_failed=True
            code = process.wait()
        if code == 75 and any(module in command for module in QUEUE_MODULES):
            raise RuntimeError('该实验已有 Tecplot 队列正在运行，本次未启动。请等待原任务完成，或先停止原队列。不要删除锁文件。')
        if code and any(module in command for module in QUEUE_MODULES):
            config_path=Path(command[command.index('--config')+1])
            summary_path=config_path.parent/'last_queue_run.json'
            if summary_path.is_file() and summary_path.stat().st_mtime>=launched_at:
                summary=read_json(summary_path)
                errors=[str(c.get('case',''))+'：'+str(c['error']) for c in summary.get('cases',[]) if c.get('error')]
                if errors:raise RuntimeError('Tecplot 出图失败：'+'；'.join(errors))
        if code:
            raise RuntimeError(f'子任务返回错误码 {code}，请查看完整日志。')

    def _piv(self, folder, action):
        for item in self.current.get('piv_inputs',[]):
            path=Path(item['path'])
            if not path.is_file() or path.stat().st_size!=item['size'] or path.stat().st_mtime_ns!=item['mtime_ns']:
                raise ValueError(f'项目图片已改变或丢失：{path}')
        s = self.current['settings']
        input_file=folder/'piv_input.json'
        payload=json.loads(input_file.read_text(encoding='utf-8'))
        payload['progress']=str(folder/'piv_progress.json')
        for cfg in payload['jobs']:cfg['showPivlab']=False
        atomic_json(input_file,payload)
        self.current['stage'] = 'PIVlab · ' + action
        self._persist()
        # All user data travels via JSON, never interpolated into MATLAB statements.
        quote = lambda p: str(p).replace("'", "''")
        expr = "addpath('%s'); addpath('%s'); workstation_bridge('%s','%s');" % (
            quote(PIV_ENGINE), quote(PIV_ENGINE), quote(folder / 'piv_input.json'), action)
        options = ['-minimize', '-nosplash'] if os.name == 'nt' else []
        self._run([normalize_path(s['matlab']), *options, '-batch', expr], folder)
        result = json.loads((folder / 'piv_result.json').read_text(encoding='utf-8-sig'))
        if result.get('status') not in ('completed', 'paused'):
            raise RuntimeError('PIVlab 工况未全部完成：' + result.get('status', '未知状态'))
        return result

    def _tec(self, folder, mode):
        s = self.current['settings']
        limit = int(s['tec'].get('limit', 0))
        if limit < 0:
            raise ValueError('限帧数不能为负。')
        self.current['stage'] = 'Tecplot · ' + mode
        self._persist()
        if mode == 'plan':
            path = folder / 'tec_config.json'
            atomic_json(path, tec_config(s))
        else:
            if self.current.get('tec_task'):
                task = json.loads(Path(self.current['tec_task']).read_text(encoding='utf-8'))
            else:
                task = create_task(folder, tec_config(s), mode, limit)
                self.current['tec_task'] = str(Path(task['task_dir']) / 'task.json')
                self._persist()
            path = Path(task['config'])
            update_task(task['task_dir'], status='running')
        command = [sys.executable, '-u', '-m', 'src.tecplot.tecplot_queue', '--config', str(path),
                   '--mode', mode, '--limit', str(limit), '--stop-file', str(folder / 'pause.request'),
                   '--emergency-file', str(folder / 'emergency.request'),
                   '--workers',str(self.current.get('runtime_workers',s['tec'].get('parallel_workers',1))),
                   '--cases', *s['selected']]
        try:
            self._run(command, folder)
        except Exception:
            if mode != 'plan':
                update_task(task['task_dir'], status='failed')
            raise
        if mode != 'plan':
            update_task(task['task_dir'], status='cancelled' if (folder / 'cancel.request').exists()
                        else 'paused' if (folder / 'pause.request').exists() else 'completed')

    def _work(self):
        task = self.current
        folder = Path(task['folder'])
        try:
            kind = task['kind']
            if kind in ('检查输入', '预览 ROI / Mask'):
                self._piv(folder, 'preview' if kind == '预览 ROI / Mask' else 'check')
            elif kind in ('PIVlab 分析', '完整流程'):
                if not task.get('piv_done'):
                    result = self._piv(folder, 'run')
                    if result['status'] == 'paused':
                        task['status'] = '已暂停'
                        return
                    task['piv_done'] = True
                    self._persist()
                if kind == '完整流程' and not (folder / 'pause.request').exists():
                    self._tec(folder, 'run')
            else:
                self._tec(folder, {'Tecplot 计划': 'plan', '生成样例宏': 'generate', 'Tecplot 出图': 'run'}[kind])
            task['status'] = '已急停（可继续）' if (folder/'emergency.request').exists() else '已取消' if (folder / 'cancel.request').exists() else ('已暂停' if (folder / 'pause.request').exists() else '已完成')
        except Exception as exc:
            task['status'] = '失败'
            task['error'] = str(exc)
            with (folder / 'console.log').open('a', encoding='utf-8') as log:
                log.write('\nERROR: ' + str(exc) + '\n')
        finally:
            with self.lock:
                self._persist()

    def pause(self, engine=None):
        with self.lock:
            if not self.busy():
                return '当前没有运行任务。'
            if engine and not self.current.get('stage','').lower().startswith(engine):
                raise ValueError('该模块当前没有运行任务。')
            (Path(self.current['folder']) / 'pause.request').touch()
            self.current['status'] = '等待当前步骤保存后暂停'
            self._persist()
            return '已请求暂停；请等状态显示“已暂停”后关闭程序。'

    def cancel(self, engine=None):
        with self.lock:
            if not self.busy():
                return '当前没有运行任务。'
            if engine and not self.current.get('stage','').lower().startswith(engine):
                raise ValueError('该模块当前没有运行任务。')
            folder = Path(self.current['folder'])
            (folder / 'cancel.request').touch()
            (folder / 'pause.request').touch()
            self.current['status'] = '等待当前步骤结束后取消'
            self._persist()
            return '已请求取消；当前批次结束后任务会停止，已完成结果保留，可在 05 · 归档中整理。'

    def emergency_stop(self):
        with self.lock:
            if not self.busy():return '当前没有运行任务。'
            if not self.current.get('stage','').lower().startswith('tecplot'):
                raise ValueError('此急停用于 Tecplot；PIVlab 请使用保存后暂停。')
            folder=Path(self.current['folder'])
            (folder/'emergency.request').touch()
            (folder/'pause.request').touch()
            self.current['status']='正在急停并丢弃当前批次'
            self._persist()
            return '已请求立即终止 Tecplot，清理未提交批次；之前的检查点保留，之后可继续。'

    def resume(self, engine=None, selected=None, workers=None):
        with self.lock:
            if self.busy():
                raise ValueError('已有任务运行中。')
            pointer = self.store / (f'last_{engine}.json' if engine else 'last_task.json')
            if not selected and not pointer.exists():
                raise ValueError('没有可继续的工作站任务。')
            task = self._read_task(selected) if selected else self._last_saved_task(engine)
            if task is None:
                raise ValueError('历史任务记录已失效，请刷新项目列表或新建任务。')
            folder = Path(task['folder'])
            if engine and engine not in self.engines(task):
                raise ValueError('所选项目不属于该模块。')
            if task['kind']=='完整流程' and engine=='pivlab' and task.get('piv_done'):
                raise ValueError('此项目的 PIVlab 已完成，请在 Tecplot 中继续。')
            if task['kind']=='完整流程' and engine=='tecplot' and not task.get('piv_done'):
                raise ValueError('此项目尚未完成 PIVlab，请先在 PIVlab 中继续。')
            if task['status'] in ('已完成','已取消'):
                raise ValueError('上次任务已结束，请新建任务。')
            # Scheduling is a runtime preference, not part of the frozen render recipe.
            settings_path=self.store/'settings.json'
            if workers is not None:
                from src.tecplot.concurrency import worker_count
                worker_count(workers)
                task['runtime_workers']=int(workers)
                if settings_path.exists():
                    live=read_json(settings_path)
                    live.setdefault('tec',{})['parallel_workers']=int(workers)
                    atomic_json(settings_path,live)
            elif settings_path.exists():
                task['runtime_workers']=json.loads(settings_path.read_text(encoding='utf-8')).get('tec',{}).get('parallel_workers',1)
            (folder / 'pause.request').unlink(missing_ok=True)
            (folder / 'emergency.request').unlink(missing_ok=True)
            return self._launch(task)

    def save_progress(self,engine):
        with self.lock:
            if not self.busy() or not self.current.get('stage','').lower().startswith(engine):
                raise ValueError('该模块没有运行任务，请先保存新项目。')
            if engine=='tecplot' and self.current.get('tec_task'):
                record=json.loads(Path(self.current['tec_task']).read_text(encoding='utf-8'))
                (Path(record['task_dir'])/'save.request').touch()
            self._persist()
            return '项目状态已保存；当前帧／阶段结束后写入计算检查点。'

    def projects(self,engine):
        records=[]
        for path in sorted((self.store/'jobs').glob('*/workstation_task.json'),reverse=True):
            try:
                task=self._read_task(path.parent)
                if engine in self.engines(task):
                    records.append((f"{path.parent.name} · {task['status']} · {len(task['settings']['selected'])} 工况",str(path.parent)))
            except (OSError, ValueError, KeyError, TypeError):
                continue
        return records

    def panel(self,engine):
        pointer=self.store/f'last_{engine}.json'
        task=self._last_saved_task(engine)
        if self._use_refreshed_display(task):
            detail = html.escape(self._refreshed_detail())
            return f'<b>就绪 · 等待启动</b><progress value="0" max="100" style="width:100%;height:18px"></progress><div>{detail}</div>', '', None
        if task is None:
            message='历史任务记录已失效，请刷新项目列表或新建任务。' if pointer.exists() else '尚无项目。配置参数后保存或启动。'
            return f'<p>{message}</p><progress value="0" max="100" style="width:100%;height:18px"></progress>','',None
        folder=Path(task['folder'])
        state=task['status']
        if state in ('运行中','等待当前步骤保存后暂停') and (not self.busy() or self.current.get('folder')!=str(folder)):
            state='服务已重启，可继续'
        if engine=='pivlab' and task.get('piv_done'):state='已完成'
        if engine=='tecplot' and task['kind']=='完整流程' and not task.get('piv_done'):state='等待 PIVlab'
        done=total=0; detail=task.get('stage','等待启动');rows=[]
        if engine=='pivlab' and (folder/'piv_progress.json').exists():
            progress=json.loads((folder/'piv_progress.json').read_text(encoding='utf-8-sig'))
            done=progress.get('done',0);total=progress.get('total',0)
            rows=progress.get('items',[])
            if isinstance(rows,dict):rows=[rows]
            detail='按已保存阶段计数；FFT 正在计算时等待当前阶段完成。'
        elif engine=='tecplot':
            event=task.get('tec_progress',{})
            done=event.get('queue_done',event.get('done',0));total=event.get('queue_total',event.get('pending',0))
            detail=f"总图片 {done}/{total} · 工况 {event.get('case_index','?')}/{event.get('case_count','?')}：{event.get('case','')} · {event.get('label','')} · {event.get('width','')}px"
            detail+=f" · {event.get('event','等待启动')} · 当前批次 {event.get('batch_done',event.get('prepared',0))}/{event.get('batch_size',0)}"
            requested=task.get('runtime_workers',task['settings'].get('tec',{}).get('parallel_workers',1))
            detail+=f" · 请求 {requested or '自动'} / 实际并发上限 {event.get('parallel_workers',1)}"
            fps=event.get('aggregate_frames_per_second',event.get('frames_per_second',0))
            if fps:
                detail+=f" · {fps:.2f} 图片/秒（活跃任务速度合计）"
                remaining=max(0,total-done)/fps
                detail+=f" · 剩余约 {int(remaining//3600)}小时{int(remaining%3600//60)}分（按本批速度粗估）"
            if event.get('event')=='rendering':detail+=' · 本批未提交，急停将丢弃'
            rows=[dict(name=str(r.get('case',''))+' · '+str(r.get('label',''))+' · '+str(r.get('width',''))+'px',
                       status=r.get('event',''),done=r.get('done',0),total=r.get('pending',0)) for r in event.get('worker_details',[])]
            if task['kind']=='完整流程' and not task.get('piv_done'):detail='等待 PIVlab 完成后自动接续'
        percent=100 if state=='已完成' else min(100,100*done/total) if total else 0
        content=f'<b>{html.escape(state)}</b><progress value="{percent}" max="100" style="width:100%;height:18px"></progress><div>{html.escape(detail)}</div>'
        if rows:
            content+='<br>'+ '<br>'.join(html.escape(str(r.get('name',''))+' · '+str(r.get('status',''))+' · '+str(r.get('done',0))+'/'+str(r.get('total',0))) for r in rows)
        content+='<p>'+html.escape(task.get('error',''))+'</p>'
        log=folder/'console.log'
        tail=''
        if log.exists():
            with log.open('rb') as f:
                f.seek(max(0,log.stat().st_size-6000));tail=f.read().decode('utf-8',errors='replace')
        return content,tail,str(folder/'settings.json')

    def snapshot(self):
        with self.lock:
            task = self.current
            if self._use_refreshed_display(task or self._last_saved_task()):
                return '就绪 · ' + self._refreshed_detail(), '', None, None
            if task is None:
                task = self._last_saved_task()
                if task is not None:
                    task = copy.deepcopy(task)
                    if task['status'] in ('运行中', '等待当前步骤保存后暂停'):
                        task['status'] = '服务已重启，可继续任务'
            if task is None:
                return '就绪 · 等待选择工况', '', None, None
            folder = Path(task['folder'])
            logfile = folder / 'console.log'
            if logfile.exists():
                with logfile.open('rb') as f:
                    f.seek(max(0, logfile.stat().st_size - 24000))
                    logs = f.read().decode('utf-8', errors='replace')
            else:
                logs = '正在准备任务…'
            status = f"{task['status']} · {task['kind']} · {task.get('stage', '')}"
            if task.get('error'):
                status += '\n' + task['error']
            preview = folder / 'preview.png'
            return status, logs, str(preview) if preview.exists() else None, str(logfile) if logfile.exists() else None


from src.core.state_paths import relocate_saved_paths
relocate_saved_paths(STORE)
MANAGER = TaskManager()
