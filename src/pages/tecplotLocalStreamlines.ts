import type { TecplotDirection, TecplotPoint } from './workbenchTecplot'

export interface TecplotFieldGrid {
  x: ArrayLike<number>
  y: ArrayLike<number>
  u: ArrayLike<number>
  v: ArrayLike<number>
  valid: ArrayLike<boolean | number>
}

export interface TecplotStreamline {
  points: TecplotPoint[]
  seed: number
}

export interface TecplotStreamlineResult {
  lines: TecplotStreamline[]
  invalidSeeds: number[]
}

// Tecplot 360 uses adaptive trapezoidal integration in fractions of the current cell.
const cellFraction = 0.25
const minCellFraction = 0.00001
const maxSteps = 10000

type Velocity = {
  u: number
  v: number
  width: number
  height: number
  row: number
  column: number
}

function createVelocity(): Velocity {
  return { u: 0, v: 0, width: 0, height: 0, row: 0, column: 0 }
}

function cellAt(axis: ArrayLike<number>, point: number, last: number) {
  if (axis[last] <= point && point < axis[last + 1]) return last
  let low = 0
  let high = axis.length - 1
  while (high - low > 1) {
    const middle = (low + high) >>> 1
    if (point < axis[middle]) high = middle
    else low = middle
  }
  return low
}

function interpolate(values: ArrayLike<number>, i: number, j: number, fx: number, fy: number) {
  const top = values[i] * (1 - fx) + values[i + 1] * fx
  const bottom = values[j] * (1 - fx) + values[j + 1] * fx
  return top * (1 - fy) + bottom * fy
}

function validCell(field: TecplotFieldGrid, row: number, column: number) {
  const top = row * field.x.length + column
  const bottom = top + field.x.length
  return Boolean(field.valid[top] && field.valid[top + 1] && field.valid[bottom] && field.valid[bottom + 1])
}

function sampleVelocity(field: TecplotFieldGrid, x: number, y: number, sample: Velocity) {
  const cols = field.x.length
  if (!(x >= field.x[0] && x <= field.x[cols - 1] && y >= field.y[0] && y <= field.y[field.y.length - 1])) return false
  const column = cellAt(field.x, x, sample.column)
  const row = cellAt(field.y, y, sample.row)
  const i = row * cols + column
  const j = i + cols
  if (!validCell(field, row, column)) return false

  const width = field.x[column + 1] - field.x[column]
  const height = field.y[row + 1] - field.y[row]
  const fx = (x - field.x[column]) / width
  const fy = (y - field.y[row]) / height
  const u = interpolate(field.u, i, j, fx, fy)
  const v = interpolate(field.v, i, j, fx, fy)
  if (!Number.isFinite(u) || !Number.isFinite(v) || u === 0 && v === 0) return false
  sample.u = u
  sample.v = v
  sample.width = width
  sample.height = height
  sample.row = row
  sample.column = column
  return true
}

function staysUnblanked(field: TecplotFieldGrid, x: number, y: number, targetX: number, targetY: number,
  from: Velocity, to: Velocity) {
  const dx = targetX - x
  const dy = targetY - y
  const columnStep = Math.sign(dx)
  const rowStep = Math.sign(dy)
  let { column, row } = from

  // When a step crosses a corner, the endpoints can be in valid cells even if
  // a cell crossed between the two axis intersections is masked.
  while (column !== to.column || row !== to.row) {
    const xCrossing = column === to.column ? Infinity
      : (field.x[column + (columnStep > 0 ? 1 : 0)] - x) / dx
    const yCrossing = row === to.row ? Infinity
      : (field.y[row + (rowStep > 0 ? 1 : 0)] - y) / dy
    if (xCrossing <= yCrossing) column += columnStep
    if (yCrossing <= xCrossing) row += rowStep
    if (!validCell(field, row, column)) return false
  }
  return true
}

function integrate(field: TecplotFieldGrid, seed: TecplotPoint, start: Velocity, sign: 1 | -1) {
  const points = [seed]
  let x = seed[0]
  let y = seed[1]
  let current = { ...start }
  let next = createVelocity()
  const predicted = createVelocity()
  const seedSpeed = Math.hypot(start.u, start.v)
  const seedXDirection = start.u / seedSpeed
  const seedYDirection = start.v / seedSpeed
  const seedCell = Math.min(start.width, start.height)
  const closingTolerance = seedCell * 0.01
  let arcLength = 0

  for (let step = 0; step < maxSteps; step += 1) {
    // The stricter component bounds movement to the same cell fraction on stretched grids.
    const cellTime = Math.min(current.width / Math.abs(current.u), current.height / Math.abs(current.v))
    // Compare the predicted and corrected positions in cell units. A very small
    // tolerance consumes the step budget in slow recirculating regions.
    const errorLimit = Math.min(current.width, current.height) * 0.09
    let fraction = cellFraction
    let candidateX = x
    let candidateY = y
    let accepted = false

    while (fraction >= minCellFraction) {
      const time = sign * cellTime * fraction
      const eulerX = x + current.u * time
      const eulerY = y + current.v * time
      if (sampleVelocity(field, eulerX, eulerY, predicted)) {
        candidateX = x + (current.u + predicted.u) * (time / 2)
        candidateY = y + (current.v + predicted.v) * (time / 2)
        const error = Math.max(Math.abs(candidateX - eulerX), Math.abs(candidateY - eulerY))
        if (error <= errorLimit && sampleVelocity(field, candidateX, candidateY, next)
          && staysUnblanked(field, x, y, candidateX, candidateY, current, next)) {
          accepted = true
          break
        }
      }
      fraction /= 2
    }
    if (!accepted || candidateX === x && candidateY === y) break

    const dx = candidateX - x
    const dy = candidateY - y
    arcLength += Math.hypot(dx, dy)
    if (arcLength > seedCell * 3) {
      // Catch a genuine return to the seed's transverse plane, retaining slow spiral drift.
      const before = (x - seed[0]) * seedXDirection + (y - seed[1]) * seedYDirection
      const advanced = dx * seedXDirection + dy * seedYDirection
      if (before * sign < 0 && (before + advanced) * sign >= 0) {
        const along = -before / advanced
        const distance = Math.hypot(x + dx * along - seed[0], y + dy * along - seed[1])
        const alignment = (next.u * seedXDirection + next.v * seedYDirection) / Math.hypot(next.u, next.v)
        if (distance < closingTolerance && alignment > 0.995) {
          points.push(seed)
          return { points, closed: true }
        }
      }
    }
    points.push([candidateX, candidateY])
    x = candidateX
    y = candidateY
    const previous = current
    current = next
    next = previous
  }
  return { points, closed: false }
}

export function traceStreamlines(field: TecplotFieldGrid, points: readonly TecplotPoint[],
  direction: TecplotDirection): TecplotStreamlineResult {
  const lines: TecplotStreamline[] = []
  const invalidSeeds: number[] = []
  const start = createVelocity()
  const right = field.x[field.x.length - 1]
  const bottom = field.y[field.y.length - 1]
  for (const [index, seed] of points.entries()) {
    if (!(field.x[0] < seed[0] && seed[0] < right && field.y[0] < seed[1] && seed[1] < bottom)
      || !sampleVelocity(field, seed[0], seed[1], start)) {
      invalidSeeds.push(index)
      continue
    }

    const following = direction === 'reverse' ? null : integrate(field, seed, start, 1)
    const preceding = direction === 'forward' || following?.closed ? null : integrate(field, seed, start, -1)
    // Tecplot's arrows point with the velocity field, even when integrating backwards.
    const precedingPoints = preceding?.points.reverse() ?? []
    const path = preceding?.closed ? precedingPoints
      : following ? [...precedingPoints.slice(0, -1), ...following.points] : precedingPoints
    if (path.length > 1) lines.push({ points: path, seed: index })
    else invalidSeeds.push(index)
  }
  return { lines, invalidSeeds }
}

export function drawTecplotStreamlines(ctx: CanvasRenderingContext2D, width: number, height: number,
  bounds: [number, number, number, number], lines: readonly TecplotStreamline[]) {
  const [left, right, top, bottom] = bounds
  const scaleX = width / (right - left)
  const scaleY = height / (bottom - top)
  const lineWidth = Math.max(0.55, height / 750)
  const arrowLength = height * 0.012
  const arrowInterval = height * 0.13
  ctx.save()
  ctx.strokeStyle = '#171717'
  ctx.lineWidth = lineWidth
  ctx.lineJoin = 'round'
  ctx.lineCap = 'round'

  for (const { points } of lines) {
    let previousX = (points[0][0] - left) * scaleX
    let previousY = (points[0][1] - top) * scaleY
    let nextArrow = arrowInterval
    const arrows: number[][] = []
    ctx.beginPath()
    ctx.moveTo(previousX, previousY)
    for (const [x, y] of points.slice(1)) {
      const drawX = (x - left) * scaleX
      const drawY = (y - top) * scaleY
      const dx = drawX - previousX
      const dy = drawY - previousY
      const distance = Math.hypot(dx, dy)
      ctx.lineTo(drawX, drawY)
      while (distance > 0 && distance >= nextArrow && arrowInterval > 0) {
        const unitX = dx / distance
        const unitY = dy / distance
        arrows.push([previousX + nextArrow * unitX, previousY + nextArrow * unitY, unitX, unitY])
        nextArrow += arrowInterval
      }
      nextArrow -= distance
      previousX = drawX
      previousY = drawY
    }
    ctx.stroke()
    ctx.beginPath()
    for (const [x, y, u, v] of arrows) {
      const baseX = x - arrowLength * u
      const baseY = y - arrowLength * v
      const shoulder = arrowLength * 0.29
      ctx.moveTo(baseX - shoulder * v, baseY + shoulder * u)
      ctx.lineTo(x, y)
      ctx.lineTo(baseX + shoulder * v, baseY - shoulder * u)
    }
    ctx.stroke()
  }
  ctx.restore()
}
