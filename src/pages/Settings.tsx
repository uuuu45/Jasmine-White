import { invoke } from '@tauri-apps/api/core'
import { useState } from 'react'
import { CircleCheck, Palette, Puzzle, RotateCw, Search, Wrench } from 'lucide-react'
import { Actions, Panel, Tabs } from '../components'
import type { PluginManager } from '../plugins/usePlugins'
import { themes, type Theme } from '../themes'
import type { CustomPortrait, PortraitId, WorkspaceBackground, WorkspacePortrait } from '../workspaceBackground'
import '../styles/plugin-settings.css'

import { BackgroundSettings } from './BackgroundSettings'
import { softwareLabels, type Software, type Toolchain } from './useToolchain'

export const pluginRestartKey = 'jasmine-white:restart:plugins'
const settings = ['背景设置', '插件管理', '工具链'] as const

function PluginSettings({ plugins, restartingBlocked }: { plugins: PluginManager; restartingBlocked: boolean }) {
  const [restarting, setRestarting] = useState(false)
  const [restartError, setRestartError] = useState('')
  async function restart() {
    if (restarting || restartingBlocked || !plugins.desktop) return
    setRestartError('')
    setRestarting(true)
    try { localStorage.setItem(pluginRestartKey, '1') } catch { /* Restart remains available. */ }
    try {
      await invoke('restart_workstation')
    } catch (error) {
      try { localStorage.removeItem(pluginRestartKey) } catch { /* Keep the restart error visible. */ }
      setRestartError(String(error))
      setRestarting(false)
    }
  }
  const active = plugins.entries.filter(plugin => plugin.enabled).length
  return <section className="panel plugin-panel" aria-labelledby="plugin-heading">
    <header className="plugin-panel-header">
      <Puzzle size={22} aria-hidden="true" />
      <div>
        <h2 id="plugin-heading">插件管理</h2>

      </div>
      <span className="plugin-count" data-active={active > 0}>
        {active > 0 && <CircleCheck size={15} aria-hidden="true" />}已启用 {active} 个 / 共 {plugins.entries.length} 个
      </span>
      <button className="button" type="button" disabled={!plugins.desktop || restarting || restartingBlocked}
        title={restartingBlocked ? '有任务正在运行' : undefined} onClick={() => void restart()}>
        <RotateCw size={16} aria-hidden="true" />{restarting ? '正在重启…' : '重启软件'}
      </button>
    </header>
    <div className="plugin-list">
      {restartError && <p className="piv-error" role="alert">{restartError}</p>}
      {plugins.entries.map(({ id, name, description, version, enabled, icon: Icon }) => <article key={id} className="plugin-card" data-active={enabled}>
        <span className="plugin-card-icon"><Icon size={27} strokeWidth={1.7} aria-hidden="true" /></span>
        <div className="plugin-card-body">
          <h3>{name}</h3>
          <p>{description}</p>
          <div className="plugin-card-meta">
            <span>v{version}</span>
            <span className="plugin-state" data-active={enabled}>{!plugins.desktop ? '仅桌面版' : enabled ? '已启用' : '已停用'}</span>
          </div>
        </div>
        <label className="plugin-switch" title={`${enabled ? '停用' : '启用'}${name}`}>
          <input type="checkbox" role="switch" aria-label={`启用${name}`} checked={enabled} disabled={!plugins.desktop || restarting}
            onChange={event => plugins.toggle(id, event.target.checked)} />
          <span aria-hidden="true" />
        </label>
      </article>)}
    </div>
  </section>
}

export function Settings({ theme, applyTheme, background, portraits, selectedPortrait, changeBackground, onImport, onRename, plugins, toolchain, restartingBlocked, openPlugins }: {
  theme: Theme; applyTheme: (value: Theme) => void
  background: WorkspaceBackground; changeBackground: (value: WorkspaceBackground) => void
  portraits: readonly WorkspacePortrait[]; selectedPortrait: PortraitId
  onImport: (portraits: CustomPortrait[]) => void; onRename: (portrait: CustomPortrait) => void
  plugins: PluginManager; toolchain: Toolchain; restartingBlocked: boolean; openPlugins: boolean
}) {
  const [tab, setTab] = useState<typeof settings[number]>(openPlugins ? '插件管理' : '背景设置')

  return <>
    <div className="settings-tabs"><Tabs items={settings} value={tab} onChange={setTab} label="设置页面" /></div>
    {tab === '背景设置' ? <>
      <Panel title="主题" icon={Palette}>
        <div className="theme-options">
          {themes.map(option => <button key={option.id} type="button" aria-pressed={theme === option.id}
            onClick={() => applyTheme(option.id)}>
            <span className={`swatch swatch-${option.id}`} aria-hidden="true"><i /><i /><i /></span>
            <strong>{option.id} · {option.label}</strong>
          </button>)}
        </div>
      </Panel>
      <BackgroundSettings background={background} portraits={portraits} selected={selectedPortrait}
        changeBackground={changeBackground} onImport={onImport} onRename={onRename} />
      <Actions hint={null}><button className="button" type="button" onClick={() => applyTheme('E')}>恢复默认主题</button></Actions>
    </> : tab === '插件管理' ? <PluginSettings plugins={plugins} restartingBlocked={restartingBlocked} /> : <ToolchainSettings model={toolchain} />}
  </>
}

function ToolchainSettings({ model }: { model: Toolchain }) {
  return <Panel title="软件路径与工作站配置" icon={Wrench}>
    <div className="stack">
      {(Object.keys(softwareLabels) as Software[]).map(key => <div className="toolchain-entry" key={key}>
        <strong>{softwareLabels[key]}</strong>
        <span className="toolchain-status" data-found={Boolean(model.paths?.[key])}>
          {model.checking ? '检测中' : !model.paths ? '待检测' : model.paths[key] ? '已找到' : '未找到'}
        </span>
        <span className="toolchain-path" title={model.paths?.[key] ?? undefined}>{model.paths?.[key] ?? '—'}</span>
      </div>)}
      {model.error && <p role="alert" className="piv-error">{model.error}</p>}
      <div className="row">
        <button className="button primary" type="button" disabled={model.checking || !model.desktop} onClick={() => void model.check()}>
          <Search size={16} aria-hidden="true" />{model.checking ? '正在检测…' : '一键检测'}
        </button>
      </div>
    </div>
  </Panel>
}
