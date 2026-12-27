import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { invoke, isTauri } from '@tauri-apps/api/core'
import { Aperture, ChevronLeft, ChevronRight, Expand, Image, Layers, Play, Save, ZoomIn, ZoomOut } from 'lucide-react'
import { Actions, Empty, Panel, Toggle } from '../components'
import type { CaseImage, Condition } from './useConditions'
import type { Preprocessing } from './usePivlab'
import { CalculationCanvas, type Trial } from './CalculationCanvas'
import { trialCalculation, type CalculationSettings as Calculation } from '../plugins/python-piv-preview'
import '../styles/calculation.css'

type NumericField = 'firstOverlapPercent' | 'velocityAutoScale' | 'medianThreshold' | 'correlationThreshold'
type Draft = Omit<Calculation, 'firstStep' | NumericField> & Record<NumericField, string>
type Configuration = { path: string; settings: Calculation }
type ImageView = 'a' | 'b' | 'vectors'
type Job = {
  pairKey: string
  inputKey: string
  result?: Trial
  running: boolean
  error?: string
}

const windowSizes = [512, 256, 128, 64, 32, 16, 8]
const maxPasses = 4

const defaults: Calculation = {
  windows: [64, 32, 16], firstStep: 32, velocityAuto: true, velocityAutoScale: 1.2, interpolate: true,
  localMedian: false, medianThreshold: 3, correlation: true, correlationThreshold: .5,
}
const autoScalePresets = [
  { label: '原版 1.0×', value: '1.00' },
  { label: '宽松 1.2×', value: '1.20' },
  { label: '极宽 1.4×', value: '1.40' },
]
const initialDraft = asDraft(defaults)
function overlapForStep(window: number, step: number) {
  return (window - step) / window * 100
}

function asDraft({ firstStep, firstOverlapPercent, velocityAutoScale, ...settings }: Calculation): Draft {
  return {
    ...settings,
    firstOverlapPercent: String(firstOverlapPercent ?? overlapForStep(settings.windows[0], firstStep)),
    velocityAutoScale: (velocityAutoScale ?? 1).toFixed(2),
    medianThreshold: String(settings.medianThreshold), correlationThreshold: String(settings.correlationThreshold),
  }
}

function fromDraft(draft: Draft): Calculation | undefined {
  const firstOverlapPercent = Number(draft.firstOverlapPercent)
  const velocityAutoScale = Number(draft.velocityAutoScale)
  const medianThreshold = Number(draft.medianThreshold)
  const correlationThreshold = Number(draft.correlationThreshold)
  if (!draft.firstOverlapPercent.trim() || !(firstOverlapPercent >= 0 && firstOverlapPercent <= 100)) return
  if (!draft.velocityAutoScale.trim() || !(velocityAutoScale >= 1 && velocityAutoScale <= 2)) return
  if (!(medianThreshold >= .5 && medianThreshold <= 10 && correlationThreshold >= 0 && correlationThreshold <= 1)
    || !draft.correlationThreshold.trim()) return
  // PIVlab's first step uses a positive, even number of pixels.
  const firstStep = Math.max(2, 2 * Math.round(draft.windows[0] * (100 - firstOverlapPercent) / 200))
  return { ...draft, firstStep, firstOverlapPercent, velocityAutoScale, medianThreshold, correlationThreshold }
}

export function PivCalculation({ root, current, cases, selectCase, preprocessing, geometryRevision, unavailable, batchBusy, loading, pythonTrial, pythonPreprocessing }: {
  root: string; current?: Condition; cases: Condition[]; selectCase: (name: string) => void
  preprocessing: Preprocessing; geometryRevision: number; unavailable: string; batchBusy: boolean; loading: boolean; pythonTrial: boolean; pythonPreprocessing: boolean
}) {
  const name = current?.name
  const caseKey = JSON.stringify([root, name])
  const [drafts, setDrafts] = useState<Record<string, Draft>>({})
  const [saved, setSaved] = useState<Record<string, Configuration | null>>({})
  const [sources, setSources] = useState<{ key: string; names: string[]; error?: string }>()
  const [pairIndexes, setPairIndexes] = useState<Record<string, number>>({})
  const [view, setView] = useState<ImageView>('vectors')
  const [zoom, setZoom] = useState(1)
  const [preview, setPreview] = useState<{ key: string; image?: CaseImage; error?: string }>()
  const [jobs, setJobs] = useState<Record<string, Job>>({})
  const [working, setWorking] = useState(false)
  const running = useRef(false)
  const [saving, setSaving] = useState(false)
  const [feedback, setFeedback] = useState<{ key: string; text: string; error?: boolean }>()
  const [configErrors, setConfigErrors] = useState<Record<string, string>>({})
  const caseSelectId = useId()

  const draft = drafts[caseKey] ?? (saved[caseKey] ? asDraft(saved[caseKey].settings)
    : saved[root] ? asDraft(saved[root].settings) : initialDraft)
  const settings = fromDraft(draft)
  const effectiveOverlap = settings ? overlapForStep(settings.windows[0], settings.firstStep) : undefined
  const overlapAdjusted = effectiveOverlap !== undefined && effectiveOverlap !== settings?.firstOverlapPercent
  const configuration = saved[caseKey] ?? saved[root]
  const savedAs = saved[caseKey] ? '工况配置' : saved[root] ? '实验配置' : ''
  const dirty = Boolean(settings && configuration && JSON.stringify(settings) !== JSON.stringify(fromDraft(asDraft(configuration.settings))))
  const filenames = sources?.key === caseKey ? sources.names : undefined
  const sourceError = sources?.key === caseKey ? sources.error : undefined
  const stride = preprocessing.pairing === 'pairwise' ? 2 : 1
  const pairCount = stride === 2 ? Math.floor((filenames?.length ?? 0) / 2) : Math.max(0, (filenames?.length ?? 0) - 1)
  const pair = Math.min(pairIndexes[caseKey] ?? 0, Math.max(0, pairCount - 1))
  const firstFrame = filenames?.[pair * stride]
  const secondFrame = filenames?.[pair * stride + 1]
  const pairKey = JSON.stringify([caseKey, stride, pair, firstFrame, secondFrame, pythonTrial, pythonPreprocessing, geometryRevision])
  const inputKey = JSON.stringify([settings, preprocessing])
  const job = jobs[caseKey]?.pairKey === pairKey ? jobs[caseKey] : undefined
  const result = job?.result
  const stale = Boolean(result && job?.inputKey !== inputKey)
  const previewName = view === 'b' ? secondFrame : firstFrame
  const imageKey = JSON.stringify([caseKey, previewName])
  const overlay = view === 'vectors' ? result : undefined
  const image = overlay ? { url: overlay.overlayUrl, width: overlay.width, height: overlay.height }
    : preview?.key === imageKey ? preview.image : undefined
  const imageError = preview?.key === imageKey ? preview.error : undefined
  const blocked = loading ? '正在读取工况…' : !root ? '请先在工况管理中选择实验目录。'
    : !name ? '暂无可试算工况' : (current.frames < 2 || (filenames && pairCount === 0)) ? '至少需要两张原始图像。' : ''
  const localFeedback = feedback?.key === caseKey ? feedback : undefined
  const error = job?.error || (localFeedback?.error && localFeedback.text) || configErrors[caseKey] || configErrors[root] || sourceError
  const counts = useMemo(() => {
    const totals = [0, 0, 0, 0]
    result?.vectors.forEach(vector => { totals[vector[6]] += 1 })
    return totals
  }, [result])

  useEffect(() => {
    if (!root || !isTauri()) return
    let active = true
    invoke<Configuration | null>('load_piv_calculation', { root }).then(
      data => { if (active) setSaved(previous => root in previous ? previous : { ...previous, [root]: data }) },
      error => { if (active) setConfigErrors(previous => ({ ...previous, [root]: String(error) })) },
    )
    return () => { active = false }
  }, [root])

  useEffect(() => {
    if (!root || !name || !isTauri()) return
    let active = true
    invoke<Configuration | null>('load_piv_calculation', { root, case: name }).then(
      data => { if (active) setSaved(previous => caseKey in previous ? previous : { ...previous, [caseKey]: data }) },
      error => { if (active) setConfigErrors(previous => ({ ...previous, [caseKey]: String(error) })) },
    )
    invoke<string[]>('list_condition_images', { root, name }).then(
      names => { if (active) setSources({ key: caseKey, names }) },
      error => { if (active) setSources({ key: caseKey, names: [], error: String(error) }) },
    )
    return () => { active = false }
  }, [root, name, caseKey, current?.frames, current?.modified])

  useEffect(() => {
    if (!root || !name || !previewName || !isTauri()) return
    let active = true
    invoke<CaseImage>('preview_condition_image', { root, name, sample: previewName, detailed: true }).then(
      image => { if (active) setPreview({ key: imageKey, image }) },
      error => { if (active) setPreview({ key: imageKey, error: String(error) }) },
    )
    return () => { active = false }
  }, [root, name, previewName, imageKey])

  function update<K extends keyof Draft>(field: K, value: Draft[K]) {
    setDrafts(previous => ({ ...previous, [caseKey]: { ...draft, ...previous[caseKey], [field]: value } }))
    if (localFeedback) setFeedback(undefined)
  }

  function selectWindow(pass: number, value: string) {
    const preceding = draft.windows.slice(0, pass)
    if (!value) {
      update('windows', preceding)
      return
    }
    const size = Number(value)
    update('windows', [...preceding, size, ...draft.windows.slice(pass + 1).map(window => Math.min(window, size))])
  }

  async function save(apply: boolean) {
    if (!root || !settings || (apply && !name)) return
    const key = apply ? caseKey : root
    setSaving(true)
    setFeedback(undefined)
    try {
      const data = await invoke<Configuration>('save_piv_calculation', { root, case: apply ? name : undefined, settings })
      setSaved(previous => ({ ...previous, [key]: data }))
      setConfigErrors(previous => ({ ...previous, [key]: '' }))
      setFeedback({ key: caseKey, text: apply ? '已应用到 ' + name : '已保存实验计算参数' })
    } catch (error) {
      setFeedback({ key: caseKey, text: String(error), error: true })
    } finally {
      setSaving(false)
    }
  }

  async function run() {
    if (!name || !settings || unavailable || batchBusy || !pairCount || running.current) return
    running.current = true
    setWorking(true)
    setView('vectors')
    setZoom(1)
    setFeedback(undefined)
    setJobs(previous => ({ ...previous, [caseKey]: { pairKey, inputKey, running: true } }))
    try {
      const result = await trialCalculation({ python: pythonTrial, pythonPreprocessing }, root, name, pair, preprocessing, settings)
      if (result.names[0] !== firstFrame || result.names[1] !== secondFrame) {
        throw new Error('图像列表已变化，请刷新工况后重新试算。')
      }
      setJobs(previous => ({ ...previous, [caseKey]: { pairKey, inputKey, result, running: false } }))
    } catch (error) {
      setJobs(previous => ({ ...previous, [caseKey]: { pairKey, inputKey, error: String(error), running: false } }))
    } finally {
      running.current = false
      setWorking(false)
    }
  }

  function selectPair(index: number) {
    if (index >= 0 && index < pairCount) {
      setPairIndexes(previous => ({ ...previous, [caseKey]: index }))
      setZoom(1)
    }
  }

  return <>
    <div className="layout parameters-layout calculation-layout">
      <div className="stack calculation-parameters">
        <Panel title="基础计算参数">
          <label className="field" htmlFor={caseSelectId}><span>工况</span>
            <select id={caseSelectId} value={name ?? ''} disabled={!cases.length} onChange={event => selectCase(event.target.value)}>
              {!cases.length && <option value="">{loading ? '正在读取工况…' : '暂无工况'}</option>}
              {cases.map(item => <option key={item.name} value={item.name}>{item.name} | {item.frames.toLocaleString()} 张图片</option>)}
            </select>
          </label>
          <fieldset className="calculation-windows">
            <legend>FFT 多轮窗口 (px)</legend>
            {Array.from({ length: maxPasses }, (_, pass) => (
              <label className="field" key={pass}>
                <span>第 {pass + 1} 轮</span>
                <select value={draft.windows[pass] ?? ''} disabled={pass > draft.windows.length}
                  aria-label={`第 ${pass + 1} 轮 FFT 窗口`}
                  onChange={event => selectWindow(pass, event.target.value)}>
                  {pass > 0 && <option value="">关闭</option>}
                  {windowSizes.filter(size => pass === 0 || size <= (draft.windows[pass - 1] ?? 0))
                    .map(size => <option key={size} value={size}>{size}</option>)}
                </select>
              </label>
            ))}
          </fieldset>
          <div className="calculation-overlap">
            <label className="field calculation-overlap-field">
              <span>首轮重叠率（0–100%）</span>
              <input type="number" min={0} max={100} step="any" value={draft.firstOverlapPercent}
                onChange={event => update('firstOverlapPercent', event.target.value)} />
            </label>
            {overlapAdjusted && <small>按像素网格取整，实际为 {effectiveOverlap.toLocaleString('zh-CN', { maximumFractionDigits: 7 })}%</small>}
          </div>
        </Panel>
        <Panel title="速度校核与插补">
          <div className="calculation-velocity">
            <Toggle checked={draft.velocityAuto} onChange={value => update('velocityAuto', value)}>速度 Auto 校验</Toggle>
            {draft.velocityAuto && <div className="calculation-threshold calculation-auto-scale">
              <div className="calculation-auto-scale-head">
                <span>自动范围外扩（1.0–2.0×）</span>
                <input type="number" min={1} max={2} step={0.05} value={draft.velocityAutoScale}
                  aria-label="速度 Auto 外扩倍率"
                  onChange={event => update('velocityAutoScale', event.target.value)} />
              </div>
              <input type="range" min={1} max={2} step={0.05}
                value={Number.isFinite(Number(draft.velocityAutoScale)) ? Math.min(2, Math.max(1, Number(draft.velocityAutoScale))) : 1.2}
                aria-label="速度 Auto 外扩倍率滑块"
                onChange={event => update('velocityAutoScale', Number(event.target.value).toFixed(2))} />
              <div className="calculation-auto-presets" role="group" aria-label="外扩快捷预设">
                {autoScalePresets.map(preset => (
                  <button key={preset.value} type="button"
                    data-active={Math.abs(Number(draft.velocityAutoScale) - Number(preset.value)) < 0.005 || undefined}
                    onClick={() => update('velocityAutoScale', preset.value)}>{preset.label}</button>
                ))}
              </div>
            </div>}
            <Toggle checked={draft.localMedian} onChange={value => update('localMedian', value)}>局部中值校验</Toggle>
            {draft.localMedian && <label className="field calculation-threshold"><span>局部中值阈值（0.5–10）</span>
              <input type="number" min={.5} max={10} step={.1} value={draft.medianThreshold}
                onChange={event => update('medianThreshold', event.target.value)} /></label>}
            <Toggle checked={draft.interpolate} onChange={value => update('interpolate', value)}>缺失数据插补</Toggle>
          </div>
        </Panel>
        <Panel title="图像校核">
          <div className="calculation-correlation">
            <Toggle checked={draft.correlation} onChange={value => update('correlation', value)}>图像相关校验</Toggle>
            {draft.correlation && <label className="field"><span>相关阈值（0–1）</span>
              <input type="number" min={0} max={1} step={.01} value={draft.correlationThreshold}
                onChange={event => update('correlationThreshold', event.target.value)} /></label>}
          </div>
        </Panel>
      </div>

      <Panel title="计算预览" icon={Aperture} className="canvas-panel calculation-panel">
        <div className="row canvas-tools piv-canvas-tools calculation-tools">
          <button className="button" aria-pressed={view === 'a' || (view === 'vectors' && !result)} onClick={() => setView('a')} disabled={!pairCount}>A 原图</button>
          <button className="button" aria-pressed={view === 'b'} onClick={() => setView('b')} disabled={!pairCount}>B 原图</button>
          <button className="button" aria-pressed={Boolean(overlay)} onClick={() => setView('vectors')} disabled={!result}>
            <Layers size={15} />矢量叠加
          </button>
          <div className="row calculation-zoom">
            <button className="button" title="放大" aria-label="放大计算预览" disabled={!image || zoom >= 4}
              onClick={() => setZoom(Math.min(4, zoom * 1.25))}><ZoomIn size={15} /></button>
            <button className="button" title="缩小" aria-label="缩小计算预览" disabled={!image || zoom <= .5}
              onClick={() => setZoom(Math.max(.5, zoom / 1.25))}><ZoomOut size={15} /></button>
            <button className="button" title="适应窗口" aria-label="适应窗口" disabled={!image}
              onClick={() => setZoom(1)}><Expand size={15} /></button>
          </div>
          <div className="row piv-frames calculation-pairs" aria-label="图像对切换">
            <button className="button" title="上一对" aria-label="上一图像对" disabled={pair === 0 || job?.running}
              onClick={() => selectPair(pair - 1)}><ChevronLeft size={16} /></button>
            <form className="calculation-pair-form" onSubmit={event => {
              event.preventDefault()
              const next = Number(new FormData(event.currentTarget).get('pair')) - 1
              if (Number.isInteger(next)) selectPair(next)
              event.currentTarget.reset()
            }}>
              <input key={pairKey + pairCount} name="pair" inputMode="numeric" pattern="[0-9]+" aria-label="图像对序号"
                title="输入图像对序号，按回车跳转" defaultValue={pairCount ? pair + 1 : 0} disabled={!pairCount || job?.running} />
              <span>/ {pairCount.toLocaleString()}</span>
            </form>
            <button className="button" title="下一对" aria-label="下一图像对" disabled={pair + 1 >= pairCount || job?.running}
              onClick={() => selectPair(pair + 1)}><ChevronRight size={16} /></button>
          </div>
        </div>
        <div className="canvas-surface calculation-surface" aria-busy={job?.running}>
          {image ? <CalculationCanvas image={image} result={overlay} zoom={zoom} />
            : <Empty icon={Image} label={imageError || blocked || (filenames ? '正在读取原图…' : '正在读取图像列表…')} />}
          {job?.running && <div className="calculation-running" role="status">
            <progress aria-label="图像对试算进度" />
            <span>正在试算图像对<span className="piv-progress-dots" aria-hidden="true">...</span></span>
          </div>}
        </div>
        <div className="panel-foot canvas-meta calculation-meta">
          <span>{image ? image.width + ' × ' + image.height : '尺寸 —'}</span>
          {previewName && <span className="piv-filename" title={previewName}>{previewName}</span>}
          {image && <span>{Math.round(zoom * 100)}% 适应倍率</span>}
          {view === 'vectors' && result && <span>px / 对 · 箭长缩放</span>}
        </div>
      </Panel>

      <div className="stack">
        <Panel title="计算结果预览" className="calculation-summary">
          <dl className="info">
            <div><dt>FFT 窗口</dt><dd>{settings?.windows.join(' / ') ?? '—'}</dd></div>
            <div><dt>首轮重叠率</dt><dd>{settings ? settings.firstOverlapPercent + '%' : '—'}</dd></div>
            <div><dt>速度 Auto 校验</dt><dd>{draft.velocityAuto ? '开启' : '关闭'}</dd></div>
            <div><dt>相关阈值</dt><dd>{draft.correlation ? draft.correlationThreshold || '—' : '关闭'}</dd></div>
          </dl>
          <dl className="info calculation-counts">
            {(['有效矢量', '无效矢量', '插补矢量', 'Mask 排除'] as const).map((label, index) =>
              <div key={label} data-vector-status={index + 1}><dt><span aria-hidden="true">{index === 3 ? '⬚' : '→'}</span>{label}</dt>
                <dd>{result ? counts[(index + 1) % 4].toLocaleString() : '—'}</dd></div>)}
          </dl>
          {result && stale && <p className="calculation-result-note">参数或 ROI / Mask 已更新，重新试算可更新矢量。</p>}
          {result && !stale && settings?.velocityAuto && !result.autoApplied &&
            <p className="calculation-result-note">未能确定 Auto 速度范围。</p>}
        </Panel>
      </div>
    </div>
    <Actions className="calculation-actions" hint={error ? <span className="calculation-error" role="alert">{error}</span> :
        <span title={configuration?.path}>{localFeedback?.text || unavailable || blocked || (!settings
          ? '请检查首轮重叠率和校验阈值。'
          : configuration ? savedAs + (dirty ? ' · 有未保存的修改' : '已保存') : '参数尚未保存')}</span>}>
        <button className="button" disabled={!root || saving} onClick={() => setDrafts(previous => ({
          ...previous, [caseKey]: asDraft(configuration?.settings ?? defaults),
        }))}>还原参数</button>
        <button className="button" disabled={!root || !settings || saving || !isTauri()} title="写入实验的 pivlab_calculation.mat" onClick={() => void save(false)}>
          <Save size={16} />保存参数 MAT
        </button>
        <button className="button" disabled={!name || !settings || saving || !isTauri()} title="写入当前工况的 pivlab_calculation.mat" onClick={() => void save(true)}>
          应用配置
        </button>
        <button className="button primary" disabled={!pairCount || !settings || Boolean(unavailable) || working || batchBusy || !isTauri()}
          onClick={() => void run()}><Play size={15} />试算当前图像对</button>
    </Actions>
  </>
}
