import { useState } from 'react'
import { invoke, isTauri } from '@tauri-apps/api/core'

interface Draft {
  parent: string
  date: string
  angle: string
  start: string
  maximum: string
  step: string
  repeats: string
  gain: boolean
  nogain: boolean
  config: boolean
  velocitySampleRateHz: string
}

export interface ActiveExperiment {
  root: string
  date: string
}

interface DirectoryPreview extends ActiveExperiment {
  shared: string[]
  cases: { name: string; stages: string[] }[]
  caseCount: number
  directoryCount: number
}

interface GenerationResult {
  preview: DirectoryPreview
  created: number
  existing: number
  podSettingsCreated: boolean | null
}

function makeDraft(): Draft {
  const now = new Date()
  const twoDigits = (value: number) => String(value).padStart(2, '0')
  return {
    parent: '',
    date: twoDigits(now.getFullYear() % 100) + twoDigits(now.getMonth() + 1) + twoDigits(now.getDate()),
    angle: '90',
    start: '10',
    maximum: '40',
    step: '10',
    repeats: '2',
    gain: true,
    nogain: true,
    config: true,
    velocitySampleRateHz: '',
  }
}

export function useExperimentPreparation() {
  const [draft, setDraft] = useState(makeDraft)
  const [preview, setPreview] = useState<DirectoryPreview | null>(null)
  const [activeExperiment, setActiveExperiment] = useState<ActiveExperiment | null>(null)
  const [busy, setBusy] = useState('')
  const [notice, setNotice] = useState<{ tone: 'success' | 'error'; text: string } | null>(null)
  const desktop = isTauri()

  function update<K extends keyof Draft>(key: K, value: Draft[K]) {
    setDraft(previous => ({ ...previous, [key]: value }))
    setPreview(null)
    setNotice(null)
  }

  async function run(label: string, operation: () => Promise<void>) {
    if (!desktop || busy) return
    setBusy(label)
    setNotice(null)
    try {
      await operation()
    } catch (error) {
      setNotice({ tone: 'error', text: error instanceof Error ? error.message : String(error) })
    } finally {
      setBusy('')
    }
  }

  function browse() {
    return run('正在选择目录…', async () => {
      const parent = await invoke<string | null>('choose_experiment_directory', { parent: draft.parent, pickingParent: true })
      if (parent) update('parent', parent)
    })
  }

  function previewDirectories() {
    return run('正在检查目录…', async () => {
      setPreview(null)
      setPreview(await invoke<DirectoryPreview>('preview_experiment', { draft }))
    })
  }

  function generateDirectories() {
    return run('正在生成目录…', async () => {
      setPreview(null)
      const result = await invoke<GenerationResult>('generate_experiment', { draft })
      setPreview(result.preview)
      setActiveExperiment({ root: result.preview.root, date: result.preview.date })
      setNotice({
        tone: 'success',
        text: `新建 ${result.created} 个目录，保留 ${result.existing} 个已有目录。`
          + (result.podSettingsCreated === null ? '' : result.podSettingsCreated
            ? ' 已生成 PIVPOD 设置。' : ' 已沿用当天已有的 PIVPOD 设置。'),
      })
    })
  }

  return { draft, preview, activeExperiment, setActiveExperiment, busy, notice, desktop, update, browse, previewDirectories, generateDirectories }
}

export type ExperimentPreparation = ReturnType<typeof useExperimentPreparation>
