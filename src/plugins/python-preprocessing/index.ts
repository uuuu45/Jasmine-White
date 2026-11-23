import { Channel, invoke } from '@tauri-apps/api/core'
import { Aperture } from 'lucide-react'
import type { Preprocessing } from '../../pages/usePivlab'
import type { CaseImage } from '../../pages/useConditions'
import type { PluginDefinition } from '../types'

export const pythonPreprocessing = {
  id: 'python-preprocessing',
  name: 'Python 图像预处理',
  version: '1.0.0',
  description: '图像预览、试算和批处理使用本地 Python 预处理。',
  defaultEnabled: true,
  icon: Aperture,
} satisfies PluginDefinition

export interface PreviewImage extends CaseImage { histogram: number[] }
export interface PreviewFrame { name: string; raw: PreviewImage; processed: PreviewImage }
export interface PreviewProgress { phase: 'background' | 'frames'; completed: number; total: number }
export interface BackgroundSample { used: number; available: number }
interface PreviewResult { frames: PreviewFrame[]; backgrounds: PreviewImage[]; backgroundSample?: BackgroundSample }

export function previewPreprocessing(
  python: boolean, root: string, name: string, settings: Preprocessing, report: (progress: PreviewProgress) => void,
) {
  const onProgress = new Channel<PreviewProgress>()
  onProgress.onmessage = report
  const command = python ? 'plugin:' + pythonPreprocessing.id + '|preview' : 'preview_matlab_preprocessing'
  return invoke<PreviewResult>(command, { root, case: name, settings, onProgress })
}
