"""Durable local task snapshots and file commits for restart/resume."""
import copy
import datetime
import errno
import hashlib
import json
import os
from pathlib import Path
import shutil
import tempfile
import threading
import time
import uuid

_lock=threading.RLock()


def _retry_windows(action):
    # Windows readers/virus scanners can briefly open a file without SHARE_DELETE.
    # Keep the previous checkpoint intact until the atomic replacement succeeds.
    deadline=time.monotonic()+3
    delay=.01
    while True:
        try:
            return action()
        except PermissionError as exc:
            transient=getattr(exc,'winerror',None) in (5,32,33) or (os.name=='nt' and exc.errno==errno.EACCES)
            if not transient or time.monotonic()>=deadline:
                raise
            time.sleep(delay)
            delay=min(.1,delay*2)


def read_json(path):
    # Opening a Windows target can also fail briefly during atomic replacement.
    return _retry_windows(lambda:json.loads(Path(path).read_text(encoding='utf-8')))


def atomic_write(path,writer,binary=False):
    path=Path(path);path.parent.mkdir(parents=True,exist_ok=True)
    mode='wb' if binary else 'w'
    kwargs={} if binary else dict(encoding='utf-8',newline='\n')
    tmp=None
    try:
        with tempfile.NamedTemporaryFile(mode=mode,dir=path.parent,prefix='.atomic_',suffix='.tmp',delete=False,**kwargs) as f:
            tmp=Path(f.name);writer(f);f.flush();os.fsync(f.fileno())
        _retry_windows(lambda:os.replace(tmp,path))
    finally:
        if tmp and tmp.exists():tmp.unlink()


def atomic_json(path,value):
    atomic_write(path,lambda f:json.dump(value,f,ensure_ascii=False,indent=2))


def atomic_copy(source,destination):
    def copy(f):
        with Path(source).open('rb') as src:shutil.copyfileobj(src,f,1024*1024)
    atomic_write(destination,copy,binary=True)


def utc_now():return datetime.datetime.now(datetime.timezone.utc).isoformat()


def remove_tracer_settings(config):
    config.pop('vorticity_particles', None)
    for options in config.get('cases', {}).values():
        options.pop('vorticity_particles', None)


def create_task(storage_root,config,mode,limit):
    from src.tecplot.tecplot_queue import load_jobs,digest
    data=copy.deepcopy(config)
    for key in ('task_input_manifest','task_state_dir','task_save_request'):data.pop(key,None)
    folder=Path(storage_root)/'ui_jobs'/(datetime.datetime.now().strftime('%Y%m%d_%H%M%S')+'_'+uuid.uuid4().hex[:6])
    folder.mkdir(parents=True)
    path=folder/'config.json'
    atomic_json(path,data)
    data,_,jobs=load_jobs(path,None)
    manifest={}
    for job in jobs:
        manifest[job['case']]=dict(template_sha256=digest(job['template']),
            instant_templates_sha256={stem:digest(path) for stem,path in job['options'].get('instant_templates',{}).items()},
            session_sha256=digest(job['session']) if job['session'] else None,
            files=[dict(path=str(p),size=p.stat().st_size,mtime_ns=p.stat().st_mtime_ns) for p in job['files']])
    data['task_input_manifest']=manifest
    data['task_state_dir']=str(folder/'scope')
    data['task_save_request']=str(folder/'save.request')
    atomic_json(path,data)
    task=dict(version=1,task_dir=str(folder),config=str(path),mode=mode,limit=limit,
              status='saved',created=utc_now(),updated=utc_now(),attempts=0,
              selected_cases=[j['case'] for j in jobs])
    atomic_json(folder/'task.json',task)
    atomic_json(Path(storage_root)/'ui_tasks/last_task.json',dict(task_dir=str(folder)))
    return task


def update_task(folder,**changes):
    with _lock:
        path=Path(folder)/'task.json'
        task=json.loads(path.read_text(encoding='utf-8'))
        task.update(changes,updated=utc_now());atomic_json(path,task);return task


def last_task(storage_root):
    pointer=Path(storage_root)/'ui_tasks/last_task.json'
    if not pointer.is_file():return None
    folder=Path(json.loads(pointer.read_text(encoding='utf-8'))['task_dir'])
    task=json.loads((folder/'task.json').read_text(encoding='utf-8'))
    if not Path(task['config']).is_file():raise ValueError('Saved task configuration is missing: '+task['config'])
    return task


def scope_path(options,output):
    root=options.get('task_state_dir')
    if not root:return None
    identity=str(Path(output).resolve())
    if options.get('_state_namespace'):identity+='|'+options['_state_namespace']
    key=hashlib.sha256(identity.encode('utf-8')).hexdigest()
    return Path(root)/(key+'.json')
