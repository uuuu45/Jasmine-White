import { useCallback, useEffect, useRef, useState } from 'react'
import { invoke, isTauri } from '@tauri-apps/api/core'

export const softwareLabels = { matlab: 'MATLAB', pivlab: 'PIVlab', tecplot: 'Tecplot 360', python: 'Python（NumPy、Pillow）', maskEditor: 'ROI / Mask 编辑环境' }
export type Software = keyof typeof softwareLabels
type ToolPaths = Record<Software, string | null>

export function useToolchain() {
  const [paths, setPaths] = useState<ToolPaths | null>(null)
  const [checking, setChecking] = useState(false)
  const [error, setError] = useState('')
  const pending = useRef(false)
  const desktop = isTauri()
  const check = useCallback(async () => {
    if (!desktop || pending.current) return
    pending.current = true
    setChecking(true)
    setError('')
    try {
      setPaths(await invoke<ToolPaths>('detect_toolchain'))
    } catch (failure) {
      setPaths(null)
      setError(String(failure))
    } finally {
      pending.current = false
      setChecking(false)
    }
  }, [desktop])
  useEffect(() => { void check() }, [check])
  function unavailable(...required: Software[]) {
    if (!desktop) return '请在桌面版中使用工具链。'
    if (checking) return '正在检测工具链…'
    if (!paths) return error || '请先在设置中检测工具链。'
    const missing = required.filter(item => !paths[item]).map(item => softwareLabels[item])
    return missing.length ? `未检测到 ${missing.join('、')}，请在设置 → 工具链中重新检测。` : ''
  }
  return { paths, checking, error, desktop, check, unavailable }
}

export type Toolchain = ReturnType<typeof useToolchain>
