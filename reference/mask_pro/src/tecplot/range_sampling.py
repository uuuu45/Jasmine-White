"""Random 5% frame sampling to suggest manually reviewed mean color limits."""
import copy
import math
from pathlib import Path
import random
import secrets

import numpy as np

from src.tecplot.mean_products import aggregate
from src.tecplot.task_store import atomic_json
from src.tecplot.tecplot_queue import load_jobs,digest


def nice_upper(value):
    if not math.isfinite(value) or value<0:raise ValueError('Invalid range statistic')
    if value==0:return 1.0
    power=10**math.floor(math.log10(value));scaled=value/power
    return next(factor*power for factor in (1,2,2.5,4,5,8,10) if scaled<=factor+1e-12)


def describe_fields(npz):
    with np.load(npz) as data:
        valid=data['display_valid'].astype(bool)
        arrays=dict(magnitude=np.hypot(data['u'],data['v']),u=data['u'],v=data['v'],vorticity=data['vorticity'])
        result={}
        for name,a in arrays.items():
            values=a[valid & np.isfinite(a)]
            if not len(values):raise ValueError('No valid mean values for '+name)
            result[name]=dict(count=int(values.size),minimum=float(values.min()),maximum=float(values.max()),
                              p01=float(np.quantile(values,.01)),p99=float(np.quantile(values,.99)),
                              absolute_p99=float(np.quantile(abs(values),.99)))
    return result


def recommend(cases):
    suggestions={}
    for name in ('magnitude','u','v','vorticity'):
        stats=[case['fields'][name] for case in cases if case.get('status')=='complete']
        if not stats:continue
        robust=nice_upper(max(s['p99'] if name=='magnitude' else s['absolute_p99'] for s in stats))
        full=nice_upper(max(max(abs(s['minimum']),abs(s['maximum'])) for s in stats))
        suggestions[name]=dict(robust=[0 if name=='magnitude' else -robust,robust],
                               full=[0 if name=='magnitude' else -full,full])
    return suggestions


def sample_ranges(config,output,limit=0,seed=None,progress=None,stop_path=None,jobs=None):
    output=Path(output);output.mkdir(parents=True,exist_ok=True)
    data=copy.deepcopy(config)
    for key in ('task_input_manifest','task_state_dir','task_save_request'):data.pop(key,None)
    data['template']=data.get('template') or 'unused_for_sampling.lpk'
    for options in data.get('cases',{}).values():options['template']=options.get('template') or data['template']
    snapshot=output/'sampling_config.json';atomic_json(snapshot,data)
    if jobs is None:_,_,jobs=load_jobs(snapshot,None)
    seed=secrets.randbits(32) if seed is None else int(seed);rng=random.Random(seed);cases=[]
    for index,job in enumerate(jobs,1):
        if stop_path and Path(stop_path).exists():break
        eligible=job['files'][:limit] if limit else job['files']
        count=max(1,math.ceil(len(eligible)*.05))
        positions=sorted(rng.sample(range(len(eligible)),count));chosen=[eligible[i] for i in positions]
        item=dict(case=job['case'],eligible_frames=len(eligible),sampled_frames=count,
                  sample_fraction=count/len(eligible),selected_files=[dict(path=str(p),size=p.stat().st_size,mtime_ns=p.stat().st_mtime_ns) for p in chosen],
                  calibration_session=str(job['session']) if job['session'] else None,
                  calibration_sha256=digest(job['session']) if job['session'] else None)
        try:
            if progress:progress(dict(case=job['case'],index=index,total=len(jobs),sampled=count,eligible=len(eligible)))
            field=output/job['case']/'sample_mean.dat'
            result=aggregate(chosen,job['session'],field,stop_path=stop_path,
                             min_valid_fraction=float(job['options'].get('mean_min_valid_fraction',0)))
            if result is None:break
            item.update(status='complete',fields=describe_fields(field.with_suffix('.npz')))
        except Exception as exc:item.update(status='failed',error=str(exc))
        cases.append(item)
        atomic_json(output/'sampling_progress.json',dict(seed=seed,cases=cases))
    report=dict(seed=seed,requested_fraction=.05,status='cancelled' if stop_path and Path(stop_path).exists() else 'complete',
                estimator='mean velocity from randomly selected frames; vorticity from derivatives of that sample mean',
                robust_method='speed P99; signed quantities absolute P99; rounded outward; maximum limit across selected successful cases',
                full_method='sample-mean min/max rounded outward; not a guarantee for the full dataset',
                note='Suggestions only. They do not change data or saved color limits until the user explicitly saves the dialog.',
                cases=cases,suggestions=recommend(cases))
    atomic_json(output/'range_recommendations.json',report);return report
