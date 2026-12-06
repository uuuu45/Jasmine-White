import { useId, useRef, useState } from 'react'
import { ChevronDown, ChevronLeft, ChevronRight, Database, FileText, Folder, FolderOpen, FolderTree, Info, Plus, X } from 'lucide-react'
import { Actions, Empty, Field, Panel } from '../components'
import type { CustomCaseDraft, ExperimentPreparation } from './useExperimentPreparation'
import '../styles/experiment.css'

const rangeFields = [
  ['start', '起始编号', 0, 999999],
  ['maximum', '最大编号', 0, 999999],
  ['step', '编号步长', 0.01, undefined],
] as const

const ratesPerPage = 8

function twoDecimalPlaces(value: string): string {
  const match = /^(\d*)(?:\.(\d{0,2}))?$/.exec(value)
  if (!match || (!match[1] && !match[2])) return value
  return `${match[1] || '0'}.${(match[2] ?? '').padEnd(2, '0')}`
}

function PrefixField({ label, value, history, onChange, onRemember, onForget }: {
  label: string; value: string; history: string[]; onChange: (prefix: string) => void
  onRemember: (prefix: string) => void; onForget: (prefix: string) => void
}) {
  const [open, setOpen] = useState(false)
  const id = useId()
  const toggle = useRef<HTMLButtonElement>(null)

  return <div className="experiment-prefix field" onBlur={event => {
    if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false)
  }} onKeyDown={event => {
    if (event.key === 'Escape' && open && !event.nativeEvent.isComposing) {
      setOpen(false)
      toggle.current?.focus()
    }
  }}>
    <label htmlFor={id}>{label}</label>
    <div className="experiment-prefix-input">
      <input id={id} aria-label={label} autoComplete="off" spellCheck={false} value={value} placeholder="输入前缀"
        onChange={event => onChange(event.target.value)} onBlur={() => onRemember(value)} onKeyDown={event => {
          if (event.nativeEvent.isComposing) return
          if (event.key === 'Enter') {
            event.preventDefault()
            onRemember(value)
            setOpen(false)
          } else if (event.key === 'ArrowDown') {
            event.preventDefault()
            setOpen(true)
            toggle.current?.focus()
          }
        }} />
      <button className="button" ref={toggle} type="button" aria-label={`${label} 的输入记录`}
        aria-expanded={open} aria-controls={`${id}-history`} onClick={() => setOpen(previous => !previous)}>
        <ChevronDown size={16} aria-hidden="true" />
      </button>
    </div>
    <div id={`${id}-history`} className="experiment-prefix-history" hidden={!open}>
      {history.length ? <ul aria-label={`${label} 的输入记录`}>
        {history.map(prefix => <li key={prefix}>
          <button type="button" className="experiment-prefix-option" data-prefix-option onClick={() => {
            onChange(prefix)
            onRemember(prefix)
            setOpen(false)
            toggle.current?.focus()
          }}>{prefix}</button>
          <button type="button" className="experiment-prefix-remove" title={`删除 ${prefix} 的记录`}
            aria-label={`删除前缀 ${prefix} 的记录`} onClick={() => {
              toggle.current?.focus()
              onForget(prefix)
            }}><X size={15} aria-hidden="true" /></button>
        </li>)}
      </ul> : <small>暂无输入记录</small>}
    </div>
  </div>
}

function CustomCases({ model }: { model: ExperimentPreparation }) {
  const { draft, addCustomCase, changeCustomCase, removeCustomCase, pasteCustomCases } = model
  return <fieldset className="wide experiment-naming-group experiment-custom-cases">
    <legend>工况设置</legend>
    <div className="table-wrap">
      <table className="experiment-custom-table" aria-label="自定义工况">
        <thead><tr><th scope="col">工况名称</th><th scope="col">组数</th><th scope="col">增益前缀</th><th scope="col" aria-label="操作" /></tr></thead>
        <tbody>{draft.customCases.map((row, index) => <tr key={row.id}>
          <td><input type="text" aria-label={`第 ${index + 1} 行工况名称`} value={row.name} spellCheck={false}
            onChange={event => changeCustomCase(row.id, { name: event.target.value })} onPaste={event => {
              const names = event.clipboardData.getData('text/plain').split(/\r\n?|\n/).map(name => name.trim()).filter(Boolean)
              if (names.length < 2) return
              event.preventDefault()
              pasteCustomCases(row.id, names)
            }} /></td>
          <td><input type="number" aria-label={`第 ${index + 1} 行组数`} min={1} max={999} step={1} value={row.repeats}
            onChange={event => changeCustomCase(row.id, { repeats: event.target.value })} /></td>
          <td><select aria-label={`第 ${index + 1} 行增益前缀`} value={row.gain}
            onChange={event => changeCustomCase(row.id, { gain: event.target.value as CustomCaseDraft['gain'] })}>
            <option value="original">无前缀</option><option value="gain">gain</option>
            <option value="nogain">nogain</option><option value="both">两种都生成</option>
          </select></td>
          <td><button type="button" className="button experiment-custom-remove" aria-label={`删除第 ${index + 1} 行工况`}
            onClick={() => removeCustomCase(row.id)}><X size={16} aria-hidden="true" /></button></td>
        </tr>)}</tbody>
      </table>
    </div>
    <div className="row experiment-custom-actions">
      <button type="button" className="button" onClick={addCustomCase}><Plus size={16} aria-hidden="true" />添加工况</button>
      <small>名称栏支持一次粘贴多行。</small>
    </div>
  </fieldset>
}

function CaseSampleRates({ preview, edits, disabled, onChange }: {
  preview: NonNullable<ExperimentPreparation['preview']>
  edits: Record<string, string>
  disabled: boolean
  onChange: (name: string, value: string) => void
}) {
  const [pageIndex, setPageIndex] = useState(0)
  const pages = Math.ceil(preview.caseNames.length / ratesPerPage)
  const page = Math.min(pageIndex, pages - 1)
  const names = preview.caseNames.slice(page * ratesPerPage, (page + 1) * ratesPerPage)

  return <fieldset className="experiment-rates" disabled={disabled} aria-describedby="experiment-rate-hint">
    <legend>工况采样率</legend>
    <p id="experiment-rate-hint" className="experiment-rate-hint">填写相邻 DAT 速度场的采样率。留空时按帧序绘图。</p>
    <div className="table-wrap">
      <table aria-label="各工况的采样率">
        <thead><tr><th scope="col">工况目录名</th><th scope="col" className="experiment-rate-value">采样率 (Hz)</th></tr></thead>
        <tbody>{names.map(name => <tr key={name}>
          <td>{name}</td>
          <td><input type="text" inputMode="decimal" aria-label={`${name} 的采样率 (Hz)`}
            value={Object.hasOwn(edits, name) ? edits[name] : Object.hasOwn(preview.caseSampleRates, name) ? String(preview.caseSampleRates[name]) : ''}
            onChange={event => onChange(name, event.target.value)} /></td>
        </tr>)}</tbody>
      </table>
    </div>
    {pages > 1 && <div className="row experiment-rate-pagination">
      <button className="button" type="button" aria-label="采样率上一页" disabled={page === 0}
        onClick={() => setPageIndex(page - 1)}><ChevronLeft size={16} aria-hidden="true" /></button>
      <small aria-live="polite">{page + 1} / {pages}</small>
      <button className="button" type="button" aria-label="采样率下一页" disabled={page + 1 === pages}
        onClick={() => setPageIndex(page + 1)}><ChevronRight size={16} aria-hidden="true" /></button>
    </div>}
  </fieldset>
}

export function Experiment({ model }: { model: ExperimentPreparation }) {
  const {
    draft, preview, activeExperiment, busy, notice, desktop, update, updateCaseSampleRate,
    prefixHistory, rememberPrefix, forgetPrefix, browse, previewDirectories, generateDirectories,
  } = model

  function prefix(field: 'prefixA' | 'prefixB', label: string) {
    return <PrefixField label={label} value={draft[field]} history={prefixHistory[field]}
      onChange={value => update(field, value)} onRemember={value => rememberPrefix(field, value)}
      onForget={value => forgetPrefix(field, value)} />
  }

  return <>
    <div className="context experiment-context">
      <FolderOpen size={17} aria-hidden="true" />
      <strong>当前实验目录</strong>
      <span className="experiment-path" title={activeExperiment?.root}>{activeExperiment?.root ?? '未选择目录'}</span>
      {activeExperiment && <small className="experiment-connected">已设为当前实验</small>}
    </div>
    {notice && <div className={`experiment-notice ${notice.tone}`} role={notice.tone === 'error' ? 'alert' : 'status'}>{notice.text}</div>}
    <div className="layout experiment-layout">
      <Panel title="实验生成设置" icon={Database}>
        <fieldset className="form-grid experiment-form" disabled={Boolean(busy)} aria-label="实验生成参数">
          <div className="field wide">
            <label>实验父目录<input value={draft.parent} placeholder="输入绝对路径或浏览"
              onChange={event => update('parent', event.target.value)} /></label>
            <button className="button path-button" type="button" disabled={!desktop} onClick={browse} aria-label="浏览实验父目录">
              <FolderOpen size={17} aria-hidden="true" />
            </button>
          </div>
          <fieldset className="wide check-row">
            <legend>生成方式</legend>
            <label><input type="radio" name="experiment-mode" checked={draft.mode === 'parameters'}
              onChange={() => update('mode', 'parameters')} />按参数生成</label>
            <label><input type="radio" name="experiment-mode" checked={draft.mode === 'custom'}
              onChange={() => update('mode', 'custom')} />自定义工况</label>
          </fieldset>
          {draft.mode === 'parameters' ? <>
            <Field label="日期 (YYMMDD)" type="text" inputMode="numeric" maxLength={6} value={draft.date}
              onChange={event => update('date', event.target.value)} />
            <Field label="每工况组数" type="number" min={1} max={999} step={1} value={draft.repeats}
              onChange={event => update('repeats', event.target.value)} />
            <fieldset className="wide form-grid experiment-naming-group">
              <legend>工况命名</legend>
              {prefix('prefixA', '前缀 A')}
              <Field label="第一段编号" type="number" min={0} max={999999} step={0.01} value={draft.angle}
                onChange={event => update('angle', event.target.value)} onBlur={event => update('angle', twoDecimalPlaces(event.target.value))} />
              {prefix('prefixB', '前缀 B')}
              {rangeFields.map(([key, label, min, max]) => <Field key={key} label={label} type="number"
                min={min} max={max} step={0.01} value={draft[key]} onChange={event => update(key, event.target.value)}
                onBlur={event => update(key, twoDecimalPlaces(event.target.value))} />)}
            </fieldset>
            <fieldset className="wide check-row experiment-gain">
              <legend>增益状态</legend>
              {(['gain', 'nogain'] as const).map(mode => <label key={mode}>
                <input type="checkbox" checked={draft[mode]} onChange={event => update(mode, event.target.checked)} />{mode}
              </label>)}
            </fieldset>
          </> : <>
            <Field wide label="实验目录名" value={draft.customName}
              onChange={event => update('customName', event.target.value)} />
            <CustomCases model={model} />
          </>}
          <label className="toggle wide">
            <input type="checkbox" checked={draft.config} onChange={event => update('config', event.target.checked)} />
            创建实验公用设置目录及 PIVPOD 设置
          </label>
        </fieldset>
        {draft.config && (preview ? <CaseSampleRates key={preview.root} preview={preview} edits={draft.caseSampleRates}
          disabled={Boolean(busy)} onChange={updateCaseSampleRate} />
          : <p className="experiment-rate-hint experiment-rate-intro">预览后可逐工况填写 DAT 速度场采样率。</p>)}
      </Panel>

      <Panel title="目录结构预览" icon={FolderTree} className="tree-panel">
        {preview ? <>
          <p className="tree-count">{preview.caseCount} 组工况 · {preview.directoryCount} 个目录</p>
          <div className="experiment-tree">
            <details open key={preview.root}>
              <summary className="experiment-tree-root" title={preview.root}><FolderOpen size={16} aria-hidden="true" />{preview.date}</summary>
              <ul>
                {preview.shared.map(folder => folder === '00_config' ? <li key={folder}><details open>
                  <summary><Folder size={15} aria-hidden="true" />{folder}</summary>
                  <ul><li><FileText size={15} aria-hidden="true" />pivpod.json</li></ul>
                </details></li> : <li key={folder}><Folder size={15} aria-hidden="true" />{folder}</li>)}
                {preview.cases.map(entry => <li key={entry.name}><details>
                  <summary><Folder size={15} aria-hidden="true" />{entry.name}</summary>
                  <ul>{entry.stages.map(stage => <li key={stage}><Folder size={15} aria-hidden="true" />{stage}</li>)}</ul>
                </details></li>)}
              </ul>
              {preview.caseCount > preview.cases.length && <p className="tree-more">另有 {preview.caseCount - preview.cases.length} 组工况</p>}
            </details>
          </div>
        </> : <Empty icon={FolderTree} label="暂无目录结构" detail="选择实验父目录后可预览计划生成的目录" />}
        <div className="panel-foot tree-hint"><Info size={15} aria-hidden="true" />预览不会创建目录。</div>
      </Panel>
    </div>
    <Actions hint={busy || (desktop ? '已有目录和数据将被保留' : '请在 Jasmine White 桌面版中生成实验目录')}>
      <button className="button" type="button" disabled={!desktop || Boolean(busy)} onClick={previewDirectories}>
        <FolderTree size={16} aria-hidden="true" />预览目录结构
      </button>
      <button className="button primary" type="button" disabled={!desktop || Boolean(busy)} onClick={generateDirectories}>
        <Plus size={16} aria-hidden="true" />生成目录并设为当前实验
      </button>
    </Actions>
  </>
}
