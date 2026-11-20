import { useEffect, useId, useState } from 'react'
import { invoke, isTauri } from '@tauri-apps/api/core'
import { CircleAlert, CircleCheck, FolderOpen, Play, RotateCcw, Save } from 'lucide-react'
import { Actions, Panel, Tabs, Toggle } from '../components'
import type { Condition } from './useConditions'
import '../styles/tecplot.css'

const tabs = ['模板与校准', '图像与色标', '批次与高级设置'] as const
const products = { speed: '速度大小 + 流线', u: 'U 速度', v: 'V 速度', vorticity: '涡量' } as const
type Product = keyof typeof products
const productKeys = Object.keys(products) as Product[]
type PathKind = 'input' | 'output' | 'template' | 'calibration'
type Numeric = number | ''
type ExportMode = 'instant_four' | 'mean_four'
type Units = 'physical' | 'pixel'
type Settings = {
  version: 1
  inputDir: string
  template: string
  instantTemplates: Partial<Record<Product, string>>
  calibration: string
  outputDir: string
  mode: ExportMode
  products: Product[]
  units: Units
  normalPng: boolean
  highPng: boolean
  width: Numeric
  highWidth: Numeric
  scaleMode: 'shared' | 'per_case'
  figureLayout: 'independent' | 'combined' | 'both'
  rangeMode: 'manual' | 'auto_robust' | 'auto_full'
  overlay: 'none' | 'fixed' | 'moving'
  ranges: Record<Product, [Numeric, Numeric]>
  limit: Numeric
  chunkSize: Numeric
  timeoutSeconds: Numeric
  parallelWorkers: Numeric
  saveLpk: boolean
}
type Profile = { path: string; settings: Settings }
type Calibration = {
  mm_per_px: number
  calibration_length_mm?: number | null
  reference_length_px?: number | null
  interval_ms: number
  warnings: string[]
}
type Inspection = { issues: string[]; calibration: Calibration | null }

const defaults: Settings = {
  version: 1, inputDir: '', template: '', instantTemplates: {}, calibration: '', outputDir: '',
  mode: 'instant_four', products: ['speed', 'vorticity'], units: 'physical',
  normalPng: true, highPng: true, width: 1920, highWidth: 3840,
  scaleMode: 'per_case', figureLayout: 'independent', rangeMode: 'manual', overlay: 'none',
  ranges: { speed: [0, 600], u: [-600, 600], v: [-600, 600], vorticity: [-300, 300] },
  limit: 0, chunkSize: 25, timeoutSeconds: 600, parallelWorkers: 1, saveLpk: false,
}

function PathInput({ id, label, value, kind, onChange, onError }: {
  id?: string; label: string; value: string; kind: PathKind; onChange: (value: string) => void; onError: (error: string) => void
}) {
  const generatedId = useId()
  const fieldId = id ?? generatedId
  const [browsing, setBrowsing] = useState(false)
  async function browse() {
    setBrowsing(true)
    try {
      const selected = await invoke<string | null>('choose_tecplot_path', { kind, current: value })
      if (selected) onChange(selected)
    } catch (error) {
      onError(String(error))
    } finally {
      setBrowsing(false)
    }
  }
  const placeholder = kind === 'calibration' ? '选择校准 JSON' : kind === 'template' ? '选择 Tecplot 模板' : '选择目录'
  return <div className="tecplot-path" data-kind={kind}>
    <label htmlFor={fieldId}>{label}</label>
    <div className="tecplot-path-controls">
      <input id={fieldId} value={value} title={value || undefined} placeholder={placeholder}
        autoComplete="off" spellCheck={false} onChange={event => onChange(event.target.value)} />
      <button type="button" className="button" title={'浏览' + label} aria-label={'浏览' + label}
        disabled={browsing || !isTauri()} onClick={() => void browse()}><FolderOpen size={16} /></button>
    </div>
  </div>
}

function NumberInput({ label, value, onChange, min, max, disabled }: {
  label: string; value: Numeric; onChange: (value: Numeric) => void; min?: number; max?: number; disabled?: boolean
}) {
  return <label className="field"><span>{label}</span>
    <input type="number" value={value} min={min} max={max} step={min === undefined ? 'any' : 1}
      disabled={disabled} onChange={event => onChange(event.target.value === '' ? '' : event.target.valueAsNumber)} />
  </label>
}

function RadioOptions<T extends string>({ label, value, options, onChange }: {
  label: string; value: T; options: ReadonlyArray<{ value: T; label: string; disabled?: boolean }>; onChange: (value: T) => void
}) {
  const id = useId()
  return <fieldset className="tecplot-radio">
    <legend>{label}</legend>
    {options.map(option => <label key={option.value} data-selected={value === option.value}>
      <input type="radio" name={id} value={option.value} checked={value === option.value}
        disabled={option.disabled} onChange={() => onChange(option.value)} />
      {option.label}
    </label>)}
  </fieldset>
}

function positiveInteger(value: Numeric, min = 1, max = Number.MAX_SAFE_INTEGER) {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
}

function validate(settings: Settings) {
  if (settings.mode === 'instant_four' && !settings.products.length) return '至少选择一种瞬态出图变量。'
  if (!settings.normalPng && !settings.highPng && !settings.saveLpk) return '至少选择一种输出格式。'
  if ((settings.normalPng && !positiveInteger(settings.width)) || (settings.highPng && !positiveInteger(settings.highWidth))) {
    return 'PNG 宽度需为正整数。'
  }
  if (!positiveInteger(settings.limit, 0) || !positiveInteger(settings.chunkSize)
    || !positiveInteger(settings.timeoutSeconds) || !positiveInteger(settings.parallelWorkers, 0, 32)) {
    return '请检查处理数量、批次、超时和并发设置。'
  }
  if (settings.mode === 'instant_four' || settings.rangeMode === 'manual') {
    const keys = settings.mode === 'instant_four' ? settings.products : productKeys
    if (keys.some(key => {
      const [low, high] = settings.ranges[key]
      return typeof low !== 'number' || typeof high !== 'number' || !Number.isFinite(low) || !Number.isFinite(high) || low >= high
    })) return '所选变量的色标下限必须小于上限。'
  }
  return ''
}

export function TecplotParameters({ root, current, unavailable }: {
  root: string; current?: Condition; unavailable: string
}) {
  const name = current?.name
  const key = JSON.stringify([root, name])
  const [tab, setTab] = useState<typeof tabs[number]>(tabs[0])
  const [drafts, setDrafts] = useState<Record<string, Settings>>({})
  const [profiles, setProfiles] = useState<Record<string, Profile | null>>({})
  const [report, setReport] = useState<{ key: string; inspection: Inspection }>()
  const [feedback, setFeedback] = useState<{ key: string; text: string; error?: boolean }>()
  const [busy, setBusy] = useState(false)
  const saved = profiles[key] ?? profiles[root]
  const draft = drafts[key] ?? saved?.settings ?? defaults
  const instant = draft.mode === 'instant_four'
  const physical = draft.units === 'physical'
  const selectedProducts = instant ? draft.products : productKeys
  const needsCommon = !instant || selectedProducts.some(product => !draft.instantTemplates[product]?.trim())
  const templatePaths: [string, string][] = needsCommon ? [['出图模板', draft.template]] : []
  if (instant) {
    for (const product of selectedProducts) {
      const path = draft.instantTemplates[product]
      if (path?.trim()) templatePaths.push([products[product] + '专用模板', path])
    }
  }
  const pathRequest = JSON.stringify({
    input: draft.inputDir, output: draft.outputDir, templates: templatePaths,
    calibration: physical ? draft.calibration : undefined,
  })
  const inspection = report?.key === pathRequest ? report.inspection : undefined
  const formIssue = validate(draft)
  const issues = inspection?.issues ?? []
  const valid = Boolean(inspection && !issues.length && !formIssue)
  const info = inspection?.calibration
  const message = feedback?.key === key ? feedback : undefined

  useEffect(() => {
    if (!root || !isTauri()) return
    let live = true
    function load(caseName: string | undefined, target: string) {
      invoke<Profile | null>('load_tecplot_configuration', { root, case: caseName }).then(
        profile => {
          if (!live) return
          if (profile && profile.settings?.version !== 1) {
            setFeedback({ key, text: 'Tecplot 配置版本不受支持。', error: true })
            return
          }
          setProfiles(previous => target in previous ? previous : { ...previous, [target]: profile })
        },
        error => { if (live) setFeedback({ key, text: String(error), error: true }) },
      )
    }
    load(undefined, root)
    if (name) load(name, key)
    return () => { live = false }
  }, [root, name, key])

  useEffect(() => {
    if (!isTauri()) return
    let live = true
    const timer = window.setTimeout(() => {
      invoke<Inspection>('inspect_tecplot_paths', JSON.parse(pathRequest)).then(
        inspection => { if (live) setReport({ key: pathRequest, inspection }) },
        error => { if (live) setReport({ key: pathRequest, inspection: { issues: [String(error)], calibration: null } }) },
      )
    }, 240)
    return () => { live = false; window.clearTimeout(timer) }
  }, [pathRequest])

  function update(patch: Partial<Settings>) {
    setDrafts(previous => ({ ...previous, [key]: { ...draft, ...previous[key], ...patch } }))
    if (message) setFeedback(undefined)
  }
  function showError(text: string) {
    setFeedback({ key, text, error: true })
  }

  async function save(apply: boolean) {
    if (!root || busy || (apply && (!name || !valid || unavailable))) return
    setBusy(true)
    setFeedback(undefined)
    try {
      if (apply) {
        const checked = await invoke<Inspection>('inspect_tecplot_paths', JSON.parse(pathRequest))
        setReport({ key: pathRequest, inspection: checked })
        if (checked.issues.length) return
      }
      const profile = await invoke<Profile>('save_tecplot_configuration', {
        root, case: apply ? name : undefined, settings: draft,
      })
      setProfiles(previous => ({ ...previous, [apply ? key : root]: profile }))
      setFeedback({ key, text: apply ? '已应用到 ' + name : '已保存实验配置' })
    } catch (error) {
      showError(String(error))
    } finally {
      setBusy(false)
    }
  }

  return <>
    <div className="layout tecplot-layout">
      <Panel title="输入与模板" className="tecplot-panel">
        <PathInput id="tec-input" label="输入位置" kind="input" value={draft.inputDir}
          onChange={inputDir => update({ inputDir })} onError={showError} />
        <PathInput id="tec-template" label="出图模板" kind="template" value={draft.template}
          onChange={template => update({ template })} onError={showError} />
        {instant && <fieldset className="tecplot-group tecplot-products">
          <legend>瞬态出图变量</legend>
          {productKeys.map(product => <Toggle key={product} checked={draft.products.includes(product)}
            onChange={enabled => update({ products: productKeys.filter(key => key === product ? enabled : draft.products.includes(key)) })}>
            {products[product]}
          </Toggle>)}
        </fieldset>}
        <div className="tecplot-divided">
          <RadioOptions<ExportMode> label="导出模式" value={draft.mode}
            options={[{ value: 'instant_four', label: '瞬态' }, { value: 'mean_four', label: '平均 · 时均四图' }]}
            onChange={mode => update(mode === 'mean_four' ? { mode, units: 'physical' } : { mode })} />
        </div>
      </Panel>

      <Panel title="校准与单位" className="tecplot-panel tecplot-center">
        <Tabs items={tabs} value={tab} onChange={setTab} label="Tecplot 校准设置" />
        {tab === '模板与校准' && <>
          {instant && Boolean(selectedProducts.length) && <details className="tecplot-details" open={selectedProducts.length === 1}>
            <summary>变量专用模板</summary>
            <div className="tecplot-group">
              {selectedProducts.map(product => <PathInput key={product} label={products[product] + ' LPK 模板路径'} kind="template"
                value={draft.instantTemplates[product] ?? ''} onError={showError}
                onChange={value => update({ instantTemplates: { ...draft.instantTemplates, [product]: value } })} />)}
            </div>
          </details>}
          <RadioOptions<Units> label="出图单位" value={draft.units}
            options={[{ value: 'physical', label: '物理单位 · 使用校准' }, { value: 'pixel', label: '像素单位 · 瞬态', disabled: !instant }]}
            onChange={units => update({ units })} />
          {physical && <PathInput id="tec-calibration" label="校准来源" kind="calibration" value={draft.calibration}
            onChange={calibration => update({ calibration })} onError={showError} />}
          <dl className="info tecplot-units"><div><dt>单位约定</dt>
            <dd>{physical ? '长度 mm · 速度 m/s · 涡量 s⁻¹' : '长度 px · 位移 px/帧 · 涡量 帧⁻¹'}</dd></div></dl>
          {physical && <section className="tecplot-calibration">
            <h3>校准信息</h3>
            {info ? <dl className="info">
              <div><dt>空间分辨率</dt><dd>{info.mm_per_px} mm/px（{+(1 / info.mm_per_px).toFixed(4)} px/mm）</dd></div>
              <div><dt>参考尺寸</dt><dd>{info.calibration_length_mm ? info.calibration_length_mm + ' mm' : '—'}
                {info.reference_length_px ? '（' + info.reference_length_px + ' px）' : ''}</dd></div>
              <div><dt>时间间隔</dt><dd>{info.interval_ms} ms</dd></div>
            </dl> : <small>{draft.calibration ? (inspection ? '校准文件不可用' : '正在校验校准文件…') : '请选择 PIVlab 校准 JSON'}</small>}
            {info?.warnings.map((warning, index) => <small key={index}>{warning}</small>)}
          </section>}
        </>}

        {tab === '图像与色标' && <div className="tecplot-group">
          {instant ? <>
            <label className="field"><span>瞬态跨工况色标</span><select value={draft.scaleMode}
              onChange={event => update({ scaleMode: event.target.value as Settings['scaleMode'] })}>
              <option value="per_case">按工况分别设置</option><option value="shared">全部工况统一</option>
            </select></label>
            {draft.products.includes('vorticity') && <label className="field"><span>涡量图矢量叠加</span>
              <select value={draft.overlay} onChange={event => update({ overlay: event.target.value as Settings['overlay'] })}>
                <option value="none">无叠加</option><option value="fixed">固定网格</option><option value="moving">移动箭尾</option>
              </select></label>}
          </> : <div className="tecplot-pair">
            <label className="field"><span>时均图排版</span><select value={draft.figureLayout}
              onChange={event => update({ figureLayout: event.target.value as Settings['figureLayout'] })}>
              <option value="independent">独立图</option><option value="combined">组合图</option><option value="both">独立图 + 组合图</option>
            </select></label>
            <label className="field"><span>时均色标</span><select value={draft.rangeMode}
              onChange={event => update({ rangeMode: event.target.value as Settings['rangeMode'] })}>
              <option value="manual">手动范围</option><option value="auto_robust">自动抽样 · 稳健范围</option><option value="auto_full">自动抽样 · 全范围</option>
            </select></label>
          </div>}
          {(instant || draft.rangeMode === 'manual') && selectedProducts.map(product => {
            const [low, high] = draft.ranges[product]
            return <div className="tecplot-pair" key={product}>
              <NumberInput label={products[product] + '下限'} value={low}
                onChange={low => update({ ranges: { ...draft.ranges, [product]: [low, high] } })} />
              <NumberInput label={products[product] + '上限'} value={high}
                onChange={high => update({ ranges: { ...draft.ranges, [product]: [low, high] } })} />
            </div>
          })}
        </div>}

        {tab === '批次与高级设置' && <>
          <div className="tecplot-pair">
            <NumberInput label="处理图片数（0 为全部）" value={draft.limit} min={0} onChange={limit => update({ limit })} />
            <NumberInput label="每批处理数" value={draft.chunkSize} min={1} onChange={chunkSize => update({ chunkSize })} />
            <NumberInput label="超时（秒）" value={draft.timeoutSeconds} min={1} onChange={timeoutSeconds => update({ timeoutSeconds })} />
            <NumberInput label="并发进程数（0 为自动）" value={draft.parallelWorkers} min={0} max={32}
              onChange={parallelWorkers => update({ parallelWorkers })} />
          </div>
          <Toggle checked={draft.saveLpk} onChange={saveLpk => update({ saveLpk })}>同时保存 LPK</Toggle>
        </>}
      </Panel>

      <Panel title="输出设置" className="tecplot-panel">
        <PathInput id="tec-output" label="输出目录" kind="output" value={draft.outputDir}
          onChange={outputDir => update({ outputDir })} onError={showError} />
        <div className="tecplot-pair">
          <div className="tecplot-group">
            <Toggle checked={draft.normalPng} onChange={normalPng => update({ normalPng })}>普通 PNG</Toggle>
            <NumberInput label="普通宽度 (px)" value={draft.width} min={1} disabled={!draft.normalPng}
              onChange={width => update({ width })} />
          </div>
          <div className="tecplot-group">
            <Toggle checked={draft.highPng} onChange={highPng => update({ highPng })}>高分辨 PNG</Toggle>
            <NumberInput label="高分辨宽度 (px)" value={draft.highWidth} min={1} disabled={!draft.highPng}
              onChange={highWidth => update({ highWidth })} />
          </div>
        </div>
        <section className="tecplot-summary">
          <h3>配置摘要</h3>
          <dl className="info">
            <div><dt>当前模式</dt><dd>{instant ? '瞬态' : '平均 · 时均四图'}</dd></div>
            <div><dt>出图变量</dt><dd>{selectedProducts.map(product => products[product]).join('、') || '未选择'}</dd></div>
            <div><dt>单位模式</dt><dd>{physical ? '物理单位' : '像素单位'}</dd></div>
            <div><dt>模板状态</dt><dd>{!inspection ? '待校验' : issues.some(issue => issue.includes('模板')) ? '待配置' : '路径有效'}</dd></div>
          </dl>
        </section>
      </Panel>
    </div>
    <div className="tecplot-validation" data-valid={valid} role="status">
      {valid ? <CircleCheck size={18} /> : <CircleAlert size={18} />}
      <div><strong>{valid ? '配置校验通过' : '配置校验'}</strong><span>{formIssue || issues[0] || (valid ? '路径、校准和输出参数有效。' : '正在检查路径…')}</span>
        {!formIssue && issues.length > 1 && <details><summary>查看其余 {issues.length - 1} 项</summary>
          <ul>{issues.slice(1).map(issue => <li key={issue}>{issue}</li>)}</ul>
        </details>}
      </div>
    </div>
    <Actions className="tecplot-actions" hint={<span title={saved?.path} role={message?.error ? 'alert' : undefined}>
        {message?.text || unavailable || (name ?? '')}
      </span>}>
        <button type="button" className="button" disabled={busy} onClick={() => update(saved?.settings ?? defaults)}>
          <RotateCcw size={16} />还原参数
        </button>
        <button type="button" className="button" disabled={!root || busy || !isTauri()} title="写入实验的 tecplot.json" onClick={() => void save(false)}>
          <Save size={16} />保存 JSON
        </button>
        <button type="button" className="button primary" disabled={!name || !valid || Boolean(unavailable) || busy || !isTauri()}
          title="写入当前工况的 tecplot.json" onClick={() => void save(true)}><Play size={16} />应用配置</button>
    </Actions>
  </>
}
