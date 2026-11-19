"""Offset an edge's supporting line and intersect it with its original neighbors."""
from copy import deepcopy
import math

from .core import validate_project


def ensure_fixed_unchanged(before,after):
    """Coordinate-only operations must leave every fixed vertex exactly unchanged."""
    for old,new in zip(before.polygons,after.polygons):
        for j in old.fixed_vertices:
            if tuple(old.points[j])!=tuple(new.points[j]):
                raise ValueError('操作会移动固定点，请先解除固定，或将固定点作为对齐基准。')


def make_edges_parallel(project,reference,target):
    """Align target once to reference; preserve neighboring supporting lines and fixed pivots."""
    return _align_edges(project,reference,target,collinear=False)


def make_edges_collinear(project,reference,target):
    """Move the target edge onto the reference's supporting line."""
    return _align_edges(project,reference,target,collinear=True)


def _align_edges(project,reference,target,*,collinear):
    validate_project(project)
    if reference==target:
        raise ValueError('请选择两条不同的边。')
    ri,re=reference; ti,te=target
    rp=project.polygons[ri].points
    poly=project.polygons[ti]; points=poly.points; count=len(points)
    endpoints=(te,(te+1)%count)
    a,b=(points[j] for j in endpoints)
    shared=set(endpoints)&{re,(re+1)%len(rp)} if ri==ti else set()
    if shared and not collinear:
        raise ValueError('相邻共端点边不能设为平行，请选择不相邻的两条边。')
    rx,ry=rp[(re+1)%len(rp)][0]-rp[re][0],rp[(re+1)%len(rp)][1]-rp[re][1]
    rlen=math.hypot(rx,ry)
    fixed=[j for j in endpoints if j in poly.fixed_vertices]
    if collinear:
        pivot=rp[re]
    else:
        if abs(rx*(b[1]-a[1])-ry*(b[0]-a[0]))<=1e-10*rlen*math.dist(a,b):
            return deepcopy(project)
        if len(fixed)==2:
            raise ValueError('目标边两端都已固定，无法改变方向；请先解除一个端点的固定。')
        pivot=points[fixed[0]] if fixed else ((a[0]+b[0])/2,(a[1]+b[1])/2)
    nx,ny=-ry/rlen,rx/rlen
    anchors=set(fixed)|shared
    candidate=deepcopy(project)
    for j,neighbor in ((te,points[(te-1)%count]),((te+1)%count,points[(te+2)%count])):
        vertex=points[j]
        shift=nx*(pivot[0]-vertex[0])+ny*(pivot[1]-vertex[1])
        if j in anchors:
            if collinear and abs(shift)>1e-9:
                raise ValueError('目标边的固定端点不在参考边所在直线上，请先解除固定。')
            continue
        if collinear and abs(shift)<=1e-9:
            continue
        vx,vy=neighbor[0]-vertex[0],neighbor[1]-vertex[1]
        denominator=nx*vx+ny*vy
        if abs(denominator)<=1e-10*math.hypot(vx,vy):
            raise ValueError('目标直线与相邻边无法求交，请调整其他顶点。')
        t=shift/denominator
        candidate.polygons[ti].points[j]=(vertex[0]+t*vx,vertex[1]+t*vy)
    ensure_fixed_unchanged(project,candidate)
    validate_project(candidate)
    return candidate


def offset_edge(project,index,edge,dx,dy,*,validate=False):
    """Return (candidate, normal displacement); only the two intersection vertices change."""
    if not math.isfinite(dx) or not math.isfinite(dy):
        raise ValueError('边线位移必须为有限数值。')
    points=project.polygons[index].points
    count=len(points)
    a,b=points[edge],points[(edge+1)%count]
    ex,ey=b[0]-a[0],b[1]-a[1]
    length=math.hypot(ex,ey)
    if length<=1e-12:
        raise ValueError('无法偏移零长度边。')
    nx,ny=-ey/length,ex/length
    distance=dx*nx+dy*ny
    candidate=deepcopy(project)
    if abs(distance)<=1e-10:
        if validate: validate_project(candidate)
        return candidate,(0.0,0.0)
    if edge in project.polygons[index].fixed_vertices or (edge+1)%count in project.polygons[index].fixed_vertices:
        raise ValueError('边线端点已固定，不能偏移此边；请先解除固定。')

    previous,following=points[(edge-1)%count],points[(edge+2)%count]
    velocities=[]
    for vertex,neighbor in ((a,previous),(b,following)):
        vx,vy=neighbor[0]-vertex[0],neighbor[1]-vertex[1]
        denominator=vx*nx+vy*ny
        if abs(denominator)<=1e-10*math.hypot(vx,vy):
            raise ValueError('选中边与相邻边共线或近乎平行，无法求交；请先调整或删除共线顶点。')
        velocities.append((vx/denominator,vy/denominator))

    # Both new intersections are affine functions of a SINGLE normal offset.
    # Clip that scalar, never x/y separately, to preserve all three line directions.
    lower,upper=-math.inf,math.inf
    for vertex,velocity in zip((a,b),velocities):
        for coordinate,speed,limit in zip(vertex,velocity,(project.width-1,project.height-1)):
            if abs(speed)<=1e-14:
                continue
            lo,hi=sorted((-coordinate/speed,(limit-coordinate)/speed))
            lower=max(lower,lo); upper=min(upper,hi)
    distance=min(max(distance,lower),upper)
    for j,vertex,velocity in zip((edge,(edge+1)%count),(a,b),velocities):
        result=[]
        for coordinate,speed,limit in zip(vertex,velocity,(project.width-1,project.height-1)):
            value=coordinate+distance*speed
            if abs(value)<=1e-9: value=0.0
            elif abs(value-limit)<=1e-9: value=float(limit)
            result.append(value)
        candidate.polygons[index].points[j]=tuple(result)
    if validate:
        validate_project(candidate)
    return candidate,(nx*distance,ny*distance)
