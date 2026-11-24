import { Channel, invoke } from '@tauri-apps/api/core'
import type { CaseReadiness } from './workbenchPlan'

export const tecplotProductLabels = { speed: '速度大小 + 流线', u: 'U 速度', v: 'V 速度', vorticity: '涡量' } as const

type TecplotProduct = keyof typeof tecplotProductLabels
export type TecplotRangeMode = 'manual' | 'auto_robust' | 'auto_full'
export type TecplotRanges = Partial<Record<TecplotProduct, [number, number]>>
export type TecplotUnits = 'pixel' | 'physical'
export type TecplotPoint = [number, number]
export type TecplotDirection = 'both' | 'forward' | 'reverse'
export interface TecplotSeedSelection {
  units: TecplotUnits
  grid: string
  points: TecplotPoint[]
  direction: TecplotDirection
}

export interface TecplotPreview {
  frame: number
  total: number
  source: string
  bounds: [number, number, number, number]
  grid: string
  invalidSeeds: number[]
  range: [number, number]
  units: TecplotUnits
  pickerPng: string
  previewPng: string
  template: string
}

export const tecplotDirections: Record<TecplotDirection, string> = { both: '双向', forward: '正向', reverse: '反向' }

type TecplotRunSettings = {
  mode: 'instant_four' | 'mean_four'
  products: TecplotProduct[]
  units: TecplotUnits
  template: string
  instantTemplates: Partial<Record<TecplotProduct, string>>
  calibration: string
  scaleMode: 'shared' | 'per_case'
  rangeMode: TecplotRangeMode
  instantRangeMode?: TecplotRangeMode
  figureLayout: 'independent' | 'combined' | 'both'
  normalPng: boolean
  highPng: boolean
  width: number
  highWidth: number
  saveLpk: boolean
  vorticitySmoothing?: boolean
  vorticitySmoothingStrength?: number
  vorticityWideDifference?: boolean
  vorticityDifferenceStep?: number
  limit: number
  chunkSize: number
  timeoutSeconds: number
  parallelWorkers: number
  streamlineSeeds?: TecplotSeedSelection | null
  automaticSeeds?: boolean
  seedMeshPng?: boolean
  nativeZones?: boolean
}

export interface TecplotDetails {
  configuration: { source: 'builtIn' | 'experiment' | 'case'; path?: string | null; settings: TecplotRunSettings }
  outputDirectory: string
  datUnits?: 'pixel' | 'si' | 'millimetres' | null
  frames?: number | null
}

export interface TecplotProgress {
  phase: string
  completed: number
  total: number
  message?: string
  details?: TecplotDetails
  ranges?: TecplotRanges
}

export interface TecplotResult {
  path: string
  files: number
  template: string
}

const stageLabels: Record<string, string> = {
  awaitSeeds: '等待确认流线起点',
  read: '检查 DAT 网格与单位',
  sample: '抽样计算色标',
  seeds: '迭代选点',
  prepare: '准备出图数据',
  template: '准备 LPK 模板',
  render: '正在批量出图',
  zones: '正在打包多区布局',
  publish: '已保存出图文件',
  done: '准备发布出图文件',
}

export function tecplotStageLabel(progress?: TecplotProgress) {
  return progress ? stageLabels[progress.phase] ?? 'Tecplot 出图' : '读取 DAT · 准备 LPK · 批量出图'
}

export function tecplotPercent(progress?: TecplotProgress) {
  if (progress?.phase === 'publish') return 100
  if (progress?.phase === 'done') return 99
  if (!progress || progress.total < 1 || (progress.phase !== 'render' && progress.phase !== 'zones')) return 0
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
