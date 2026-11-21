import { invoke, isTauri } from '@tauri-apps/api/core'
import { useEffect, useRef, useState } from 'react'
import { CircleCheck, Database, FileText, FolderOpen, Image, Layers3, RefreshCw, Search, Terminal } from 'lucide-react'
import { Empty, Panel } from '../components'
import '../styles/archive.css'

type Artifacts = { files: number; bytes: number }
type Case = { name: string; dat: Artifacts; images: Artifacts; error: string | null }
type Inventory = { root: string; cases: Case[] }
type Scope = 'all' | 'artifacts' | 'selected'
type PlanRow = { name: string; dat: number; images: number; bytes: number }
type LogEntry = { time: string; message: string; error?: boolean }
const formatTime = new Intl.DateTimeFormat('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })
const bytesFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 })

function formatBytes(bytes: number) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const index = bytes === 0 ? 0 : Math.min(units.length - 1, Math.floor(Math.log10(bytes) / 3))
  return bytesFormat.format(bytes / 1000 ** index) + ' ' + units[index]
}

function scopedPlan(item: Case, dat: boolean, images: boolean): PlanRow {
  return { name: item.name, dat: dat ? item.dat.files : 0, images: images ? item.images.files : 0,
    bytes: (dat ? item.dat.bytes : 0) + (images ? item.images.bytes : 0) }
}

export function ArchivePage({ root }: { root: string }) {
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
  const [plan, setPlan] = useState<{ root: string; rows: PlanRow[] }>()
  const dialog = useRef<HTMLDialogElement>(null)
  const input = directory ?? root
  const desktop = isTauri()
  const current = report?.input === input ? report : undefined
  const inventory = current?.data
  const cases = inventory?.cases ?? []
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

  function openPlan() {
    if (!inventory || loading || !planned.length) return
    setPlan({ root: inventory.root, rows: planned })
    addLog('清理计划包含 ' + planned.length.toLocaleString() + ' 个工况、' + fileCount.toLocaleString() + ' 个文件')
  }

  return <div className="archive-layout">
    <div className="archive-metrics">
      <div className="panel archive-card archive-directory">
        <span className="archive-icon"><FolderOpen size={24} aria-hidden="true" /></span>
        <div><small>实验目录</small><strong title={inventory?.root ?? input}>{inventory?.root ?? (input || '未选择目录')}</strong></div>
        <button className="button" type="button" disabled={!desktop || readingDirectory} aria-label="浏览实验目录"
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
    {(pickError || current?.error) && <p className="archive-error" role="alert">{pickError || current?.error}</p>}
    <div className="archive-work">
      <Panel title="选择清理范围" className="archive-options">
        <label className="archive-scope field"><span>工况范围</span>
          <span className="archive-scope-control"><Search size={16} aria-hidden="true" />
            <select value={scope} onChange={event => setScope(event.target.value as Scope)}>
              <option value="all">全部工况（{cases.length}）</option>
              <option value="artifacts">有产物的工况（{cases.filter(eligible).length}）</option>
              <option value="selected">已选工况（{chosen.length}）</option>
            </select>
          </span>
        </label>
        <fieldset>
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
          <button className="button" type="button" disabled={!desktop || !input || loading}
            onClick={() => setRevision(value => value + 1)}><RefreshCw size={16} aria-hidden="true" />刷新工况列表</button>
          <button className="button primary" type="button" disabled={!planned.length || loading}
            onClick={openPlan}><FileText size={16} aria-hidden="true" />查看清理计划</button>
        </div>
      </Panel>
      <Panel title="工况列表" className="archive-table-panel">
        <div className="table-wrap archive-table">
          <table aria-label="工况产物">
            <thead><tr>
              <th scope="col"><input type="checkbox" aria-label="全选当前工况" checked={allSelected}
                disabled={!selectable.length || loading} onChange={event => select(selectable, event.target.checked)} /> 工况名称</th>
              <th scope="col">DAT 文件<small>02_tecplot</small></th>
              <th scope="col">结果图<small>03_result</small></th>
              <th scope="col">占用空间</th>
            </tr></thead>
            <tbody>
              {shown.map(item => <tr key={item.name} data-selected={selected.has(item.name)}>
                <td><label className="archive-case">
                  <input type="checkbox" disabled={!eligible(item) || loading} checked={selected.has(item.name)}
                    onChange={event => select([item.name], event.target.checked)} /><span>{item.name}</span>
                </label></td>
                <td>{item.error ? '—' : item.dat.files.toLocaleString()}</td>
                <td>{item.error ? '—' : item.images.files.toLocaleString()}</td>
                <td>{item.error ? <span className="archive-error" title={item.error}>读取异常</span>
                  : formatBytes(item.dat.bytes + item.images.bytes)}</td>
              </tr>)}
              {!shown.length && <tr><td colSpan={4}><Empty icon={Layers3}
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
    {plan && <dialog className="panel archive-plan" ref={dialog} aria-labelledby="archive-plan-heading" onCancel={() => setPlan(undefined)}>
      <h2 id="archive-plan-heading">清理计划</h2>
      <p className="archive-plan-root">{plan.root}</p>
      <div className="table-wrap">
        <table><thead><tr><th scope="col">工况</th><th scope="col">DAT 文件</th><th scope="col">结果图</th><th scope="col">预计释放</th></tr></thead>
          <tbody>{plan.rows.map(item => <tr key={item.name}>
            <td>{item.name}</td><td>{item.dat.toLocaleString()}</td><td>{item.images.toLocaleString()}</td><td>{formatBytes(item.bytes)}</td>
          </tr>)}</tbody>
        </table>
      </div>
      <div className="row"><button type="button" autoFocus className="button" onClick={() => setPlan(undefined)}>关闭</button></div>
    </dialog>}
  </div>
}
