import type { TecplotDetails } from './workbenchTecplot'

export function isValidPivBatchImageCount(count: number) {
  return Number.isSafeInteger(count) && count >= 2 && count % 2 === 0
}

export function pivBatchImageCount(available: number, requested?: number) {
  const count = Math.min(available, requested ?? available)
  return count - count % 2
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
