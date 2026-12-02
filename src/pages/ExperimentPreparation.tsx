import { useState } from 'react'
import { ChevronLeft, ChevronRight, Database, FileText, Folder, FolderOpen, FolderTree, Info, Plus } from 'lucide-react'
import { Actions, Empty, Field, Panel } from '../components'
import type { ExperimentPreparation } from './useExperimentPreparation'
import '../styles/experiment.css'

const numericFields = [
  ['angle', '角度 (°)', 0, 360],
  ['start', '起始功率编号', 0, 999999],
  ['maximum', '最大功率编号', 0, 999999],
  ['step', '功率步长', 1, undefined],
  ['repeats', '每工况组数', 1, 999],
] as const

const ratesPerPage = 8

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
    browse, previewDirectories, generateDirectories,
  } = model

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
            {numericFields.map(([key, label, min, max]) => <Field key={key} label={label} type="number"
              min={min} max={max} step={1} value={draft[key]} onChange={event => update(key, event.target.value)} />)}
            <fieldset className="wide check-row experiment-gain">
              <legend>增益状态</legend>
              {(['gain', 'nogain'] as const).map(mode => <label key={mode}>
                <input type="checkbox" checked={draft[mode]} onChange={event => update(mode, event.target.checked)} />{mode}
              </label>)}
            </fieldset>
          </> : <>
            <Field wide label="实验目录名" value={draft.customName}
              onChange={event => update('customName', event.target.value)} />
            <label className="field wide">
              工况名称（每行一个）
              <textarea className="experiment-custom-cases" rows={5} spellCheck={false} value={draft.customCases}
                placeholder={'对照组\n喷流 02'} onChange={event => update('customCases', event.target.value)} />
            </label>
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
