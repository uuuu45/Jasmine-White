import { useEffect, useRef, useState } from 'react'
import { invoke, isTauri } from '@tauri-apps/api/core'

export interface CustomCaseDraft {
  id: number
  name: string
  repeats: string
  gain: 'original' | 'gain' | 'nogain' | 'both'
}

interface Draft {
  parent: string
  mode: 'parameters' | 'custom'
  date: string
  customName: string
  customCases: CustomCaseDraft[]
  prefixA: string
  prefixB: string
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

type PrefixField = 'prefixA' | 'prefixB'
type PrefixHistory = Record<PrefixField, string[]>
const prefixHistoryKey = 'jasmine-white.experiment.prefix-history'

function loadPrefixHistory(): PrefixHistory {
  try {
    const saved = JSON.parse(localStorage.getItem(prefixHistoryKey) ?? '{}')
    const prefixes = (values: unknown): string[] => Array.isArray(values)
      ? values.filter((value): value is string => typeof value === 'string' && Boolean(value.trim()))
      : []
    return { prefixA: prefixes(saved?.prefixA), prefixB: prefixes(saved?.prefixB) }
  } catch {
    return { prefixA: [], prefixB: [] }
  }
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

const blankCustomCase = (id: number): CustomCaseDraft => ({ id, name: '', repeats: '1', gain: 'original' })

function makeDraft(history: PrefixHistory): Draft {
  const now = new Date()
  const twoDigits = (value: number) => String(value).padStart(2, '0')
  const date = twoDigits(now.getFullYear() % 100) + twoDigits(now.getMonth() + 1) + twoDigits(now.getDate())
  return {
    parent: '',
    mode: 'parameters',
    date,
    customName: date,
    customCases: [blankCustomCase(0)],
    prefixA: history.prefixA[0] ?? '',
    prefixB: history.prefixB[0] ?? '',
    angle: '90.00',
    start: '10.00',
    maximum: '40.00',
    step: '10.00',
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
    custom: mode === 'custom' ? { name: customName,
      caseNames: customCases.map(({ name, repeats, gain }) => ({ name, repeats, gain })) } : null,
  }
}

export function useExperimentPreparation() {
  const [prefixHistory, setPrefixHistory] = useState(loadPrefixHistory)
  const [draft, setDraft] = useState(() => makeDraft(prefixHistory))
  const nextCustomId = useRef(1)
  const [preview, setPreview] = useState<DirectoryPreview | null>(null)
  const [activeExperiment, setActiveExperiment] = useState<ActiveExperiment | null>(null)
  const [busy, setBusy] = useState('')
  const [notice, setNotice] = useState<{ tone: 'success' | 'error'; text: string } | null>(null)
  const desktop = isTauri()

  useEffect(() => {
    try { localStorage.setItem(prefixHistoryKey, JSON.stringify(prefixHistory)) }
    catch { /* The history remains available in this session. */ }
  }, [prefixHistory])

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

  function addCustomCase() {
    update('customCases', [...draft.customCases, blankCustomCase(nextCustomId.current++)])
  }

  function changeCustomCase(id: number, patch: Partial<Omit<CustomCaseDraft, 'id'>>) {
    update('customCases', draft.customCases.map(row => row.id === id ? { ...row, ...patch } : row))
  }

  function removeCustomCase(id: number) {
    const cases = draft.customCases.filter(row => row.id !== id)
    update('customCases', cases.length ? cases : [blankCustomCase(nextCustomId.current++)])
  }

  function pasteCustomCases(id: number, names: string[]) {
    update('customCases', draft.customCases.flatMap(row => row.id === id
      ? names.map((name, index) => ({ ...row, name, id: index === 0 ? id : nextCustomId.current++ })) : row))
  }

  function rememberPrefix(field: PrefixField, value: string) {
    const prefix = value.trim()
    if (!prefix || /[\\/:*?"<>|]/.test(prefix) || (field === 'prefixA' && prefix.startsWith('.'))) return
    setPrefixHistory(previous => {
      if (previous[field][0] === prefix) return previous
      return { ...previous, [field]: [prefix, ...previous[field].filter(item => item.toUpperCase() !== prefix.toUpperCase())] }
    })
  }

  function forgetPrefix(field: PrefixField, prefix: string) {
    setPrefixHistory(previous => ({ ...previous, [field]: previous[field].filter(item => item !== prefix) }))
    if (draft[field].trim().toUpperCase() === prefix.toUpperCase()) update(field, '')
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
      if (draft.mode === 'parameters') {
        rememberPrefix('prefixA', draft.prefixA)
        rememberPrefix('prefixB', draft.prefixB)
      }
      if (draft.config) setDraft(previous => ({ ...previous, caseSampleRates: {} }))
      setActiveExperiment({ root: result.preview.root, date: result.preview.date })
      setNotice({
        tone: 'success',
        text: `新建 ${result.created} 个目录，保留 ${result.existing} 个已有目录。`
          + (result.podSettingsStatus ? ` ${podSettingsMessage[result.podSettingsStatus]}` : ''),
      })
    })
  }

  return { draft, preview, activeExperiment, setActiveExperiment, busy, notice, desktop, update, updateCaseSampleRate,
    addCustomCase, changeCustomCase, removeCustomCase, pasteCustomCases,
    prefixHistory, rememberPrefix, forgetPrefix, browse, previewDirectories, generateDirectories }
}

export type ExperimentPreparation = ReturnType<typeof useExperimentPreparation>
