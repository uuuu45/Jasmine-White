"""Native velocity vectors over the full-resolution vorticity contour."""
import math


def regional_settings(options):
    if options.get('length_mode','relative')!='relative':
        raise ValueError('分区速度矢量应使用 relative，保留真实速度比例。')
    regions=[]
    for region in options.get('regions',[]):
        bounds=list(map(float,region['bounds']));skip=region['skip']
        if len(bounds)!=4 or not all(math.isfinite(v) for v in bounds) or bounds[0]>=bounds[1] or bounds[2]>=bounds[3]:
            raise ValueError('矢量分区 bounds 应为 [xmin,xmax,ymin,ymax]，使用当前数据坐标单位。')
        if isinstance(skip,bool) or int(skip)!=skip or not 1<=skip<=100:raise ValueError('分区 skip 应为 1～100 的整数')
        item=dict(bounds=bounds,skip=int(skip))
        if 'rows' in region:
            rows=region['rows']
            if isinstance(rows,bool) or int(rows)!=rows or not 1<=rows<=100:raise ValueError('分区 rows 应为 1～100 的整数')
            item['rows']=int(rows)
        regions.append(item)
    if not regions:raise ValueError('分区矢量需要至少一个 regions 区域；按列表顺序优先匹配。')
    # Validate shared scale and linewidth through the ordinary renderer, too.
    vector_commands(dict(options,sampling_mode='grid'),'pixel')
    return dict(version=2,regions=regions,skip=int(options.get('skip',16)))


def regional_points(names,shape,data,options,unit_mode='pixel'):
    import numpy as np
    config=regional_settings(options)
    x,y=data[:,names.index('x')],data[:,names.index('y')]
    u,v=data[:,names.index('u')],data[:,names.index('v')]
    valid=np.isfinite(x)&np.isfinite(y)&np.isfinite(u)&np.isfinite(v)
    if 'isNaN' in names:valid &= data[:,names.index('isNaN')]==0
    j,i=np.indices(shape);i=i.ravel();j=j.ravel();assigned=np.zeros(len(data),bool);selected=np.zeros(len(data),bool)
    for region in config['regions']:
        x0,x1,y0,y1=region['bounds'];skip=region['skip']
        inside=(x>=x0)&(x<=x1)&(y>=y0)&(y<=y1)&~assigned
        # Centre the sampling lattice inside grid strides, avoiding clipped
        # arrows anchored exactly on the outside frame boundary.
        row_mask=j%skip==skip//2
        if 'rows' in region:
            ys=y.reshape(shape)[:,0];candidates=np.flatnonzero((ys>=y0)&(ys<=y1))
            targets=y0+(np.arange(region['rows'])+.5)*(y1-y0)/region['rows']
            if not len(candidates):raise ValueError('矢量分区没有可用网格行')
            rows=candidates[np.abs(ys[candidates,None]-targets[None,:]).argmin(axis=0)]
            if len(np.unique(rows))!=region['rows']:raise ValueError('分区网格行不足以布置指定排数')
            row_mask=np.isin(j,rows)
        selected |= inside&(i%skip==skip//2)&row_mask;assigned |= inside
    skip=config['skip'];selected |= (~assigned)&(i%skip==skip//2)&(j%skip==skip//2)
    if options.get('clip_boundary_arrows',False):
        scale=float(options.get('scale',4 if unit_mode=='pixel' else .05))
        hx=x+scale*u;hy=y+scale*v
        selected &= (hx>=x.min())&(hx<=x.max())&(hy>=y.min())&(hy<=y.max())
    return data[selected&valid].copy()


def write_regional_vectors(source,destination,options,unit_mode):
    import numpy as np
    from src.tecplot.mean_products import read_frame
    from src.tecplot.task_store import atomic_write
    names,shape,data,_=read_frame(source,None,unit_mode=unit_mode)
    points=regional_points(names,shape,data,options,unit_mode)
    if not len(points):raise ValueError('矢量分区没有有效数据点，请检查坐标范围和抽稀间隔。')
    def write(f):
        f.write('VARIABLES = '+', '.join('"'+n+'"' for n in names)+'\n')
        f.write(f'ZONE T="Sampled true velocity vectors", I={len(points)}, J=1, K=1, F=POINT\n')
        np.savetxt(f,points,fmt='%.17g')
    atomic_write(destination,write)


def regional_commands(options,unit_mode):
    regional_settings(options)
    result=vector_commands(dict(options,sampling_mode='grid',skip=1),unit_mode)
    result += ['$!FIELDLAYERS SHOWSCATTER=NO', '$!FIELDMAP [1] VECTOR {SHOW=NO}',
        '$!FIELDMAP [2] CONTOUR {SHOW=NO} MESH {SHOW=NO} SHADE {SHOW=NO} EDGELAYER {SHOW=NO} SCATTER {SHOW=NO}',
        '$!FIELDMAP [2] POINTS {POINTSTOPLOT=ALLNODES IJKSKIP {I=1 J=1 K=1}}']
    return result


def vector_commands(options, unit_mode):
    if not options.get('enabled', False):
        return ['$!FIELDLAYERS SHOWVECTOR=NO', '$!GLOBALTWODVECTOR REFVECTOR {SHOW=NO}']
    skip = options.get('skip', 6)
    if isinstance(skip, bool) or int(skip) != skip or not 1 <= skip <= 100:
        raise ValueError('矢量抽稀间隔应为 1–100 的整数。')
    scale = float(options.get('scale', 4 if unit_mode == 'pixel' else .05))
    magnitude = float(options.get('reference', 10 if unit_mode == 'pixel' else 100))
    thickness = float(options.get('line_thickness', .12))
    if not all(math.isfinite(v) and v > 0 for v in (scale, magnitude, thickness)):
        raise ValueError('矢量缩放、参考速度和线宽必须是有限正数。')
    unit = 'px/frame' if unit_mode == 'pixel' else 'mm/s'
    mode = options.get('length_mode', 'relative')
    if mode not in ('relative','uniform'):
        raise ValueError('矢量 length_mode 应为 relative 或 uniform。')
    commands = [
        '$!FIELDLAYERS SHOWVECTOR=YES TWODDRAWORDER=BYLAYER',
        '$!FIELDMAP VECTOR {SHOW=YES COLOR=BLACK VECTORTYPE=TAILATPOINT ARROWHEADSTYLE=FILLED LINETHICKNESS=%g}' % thickness,
        '$!FIELDMAP POINTS {POINTSTOPLOT=ALLNODES IJKSKIP {I=%d J=%d K=1}}' % (skip, skip),
        '$!GLOBALTWODVECTOR USERELATIVE=YES RELATIVELENGTHINGRIDUNITS=YES RELATIVELENGTH=%g USEEVENSPACING=NO SIZEHEADBYFRACTION=YES HEADSIZEASFRACTION=.3 ARROWHEADANGLE=20' % scale,
        '$!GLOBALTWODVECTOR REFVECTOR {SHOW=YES COLOR=BLACK MAGNITUDE=%g LINETHICKNESS=%g ANGLE=0 XYPOS {X=67 Y=92} MAGNITUDELABEL {SHOW=NO}}' % (magnitude, thickness),
        '$!ATTACHTEXT', ' ANCHORPOS {X=72 Y=93}',
        ' TEXTSHAPE {SIZEUNITS=FRAME HEIGHT=2}', ' TEXT="%g %s"' % (magnitude, unit),
    ]
    if mode == 'uniform':
        length = float(options.get('uniform_length',1.2))
        if not math.isfinite(length) or not 0 < length <= 10:
            raise ValueError('等长方向箭头的 uniform_length 应为 0–10 之间的正数。')
        commands = commands[:4] + [
            '$!GLOBALTWODVECTOR USERELATIVE=NO UNIFORMLENGTH=%g REFVECTOR {SHOW=NO}' % length,
            '$!ATTACHTEXT', ' ANCHORPOS {X=57 Y=93}',
            ' TEXTSHAPE {SIZEUNITS=FRAME HEIGHT=2}',
            ' TEXT="Equal-length arrows: direction only"',
        ]
    return commands
