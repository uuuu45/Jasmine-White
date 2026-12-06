import { useEffect, useRef, useState, type PointerEvent } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp, ChevronsUpDown, FolderOpen, Image, Layers3, RefreshCw, Save, Trash2 } from 'lucide-react'
import { Actions, Empty, Field, Panel } from '../components'
import { conditionStates, type useConditions, type CaseImage, type Condition } from './useConditions'
import '../styles/conditions.css'

const pageSize = 20
const relativeName = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' })
const timeFormat = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
})

function properties(name: string) {
  const match = /^(?:d\d+(?:\.\d{1,2})?_)?(gain|nogain)_v?(\d+(?:\.\d{1,2})?)(?:_r\d+)?$/i.exec(name)
  return { mode: match?.[1].toLowerCase() ?? null, power: match?.[2] ? Number(match[2]) : null }
}

const stageOrder: Record<Condition['status'], number> = {
  empty: 0, insufficient: 1, ready: 2, renderable: 3, rendered: 4, error: 5,
}

const sortColumns = [
  { key: 'name', label: '工况名称', value: (row: Condition) => row.name },
  { key: 'capture', label: '拍摄频率 (Hz)', value: (row: Condition) => row.captureFps ?? null },
  { key: 'mode', label: '类型', value: (row: Condition) => properties(row.name).mode },
  { key: 'power', label: '功率', value: (row: Condition) => properties(row.name).power },
  { key: 'frames', label: '原始图片', value: (row: Condition) => row.frames },
  { key: 'dat', label: 'DAT', value: (row: Condition) => row.problem ? null : row.dat },
  { key: 'png', label: 'PNG', value: (row: Condition) => row.problem ? null : row.png },
  { key: 'stage', label: '阶段', value: (row: Condition) => stageOrder[row.status] },
  { key: 'modified', label: '目录更新时间', value: (row: Condition) => row.modified },
] as const

type SortColumn = typeof sortColumns[number]
type SortDirection = 'ascending' | 'descending'

function compareConditions(left: Condition, right: Condition, column: SortColumn, direction: SortDirection) {
  const first = column.value(left)
  const second = column.value(right)
  const byName = relativeName.compare(left.name, right.name)
  if (first === null) return second === null ? byName : 1
  if (second === null) return -1
  const order = typeof first === 'string' && typeof second === 'string'
    ? relativeName.compare(first, second) : Number(first) - Number(second)
  return (direction === 'ascending' ? order : -order) || byName
}

function Status({ row }: { row: Condition }) {
  const podDetails = row.pod && `${row.pod.frames.toLocaleString()} 帧 · ${row.pod.modes.toLocaleString()} 阶模态`
  return <div className="case-statuses">
    <span className="case-status" data-stage={row.status} title={row.problem ?? undefined}>{conditionStates[row.status]}</span>
    {row.pod && <span className="case-status" data-stage="rendered" title={podDetails || undefined}>POD 已完成</span>}
  </div>
}

function CaptureFpsField({ row, disabled, save }: {
  row: Condition
  disabled: boolean
  save: (name: string, value: string) => Promise<boolean>
}) {
  const [draft, setDraft] = useState<string | null>(null)
  const saved = row.captureFps == null ? '' : String(row.captureFps)
  const value = draft ?? saved
  const dirty = value.trim() !== saved
  return <form className="case-capture-fps" onSubmit={async event => {
    event.preventDefault()
    if (!disabled && dirty && await save(row.name, value)) setDraft(null)
  }}>
    <input type="text" aria-label={`${row.name} 的拍摄频率 (Hz)`} title="输入相机拍摄频率。清空后保存可删除设置。"
      inputMode="decimal" autoComplete="off" placeholder="—" value={value} disabled={disabled}
      onChange={event => setDraft(event.target.value)}
      onKeyDown={event => { if (event.key === 'Escape') setDraft(null) }} />
    <button className="button" type="submit" aria-label={`保存 ${row.name} 的拍摄频率`}
      title="保存拍摄频率" disabled={disabled || !dirty}><Save size={14} aria-hidden="true" /></button>
  </form>
}

function CaseFrame({ root, name, sample }: { root: string; name: string; sample: string }) {
  const [image, setImage] = useState<CaseImage>()
  const [error, setError] = useState('')
  const imageElement = useRef<HTMLImageElement>(null)

  useEffect(() => {
    let cancelled = false
    void invoke<CaseImage>('preview_condition_image', { root, name, sample })
      .then(result => { if (!cancelled) setImage(result) })
      .catch(error => { if (!cancelled) setError(String(error)) })
    return () => { cancelled = true }
  }, [root, name, sample])

  const extension = sample.slice(sample.lastIndexOf('.') + 1).toUpperCase()
  const format = extension === 'TIF' ? 'TIFF' : extension === 'JPG' ? 'JPEG' : extension

  function resetZoom() {
    const thumbnail = imageElement.current
    if (thumbnail) delete thumbnail.dataset.zoomed
  }

  function zoomAtPointer(event: PointerEvent<HTMLDivElement>) {
    const thumbnail = imageElement.current
    if (event.pointerType !== 'mouse' || !thumbnail?.naturalWidth) return
    const bounds = event.currentTarget.getBoundingClientRect()
    const x = event.clientX - bounds.left
    const y = event.clientY - bounds.top
    const fit = Math.min(bounds.width / thumbnail.naturalWidth, bounds.height / thumbnail.naturalHeight)
    const left = (bounds.width - thumbnail.naturalWidth * fit) / 2
    const top = (bounds.height - thumbnail.naturalHeight * fit) / 2
    if (x < left || x > bounds.width - left || y < top || y > bounds.height - top) {
      resetZoom()
      return
    }
    thumbnail.style.transformOrigin = `${x}px ${y}px`
    thumbnail.dataset.zoomed = 'true'
  }

  return <>
    {image ? <div className="case-preview-surface" onPointerMove={zoomAtPointer} onPointerLeave={resetZoom}>
      <img ref={imageElement} className="case-thumbnail" src={image.url} alt="工况原图预览" draggable={false} />
    </div>
      : <Empty icon={Image} label={error ? '图像无法预览' : '正在读取图像…'} detail={error} />}
    <dl className="info case-preview-meta">
      <div><dt>分辨率</dt><dd>{image ? `${image.width} × ${image.height}` : '—'}</dd></div>
      <div><dt>图像格式</dt><dd>{format}</dd></div>
      <div><dt>当前文件</dt><dd title={sample}>{sample}</dd></div>
    </dl>
  </>
}

function CaseFrames({ root, name, files }: { root: string; name: string; files: string[] }) {
  const [frame, setFrame] = useState(1)
  const [draft, setDraft] = useState('1')
  const total = files.length
  const sample = files[frame - 1]

  function showFrame(next: number) {
    setFrame(next)
    setDraft(String(next))
  }

  return <>
    <form className="case-preview-controls" aria-label="图像切换" onSubmit={event => {
      event.preventDefault()
      showFrame(Number(draft))
    }}>
      <button className="button" type="button" aria-label="上一张" title="上一张" disabled={frame === 1}
        onClick={() => showFrame(frame - 1)}><ChevronLeft size={16} /></button>
      <input aria-label="预览帧号" title="输入帧号，按 Enter 跳转" type="number" min={1} max={total} step={1} required
        value={draft} onChange={event => setDraft(event.target.value)} />
      <small title="图像总数">/ {total.toLocaleString()}</small>
      <button className="button" type="button" aria-label="下一张" title="下一张" disabled={frame === total}
        onClick={() => showFrame(frame + 1)}><ChevronRight size={16} /></button>
    </form>
    <CaseFrame key={sample} root={root} name={name} sample={sample} />
  </>
}

function CaseImagePanel({ root, row }: { root: string; row: Condition }) {
  const [listing, setListing] = useState<{ row: Condition; files: string[]; error?: string }>()

  useEffect(() => {
    if (!row.frames) return
    let cancelled = false
    void invoke<string[]>('list_condition_images', { root, name: row.name })
      .then(files => { if (!cancelled) setListing({ row, files: files.sort(relativeName.compare) }) })
      .catch(error => { if (!cancelled) setListing({ row, files: [], error: String(error) }) })
    return () => { cancelled = true }
  }, [root, row])

  if (!row.frames) return <Empty icon={Image} label="暂无图像数据" />
  if (listing?.row !== row) return <Empty icon={Image} label="正在读取图像列表…" />
  if (listing.error) return <Empty icon={Image} label="无法读取图像列表" detail={listing.error} />
  if (!listing.files.length) return <Empty icon={Image} label="暂无图像数据" />
  return <CaseFrames root={root} name={row.name} files={listing.files} />
}

export function Conditions({ model }: { model: ReturnType<typeof useConditions> }) {
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('')
  const [pageIndex, setPageIndex] = useState(0)
  const [sort, setSort] = useState<{ column: SortColumn; direction: SortDirection }>({ column: sortColumns[0], direction: 'ascending' })
  const dialog = useRef<HTMLDialogElement>(null)
  const { snapshot, selected, activeName, busy, message, plan } = model

  useEffect(() => {
    const element = dialog.current
    if (plan && element && !element.open) element.showModal()
  }, [plan])

  const rows = snapshot?.cases ?? []
  const search = query.trim().toLocaleLowerCase()
  const filtered = rows.filter(row => (!filter || row.status === filter) && row.name.toLocaleLowerCase().includes(search))
    .sort((left, right) => compareConditions(left, right, sort.column, sort.direction))
  const pages = Math.max(1, Math.ceil(filtered.length / pageSize))
  const currentPage = Math.min(pageIndex, pages - 1)
  const displayed = filtered.slice(currentPage * pageSize, (currentPage + 1) * pageSize)
  const active = rows.find(row => row.name === activeName)
  const metrics = [
    ['工况总数', rows.length],
    ['已就绪', rows.filter(row => ['ready', 'renderable', 'rendered'].includes(row.status)).length],
    ['缺少或不足', rows.filter(row => ['empty', 'insufficient'].includes(row.status)).length],
    ['扫描异常', rows.filter(row => row.status === 'error').length],
    ['原始图片', rows.reduce((total, row) => total + row.frames, 0)],
  ] as const
  const allFiltered = filtered.length > 0 && filtered.every(row => selected.has(row.name))

  function changeSort(column: SortColumn) {
    setSort(previous => ({ column, direction: previous.column === column && previous.direction === 'ascending' ? 'descending' : 'ascending' }))
    setPageIndex(0)
  }

  return <>
    <form className="context case-directory" onSubmit={event => {
      event.preventDefault()
      setPageIndex(0)
      void model.refresh()
    }}>
      <label htmlFor="case-experiment-root">实验目录</label>
      <input id="case-experiment-root" autoComplete="off" value={model.path} placeholder="输入已有实验目录或浏览" disabled={Boolean(busy)}
        onChange={event => model.setPath(event.target.value)} />
      <button type="button" className="button" disabled={!model.desktop || Boolean(busy)} onClick={model.browse}>
        <FolderOpen size={16} aria-hidden="true" />浏览
      </button>
      <button type="submit" className="button primary" disabled={!model.desktop || Boolean(busy) || !model.path.trim()}>
        <RefreshCw size={16} aria-hidden="true" />刷新工况
      </button>
    </form>
    {busy && <div className="notice" role="status">{busy}</div>}
    {message && <div className={`experiment-notice ${message.error ? 'error' : ''}`} role={message.error ? 'alert' : 'status'}>{message.text}</div>}
    {snapshot?.captureFpsProblem && <div className="experiment-notice error" role="alert">
      无法读取拍摄频率：{snapshot.captureFpsProblem}
    </div>}
    <div className="summary">
      {metrics.map(([label, value]) => <div className="metric" key={label}>
        <span>{label}</span><strong>{snapshot ? value.toLocaleString() : '—'}</strong>
      </div>)}
    </div>

    <div className="layout list-layout">
      <Panel title="工况列表" icon={Layers3}>
        <div className="toolbar case-toolbar">
          <Field label="搜索工况" type="search" value={query} placeholder="输入工况名称"
            onChange={event => { setQuery(event.target.value); setPageIndex(0) }} />
          <label className="field">工况状态
            <select value={filter} onChange={event => { setFilter(event.target.value); setPageIndex(0) }}>
              <option value="">全部状态</option>
              {Object.entries(conditionStates).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
          <button className="button" type="button" disabled={!filtered.length}
            onClick={() => model.changeSelection(filtered.map(row => row.name), !allFiltered)}>
            {allFiltered ? '取消筛选结果选择' : '全选筛选结果'}
          </button>
          <button className="button" type="button" disabled={!selected.size}
            onClick={() => model.changeSelection([...selected], false)}>清空选择</button>
        </div>
        <div className="table-wrap case-table-wrap">
          <table aria-label="实验工况">
            <thead><tr>
              <th scope="col">选择</th>
              {sortColumns.map(column => {
                const direction = sort.column === column ? sort.direction : undefined
                const Icon = direction === 'ascending' ? ChevronUp : direction === 'descending' ? ChevronDown : ChevronsUpDown
                return <th scope="col" key={column.key} aria-sort={direction}
                  className={column.key === 'capture' ? 'case-capture-column' : undefined}>
                  <button className="case-sort" type="button" onClick={() => changeSort(column)}>
                    {column.label}<Icon size={12} aria-hidden="true" />
                  </button>
                </th>
              })}
            </tr></thead>
            <tbody>
              {displayed.map(row => {
                const { mode, power } = properties(row.name)
                return <tr key={`${snapshot?.root}/${row.name}`} className={row.name === activeName ? 'active-case' : ''}>
                  <td><input type="checkbox" aria-label={`选择 ${row.name}`} checked={selected.has(row.name)}
                    onChange={event => model.changeSelection([row.name], event.target.checked)} /></td>
                  <td><button className="case-name" type="button" aria-pressed={row.name === activeName}
                    onClick={() => model.setActiveName(row.name)} title={row.name}>{row.name}</button></td>
                  <td><CaptureFpsField row={row} save={model.saveCaptureFps}
                    disabled={!model.desktop || Boolean(busy || snapshot?.captureFpsProblem) || model.path.trim() !== snapshot?.root} /></td>
                  <td>{mode ?? '—'}</td><td>{power ?? '—'}</td>
                  <td>{row.frames.toLocaleString()}</td><td>{row.problem ? '—' : row.dat.toLocaleString()}</td>
                  <td>{row.problem ? '—' : row.png.toLocaleString()}</td><td><Status row={row} /></td>
                  <td>{row.modified === null ? '—' : timeFormat.format(row.modified * 1000)}</td>
                </tr>
              })}
              {!displayed.length && <tr><td colSpan={sortColumns.length + 1}>
                <Empty icon={Layers3} label={snapshot ? '暂无匹配工况' : '尚未读取实验目录'}
                  detail={snapshot ? '可以修改搜索或状态筛选' : '输入实验目录，或先在实验准备页生成目录'} />
              </td></tr>}
            </tbody>
          </table>
        </div>
        <div className="case-pagination">
          <small>已选 {selected.size} 个 · 筛选结果 {filtered.length} 个</small>
          {pages > 1 && <div className="row">
            <button className="button" type="button" aria-label="上一页" disabled={currentPage === 0} onClick={() => setPageIndex(currentPage - 1)}><ChevronLeft size={16} /></button>
            <small>{currentPage + 1} / {pages}</small>
            <button className="button" type="button" aria-label="下一页" disabled={currentPage + 1 === pages} onClick={() => setPageIndex(currentPage + 1)}><ChevronRight size={16} /></button>
          </div>}
        </div>
      </Panel>

      <Panel title="图像预览" icon={Image} className="case-preview-panel">
        {active && snapshot
          ? <CaseImagePanel key={`${snapshot.root}/${active.name}`}
              root={snapshot.root} row={active} />
          : <Empty icon={Image} label="选择工况查看图像" />}
      </Panel>
    </div>

    <Actions hint={null}>
      <button className="button danger" type="button" disabled={!model.desktop || !selected.size || Boolean(busy) || model.path.trim() !== snapshot?.root}
        onClick={model.requestCleanup}><Trash2 size={16} aria-hidden="true" />删除所选空工况</button>
    </Actions>

    {plan && <dialog className="panel case-dialog" ref={dialog} aria-labelledby="cleanup-heading"
      onCancel={() => model.setPlan(null)}>
      <h2 id="cleanup-heading">空工况清理计划</h2>
      <p>{plan.targets.length ? `将永久删除以下 ${plan.targets.length} 个空工况目录。` : '所选工况中没有可删除的空目录。'}</p>
      <p className="case-dialog-root">{plan.root}</p>
      {plan.targets.length > 0 && <ul>{plan.targets.map(item => <li key={item.name}>{item.name}（{item.directories.length} 个空目录）</li>)}</ul>}
      <div className="row">
        <button className="button" type="button" autoFocus onClick={() => model.setPlan(null)}>{plan.targets.length ? '取消' : '关闭'}</button>
        {plan.targets.length > 0 && <button className="button danger" type="button" onClick={model.confirmCleanup}>确认删除</button>}
      </div>
    </dialog>}
  </>
}
