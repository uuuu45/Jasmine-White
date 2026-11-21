import { useEffect, useId, useState } from 'react'
import { invoke, isTauri } from '@tauri-apps/api/core'
import { CircleAlert, CircleCheck, FolderOpen, Play, RotateCcw, Save } from 'lucide-react'
import { Actions, Panel, Tabs, Toggle } from '../components'
import type { Condition } from './useConditions'
import '../styles/tecplot.css'

const tabs = ['模板与校准', '图像与色标', '批次与高级设置'] as const
const products = { speed: '速度大小 + 流线', u: 'U 速度', v: 'V 速度', vorticity: '涡量' } as const
const rangeLabels = { speed: '速度大小', u: 'U 速度', v: 'V 速度', vorticity: '涡量' } as const
type Product = keyof typeof products
const productKeys = Object.keys(products) as Product[]
type PathKind = 'template' | 'calibration'
type Numeric = number | ''
type ExportMode = 'instant_four' | 'mean_four'
type Units = 'physical' | 'pixel'
type Ranges = Record<Product, [Numeric, Numeric]>
type RangeView = 'instant:physical' | 'instant:pixel' | 'mean:physical'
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
  overlay: 'none'
  ranges: Ranges
  rangeProfiles?: Partial<Record<RangeView, Ranges>>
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

const physicalRanges: Ranges = { speed: [0, 600], u: [-600, 600], v: [-600, 600], vorticity: [-300, 300] }
const defaultRanges: Record<RangeView, Ranges> = {
  'instant:pixel': { speed: [0, 12], u: [-12, 12], v: [-12, 12], vorticity: [-0.09, 0.09] },
  'instant:physical': physicalRanges,
  'mean:physical': physicalRanges,
}

const defaults: Settings = {
  version: 1, inputDir: '', template: '', instantTemplates: {}, calibration: '', outputDir: '',
  mode: 'instant_four', products: ['speed', 'vorticity'], units: 'pixel',
  normalPng: true, highPng: true, width: 1920, highWidth: 3840,
  scaleMode: 'per_case', figureLayout: 'independent', rangeMode: 'auto_robust', overlay: 'none',
  ranges: defaultRanges['instant:pixel'],
  limit: 0, chunkSize: 25, timeoutSeconds: 600, parallelWorkers: 0, saveLpk: false,
}

function rangeView(settings: Pick<Settings, 'mode' | 'units'>): RangeView {
  return settings.mode === 'mean_four' ? 'mean:physical' : `instant:${settings.units}`
}

function profileRanges(settings: Settings | undefined, view: RangeView): Ranges {
  const active = settings && rangeView(settings) === view ? settings.ranges : undefined
  return active ?? settings?.rangeProfiles?.[view] ?? defaultRanges[view]
}

function normalizeProfile(settings: Settings): Settings {
  const profile = { ...defaults, ...settings }
  if (profile.mode === 'mean_four') profile.units = 'physical'
  return {
    ...profile,
    inputDir: '', outputDir: '', overlay: 'none',
    ranges: profileRanges(settings, rangeView(profile)),
  }
}

function PathInput({ id, label, value, kind, placeholder, onChange, onError }: {
  id?: string; label: string; value: string; kind: PathKind; placeholder: string
  onChange: (value: string) => void; onError: (error: string) => void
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

function NumberInput({ label, value, onChange, min, max, disabled, contextualLabel }: {
  label: string; value: Numeric; onChange: (value: Numeric) => void; min?: number; max?: number; disabled?: boolean; contextualLabel?: string
}) {
  return <label className="field"><span>{label}</span>
    <input type="number" value={value} min={min} max={max} step={min === undefined ? 'any' : 1}
      aria-label={contextualLabel}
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
  const combined = settings.mode === 'mean_four' && settings.figureLayout !== 'independent'
  const minimumWidth = combined ? 640 : 1
  if ((settings.normalPng && !positiveInteger(settings.width, minimumWidth, 8000))
    || (settings.highPng && !positiveInteger(settings.highWidth, minimumWidth, 8000))) {
    return `PNG 宽度请输入 ${minimumWidth}–8000 px 的整数。`
  }
  if (combined && settings.figureLayout === 'combined' && !settings.normalPng && !settings.highPng) {
    return '时均组合图需要开启至少一种 PNG 输出。'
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
  const [instantUnits, setInstantUnits] = useState<Partial<Record<string, Units>>>({})
  const [sharedDrafts, setSharedDrafts] = useState<Partial<Record<string, Ranges>>>({})
  const [profiles, setProfiles] = useState<Record<string, Profile | null>>({})
  const [report, setReport] = useState<{ key: string; inspection: Inspection }>()
  const [feedback, setFeedback] = useState<{ key: string; text: string; error?: boolean }>()
  const [busy, setBusy] = useState(false)
  const experimentSettings = profiles[root]?.settings
  const saved = profiles[key] ?? profiles[root]
  const draft = drafts[key] ?? saved?.settings ?? defaults
  const instant = draft.mode === 'instant_four'
  const physical = draft.units === 'physical'
  const view = rangeView(draft)
  const shared = instant && draft.scaleMode === 'shared'
  const sharedKey = JSON.stringify([root, view])
  const pendingSharedRanges = shared ? sharedDrafts[sharedKey] : undefined
  const ranges = shared ? pendingSharedRanges ?? profileRanges(experimentSettings, view) : draft.ranges
  const selectedProducts = instant ? draft.products : productKeys
  const needsCommon = !instant || selectedProducts.some(product => !draft.instantTemplates[product]?.trim())
  const templatePaths: [string, string][] = needsCommon && draft.template.trim() ? [['通用模板', draft.template]] : []
  if (instant) {
    for (const product of selectedProducts) {
      const path = draft.instantTemplates[product]
      if (path?.trim()) templatePaths.push([products[product] + '专用模板', path])
    }
  }
  const pathRequest = JSON.stringify({
    input: '', output: '', templates: templatePaths,
    calibration: physical && draft.calibration.trim() ? draft.calibration : undefined,
  })
  const autoTemplates = needsCommon && !draft.template.trim()
  const inspection = report?.key === pathRequest ? report.inspection : undefined
  const formIssue = validate({ ...draft, ranges })
  const issues = inspection?.issues ?? []
  const valid = Boolean(inspection && !issues.length && !formIssue)
  const info = inspection?.calibration
  const message = feedback?.key === key ? feedback : undefined
  const formats = [
    draft.normalPng ? `普通 PNG（${draft.width || '—'} px）` : '',
    draft.highPng ? `高分辨 PNG（${draft.highWidth || '—'} px）` : '',
    draft.saveLpk ? 'LPK' : '',
  ].filter(Boolean)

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
          setProfiles(previous => target in previous ? previous : {
            ...previous, [target]: profile ? { ...profile, settings: normalizeProfile(profile.settings) } : null,
          })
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

  function switchView(mode: ExportMode, units: Units) {
    const next = rangeView({ mode, units })
    if (next === view) return
    update({
      mode, units, ranges: profileRanges(draft, next),
      rangeProfiles: { ...draft.rangeProfiles, [view]: draft.ranges },
    })
  }

  function switchMode(mode: ExportMode) {
    if (mode === 'mean_four') {
      setInstantUnits(previous => ({ ...previous, [key]: draft.units }))
      switchView(mode, 'physical')
    } else switchView(mode, instantUnits[key] ?? defaults.units)
  }

  function updateRange(product: Product, pair: [Numeric, Numeric]) {
    const next = { ...ranges, [product]: pair }
    if (shared) {
      setSharedDrafts(previous => ({ ...previous, [sharedKey]: next }))
      if (message) setFeedback(undefined)
    } else update({ ranges: next })
  }

  function restore() {
    setDrafts(previous => ({ ...previous, [key]: saved?.settings ?? defaults }))
    if (shared) setSharedDrafts(previous => ({ ...previous, [sharedKey]: undefined }))
    setFeedback(undefined)
  }

  async function save(apply: boolean) {
    if (!root || busy || !valid || (apply && (!name || unavailable || pendingSharedRanges))) return
    setBusy(true)
    setFeedback(undefined)
    try {
      const checked = await invoke<Inspection>('inspect_tecplot_paths', JSON.parse(pathRequest))
      setReport({ key: pathRequest, inspection: checked })
      if (checked.issues.length) return
      const savedRanges = apply ? draft.ranges : ranges
      const experimentRanges = !apply && experimentSettings ? {
        ...experimentSettings.rangeProfiles, [rangeView(experimentSettings)]: experimentSettings.ranges,
      } : {}
      const profile = await invoke<Profile>('save_tecplot_configuration', {
        root, case: apply ? name : undefined,
        settings: { ...draft, inputDir: '', outputDir: '', overlay: 'none', ranges: savedRanges,
          rangeProfiles: { ...draft.rangeProfiles, ...experimentRanges, [view]: savedRanges } },
      })
      setProfiles(previous => ({ ...previous, [apply ? key : root]: profile }))
      if (!apply && pendingSharedRanges) setSharedDrafts(previous => previous[sharedKey] === pendingSharedRanges
        ? { ...previous, [sharedKey]: undefined } : previous)
      setFeedback({ key, text: apply ? '已应用到 ' + name : '已保存实验配置' })
      window.dispatchEvent(new CustomEvent('jasmine-tecplot-settings-saved', { detail: { root } }))
    } catch (error) {
      showError(String(error))
    } finally {
      setBusy(false)
    }
  }

  return <>
    <div className="layout tecplot-layout">
      <Panel title="出图任务" className="tecplot-panel">
        <dl className="info tecplot-location">
          <div><dt>DAT 来源</dt><dd title={current?.path}>工况 / 02_tecplot</dd></div>
          {current && <div><dt>当前工况</dt><dd>{current.name}</dd></div>}
        </dl>
        <div className="tecplot-divided">
          <RadioOptions<ExportMode> label="导出模式" value={draft.mode}
            options={[{ value: 'instant_four', label: '瞬态' }, { value: 'mean_four', label: '时均四图' }]}
            onChange={switchMode} />
        </div>
        {instant && <fieldset className="tecplot-group tecplot-products">
          <legend>瞬态出图变量</legend>
          {productKeys.map(product => <Toggle key={product} checked={draft.products.includes(product)}
            onChange={enabled => update({ products: productKeys.filter(key => key === product ? enabled : draft.products.includes(key)) })}>
            {products[product]}
          </Toggle>)}
        </fieldset>}
      </Panel>

      <Panel title="Tecplot 设置" className="tecplot-panel tecplot-center">
        <Tabs items={tabs} value={tab} onChange={setTab} label="Tecplot 设置" />
        {tab === '模板与校准' && <>
          <details className="tecplot-details">
            <summary>覆盖出图模板（可选）</summary>
            <div className="tecplot-group">
              <PathInput id="tec-template" label="通用模板" kind="template" value={draft.template}
                placeholder="留空使用自动模板"
                onChange={template => update({ template })} onError={showError} />
              {instant && selectedProducts.map(product => <PathInput key={product} label={rangeLabels[product] + '专用模板'} kind="template"
                value={draft.instantTemplates[product] ?? ''} onError={showError}
                placeholder={draft.template.trim() ? '留空使用通用模板' : '留空使用自动模板'}
                onChange={value => update({ instantTemplates: { ...draft.instantTemplates, [product]: value } })} />)}
              {instant && <small>变量专用模板优先于通用模板。</small>}
            </div>
          </details>
          <small>留空时，从每个工况的首个有效 DAT 自动生成模板。</small>
          <RadioOptions<Units> label="出图单位" value={draft.units}
            options={[{ value: 'physical', label: '物理单位' }, { value: 'pixel', label: '像素单位（瞬态）', disabled: !instant }]}
            onChange={units => switchView(draft.mode, units)} />
          {physical && <PathInput id="tec-calibration" label="校准来源" kind="calibration" value={draft.calibration} placeholder="选择校准 JSON"
            onChange={calibration => update({ calibration })} onError={showError} />}
          <dl className="info tecplot-units"><div><dt>单位约定</dt>
            <dd>{physical ? '长度 mm · 速度 mm/s · 涡量 s⁻¹' : '长度 px · 速度 px/帧 · 涡量 帧⁻¹'}</dd></div></dl>
          {physical && <section className="tecplot-calibration">
            <h3>校准信息</h3>
            {info ? <dl className="info">
              <div><dt>空间分辨率</dt><dd>{info.mm_per_px} mm/px（{+(1 / info.mm_per_px).toFixed(4)} px/mm）</dd></div>
              <div><dt>参考尺寸</dt><dd>{info.calibration_length_mm ? info.calibration_length_mm + ' mm' : '—'}
                {info.reference_length_px ? '（' + info.reference_length_px + ' px）' : ''}</dd></div>
              <div><dt>时间间隔</dt><dd>{info.interval_ms} ms</dd></div>
            </dl> : <small>{draft.calibration.trim() ? (inspection ? '校准文件不可用' : '正在校验校准文件…') : '已校准 DAT 可留空。像素 DAT 转为物理单位需提供校准 JSON。'}</small>}
            {info?.warnings.map((warning, index) => <small key={index}>{warning}</small>)}
          </section>}
        </>}

        {tab === '图像与色标' && <div className="tecplot-group">
          {instant ? <>
            <RadioOptions<Settings['scaleMode']> label="瞬态色标范围" value={draft.scaleMode}
              options={[{ value: 'per_case', label: '按工况分别设置' }, { value: 'shared', label: '使用实验统一色标' }]}
              onChange={scaleMode => update({ scaleMode })} />
            <small>{shared ? '使用同单位的实验色标。修改后用「保存 JSON」更新实验配置。' : '各变量独立设定范围，整个序列使用固定色标。'}</small>
          </> : <div className="tecplot-pair">
            <label className="field"><span>时均图排版</span><select value={draft.figureLayout}
              onChange={event => update({ figureLayout: event.target.value as Settings['figureLayout'] })}>
              <option value="independent">独立图</option><option value="combined">组合图</option><option value="both">独立图 + 组合图</option>
            </select></label>
            <label className="field"><span>时均色标</span><select value={draft.rangeMode}
              onChange={event => update({ rangeMode: event.target.value as Settings['rangeMode'] })}>
              <option value="manual">手动范围</option><option value="auto_robust">自动抽样 5% · 稳健范围</option><option value="auto_full">自动抽样 5% · 全范围</option>
            </select></label>
          </div>}
          {!instant && draft.rangeMode !== 'manual' && <small>每个工况按 DAT 抽样确定色标，时均图使用所选全部帧。</small>}
          {(instant || draft.rangeMode === 'manual') && selectedProducts.map(product => {
            const [low, high] = ranges[product]
            const unit = product === 'vorticity' ? (physical ? 's⁻¹' : '帧⁻¹') : (physical ? 'mm/s' : 'px/帧')
            const label = `${rangeLabels[product]}（${unit}）`
            return <fieldset className="tecplot-range tecplot-pair" key={product}>
              <legend>{label}</legend>
              <NumberInput label="下限" contextualLabel={label + '下限'} value={low} onChange={low => updateRange(product, [low, high])} />
              <NumberInput label="上限" contextualLabel={label + '上限'} value={high} onChange={high => updateRange(product, [low, high])} />
            </fieldset>
          })}
        </div>}

        {tab === '批次与高级设置' && <>
          <div className="tecplot-pair">
            <NumberInput label="DAT 帧数上限（0 为全部）" value={draft.limit} min={0} onChange={limit => update({ limit })} />
            <NumberInput label="每批 DAT 帧数" value={draft.chunkSize} min={1} onChange={chunkSize => update({ chunkSize })} />
            <NumberInput label="超时（秒）" value={draft.timeoutSeconds} min={1} onChange={timeoutSeconds => update({ timeoutSeconds })} />
            <NumberInput label="并发进程数（0 为自动）" value={draft.parallelWorkers} min={0} max={32}
              onChange={parallelWorkers => update({ parallelWorkers })} />
          </div>
        </>}
      </Panel>

      <Panel title="输出设置" className="tecplot-panel">
        <dl className="info tecplot-location"><div><dt>输出目录</dt><dd>工况 / 03_result</dd></div></dl>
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
        <Toggle checked={draft.saveLpk} onChange={saveLpk => update({ saveLpk })}>
          {instant ? '逐帧保存 LPK' : '保存时均图 LPK'}
        </Toggle>
        <section className="tecplot-summary">
          <h3>配置摘要</h3>
          <dl className="info">
            <div><dt>当前模式</dt><dd>{instant ? '瞬态' : '时均四图'}</dd></div>
            <div><dt>出图变量</dt><dd>{selectedProducts.map(product => products[product]).join('、') || '未选择'}</dd></div>
            <div><dt>单位模式</dt><dd>{physical ? '物理单位' : '像素单位'}</dd></div>
            <div><dt>模板来源</dt><dd>{autoTemplates ? (templatePaths.length ? '自动模板 + 指定模板' : '按工况自动生成') : templatePaths.length ? '指定模板' : '—'}</dd></div>
            <div><dt>导出分类</dt><dd>{formats.join('、') || '未选择'}</dd></div>
          </dl>
        </section>
      </Panel>
    </div>
    <div className="tecplot-validation" data-valid={valid} role="status">
      {valid ? <CircleCheck size={18} /> : <CircleAlert size={18} />}
      <div><strong>{valid ? '配置校验通过' : '配置校验'}</strong><span>{formIssue || issues[0] || (valid ? '模板、校准和输出参数已检查。' : isTauri() ? '正在检查路径…' : '在桌面应用中检查本地路径。')}</span>
        {!formIssue && issues.length > 1 && <details><summary>查看其余 {issues.length - 1} 项</summary>
          <ul>{issues.slice(1).map(issue => <li key={issue}>{issue}</li>)}</ul>
        </details>}
      </div>
    </div>
    <Actions className="tecplot-actions" hint={<span title={saved?.path} role={message?.error ? 'alert' : undefined}>
        {message?.text || (pendingSharedRanges ? '请先保存修改后的实验统一色标。' : unavailable || (name ?? ''))}
      </span>}>
        <button type="button" className="button" disabled={busy} onClick={restore}>
          <RotateCcw size={16} />还原参数
        </button>
        <button type="button" className="button" disabled={!root || !valid || busy || !isTauri()} title="写入实验的 tecplot.json" onClick={() => void save(false)}>
          <Save size={16} />保存 JSON
        </button>
        <button type="button" className="button primary" disabled={!name || !valid || Boolean(unavailable) || Boolean(pendingSharedRanges) || busy || !isTauri()}
          title="写入当前工况的 tecplot.json" onClick={() => void save(true)}><Play size={16} />应用配置</button>
    </Actions>
  </>
}
