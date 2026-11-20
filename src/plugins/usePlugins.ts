import { isTauri } from '@tauri-apps/api/core'
import { useState } from 'react'
import { pythonPivPreview } from './python-piv-preview'
import { pythonPreprocessing } from './python-preprocessing'
import { resourceMonitor } from './resource-monitor'
import type { PluginDefinition } from './types'

const catalog: readonly PluginDefinition[] = [resourceMonitor, pythonPreprocessing, pythonPivPreview]
const preference = (id: string) => `jasmine-white:plugin:${id}`

function preferred(plugin: PluginDefinition) {
  try {
    const saved = localStorage.getItem(preference(plugin.id))
    if (saved === 'on' || saved === 'off') return saved === 'on'
  } catch { /* Fall back to the registered default. */ }
  return plugin.defaultEnabled
}

export function usePlugins() {
  const [enabled, setEnabled] = useState(() => Object.fromEntries(catalog.map(plugin => [plugin.id, preferred(plugin)])))
  const desktop = isTauri()

  function toggle(id: string, next: boolean) {
    setEnabled(previous => ({ ...previous, [id]: next }))
    try { localStorage.setItem(preference(id), next ? 'on' : 'off') } catch { /* Session setting still applies. */ }
  }

  const entries = catalog.map(plugin => ({ ...plugin, enabled: desktop && enabled[plugin.id] }))
  return { desktop, entries, toggle }
}

export type PluginManager = ReturnType<typeof usePlugins>
