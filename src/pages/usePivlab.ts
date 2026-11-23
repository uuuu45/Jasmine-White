import { useEffect, useRef, useState } from 'react'
import { invoke, isTauri } from '@tauri-apps/api/core'
import { previewPreprocessing, type BackgroundSample, type PreviewFrame, type PreviewImage, type PreviewProgress } from '../plugins/python-preprocessing'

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
  backgroundSample?: BackgroundSample
  progress?: PreviewProgress
  status: 'running' | 'done' | 'failed'
  error: string
  index: number
  view: ImageView
}

const configurationKey = 'jasmine-white.pivlab.preprocessing.v1'
interface Configuration { path: string; settings: Preprocessing }
export function usePreprocessing(root: string, pythonPreview: boolean) {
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
    if (running.current) return
    running.current = true
    setJob({ root, name, settings: draft, frames: [], backgrounds: [], status: 'running', error: '', index: 0, view: 'raw' })
    try {
      const result = await previewPreprocessing(pythonPreview, root, name, draft, progress => {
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
