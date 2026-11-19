import { Suspense, useState } from 'react'
import { Aperture, Archive, ChevronRight, Clapperboard, FlaskConical, FolderOpen, Gauge, Layers3, Palette, Settings2, SlidersHorizontal } from 'lucide-react'
import { Conditions } from './pages/Conditions'
import { Experiment } from './pages/ExperimentPreparation'
import { useExperimentPreparation } from './pages/useExperimentPreparation'
import { Parameters } from './pages/Parameters'
import { Run, Video, ArchivePage } from './pages/Workflow'
import { Settings } from './pages/Settings'
import { usePlugins } from './plugins/usePlugins'
import { themes, type Theme } from './themes'

const modules = [
  { id: 'experiment', label: '实验准备', description: '配置实验目录与工况生成参数', icon: FlaskConical },
  { id: 'conditions', label: '工况管理', description: '查看实验工况、采集信息与处理状态', icon: Layers3 },
  { id: 'parameters', label: '参数配置', description: '配置 PIVlab 分析与 Tecplot 出图', icon: SlidersHorizontal },
  { id: 'run', label: '运行工作站', description: '选择工作流并查看队列、阶段与日志', icon: Gauge },
  { id: 'video', label: '图像转视频', description: '选择图片序列并配置视频导出', icon: Clapperboard },
  { id: 'archive', label: '归档清理', description: '查看实验产物的归档与清理范围', icon: Archive },
  { id: 'settings', label: '设置', description: '管理工作站外观与插件', icon: Settings2 },
] as const

type Module = typeof modules[number]

const groups = [
  { title: '项目', items: modules.slice(0, 2) },
  { title: '工作流', items: modules.slice(2, 6) },
  { title: '系统', items: modules.slice(6) },
]

export default function App() {
  const [current, setCurrent] = useState<Module>(modules[0])
  const [theme, setTheme] = useState<Theme>('E')
  const experiment = useExperimentPreparation()
  const plugins = usePlugins()

  function applyTheme(next: Theme) {
    document.documentElement.dataset.theme = next
    setTheme(next)
  }

  const Icon = current.icon

  return <div className="shell">
    <aside className="sidebar">
      <div className="brand">
        <span className="brand-mark"><Aperture size={25} strokeWidth={1.55} aria-hidden="true" /></span>
        <strong>Jasmine White</strong>
      </div>
      <nav aria-label="工作站导航">
        {groups.map(({ title, items }) => <div className="nav-group" key={title}>
          <div className="nav-title">{title}</div>
          {items.map(item => <button key={item.id} type="button" title={item.label}
            aria-label={item.label} aria-current={current.id === item.id ? 'page' : undefined}
            onClick={() => setCurrent(item)}>
            <item.icon size={18} strokeWidth={1.7} aria-hidden="true" /><span>{item.label}</span>
          </button>)}
        </div>)}
      </nav>
      {plugins.entries.filter(plugin => plugin.enabled).map(({ id, sidebar: Sidebar }) =>
        <Suspense key={id} fallback={null}><Sidebar /></Suspense>)}
      <div className="sidebar-foot"><span className="status-dot" />界面原型</div>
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

    <main className="workspace" key={current.id}>
      <div className="page-heading">
        <span className="page-icon"><Icon size={23} strokeWidth={1.65} aria-hidden="true" /></span>
        <div><h1>{current.label}</h1><p>{current.description}</p></div>
      </div>
      {current.id === 'experiment' && <Experiment model={experiment} />}
      {current.id === 'conditions' && <Conditions activeExperiment={experiment.activeExperiment} activate={experiment.setActiveExperiment} />}
      {current.id === 'parameters' && <Parameters />}
      {current.id === 'run' && <Run />}
      {current.id === 'video' && <Video />}
      {current.id === 'archive' && <ArchivePage />}
      {current.id === 'settings' && <Settings theme={theme} applyTheme={applyTheme} plugins={plugins} />}
    </main>

    <footer className="statusbar">
      <span><span className="status-dot" />就绪</span>
      <span title={experiment.activeExperiment?.root}>当前实验 <b>{experiment.activeExperiment?.date ?? '未选择'}</b></span>
      <span className="status-end">Jasmine White <b>v0.1.0</b></span>
    </footer>
  </div>
}
