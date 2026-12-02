import { useState } from 'react'
import { invoke, isTauri } from '@tauri-apps/api/core'

interface Draft {
  parent: string
  mode: 'parameters' | 'custom'
  date: string
  customName: string
  customCases: string
  angle: string
  start: string
  maximum: string
  step: string
  repeats: string
  gain: boolean
  nogain: boolean
  config: boolean
  caseSampleRates: Record<string, string>
}

export interface ActiveExperiment {
  root: string
  date: string
}

interface DirectoryPreview extends ActiveExperiment {
  shared: string[]
  cases: { name: string; stages: string[] }[]
  caseNames: string[]
  caseSampleRates: Record<string, number>
  caseCount: number
  directoryCount: number
}

interface GenerationResult {
  preview: DirectoryPreview
  created: number
  existing: number
  podSettingsStatus: 'created' | 'updated' | 'kept' | null
}

const podSettingsMessage = {
  created: '已生成 PIVPOD 设置。',
  updated: '已更新 PIVPOD 设置。',
  kept: '已沿用当天已有的 PIVPOD 设置。',
}

function makeDraft(): Draft {
  const now = new Date()
  const twoDigits = (value: number) => String(value).padStart(2, '0')
  const date = twoDigits(now.getFullYear() % 100) + twoDigits(now.getMonth() + 1) + twoDigits(now.getDate())
  return {
    parent: '',
    mode: 'parameters',
    date,
    customName: date,
    customCases: '',
    angle: '90',
    start: '10',
    maximum: '40',
    step: '10',
    repeats: '2',
    gain: true,
    nogain: true,
    config: true,
    caseSampleRates: {},
  }
}

function directoryRequest({ mode, customName, customCases, ...fields }: Draft, caseSampleRates: Record<string, string>) {
  return {
    ...fields,
    caseSampleRates,
    custom: mode === 'custom' ? { name: customName, caseNames: customCases } : null,
  }
}

export function useExperimentPreparation() {
  const [draft, setDraft] = useState(makeDraft)
  const [preview, setPreview] = useState<DirectoryPreview | null>(null)
  const [activeExperiment, setActiveExperiment] = useState<ActiveExperiment | null>(null)
  const [busy, setBusy] = useState('')
  const [notice, setNotice] = useState<{ tone: 'success' | 'error'; text: string } | null>(null)
  const desktop = isTauri()

  function update<K extends Exclude<keyof Draft, 'caseSampleRates'>>(key: K, value: Draft[K]) {
    if (draft[key] === value) return
    setDraft(previous => ({
      ...previous,
      [key]: value,
      caseSampleRates: key === 'parent' || key === 'date' || key === 'customName' || key === 'mode'
        ? {} : previous.caseSampleRates,
    }))
    setPreview(null)
    setNotice(null)
  }

  function updateCaseSampleRate(name: string, value: string) {
    setDraft(previous => ({ ...previous, caseSampleRates: { ...previous.caseSampleRates, [name]: value } }))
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
      setPreview(await invoke<DirectoryPreview>('preview_experiment', { draft: directoryRequest(draft, {}) }))
    })
  }

  function generateDirectories() {
    return run('正在生成目录…', async () => {
      const caseSampleRates = draft.config ? draft.caseSampleRates : {}
      const result = await invoke<GenerationResult>('generate_experiment', { draft: directoryRequest(draft, caseSampleRates) })
      setPreview(result.preview)
      if (draft.config) setDraft(previous => ({ ...previous, caseSampleRates: {} }))
      setActiveExperiment({ root: result.preview.root, date: result.preview.date })
      setNotice({
        tone: 'success',
        text: `新建 ${result.created} 个目录，保留 ${result.existing} 个已有目录。`
          + (result.podSettingsStatus ? ` ${podSettingsMessage[result.podSettingsStatus]}` : ''),
      })
    })
  }

  return { draft, preview, activeExperiment, setActiveExperiment, busy, notice, desktop, update, updateCaseSampleRate, browse, previewDirectories, generateDirectories }
}

export type ExperimentPreparation = ReturnType<typeof useExperimentPreparation>
