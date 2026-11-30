import { useCallback, useEffect, useRef, useState } from 'react'
import { invoke, isTauri } from '@tauri-apps/api/core'
import type { ActiveExperiment } from './useExperimentPreparation'

export const conditionStates = {
  rendered: '已有出图',
  renderable: '可出图',
  ready: '可分析',
  insufficient: '图像不足 2 张',
  empty: '缺少图像',
  error: '扫描异常',
} as const

export interface Condition {
  name: string
  path: string
  rawPath: string
  frames: number
  dat: number
  png: number
  pod: { frames: number; modes: number } | null
  formats: string[]
  sample: string | null
  modified: number | null
  status: keyof typeof conditionStates
  problem: string | null
}

interface Snapshot {
  root: string
  name: string
  cases: Condition[]
}

interface CleanupItem {
  name: string
  reason: string
}

interface CleanupPlan {
  root: string
  targets: { name: string; directories: string[] }[]
  skipped: CleanupItem[]
}

interface CleanupResult {
  removed: string[]
  failures: CleanupItem[]
}

export interface CaseImage {
  url: string
  width: number
  height: number
}

const lastRootKey = 'jasmine-white.conditions.last-root.v1'

function readLastRoot() {
  try { return localStorage.getItem(lastRootKey) ?? '' }
  catch { return '' }
}

export function useConditions(activeRoot: string, activate: (experiment: ActiveExperiment) => void) {
  const [lastRoot] = useState(readLastRoot)
  const [path, setPath] = useState(activeRoot)
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null)
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const [activeName, setActiveName] = useState('')
  const [busy, setBusy] = useState('')
  const [message, setMessage] = useState<{ error: boolean; text: string } | null>(null)
  const [plan, setPlan] = useState<CleanupPlan | null>(null)
  const loadedRoot = useRef('')
  const checkedStartupRoot = useRef(false)
  const running = useRef(false)
  const desktop = isTauri()

  const scan = useCallback(async (root: string, useAsCurrent = false, restoring = false) => {
    const result = await invoke<Snapshot | null>('scan_conditions', { root, restoring })
    if (!result) {
      try { localStorage.removeItem(lastRootKey) } catch { /* Keep the current session usable. */ }
      return
    }
    const sameRoot = result.root === loadedRoot.current
    loadedRoot.current = result.root
    setSnapshot(result)
    setPath(result.root)
    try { localStorage.setItem(lastRootKey, result.root) } catch { /* Keep the current session usable. */ }
    const found = new Set(result.cases.map(row => row.name))
    setSelected(previous => sameRoot ? new Set([...previous].filter(name => found.has(name))) : new Set())
    setActiveName(previous => sameRoot && found.has(previous) ? previous : '')
    if (useAsCurrent) activate({ root: result.root, date: result.name })
  }, [activate])

  const run = useCallback(async (label: string, operation: () => Promise<void>) => {
    if (!desktop || running.current) return
    running.current = true
    setBusy(label)
    setMessage(null)
    try {
      await operation()
    } catch (error) {
      setMessage({ error: true, text: String(error) })
    } finally {
      running.current = false
      setBusy('')
    }
  }, [desktop])

  useEffect(() => {
    const root = activeRoot || (!checkedStartupRoot.current ? lastRoot : '')
    checkedStartupRoot.current = true
    if (root && loadedRoot.current !== root) {
      void run('正在读取工况…', () => scan(root, !activeRoot, !activeRoot))
    }
  }, [activeRoot, lastRoot, run, scan])

  function refresh() {
    return run('正在读取工况…', () => scan(path, true))
  }

  async function refreshPublished(root: string) {
    if (!desktop || running.current || snapshot?.root !== root) return
    try {
      const updated = await invoke<Snapshot | null>('scan_conditions', { root, restoring: false })
      if (updated && !running.current) setSnapshot(previous => previous === snapshot ? updated : previous)
    } catch { /* Keep the prior listing available if this background refresh fails. */ }
  }

  function browse() {
    return run('正在选择实验目录…', async () => {
      const root = await invoke<string | null>('choose_experiment_directory', { parent: path, pickingParent: false })
      if (root) {
        setPath(root)
        await scan(root, true)
      }
    })
  }

  function changeSelection(names: string[], checked: boolean) {
    setSelected(previous => {
      const next = new Set(previous)
      for (const name of names) {
        if (checked) next.add(name)
        else next.delete(name)
      }
      return next
    })
  }

  function requestCleanup() {
    if (!snapshot) return
    return run('正在检查所选工况…', async () => {
      setPlan(await invoke<CleanupPlan>('plan_empty_case_cleanup', { root: snapshot.root, names: [...selected] }))
    })
  }

  function confirmCleanup() {
    if (!plan || !snapshot) return
    setPlan(null)
    return run('正在清理空工况…', async () => {
      const result = await invoke<CleanupResult>('remove_empty_cases', { plan })
      const failures = result.failures.map(item => `${item.name}：${item.reason}`).join('；')
      const text = `已删除 ${result.removed.length} 个空工况。${failures ? ' 未完成：' + failures : ''}`
      try {
        await scan(snapshot.root)
        setMessage({ error: Boolean(failures), text })
      } catch (error) {
        setMessage({ error: true, text: `${text}刷新失败：${String(error)}` })
      } finally {
        setSelected(new Set())
      }
    })
  }

  return {
    path, setPath, snapshot, selected, activeName, setActiveName, busy, message, plan, setPlan,
    desktop, refresh, refreshPublished, browse, changeSelection, requestCleanup, confirmCleanup,
  }
}
