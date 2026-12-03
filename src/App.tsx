import { invoke } from '@tauri-apps/api/core'
import { Suspense, useEffect, useState, type CSSProperties } from 'react'
import { Archive, ChevronRight, Clapperboard, FlaskConical, FolderOpen, Gauge, Layers3, Palette, Settings2, SlidersHorizontal } from 'lucide-react'
import { version } from '../package.json'
import jasmineFlower from './assets/jasmine-flower.png'
import { ExitDialog } from './ExitDialog'
import { PortraitArtwork } from './PortraitArtwork'
import { Conditions } from './pages/Conditions'
import { useConditions } from './pages/useConditions'
import { Experiment } from './pages/ExperimentPreparation'
import { useExperimentPreparation } from './pages/useExperimentPreparation'
import { Parameters } from './pages/Parameters'
import { ArchivePage } from './pages/ArchiveCleanup'
import { PivBatch } from './pages/PivBatch'
import { usePivBatch } from './pages/usePivBatch'
import { Video } from './pages/Video'
import { Settings } from './pages/Settings'
import { useToolchain } from './pages/useToolchain'
import { usePreprocessing } from './pages/usePivlab'
import { usePlugins } from './plugins/usePlugins'
import { pythonPivPreview } from './plugins/python-piv-preview'
import { pythonPreprocessing } from './plugins/python-preprocessing'
import { themes, type Theme } from './themes'
import {
  defaultBackgroundPlacement, readWorkspaceBackground, saveWorkspaceBackground, workspacePortraits, type CustomPortrait,
} from './workspaceBackground'
import { readCustomPortraits } from './workspacePortraitFile'

const modules = [
  { id: 'experiment', label: '实验准备', icon: FlaskConical },
  { id: 'conditions', label: '工况管理', icon: Layers3 },
  { id: 'parameters', label: '参数配置', icon: SlidersHorizontal },
  { id: 'run', label: '运行工作站', icon: Gauge },
  { id: 'video', label: '图像转视频', icon: Clapperboard },
  { id: 'archive', label: '归档清理', icon: Archive },
  { id: 'settings', label: '设置', icon: Settings2 },
] as const

type Module = typeof modules[number]

const groups = [
  { title: '项目', items: modules.slice(0, 2) },
  { title: '工作流', items: modules.slice(2, 6) },
  { title: '系统', items: modules.slice(6) },
]

export default function App({ restorePlugins }: { restorePlugins: boolean }) {
  const initial = (restorePlugins && modules.find(item => item.id === 'settings')) || modules[0]
  const [current, setCurrent] = useState<Module>(initial)
  const [visited, setVisited] = useState(() => new Set<Module['id']>([initial.id]))
  useEffect(() => {
    if (restorePlugins) void invoke('activate_workstation').catch(() => {})
  }, [restorePlugins])
  const [theme, setTheme] = useState<Theme>('E')
  const [background, setBackground] = useState(readWorkspaceBackground)
  const [customPortraits, setCustomPortraits] = useState<CustomPortrait[]>([])
  useEffect(() => {
    let active = true
    void readCustomPortraits().then(saved => {
      if (active) setCustomPortraits(current => [...saved.filter(item => !current.some(portrait => portrait.id === item.id)), ...current])
    }, () => { /* Built-in portraits stay available. */ })
    return () => { active = false }
  }, [])
  useEffect(() => saveWorkspaceBackground(background), [background])
  const showBackground = background.enabled && background.opacity > 0
  const portraits = [...workspacePortraits, ...customPortraits]
  const portrait = portraits.find(option => option.id === background.portrait) ?? workspacePortraits[0]
  const placement = background.placements[portrait.id] ?? defaultBackgroundPlacement
  const experiment = useExperimentPreparation()
  const plugins = usePlugins()
  const toolchain = useToolchain()

  const root = experiment.activeExperiment?.root ?? ''
  const conditions = useConditions(root, experiment.setActiveExperiment)
  const batch = usePivBatch(root, conditions.refreshPublished)
  const [videoBusy, setVideoBusy] = useState(false)
  const previewEnabled = plugins.entries.some(plugin => plugin.id === pythonPreprocessing.id && plugin.enabled)
  const trialEnabled = plugins.entries.some(plugin => plugin.id === pythonPivPreview.id && plugin.enabled)
  const preprocessing = usePreprocessing(root, previewEnabled)

  function applyTheme(next: Theme) {
    document.documentElement.dataset.theme = next
    setTheme(next)
  }

  function addImportedPortraits(imported: CustomPortrait[]) {
    setCustomPortraits(current => [...current.filter(item => !imported.some(portrait => portrait.id === item.id)), ...imported])
    setBackground(current => ({ ...current, portrait: imported[imported.length - 1].id, enabled: true }))
  }

  function updatePortraitName(next: CustomPortrait) {
    setCustomPortraits(current => current.map(item => item.id === next.id ? next : item))
  }

  function navigate(item: Module) {
    setVisited(previous => previous.has(item.id) ? previous : new Set([...previous, item.id]))
    setCurrent(item)
  }

  return <div className="shell">
    <aside className="sidebar">
      <div className="brand">
        <span className="brand-mark"><img src={jasmineFlower} width={36} height={36} alt="" /></span>
        <strong>Jasmine White</strong>
      </div>
      <nav aria-label="工作站导航">
        {groups.map(({ title, items }) => <div className="nav-group" key={title}>
          <div className="nav-title">{title}</div>
          {items.map(item => <button key={item.id} type="button" title={item.label}
            aria-label={item.label} aria-current={current.id === item.id ? 'page' : undefined}
            onClick={() => navigate(item)}>
            <item.icon size={18} strokeWidth={1.7} aria-hidden="true" /><span>{item.label}</span>
          </button>)}
        </div>)}
      </nav>
      {plugins.entries.map(({ id, enabled, sidebar: Sidebar }) => enabled && Sidebar &&
        <Suspense key={id} fallback={null}><Sidebar /></Suspense>)}
    </aside>

    <header className="topbar">
      <div className="breadcrumbs">
        <FolderOpen size={17} aria-hidden="true" /><span>工作站</span>
        <ChevronRight size={14} aria-hidden="true" /><strong>{current.label}</strong>
      </div>
      <label className="theme-picker">
        <Palette size={16} aria-hidden="true" />
        <select aria-label="界面主题" value={theme} onChange={event => applyTheme(event.target.value as Theme)}>
          {themes.map(option => <option key={option.id} value={option.id}>{option.id} · {option.label}</option>)}
        </select>
      </label>
    </header>

    {showBackground && <div className="workspace-background-layer" aria-hidden="true">
      <div className="workspace-background" data-align={placement.alignment} style={{
        opacity: background.opacity / 100,
        '--background-horizontal-offset': `${placement.horizontalOffset}px`,
        '--background-offset': `${placement.offset}px`,
      } as CSSProperties}>
        <PortraitArtwork portrait={portrait} placement={placement} />
      </div>
    </div>}

    {modules.filter(item => visited.has(item.id)).map(item => <main className="workspace" key={item.id}
      hidden={item.id !== current.id} data-portrait={showBackground || undefined}>
      <div className="page-heading">
        <span className="page-icon"><item.icon size={23} strokeWidth={1.65} aria-hidden="true" /></span>
        <h1>{item.label}</h1>
      </div>
      {item.id === 'experiment' && <Experiment model={experiment} />}
      {item.id === 'conditions' && <Conditions model={conditions} />}
      {item.id === 'parameters' && <Parameters root={root} toolchain={toolchain} model={preprocessing} conditions={conditions}
        active={item.id === current.id}
        batchBusy={batch.busy} runningBatch={batch.jobs.find(job => job.status === 'running' && job.stage !== 'tecplot')}
        previewEnabled={previewEnabled} trialEnabled={trialEnabled} />}
      {item.id === 'run' && <PivBatch key={root} root={root} visible={current.id === item.id} toolchain={toolchain} preprocessing={preprocessing} model={batch} conditions={conditions} python={trialEnabled} pythonPreprocessing={previewEnabled} />}
      {item.id === 'video' && <Video root={root} onRunningChange={setVideoBusy} />}
      {item.id === 'archive' && <ArchivePage root={root} jobsForRoot={batch.jobsForRoot} onCleaned={conditions.refreshPublished} />}
      {item.id === 'settings' && <Settings theme={theme} applyTheme={applyTheme} background={background}
        portraits={portraits} selectedPortrait={portrait.id} changeBackground={setBackground}
        onImport={addImportedPortraits} onRename={updatePortraitName}
        plugins={plugins} toolchain={toolchain} restartingBlocked={batch.busy || videoBusy} openPlugins={restorePlugins} />}
    </main>)}

    <footer className="statusbar">
      <span><span className="status-dot" />就绪</span>
      <span title={experiment.activeExperiment?.root}>当前实验 <b>{experiment.activeExperiment?.date ?? '未选择'}</b></span>
      <span className="status-end">Jasmine White <b>v{version}</b></span>
    </footer>
    <ExitDialog />
  </div>
}
