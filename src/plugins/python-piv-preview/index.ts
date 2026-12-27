import { Channel, invoke } from '@tauri-apps/api/core'
import { ScanLine } from 'lucide-react'
import type { Preprocessing } from '../../pages/usePivlab'
import type { Trial } from '../../pages/CalculationCanvas'
import type { PluginDefinition } from '../types'

export const pythonPivPreview = {
  id: 'python-piv-preview',
  name: 'Python PIV 矢量计算',
  version: '1.0.0',
  description: '单对试算和 PIV 批处理使用本地 Python 计算矢量。',
  defaultEnabled: false,
  icon: ScanLine,
} satisfies PluginDefinition

export type PivEngine = { python: boolean; pythonPreprocessing: boolean }
export type PerformanceMode = 'eco' | 'normal' | 'fast'
export type DatFormat = 'compact5' | 'extended14'
export type ChunkMode = 'adaptive' | 'pairs' | 'count' | 'none'

export interface BatchRunOptions {
  performanceMode: PerformanceMode
  chunkMode: ChunkMode
  chunkPairs: number
  datFormat: DatFormat
  streamPreprocess: boolean
  finalSessionOnly: boolean
}

export const defaultBatchRunOptions: BatchRunOptions = {
  performanceMode: 'normal',
  chunkMode: 'adaptive',
  chunkPairs: 1000,
  datFormat: 'compact5',
  streamPreprocess: true,
  finalSessionOnly: true,
}

export interface SystemResources {
  cpuCores: number
  totalRamBytes: number
  availableRamBytes: number
  targetFreeDiskBytes: number
  targetDrive: string
  recommendedWorkersEco: number
  recommendedWorkersNormal: number
  recommendedWorkersFast: number
}

export function inspectSystemResources(root?: string) {
  return invoke<SystemResources>('inspect_system_resources', { root: root || null })
}

export function supportsCheckpoint(engine: PivEngine) {
  return engine.python || !engine.pythonPreprocessing
}

export interface CalculationSettings {
  windows: number[]
  firstStep: number
  firstOverlapPercent?: number
  velocityAuto: boolean
  velocityAutoScale?: number
  interpolate: boolean
  localMedian: boolean
  medianThreshold: number
  correlation: boolean
  correlationThreshold: number
}

export interface BatchConfiguration {
  calculation?: { source: 'case' | 'experiment' | 'default'; path?: string; settings: CalculationSettings } | null
  geometry?: { source: 'native' | 'legacy' | 'none'; path?: string; rect?: [number, number, number, number] | null; maskPresent?: boolean } | null
  issues: string[]
}

export function inspectBatchConfiguration(root: string, name: string) {
  return invoke<BatchConfiguration>('inspect_piv_batch', { root, case: name })
}

export function trialCalculation(engine: PivEngine, root: string, name: string, pair: number, preprocessing: Preprocessing, settings: object) {
  const command = engine.python ? 'plugin:' + pythonPivPreview.id + '|trial' : 'trial_pivlab'
  return invoke<Trial>(command, { root, case: name, pair, preprocessing, settings, pythonPreprocessing: engine.pythonPreprocessing })
}

export type AnalysisPhase = 'read' | 'background' | 'preprocess' | 'analysis' | 'fftSession' | 'velocityValidation' | 'imageValidation' | 'session' | 'export'

export type AnalysisProgress = {
  phase: AnalysisPhase
  completed: number
  total: number
  elapsedSeconds: number
  skipped?: boolean
  outputPath?: string
  chunkIndex?: number
  chunkCount?: number
  pairStart?: number
  pairEnd?: number
  frameStart?: number
  frameEnd?: number
}

export type BatchEvent = AnalysisProgress | { phase: 'sample'; preview?: Trial } | { phase: 'configuration'; configuration: BatchConfiguration }
  | { phase: 'notice'; message: string }

export interface ChunkSessionInfo {
  chunkIndex: number
  pairStart: number
  pairEnd: number
  frameStart: number
  frameEnd: number
  path: string
}

export interface SessionFiles {
  fft?: string
  imageValidation?: string
  chunks?: ChunkSessionInfo[]
}

export type AnalysisResult = {
  /** Directory containing one Tecplot DAT file for each processed image pair. */
  path: string
  format: 'dat'
  sessions?: SessionFiles
  images: number
  pairs: number
  counts: [number, number, number, number]
  elapsedSeconds: number
}

export type RecoveredBatch = {
  name: string
  id: string
  images: number
  preprocessing: Preprocessing
  reusePreprocessed?: boolean | null
  performanceMode?: PerformanceMode
  chunkMode?: ChunkMode
  chunkPairs?: number
  datFormat?: DatFormat
  streamPreprocess?: boolean
  finalSessionOnly?: boolean
  paused: boolean
  error: string | null
  progress: AnalysisProgress[]
}

export function recoverMatlabBatches(root: string) {
  return invoke<RecoveredBatch[]>('recover_matlab_batches', { root })
}

export function resetPivCase(root: string, name: string) {
  return invoke<void>('reset_piv_case', { root, case: name })
}

export function analyzeImages(
  engine: PivEngine, root: string, name: string, images: number, preprocessing: Preprocessing, runId: string,
  matlabWorkers: number, reusePreprocessed: boolean | undefined, runOptions: BatchRunOptions,
  report: (event: BatchEvent) => void,
) {
  const onProgress = new Channel<BatchEvent>()
  onProgress.onmessage = report
  const command = engine.python ? 'plugin:' + pythonPivPreview.id + '|analyze' : 'analyze_pivlab_batch'
  return invoke<AnalysisResult | { paused: true }>(command, {
    root, case: name, images, preprocessing,
    pythonPreprocessing: engine.pythonPreprocessing,
    runId, onProgress,
    reusePreprocessed: runOptions.streamPreprocess ? undefined : reusePreprocessed,
    performanceMode: runOptions.performanceMode,
    datFormat: runOptions.datFormat,
    ...(engine.python ? {} : {
      matlabWorkers,
      chunkMode: runOptions.chunkMode,
      chunkPairs: runOptions.chunkMode === 'adaptive' || runOptions.chunkMode === 'none' ? 0 : runOptions.chunkPairs,
      streamPreprocess: runOptions.streamPreprocess,
      finalSessionOnly: runOptions.finalSessionOnly,
    }),
  })
}

export function pausePivBatch(runId: string) {
  return invoke<void>('pause_piv_batch', { runId })
}
