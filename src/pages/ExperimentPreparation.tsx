import { Database, FileText, Folder, FolderOpen, FolderTree, Info, Plus } from 'lucide-react'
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

export function Experiment({ model }: { model: ExperimentPreparation }) {
  const { draft, preview, activeExperiment, busy, notice, desktop, update, browse, previewDirectories, generateDirectories } = model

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
          <label className="toggle wide">
            <input type="checkbox" checked={draft.config} onChange={event => update('config', event.target.checked)} />
            创建当天公用设置目录及 PIVPOD 设置
          </label>
          {draft.config && <Field label="PIV 速度场采样率 (Hz)" type="number" step="any"
            placeholder="可留空，按帧序绘图" title="相邻 DAT 速度场的采样频率"
            value={draft.velocitySampleRateHz} onChange={event => update('velocitySampleRateHz', event.target.value)} />}
        </fieldset>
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
