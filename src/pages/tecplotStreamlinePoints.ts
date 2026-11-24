import type { TecplotPoint, TecplotPreview } from './workbenchTecplot'

const numberPattern = '[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][+-]?\\d+)?'
const coordinates = new RegExp(`^(${numberPattern})(?:\\s*[,，]\\s*|\\s+)(${numberPattern})$`)
export const maxStreamlinePoints = 256

export const pointText = (points: TecplotPoint[]) => points.map(([x, y]) => `${x}, ${y}`).join('\n')

export function readStreamlinePoints(text: string) {
  try {
    return { points: parseStreamlinePoints(text), issue: '' }
  } catch (error) {
    return { points: [], issue: error instanceof Error ? error.message : String(error) }
  }
}

export function parseStreamlinePoints(text: string): TecplotPoint[] {
  const points: TecplotPoint[] = []
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (!line.trim()) continue
    const match = line.trim().match(coordinates)
    const x = Number(match?.[1])
    const y = Number(match?.[2])
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error(`第 ${index + 1} 行请输入一组有效的 X、Y 坐标。`)
    points.push([x, y])
  }
  if (points.length > maxStreamlinePoints) throw new Error(`每个工况最多保存 ${maxStreamlinePoints} 个流线起点。`)
  return points
}

export function pointFromPicker(bounds: TecplotPreview['bounds'], x: number, y: number): TecplotPoint {
  const [left, right, top, bottom] = bounds
  const interpolate = (start: number, end: number, fraction: number) =>
    Number((start + (end - start) * Math.max(0, Math.min(1, fraction))).toPrecision(11))
  return [interpolate(left, right, x), interpolate(top, bottom, y)]
}

export function extractTecplotSeedPoints(macro: string): TecplotPoint[] {
  function value(block: string, key: 'X' | 'Y') {
    return Number(block.match(new RegExp(`\\b${key}\\s*=\\s*(${numberPattern})`, 'i'))?.[1])
  }
  const coordinates: TecplotPoint[] = []
  for (const command of macro.split(/^\s*\$!/m)) {
    if (!/^STREAMTRACE\s+ADD\b/i.test(command)) continue
    const count = command.match(/\bNUMPTS\s*=\s*(\S+)/i)?.[1]
    if (count && Number(count) !== 1) continue
    const start = command.match(/(?:^|\s)STARTPOS\s*\{([^}]+)\}/i)?.[1]
    if (!start) continue
    const x = value(start, 'X')
    const y = value(start, 'Y')
    if (Number.isFinite(x) && Number.isFinite(y)) coordinates.push([x, y])
  }
  return coordinates
}
