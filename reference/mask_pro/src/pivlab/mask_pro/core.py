"""Image-coordinate geometry and binary masks; no GUI dependencies."""
from dataclasses import dataclass, field
import math

import numpy as np
from scipy.ndimage import distance_transform_edt

SEMANTICS = {"0": "valid", "255": "excluded"}
MAX_PIXELS = 100_000_000
EPS = 1e-9


@dataclass
class Polygon:
    kind: str
    points: list[tuple[float, float]]
    fixed_vertices: list[int] = field(default_factory=list)


@dataclass
class Project:
    width: int
    height: int
    image_path: str
    polygons: list[Polygon] = field(default_factory=list)
    safety_px: int = 0
    validation_path: str = ""
    sequence_note: str = ""
    roi: tuple[int, int, int, int] | None = None


def pivlab_roi(project: Project) -> tuple[int, int, int, int] | None:
    """Convert inclusive zero-based corners to PIVlab's one-based rectangle."""
    if project.roi is None:
        return None
    left, top, right, bottom = project.roi
    return left + 1, top + 1, right - left, bottom - top


def _cross(a, b, c):
    return (b[0]-a[0])*(c[1]-a[1]) - (b[1]-a[1])*(c[0]-a[0])


def _on_segment(a, b, c):
    return (abs(_cross(a,b,c)) <= EPS and
            min(a[0],b[0])-EPS <= c[0] <= max(a[0],b[0])+EPS and
            min(a[1],b[1])-EPS <= c[1] <= max(a[1],b[1])+EPS)


def _intersects(a, b, c, d):
    ab_c, ab_d, cd_a, cd_b = _cross(a,b,c), _cross(a,b,d), _cross(c,d,a), _cross(c,d,b)
    if ((ab_c > EPS and ab_d < -EPS) or (ab_c < -EPS and ab_d > EPS)) and (
            (cd_a > EPS and cd_b < -EPS) or (cd_a < -EPS and cd_b > EPS)):
        return True
    return any((_on_segment(a,b,c), _on_segment(a,b,d), _on_segment(c,d,a), _on_segment(c,d,b)))


def validate_polygon(poly: Polygon, width: int, height: int) -> None:
    if poly.kind != "exclude":
        raise ValueError("未知多边形类型。")
    pts = poly.points
    if not isinstance(pts, (list, tuple)) or not 3 <= len(pts) <= 5000:
        raise ValueError("多边形需要 3 至 5000 个顶点。")
    fixed=poly.fixed_vertices
    if (not isinstance(fixed,list) or any(type(j) is not int or not 0<=j<len(pts) for j in fixed)
            or len(set(fixed))!=len(fixed)):
        raise ValueError('固定点索引必须是有效且不重复的顶点序号。')
    for p in pts:
        if not isinstance(p,(list,tuple)) or len(p)!=2:
            raise ValueError("顶点必须为 [x, y]。")
        if any(isinstance(v,bool) or not isinstance(v,(int,float)) or not math.isfinite(v) for v in p):
            raise ValueError("顶点必须包含有限数值。")
        if not (0 <= p[0] <= width-1 and 0 <= p[1] <= height-1):
            raise ValueError("顶点超出原图范围。")
    n=len(pts)
    for i in range(n):
        a,b,c=pts[i-1],pts[i],pts[(i+1)%n]
        if math.dist(a,b) <= EPS:
            raise ValueError("多边形包含重复顶点。")
        if abs(_cross(a,b,c)) <= EPS and (
                (a[0]-b[0])*(c[0]-b[0])+(a[1]-b[1])*(c[1]-b[1]) > EPS):
            raise ValueError("相邻边发生折返重叠。")
        for j in range(i+1,n):
            if j==i+1 or (i==0 and j==n-1):
                continue
            if _intersects(pts[i],pts[(i+1)%n],pts[j],pts[(j+1)%n]):
                raise ValueError("多边形边界自交或自接触，请调整顶点。")
    area=sum(pts[i][0]*pts[(i+1)%n][1]-pts[(i+1)%n][0]*pts[i][1] for i in range(n))
    if abs(area) <= EPS:
        raise ValueError("多边形面积为零。")


def validate_project(project: Project) -> None:
    w,h=project.width,project.height
    if any(type(v) is not int or v < 1 for v in (w,h)) or w*h > MAX_PIXELS:
        raise ValueError("图像尺寸无效或超过一亿像素。")
    if type(project.safety_px) is not int or abs(project.safety_px)>10000:
        raise ValueError("安全距离应为 -10000 至 10000 的整数像素。")
    if not isinstance(project.image_path,str) or not project.image_path:
        raise ValueError("缺少图像路径。")
    if not isinstance(project.validation_path,str) or not isinstance(project.sequence_note,str):
        raise ValueError("图像路径或序列说明类型不正确。")
    if not isinstance(project.polygons,list) or len(project.polygons)>1000:
        raise ValueError("多边形列表无效或超过 1000 个。")
    if project.roi is not None:
        if (not isinstance(project.roi, tuple) or len(project.roi) != 4
                or any(type(value) is not int for value in project.roi)):
            raise ValueError('ROI 必须由四个整数像素坐标定义。')
        left, top, right, bottom = project.roi
        if not (0 <= left < right < w and 0 <= top < bottom < h):
            raise ValueError('ROI 必须是图像范围内具有正宽高的矩形。')
    for poly in project.polygons:
        validate_polygon(poly,w,h)


def _fill(target: np.ndarray, points) -> None:
    """Scan integer pixel centers, include polygon boundary without rounding vertices."""
    h,w=target.shape
    edges=list(zip(points,points[1:]+points[:1]))
    def span(y,left,right):
        lo=max(0,math.ceil(left-EPS)); hi=min(w-1,math.floor(right+EPS))
        if lo<=hi:
            target[y,lo:hi+1]=True
    for y in range(max(0,math.ceil(min(p[1] for p in points))),
                   min(h-1,math.floor(max(p[1] for p in points)))+1):
        crossings=[]
        for a,b in edges:
            if abs(a[1]-b[1])<=EPS:
                if abs(y-a[1])<=EPS:
                    span(y,min(a[0],b[0]),max(a[0],b[0]))
                continue
            if min(a[1],b[1])-EPS <= y <= max(a[1],b[1])+EPS:
                x=a[0]+(y-a[1])*(b[0]-a[0])/(b[1]-a[1])
                if abs(x-round(x))<=EPS:
                    span(y,round(x),round(x))
            if (a[1] <= y < b[1]) or (b[1] <= y < a[1]):
                crossings.append(a[0]+(y-a[1])*(b[0]-a[0])/(b[1]-a[1]))
        crossings.sort()
        for left,right in zip(crossings[::2],crossings[1::2]):
            span(y,left,right)


def rasterize(project: Project) -> np.ndarray:
    validate_project(project)
    mask=np.zeros((project.height,project.width),dtype=bool)
    left,top,right,bottom=project.roi or (0,0,project.width-1,project.height-1)
    inside=mask[top:bottom+1,left:right+1]
    for poly in project.polygons:
        _fill(inside,[(x-left,y-top) for x,y in poly.points])
    distance=project.safety_px
    # Uniform masks have no in-domain boundary. scipy's implicit exterior is not used.
    if distance and inside.any() and not inside.all():
        if distance>0:
            inside |= distance_transform_edt(~inside) <= distance
        else:
            inside &= distance_transform_edt(inside) > -distance
    return mask.astype(np.uint8)*255
