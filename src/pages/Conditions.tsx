import { useEffect, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { ChevronLeft, ChevronRight, FolderOpen, Image, Layers3, RefreshCw, Trash2 } from 'lucide-react'
import { Actions, Empty, Field, Panel } from '../components'
import type { ActiveExperiment } from './useExperimentPreparation'
import { conditionStates, useConditions, type CaseImage, type Condition } from './useConditions'
import '../styles/conditions.css'

const pageSize = 20
const relativeName = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' })
const timeFormat = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
})

function properties(name: string) {
  const match = /^(?:d\d+_)?(gain|nogain)_v?(\d+)(?:_r\d+)?$/i.exec(name)
  return { mode: match?.[1].toLowerCase(), power: match?.[2] ? Number(match[2]) : '—' }
}

function Status({ row }: { row: Condition }) {
  const tone = row.status === 'error' ? 'error' : ['empty', 'insufficient'].includes(row.status) ? 'warning' : 'ready'
  return <span className={`case-status ${tone}`}>{conditionStates[row.status]}</span>
}

function CaseImagePanel({ root, row }: { root: string; row: Condition }) {
  const [image, setImage] = useState<CaseImage>()
  const [error, setError] = useState('')

  useEffect(() => {
    if (!row.sample) return
    let cancelled = false
    void invoke<CaseImage>('preview_condition_image', { root, name: row.name, sample: row.sample })
      .then(result => { if (!cancelled) setImage(result) })
      .catch(error => { if (!cancelled) setError(String(error)) })
    return () => { cancelled = true }
  }, [root, row.name, row.sample])

  return <>
    {image ? <img className="case-thumbnail" src={image.url} alt="工况样本图像" />
      : <Empty icon={Image} label={error ? '图像无法预览' : row.sample ? '正在读取图像…' : '暂无图像数据'} detail={error} />}
    <dl className="info case-details">
      <div><dt>原始图片</dt><dd>{row.frames.toLocaleString()}</dd></div>
      <div><dt>分辨率</dt><dd>{image ? `${image.width} × ${image.height}` : '—'}</dd></div>
      <div><dt>图像格式</dt><dd>{row.formats.join(' / ') || '—'}</dd></div>
      {row.sample && <div><dt>样本</dt><dd>{row.sample}</dd></div>}
    </dl>
  </>
}

export function Conditions({ activeExperiment, activate }: {
  activeExperiment: ActiveExperiment | null
  activate: (experiment: ActiveExperiment) => void
}) {
  const model = useConditions(activeExperiment?.root ?? '', activate)
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('')
  const [pageIndex, setPageIndex] = useState(0)
  const dialog = useRef<HTMLDialogElement>(null)
  const { snapshot, selected, activeName, busy, message, plan } = model

  useEffect(() => {
    const element = dialog.current
    if (plan && element && !element.open) element.showModal()
  }, [plan])

  const rows = snapshot?.cases ?? []
  const search = query.trim().toLocaleLowerCase()
  const filtered = rows.filter(row => (!filter || row.status === filter) && row.name.toLocaleLowerCase().includes(search))
    .sort((left, right) => relativeName.compare(left.name, right.name))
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

  return <>
    <form className="context case-directory" onSubmit={event => {
      event.preventDefault()
      setPageIndex(0)
      void model.refresh()
    }}>
      <label htmlFor="case-experiment-root">实验目录</label>
      <input id="case-experiment-root" value={model.path} placeholder="输入已有实验目录或浏览" disabled={Boolean(busy)}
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
            <thead><tr>{['选择', '工况名称', '类型', '功率', '原始图片', 'DAT', 'PNG', '阶段', '目录更新时间']
              .map(column => <th scope="col" key={column}>{column}</th>)}</tr></thead>
            <tbody>
              {displayed.map(row => {
                const { mode, power } = properties(row.name)
                return <tr key={row.name} className={row.name === activeName ? 'active-case' : ''}>
                  <td><input type="checkbox" aria-label={`选择 ${row.name}`} checked={selected.has(row.name)}
                    onChange={event => model.changeSelection([row.name], event.target.checked)} /></td>
                  <td><button className="case-name" type="button" aria-pressed={row.name === activeName}
                    onClick={() => model.setActiveName(row.name)} title={row.name}>{row.name}</button></td>
                  <td>{mode ?? '—'}</td><td>{power}</td>
                  <td>{row.frames.toLocaleString()}</td><td>{row.problem ? '—' : row.dat.toLocaleString()}</td>
                  <td>{row.problem ? '—' : row.png.toLocaleString()}</td><td><Status row={row} /></td>
                  <td>{row.modified === null ? '—' : timeFormat.format(row.modified * 1000)}</td>
                </tr>
              })}
              {!displayed.length && <tr><td colSpan={9}>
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

      <div className="stack">
        <Panel title="工况详情">
          {active ? <>
            <div className="case-detail-title"><strong>{active.name}</strong><Status row={active} /></div>
            <dl className="info case-details">
              <div><dt>工况目录</dt><dd className="case-detail-path" title={active.path}>{active.path}</dd></div>
              <div><dt>原始图像目录</dt><dd className="case-detail-path" title={active.rawPath}>{active.rawPath}</dd></div>
              <div><dt>DAT / PNG</dt><dd>{active.problem ? '—' : `${active.dat} / ${active.png}`}</dd></div>
            </dl>
            {active.problem && <p className="case-problem">{active.problem}</p>}
          </> : <Empty icon={Layers3} label="请选择一个工况查看详情" />}
        </Panel>
        <Panel title="图像预览" icon={Image}>
          {active && snapshot
            ? <CaseImagePanel key={`${snapshot.root}/${active.name}/${active.sample ?? ''}/${active.modified ?? 0}`}
                root={snapshot.root} row={active} />
            : <Empty icon={Image} label="暂无图像数据" />}
        </Panel>
      </div>
    </div>

    <Actions hint={snapshot ? '仅清理所选工况中不含文件或链接的目录' : '读取实验目录后可管理工况'}>
      <button className="button danger" type="button" disabled={!model.desktop || !selected.size || Boolean(busy) || model.path.trim() !== snapshot?.root}
        onClick={model.requestCleanup}><Trash2 size={16} aria-hidden="true" />删除所选空工况</button>
    </Actions>

    {plan && <dialog className="panel case-dialog" ref={dialog} aria-labelledby="cleanup-heading"
      onCancel={() => model.setPlan(null)}>
      <h2 id="cleanup-heading">空工况清理计划</h2>
      <p>{plan.targets.length ? `将永久删除以下 ${plan.targets.length} 个空工况目录。` : '所选工况中没有可删除的空目录。'}</p>
      <p className="case-dialog-root">{plan.root}</p>
      {plan.targets.length > 0 && <ul>{plan.targets.map(item => <li key={item.name}>{item.name}（{item.directories.length} 个空目录）</li>)}</ul>}
      {plan.skipped.length > 0 && <ul>{plan.skipped.map(item => <li key={item.name}>{item.name}：{item.reason}</li>)}</ul>}
      <div className="row">
        <button className="button" type="button" autoFocus onClick={() => model.setPlan(null)}>取消</button>
        {plan.targets.length > 0 && <button className="button danger" type="button" onClick={model.confirmCleanup}>确认删除</button>}
      </div>
    </dialog>}
  </>
}
