"""Bounded parallel Tecplot LPK queue with resumable frame checkpoints."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import struct
import sys
import subprocess
import tempfile
import time
import traceback
import zlib
from src.tecplot.task_store import atomic_json,atomic_copy,scope_path
from src.tecplot.native_runner import render_native, EmergencyStop
from src.tecplot.concurrency import LicenseUnavailable

from src.core.layout import LAYOUT, TECPLOT, RESULTS, EXPERIMENT_CONFIG, stage_path


def natural(path):
    return [int(s) if s.isdigit() else s.lower() for s in re.split(r'(\d+)', str(path))]


def digest(path):
    h = hashlib.sha256()
    with Path(path).open('rb') as f:
        for block in iter(lambda: f.read(1024 * 1024), b''):
            h.update(block)
    return h.hexdigest()


def write_json(path, value):
    atomic_json(path,value)


def resolve(root, value):
    p = Path(value)
    return p.resolve() if p.is_absolute() else (root / p).resolve()


def same_render_signature(left, right):
    # Preserve earlier successful instantaneous exports when adding independent modes.
    # Bump renderer_version if the existing rendering/conversion behavior changes.
    def normalized(value):
        value=dict(value or {})
        value.pop('code',None)
        value.setdefault('renderer_version',1)
        return value
    return normalized(left)==normalized(right)


def read_header(source):
    lines = []
    with Path(source).open(encoding='utf-8-sig') as f:
        for _ in range(100):
            line = f.readline()
            if not line:
                break
            lines.append(line)
            if re.match(r'\s*ZONE\s+', line, re.I):
                break
    text = ''.join(s for s in lines if not s.startswith('# Original '))
    variables = re.findall(r'^\s*VARIABLES\s*=([^\n]+)', text, re.M | re.I)
    if len(variables) != 1:
        raise ValueError(f'{source}: expected one VARIABLES line')
    names = re.findall(r'"([^"]+)"', variables[0])
    if not {'x', 'y', 'u', 'v', 'magnitude'}.issubset(names):
        raise ValueError(f'{source}: missing x/y/u/v/magnitude')
    if '# BATCH_UNITS: mm mm/s' in text:
        mode = 'mm'
    else:
        xy = re.findall(r'conversion factor xy \(px -> m\):\s*([^,\s]+)', text)
        uv = re.findall(r'conversion factor uv \(px/frame -> m/s\):\s*([^,\s]+)', text)
        if len(xy) != 1 or len(uv) != 1:
            raise ValueError(f'{source}: cannot establish original calibration factors')
        factors = [float(xy[0]), float(uv[0])]
        if not all(0 < v < float('inf') for v in factors):
            raise ValueError(f'{source}: invalid original calibration factors')
        raw = all(re.search(pattern, text) for pattern in
                  [r'x\s*\[px\]', r'y\s*\[px\]', r'u\s*\[px/frame\]', r'v\s*\[px/frame\]'])
        si = all(re.search(pattern, text) for pattern in
                 [r'x\s*\[m\]', r'y\s*\[m\]', r'u\s*\[m/s\]', r'v\s*\[m/s\]'])
        if factors == [1.0, 1.0] and raw:
            mode = 'raw'
        elif factors != [1.0, 1.0] and si:
            mode = 'si'
        else:
            raise ValueError(f'{source}: units/factors conflict; re-export or inspect DAT header')
    return names, mode


def convert_mm(source, destination, session):
    import io
    import numpy as np
    from src.tecplot.calibration import convert_dat, load_calibration, UNITS
    names, mode = read_header(source)
    if mode == 'raw':
        if session is None:
            raise ValueError(f'{source}: raw pixels require calibration_session')
        cal = load_calibration(session)
        convert_dat(source, destination, cal)
        working = destination
    else:
        cal = None
        working = source
    lines = Path(working).read_text(encoding='utf-8-sig').splitlines()
    zones = [i for i, s in enumerate(lines) if re.match(r'\s*ZONE\s+', s, re.I)]
    if len(zones) != 1:
        raise ValueError(f'{source}: expected one zone')
    z = zones[0]
    if set(names) - UNITS.keys() or len(set(names)) != len(names):
        raise ValueError(f'{source}: unsupported/duplicate variables')
    if not re.search(r'\b(?:F|DATAPACKING)\s*=\s*POINT\b', lines[z], re.I):
        raise ValueError(f'{source}: only POINT is supported')
    dims = [re.search(rf'\b{axis}\s*=\s*(\d+)', lines[z], re.I) for axis in 'IJK']
    if not dims[0] or not dims[1] or (dims[2] and int(dims[2][1]) != 1):
        raise ValueError(f'{source}: expected ordered 2D grid')
    data = np.loadtxt(io.StringIO('\n'.join(lines[z+1:])), ndmin=2)
    if data.shape != (int(dims[0][1]) * int(dims[1][1]), len(names)) or np.isinf(data).any():
        raise ValueError(f'{source}: invalid grid size/columns/values')
    units = dict(UNITS, x='mm', y='mm', u='mm/s', v='mm/s', magnitude='mm/s', uncertainty_map='mm/s')
    if mode != 'mm':
        for i, name in enumerate(names):
            if name in ('x', 'y', 'u', 'v', 'magnitude', 'uncertainty_map'):
                data[:, i] *= 1000
    if np.isinf(data).any():
        raise ValueError(f'{source}: conversion overflow')
    header = ['# BATCH_UNITS: mm mm/s', '# Source: ' + str(source),
              '# ' + ' '.join(f'{n} [{units[n]}]' for n in names)]
    header += [s for s in lines[:z] if not s.lstrip().startswith('#')]
    with Path(destination).open('w', encoding='utf-8', newline='\n') as f:
        f.write('\n'.join(header + [lines[z]]) + '\n')
        np.savetxt(f, data, fmt='%.17g')
    return {'input_units': mode, 'output_units': 'mm, mm/s', 'calibration': cal}


def convert_pixels(source, destination, session):
    from src.tecplot.mean_products import read_frame
    read_frame(source, session, unit_mode='pixel')
    shutil.copyfile(source, destination)
    return dict(input_units='raw', output_units='px, px/frame', calibration=None,passthrough=True)


def valid_png(path, width):
    try:
        with Path(path).open('rb') as f:
            if f.read(8) != b'\x89PNG\r\n\x1a\n':
                return False
            saw_data = False
            first = True
            while True:
                raw = f.read(8)
                if len(raw) != 8:
                    return False
                length, kind = struct.unpack('>I4s', raw)
                if length > 100_000_000:
                    return False
                data, crc = f.read(length), f.read(4)
                if len(data) != length or len(crc) != 4 or zlib.crc32(kind + data) != struct.unpack('>I', crc)[0]:
                    return False
                if first:
                    if kind != b'IHDR' or length != 13:
                        return False
                    w, h = struct.unpack('>II', data[:8])
                    if w != width or h == 0:
                        return False
                    first = False
                saw_data |= kind == b'IDAT'
                if kind == b'IEND':
                    return saw_data and length == 0
    except (OSError, ValueError):
        return False


def macro_for(stage, count, width, save_lpk, plot_commands=None,particle_commands=None):
    commands = ['#!MC 1410', "$!VARSET |ROOT| = '|MACROFILEPATH|'"]
    # Identical variable order is validated for the batch; retain its layout.
    commands += ['$!OPENLAYOUT "|ROOT|/template.lpk"',
                 '$!COMPATIBILITY USENAMESFORVARIABLEASSIGNMENTS = TRUE']
    for i in range(count):
        stem = f'frame_{i:05d}'
        commands += [f'$!READDATASET \'"|ROOT|/{stem}.dat"\'',
                     '  READDATAOPTION = REPLACE', '  RESETSTYLE = NO']
        commands += plot_commands or []
        if particle_commands:
            commands += [f'$!READDATASET \'"|ROOT|/tracers_{i:05d}.dat"\'',
                         ' READDATAOPTION=APPEND',' RESETSTYLE=NO']
            commands += particle_commands
            commands += ['$!ACTIVEFIELDMAPS = [1-|NUMZONES|]']
        commands += ['$!REDRAWALL', '$!EXPORTSETUP EXPORTFORMAT = PNG',
                     f'$!EXPORTSETUP IMAGEWIDTH = {width}',
                     f'$!EXPORTSETUP EXPORTFNAME = "|ROOT|/{stem}.png"',
                     '$!EXPORT EXPORTREGION = CURRENTFRAME']
        if save_lpk:
            commands += [f'$!SAVELAYOUT "|ROOT|/{stem}.lpk"', '  INCLUDEDATA = YES']
    commands += ['$!QUIT']
    path = stage / 'batch.mcr'
    path.write_text('\n'.join(commands) + '\n', encoding='ascii')
    return path


def load_jobs(config_path, selected):
    config = json.loads(config_path.read_text(encoding='utf-8-sig'))
    # Frozen tasks retain their original render recipe when resumed.
    if not config.get('task_input_manifest'):
        from src.core.layout import migrate_single_template
        from src.tecplot.task_store import remove_tracer_settings
        config = migrate_single_template(config)
        remove_tracer_settings(config)
    root = resolve(config_path.parent, config['experiment_root'])
    if not root.is_dir():
        raise ValueError(f'Experiment root missing: {root}')
    if not 300 <= int(config.get('width', 1600)) <= 8000:
        raise ValueError('width must be 300..8000')
    if not 1 <= int(config.get('chunk_size', 25)) <= 1000:
        raise ValueError('chunk_size must be 1..1000')
    if int(config.get('timeout_seconds', 600)) <= 0:
        raise ValueError('timeout_seconds must be positive')
    for key in ('input_folder', 'output_folder'):
        name = config.get(key, TECPLOT if key == 'input_folder' else RESULTS)
        if Path(name).name != name or name in ('.', '..'):
            raise ValueError(f'{key} must be a simple folder name')
    jobs = []
    for case in sorted(root.iterdir(), key=natural):
        if not case.is_dir() or (selected and case.name not in selected):
            continue
        options = config | config.get('cases', {}).get(case.name, {})
        scale_mode = config.get('instant_scale_mode', 'per_case')
        if scale_mode not in ('shared','per_case'):
            raise ValueError('instant_scale_mode must be shared or per_case')
        ranges = dict(config.get('instant_ranges', {}))
        if scale_mode == 'per_case':
            ranges.update(config.get('cases', {}).get(case.name, {}).get('instant_ranges', {}))
        options['instant_ranges'] = ranges
        if options.get('export_mode','instantaneous') not in ('instantaneous','instant_four','mean_four'):
            raise ValueError('export_mode must be instantaneous, instant_four or mean_four')
        for key in ('input_folder', 'output_folder'):
            value = options.get(key, TECPLOT if key == 'input_folder' else RESULTS)
            if Path(value).name != value or value in ('.', '..'):
                raise ValueError(f'{case.name}: {key} must be a simple folder name')
        if options.get('output_folder', RESULTS) == options.get('input_folder', TECPLOT):
            raise ValueError('Input and output folder must differ')
        if not 300 <= int(options.get('width', 1600)) <= 8000 or not 1 <= int(options.get('chunk_size', 25)) <= 1000:
            raise ValueError(f'{case.name}: invalid width or chunk_size')
        if not options.get('enabled', True):
            continue
        if options.get('unit_mode','physical') not in ('physical','pixel'):
            raise ValueError('unit_mode must be physical or pixel')
        if options.get('unit_mode') == 'pixel' and (options.get('calibration_session') or options.get('export_mode') == 'mean_four'):
            raise ValueError('像素模式用于瞬态出图，请清空校准 MAT 并选择瞬态模式。')
        input_name = options.get('input_folder', TECPLOT)
        output_name = options.get('output_folder', RESULTS)
        folder = stage_path(case,'tecplot') if input_name in [TECPLOT,*LAYOUT['tecplot']['aliases']] else case/input_name
        output = stage_path(case,'results') if output_name in [RESULTS,*LAYOUT['results']['aliases']] else case/output_name
        options['input_folder'] = folder.name
        options['output_folder'] = output.name
        if not folder.is_dir():
            continue
        files = sorted(folder.glob('*.dat'), key=natural)
        frozen=config.get('task_input_manifest',{}).get(case.name)
        if frozen is not None:
            files=[]
            for item in frozen['files']:
                p=Path(item['path'])
                if not p.is_file() or p.stat().st_size!=item['size'] or p.stat().st_mtime_ns!=item['mtime_ns']:
                    raise ValueError(f'Saved task input changed or missing: {p}')
                files.append(p)
        if not files:
            continue
        template = resolve(root, options.get('template') or next(iter(options.get('instant_templates',{}).values()), ''))
        if options.get('export_mode') == 'instant_four':
            from src.tecplot.instant_products import selected_products
            options['instant_templates'] = {stem: str(resolve(root, options.get('instant_templates', {}).get(stem) or template))
                                             for stem, *_ in selected_products(options)}
            for stem, path in options['instant_templates'].items():
                if not Path(path).is_file() or Path(path).suffix.lower() != '.lpk':
                    raise ValueError(f'{case.name}: {stem} 的 LPK 模板不存在: {path}')
        session = resolve(root, options['calibration_session']) if options.get('calibration_session') else None
        if frozen is not None:
            if any(digest(options.get('instant_templates', {}).get(stem, '')) != value
                   for stem, value in frozen.get('instant_templates_sha256', {}).items()):
                raise ValueError(f'{case.name}: 瞬态模板已改变，请新建任务')
            if digest(template)!=frozen['template_sha256'] or (digest(session) if session else None)!=frozen['session_sha256']:
                raise ValueError(f'{case.name}: saved task template or calibration changed; create a new task')
        jobs.append({'case': case.name, 'files': files, 'template': template, 'session': session,
                     'output': output, 'options': options})
    if selected and set(selected) - {j['case'] for j in jobs}:
        raise ValueError('Selected cases missing, disabled, or contain no DAT: ' + str(set(selected) - {j['case'] for j in jobs}))
    if not jobs:
        raise ValueError('No cases containing DAT found')
    return config, root, jobs


def run_case(job, mode, limit, stop_path=None, progress=None):
    if job['options'].get('export_mode') == 'instant_four':
        from src.tecplot.instant_products import run_instant_four
        return run_instant_four(job, mode, limit, stop_path, progress, run_single_case)
    if job['options'].get('export_mode', 'instantaneous') == 'mean_four':
        from src.tecplot.mean_products import run_mean_case
        return run_mean_case(job, mode, limit, stop_path, progress, run_single_case)
    # Only existing frozen jobs still use the original single-template renderer.
    if not job['options'].get('task_input_manifest'):
        raise ValueError('新任务请选择瞬态参数或时均四图。')
    if 'png_normal' in job['options'] or 'png_high' in job['options']:
        from src.tecplot.figure_output import run_instant_variants
        return run_instant_variants(job,mode,limit,stop_path,progress,run_single_case)
    return run_single_case(job, mode, limit, stop_path, progress)


def run_single_case(job, mode, limit, stop_path=None, progress=None):
    """Partition batches, but merge ownership and checkpoints into the legacy state."""
    from concurrent.futures import ThreadPoolExecutor,as_completed
    import threading,copy
    from src.tecplot.concurrency import RenderBudget
    options=job['options'];workers=int(options.get('parallel_workers',1))
    budget=options.get('_render_budget') or RenderBudget(workers)
    def stopped():
        return bool((stop_path and Path(stop_path).exists()) or budget.pause.is_set() or
                    (options.get('_case_stop_event') and options['_case_stop_event'].is_set()))
    if workers<=1 or mode!='run':
        with budget.slot():
            if stopped():return dict(case=job['case'],status='stopped',output=str(job['output']))
            return _run_single_case(job,mode,limit,stop_path,progress)
    files=job['files'][:limit] if limit else job['files']
    size=int(options.get('chunk_size',25))
    parts=[files[i:i+size] for i in range(0,len(files),size)]
    if len(parts)<=1:
        with budget.slot():
            if stopped():return dict(case=job['case'],status='stopped',output=str(job['output']))
            return _run_single_case(job,mode,limit,stop_path,progress)
    meta=Path(job['output'])/'.tecplot_queue';meta.mkdir(parents=True,exist_ok=True)
    state_path=meta/'state.json'
    parent=json.loads(state_path.read_text(encoding='utf-8')) if state_path.exists() else dict(frames={})
    lock=threading.RLock();counts=[0]*len(parts)
    def work(index,part):
        with budget.slot():
            if stopped():return dict(status='stopped')
            names={p.name for p in part}
            namespace='b'+hashlib.sha256('\n'.join(p.name for p in part).encode()).hexdigest()[:12]
            with lock:seed={name:copy.deepcopy(value) for name,value in parent['frames'].items() if name in names}
            def commit(state):
                with lock:
                    for name in names:
                        if name in state['frames']:parent['frames'][name]=copy.deepcopy(state['frames'][name])
                        else:parent['frames'].pop(name,None)
                    write_json(state_path,parent)
            def notify(event):
                with lock:
                    counts[index]=len(part)-event.get('pending',len(part))+event.get('done',0)
                    if progress:progress(dict(event,done=sum(counts),pending=len(files),total=len(files),
                        task_done=event.get('done',0),task_total=event.get('pending',len(part)),
                        shard_index=index+1,shard_total=len(parts)))
            opts=dict(options,_render_budget=budget,_parallel_stop_event=budget.pause,
                      _state_namespace=namespace,_seed_frames=seed,_state_hook=commit)
            try:
                result=_run_single_case(dict(job,files=part,options=opts),mode,0,stop_path,notify)
                if result.get('status')!='stopped':notify(dict(case=job['case'],event='shard_done',done=len(part),pending=len(part)))
                return result
            except Exception as exc:
                if options.get('_case_stop_event'):options['_case_stop_event'].set()
                if isinstance(exc,LicenseUnavailable):budget.pause.set()
                raise
    errors=[];results=[]
    with ThreadPoolExecutor(max_workers=min(workers,len(parts))) as pool:
        futures=[pool.submit(work,i,part) for i,part in enumerate(parts)]
        for future in as_completed(futures):
            try:results.append(future.result())
            except Exception as exc:errors.append(exc)
    if errors:raise next((e for e in errors if isinstance(e,LicenseUnavailable)),errors[0])
    return dict(case=job['case'],status='stopped' if any(r.get('status')=='stopped' for r in results) else 'complete',
                output=str(job['output']),processed=sum(counts),total=len(files))


def _run_single_case(job, mode, limit, stop_path=None, progress=None):
    def stopped():
        return ((stop_path is not None and Path(stop_path).exists()) or
                any(job['options'].get(key) is not None and job['options'][key].is_set()
                    for key in ('_case_stop_event','_parallel_stop_event')))

    def report(**event):
        if progress:
            progress(dict(case=job['case'], **event))
    options = job['options']
    def urgent():
        return bool(options.get('_emergency_file') and Path(options['_emergency_file']).exists())
    width = int(options.get('width', 1600))
    save_lpk = bool(options.get('save_lpk', False))
    template, session = job['template'], job['session']
    if not template.is_file() or template.suffix.lower() != '.lpk':
        raise ValueError(f'LPK template missing: {template}')
    if session is not None and not session.is_file():
        raise ValueError(f'Calibration MAT missing: {session}')
    identity = {'template': digest(template), 'session': digest(session) if session else None,
                'width': width, 'save_lpk': save_lpk, 'units': 'px,px/frame' if options.get('unit_mode') == 'pixel' else 'mm,mm/s',
                'renderer_version': 1,
                'code': digest(__file__), 'calibration_code': digest(Path(__file__).with_name('calibration.py'))}
    if options.get('_plot_commands'):
        identity['plot_commands'] = options['_plot_commands']
    if options.get('_particle_signature'):identity['particles']=options['_particle_signature']
    if options.get('_regional_vectors'):
        from src.tecplot.vector_overlay import regional_settings
        identity['regional_vectors']=dict(sampling=regional_settings(options['_regional_vectors']),style=options['_regional_vectors'])
    output = job['output']
    meta = output / '.tecplot_queue'
    if options.get('_state_namespace'):meta=meta/options['_state_namespace']
    meta.mkdir(parents=True, exist_ok=True)
    state_path = meta / 'state.json'
    state = json.loads(state_path.read_text(encoding='utf-8')) if state_path.exists() else {'frames': {}}
    if options.get('_seed_frames'):
        state['frames'].update(options['_seed_frames'])
    def save_state():
        write_json(state_path,state)
        if options.get('_state_hook'):options['_state_hook'](state)
    pending = []
    task_scope=scope_path(options,output)
    saved_scope=json.loads(task_scope.read_text(encoding='utf-8')) if task_scope and task_scope.is_file() else None
    source_files=job['files']
    if saved_scope is not None:
        allowed=set(saved_scope['source_names'])
        source_files=[p for p in source_files if p.name in allowed]
        if len(source_files)!=len(allowed):raise ValueError('Saved task source scope no longer matches inputs')
    for source in source_files:
        stat = source.stat()
        signature = dict(identity, source=str(source), size=stat.st_size, mtime_ns=stat.st_mtime_ns)
        record = state['frames'].get(source.name, {})
        png = output / (source.stem + '.png')
        lpk = output / (source.stem + '.lpk')
        lpk_ok = not save_lpk or (lpk.is_file() and lpk.stat().st_size > 8)
        if record.get('status') == 'exported' and same_render_signature(record.get('signature'),signature) and valid_png(png, width) and lpk_ok:
            continue
        # Existing untracked or outdated results are preserved, never silently replaced.
        owned = same_render_signature(record.get('signature'),signature) and record.get('status') in ('exporting', 'failed','exported')
        if (png.exists() or (save_lpk and lpk.exists())) and not owned:
            raise ValueError(f'Existing result conflicts with queue state: {png}. Move old results or choose another output_folder.')
        pending.append((source, signature))
    if limit and saved_scope is None:
        pending = pending[:limit]
    if task_scope is not None and saved_scope is None:
        write_json(task_scope,dict(source_names=[p.name for p,_ in pending]))
    print(f"{job['case']}: {len(pending)} pending / {len(job['files'])} DAT", flush=True)
    report(event='case_started', pending=len(pending), total=len(job['files']), mode=mode)
    chunk_size = int(options.get('chunk_size', 25))
    failed = 0
    for offset in range(0, len(pending), chunk_size):
        if stopped():
            return {'case': job['case'], 'status': 'stopped', 'processed': offset, 'output': str(output)}
        chunk = pending[offset:offset+chunk_size]
        stage_root = resolve(Path(__file__).parent, options['stage_root']) if options.get('stage_root') else Path(tempfile.gettempdir())
        if not str(stage_root).isascii():
            raise ValueError('stage_root must use an ASCII path for native Tecplot macros')
        stage_root.mkdir(parents=True, exist_ok=True)
        stage = Path(tempfile.mkdtemp(prefix='tecplot_queue_', dir=stage_root))
        import copy
        before={source.name:copy.deepcopy(state['frames'].get(source.name)) for source,_ in chunk}
        journalled=False
        def abort_batch():
            if journalled:
                for source,_ in chunk:
                    for ext in ('.png','.lpk'):
                        target=output/(source.stem+ext)
                        if target.resolve().parent != output.resolve():raise ValueError('Invalid rollback path')
                        target.unlink(missing_ok=True)
                    old=before[source.name]
                    if old is None:state['frames'].pop(source.name,None)
                    else:state['frames'][source.name]=old
                save_state()
            if stage.resolve().parent != stage_root.resolve() or not stage.name.startswith('tecplot_queue_'):
                raise ValueError('Invalid temporary rollback directory')
            for path in stage.iterdir():
                if path.suffix in ('.dat','.png','.lpk'):path.unlink()
            report(event='emergency_stopped',done=offset,pending=len(pending),label='当前批次已丢弃；可从上一检查点继续')
            return dict(case=job['case'],status='stopped',processed=offset,output=str(output))
        shutil.copy2(template, stage / 'template.lpk')
        prepared = []
        expected_names = None
        for i, (source, signature) in enumerate(chunk):
            if urgent():return abort_batch()
            if stopped():
                return {'case': job['case'], 'status': 'stopped', 'processed': offset, 'output': str(output)}
            names, _ = read_header(source)
            if expected_names is None:
                expected_names = names
            elif names != expected_names:
                raise ValueError(f'Variable order differs: {source}')
            cache = options.get('_conversion_cache')
            prepare = cache.prepare if cache is not None else (convert_pixels if options.get('unit_mode') == 'pixel' else convert_mm)
            calibration = prepare(source, stage / f'frame_{i:05d}.dat', session)
            prepared.append({'source': str(source), 'signature': signature, 'conversion': calibration})
            if options.get('_particle_files'):
                shutil.copyfile(options['_particle_files'][source.name],stage/f'tracers_{i:05d}.dat')
            elif options.get('_regional_vectors'):
                from src.tecplot.vector_overlay import write_regional_vectors
                write_regional_vectors(stage/f'frame_{i:05d}.dat',stage/f'tracers_{i:05d}.dat',options['_regional_vectors'],options.get('unit_mode','physical'))
            if i==0 or (i+1)%10==0:
                report(event='preparing',done=offset,pending=len(pending),prepared=i+1,batch_size=len(chunk))
        macro = macro_for(stage, len(chunk), width, save_lpk, options.get('_plot_commands'),options.get('_particle_commands'))
        batch = {'stage': str(stage), 'macro': str(macro), 'mode': mode, 'items': prepared,
                 'output': str(output), 'template': str(template), 'session': str(session) if session else None}
        batch_path = meta / (stage.name.removeprefix('tecplot_queue_') + '.json')
        write_json(batch_path, batch)
        print(f'  {len(chunk)} frames prepared: {macro}', flush=True)
        if mode == 'generate':
            report(event='chunk_done', done=offset+len(chunk), pending=len(pending))
            continue
        if urgent():return abort_batch()
        if stopped():
            return {'case': job['case'], 'status': 'stopped', 'processed': offset, 'output': str(output)}
        exe = Path(options['tecplot_exe'])
        if not exe.is_file():
            raise ValueError(f'Tecplot executable missing: {exe}')
        # Journal ownership before writing results so an interrupted copy is retryable.
        for i, (source, signature) in enumerate(chunk):
            state['frames'][source.name] = {'status': 'exporting', 'signature': signature,
                                           'stage': str(stage), 'conversion': prepared[i]['conversion']}
        save_state()
        journalled=True
        startup = None
        if os.name == 'nt':
            startup = subprocess.STARTUPINFO()
            startup.dwFlags |= subprocess.STARTF_USESHOWWINDOW
            startup.wShowWindow = 0
        error = None
        report(event='rendering',done=offset,pending=len(pending),batch_done=0,batch_size=len(chunk))
        try:
            code = render_native([str(exe), '-b', '-p', str(macro)], stage,
                int(options.get('timeout_seconds',600)), urgent,
                lambda count,elapsed:report(event='rendering',done=offset+min(count,len(chunk)),
                    pending=len(pending),batch_done=min(count,len(chunk)),batch_size=len(chunk),
                    elapsed=elapsed,frames_per_second=count/elapsed if elapsed else 0))
            if code:error=f'Tecplot exit code {code}'
        except EmergencyStop:
            return abort_batch()
        except subprocess.TimeoutExpired as exc:
            error = f'Tecplot 连续 {options.get("timeout_seconds",600)} 秒无新完成图片，已终止停滞进程（本批完成 {getattr(exc,"completed",0)}/{len(chunk)}）'
        native_log = stage / 'batch.log'
        style_error = False
        if native_log.is_file():
            log_text = native_log.read_text(encoding='utf-8', errors='replace').lower()
            style_error = 'cannot support the existing plotting' in log_text
            if style_error:
                error = 'LPK style incompatible with DAT; prepare template using the mm sample data'
        exported_names=[]
        for i, (source, signature) in enumerate(chunk):
            if urgent():return abort_batch()
            png, lpk = stage / f'frame_{i:05d}.png', stage / f'frame_{i:05d}.lpk'
            record = {'signature': signature, 'stage': str(stage), 'conversion': prepared[i]['conversion']}
            good = not style_error and valid_png(png, width)
            if save_lpk:
                if lpk.is_file():
                    with lpk.open('rb') as native_file:good = good and native_file.read(8)==b'#!PK8000'
                else:good=False
            if good:
                # Copy LPK first so interruption cannot leave a PNG without its requested LPK.
                if save_lpk:
                    atomic_copy(lpk, output / (source.stem + '.lpk'))
                atomic_copy(png, output / (source.stem + '.png'))
                record['status'] = 'exported'
                exported_names.append(source.name)
            else:
                record.update(status='failed', error=error or 'Missing/invalid PNG or LPK')
                failed += 1
            state['frames'][source.name] = record
        # Ownership of the whole chunk was committed before rendering. If interrupted
        # here, at most this chunk is retried; stage files remain available until commit.
        if urgent():return abort_batch()
        save_state()
        batch['error'] = error
        write_json(batch_path, batch)
        print(f'  chunk finished; failures: {failed}', flush=True)
        report(event='chunk_done', done=offset+len(exported_names), pending=len(pending), failed=failed,
               source_names=exported_names)
        if options.get('task_save_request'):
            Path(options['task_save_request']).unlink(missing_ok=True)
        if error or failed:
            logs='\n'.join(p.read_text(encoding='utf-8',errors='replace') for p in (stage/'tecplot.log',stage/'batch.log') if p.exists()).lower()
            if re.search(r'licen[cs]',logs) and re.search(r'unavailable|denied|unable|cannot|checkout|check.out|expired|no valid|not found|in use',logs):
                raise LicenseUnavailable(f'Tecplot 许可不可用；检查 {stage}')
            # Avoid thousands of repeated license/render failures. Continue with next case.
            raise RuntimeError(f'{error or "Export incomplete"}; inspect {stage}')
        # Keep metadata and log, discard only temporary DAT/template/PNG/LPK copies after verified export.
        for p in stage.iterdir():
            if p.suffix in ('.dat', '.png', '.lpk'):
                p.unlink()
    return {'case': job['case'], 'status': 'generated' if mode == 'generate' else ('limited' if limit else 'complete'),
            'processed': len(pending), 'total': len(job['files']), 'output': str(output)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config', type=Path, default=Path(__file__).resolve().parents[1] / 'config' / 'default_queue.json')
    parser.add_argument('--mode', choices=['plan', 'generate', 'run'], default='plan')
    parser.add_argument('--cases', nargs='+')
    parser.add_argument('--limit', type=int, default=0, help='Maximum frames per case for a smoke test; 0 = all')
    parser.add_argument('--stop-file', type=Path, help='Stop cooperatively between batches when this file exists')
    parser.add_argument('--emergency-file',type=Path)
    parser.add_argument('--workers',type=int,default=None,help='Native concurrency; 0 auto, missing uses saved setting or serial')
    args = parser.parse_args()
    def progress(event):
        if event.get('case_total') is not None:
            event=dict(event,queue_done=queue_completed+event['case_done'],queue_total=queue_total,
                       case_index=case_index+1,case_count=len(jobs))
        sys.stdout.write('@@QUEUE@@' + json.dumps(event, ensure_ascii=False)+'\n');sys.stdout.flush()
    if args.limit < 0:
        parser.error('--limit must be nonnegative')
    config_path = args.config.resolve()
    config, root, jobs = load_jobs(config_path, args.cases)
    from src.tecplot.instant_products import overlay_mode, selected_products
    from src.tecplot.figure_output import variants
    def image_count(job):
        if job['options'].get('export_mode')!='instant_four':return 0
        n=min(len(job['files']),args.limit) if args.limit else len(job['files'])
        count = len(selected_products(job['options'])) + (overlay_mode(job['options']) != 'none')
        return n * count * len(variants(job['options']))
    queue_total=sum(image_count(j) for j in jobs);queue_completed=0;case_index=0
    from src.tecplot.concurrency import worker_count
    requested_workers=args.workers if args.workers is not None else config.get('parallel_workers',1)
    workers=worker_count(requested_workers)
    for job in jobs:job['options']['_emergency_file']=str(args.emergency_file) if args.emergency_file else None
    if args.mode == 'plan':
        for case_index,job in enumerate(jobs):
            print(f"{job['case']}: {len(job['files'])} DAT -> {job['output']}")
            print(f"  LPK: {job['template']}\n  MAT: {job['session']}")
            names, units = read_header(job['files'][0])
            output_units = 'px, px/frame, 1/frame' if job['options'].get('unit_mode') == 'pixel' else 'mm, mm/s, 1/s'
            print(f'  first frame: {units}; {len(names)} variables; output {output_units}')
            if job['options'].get('export_mode') == 'mean_four':
                print('  Export: 4 mean plots per case -> mean/01_speed_streamlines, 02_u, 03_v, 04_vorticity')
                print('  Color ranges: '+config.get('mean_range_mode','manual'))
            if job['options'].get('export_mode') == 'instant_four':
                print('  Instantaneous batch: '+', '.join(job['options']['instant_templates']))
                for stem,path in job['options']['instant_templates'].items():print(f'    {stem}: {path}')
        print(f'Total: {len(jobs)} cases, {sum(len(j["files"]) for j in jobs)} DAT. No images exported.')
        return 0
    # OS file lock releases automatically on interruption; all configs for one experiment share it.
    # Existing experiments keep their original lock location for compatibility.
    config_folder = root / 'config' if (root / 'config').is_dir() else root / EXPERIMENT_CONFIG
    lock_path = config_folder / '.tecplot_queue.lock'
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    with lock_path.open('a+b') as lock:
        lock.seek(0)
        try:
            if os.name == 'nt':
                import msvcrt
                if lock_path.stat().st_size == 0:
                    lock.write(b'0'); lock.flush(); lock.seek(0)
                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            import errno
            if exc.errno not in (errno.EACCES, errno.EAGAIN, errno.EDEADLK):
                raise
            message='该实验已有 Tecplot 队列正在运行，本次未启动。请等待原任务完成；如需切换任务，请先停止原队列。不要删除锁文件或重复启动。'
            print(message,flush=True)
            print('  Experiment: '+str(root),flush=True)
            progress(dict(event='queue_busy',label=message,lock=str(lock_path)))
            return 75
        summary = []
        try:
            from src.tecplot.auto_ranges import prepare_auto_ranges
            if not prepare_auto_ranges(config_path,config,jobs,args.limit,args.stop_file,progress):
                print('Queue stopped during automatic range sampling. Run again to resume.',flush=True)
                return 0
        except Exception as exc:
            print('FAILED automatic color ranges: '+str(exc),flush=True)
            traceback.print_exc()
            write_json(config_path.parent/'last_queue_run.json',dict(mode=args.mode,limited=args.limit,
                       cases=[dict(case='automatic_ranges',status='failed',error=str(exc))]))
            return 1
        from src.tecplot.concurrency import execute_cases
        def emit(event):
            sys.stdout.write('@@QUEUE@@'+json.dumps(event,ensure_ascii=False)+'\n');sys.stdout.flush()
        def save_summary(cases,effective,license_fallback):
            write_json(config_path.parent/'last_queue_run.json',dict(mode=args.mode,limited=args.limit,
                updated=time.strftime('%Y-%m-%d %H:%M:%S'),cases=cases,requested_workers=requested_workers,
                effective_workers=effective,license_fallback=license_fallback))
        emit(dict(event='parallel_setup',parallel_workers=workers,requested_workers=requested_workers,
                  label=f'请求 {requested_workers or "自动"} → 实际并发上限 {workers}（'+('CPU/内存自动估计' if requested_workers==0 else '手动设置，按逻辑核数限流')+'）'))
        summary,effective,fallback=execute_cases(jobs,run_case,args.mode,args.limit,args.stop_file,emit,
                                                save_summary,workers,image_count)
        save_summary(summary,effective,fallback)
        if args.stop_file and args.stop_file.exists():
            print('Queue stopped safely. Run again to resume.', flush=True)
    return int(any(s['status'] == 'failed' for s in summary))


if __name__ == '__main__':
    raise SystemExit(main())
