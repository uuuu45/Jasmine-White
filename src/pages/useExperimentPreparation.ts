import { useEffect, useRef, useState } from 'react'
import { invoke, isTauri } from '@tauri-apps/api/core'

export interface CustomCaseDraft {
  id: number
  name: string
  repeats: string
  gain: 'original' | 'gain' | 'nogain' | 'both'
}

export interface ScannedExternalCase {
  name: string
  rawPath: string
  frames: number
  width: number | null
  height: number | null
  captureFps: number | null
  formats: string[]
}

export interface ExternalDatasetPreview {
  sourceRoot: string
  suggestedName: string
  cases: ScannedExternalCase[]
  detectedMasks: string[]
}

interface ImportExternalResult {
  root: string
  date: string
  importedCases: number
  maskConvertedPath: string | null
  maskObjects: number | null
  captureRatesSaved: number
}

interface Draft {
  parent: string
  mode: 'parameters' | 'custom' | 'import'
  sourceRoot: string
  importName: string
  maskSource: string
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
    sourceRoot: '',
    importName: '',
    maskSource: '',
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

function directoryRequest({ mode, customName, customCases, sourceRoot: _sr, importName: _in, maskSource: _ms, ...fields }: Draft, caseSampleRates: Record<string, string>) {
  void _sr; void _in; void _ms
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
  const [externalPreview, setExternalPreview] = useState<ExternalDatasetPreview | null>(null)
  const [selectedImportCases, setSelectedImportCases] = useState<Set<string>>(() => new Set())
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
    if (key === 'sourceRoot') {
      setExternalPreview(null)
      setSelectedImportCases(new Set())
    }
    setNotice(null)
  }

  function toggleImportCase(name: string, checked: boolean) {
    setSelectedImportCases(previous => {
      const next = new Set(previous)
      if (checked) next.add(name)
      else next.delete(name)
      return next
    })
  }

  function browseSourceRoot() {
    return run('正在选择源数据目录…', async () => {
      const selected = await invoke<string | null>('choose_experiment_directory', { parent: draft.sourceRoot, pickingParent: false })
      if (selected) {
        setDraft(previous => ({ ...previous, sourceRoot: selected }))
        const scanned = await invoke<ExternalDatasetPreview>('scan_external_dataset', { sourceRoot: selected })
        setExternalPreview(scanned)
        setSelectedImportCases(new Set(scanned.cases.filter(item => item.frames >= 2).map(item => item.name)))
        setDraft(previous => ({
          ...previous,
          sourceRoot: scanned.sourceRoot,
          importName: previous.importName.trim() ? previous.importName : scanned.suggestedName,
          maskSource: previous.maskSource.trim() ? previous.maskSource : (scanned.detectedMasks[0] ?? ''),
        }))
      }
    })
  }

  function browseMaskFile() {
    return run('正在选择 Mask 文件…', async () => {
      const selected = await invoke<string | null>('choose_mask_file', { initial: draft.maskSource || draft.sourceRoot })
      if (selected) setDraft(previous => ({ ...previous, maskSource: selected }))
    })
  }

  function scanExternalDataset() {
    return run('正在扫描源数据目录…', async () => {
      const scanned = await invoke<ExternalDatasetPreview>('scan_external_dataset', { sourceRoot: draft.sourceRoot })
      setExternalPreview(scanned)
      setSelectedImportCases(new Set(scanned.cases.filter(item => item.frames >= 2).map(item => item.name)))
      setDraft(previous => ({
        ...previous,
        sourceRoot: scanned.sourceRoot,
        importName: previous.importName.trim() ? previous.importName : scanned.suggestedName,
        maskSource: previous.maskSource.trim() ? previous.maskSource : (scanned.detectedMasks[0] ?? ''),
      }))
    })
  }

  function importExternalDataset() {
    return run('正在生成零拷贝工作区…', async () => {
      const scanned = externalPreview ?? await invoke<ExternalDatasetPreview>('scan_external_dataset', { sourceRoot: draft.sourceRoot })
      if (!externalPreview) {
        setExternalPreview(scanned)
        setSelectedImportCases(new Set(scanned.cases.filter(item => item.frames >= 2).map(item => item.name)))
      }
      const chosen = scanned.cases.filter(item => externalPreview ? selectedImportCases.has(item.name) : item.frames >= 2)
      if (!chosen.length) throw new Error('请至少勾选一个包含原图的工况。')
      const result = await invoke<ImportExternalResult>('import_external_dataset', {
        request: {
          targetParent: draft.parent,
          workspaceName: draft.importName.trim() || scanned.suggestedName,
          cases: chosen.map(item => ({ name: item.name, rawPath: item.rawPath, captureFps: item.captureFps })),
          maskSource: draft.maskSource.trim() || null,
        },
      })
      setActiveExperiment({ root: result.root, date: result.date })
      const maskNote = result.maskConvertedPath
        ? `；已无损转化 Mask（${result.maskObjects ?? 0} 个有效区域）至共享配置` : ''
      const fpsNote = result.captureRatesSaved > 0 ? `；已自动录入 ${result.captureRatesSaved} 个工况拍摄频率` : ''
      setNotice({
        tone: 'success',
        text: `已零拷贝挂载 ${result.importedCases} 个工况到 ${result.root}（源目录 100% 只读未改动）${maskNote}${fpsNote}。`,
      })
    })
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

  return { draft, preview, externalPreview, selectedImportCases, toggleImportCase, activeExperiment, setActiveExperiment, busy, notice, desktop, update, updateCaseSampleRate,
    addCustomCase, changeCustomCase, removeCustomCase, pasteCustomCases,
    prefixHistory, rememberPrefix, forgetPrefix, browse, browseSourceRoot, browseMaskFile,
    previewDirectories, generateDirectories, scanExternalDataset, importExternalDataset }
}

export type ExperimentPreparation = ReturnType<typeof useExperimentPreparation>
