import { traceStreamlines, type TecplotFieldGrid, type TecplotStreamlineResult } from './tecplotLocalStreamlines'
import type { TecplotDirection, TecplotPoint } from './workbenchTecplot'

export interface TecplotTraceRequest {
  id: number
  field?: TecplotFieldGrid
  points: TecplotPoint[]
  direction: TecplotDirection
}

export type TecplotTraceReply = { id: number; result: TecplotStreamlineResult } | { id: number; error: string }

function distanceToSegment(point: TecplotPoint, first: TecplotPoint, last: TecplotPoint) {
  const dx = last[0] - first[0]
  const dy = last[1] - first[1]
  const offsetX = point[0] - first[0]
  const offsetY = point[1] - first[1]
  const length = dx * dx + dy * dy
  const ratio = length > 0 ? Math.max(0, Math.min(1, (dx * offsetX + dy * offsetY) / length)) : 0
  return (offsetX - dx * ratio) ** 2 + (offsetY - dy * ratio) ** 2
}

// Simplify only the display geometry, keeping errors smaller than a quarter-pixel at 1080p.
function simplify(points: TecplotPoint[], tolerance: number) {
  const marked = new Uint8Array(points.length)
  marked[0] = marked[points.length - 1] = 1
  const ranges = [[0, points.length - 1]]
  while (ranges.length) {
    const [first, last] = ranges.pop()!
    let farthest = first
    let maxDistance = tolerance ** 2
    for (let index = first + 1; index < last; index += 1) {
      const distance = distanceToSegment(points[index], points[first], points[last])
      if (distance > maxDistance) {
        maxDistance = distance
        farthest = index
      }
    }
    if (farthest !== first) {
      marked[farthest] = 1
      ranges.push([first, farthest], [farthest, last])
    }
  }
  return points.filter((_, index) => marked[index])
}

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<TecplotTraceRequest>) => void) | null
  postMessage(message: TecplotTraceReply): void
}
let field: TecplotFieldGrid | undefined
let cached = new Map<string, { path?: TecplotPoint[]; invalid: boolean }>()

scope.onmessage = event => {
  const { id, points, direction } = event.data
  if (event.data.field) {
    field = event.data.field
    cached.clear()
  }
  if (!field) {
    scope.postMessage({ id, error: '尚未读取预览速度场。' })
    return
  }
  const tolerance = Math.max(field.x[field.x.length - 1] - field.x[0],
    field.y[field.y.length - 1] - field.y[0]) / 5000
  const keys = points.map(([x, y]) => `${direction}:${x},${y}`)
  for (const [index, key] of keys.entries()) {
    if (cached.has(key)) continue
    const trace = traceStreamlines(field, [points[index]], direction)
    const line = trace.lines[0]
    cached.set(key, { path: line ? simplify(line.points, tolerance) : undefined, invalid: trace.invalidSeeds.length > 0 })
  }
  const result: TecplotStreamlineResult = { lines: [], invalidSeeds: [] }
  const active = new Map<typeof keys[number], { path?: TecplotPoint[]; invalid: boolean }>()
  for (const [index, key] of keys.entries()) {
    const trace = cached.get(key)!
    active.set(key, trace)
    if (trace.path) result.lines.push({ seed: index, points: trace.path })
    if (trace.invalid) result.invalidSeeds.push(index)
  }
  cached = active
  scope.postMessage({ id, result })
}
