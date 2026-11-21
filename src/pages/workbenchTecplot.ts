import { Channel, invoke } from '@tauri-apps/api/core'
import type { CaseReadiness } from './workbenchPlan'

export interface TecplotProgress {
  phase: string
  completed: number
  total: number
  message?: string
}

export interface TecplotResult {
  path: string
  files: number
  template: string
}

const stageLabels: Record<string, string> = {
  sample: '抽样计算时均色标',
  prepare: '准备出图数据',
  template: '准备 LPK 模板',
  render: '正在批量出图',
  publish: '已保存出图文件',
  done: '完成出图',
}

export function tecplotStageLabel(progress?: TecplotProgress) {
  return progress ? stageLabels[progress.phase] ?? 'Tecplot 出图' : '读取 DAT · 准备 LPK · 批量出图'
}

export function tecplotPercent(progress?: TecplotProgress) {
  if (progress?.phase === 'done' || progress?.phase === 'publish') return 100
  if (progress?.phase !== 'render' || progress.total < 1) return 0
  return Math.min(99, Math.floor(100 * progress.completed / progress.total))
}

export function inspectWorkbenchCases(root: string, cases: string[]) {
  return invoke<CaseReadiness[]>('inspect_workbench_cases', { root, cases })
}

export function renderTecplotCase(root: string, name: string, datPath: string, report: (event: TecplotProgress) => void) {
  const onProgress = new Channel<TecplotProgress>()
  onProgress.onmessage = report
  return invoke<TecplotResult>('run_tecplot_case', { root, case: name, datPath, onProgress })
}
