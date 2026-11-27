import { invoke, isTauri } from '@tauri-apps/api/core'
import { useEffect, useRef, useState } from 'react'
import { ChartLine, Circle, CircleCheck, Database, FileText, FolderOpen, Image, Layers3, RefreshCw, Search, Terminal, Trash2 } from 'lucide-react'
import { Empty, Panel } from '../components'
import type { BatchJob } from './usePivBatch'
import '../styles/archive.css'

type Artifacts = { files: number; bytes: number }
type Engine = 'python' | 'matlab'
type DatSource = { id: string | null; preprocessing: Engine | null; vectors: Engine | null }
type EngineBadge = Pick<DatSource, 'preprocessing' | 'vectors'>
type Case = { name: string; dat: Artifacts; datSources: DatSource[]; images: Artifacts; error: string | null }
type Inventory = { root: string; cases: Case[] }
type Scope = 'all' | 'artifacts' | 'selected'
type PlanRow = { name: string; dat: number; images: number; bytes: number }
type CleanupScope = { cases: string[]; dat: boolean; images: boolean }
type CleanupPlan = { root: string; scope: CleanupScope; rows: PlanRow[]; signature: string }
type CleanupResult = { removed: number; bytes: number; failed: number; failures: string[] }
type LogEntry = { time: string; message: string; error?: boolean }
const formatTime = new Intl.DateTimeFormat('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })
const bytesFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 })
const engineNames: Record<Engine, string> = { python: 'Python', matlab: 'MATLAB' }

function formatBytes(bytes: number) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const index = bytes === 0 ? 0 : Math.min(units.length - 1, Math.floor(Math.log10(bytes) / 3))
  return bytesFormat.format(bytes / 1000 ** index) + ' ' + units[index]
}

function scopedPlan(item: Case, dat: boolean, images: boolean): PlanRow {
  return { name: item.name, dat: dat ? item.dat.files : 0, images: images ? item.images.files : 0,
    bytes: (dat ? item.dat.bytes : 0) + (images ? item.images.bytes : 0) }
}

function engineBadges(item: Case, jobs: ReadonlyMap<string, BatchJob>): EngineBadge[] {
  if (item.error || !item.dat.files && !item.images.files) return []
  const badges = new Map<string, EngineBadge>()
  const fallback = (value?: boolean): Engine | null => typeof value === 'boolean' ? value ? 'python' : 'matlab' : null
  for (const source of item.datSources) {
    const oldJob = source.id ? jobs.get(source.id) : undefined
    const history = oldJob?.name === item.name && oldJob.result ? oldJob.engine : undefined
    const preprocessing = source.preprocessing ?? fallback(history?.pythonPreprocessing)
    const vectors = source.vectors ?? fallback(history?.python)
    badges.set(`${preprocessing}-${vectors}`, { preprocessing, vectors })
  }
  return badges.size ? [...badges.values()] : [{ preprocessing: null, vectors: null }]
}

function EngineIcon({ engine }: { engine: Engine | null }) {
  if (engine === 'matlab') return <ChartLine size={14} aria-hidden="true" />
  if (engine === null) return <Circle size={13} aria-hidden="true" />
  return <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
    <desc>Snake by Microsoft, VS Code Codicons. CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/). Resized and tinted.</desc>
    <path d="M13 11V10C13 8.897 12.103 8 11 8V3.5C11 2.122 9.879 1 8.5 1H5.5C4.121 1 3 2.122 3 3.5C3 4.009 3.154 4.481 3.416 4.877L2.293 6H1C0.724 6 0.5 6.224 0.5 6.5C0.5 6.776 0.724 7 1 7H2V8C2 8.276 2.224 8.5 2.5 8.5C2.776 8.5 3 8.276 3 8V6.707L4.123 5.584C4.518 5.846 4.991 6 5.5 6H7V8H6C4.897 8 4 8.897 4 10V11C2.897 11 2 11.897 2 13C2 14.103 2.897 15 4 15H13C14.103 15 15 14.103 15 13C15 11.897 14.103 11 13 11ZM13 14H4C3.448 14 3 13.551 3 13C3 12.449 3.448 12 4 12H4.5C4.776 12 5 11.776 5 11.5V10C5 9.449 5.448 9 6 9H7.5C7.776 9 8 8.776 8 8.5V5.5C8 5.224 7.776 5 7.5 5H5.5C4.673 5 4 4.327 4 3.5C4 2.673 4.673 2 5.5 2H8.5C9.327 2 10 2.673 10 3.5V8.5C10 8.776 10.224 9 10.5 9H11C11.552 9 12 9.449 12 10V11H7.5C7.224 11 7 11.224 7 11.5C7 11.776 7.224 12 7.5 12H13C13.552 12 14 12.449 14 13C14 13.551 13.552 14 13 14ZM7 3.5C7 3.776 6.776 4 6.5 4C6.224 4 6 3.776 6 3.5C6 3.224 6.224 3 6.5 3C6.776 3 7 3.224 7 3.5Z" />
  </svg>
}

function EngineBadges({ item, jobs }: { item: Case; jobs: ReadonlyMap<string, BatchJob> }) {
  const badges = engineBadges(item, jobs)
  if (!badges.length) return <span className="archive-engine-empty">—</span>
  return <div className="archive-engine-badges">
    {badges.map(({ preprocessing, vectors }) => {
      const mixed = preprocessing !== vectors
      const tone = preprocessing && vectors ? `${preprocessing}-${vectors}` : 'unknown'
      return <span key={`${preprocessing}-${vectors}`} className="archive-engine-badge" data-engine={tone}>
        <EngineIcon engine={preprocessing} />
        {preprocessing ? engineNames[preprocessing] : mixed ? '未知' : '来源未知'}
        {mixed && <>
          <span className="archive-engine-arrow">→</span>
          <EngineIcon engine={vectors} />
          {vectors ? engineNames[vectors] : '未知'}
        </>}
      </span>
    })}
  </div>
}

export function ArchivePage({ root, jobsForRoot, onCleaned }: {
  root: string; jobsForRoot: (path: string) => BatchJob[]; onCleaned: (path: string) => Promise<void>
}) {
  const [directory, setDirectory] = useState<string>()
  const [revision, setRevision] = useState(0)
  const [readingDirectory, setReadingDirectory] = useState(false)
  const [report, setReport] = useState<{ input: string; revision: number; data?: Inventory; error?: string }>()
  const [pickError, setPickError] = useState('')
  const [selection, setSelection] = useState<{ input: string; names: Set<string> }>()
  const [scope, setScope] = useState<Scope>('all')
  const [dat, setDat] = useState(true)
  const [images, setImages] = useState(true)
  const [messages, setMessages] = useState<LogEntry[]>([])
  const [plan, setPlan] = useState<CleanupPlan>()
  const [action, setAction] = useState<'plan' | 'delete'>()
  const [actionError, setActionError] = useState('')
  const dialog = useRef<HTMLDialogElement>(null)
  const input = directory ?? root
  const desktop = isTauri()
  const current = report?.input === input ? report : undefined
  const inventory = current?.data
  const cases = inventory?.cases ?? []
  const jobs = new Map(inventory ? jobsForRoot(inventory.root).map(job => [job.id, job]) : [])
  const loading = !!input && desktop && current?.revision !== revision
  const selected = selection?.input === input ? selection.names : new Set<string>()
  const eligible = (item: Case) => !item.error && item.dat.files + item.images.files > 0
  const chosen = cases.filter(item => eligible(item) && selected.has(item.name))
  const shown = cases.filter(item => scope === 'selected' ? selected.has(item.name) : scope === 'artifacts' ? eligible(item) : true)
  const selectable = shown.filter(eligible).map(item => item.name)
  const allSelected = selectable.length > 0 && selectable.every(name => selected.has(name))
  const planned = chosen.map(item => scopedPlan(item, dat, images)).filter(item => item.dat + item.images > 0)
  const total = cases.reduce((sum, item) => sum + item.dat.bytes + item.images.bytes, 0)
  const estimate = planned.reduce((sum, item) => sum + item.bytes, 0)
  const fileCount = planned.reduce((sum, item) => sum + item.dat + item.images, 0)

  useEffect(() => {
    if (!desktop || !input) return
    let active = true
    invoke<Inventory>('scan_archive_inventory', { root: input }).then(data => {
      if (!active) return
      setReport({ input, revision, data })
      setSelection(previous => previous?.input === input ? { input, names: new Set(
        data.cases.filter(item => !item.error && item.dat.files + item.images.files > 0 && previous.names.has(item.name))
          .map(item => item.name),
      ) } : previous)
      const incomplete = data.cases.filter(item => item.error).length
      addLog('已扫描 ' + data.cases.length.toLocaleString() + ' 个工况' + (incomplete ? '，' + incomplete + ' 个读取异常' : ''))
    }, error => {
      if (!active) return
      setReport({ input, revision, error: String(error) })
      addLog(String(error), true)
    })
    return () => { active = false }
  }, [desktop, input, revision])

  useEffect(() => {
    if (plan) dialog.current?.showModal()
  }, [plan])

  function addLog(message: string, error = false) {
    const entry = { time: formatTime.format(new Date()), message, error }
    setMessages(previous => [...previous.slice(-19), entry])
  }

  async function browse() {
    setReadingDirectory(true)
    setPickError('')
    try {
      const path = await invoke<string | null>('choose_experiment_directory', { parent: input, pickingParent: false })
      if (path) {
        setDirectory(path)
        setScope('all')
        setRevision(value => value + 1)
      }
    } catch (error) {
      setPickError(String(error))
    } finally {
      setReadingDirectory(false)
    }
  }

  function select(names: string[], checked: boolean) {
    const updated = new Set(selected)
    for (const name of names) {
      if (checked) updated.add(name)
      else updated.delete(name)
    }
    setSelection({ input, names: updated })
  }

  async function openPlan() {
    if (!inventory || loading || action || !planned.length) return
    setAction('plan')
    setActionError('')
    try {
      const scope: CleanupScope = { cases: planned.map(item => item.name), dat, images }
      const next = await invoke<CleanupPlan>('plan_archive_cleanup', { root: inventory.root, scope })
      setPlan(next)
      const files = next.rows.reduce((total, item) => total + item.dat + item.images, 0)
      addLog(`清理计划包含 ${next.rows.length.toLocaleString()} 个工况、${files.toLocaleString()} 个文件`)
    } catch (error) {
      setActionError(String(error))
      addLog(String(error), true)
      setRevision(value => value + 1)
    } finally {
      setAction(undefined)
    }
  }

  async function confirmCleanup() {
    if (!plan || action) return
    setAction('delete')
    setActionError('')
    try {
      const { root, scope, signature } = plan
      const result = await invoke<CleanupResult>('execute_archive_cleanup', { root, scope, signature })
      addLog(`已删除 ${result.removed.toLocaleString()} 个文件（${formatBytes(result.bytes)}）`)
      if (result.failed) {
        const listed = result.failed > result.failures.length ? `前 ${result.failures.length} 条` : '详情'
        setActionError(`${result.failed.toLocaleString()} 个文件清理失败，操作记录已列出${listed}。`)
        for (const failure of result.failures) addLog(failure, true)
      }
      if (result.removed) void onCleaned(root)
    } catch (error) {
      setActionError(String(error))
      addLog(String(error), true)
    } finally {
      setPlan(undefined)
      setAction(undefined)
      setRevision(value => value + 1)
    }
  }

  return <div className="archive-layout">
    <div className="archive-metrics">
      <div className="panel archive-card archive-directory">
        <span className="archive-icon"><FolderOpen size={24} aria-hidden="true" /></span>
        <div><small>实验目录</small><strong title={inventory?.root ?? input}>{inventory?.root ?? (input || '未选择目录')}</strong></div>
        <button className="button" type="button" disabled={!desktop || readingDirectory || !!action} aria-label="浏览实验目录"
          title="浏览实验目录" onClick={() => void browse()}><FolderOpen size={17} aria-hidden="true" /></button>
      </div>
      <div className="panel archive-card">
        <span className="archive-icon"><Layers3 size={24} aria-hidden="true" /></span>
        <div><small>当前工况</small><strong>{inventory ? cases.length.toLocaleString() : '—'}</strong></div>
      </div>
      <div className="panel archive-card">
        <span className="archive-icon"><Database size={24} aria-hidden="true" /></span>
        <div><small>产物占用</small><strong>{inventory ? formatBytes(total) : '—'}</strong></div>
      </div>
      <div className="panel archive-card archive-estimate">
        <span className="archive-icon"><CircleCheck size={24} aria-hidden="true" /></span>
        <div><small>预计释放</small><strong>{inventory ? formatBytes(estimate) : '—'}</strong></div>
      </div>
    </div>
    {(actionError || pickError || current?.error) && <p className="archive-error" role="alert">{actionError || pickError || current?.error}</p>}
    <div className="archive-work">
      <Panel title="选择清理范围" className="archive-options">
        <label className="archive-scope field"><span>工况范围</span>
          <span className="archive-scope-control"><Search size={16} aria-hidden="true" />
            <select value={scope} disabled={!!action} onChange={event => setScope(event.target.value as Scope)}>
              <option value="all">全部工况（{cases.length}）</option>
              <option value="artifacts">有产物的工况（{cases.filter(eligible).length}）</option>
              <option value="selected">已选工况（{chosen.length}）</option>
            </select>
          </span>
        </label>
        <fieldset disabled={!!action}>
          <legend>清理内容</legend>
          <label className="archive-option">
            <input type="checkbox" checked={dat} onChange={event => setDat(event.target.checked)} />
            <FileText size={18} aria-hidden="true" /><span>DAT 文件<small>02_tecplot</small></span>
          </label>
          <label className="archive-option">
            <input type="checkbox" checked={images} onChange={event => setImages(event.target.checked)} />
            <Image size={18} aria-hidden="true" /><span>结果图<small>03_result</small></span>
          </label>
        </fieldset>
        <div className="archive-actions">
          <button className="button" type="button" disabled={!desktop || !input || loading || !!action}
            onClick={() => setRevision(value => value + 1)}><RefreshCw size={16} aria-hidden="true" />刷新工况列表</button>
          <button className="button danger" type="button" disabled={!desktop || !planned.length || loading || !!action}
            onClick={() => void openPlan()}><Trash2 size={16} aria-hidden="true" />{action === 'plan' ? '正在核对…' : '清理所选产物'}</button>
        </div>
      </Panel>
      <Panel title="工况列表" className="archive-table-panel">
        <div className="table-wrap archive-table">
          <table aria-label="工况产物">
            <thead><tr>
              <th scope="col"><input type="checkbox" aria-label="全选当前工况" checked={allSelected}
                disabled={!selectable.length || loading || !!action} onChange={event => select(selectable, event.target.checked)} /> 工况名称</th>
              <th scope="col" className="archive-engine">运行引擎<small>预处理 → 矢量计算</small></th>
              <th scope="col">DAT 文件<small>02_tecplot</small></th>
              <th scope="col">结果图<small>03_result</small></th>
              <th scope="col">占用空间</th>
            </tr></thead>
            <tbody>
              {shown.map(item => <tr key={item.name} data-selected={selected.has(item.name)}>
                <td><label className="archive-case">
                  <input type="checkbox" disabled={!eligible(item) || loading || !!action} checked={selected.has(item.name)}
                    onChange={event => select([item.name], event.target.checked)} /><span>{item.name}</span>
                </label></td>
                <td className="archive-engine"><EngineBadges item={item} jobs={jobs} /></td>
                <td>{item.error ? '—' : item.dat.files.toLocaleString()}</td>
                <td>{item.error ? '—' : item.images.files.toLocaleString()}</td>
                <td>{item.error ? <span className="archive-error" title={item.error}>读取异常</span>
                  : formatBytes(item.dat.bytes + item.images.bytes)}</td>
              </tr>)}
              {!shown.length && <tr><td colSpan={5}><Empty icon={Layers3}
                label={loading ? '正在读取工况…' : !input ? '请选择实验目录' : '暂无匹配工况'} /></td></tr>}
            </tbody>
          </table>
        </div>
        <footer>{loading ? '正在刷新…' : '已选 ' + chosen.length.toLocaleString() + ' 个工况'}</footer>
      </Panel>
    </div>
    <div className="panel archive-bottom">
      <div>
        <h2><Terminal size={16} aria-hidden="true" />操作记录</h2>
        <div className="archive-log" role="log" aria-label="归档操作记录">
          {!messages.length && <p>暂无操作记录</p>}
          {messages.map((entry, index) => <p key={index} data-error={entry.error}>
            <time>{entry.time}</time><span>{entry.message}</span>
          </p>)}
        </div>
      </div>
      <div>
        <h2>清理统计</h2>
        <dl className="archive-totals" data-ready={planned.length > 0}>
          <div><dt>已选工况</dt><dd>{chosen.length.toLocaleString()}</dd></div>
          <div><dt>待清理文件</dt><dd>{fileCount.toLocaleString()}</dd></div>
          <div><dt>预计释放</dt><dd>{formatBytes(estimate)}</dd></div>
        </dl>
      </div>
    </div>
    {plan && <dialog className="panel archive-plan" ref={dialog} aria-labelledby="archive-plan-heading"
      onCancel={event => { event.preventDefault(); if (!action) setPlan(undefined) }}>
      <h2 id="archive-plan-heading">清理计划</h2>
      <p className="archive-plan-root">{plan.root}</p>
      <p className="archive-plan-root">确认后将永久删除下表所列工况中选定类型的文件。</p>
      <div className="table-wrap">
        <table><thead><tr><th scope="col">工况</th><th scope="col">DAT 文件</th><th scope="col">结果图</th><th scope="col">预计释放</th></tr></thead>
          <tbody>{plan.rows.map(item => <tr key={item.name}>
            <td>{item.name}</td><td>{item.dat.toLocaleString()}</td><td>{item.images.toLocaleString()}</td><td>{formatBytes(item.bytes)}</td>
          </tr>)}</tbody>
        </table>
      </div>
      <div className="row">
        <button type="button" autoFocus className="button" disabled={!!action} onClick={() => setPlan(undefined)}>取消</button>
        <button type="button" className="button danger" disabled={!!action} onClick={() => void confirmCleanup()}>
          {action === 'delete' ? '正在清理…' : '确认清理'}
        </button>
      </div>
    </dialog>}
  </div>
}
