import type { ChunkMode } from '../plugins/python-piv-preview'
import type { TecplotDetails } from './workbenchTecplot'

export type PairingMode = 'adjacent' | 'pairwise'

export function isValidPivBatchImageCount(count: number, pairing: PairingMode = 'adjacent') {
  return Number.isSafeInteger(count) && count >= 2 && (pairing === 'adjacent' || count % 2 === 0)
}

export function pivBatchImageCount(available: number, requested?: number, pairing: PairingMode = 'adjacent') {
  const count = Math.min(available, requested ?? available)
  return pairing === 'pairwise' ? count - count % 2 : count
}

export interface ChunkSlice {
  chunkIndex: number
  pairStart: number
  pairEnd: number
  frameStart: number
  frameEnd: number
}

export interface ChunkPlanSummary {
  pairs: number
  stride: number
  overlapFrames: number
  chunkCount: number
  chunks: ChunkSlice[]
}

function splitBySizeWithTail(total: number, size: number, absorbTail: boolean): [number, number][] {
  if (size <= 0 || size >= total) return [[1, total]]
  const ranges: [number, number][] = []
  let start = 1
  while (start <= total) {
    const end = Math.min(start + size - 1, total)
    ranges.push([start, end])
    start = end + 1
  }
  if (absorbTail && ranges.length >= 2) {
    const last = ranges[ranges.length - 1]
    if (last[1] - last[0] + 1 <= Math.floor(size / 4)) {
      ranges.pop()
      ranges[ranges.length - 1][1] = last[1]
    }
  }
  return ranges
}

export function computeChunkPlan(
  images: number, pairing: PairingMode, chunkMode: ChunkMode, value: number,
): ChunkPlanSummary {
  const stride = pairing === 'pairwise' ? 2 : 1
  const usable = pairing === 'pairwise' ? images - images % 2 : images
  const pairs = usable >= 2 ? Math.floor((usable - 2) / stride) + 1 : 0
  const overlapFrames = 2 - stride
  if (pairs === 0) return { pairs: 0, stride, overlapFrames, chunkCount: 0, chunks: [] }
  let ranges: [number, number][]
  if (chunkMode === 'none') {
    ranges = [[1, pairs]]
  } else if (chunkMode === 'adaptive') {
    ranges = pairs <= 1200 ? [[1, pairs]] : splitBySizeWithTail(pairs, pairs <= 3000 ? 500 : 1000, true)
  } else if (chunkMode === 'count') {
    const k = Math.max(1, Math.min(pairs, Math.floor(value) || 1))
    if (k <= 1) {
      ranges = [[1, pairs]]
    } else {
      const rounded = Math.max(1, Math.floor((pairs + Math.floor((k - 1) / 2)) / k))
      const base = (k - 1) * rounded < pairs ? rounded : Math.max(1, Math.floor(pairs / k))
      ranges = []
      let start = 1
      for (let i = 0; i < k; i++) {
        const end = i + 1 === k ? pairs : start + base - 1
        ranges.push([start, end])
        start = end + 1
      }
    }
  } else {
    ranges = splitBySizeWithTail(pairs, Math.floor(value) || 0, value >= 50)
  }
  const chunks: ChunkSlice[] = ranges.map(([pairStart, pairEnd], i) => ({
    chunkIndex: i + 1,
    pairStart,
    pairEnd,
    frameStart: 1 + (pairStart - 1) * stride,
    frameEnd: 2 + (pairEnd - 1) * stride,
  }))
  return { pairs, stride, overlapFrames, chunkCount: chunks.length, chunks }
}

export function formatChunkBreakdown(plan: ChunkPlanSummary): string {
  if (plan.chunkCount <= 1) return '单段连续计算'
  const firstLen = plan.chunks[0].pairEnd - plan.chunks[0].pairStart + 1
  const lastLen = plan.chunks[plan.chunkCount - 1].pairEnd - plan.chunks[plan.chunkCount - 1].pairStart + 1
  if (firstLen === lastLen) {
    return `${plan.chunkCount} 段（每段 ${firstLen.toLocaleString()} 对 · 衔接 ${plan.overlapFrames} 帧）`
  }
  return `${plan.chunkCount} 段（前 ${plan.chunkCount - 1} 段×${firstLen.toLocaleString()} 对，尾段 ${lastLen.toLocaleString()} 对 · 衔接 ${plan.overlapFrames} 帧）`
}

export const workbenchModes = {
  piv: '仅 PIV 分析',
  tecplot: '仅 Tecplot 出图',
  chain: 'PIV → Tecplot',
} as const

export type WorkbenchMode = keyof typeof workbenchModes
export type WorkbenchStage = 'piv' | 'tecplot'

export interface CaseReadiness {
  name: string
  datPath?: string
  datCount: number
  datIssue?: string
  tecplotIssue?: string
  tecplotSeedIssue?: string | null
  tecplotDetails?: TecplotDetails | null
  pivIssue?: string
}

export type CasePlan = { stage: 'piv' } | { stage: 'tecplot'; datPath: string; datCount: number }
  | { stage?: undefined; reason: string }

export function planWorkbenchCase(
  mode: WorkbenchMode,
  item: { frames: number; problem?: string | null; status?: string },
  readiness?: Omit<CaseReadiness, 'name'>,
  readinessError?: string,
): CasePlan {
  function planPiv(): CasePlan {
    const reason = item.status === 'error' ? item.problem || '工况扫描异常'
      : item.frames < 2 ? '至少需要两张原始图像' : readiness?.pivIssue
    return reason ? { reason } : { stage: 'piv' }
  }

  if (mode === 'piv') return planPiv()
  if (!readiness) return { reason: readinessError || '正在检查 Tecplot 输入和设置' }
  if (readiness.tecplotIssue) return { reason: readiness.tecplotIssue }
  if (readiness.datPath && readiness.datCount > 0 && !readiness.datIssue) {
    if (readiness.tecplotSeedIssue) return { reason: readiness.tecplotSeedIssue }
    return { stage: 'tecplot', datPath: readiness.datPath, datCount: readiness.datCount }
  }
  if (mode === 'tecplot' || readiness.datCount > 0) {
    return { reason: readiness.datIssue || '缺少有效的 PIVlab DAT' }
  }
  return planPiv()
}
