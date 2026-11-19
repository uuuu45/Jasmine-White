"""Apply one reproducible, sampled color scale to a whole mean-plot queue."""
import copy
import json
import math
from pathlib import Path
import secrets

from src.tecplot.figure_output import recipe_id
from src.tecplot.task_store import atomic_json
from src.tecplot.color_scale import normalize_ranges


def prepare_auto_ranges(config_path,config,jobs,limit=0,stop_path=None,progress=None):
    from src.tecplot.range_sampling import sample_ranges
    from src.tecplot.tecplot_queue import digest,resolve
    mode=config.get('mean_range_mode','manual')
    if mode=='manual':return True
    if mode not in ('auto_robust','auto_full'):raise ValueError('Unknown mean_range_mode: '+str(mode))
    mean_jobs=[j for j in jobs if j['options'].get('export_mode')=='mean_four']
    if not mean_jobs:return True
    identity=dict(version=1,mode=mode,cases=[dict(case=j['case'],
        session=digest(j['session']) if j['session'] else None,
        min_valid_fraction=j['options'].get('mean_min_valid_fraction',0),
        sources=[dict(path=str(p),size=p.stat().st_size,mtime_ns=p.stat().st_mtime_ns)
                 for p in (j['files'][:limit] if limit else j['files'])]) for j in mean_jobs])
    folder=Path(config_path).parent/'auto_ranges'/recipe_id(identity)
    state_path=folder/'state.json';report_path=folder/'range_recommendations.json'
    state=json.loads(state_path.read_text(encoding='utf-8')) if state_path.is_file() else {}
    if state.get('identity')!=identity:
        state=dict(identity=identity,seed=secrets.randbits(32),status='pending')
        atomic_json(state_path,state)
    cached=state.get('status')=='complete' and report_path.is_file() and state.get('report_sha256')==digest(report_path)
    if cached:
        print('Reusing saved automatic color ranges (same task and sample).',flush=True)
        report=json.loads(report_path.read_text(encoding='utf-8'))
    else:
        print('Automatic color ranges: random 5% of each selected case; calibrated sample means.',flush=True)
        data=copy.deepcopy(config)
        data['experiment_root']=str(resolve(Path(config_path).parent,data['experiment_root']))
        def notify(e):
            print(f"  Sampling {e['case']}: {e['sampled']}/{e['eligible']} frames",flush=True)
            if progress:progress(dict(event='range_sample',case=e['case'],done=e['index']-1,pending=e['total'],label='随机5%推荐色标'))
        report=sample_ranges(data,folder,limit=limit,seed=state['seed'],progress=notify,stop_path=stop_path,jobs=mean_jobs)
    if report['status']=='cancelled' or (stop_path and Path(stop_path).exists()):return False
    failures=[c['case']+': '+c.get('error','incomplete') for c in report['cases'] if c.get('status')!='complete']
    if failures or {c['case'] for c in report['cases']}!={j['case'] for j in mean_jobs}:
        raise ValueError('Automatic ranges require all selected mean cases to succeed: '+'; '.join(failures))
    key='robust' if mode=='auto_robust' else 'full'
    ranges=normalize_ranges({name:report['suggestions'][name][key] for name in ('magnitude','u','v','vorticity')})
    if any(len(pair)!=2 or not all(math.isfinite(v) for v in pair) or pair[0]>=pair[1] for pair in ranges.values()):
        raise ValueError('Invalid automatic color ranges')
    state.update(status='complete',ranges=ranges,report_sha256=digest(report_path))
    atomic_json(state_path,state)
    effective=copy.deepcopy(config);effective['mean_ranges']=ranges
    effective['mean_range_mode']='manual';effective['auto_range_record']=str(report_path)
    effective['experiment_root']=str(resolve(Path(config_path).parent,effective['experiment_root']))
    for job in mean_jobs:
        job['options']=dict(job['options'],mean_ranges=ranges,figure_layout=job['options'].get('figure_layout','independent'))
        settings=effective.setdefault('cases',{}).setdefault(job['case'],{})
        settings.update(mean_ranges=ranges,figure_layout=job['options']['figure_layout'],
                        template=str(job['template']),calibration_session=str(job['session']) if job['session'] else None)
    # Kept alongside the original config, so its remaining relative paths retain their meaning.
    atomic_json(Path(config_path).parent/'auto_range_effective_config.json',effective)
    print('Applied shared automatic ranges: '+json.dumps(ranges,ensure_ascii=False),flush=True)
    print('  Sampling record: '+str(report_path),flush=True)
    if progress:progress(dict(event='range_limits',case='全部所选时均工况',done=len(mean_jobs),pending=len(mean_jobs),
                              label='自动色标已应用',ranges=ranges,record=str(report_path)))
    return True
