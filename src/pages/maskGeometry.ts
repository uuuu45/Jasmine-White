export type Point = [number, number]
export type Rectangle = [number, number, number, number]
export type Polygon = { kind: 'exclude'; points: Point[]; fixed_vertices: number[] }
export type Geometry = { roi: Rectangle | null; polygons: Polygon[] }
export type Pick = [number, number]
export type Tool = 'roi' | 'mask' | 'edit' | 'pan'

export const emptyGeometry: Geometry = { roi: null, polygons: [] }
export const modes = { roi: '绘制 ROI', mask: '绘制 Mask', edit: '编辑轮廓', pan: '选择 / 移动' }

export function rectangle(a: Point, b: Point): Rectangle {
  return [Math.round(Math.min(a[0], b[0])), Math.round(Math.min(a[1], b[1])),
    Math.round(Math.max(a[0], b[0])), Math.round(Math.max(a[1], b[1]))]
}

export function editPolygon(geometry: Geometry, index: number, edit: (polygon: Polygon) => Polygon): Geometry {
  return { ...geometry, polygons: geometry.polygons.map((polygon, i) => i === index ? edit(polygon) : polygon) }
}

export function constrain(start: Point, target: Point): Point {
  return Math.abs(target[0] - start[0]) >= Math.abs(target[1] - start[1])
    ? [target[0], start[1]] : [start[0], target[1]]
}

export function distanceToSegment(p: Point, a: Point, b: Point) {
  const x = b[0] - a[0]
  const y = b[1] - a[1]
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * x + (p[1] - a[1]) * y) / (x*x + y*y || 1)))
  return Math.hypot(p[0] - a[0] - x * t, p[1] - a[1] - y * t)
}

export function hitGeometry(polygons: Polygon[], hidden: number[], point: Point, radius: number) {
  let vertex: Pick | undefined
  let edge: Pick | undefined
  let pointDistance = radius
  let edgeDistance = radius
  polygons.forEach((polygon, index) => {
    if (hidden.includes(index)) return
    polygon.points.forEach((p, i) => {
      const distance = Math.hypot(point[0] - p[0], point[1] - p[1])
      if (distance < pointDistance) { vertex = [index, i]; pointDistance = distance }
      const segment = distanceToSegment(point, p, polygon.points[(i + 1) % polygon.points.length])
      if (segment < edgeDistance) { edge = [index, i]; edgeDistance = segment }
    })
  })
  return { vertex, edge }
}

export function samePick(a: Pick, b: Pick) {
  return a[0] === b[0] && a[1] === b[1]
}

export function polygonContains(points: Point[], point: Point) {
  let contained = false
  points.forEach(([x, y], i) => {
    const [nextX, nextY] = points[(i + 1) % points.length]
    if ((y > point[1]) !== (nextY > point[1]) &&
        point[0] < x + (nextX - x) * (point[1] - y) / (nextY - y)) contained = !contained
  })
  return contained
}
