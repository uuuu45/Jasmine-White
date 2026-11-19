"""Four instantaneous products per source frame, with resumable native exports."""
from pathlib import Path
import json
import tempfile
import numpy as np

from src.tecplot.figure_output import readable_output, recipe_id, variants
from src.tecplot.mean_products import read_frame, plot_commands
from src.tecplot.task_store import atomic_copy, atomic_json

PRODUCTS = [('speed', '01_速度流线', 'magnitude', 'Instantaneous speed (mm/s)', [0, 600]),
            ('u', '02_U速度', 'u', 'Instantaneous u (mm/s)', [-600, 600]),
            ('v', '03_V速度', 'v', 'Instantaneous v (mm/s)', [-600, 600]),
            ('vorticity', '04_涡量', 'vorticity', 'Instantaneous vorticity (1/s)', [-300, 300])]

OVERLAY_LABELS = {'fixed': '固定速度矢量叠加', 'moving': '移动速度矢量叠加'}


def selected_products(options):
    selected = options.get('instant_modes', [p[0] for p in PRODUCTS])
    if not isinstance(selected, list) or not selected or set(selected) - {p[0] for p in PRODUCTS}:
        raise ValueError('请至少勾选一个有效的瞬态参数。')
    return [p for p in PRODUCTS if p[0] in selected]


def overlay_mode(options):
    mode = options.get('vorticity_overlay', 'none')
    if mode not in ('none', *OVERLAY_LABELS):
        raise ValueError('涡量图只能选择一种速度矢量叠加方式。')
    if not any(product[0] == 'vorticity' for product in selected_products(options)):
        return 'none'
    return mode


def compatible_cache(work,recipe,unit_mode):
    """Validate old cache ownership before reusing a visible version name."""
    from src.tecplot.tecplot_queue import digest
    try:
        facts={Path(s['path']).name:s for s in recipe['sources']}
        calibration_code=digest(Path(__file__).with_name('calibration.py'))
        for quality,width in recipe['qualities']:
            for stem,template in recipe['templates'].items():
                base = Path(work)/quality/stem
                if 'overlay_batch_size' in recipe and stem.startswith('vorticity'):
                    render_dirs = sorted(base.glob('batch_*'))
                else:
                    render_dirs = [base]
                for render in render_dirs:
                    if not compatible_render_cache(render, recipe, stem, template, width, unit_mode,
                                                   facts, calibration_code):
                        return False
        return True
    except (OSError,ValueError,KeyError,TypeError):
        return False


def compatible_render_cache(render, recipe, stem, template, width, unit_mode, facts, calibration_code):
    import hashlib
    state_path=render/'.tecplot_queue/state.json'
    state=json.loads(state_path.read_text(encoding='utf-8')) if state_path.exists() else dict(frames={})
    frames=state['frames']
    expected=dict(template=template,session=recipe['session'],width=width,save_lpk=recipe['save_lpk'],
        units='px,px/frame' if unit_mode=='pixel' else 'mm,mm/s',plot_commands=recipe['commands'][stem],calibration_code=calibration_code)
    if stem=='vorticity' and 'particles' in recipe:
        identity=dict(options=recipe['particles'],sources=recipe['sources'],unit_mode=unit_mode,session=recipe['session'])
        expected['particles']=hashlib.sha256(json.dumps(identity,sort_keys=True).encode()).hexdigest()
    if 'vector_sampling' in recipe and stem == ('vorticity_fixed' if 'overlay_batch_size' in recipe else 'vorticity'):
        sampling=dict(recipe['vector_sampling']);style=sampling.pop('style')
        expected['regional_vectors']=dict(sampling=sampling,style=style)
    if stem == 'vorticity_moving':
        expected['particles'] = recipe_id(recipe)
    for name,record in frames.items():
        if name not in facts:return False
        signature=record.get('signature',{});fact=facts[name]
        if any(signature.get(k)!=v for k,v in expected.items()):return False
        if signature.get('renderer_version',1)!=1:return False
        if any(signature.get(k)!=fact[k if k!='source' else 'path'] for k in ('source','size','mtime_ns')):return False
        if any(k in signature and k not in expected for k in ('particles','regional_vectors')):return False
    for image in [*render.glob('*.png'),*render.glob('*.lpk')]:
        record=frames.get(image.stem+'.dat',{})
        if record.get('status') not in ('exported','exporting','failed'):return False
    return True


def run_instant_four(job, mode, limit, stop_path, progress, run_single):
    from src.tecplot.conversion_cache import ConversionCache
    from src.tecplot.tecplot_queue import convert_mm, convert_pixels
    # One bounded cache shared by all products and resolutions, removed on return.
    with tempfile.TemporaryDirectory(prefix='tecplot_convert_') as folder:
        convert = convert_pixels if job['options'].get('unit_mode') == 'pixel' else convert_mm
        cache = ConversionCache(folder, job['session'], convert)
        cached_job = dict(job, options=dict(job['options'], _conversion_cache=cache))
        result = _run_instant_four(cached_job, mode, limit, stop_path, progress, run_single)
        print(f'Conversion cache: {cache.hits} reused frames; {cache.used/1024**2:.1f} MiB temporary data', flush=True)
        return result


def _run_instant_four(job, mode, limit, stop_path, progress, run_single):
    from src.tecplot.tecplot_queue import digest
    options = job['options']
    products = selected_products(options)
    files = job['files'][:limit] if limit else job['files']
    unit_mode = options.get('unit_mode', 'physical')
    names, shape, data, calibration = read_frame(files[0], job['session'], unit_mode=unit_mode)
    reference = data[:, [names.index('x'), names.index('y')]]
    if not np.isfinite(reference).all():
        raise ValueError('Non-finite grid coordinates')
    qualities = variants(options)
    commands = {stem: plot_commands(names, reference, var,
                title.replace('mm/s','px/frame').replace('1/s','1/frame') if unit_mode == 'pixel' else title,
                options.get('instant_ranges', {}).get(var, default), var == 'magnitude', unit_mode=unit_mode)
                for stem, label, var, title, default in products}
    if options.get('instant_range_saturation_note', False):
        for command_list in commands.values():
            command_list += ['$!ATTACHTEXT', ' ANCHORPOS {X=12 Y=92}',
                             ' TEXTSHAPE {SIZEUNITS=FRAME HEIGHT=1.4}',
                             ' TEXT="Fixed range; out-of-range values saturated"']
    overlay = overlay_mode(options)
    overlay_stem = 'vorticity_' + overlay
    plain = commands.get('vorticity', [])
    if overlay != 'none':
        commands[overlay_stem] = plain.copy()
        products.append((overlay_stem, '05_涡量_' + OVERLAY_LABELS[overlay], *products[-1][2:]))
    vector_stem = 'vorticity' if overlay == 'none' else overlay_stem
    legacy = 'vorticity_overlay' not in options
    particle_options=options.get('vorticity_particles',{}) if legacy else {}
    vector_options=options.get('vorticity_vectors',{})
    if overlay == 'fixed':
        vector_options = dict(vector_options, enabled=True)
    elif not legacy:
        vector_options = dict(vector_options, enabled=False)
    regional_vectors=overlay != 'moving' and vector_options.get('enabled',False) and vector_options.get('sampling_mode')=='regional'
    use_particles=bool(particle_options.get('enabled',False) and 'vorticity' in commands)
    if use_particles:
        from src.tecplot.particles import settings as particle_settings
        particle_recipe=particle_settings(particle_options,unit_mode)
        commands['vorticity'] += ['$!FIELDLAYERS SHOWVECTOR=NO', '$!GLOBALTWODVECTOR REFVECTOR {SHOW=NO}',
            '$!ATTACHTEXT',' ANCHORPOS {X=48 Y=93}',' TEXTSHAPE {SIZEUNITS=FRAME HEIGHT=1.7}',
            ' TEXT="Synthetic tracers: unsteady U,V advection"']
    elif vector_stem in commands and overlay != 'moving':
        from src.tecplot.vector_overlay import vector_commands
        commands[vector_stem] += vector_commands(dict(vector_options,enabled=False) if regional_vectors else vector_options, unit_mode)
    templates = {stem: Path(options.get('instant_templates', {}).get(stem, job['template']))
                 for stem, *_ in products}
    if overlay != 'none':
        templates[overlay_stem] = templates['vorticity']
    recipe = dict(version=1, templates={k: digest(v) for k, v in templates.items()},
                  session=digest(job['session']) if job['session'] else None,
                  sources=[dict(path=str(p), size=p.stat().st_size, mtime_ns=p.stat().st_mtime_ns)
                           for p in files], qualities=qualities, commands=commands,
                  save_lpk=bool(options.get('save_lpk', False)))
    if use_particles:recipe['particles']=particle_recipe
    elif regional_vectors:
        from src.tecplot.vector_overlay import regional_settings
        recipe['vector_sampling']=dict(regional_settings(vector_options),style=vector_options)
    if overlay == 'moving':
        from src.tecplot import moving_vectors
        recipe['moving_vectors'] = moving_vectors.settings(options.get('moving_vectors', {}), unit_mode)
        recipe['moving_vectors_code'] = [digest(Path(moving_vectors.__file__)),
                                         digest(Path(__file__).with_name('particles.py'))]
    batch_size = int(options.get('chunk_size', 25))
    if overlay != 'none':
        recipe['overlay_batch_size'] = batch_size
    sizes = '+'.join(str(w) for _, w in qualities)
    selected = selected_products(options)
    selection = '四参数' if len(selected)==4 else '+'.join(p[0] for p in selected)
    cache_root=job['output']/'.instant_four'
    output = readable_output(job['output'], recipe, f'瞬态_{selection}_{sizes}px',
        reserved_roots=[cache_root],reuse_guard=lambda name:compatible_cache(cache_root/name,recipe,unit_mode))
    # Keep the render recipe/work path stable so saved tasks can reuse frames.
    work = job['output'] / '.instant_four' / output.name
    results = []
    atomic_json(output / '设置与来源.json', dict(recipe=recipe, frame_count=len(files),
                modes=[label for _, label, *_ in products], work=str(work),
                image_layout='参数/分辨率/原始帧名.png'))
    import threading
    from concurrent.futures import ThreadPoolExecutor, as_completed
    from src.tecplot.concurrency import RenderBudget, LicenseUnavailable
    workers=int(options.get('parallel_workers',1))
    budget=options.get('_render_budget') or RenderBudget(workers)
    case_stop=threading.Event()
    job=dict(job,options=dict(options,_case_stop_event=case_stop,_parallel_stop_event=budget.pause))
    options=job['options']
    emergency = options.get('_emergency_file')
    def stopped():
        return bool((stop_path and Path(stop_path).exists()) or
                    (emergency and Path(emergency).exists()) or case_stop.is_set() or budget.pause.is_set())
    particle_files=particle_signature=particle_styles=None
    if use_particles:
        from src.tecplot.particles import prepare,commands as particle_commands
        def particle_progress(event):
            if progress:progress(dict(event,case=job['case']))
        prepared=prepare(files,job['session'],unit_mode,particle_options,job['output']/'.particle_tracks',stopped,particle_progress)
        if prepared is None:return dict(case=job['case'],status='stopped',output=str(output))
        particle_files,particle_signature,particle_settings=prepared
        particle_styles=particle_commands(particle_settings)
    tasks=[(qi,quality,width,pi,product) for qi,(quality,width) in enumerate(qualities)
           for pi,product in enumerate(products)]
    progress_by_batch = {}
    progress_lock = threading.RLock()
    def render_product(task, sources=files, batch_index=None, moving_files=None):
        quality_index,quality,width,product_index,product=task
        stem,label,*_=product
        if stopped():
            return dict(status='stopped', output=str(output))
        render = work / quality / stem
        if batch_index is not None:
            render /= f'batch_{batch_index:06d}'
        subjob = dict(job, files=sources, template=templates[stem], output=render,
                      options=dict(options, export_mode='instantaneous', width=width,
                                   _plot_commands=commands[stem], _render_budget=budget))
        if use_particles and stem=='vorticity':
            subjob['options'].update(_particle_files=particle_files,_particle_signature=particle_signature,_particle_commands=particle_styles)
        elif regional_vectors and stem==vector_stem:
            from src.tecplot.vector_overlay import regional_commands
            subjob['options'].update(_regional_vectors=vector_options,_particle_commands=regional_commands(vector_options,unit_mode))
        elif moving_files is not None:
            subjob['options'].update(_particle_files=moving_files, _particle_signature=moving_signature,
                                     _particle_commands=moving_vectors.commands(recipe['moving_vectors'], unit_mode))
        print(f'Instantaneous {label} {width}px -> {output}', flush=True)
        sources_by_name = {source.name: source for source in sources}
        expected_count = len(sources)
        destination = output / label / f'{quality}_{width}px'
        def publish(source_names=None):
            published = sources if source_names is None else [sources_by_name[name] for name in source_names]
            for source in published:
                for ext in ('.png', '.lpk') if options.get('save_lpk') else ('.png',):
                    src = render / (source.stem + ext)
                    target = destination / (source.stem + ext)
                    if src.is_file() and (not target.is_file() or src.stat().st_mtime_ns > target.stat().st_mtime_ns):
                        atomic_copy(src, target)
                    # Relocate old published copies only when they match the
                    # new delivery, leaving edited files untouched.
                    legacy = output / f'{source.stem}_{label}_{width}px{ext}'
                    if legacy.is_file() and target.is_file() and digest(legacy) == digest(target):
                        legacy.unlink()
        def notify(event):
            event={'case':job['case'],**event}
            if mode == 'run' and event.get('event') == 'chunk_done':
                publish(event.get('source_names'))
            if progress:
                completed=expected_count-event.get('pending',expected_count)+event.get('done',0)
                with progress_lock:
                    progress_by_batch[(quality_index,product_index,batch_index)] = completed
                    if batch_index is not None:
                        event = dict(event, shard_index=batch_index + 1, shard_total=len(parts),
                                     task_done=completed, task_total=expected_count)
                    progress(dict(event, label=f'{label}（参数 {product_index+1}/{len(products)}）', phase='instant_four',
                        product_index=product_index+1,product_total=len(products),quality=quality,width=width,
                        case_done=sum(progress_by_batch.values()),case_total=len(tasks)*len(files)))
        result = run_single(subjob, mode, 0, stop_path, notify)
        if mode == 'run':
            publish()
        if result.get('status') != 'stopped':
            notify(dict(event='shard_done' if batch_index is not None else 'product_done',
                        done=expected_count,pending=expected_count))
        return result
    def execute(render):
        if stopped():return dict(status='stopped',output=str(output))
        try:return render()
        except Exception as exc:
            case_stop.set()
            if isinstance(exc,LicenseUnavailable):budget.pause.set()
            raise
    def run_tasks(renders):
        if workers == 1:
            return [execute(render) for render in renders]
        results = [None] * len(renders)
        errors = []
        with ThreadPoolExecutor(max_workers=min(workers, len(renders))) as pool:
            futures = {pool.submit(execute, render): i for i, render in enumerate(renders)}
            for future in as_completed(futures):
                try:
                    results[futures[future]] = future.result()
                except Exception as exc:
                    errors.append(exc)
        if errors:
            raise next((e for e in errors if isinstance(e, LicenseUnavailable)), errors[0])
        return results

    if overlay == 'none':
        results = run_tasks([lambda task=task: render_product(task) for task in tasks])
    else:
        # Prepare the sequence once. Native rendering shares the existing process
        # budget; a batch can publish the plain image before its own overlay starts.
        moving_signature = recipe_id(recipe)
        parts = [files[i:i + batch_size] for i in range(0, len(files), batch_size)]
        plain_tasks = {task[0]: task for task in tasks if task[-1][0] == 'vorticity'}
        overlay_tasks = {task[0]: task for task in tasks if task[-1][0] == overlay_stem}
        with tempfile.TemporaryDirectory(prefix='tecplot_moving_') as folder, ThreadPoolExecutor(max_workers=1) as prep:
            tracks = None
            if overlay == 'moving':
                def prepare_tracks():
                    def notify(event):
                        if progress:
                            with progress_lock:
                                progress(dict(event, case=job['case'], product_index=None, quality=None,
                                              case_done=sum(progress_by_batch.values()), case_total=len(tasks)*len(files)))
                    return moving_vectors.prepare(files, job['session'], unit_mode, recipe['moving_vectors'],
                                                  folder, stopped, notify)
                tracks = prep.submit(prepare_tracks)

            def render_pair(qi, index):
                first = render_product(plain_tasks[qi], parts[index], index)
                if first.get('status') == 'stopped' or stopped():
                    return [first, dict(status='stopped', output=str(output))]
                paths = tracks.result() if tracks is not None else None
                if tracks is not None and paths is None:
                    return [first, dict(status='stopped', output=str(output))]
                return [first, render_product(overlay_tasks[qi], parts[index], index, paths)]

            renders = [lambda qi=qi, index=index: render_pair(qi, index)
                       for index in range(len(parts)) for qi in plain_tasks]
            renders.extend(lambda task=task: [render_product(task)] for task in tasks
                           if task[-1][0] not in ('vorticity', overlay_stem))
            results = [item for result in run_tasks(renders) for item in
                       (result if isinstance(result, list) else [result])]
    if any(r.get('status')=='stopped' for r in results):
        return dict(case=job['case'],status='stopped',output=str(output),products=results)
    report = dict(case=job['case'], status='generated' if mode == 'generate' else 'complete',
                  output=str(output), frame_count=len(files), products=results)
    atomic_json(output / '完成报告.json', report)
    return report
