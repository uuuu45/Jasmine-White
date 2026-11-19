"""Validated equal-frame means and four classified Tecplot mean products."""
import math
from pathlib import Path
import re
import shutil
import hashlib
import json
import zipfile

import numpy as np

from src.tecplot.calibration import load_calibration, UNITS
from src.tecplot.tecplot_queue import digest, read_header, write_json
from src.tecplot.task_store import atomic_write
from src.tecplot.color_scale import integer_scale

PRODUCTS = [('01_speed_streamlines', 'mean_speed', 'magnitude', 'Mean speed (mm/s)', [0, 600]),
            ('02_u', 'mean_u', 'u', 'Mean u (mm/s)', [-600, 600]),
            ('03_v', 'mean_v', 'v', 'Mean v (mm/s)', [-600, 600]),
            ('04_vorticity', 'mean_vorticity', 'vorticity', 'Mean vorticity (1/s)', [-300, 300])]


def read_frame(source, session, unit_mode='physical'):
    names, mode = read_header(source)
    if set(names) - UNITS.keys() or len(names) != len(set(names)):
        raise ValueError(f'{source}: unsupported/duplicate variables')
    with source.open(encoding='utf-8-sig') as f:
        for line_no, line in enumerate(f, start=1):
            if re.match(r'\s*ZONE\s+', line, re.I):
                zone = line.strip(); break
        else: raise ValueError(f'{source}: no zone')
    if not re.search(r'\b(?:F|DATAPACKING)\s*=\s*POINT\b', zone, re.I):
        raise ValueError(f'{source}: only POINT data supported')
    dims = [re.search(rf'\b{axis}\s*=\s*(\d+)', zone, re.I) for axis in 'IJK']
    if not dims[0] or not dims[1] or (dims[2] and int(dims[2][1]) != 1):
        raise ValueError(f'{source}: expected ordered 2D grid')
    shape = (int(dims[1][1]), int(dims[0][1]))
    if min(shape) < 2:
        raise ValueError('Mean vorticity requires at least 2 points on both axes')
    data = np.loadtxt(source, skiprows=line_no, ndmin=2)
    if data.shape != (shape[0]*shape[1], len(names)) or np.isinf(data).any():
        raise ValueError(f'{source}: invalid data shape/infinite values')
    calibration = None
    if unit_mode == 'pixel':
        if mode != 'raw' or session is not None:
            raise ValueError('像素模式仅接受未校准 DAT，且不得指定校准 MAT。')
        factors = {}
    elif mode == 'raw':
        if session is None: raise ValueError('Raw pixel data require a calibration MAT')
        calibration = load_calibration(session)
        xy, uv = calibration['calxy'], calibration['calu']
        gradient = uv/xy
        factors = dict(x=xy*1000, y=xy*1000, u=uv*1000, v=uv*1000,
                       magnitude=uv*1000, uncertainty_map=uv*1000,
                       vorticity=gradient, divergence=gradient, shear_rate=gradient,
                       simple_strain=gradient, Q_criterion=gradient**2)
    elif mode == 'si':
        factors = dict.fromkeys(('x','y','u','v','magnitude','uncertainty_map'), 1000)
    else: factors = {}
    for i, name in enumerate(names): data[:,i] *= factors.get(name, 1)
    if np.isinf(data).any(): raise ValueError('Calibration overflow')
    return names, shape, data, calibration


def statistics_identity(value):
    value=dict(value);value.pop('version',None);value.setdefault('statistics_version',1);return value


def aggregate(files, session, destination, stop_path=None, progress=None, min_valid_fraction=0,
              checkpoint_path=None,checkpoint_signature=None,checkpoint_frames=25,save_request=None):
    sums = counts = reference = names = shape = None
    total_valid = 0; largest_speed = 0; above600 = 0
    sources = [];start=0;calibration=None
    facts=[dict(path=str(p),size=p.stat().st_size,mtime_ns=p.stat().st_mtime_ns) for p in files]
    signature=checkpoint_signature or dict(sources=facts,session=digest(session) if session else None,min_valid_fraction=min_valid_fraction,statistics_version=1)
    key=hashlib.sha256(json.dumps(statistics_identity(signature),sort_keys=True).encode('utf-8')).hexdigest()
    checkpoint=Path(checkpoint_path) if checkpoint_path else None
    if checkpoint and checkpoint.is_file():
        try:
            with np.load(checkpoint,allow_pickle=False) as saved:
                meta=json.loads(str(saved['meta'].item()))
                if meta['signature']!=key:raise ValueError('inputs/settings changed')
                start=int(meta['processed']);names=meta['names'];shape=tuple(meta['shape'])
                sums=saved['sums'].copy();counts=saved['counts'].copy();reference=saved['reference'].copy()
            if not 0<start<=len(files) or sums.shape!=counts.shape or sums.shape!=(math.prod(shape),len(names)) or reference.shape!=(len(sums),2):
                raise ValueError('checkpoint dimensions mismatch')
            if counts.dtype.kind not in 'iu' or not np.isfinite(sums).all() or not np.isfinite(reference).all() or (counts<0).any() or (counts>start).any():
                raise ValueError('invalid checkpoint values')
            total_valid=meta['total_valid'];largest_speed=meta['largest_speed'];above600=meta['above600'];calibration=meta['calibration']
            sources=facts[:start]
            xidx,yidx,uidx,vidx=[names.index(n) for n in ('x','y','u','v')]
            print(f'  Resuming mean checkpoint: {start}/{len(files)} frames',flush=True)
            if progress:progress(dict(event='mean_read',done=start,pending=len(files),resumed=True))
        except (ValueError,KeyError,OSError,EOFError,zipfile.BadZipFile) as exc:
            print(f'  Checkpoint not usable ({exc}); recomputing mean from source',flush=True)
            sums=counts=reference=names=shape=None;start=0;sources=[];total_valid=0;largest_speed=0;above600=0;calibration=None
    def save_checkpoint(processed):
        if checkpoint is None or sums is None or processed==0:return
        meta=dict(signature=key,processed=processed,names=names,shape=shape,total_valid=total_valid,
                  largest_speed=largest_speed,above600=above600,calibration=calibration)
        atomic_write(checkpoint,lambda f:np.savez_compressed(f,meta=json.dumps(meta),sums=sums,counts=counts,reference=reference),binary=True)
        if save_request:Path(save_request).unlink(missing_ok=True)
    for index in range(start,len(files)):
        source=files[index]
        if stop_path and Path(stop_path).exists():save_checkpoint(index);return None
        stat=source.stat()
        if stat.st_size!=facts[index]['size'] or stat.st_mtime_ns!=facts[index]['mtime_ns']:
            raise ValueError(f'Input changed during mean accumulation: {source}')
        frame_names, frame_shape, a, calibration = read_frame(source, session)
        if names is None:
            names, shape = frame_names, frame_shape
            if 'vorticity' not in names or 'isNaN' not in names:
                raise ValueError('Mean-four mode requires PIVlab isNaN and vorticity columns')
            xidx,yidx,uidx,vidx = [names.index(n) for n in ('x','y','u','v')]
            reference = a[:, [xidx,yidx]].copy()
            if not np.isfinite(reference).all(): raise ValueError('Nonfinite grid coordinates')
            sums = np.zeros_like(a); counts = np.zeros_like(a, dtype=np.int64)
        if frame_names != names or frame_shape != shape or not np.allclose(a[:,[xidx,yidx]], reference, rtol=1e-10, atol=1e-10):
            raise ValueError(f'{source}: variable schema or physical grid differs; cannot average')
        valid = (a[:,names.index('isNaN')]==0) & np.isfinite(a[:,uidx]) & np.isfinite(a[:,vidx])
        finite = np.isfinite(a) & valid[:,None]
        sums += np.where(finite, a, 0); counts += finite
        speed = np.hypot(a[valid,uidx], a[valid,vidx])
        if speed.size:
            largest_speed = max(largest_speed, float(speed.max())); above600 += int((speed>600).sum())
        total_valid += int(valid.sum())
        sources.append(facts[index])
        if (index+1)%max(1,checkpoint_frames)==0 or index+1==len(files) or (save_request and Path(save_request).exists()):
            save_checkpoint(index+1)
            print(f'  mean: {index+1}/{len(files)} frames accumulated', flush=True)
            if progress: progress(dict(event='mean_read',done=index+1,pending=len(files)))
    if stop_path and Path(stop_path).exists():save_checkpoint(len(files));return None
    mean = np.full_like(sums, np.nan)
    np.divide(sums, counts, out=mean, where=counts>0)
    mean[:,[xidx,yidx]] = reference
    valid_counts = counts[:,uidx]
    required = max(1, math.ceil(min_valid_fraction*len(files)))
    uv_valid = valid_counts>=required
    u = np.where(uv_valid, mean[:,uidx], np.nan).reshape(shape)
    v = np.where(uv_valid, mean[:,vidx], np.nan).reshape(shape)
    x = reference[:,0].reshape(shape); y = reference[:,1].reshape(shape)
    if not np.allclose(x,x[0,:][None,:]) or not np.allclose(y,y[:,0][:,None]):
        raise ValueError('Mean vorticity currently requires a rectilinear grid')
    xs,ys = x[0,:],y[:,0]
    if not (np.all(np.diff(xs)>0) or np.all(np.diff(xs)<0)) or not (np.all(np.diff(ys)>0) or np.all(np.diff(ys)<0)):
        raise ValueError('Grid axes must be strictly monotonic')
    du_dy,du_dx = np.gradient(u,ys,xs,edge_order=1)
    dv_dy,dv_dx = np.gradient(v,ys,xs,edge_order=1)
    omega = (dv_dx-du_dy).ravel()
    # The four plots share the valid derivative domain; no invented values at mask boundaries.
    display_valid = uv_valid & np.isfinite(omega)
    if not display_valid.any(): raise ValueError('No valid grid cells remain for mean vorticity')
    mean[:,names.index('magnitude')] = np.hypot(mean[:,uidx],mean[:,vidx])
    mean[:,names.index('vorticity')] = omega
    mean[:,names.index('isNaN')] = (~display_valid).astype(float)
    if 'vector_direction' in names:
        mean[:,names.index('vector_direction')] = np.rad2deg(np.arctan2(mean[:,vidx],mean[:,uidx]))
    destination.parent.mkdir(parents=True, exist_ok=True)
    atomic_write(destination.with_suffix('.npz'),lambda f:np.savez_compressed(f,x=x,y=y,u=u,v=v,vorticity=omega.reshape(shape),
                        valid_count=valid_counts.reshape(shape),display_valid=display_valid.reshape(shape)),binary=True)
    # isNaN masks every placeholder; keep all 14 names for existing LPK compatibility.
    exported = np.nan_to_num(mean, nan=0)
    units = dict(UNITS,x='mm',y='mm',u='mm/s',v='mm/s',magnitude='mm/s',uncertainty_map='mm/s')
    header = ['# BATCH_UNITS: mm mm/s', '# Equal-frame mean; uniform sampling assumed.',
              '# magnitude=hypot(mean_u,mean_v); vorticity=d(mean_v)/dx-d(mean_u)/dy.',
              '# Other scalar columns retain arithmetic frame averages; vector_direction is direction of mean velocity.',
              '# '+' '.join(f'{n} [{units[n]}]' for n in names), 'TITLE = "Mean velocity field"',
              'VARIABLES = '+', '.join('"'+n+'"' for n in names),
              f'ZONE I={shape[1]}, J={shape[0]}, K=1, F=POINT, T="mean"']
    def write_dat(f):f.write('\n'.join(header)+'\n');np.savetxt(f,exported,fmt='%.17g')
    atomic_write(destination,write_dat)
    summary = dict(frame_count=len(files),grid_shape=shape,calibration=calibration,coordinate_unit='mm',velocity_unit='mm/s',
                   vorticity_unit='1/s',valid_vector_samples=total_valid,valid_count_min=int(valid_counts.min()),
                   valid_count_max=int(valid_counts.max()),points_without_valid_samples=int((valid_counts==0).sum()),
                   mean_velocity_valid_points=int(uv_valid.sum()),common_display_valid_points=int(display_valid.sum()),
                   min_valid_fraction=min_valid_fraction,max_instantaneous_speed_mm_s=largest_speed,
                   instantaneous_valid_points_above_600=above600,filters='isNaN == 0 and finite u/v; no amplitude outlier filter',
                   vorticity_method='np.gradient of mean velocity on physical x/y coordinates, edge_order=1; holes not interpolated',
                   coordinate_convention='Input x/y and u/v directions preserved, including image-down y if present',
                   sampling='Equal weight per exported frame; uniform sampling assumed',sources=sources)
    return names, reference, summary


def plot_commands(names, reference, variable, title, limits, streamlines, unit_mode='physical'):
    if unit_mode == 'pixel':
        from src.tecplot.color_scale import normalize_ranges,exact_levels
        low, high = normalize_ranges({'value': limits}, unit_mode='pixel')['value']
        scale = dict(limits=[low, high], levels=exact_levels(low,high))
    else:
        scale=integer_scale(limits)
    low,high=scale['limits']
    legend_unit='1/s' if variable=='vorticity' else 'mm/s'
    if unit_mode == 'pixel':
        legend_unit = '1/frame' if variable == 'vorticity' else 'px/frame'
    commands = ['$!PICK ADDALL SELECTTEXT=YES', '$!PICK CLEAR', '$!STREAMTRACE DELETEALL',
        '$!FIELDLAYERS SHOWVECTOR=NO SHOWSCATTER=NO',
        '$!GLOBALTWODVECTOR REFVECTOR {SHOW=NO}', '$!GLOBALSCATTER REFSCATSYMBOL {SHOW=NO}',
        '$!GLOBALCONTOUR 1 VAR = '+str(names.index(variable)+1),
        '$!GLOBALCONTOUR 1 LEGEND {HEADER {USECUSTOMTEXT=YES CUSTOMTEXT="'+legend_unit+'"}}',
        '$!TWODAXIS VIEWPORTPOSITION {X1=14 X2=80 Y1=12 Y2=88}',
        '$!GLOBALCONTOUR 1 COLORMAPFILTER {COLORMAPDISTRIBUTION=CONTINUOUS CONTINUOUSCOLOR {CMIN=%g CMAX=%g}}'%(low,high),
        '$!GLOBALCONTOUR 1 COLORCUTOFF {INCLUDEMIN=NO INCLUDEMAX=NO}',
        '$!CONTOURLEVELS NEW',' CONTOURGROUP=1',' RAWDATA',str(len(scale['levels']))]
    commands += [str(v) for v in scale['levels']]
    if low<0:
        commands += ['$!CREATECOLORMAP NAME="Mean signed" NUMCONTROLPOINTS=3']
        for i,(fraction,rgb) in enumerate([(0,(33,102,172)),(.5,(247,247,247)),(1,(178,24,43))],1):
            color='R=%d G=%d B=%d'%rgb
            commands += [' CONTROLPOINT %d {COLORMAPFRACTION=%g LEADRGB {%s} TRAILRGB {%s}}'%(i,fraction,color,color)]
        commands += ['$!GLOBALCONTOUR 1 COLORMAPNAME="Mean signed"']
    commands += ['$!ATTACHTEXT',' ANCHORPOS {X=12 Y=96}',' TEXT="'+title+'"',
                 '$!GLOBALTWODVECTOR UVAR='+str(names.index('u')+1)+' VVAR='+str(names.index('v')+1)]
    if unit_mode == 'pixel':
        for index, axis in enumerate(('X','Y')):
            low_axis, high_axis = reference[:,index].min(), reference[:,index].max()
            commands += [f'$!TWODAXIS {axis}DETAIL {{VARNUM={names.index(axis.lower())+1}}}',
                         f'$!TWODAXIS {axis}DETAIL {{TITLE {{TITLEMODE=USETEXT TEXT="{axis.lower()} (px)"}}}}',
                         f'$!TWODAXIS {axis}DETAIL {{RANGEMIN={low_axis:.17g} RANGEMAX={high_axis:.17g} GRSPACING=200}}']
        commands += ['$!TWODAXIS YDETAIL {ISREVERSED=YES}', '$!VIEW FIT']
    if streamlines:
        # Seed a regular interior lattice; Tecplot omits seeds in blanked solid regions.
        xmin,ymin=reference.min(axis=0);xmax,ymax=reference.max(axis=0)
        for x in np.linspace(xmin,xmax,9)[1:-1]:
            for y in np.linspace(ymin,ymax,8)[1:-1]:
                commands += [f'$!STREAMTRACE ADD STREAMTYPE=TWODLINE DIRECTION=BOTH STARTPOS {{X={x:.17g} Y={y:.17g}}}']
        commands += ['$!STREAMTRACELAYERS SHOW=YES']
    else: commands += ['$!STREAMTRACELAYERS SHOW=NO']
    return commands


def run_mean_case(job,mode,limit,stop_path,progress,run_single):
    options=job['options'];files=job['files'][:limit] if limit else job['files']
    base=job['output']/('mean' if len(files)==len(job['files']) else f'mean_first_{len(files)}')
    cache=base/'data';field=cache/'mean_field.dat';record=cache/'aggregation.json'
    fraction=float(options.get('mean_min_valid_fraction',0))
    if not 0<=fraction<=1: raise ValueError('mean_min_valid_fraction must be 0..1')
    signature=dict(version=digest(__file__),statistics_version=1,calibration_code=digest(Path(__file__).with_name('calibration.py')),
                   session=digest(job['session']) if job['session'] else None,min_valid_fraction=fraction,
                   sources=[dict(path=str(p),size=p.stat().st_size,mtime_ns=p.stat().st_mtime_ns) for p in files])
    import json
    previous=json.loads(record.read_text(encoding='utf-8')) if record.is_file() else {}
    def notify(event):
        if progress: progress(dict(event,case=job['case']))
    if statistics_identity(previous.get('signature',{}))==statistics_identity(signature) and field.is_file() and field.with_suffix('.npz').is_file() and digest(field)==previous.get('field_sha256'):
        names,_=read_header(field)
        with np.load(field.with_suffix('.npz')) as data:
            reference=np.column_stack([data['x'].ravel(),data['y'].ravel()])
        summary=previous['summary'];print('  Reusing validated mean field',flush=True)
    else:
        if any(base.rglob('*.png')): raise ValueError(f'Existing mean images use different inputs/settings: {base}')
        print(f"{job['case']}: averaging {len(files)} frames -> {base}",flush=True)
        result=aggregate(files,job['session'],field,stop_path,notify,fraction,
                         checkpoint_path=cache/'mean_checkpoint.npz',checkpoint_signature=signature,
                         checkpoint_frames=int(options.get('checkpoint_frames',25)),save_request=options.get('task_save_request'))
        if result is None: return dict(case=job['case'],status='stopped',output=str(base))
        names,reference,summary=result
        write_json(record,dict(signature=signature,summary=summary,field_sha256=digest(field)))
    if any(key in options for key in ('figure_layout','png_normal','png_high')):
        from src.tecplot.figure_output import run_mean_figures
        bundle=run_mean_figures(job,base,field,names,reference,mode,stop_path,notify,run_single,PRODUCTS,plot_commands)
        report=dict(case=job['case'],status=bundle['status'],frame_count=len(files),
                    full_sequence=len(files)==len(job['files']),output=str(base),figures=bundle,statistics=summary)
        write_json(base/'mean_report.json',report)
        return report
    results=[]
    for folder,stem,variable,title,default_range in PRODUCTS:
        if stop_path and Path(stop_path).exists(): return dict(case=job['case'],status='stopped',output=str(base))
        source=cache/(stem+'.dat')
        if not source.is_file() or digest(source)!=digest(field): shutil.copy2(field,source)
        opts=dict(options,export_mode='instantaneous',_plot_commands=plot_commands(names,reference,variable,title,
                  options.get('mean_ranges',{}).get(variable,default_range),variable=='magnitude'))
        subjob=dict(job,files=[source],session=None,output=base/folder,options=opts)
        print('  Mean product: '+title,flush=True)
        def image_progress(event): notify(dict(event,label=title,phase='mean_plot'))
        results.append(run_single(subjob,mode,0,stop_path,image_progress))
    report=dict(case=job['case'],status='generated' if mode=='generate' else 'complete',frame_count=len(files),
                full_sequence=len(files)==len(job['files']),output=str(base),products=results,statistics=summary)
    write_json(base/'mean_report.json',report)
    return report
