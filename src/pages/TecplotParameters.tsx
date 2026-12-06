import { useEffect, useId, useMemo, useState } from 'react'
import { Channel, invoke, isTauri } from '@tauri-apps/api/core'
import { CircleAlert, CircleCheck, FolderOpen, Image, RotateCcw, Save } from 'lucide-react'
import { Actions, Empty, Panel, Tabs, Toggle } from '../components'
import type { AnalysisPhase, AnalysisProgress, BatchEvent } from '../plugins/python-piv-preview'
import { phaseLabels, stepPercent, type BatchJob } from './usePivBatch'
import type { Condition } from './useConditions'
import type { Preprocessing } from './usePivlab'
import { CaseCalibration } from './CaseCalibration'
import { TecplotStreamlineEditor } from './TecplotStreamlineEditor'
import { saveSpeedSettings, speedSettings, type TecplotNumeric, type TecplotProfile, type TecplotSettings } from './tecplotSpeedSettings'
import { pointText, readStreamlinePoints } from './tecplotStreamlinePoints'
import type { TecplotDirection, TecplotRangeMode, TecplotSeedSelection, TecplotUnits } from './workbenchTecplot'
import '../styles/tecplot.css'

const tabs = ['模板与单位', '图像与色标', '批次设置'] as const
type PathKind = 'template' | 'calibration'
type Numeric = TecplotNumeric
type SeedDraft = { coordinates: string; direction: TecplotDirection }
type PreviewGrid = Pick<TecplotSeedSelection, 'grid' | 'units'> & { request: string; matlabPreview: boolean }
type Calibration = {
  mm_per_px: number
  calibration_length_mm?: number | null
  reference_length_px?: number | null
  interval_ms: number
  warnings: string[]
}
type Inspection = { issues: string[]; calibration: Calibration | null }
type PreviewStep = Pick<AnalysisProgress, 'completed' | 'total'> & { phase: AnalysisPhase }

function PreviewProgress({ status, starting, step }: { status: string; starting: string; step?: PreviewStep }) {
  const label = step ? phaseLabels[step.phase] : starting
  const percent = step && stepPercent(step)
  return <div className="tecplot-preview-progress">
    <small role="status">{status}</small>
    <div className="tecplot-preview-progress-label">
      <small>{label}</small>
      {step && <small>{step.completed} / {step.total} · {percent}%</small>}
    </div>
    <progress aria-label={label} value={percent} max={100} />
  </div>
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

function NumberInput({ label, value, onChange, min, max, step, disabled, contextualLabel }: {
  label: string; value: Numeric; onChange: (value: Numeric) => void; min?: number; max?: number; step?: number; disabled?: boolean; contextualLabel?: string
}) {
  return <label className="field"><span>{label}</span>
    <input type="number" value={value} min={min} max={max} step={step ?? (min === undefined ? 'any' : 1)}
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

function manualRanges(settings: TecplotSettings) {
  return settings.scaleMode === 'shared' || settings.instantRangeMode === 'manual'
}

function validate(settings: TecplotSettings, range: [Numeric, Numeric]) {
  if (!settings.normalPng && !settings.highPng && !settings.saveLpk && !settings.nativeZones) return '至少选择一种输出格式。'
  if ((settings.normalPng && !positiveInteger(settings.width, 1, 8000))
    || (settings.highPng && !positiveInteger(settings.highWidth, 1, 8000))) {
    return 'PNG 宽度请输入 1–8000 px 的整数。'
  }
  if (!positiveInteger(settings.limit, 0) || !positiveInteger(settings.chunkSize)
    || !positiveInteger(settings.timeoutSeconds) || !positiveInteger(settings.parallelWorkers, 0, 32)) {
    return '请检查处理数量、批次、超时和并发设置。'
  }
  const [low, high] = range
  if (manualRanges(settings) && (typeof low !== 'number' || typeof high !== 'number'
    || !Number.isFinite(low) || !Number.isFinite(high) || low < 0 || low >= high)) {
    return '速度色标下限须为非负数，并且小于上限。'
  }
  return ''
}

export function TecplotParameters({ root, cases, unavailable, active, showCalibration, preprocessing, batchBusy, runningBatch, previewUnavailable }: {
  root: string; cases: Condition[]; unavailable: string; active: boolean; showCalibration: boolean
  preprocessing: Preprocessing; batchBusy: boolean; runningBatch?: BatchJob; previewUnavailable: string
}) {
  const [caseModeRoot, setCaseModeRoot] = useState<string>()
  const global = caseModeRoot !== root
  const [globalTarget, setGlobalTarget] = useState<{ root: string; name: string }>()
  const [caseTarget, setCaseTarget] = useState<{ root: string; name: string }>()
  const target = global ? globalTarget : caseTarget
  const globalCase = (globalTarget?.root === root ? cases.find(item => item.name === globalTarget.name) : undefined)
    ?? cases.find(item => item.dat > 0) ?? cases[0]
  const current = (target?.root === root ? cases.find(item => item.name === target.name) : undefined) ?? globalCase
  const name = current?.name
  const local = global ? undefined : name
  const caseKey = JSON.stringify([root, name])
  const key = global ? root : caseKey
  const [tab, setTab] = useState<typeof tabs[number]>(tabs[0])
  const [drafts, setDrafts] = useState<Partial<Record<string, Partial<TecplotSettings>>>>({})
  const [seedDrafts, setSeedDrafts] = useState<Partial<Record<string, SeedDraft | null>>>({})
  const [previewGrid, setPreviewGrid] = useState<PreviewGrid>()
  const [previewRevision, setPreviewRevision] = useState(0)
  const [showSeedMesh, setShowSeedMesh] = useState(() => {
    try { return localStorage.getItem('jasmine-white.tecplot.seed-mesh') === '1' }
    catch { return false }
  })
  const [profiles, setProfiles] = useState<Record<string, TecplotProfile | null>>({})
  const [measuredPaths, setMeasuredPaths] = useState<Record<string, string>>({})
  const [calibrationRevision, setCalibrationRevision] = useState(0)
  const [readErrors, setReadErrors] = useState<Record<string, string>>({})
  const [report, setReport] = useState<{ key: string; inspection: Inspection }>()
  const [feedback, setFeedback] = useState<{ key: string; text: string; error?: boolean }>()
  const [busy, setBusy] = useState(false)
  const [selection, setSelection] = useState<{ root: string; names: string[] }>()
  const [generation, setGeneration] = useState<{ key: string; pending: boolean; text: string; errors: string[]; step?: PreviewStep }>()
  const generating = generation?.pending === true
  const plotting = active && !showCalibration
  const calibrating = active && showCalibration
  const batchPhase = runningBatch?.activePhase
  const batchStep = batchPhase && runningBatch?.steps[batchPhase]
  const previewCases = cases.filter(item => item.frames >= 2 && !item.dat && (global || item.name === name))
  const selected = selection?.root === root ? selection.names : name ? [name] : []
  const requestedCases = global ? previewCases.filter(item => selected.includes(item.name)) : previewCases
  const experimentSettings = speedSettings(profiles[root]?.settings)
  const experimentSeeds = profiles[root]?.settings.streamlineSeeds
  const caseProfile = profiles[caseKey]
  const profile = global ? profiles[root] : caseProfile
  const caseFallback = measuredPaths[caseKey]
    ? { ...experimentSettings, calibration: measuredPaths[caseKey] } : experimentSettings
  const caseStored = speedSettings(caseProfile?.settings, caseFallback)
  if (!caseStored.calibration.trim() && measuredPaths[caseKey]) caseStored.calibration = measuredPaths[caseKey]
  const stored = global ? experimentSettings : caseStored
  const draft = { ...stored, ...drafts[key] }
  const readError = readErrors[root] || (local ? readErrors[caseKey] : '')
  const desktop = isTauri()
  const loading = Boolean(root && desktop && !readError && (!(root in profiles) || local && !(caseKey in profiles)))
  const physical = draft.units === 'physical'
  const inheritedRange = draft.scaleMode === 'shared' && !global
  const range = (inheritedRange ? experimentSettings : draft).speedRanges[draft.units]
  const template = draft.speedTemplate.trim() || draft.template.trim()
  const pathRequest = JSON.stringify({
    input: '', output: '', templates: template ? [[draft.speedTemplate.trim() ? '速度专用模板' : '通用模板', template]] : [],
    calibration: physical && draft.calibration.trim() ? draft.calibration : undefined,
  })
  const inspection = report?.key === pathRequest ? report.inspection : undefined
  const formIssue = validate(draft, range)
  const issues = inspection?.issues ?? []
  const valid = Boolean(inspection && !issues.length && !formIssue && !loading && !readError)
  const info = inspection?.calibration
  const message = feedback?.key === key ? feedback : undefined
  const seedKey = JSON.stringify([key, draft.units])
  const seedDraft = seedDrafts[seedKey]
  const ownSeeds = profile?.settings.streamlineSeeds
  const savedSeeds = (seedDraft === null ? null : ownSeeds) ?? (global ? null : experimentSeeds)
  const initialPoints = savedSeeds?.units === draft.units ? savedSeeds : undefined
  const coordinates = seedDraft?.coordinates ?? pointText(initialPoints?.points ?? [])
  const direction = seedDraft?.direction ?? initialPoints?.direction ?? 'both'
  const parsed = useMemo(() => readStreamlinePoints(coordinates), [coordinates])
  const automatic = draft.automaticSeeds || (!parsed.points.length && !savedSeeds && !parsed.issue)
  const settings = saveSpeedSettings(profile?.settings ?? {}, draft, global ? speedSettings() : experimentSettings, !global)
  const previewRequest = JSON.stringify({ root, case: name, draft: { global, settings }, preprocessing,
    formalFrames: current?.dat, revision: previewRevision })
  const grid = previewGrid?.request === previewRequest ? previewGrid : undefined
  const gridChanged = Boolean(!global && grid && ownSeeds?.points.length && ownSeeds.units === grid.units && ownSeeds.grid !== grid.grid)
  const rebindSeeds = !global && seedDraft === undefined && Boolean(ownSeeds?.points.length) && ownSeeds?.units === draft.units
    && (draft.units !== stored.units || (physical && draft.calibration !== stored.calibration))
  const needsGrid = !draft.automaticSeeds && (Boolean(seedDraft && parsed.points.length) || rebindSeeds)
  const canSave = Boolean(root && desktop && valid && !busy && !generating && !batchBusy
    && (global || local) && (draft.automaticSeeds || !parsed.issue) && (!needsGrid || grid))
  const hasEdits = Boolean(drafts[key] || seedDraft !== undefined)

  useEffect(() => {
    if (!root || !desktop) return
    let live = true
    function load(caseName: string | undefined, destination: string) {
      invoke<TecplotProfile | null>('load_tecplot_configuration', { root, case: caseName }).then(
        profile => {
          if (!live) return
          if (profile?.settings.version !== undefined && profile.settings.version !== 1) {
            setReadErrors(previous => ({ ...previous, [destination]: 'Tecplot 配置版本不受支持。' }))
            return
          }
          setReadErrors(previous => previous[destination] ? { ...previous, [destination]: '' } : previous)
          setProfiles(previous => destination in previous ? previous : { ...previous, [destination]: profile })
        },
        error => { if (live) setReadErrors(previous => ({ ...previous, [destination]: String(error) })) },
      )
    }
    load(undefined, root)
    if (local) load(local, caseKey)
    return () => { live = false }
  }, [root, local, caseKey, desktop])

  useEffect(() => {
    if (!root || !name || !desktop || (!local && !calibrating)) return
    let live = true
    invoke<string | null>('load_case_calibration', { root, name }).then(
      path => { if (live) setMeasuredPaths(previous => ({ ...previous, [caseKey]: path ?? '' })) },
      () => { if (live) setMeasuredPaths(previous => ({ ...previous, [caseKey]: '' })) },
    )
    return () => { live = false }
  }, [root, name, local, caseKey, desktop, calibrating])

  useEffect(() => {
    if (!desktop) return
    let live = true
    const timer = window.setTimeout(() => {
      invoke<Inspection>('inspect_tecplot_paths', JSON.parse(pathRequest)).then(
        inspection => { if (live) setReport({ key: pathRequest, inspection }) },
        error => { if (live) setReport({ key: pathRequest, inspection: { issues: [String(error)], calibration: null } }) },
      )
    }, 240)
    return () => { live = false; window.clearTimeout(timer) }
  }, [desktop, pathRequest, calibrationRevision])

  function update(patch: Partial<TecplotSettings>) {
    if (busy) return
    invalidatePreview()
    setDrafts(previous => ({ ...previous, [key]: { ...previous[key], ...patch } }))
    if (message) setFeedback(undefined)
  }

  function invalidatePreview() {
    setPreviewGrid(undefined)
    setPreviewRevision(previous => previous + 1)
  }

  function selectCase(name: string) {
    invalidatePreview()
    const changeTarget = global ? setGlobalTarget : setCaseTarget
    changeTarget({ root, name })
  }

  function measurementSaved(name: string, calibration: string) {
    invalidatePreview()
    setMeasuredPaths(previous => ({ ...previous, [caseKey]: calibration }))
    setCalibrationRevision(previous => previous + 1)
    setReport(undefined)
    setCaseTarget({ root, name })
    setCaseModeRoot(root)
    setDrafts(previous => ({ ...previous, [caseKey]: { ...previous[caseKey], calibration, units: 'physical' } }))
    setFeedback({ key: caseKey, text: '工况校准已保存，可保存当前物理单位出图配置。' })
  }

  function editSeeds(next: SeedDraft | null) {
    if (busy) return
    setSeedDrafts(previous => ({ ...previous, [seedKey]: next }))
    setFeedback(undefined)
  }

  function showError(text: string) {
    setFeedback({ key, text, error: true })
  }

  function setRange(next: [Numeric, Numeric]) {
    update({ speedRanges: { ...draft.speedRanges, [draft.units]: next } })
  }

  function recordProfile(destination: string, profile: TecplotProfile) {
    setProfiles(previous => ({ ...previous, [destination]: profile }))
    window.dispatchEvent(new CustomEvent('jasmine-tecplot-settings-saved', { detail: { root } }))
  }

  function resetDraft(reloadPreview = true) {
    if (reloadPreview && drafts[key]) invalidatePreview()
    setDrafts(previous => {
      const next = { ...previous }
      delete next[key]
      return next
    })
    setSeedDrafts(previous => {
      const next = { ...previous }
      delete next[JSON.stringify([key, 'pixel'])]
      delete next[JSON.stringify([key, 'physical'])]
      return next
    })
    setFeedback(undefined)
  }

  function restoreGlobal() {
    update(experimentSettings)
    setSeedDrafts(previous => ({ ...previous, [JSON.stringify([key, 'pixel'])]: null, [JSON.stringify([key, 'physical'])]: null }))
    setFeedback({ key, text: '保存后恢复继承全局参数及流线起点。' })
  }

  async function generatePreviews() {
    if (!plotting || generating || batchBusy || previewUnavailable || !requestedCases.length) return
    const errors: string[] = []
    const results: string[] = []
    const completed: string[] = []
    for (const [index, item] of requestedCases.entries()) {
      const text = `MATLAB 预览 ${index + 1}/${requestedCases.length} · ${item.name}`
      setGeneration({ key, pending: true, text, errors: [...errors] })
      const onProgress = new Channel<BatchEvent>()
      onProgress.onmessage = step => {
        if (!('completed' in step) || step.skipped || !step.total || !Object.hasOwn(phaseLabels, step.phase)) return
        setGeneration(previous => previous?.key === key && previous.pending && previous.text === text
          ? { ...previous, step } : previous)
      }
      try {
        const result = await invoke<{ frames: number; matlabPreview: boolean }>('prepare_tecplot_piv_preview', {
          root, case: item.name, preprocessing, onProgress,
        })
        results.push(`${item.name} · ${result.frames} 帧${result.matlabPreview ? '预览' : '正式'} DAT`)
        completed.push(item.name)
      } catch (error) {
        errors.push(`${item.name} · ${String(error)}`)
      }
    }
    setGeneration({ key, pending: false, text: results.join('；'), errors })
    if (completed.length && !completed.includes(name ?? '')) {
      const changeTarget = global ? setGlobalTarget : setCaseTarget
      changeTarget({ root, name: completed[0] })
    }
    invalidatePreview()
  }

  async function save() {
    if (!canSave) return
    setBusy(true)
    setFeedback(undefined)
    try {
      const checked = await invoke<Inspection>('inspect_tecplot_paths', JSON.parse(pathRequest))
      setReport({ key: pathRequest, inspection: checked })
      if (checked.issues.length) return
      const seeds = draft.automaticSeeds ? undefined : grid && needsGrid
        ? { kind: 'set', selection: { units: grid.units, grid: grid.grid, points: parsed.points, direction } }
        : seedDraft !== undefined ? { kind: 'clear' } : undefined
      const saved = await invoke<TecplotProfile>('save_tecplot_configuration', { root, case: local, settings,
        previewCase: name, seeds, preprocessing })
      recordProfile(key, saved)
      resetDraft(false)
      setFeedback({ key, text: global ? '已保存全局配置' : `已保存 ${local} 的配置` })
    } catch (error) {
      showError(String(error))
    } finally {
      setBusy(false)
    }
  }

  const plotSettings = <>
    <div className="layout tecplot-layout">
      <Panel title="出图任务" className="tecplot-panel">
        <RadioOptions<'global' | 'case'> label="配置范围" value={global ? 'global' : 'case'}
          options={[{ value: 'global', label: '全局配置', disabled: busy || generating }, { value: 'case', label: '单工况配置', disabled: busy || generating || !cases.length }]}
          onChange={scope => {
            invalidatePreview()
            setCaseModeRoot(scope === 'case' ? root : undefined)
          }} />
        <label className="field"><span>{global ? '预览工况' : '工况'}</span><select aria-label={global ? '预览工况' : '工况'} value={name ?? ''} disabled={busy || generating || !cases.length}
          onChange={event => selectCase(event.target.value)}>
          {!cases.length && <option value="">暂无工况</option>}
          {cases.map(item => <option key={item.name} value={item.name}>{item.name}</option>)}
        </select></label>
        <dl className="info tecplot-location">
          <div><dt>出图变量</dt><dd>瞬态速度大小 + 流线</dd></div>
          <div><dt>DAT 来源</dt><dd title={current?.path}>{grid?.matlabPreview ? 'MATLAB 预览 DAT'
            : current?.dat || grid ? '正式 DAT' : '待加载预览 DAT'}</dd></div>
        </dl>
      </Panel>

      <Panel title="Tecplot 设置" className="tecplot-panel tecplot-center">
        <Tabs items={tabs} value={tab} onChange={setTab} label="Tecplot 设置" />
        {tab === '模板与单位' && <>
          <details className="tecplot-details">
            <summary>覆盖出图模板（可选）</summary>
            <div className="tecplot-group">
              <PathInput id="tec-template" label="通用模板" kind="template" value={draft.template}
                placeholder="留空使用自动模板" onChange={template => update({ template })} onError={showError} />
              <PathInput label="速度专用模板" kind="template" value={draft.speedTemplate} onError={showError}
                placeholder={draft.template.trim() ? '留空使用通用模板' : '留空使用自动模板'}
                onChange={speedTemplate => update({ speedTemplate })} />
            </div>
          </details>
          <RadioOptions<TecplotUnits> label="出图单位" value={draft.units}
            options={[{ value: 'physical', label: '物理单位' }, { value: 'pixel', label: '像素单位' }]}
            onChange={units => update({ units })} />
          {physical && <PathInput id="tec-calibration" label="校准来源" kind="calibration" value={draft.calibration} placeholder="选择校准 JSON"
            onChange={calibration => update({ calibration })} onError={showError} />}
          <dl className="info tecplot-units"><div><dt>单位约定</dt>
            <dd>{physical ? '长度 mm · 速度 mm/s' : '长度 px · 速度 px/帧'}</dd></div></dl>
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
          <RadioOptions<TecplotSettings['scaleMode']> label="速度色标范围" value={draft.scaleMode}
            options={[{ value: 'per_case', label: '按工况设置' }, { value: 'shared', label: '使用实验统一色标' }]}
            onChange={scaleMode => update({ scaleMode })} />
          {draft.scaleMode === 'per_case' && <label className="field"><span>色标方式</span><select value={draft.instantRangeMode}
            onChange={event => update({ instantRangeMode: event.target.value as TecplotRangeMode })}>
            <option value="auto_robust">抽样 5% · 稳健范围</option>
            <option value="auto_full">抽样 5% · 样本极值</option>
            <option value="manual">手动范围</option>
          </select></label>}
          <small>{inheritedRange ? '当前使用全局色标，可切换到当前实验修改。' : '整个序列使用同一套蓝红分段色标。'}</small>
          {manualRanges(draft) && <fieldset className="tecplot-range tecplot-pair">
            <legend>速度大小（{physical ? 'mm/s' : 'px/帧'}）</legend>
            <NumberInput label="下限" value={range[0]} disabled={inheritedRange} min={0} step={0.01} onChange={low => setRange([low, range[1]])} />
            <NumberInput label="上限" value={range[1]} disabled={inheritedRange} min={0} step={0.01} onChange={high => setRange([range[0], high])} />
          </fieldset>}
        </div>}
        {tab === '批次设置' && <div className="tecplot-pair">
          <NumberInput label="DAT 帧数上限（0 为全部）" value={draft.limit} min={0} onChange={limit => update({ limit })} />
          <NumberInput label="每批 DAT 帧数" value={draft.chunkSize} min={1} onChange={chunkSize => update({ chunkSize })} />
          <NumberInput label="超时（秒）" value={draft.timeoutSeconds} min={1} onChange={timeoutSeconds => update({ timeoutSeconds })} />
          <NumberInput label="并发进程数（0 为自动）" value={draft.parallelWorkers} min={0} max={32}
            onChange={parallelWorkers => update({ parallelWorkers })} />
        </div>}
      </Panel>

      <Panel title="输出设置" className="tecplot-panel">
        <dl className="info tecplot-location"><div><dt>输出目录</dt><dd>工况 / 03_result</dd></div></dl>
        <div className="tecplot-pair">
          <div className="tecplot-group">
            <Toggle checked={draft.normalPng} onChange={normalPng => update({ normalPng })}>普通 PNG</Toggle>
            <NumberInput label="普通宽度 (px)" value={draft.width} min={1} disabled={!draft.normalPng} onChange={width => update({ width })} />
          </div>
          <div className="tecplot-group">
            <Toggle checked={draft.highPng} onChange={highPng => update({ highPng })}>高分辨 PNG</Toggle>
            <NumberInput label="高分辨宽度 (px)" value={draft.highWidth} min={1} disabled={!draft.highPng} onChange={highWidth => update({ highWidth })} />
          </div>
        </div>
        <Toggle checked={draft.saveLpk} onChange={saveLpk => update({ saveLpk })}>逐帧保存 LPK</Toggle>
        <Toggle checked={automatic && draft.seedMeshPng} disabled={!automatic}
          onChange={seedMeshPng => update({ seedMeshPng })}>导出选点网格 PNG</Toggle>
        <Toggle checked={draft.nativeZones} onChange={nativeZones => update({ nativeZones })}>生成 Tecplot 多 zone 布局</Toggle>
        {draft.nativeZones && <small>如果生成了 export_speed_zones.mcr，可用它逐帧重建流线并导出视频。</small>}
      </Panel>
    </div>

    <div className="tecplot-validation" data-valid={valid} role="status">
      {valid ? <CircleCheck size={18} /> : <CircleAlert size={18} />}
      <div><strong>{valid ? '配置校验通过' : '配置校验'}</strong><span>{readError || (loading ? '正在读取配置…' : formIssue || issues[0]
        || (valid ? '模板、校准和输出参数已检查。' : desktop ? '正在检查路径…' : '在桌面应用中检查本地路径。'))}</span>
        {!formIssue && issues.length > 1 && <details><summary>查看其余 {issues.length - 1} 项</summary>
          <ul>{issues.slice(1).map(issue => <li key={issue}>{issue}</li>)}</ul>
        </details>}
      </div>
    </div>
    {root && <Panel title="MATLAB 预览 DAT" className="tecplot-panel">
      <div className="tecplot-preview-cases" role="group" aria-label="预览 DAT 工况">
        {global && previewCases.map(item => <Toggle key={item.name} checked={selected.includes(item.name)} disabled={generating}
          onChange={checked => setSelection(previous => {
            const names = previous?.root === root ? previous.names : selected
            return { root, names: checked ? [...names, item.name] : names.filter(name => name !== item.name) }
          })}>{item.name}</Toggle>)}
        {!previewCases.length && <small>{!global && current?.dat ? '已使用当前工况的正式 DAT。' : '暂无需要预跑的工况。'}</small>}
        {!global && previewCases.length > 0 && <small>{name}</small>}
      </div>
      <button type="button" className="button" disabled={!desktop || !plotting || busy || generating || batchBusy || Boolean(previewUnavailable)
        || !requestedCases.length} onClick={() => void generatePreviews()}>
        {generating ? '正在生成…' : automatic ? '预跑并生成流线预览' : '生成分层抽样 DAT'}
      </button>
      {previewUnavailable && <small>{previewUnavailable}</small>}
      {generation?.key === key && generating
        ? <PreviewProgress status={generation.text} starting="正在准备预览 DAT" step={generation.step} />
        : batchBusy && previewCases.length > 0 && <PreviewProgress
          status={runningBatch ? `等待 PIVlab 任务完成 · ${runningBatch.name}` : '等待当前批处理完成'}
          starting="预览 DAT 暂未开始"
          step={batchPhase && batchStep && !batchStep.skipped && batchStep.total > 0 ? { ...batchStep, phase: batchPhase } : undefined} />}
      {generation?.key === key && !generating && generation.text && <small role="status">{generation.text}</small>}
      {generation?.key === key && generation.errors.length > 0 && <ul role="alert">
        {generation.errors.map(error => <li key={error}>{error}</li>)}
      </ul>}
    </Panel>}
    {name && !loading && !readError && <TecplotStreamlineEditor key={JSON.stringify([key, name, current?.dat])} request={previewRequest}
      units={draft.units} global={global} coordinates={coordinates} direction={direction} points={parsed.points} issue={parsed.issue}
      automatic={automatic} forceAutomatic={draft.automaticSeeds} onAutomatic={automaticSeeds => update({ automaticSeeds })}
      showSeedMesh={showSeedMesh} onShowSeedMesh={show => {
        setShowSeedMesh(show)
        try { localStorage.setItem('jasmine-white.tecplot.seed-mesh', show ? '1' : '0') }
        catch { /* Keep the current session preference. */ }
      }}
      canResetSeeds={Boolean(ownSeeds || seedDraft)} savedSeeds={savedSeeds} edited={seedDraft !== undefined}
      gridChanged={gridChanged && !rebindSeeds}
      disabled={!desktop || !valid || !plotting || batchBusy || generating} busySaving={busy} nativeUnavailable={unavailable}
      onEdit={editSeeds} onPreview={setPreviewGrid} />}
    <Actions className="tecplot-actions" hint={<span title={profile?.path} role={message?.error ? 'alert' : 'status'}>
      {message?.text || (needsGrid && !grid ? '加载预览后可保存起点。' : unavailable && `Tecplot 批量出图 · ${unavailable}`)}
    </span>}>
      <button type="button" className="button" disabled={busy || !hasEdits} onClick={() => resetDraft()}>
        <RotateCcw size={16} />还原修改
      </button>
      {!global && <button type="button" className="button" disabled={!local || (!caseProfile && !hasEdits) || Boolean(readError) || loading || busy}
        onClick={restoreGlobal}>恢复继承全局</button>}
      <button type="button" className="button primary tecplot-global-action" disabled={!canSave}
        onClick={() => void save()}>
        <Save size={16} />{global ? '保存全局配置' : '保存单工况配置'}
      </button>
    </Actions>
  </>

  return <>
    <div className="tab-content" hidden={showCalibration}>{plotSettings}</div>
    <div className="tab-content" hidden={!showCalibration}>
      <div className="layout case-calibration-layout">
        <Panel title="工况" className="case-calibration-case tecplot-panel">
          <label className="field"><span>选择工况</span><select value={name ?? ''} disabled={!cases.length || busy || generating}
            onChange={event => selectCase(event.target.value)}>
            {!cases.length && <option value="">暂无工况</option>}
            {cases.map(item => <option key={item.name} value={item.name}>{item.name} | {item.frames.toLocaleString()} 张图片</option>)}
          </select></label>
          {measuredPaths[caseKey] && <small title={measuredPaths[caseKey]}>已保存工况校准</small>}
        </Panel>
        {current && current.frames > 0 ? <CaseCalibration key={caseKey} root={root} condition={current} active={calibrating}
          disabled={!desktop || busy || generating || batchBusy} onSaved={path => measurementSaved(current.name, path)} />
          : <Panel title="标定原图" className="case-calibration-preview tecplot-panel">
            <Empty icon={Image} label={current ? '此工况没有原图' : root ? '暂无可选工况' : '请先在工况管理中打开实验'} />
          </Panel>}
      </div>
    </div>
  </>
}
