"""Deterministic synthetic tracers in an unsteady measured velocity field."""
import hashlib
import json
import math
from pathlib import Path
import re
import numpy as np
from src.tecplot.task_store import atomic_json,atomic_write,read_json

VERSION=1


def settings(options,unit_mode):
    result=dict(count=600,frame_step=1,substeps=4,max_age=180,seed=1106,trail_frames=5,size=.26)
    result.update({k:v for k,v in options.items() if k!='enabled'})
    for key,lo,hi in [('count',10,10000),('substeps',1,128),('max_age',10,10000),('seed',0,2**32-1),('trail_frames',0,20)]:
        value=result[key]
        if isinstance(value,bool) or int(value)!=value or not lo<=value<=hi:raise ValueError(f'粒子 {key} 应为 {lo}～{hi} 的整数')
        result[key]=int(value)
    dt=result['frame_step'] if unit_mode=='pixel' else result.get('frame_dt_seconds')
    if dt is None:raise ValueError('物理单位的粒子动画必须指定 frame_dt_seconds（相邻 DAT 的时间间隔）')
    if not math.isfinite(float(dt)) or float(dt)<=0:raise ValueError('相邻 DAT 的时间间隔必须为正数')
    result['frame_step']=float(result['frame_step'])
    if not math.isfinite(float(result['size'])) or not .05<=result['size']<=2:raise ValueError('粒子 size 应为 0.05～2（画幅百分比）')
    result['dt']=float(dt);result['algorithm_version']=VERSION
    return result


class Flow:
    def __init__(self,names,shape,data):
        x=data[:,names.index('x')].reshape(shape);y=data[:,names.index('y')].reshape(shape)
        if not np.allclose(x,x[0]) or not np.allclose(y,y[:,0,None]):raise ValueError('粒子推进需要规则矩形 PIV 网格')
        self.x=x[0].copy();self.y=y[:,0].copy()
        self.velocity=data[:,[names.index('u'),names.index('v')]].reshape((*shape,2)).copy()
        valid=np.isfinite(self.velocity).all(axis=2)
        if 'isNaN' in names:valid &= data[:,names.index('isNaN')].reshape(shape)==0
        if np.all(np.diff(self.x)<0):self.x=self.x[::-1];self.velocity=self.velocity[:,::-1];valid=valid[:,::-1]
        if np.all(np.diff(self.y)<0):self.y=self.y[::-1];self.velocity=self.velocity[::-1];valid=valid[::-1]
        if not np.isfinite(self.x).all() or not np.isfinite(self.y).all() or not (np.diff(self.x)>0).all() or not (np.diff(self.y)>0).all():raise ValueError('粒子网格坐标必须有限且单调')
        self.cells=valid[:-1,:-1]&valid[1:,:-1]&valid[:-1,1:]&valid[1:,1:]
        self.spacing=min(np.diff(self.x).min(),np.diff(self.y).min())
        self.max_speed=np.linalg.norm(self.velocity[valid],axis=1).max(initial=0)

    def sample(self,points):
        finite=np.isfinite(points).all(axis=1);p=np.where(finite[:,None],points,0)
        i=np.searchsorted(self.x,p[:,0],side='right')-1;j=np.searchsorted(self.y,p[:,1],side='right')-1
        inside=finite&(i>=0)&(j>=0)&(i<len(self.x)-1)&(j<len(self.y)-1)
        i=np.clip(i,0,len(self.x)-2);j=np.clip(j,0,len(self.y)-2)
        valid=inside&self.cells[j,i]
        a=((p[:,0]-self.x[i])/(self.x[i+1]-self.x[i]))[:,None]
        b=((p[:,1]-self.y[j])/(self.y[j+1]-self.y[j]))[:,None]
        v=(1-a)*(1-b)*self.velocity[j,i]+a*(1-b)*self.velocity[j,i+1]+(1-a)*b*self.velocity[j+1,i]+a*b*self.velocity[j+1,i+1]
        return np.where(valid[:,None],v,0),valid

    def seed(self,count,rng):
        cells=np.argwhere(self.cells)
        if not len(cells):raise ValueError('没有可用于示踪粒子的有效网格单元')
        j,i=cells[rng.integers(0,len(cells),count)].T
        r=rng.uniform(.03,.97,(count,2))
        return np.column_stack([self.x[i]+r[:,0]*(self.x[i+1]-self.x[i]),self.y[j]+r[:,1]*(self.y[j+1]-self.y[j])])


def advance(points,first,second,dt,substeps):
    if not np.array_equal(first.x,second.x) or not np.array_equal(first.y,second.y):raise ValueError('相邻帧的网格坐标不同，不能连续推进粒子')
    # Each particle has its own adaptive step. A remote PIV outlier must not
    # shrink every trajectory's time step or permit a jump through a wall.
    p=points.copy();alive=np.ones(len(p),bool);elapsed=np.zeros(len(p))
    def velocity(q,t):
        a,va=first.sample(q);b,vb=second.sample(q)
        return (1-t[:,None])*a+t[:,None]*b,va&vb
    for _ in range(512):
        indices=np.flatnonzero(alive&(elapsed<dt*(1-1e-12)))
        if not len(indices):break
        q=p[indices];t=elapsed[indices];v,ok=velocity(q,t/dt)
        h=np.minimum(np.minimum(dt/substeps,dt-t),.25*first.spacing/np.maximum(1e-15,np.linalg.norm(v,axis=1)))
        for refine in range(16):
            mid=q+h[:,None]*.5*v;vm,om=velocity(mid,(t+h*.5)/dt)
            displacement=h[:,None]*vm
            too_far=np.linalg.norm(displacement,axis=1)>.35*first.spacing
            if not too_far.any():break
            h[too_far]*=.5
        nxt=q+displacement;_,on=velocity(nxt,(t+h)/dt)
        keep=ok&om&on&~too_far
        alive[indices]=keep;p[indices]=np.where(keep[:,None],nxt,np.nan);elapsed[indices]+=h
    alive &= elapsed>=dt*(1-1e-12)
    p[~alive]=np.nan
    return p,alive


def commands(options):
    count=options['trail_frames']+2
    result=['$!FIELDLAYERS SHOWVECTOR=NO SHOWSCATTER=YES TWODDRAWORDER=BYLAYER',
            '$!GLOBALTWODVECTOR REFVECTOR {SHOW=NO}',
            '$!GLOBALSCATTER REFSCATSYMBOL {SHOW=NO}',
            '$!FIELDMAP [1] SCATTER {SHOW=NO}',
            f'$!FIELDMAP [2-{count}] CONTOUR {{SHOW=NO}} MESH {{SHOW=NO}} SHADE {{SHOW=NO}} EDGELAYER {{SHOW=NO}} VECTOR {{SHOW=NO}} EFFECTS {{USEVALUEBLANKING=NO}} POINTS {{POINTSTOPLOT=ALLNODES IJKSKIP {{I=1 J=1 K=1}}}}']
    for index in range(options['trail_frames']+1):
        size=options['size']*(1 if index==0 else .65-.45*(index-1)/max(1,options['trail_frames']))
        result += [f'$!FIELDMAP [{index+2}] SCATTER {{SHOW=YES COLOR=BLACK FILLCOLOR=BLACK FILLMODE=USESPECIFICCOLOR SIZEBYVARIABLE=NO FRAMESIZE={size:g} LINETHICKNESS=.04 SYMBOLSHAPE {{ISASCII=NO GEOMSHAPE=CIRCLE}}}}']
    return result


def write_tracks(path,names,history):
    def write(f):
        f.write('VARIABLES = '+', '.join('"'+n+'"' for n in names)+'\n')
        for index,points in enumerate(history):
            data=np.zeros((len(points),len(names)));data[:,names.index('x')]=points[:,0];data[:,names.index('y')]=points[:,1]
            f.write(f'ZONE T="Synthetic tracers {index}", I={len(points)}, J=1, K=1, F=POINT\n')
            np.savetxt(f,data,fmt='%.12g')
    atomic_write(path,write)


def prepare(files,session,unit_mode,options,root,stopped,progress=None):
    from src.tecplot.mean_products import read_frame
    opts=settings(options,unit_mode)
    # Default pixel dt=1 is valid for adjacent PIVlab frames only.
    numbers=[re.search(r'(\d+)$',p.stem) for p in files]
    if unit_mode=='pixel' and opts['frame_step']==1 and all(numbers) and any(int(b[1])-int(a[1])!=1 for a,b in zip(numbers,numbers[1:])):
        raise ValueError('粒子序列帧号不连续，请选择连续 DAT，并明确设置 frame_step')
    facts=[dict(path=str(p),size=p.stat().st_size,mtime_ns=p.stat().st_mtime_ns) for p in files]
    from src.tecplot.tecplot_queue import digest
    signature=dict(options=opts,sources=facts,unit_mode=unit_mode,session=digest(session) if session else None)
    key=hashlib.sha256(json.dumps(signature,sort_keys=True).encode()).hexdigest()
    folder=Path(root)/key[:16];folder.mkdir(parents=True,exist_ok=True)
    tracks={p.name:folder/f'{i:06d}.dat' for i,p in enumerate(files)}
    report=folder/'complete.json'
    if report.exists() and all(p.is_file() for p in tracks.values()):return tracks,key,opts
    rng=np.random.default_rng(opts['seed']);state=folder/'state.npz';start=0
    def read(index):
        stat=files[index].stat()
        if stat.st_size!=facts[index]['size'] or stat.st_mtime_ns!=facts[index]['mtime_ns']:raise ValueError('粒子推进期间源 DAT 已变化')
        names,shape,data,_=read_frame(files[index],session,unit_mode=unit_mode)
        return names,Flow(names,shape,data)
    names,flow=read(0)
    points=flow.seed(opts['count'],rng);age=rng.integers(0,opts['max_age'],len(points))
    history=np.repeat(points[None,:,:],opts['trail_frames']+1,axis=0)
    if state.exists():
        with np.load(state,allow_pickle=False) as saved:
            candidate=int(saved['index'])
            if 0<=candidate<len(files) and all(tracks[p.name].is_file() for p in files[:candidate]):
                start=candidate;points=saved['points'].copy();age=saved['age'].copy();history=saved['history'].copy()
                rng.bit_generator.state=json.loads(str(saved['rng'].item()))
        names,flow=read(start)
    def save(index):
        atomic_write(state,lambda f:np.savez_compressed(f,index=index,points=points,age=age,history=history,rng=json.dumps(rng.bit_generator.state)),binary=True)
    for index in range(start,len(files)):
        if stopped():save(max(start,index-1));return None
        if index>start:
            new_names,nxt=read(index)
            if new_names!=names:raise ValueError('相邻 DAT 的变量不一致')
            points,alive=advance(points,flow,nxt,opts['dt'],opts['substeps']);flow=nxt;age+=1
            dead=(~alive)|(age>=opts['max_age']);points[dead]=flow.seed(int(dead.sum()),rng);age[dead]=0
            history=np.concatenate([points[None],history[:-1]],axis=0);history[:,dead]=points[dead]
            # Do not draw tails in regions newly masked by the current frame.
            for h in history:
                _,valid=flow.sample(h);h[~valid]=points[~valid]
        write_tracks(tracks[files[index].name],names,history)
        if index%25==0 or index==len(files)-1:save(index)
        if progress and (index%10==0 or index==len(files)-1):progress(dict(event='particle_preparing',label='连续速度场推进示踪粒子',done=0,pending=len(files),prepared=index+1,batch_size=len(files)))
    atomic_json(report,dict(signature=signature,synthetic_tracers=True,frames=len(files),temporal_method='linear velocity interpolation + adaptive midpoint RK2; <=0.35 grid spacing per step',spatial_method='bilinear; four valid corners required',reseeding='outside/masked, age limit or unresolved within 512 steps'))
    return tracks,key,opts
