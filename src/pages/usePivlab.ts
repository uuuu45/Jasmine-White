import { useEffect, useRef, useState } from 'react'
import { invoke, isTauri } from '@tauri-apps/api/core'
import type { Condition } from './useConditions'
import { previewPreprocessing, type PreviewFrame, type PreviewImage, type PreviewProgress } from '../plugins/python-preprocessing'

export interface Preprocessing {
  pairing: 'adjacent' | 'pairwise'
  background: 'off' | 'mean' | 'minimum'
  autoContrast: boolean
  clahe: boolean
  claheSize: number
  highpass: boolean
  highpassSize: number
  wiener: boolean
  wienerSize: number
}

export const defaults: Preprocessing = {
  pairing: 'adjacent', background: 'off', autoContrast: true, clahe: true,
  claheSize: 64, highpass: false, highpassSize: 15, wiener: false, wienerSize: 3,
}
export type ImageView = 'raw' | 'processed' | 'background'
interface PreviewJob {
  root: string
  name: string
  settings: Preprocessing
  frames: PreviewFrame[]
  backgrounds: PreviewImage[]
  progress?: PreviewProgress
  status: 'running' | 'done' | 'failed'
  error: string
  index: number
  view: ImageView
}

const configurationKey = 'jasmine-white.pivlab.preprocessing.v1'
interface Configuration { path: string; settings: Preprocessing }
export function usePreprocessing(root: string, previewEnabled: boolean) {
  const [initial] = useState<Preprocessing>(() => {
    try {
      const stored = JSON.parse(localStorage.getItem(configurationKey) ?? '{}')
      const settings = Object.entries(stored).filter(([key]) => Object.prototype.hasOwnProperty.call(defaults, key))
      return { ...defaults, ...Object.fromEntries(settings) }
    } catch { return defaults }
  })
  const [drafts, setDrafts] = useState<Record<string, Preprocessing>>({})
  const [configurations, setConfigurations] = useState<Record<string, Configuration | null>>({})
  const [saveState, setSaveState] = useState<{ root: string; pending: boolean; error: string }>()
  const [loadError, setLoadError] = useState<{ root: string; text: string }>()
  const configuration = configurations[root]
  const draft = drafts[root] ?? configuration?.settings ?? initial
  const saving = saveState?.pending === true
  const configurationError = (saveState?.root === root && saveState.error) || (loadError?.root === root && loadError.text) || ''
  function setDraft(update: Preprocessing | ((previous: Preprocessing) => Preprocessing)) {
    setDrafts(previous => ({ ...previous, [root]: typeof update === 'function'
      ? update(previous[root] ?? configuration?.settings ?? initial) : update }))
  }
  useEffect(() => {
    if (!root || !isTauri() || configuration !== undefined) return
    let active = true
    invoke<Configuration | null>('load_piv_configuration', { root }).then(
      result => { if (active) setConfigurations(previous => ({ ...previous, [root]: result })) },
      error => { if (active) setLoadError({ root, text: String(error) }) },
    )
    return () => { active = false }
  }, [root, configuration])
  const [job, setJob] = useState<PreviewJob>()
  const running = useRef(false)

  async function preview(root: string, name: string) {
    if (!previewEnabled || running.current) return
    running.current = true
    setJob({ root, name, settings: draft, frames: [], backgrounds: [], status: 'running', error: '', index: 0, view: 'raw' })
    try {
      const result = await previewPreprocessing(root, name, draft, progress => {
        setJob(current => current?.status === 'running' && current.root === root && current.name === name
          ? { ...current, progress } : current)
      })
      setJob(current => current && { ...current, ...result, status: 'done' })
    } catch (error) {
      setJob(current => current && { ...current, status: 'failed', error: String(error) })
    } finally { running.current = false }
  }
  async function save() {
    if (!root || saving) return
    setSaveState({ root, pending: true, error: '' })
    try {
      const result = await invoke<Configuration>('save_piv_configuration', { root, settings: draft })
      setConfigurations(previous => ({ ...previous, [root]: result }))
      setLoadError(previous => previous?.root === root ? undefined : previous)
      setSaveState({ root, pending: false, error: '' })
    } catch (error) {
      setSaveState({ root, pending: false, error: String(error) })
    }
  }
  return { draft, configuration, configurationError, saving, setDraft, save, job, setJob, preview }
}
export type PreprocessingModel = ReturnType<typeof usePreprocessing>

export function usePivCases(root: string) {
  const [snapshot, setSnapshot] = useState<{ root: string; cases: Condition[]; error: string }>()
  useEffect(() => {
    if (!root || !isTauri()) return
    let active = true
    invoke<{ cases: Condition[] }>('scan_conditions', { root }).then(
      result => { if (active) setSnapshot({ root, cases: result.cases, error: '' }) },
      failure => { if (active) setSnapshot({ root, cases: [], error: String(failure) }) },
    )
    return () => { active = false }
  }, [root])
  return root && snapshot?.root === root ? snapshot : undefined
}

type Job = { name: string; status: '等待中' | '处理中' | '已完成' | '失败'; detail: string }
export function usePivBatch() {
  const [jobs, setJobs] = useState<Job[]>([])
  const [busy, setBusy] = useState(false)
  async function run(root: string, cases: string[]) {
    if (!cases.length || busy) return
    setBusy(true)
    setJobs(cases.map(name => ({ name, status: '等待中', detail: '' })))
    function update(name: string, status: Job['status'], detail = '') {
      setJobs(previous => previous.map(job => job.name === name ? { name, status, detail } : job))
    }
    try {
      for (const name of cases) {
        update(name, '处理中')
        try {
          const result = await invoke<{ path: string; frames: number }>('batch_pivlab', { root, case: name })
          update(name, '已完成', `${result.frames} 张 · ${result.path}`)
        } catch (failure) { update(name, '失败', String(failure)) }
      }
    } finally { setBusy(false) }
  }
  return { jobs, busy, run }
}
export type PivBatchModel = ReturnType<typeof usePivBatch>
