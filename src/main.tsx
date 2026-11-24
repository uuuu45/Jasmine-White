import { isTauri } from '@tauri-apps/api/core'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { InputContextMenu } from './InputContextMenu'
import { pluginRestartKey } from './pages/Settings'
import './styles/tokens.css'
import './styles/workstation.css'

function restorePluginPage() {
  if (!isTauri()) return false
  try {
    const restore = localStorage.getItem(pluginRestartKey) === '1'
    if (restore) localStorage.removeItem(pluginRestartKey)
    return restore
  } catch {
    return false
  }
}

createRoot(document.getElementById('root')!).render(
  <StrictMode><App restorePlugins={restorePluginPage()} /><InputContextMenu /></StrictMode>,
)
