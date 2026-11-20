import { Channel, invoke } from '@tauri-apps/api/core'
import { Aperture } from 'lucide-react'
import type { Preprocessing } from '../../pages/usePivlab'
import type { CaseImage } from '../../pages/useConditions'
import type { PluginDefinition } from '../types'

export const pythonPreprocessing = {
  id: 'python-preprocessing',
  name: 'Python 预处理预览',
  version: '1.0.0',
  description: '用本机 Python 生成预处理图、背景图和直方图。',
  defaultEnabled: true,
  icon: Aperture,
} satisfies PluginDefinition

export interface PreviewImage extends CaseImage { histogram: number[] }
export interface PreviewFrame { name: string; raw: PreviewImage; processed: PreviewImage }
export interface PreviewProgress { phase: 'background' | 'frames'; completed: number; total: number }
interface PreviewResult { frames: PreviewFrame[]; backgrounds: PreviewImage[] }

export function previewPreprocessing(
  root: string, name: string, settings: Preprocessing, report: (progress: PreviewProgress) => void,
) {
  const onProgress = new Channel<PreviewProgress>()
  onProgress.onmessage = report
  return invoke<PreviewResult>(`plugin:${pythonPreprocessing.id}|preview`, { root, case: name, settings, onProgress })
}
