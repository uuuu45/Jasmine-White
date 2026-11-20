import { Channel, invoke } from '@tauri-apps/api/core'
import { ScanLine } from 'lucide-react'
import type { Preprocessing } from '../../pages/usePivlab'
import type { Trial } from '../../pages/CalculationCanvas'
import type { PluginDefinition } from '../types'

export const pythonPivPreview = {
  id: 'python-piv-preview',
  name: 'Python 矢量试算',
  version: '1.0.0',
  description: '使用本地 Python 试算图像对和分析图像序列。',
  defaultEnabled: false,
  icon: ScanLine,
} satisfies PluginDefinition

export function trialCalculation(root: string, name: string, pair: number, preprocessing: Preprocessing, settings: object) {
  return invoke<Trial>(`plugin:${pythonPivPreview.id}|trial`, { root, case: name, pair, preprocessing, settings })
}

export type AnalysisProgress = {
  phase: 'background' | 'analysis' | 'sample' | 'export'
  completed: number
  total: number
  elapsedSeconds: number
  preview?: Trial
}

export type AnalysisResult = {
  path: string
  images: number
  pairs: number
  counts: [number, number, number, number]
  elapsedSeconds: number
}

export function analyzeImages(
  root: string, name: string, images: number, preprocessing: Preprocessing, report: (event: AnalysisProgress) => void,
) {
  const onProgress = new Channel<AnalysisProgress>()
  onProgress.onmessage = report
  return invoke<AnalysisResult>(`plugin:${pythonPivPreview.id}|analyze`, { root, case: name, images, preprocessing, onProgress })
}
