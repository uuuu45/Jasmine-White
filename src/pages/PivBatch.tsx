import { useEffect, useRef, useState } from 'react'
import { isTauri } from '@tauri-apps/api/core'
import { Activity, AlertTriangle, ArrowDown, ArrowRight, ArrowUp, ChartNoAxesColumn, Check, ChevronDown, Circle, CircleCheck, CirclePlay, Folder, Image, Info, Layers3, Pause, Play, Search, XCircle } from 'lucide-react'
import { Empty, Panel, Tabs } from '../components'
import { BatchTaskDetails } from './BatchTaskDetails'
import { TecplotTaskDetails } from './TecplotTaskDetails'
import { inspectBatchConfiguration, supportsCheckpoint, type BatchConfiguration, type PivEngine } from '../plugins/python-piv-preview'
import { CalculationCanvas } from './CalculationCanvas'
import { mergedPivValidation, phaseRemainingSeconds } from './pivBatchEta'
import { jobLabels, phaseLabels, phases, stepPercent, type BatchJob, type PivBatchModel } from './usePivBatch'
import { defaults, type Preprocessing, type PreprocessingModel } from './usePivlab'
import type { Condition, useConditions } from './useConditions'
import type { Toolchain } from './useToolchain'
import { isValidPivBatchImageCount, pivBatchImageCount, planWorkbenchCase, workbenchModes, type CasePlan, type CaseReadiness, type WorkbenchMode } from './workbenchPlan'
import { inspectWorkbenchCases, tecplotPercent, tecplotStageLabel } from './workbenchTecplot'
import '../styles/piv-batch.css'

const tabs = ['任务详情', '运行日志', '输出文件'] as const
const queueLabels = { ...jobLabels, unavailable: '不可用' }
const statusFilters = Object.entries(queueLabels)
const countLabels = ['Mask 排除', '有效矢量', '无效矢量', '插补矢量']
const detailViewKey = 'jasmine-white.piv-batch.task-detail-view'

function duration(seconds: number) {
  const time = Math.floor(Math.max(0, seconds))
  return [Math.floor(time / 3600), Math.floor(time / 60) % 60, time % 60].map(value => String(value).padStart(2, '0')).join(':')
}

function engineName(python: boolean) { return python ? 'Python' : 'MATLAB / PIVlab' }

const workerPreference = 'jasmine-white.piv-batch.matlab-workers'
const modePreference = 'jasmine-white.workbench.mode'
const noCases: Condition[] = []

type AnalysisPhase = typeof phases[number]
type DisplayPhase = Exclude<AnalysisPhase, 'velocityValidation' | 'imageValidation'> | 'validation'

function displayPhase(phase: AnalysisPhase): DisplayPhase {
  return phase === 'velocityValidation' || phase === 'imageValidation' ? 'validation' : phase
}

function displayLabel(phase: DisplayPhase) {
  return phase === 'validation' ? '速度与图像校核' : phaseLabels[phase]
}

function displayProgress(job: BatchJob | undefined, phase: DisplayPhase) {
  return phase === 'validation' ? mergedPivValidation(job?.steps.velocityValidation, job?.steps.imageValidation) : job?.steps[phase]
}

function casePhases(job: BatchJob | undefined, background: boolean, matlabVectors: boolean) {
  return phases.filter(phase => {
    if (phase === 'imageValidation') return false
    if (phase === 'background') return background
    if (phase !== 'fftSession' && phase !== 'session') return true
    if (!matlabVectors) return false
    if (job?.status !== 'done' || job.steps[phase]) return true
    return phase === 'session' && Boolean(job.result?.sessions)
  }).map(displayPhase)
}

function casePercent(job: BatchJob | undefined, stages: DisplayPhase[]) {
  if (job?.status === 'done') return 100
  const active = stages.map(phase => displayProgress(job, phase)).filter(step => !step?.skipped)
  return active.length ? Math.floor(active.reduce((sum, step) => sum + stepPercent(step), 0) / active.length) : 0
}

function Status({ status, label = queueLabels[status] }: { status: keyof typeof queueLabels; label?: string }) {
  const Icon = status === 'done' ? CircleCheck : status === 'running' ? CirclePlay
    : status === 'error' ? XCircle : status === 'paused' ? Pause : Circle
  return <span className="piv-run-status" data-status={status}><Icon size={13} aria-hidden="true" />{label}</span>
}

function PhaseProgress({ percent, label }: { percent?: number; label: string }) {
  return percent === undefined ? <div className="piv-run-progress" aria-hidden="true" />
    : <progress className="piv-run-progress" aria-label={label} value={percent} max={100} />
}

function TaskOutput({ result, sessions, tecplot, datPath, datCount }: Pick<BatchJob, 'result' | 'sessions' | 'tecplot' | 'datPath' | 'datCount'>) {
  const files = result?.sessions ?? sessions
  return <div className="piv-run-output">{result || files?.fft || files?.imageValidation || datPath || tecplot ? <dl className="piv-run-output-files">
    {files?.fft && <div><dt>FFT Session</dt><dd><code title={files.fft}>{files.fft}</code></dd></div>}
    {files?.imageValidation && <div><dt>图像校核 Session</dt><dd><code title={files.imageValidation}>{files.imageValidation}</code></dd></div>}
    {result && <>
      {result.format === 'dat' && <div><dt>Tecplot DAT</dt><dd>{result.pairs.toLocaleString()} 个文件</dd></div>}
      <div><dt>{result.format === 'dat' ? '输出目录' : 'MAT 结果文件'}</dt>
        <dd><code title={result.path}>{result.path}</code></dd></div>
    </>}
    {!result && datPath && <div><dt>已有 DAT（{datCount ?? 0} 个）</dt><dd><code title={datPath}>{datPath}</code></dd></div>}
    {tecplot && <>
      <div><dt>Tecplot 出图</dt><dd>{tecplot.files.toLocaleString()} 个文件</dd></div>
      {tecplot.template && <div><dt>本批次 LPK 模板</dt><dd><code title={tecplot.template}>{tecplot.template}</code></dd></div>}
      <div><dt>出图目录</dt><dd><code title={tecplot.path}>{tecplot.path}</code></dd></div>
    </>}
  </dl> : '暂无输出文件'}</div>
}

function CurrentFlow({ job, name, mode, plan, background, matlabVectors, cancelling, pausing }: {
  job?: BatchJob; name?: string; mode: WorkbenchMode; plan?: CasePlan; background: boolean
  matlabVectors: boolean; cancelling: boolean; pausing: boolean
}) {
  const inTecplot = job?.stage === 'tecplot'
  const alreadyHasDat = inTecplot || plan?.stage === 'tecplot'
  const pivStatus = mode === 'tecplot' && !alreadyHasDat ? 'unavailable' : alreadyHasDat ? 'done' : job?.status ?? 'waiting'
  const chartStatus = mode === 'piv' || !job && plan && !plan.stage ? 'unavailable'
    : inTecplot ? job.status : 'waiting'
  const percent = alreadyHasDat ? 100 : casePercent(job, casePhases(job, background, matlabVectors))
  const chartPercent = job?.tecplot ? 100 : tecplotPercent(job?.tecplotProgress)
  const description = job?.result && job.result.format !== 'dat' ? '已保存 MAT 结果'
    : alreadyHasDat ? '已有可用的 PIVlab DAT'
      : job?.activePhase && job.status !== 'done' ? displayLabel(displayPhase(job.activePhase)) : '图像预处理 · 矢量计算 · 校核 · 导出 DAT'
  const note = pausing ? '正在保存断点' : cancelling ? '当前工况结束后取消剩余队列'
    : job?.status === 'paused' || job?.status === 'error' && job.recovered ? '可从断点继续' : ''
  return <section className="panel piv-run-flow" aria-labelledby="piv-run-flow-title">
    <h2 id="piv-run-flow-title">当前工况执行流程</h2>
    <div className="piv-run-flowline">
      <div className="piv-run-flowcase">
        <Folder size={25} aria-hidden="true" />
        <div><span>当前工况</span><strong title={name}>{name ?? '—'}</strong></div>
      </div>
      <ArrowRight className="piv-run-connector" size={21} aria-hidden="true" />
      <div className="piv-run-node" data-status={pivStatus}>
        <Image size={26} aria-hidden="true" />
        <div className="piv-run-node-body">
          <div className="piv-run-node-title"><strong>01 PIV 图像分析</strong>
            <Status status={pivStatus} label={alreadyHasDat && !job?.result ? 'DAT 就绪' : mode === 'tecplot' ? '本流程跳过' : undefined} />
          </div>
          <small>{description}</small>
          <div className="piv-run-node-progress"><PhaseProgress percent={percent} label="PIV 工况总进度" />
            {percent !== undefined && <span>{percent}%</span>}
          </div>
        </div>
      </div>
      <ArrowRight className="piv-run-connector" size={21} aria-hidden="true" />
      <div className="piv-run-node" data-status={chartStatus}>
        <ChartNoAxesColumn size={26} aria-hidden="true" />
        <div className="piv-run-node-body">
          <div className="piv-run-node-title"><strong>02 Tecplot 数据出图</strong>
            <Status status={chartStatus} label={mode === 'piv' ? '本流程跳过' : undefined} />
          </div>
          <small>{tecplotStageLabel(job?.tecplotProgress)}</small>
          <div className="piv-run-node-progress">
            <PhaseProgress percent={chartStatus === 'unavailable' ? undefined : chartPercent} label="Tecplot 进度" />
            {inTecplot && <span>{chartPercent}%</span>}
          </div>
        </div>
      </div>
    </div>
    {note && <div className="piv-run-flow-note"><Info size={14} aria-hidden="true" />{note}</div>}
  </section>
}

function TaskMonitor({ job, item, status, now, root, visible, images, settings, preprocessingPath, engine, toolchainIssue, inputIssue, plan, readiness, mode }: {
  job?: BatchJob; item?: Condition; status?: keyof typeof queueLabels; now: number
  root: string; visible: boolean; images?: number; settings: Preprocessing; preprocessingPath?: string
  engine: PivEngine; toolchainIssue?: string; inputIssue?: string
  plan?: CasePlan; readiness?: CaseReadiness; mode: WorkbenchMode
}) {
  const [tab, setTab] = useState<typeof tabs[number]>(tabs[0])
  const [detailsExpanded, setDetailsExpanded] = useState(() => {
    try { return localStorage.getItem(detailViewKey) !== 'compact' }
    catch { return true }
  })
  function toggleDetails() {
    const next = !detailsExpanded
    setDetailsExpanded(next)
    try { localStorage.setItem(detailViewKey, next ? 'full' : 'compact') } catch { /* Use the session setting. */ }
  }
  const [inspection, setInspection] = useState<{ key: string; value?: BatchConfiguration; error?: string }>()
  const name = job?.name ?? item?.name
  const profileKey = JSON.stringify([root, name])
  const currentInspection = inspection?.key === profileKey ? inspection : undefined
  const configuration = job?.configuration ?? currentInspection?.value
  const inTecplot = job?.stage === 'tecplot' || !job && (mode === 'tecplot' || plan?.stage === 'tecplot')
  useEffect(() => {
    if (!visible || tab !== '任务详情' || !root || !name || job?.configuration || inTecplot) return
    let active = true
    inspectBatchConfiguration(root, name).then(
      value => { if (active) setInspection({ key: profileKey, value }) },
      error => { if (active) setInspection({ key: profileKey, error: String(error) }) },
    )
    return () => { active = false }
  }, [visible, tab, root, name, profileKey, job?.configuration, inTecplot])
  const analysisPhase = job?.activePhase
  const stage = analysisPhase ? displayPhase(analysisPhase) : undefined
  const progress = stage ? displayProgress(job, stage) : undefined
  const tecplotProgress = job?.tecplotProgress
  const work = inTecplot ? (tecplotProgress?.phase === 'render' ? tecplotProgress : undefined)
    : analysisPhase ? job?.steps[analysisPhase] : undefined
  const pivTiming = analysisPhase ? job?.phaseTiming?.[analysisPhase] : undefined
  const showRemaining = job?.status === 'running' && work && (!('skipped' in work) || !work.skipped)
    && work.total > 1 && work.completed < work.total
  const remaining = showRemaining ? (inTecplot ? phaseRemainingSeconds(job.tecplotTiming, now) : phaseRemainingSeconds(pivTiming)) : undefined
  const elapsed = (job?.elapsed ?? 0) + (job?.started === undefined ? 0 : (now - job.started) / 1000)
  const stages = casePhases(job, settings.background !== 'off', !engine.python)
  const percent = inTecplot ? job?.tecplot ? 100 : tecplotPercent(job?.tecplotProgress)
    : status === 'done' ? 100 : casePercent(job, stages)
  const result = job?.result
  const statusLabel = item?.status === 'error' && !job ? '扫描异常' : undefined
  return <Panel title="任务监控" icon={Activity} className="piv-run-monitor">
    {name ? <>
      <div className="piv-run-current"><strong>{name}</strong>{status && <Status status={status} label={statusLabel} />}</div>
      <div className="piv-run-timing">
        <strong>{percent}%</strong>
        <span>{status === 'done' ? '处理完成' : inTecplot ? tecplotStageLabel(job?.tecplotProgress) : stage ? displayLabel(stage) : undefined}
          {!inTecplot && job?.status === 'running' && progress && progress.total > 0 && ` · ${progress.completed.toLocaleString()} / ${progress.total.toLocaleString()}`}
          {inTecplot && job?.status === 'running' && job.tecplotProgress && job.tecplotProgress.total > 0
            && ` · ${job.tecplotProgress.completed.toLocaleString()} / ${job.tecplotProgress.total.toLocaleString()}`}
          {showRemaining && <span className="piv-run-eta"> · {!inTecplot && stage === 'validation' && engine.python ? '当前校核步骤' : ''}预计剩余 {remaining === undefined ? '估算中…' : duration(remaining)}</span>}</span>
        {job?.status && job.status !== 'waiting' && <time>已用时 {duration(elapsed)}</time>}
      </div>
      <PhaseProgress percent={percent} label="工况总进度" />
      {!inTecplot && <ol className="piv-run-stages" aria-label="执行阶段">
        {stages.map(phase => {
          const step = displayProgress(job, phase)
          const savedSession = (phase === 'fftSession' || phase === 'session') && result?.sessions
          const recorded = Boolean(step || savedSession || status !== 'done')
          const percent = savedSession ? 100 : stepPercent(step)
          const state = step?.skipped ? 'skipped' : percent === 100 ? 'done'
            : stage === phase && job?.status === 'error' ? 'error'
            : stage === phase && job?.status === 'paused' ? 'paused'
            : job?.status === 'running' && (stage === phase || step && step.total > 0) ? 'current' : 'waiting'
          const label = phase === 'export' && job?.result && job.result.format !== 'dat' ? '保存 MAT' : displayLabel(phase)
          return <li key={phase} data-stage={phase} data-state={state} aria-current={stage === phase ? 'step' : undefined}>
            <span className="piv-run-stage-dot" aria-hidden="true">{state === 'done' && <Check size={13} />}
              {state === 'error' && <XCircle size={14} />}{state === 'paused' && <Pause size={12} />}</span>
            <strong>{label}</strong>
            <small>{state === 'skipped' ? '已跳过' : recorded ? percent + '%' : '—'}</small>
            {recorded && state !== 'skipped' && <PhaseProgress percent={percent} label={label + '进度'} />}
          </li>
        })}
      </ol>}
      <div className="piv-run-monitor-tabs">
        <Tabs items={tabs} value={tab} onChange={setTab} label="任务监控视图" />
        {tab === '任务详情' && !inTecplot && <button type="button" className="button piv-run-detail-toggle"
          aria-expanded={detailsExpanded} aria-controls="piv-run-details-view" onClick={toggleDetails}>
          <ChevronDown size={14} aria-hidden="true" />{detailsExpanded ? '收起详情' : '展开详情'}
        </button>}
      </div>
      {tab === '任务详情' && inTecplot && <TecplotTaskDetails job={job} readiness={readiness} issue={inputIssue} />}
      {tab === '任务详情' && !inTecplot && <div id="piv-run-details-view" className="piv-run-detail">
        <BatchTaskDetails expanded={detailsExpanded} item={item} images={job?.images ?? images} preprocessing={settings} preprocessingPath={preprocessingPath}
          preprocessingEngine={engineName(engine.pythonPreprocessing)} vectorEngine={engineName(engine.python)}
          configuration={configuration} configurationPending={!configuration && !currentInspection?.error && Boolean(root && name)}
          configurationError={currentInspection?.error} toolchainIssue={toolchainIssue}
          inputIssue={item?.problem || inputIssue} jobError={job?.error} />
        {job?.result && <dl className="piv-run-counts">
          {countLabels.map((label, i) => <div key={label}><dt>{label}</dt><dd>{job.result?.counts[i].toLocaleString()}</dd></div>)}
        </dl>}
        {detailsExpanded && job?.preview && <div className="canvas-surface piv-run-canvas">
          <CalculationCanvas image={{ url: job.preview.overlayUrl, width: job.preview.width, height: job.preview.height }}
            result={job.preview} zoom={1} />
        </div>}
      </div>}
      {tab === '运行日志' && (job?.log.length ? <ol className="piv-run-log">{job.log.map((line, i) => <li key={i}>{line}</li>)}</ol>
        : <div className="piv-run-output">暂无运行日志</div>)}
      {tab === '输出文件' && <TaskOutput result={result} sessions={job?.sessions} tecplot={job?.tecplot}
        datPath={job?.datPath ?? readiness?.datPath} datCount={job?.datCount ?? readiness?.datCount} />}
    </> : <div className="piv-run-monitor-empty"><Empty icon={Image} label="等待运行" /></div>}
  </Panel>
}

export function PivBatch({ root, toolchain, preprocessing, model, conditions, python, pythonPreprocessing, visible: pageVisible }: {
  root: string; toolchain: Toolchain; preprocessing: PreprocessingModel; model: PivBatchModel
  conditions: ReturnType<typeof useConditions>; python: boolean; pythonPreprocessing: boolean; visible: boolean
}) {
  const [mode, setMode] = useState<WorkbenchMode>(() => {
    try {
      const saved = localStorage.getItem(modePreference)
      return saved === 'tecplot' || saved === 'chain' ? saved : 'piv'
    } catch { return 'piv' }
  })
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState('all')
  const [limit, setLimit] = useState('')
  const [reusePreprocessed, setReusePreprocessed] = useState(true)
  const [workers, setWorkers] = useState(() => {
    try { return localStorage.getItem(workerPreference) ?? '0' } catch { return '0' }
  })
  const [focus, setFocus] = useState('')
  const [readiness, setReadiness] = useState<{ root: string; entries: CaseReadiness[]; error?: string }>()
  const [resetCase, setResetCase] = useState<{ root: string; name: string } | null>(null)
  const [resetError, setResetError] = useState('')
  const resetDialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    if (resetCase) resetDialog.current?.showModal()
  }, [resetCase])
  const snapshot = conditions.snapshot?.root === root ? conditions.snapshot : null
  const cases = snapshot?.cases ?? noCases
  useEffect(() => {
    if (!root || !pageVisible || !cases.length || !isTauri() || model.busy || mode === 'piv') return
    let disposed = false
    let request = 0
    function refresh() {
      const version = ++request
      void inspectWorkbenchCases(root, cases.map(item => item.name)).then(
        entries => { if (!disposed && version === request) setReadiness({ root, entries }) },
        error => {
          if (!disposed && version === request) setReadiness({ root, entries: [], error: String(error) })
        },
      )
    }
    function onSettingsSaved(event: Event) {
      if ((event as CustomEvent<{ root?: string }>).detail?.root === root) refresh()
    }
    refresh()
    window.addEventListener('jasmine-tecplot-settings-saved', onSettingsSaved)
    return () => {
      disposed = true
      window.removeEventListener('jasmine-tecplot-settings-saved', onSettingsSaved)
    }
  }, [root, cases, pageVisible, model.busy, mode])
  const currentReadiness = readiness?.root === root ? readiness : undefined
  const byReadiness = new Map(currentReadiness?.entries.map(entry => [entry.name, entry]))
  const jobs = model.jobs
  const jobsByName = new Map(jobs.map(job => [job.name, job]))
  const settings = preprocessing.configuration?.settings ?? defaults
  const engine = { python, pythonPreprocessing }
  const queueLocked = model.busy || model.resetting
  const loadingConfiguration = !!root && preprocessing.configuration === undefined && !preprocessing.configurationError
  const perCase = limit === '' ? undefined : Number(limit)
  const matlabWorkers = Number(workers)
  const validWorkers = /^\d+$/.test(workers) && Number.isSafeInteger(matlabWorkers) && matlabWorkers <= 32
  const validLimit = perCase === undefined || isValidPivBatchImageCount(perCase)
  const planFor = (item: Condition) => planWorkbenchCase(mode, item, byReadiness.get(item.name), currentReadiness?.error)
  const casePlans = new Map(cases.map(item => [item.name, planFor(item)]))
  const casesByName = new Map(cases.map(item => [item.name, item]))
  const usable = (item: Condition) => Boolean(casePlans.get(item.name)?.stage)
  const selectedCases = [...selected].map(name => casesByName.get(name))
    .filter((item): item is Condition => item !== undefined && usable(item))
  const runnableCases = selectedCases.filter(item => {
    const job = jobsByName.get(item.name)
    return mode !== 'piv' || !item.dat || job?.status !== 'done' || job.images !== requestedImages(item.frames)
  })
  const pending = model.pendingJobs.filter(job => (job.mode ?? 'piv') === mode)
  const resumingQueue = selectedCases.length === 0 && pending.length > 0
  function requestedImages(frames: number) {
    return pivBatchImageCount(frames, perCase)
  }
  const planned = runnableCases.flatMap(({ name, frames, dat }) => {
    const plan = casePlans.get(name)
    return plan?.stage ? [{ ...plan, name, images: plan.stage === 'piv' ? requestedImages(frames) : 0, missingDat: dat === 0 }] : []
  })
  const runOrder = (resumingQueue ? pending : planned).map(item => item.name)
  const storedJob = ({ name, images }: { name: string; images: number }) => {
    const job = jobsByName.get(name)
    return job && job.stage !== 'tecplot' && isValidPivBatchImageCount(job.images) && job.images === images
      && ['waiting', 'paused', 'error'].includes(job.status) ? job : undefined
  }
  const plannedPiv = planned.filter(item => item.stage === 'piv')
  const invalidNewPivCount = !resumingQueue && plannedPiv.length > 0 && !validLimit
  const needsSettings = plannedPiv.some(item => !storedJob(item))
  const workEngines = resumingQueue ? pending.filter(job => job.stage !== 'tecplot').map(job => job.engine)
    : plannedPiv.map(item => storedJob(item)?.engine ?? engine)
  function queueStatus(item: Condition) {
    const job = jobsByName.get(item.name)
    if (job && (job.status === 'running' || (job.mode ?? 'piv') === mode || mode === 'piv' && job.result)) {
      return mode === 'piv' && job.stage === 'tecplot' && job.result ? 'done' : job.status
    }
    return usable(item) ? 'waiting' : 'unavailable'
  }
  const visible = cases.filter(item => item.name.toLowerCase().includes(search.trim().toLowerCase())
    && (filter === 'all' || queueStatus(item) === filter))
  const running = jobs.find(job => job.status === 'running')
  const active = running ?? pending.find(job => job.status === 'paused')
    ?? [...jobs].reverse().find(job => (job.mode ?? 'piv') === mode && (job.status === 'error' || job.status === 'done'))
  const inspectedCase = cases.find(item => item.name === focus)
  const focusedJob = jobsByName.get(focus)
  const inspectedJob = focusedJob && (focusedJob.status === 'running' || (focusedJob.mode ?? 'piv') === mode)
    ? focusedJob : inspectedCase ? undefined : active
  const inspectedName = inspectedJob?.name ?? inspectedCase?.name
  const monitoredCase = inspectedCase ?? cases.find(item => item.name === inspectedName)
  const monitoredPlan = monitoredCase ? casePlans.get(monitoredCase.name) : undefined
  const readEngine = running?.engine ?? workEngines[0] ?? engine
  const detailSettings = inspectedJob?.preprocessing ?? settings
  const detailPath = inspectedJob ? inspectedJob.preprocessingPath : preprocessing.configuration?.path
  const detailEngine = inspectedJob?.engine ?? engine
  const needsWorkers = workEngines.some(choice => !choice.python)
  const showWorkers = mode !== 'tecplot' && (!readEngine.python || needsWorkers || !detailEngine.python)
  const flowJob = running ?? inspectedJob
  const flowEngine = flowJob?.engine ?? detailEngine
  const background = (flowJob?.preprocessing ?? detailSettings).background !== 'off'
  const inspectedStatus = inspectedJob?.status ?? (inspectedCase ? queueStatus(inspectedCase) : undefined)
  const engineIssue = (choice: PivEngine) => (!choice.python || !choice.pythonPreprocessing ? toolchain.unavailable('matlab', 'pivlab') : '')
  const blocked = workEngines.map(engineIssue).find(Boolean)
  const metrics = [
    { label: '总工况', count: cases.length, icon: Layers3, status: '' },
    { label: '已完成', count: cases.filter(item => queueStatus(item) === 'done').length, icon: CircleCheck, status: 'done' },
    { label: '正在运行', count: Number(Boolean(running)), icon: CirclePlay, status: 'running' },
    { label: '异常', count: cases.filter(item => item.status === 'error' || jobsByName.get(item.name)?.status === 'error').length, icon: AlertTriangle, status: 'error' },
  ]
  const hint = !root ? '请先选择实验目录。' : model.pauseError || blocked || (mode !== 'piv' && currentReadiness?.error)
    || (mode !== 'tecplot' && model.recoveryError) || (model.recovering && mode !== 'tecplot' ? '正在扫描 MATLAB 断点…'
    : model.pausing ? '正在暂停，等待当前批次完成' : model.cancelling ? '当前工况完成后取消剩余队列'
      : needsWorkers && !validWorkers ? 'MATLAB 并行数须为 0 到 32 的整数。'
        : invalidNewPivCount ? '每工况图像数至少为 2 张，且必须为偶数。'
          : !snapshot ? (conditions.message?.error ? conditions.message.text : '正在读取工况…')
            : needsSettings && (preprocessing.configurationError || (loadingConfiguration ? '正在读取参数…' : ''))
              || (resumingQueue ? '有未完成的队列。勾选工况可只运行所选项。'
                : selectedCases.length && !runnableCases.length ? '所选工况已完成，如需重新计算请先重置进度。'
                  : plannedPiv.some(item => storedJob(item)?.status === 'error') ? '失败工况将从可用断点继续。'
                    : mode !== 'piv' && !currentReadiness ? '正在检查工况 DAT 和 Tecplot 设置…'
                      : ''))
  function choose(names: string[], checked: boolean) {
    setSelected(previous => {
      const result = new Set(previous)
      for (const name of names) {
        if (checked) result.add(name)
        else result.delete(name)
      }
      return result
    })
  }
  function moveCase(index: number, offset: number) {
    const name = runOrder[index]
    const other = runOrder[index + offset]
    if (queueLocked || !name || !other) return
    model.swapPending(mode, name, other)
    if (!resumingQueue) setSelected(previous => new Set([...previous].map(item => item === name ? other : item === other ? name : item)))
  }
  function changeMode(value: WorkbenchMode) {
    setMode(value)
    setSelected(new Set())
    setFilter('all')
    try { localStorage.setItem(modePreference, value) } catch { /* Keep the current session selection. */ }
  }
  const visibleUsable = visible.filter(usable).map(item => item.name)
  const allSelected = visibleUsable.length > 0 && visibleUsable.every(name => selected.has(name))

  return <div className="piv-run">
    <section className="summary piv-run-metrics" aria-label="运行概况">
      {metrics.map(({ label, count, icon: Icon, status }) => <div className="metric" key={label} data-status={status}>
        <Icon size={32} strokeWidth={1.65} aria-hidden="true" /><div><span>{label}</span><strong>{count.toLocaleString()}</strong></div>
      </div>)}
    </section>
    <section className="panel piv-run-settings" aria-labelledby="piv-run-settings-title">
      <div className="piv-run-settings-heading">
        <h2 id="piv-run-settings-title">执行流程</h2>
        <select aria-label="工作台执行流程" value={mode} disabled={queueLocked}
          onChange={event => changeMode(event.target.value as WorkbenchMode)}>
          {Object.entries(workbenchModes).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select>
      </div>
      {mode !== 'tecplot' && <dl className="piv-run-engines" aria-label="处理引擎">
        <div><dt>预处理</dt><dd>{engineName(readEngine.pythonPreprocessing)}</dd></div>
        <div><dt>矢量计算</dt><dd>{engineName(readEngine.python)}</dd></div>
      </dl>}
      {mode !== 'tecplot' && <div className="piv-run-limits">
        <label className="field piv-run-limit" title="留空取每工况可用的最大偶数">
          <span>图像数</span>
          <input type="number" min={2} step={2} value={limit} placeholder="自动" aria-label="每工况图像数" aria-invalid={!validLimit}
            onChange={event => setLimit(event.target.value)} disabled={queueLocked} />
        </label>
        {showWorkers && <label className="field piv-run-limit" title="MATLAB 并行数。0 自动，1 串行">
          <span>并行数</span>
          <input type="number" min={0} max={32} step={1} value={workers} aria-label="MATLAB 并行数" aria-invalid={!validWorkers} disabled={model.busy}
            onChange={event => {
              const value = event.target.value
              setWorkers(value)
              if (/^\d+$/.test(value) && Number(value) <= 32) {
                try { localStorage.setItem(workerPreference, value) } catch { /* The setting is still usable in this window. */ }
              }
            }} />
        </label>}
        {!engine.pythonPreprocessing && <label className="field piv-run-limit piv-run-prepared" title="应用到新建的 MATLAB 预处理任务">
          <span>预处理图</span>
          <select value={reusePreprocessed ? 'reuse' : 'regenerate'} disabled={queueLocked}
            onChange={event => setReusePreprocessed(event.target.value === 'reuse')}>
            <option value="reuse">复用旧图</option>
            <option value="regenerate">删旧图重算</option>
          </select>
        </label>}
      </div>}
    </section>
    <CurrentFlow job={flowJob} name={flowJob?.name ?? inspectedName} background={background}
      mode={flowJob?.mode ?? mode} plan={flowJob && flowJob.name !== inspectedName ? casePlans.get(flowJob.name) : monitoredPlan}
      matlabVectors={!flowEngine.python}
      cancelling={model.cancelling && !!running} pausing={model.pausing} />
    <div className="piv-run-layout">
      <Panel title="工况队列" icon={Layers3} className="piv-run-queue">
        <div className="piv-run-filters">
          <label><Search size={16} aria-hidden="true" /><input type="search" aria-label="搜索工况" value={search}
            placeholder="搜索工况" onChange={event => setSearch(event.target.value)} /></label>
          <select aria-label="工况状态" value={filter} onChange={event => setFilter(event.target.value)}>
            <option value="all">全部状态</option>{statusFilters.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select>
        </div>
        <div className="piv-run-list"><table aria-label="工况队列">
          <thead><tr><th scope="col"><span className="piv-run-case"><input type="checkbox" aria-label="全选当前工况" disabled={queueLocked || !visibleUsable.length}
            checked={allSelected} onChange={event => choose(visibleUsable, event.target.checked)} />工况名称</span></th>
            <th scope="col">{mode === 'tecplot' ? 'DAT' : '图像'}</th><th scope="col">状态</th></tr></thead>
          <tbody>{visible.map(item => {
            const job = jobsByName.get(item.name)
            const status = queueStatus(item)
            const plan = casePlans.get(item.name)
            const start = plan?.stage === 'tecplot' ? '从 Tecplot 开始' : plan?.stage === 'piv' ? '从 PIV 开始' : plan?.reason
            return <tr key={item.name} data-selected={selected.has(item.name)} data-focused={inspectedName === item.name}>
              <td><div className="piv-run-case">
                <input type="checkbox" aria-label={`选择 ${item.name}`} checked={selected.has(item.name) && usable(item)} title={!plan?.stage ? plan?.reason : undefined} disabled={queueLocked || !usable(item)}
                  onChange={event => choose([item.name], event.target.checked)} />
                <div className="piv-run-case-name">
                  <button type="button" className="piv-run-case-link"
                    aria-current={inspectedName === item.name ? 'true' : undefined}
                    title={item.name} onClick={() => setFocus(item.name)}>{item.name}</button>
                  {mode !== 'piv' && start && <small title={start}>{start}</small>}
                </div>
              </div></td>
              <td>{(mode === 'tecplot' ? byReadiness.get(item.name)?.datCount ?? 0 : item.frames).toLocaleString()}</td>
              <td>{job ? <button type="button" className="piv-run-status-link" tabIndex={-1}
                aria-label={`${job.name} 的任务详情`} onClick={() => setFocus(job.name)}><Status status={status} /></button>
                : <Status status={status} label={status === 'error' ? '扫描异常' : undefined} />}</td>
            </tr>
          })}
          {!visible.length && <tr><td colSpan={3}><Empty icon={Layers3} label={cases.length ? '没有匹配的工况' : '暂无工况'} /></td></tr>}</tbody>
        </table></div>
        {runOrder.length > 0 && <section className="piv-run-order" aria-labelledby="piv-run-order-heading">
          <h3 id="piv-run-order-heading">运行顺序</h3>
          <ol aria-labelledby="piv-run-order-heading">
            {runOrder.map((name, index) => <li key={name}><div>
              <span title={name}>{name}</span>
              <button type="button" className="button" aria-label={`上移 ${name}`} title="上移"
                disabled={queueLocked || index === 0} onClick={() => moveCase(index, -1)}><ArrowUp size={14} aria-hidden="true" /></button>
              <button type="button" className="button" aria-label={`下移 ${name}`} title="下移"
                disabled={queueLocked || index === runOrder.length - 1} onClick={() => moveCase(index, 1)}><ArrowDown size={14} aria-hidden="true" /></button>
            </div></li>)}
          </ol>
        </section>}
        <div className="piv-run-queue-foot">当前显示 {visible.length.toLocaleString()} / {cases.length.toLocaleString()} 个工况</div>
      </Panel>
      <TaskMonitor job={inspectedJob} item={monitoredCase} status={inspectedStatus} now={model.now} root={root} visible={pageVisible}
        mode={mode} plan={monitoredPlan} readiness={inspectedName ? byReadiness.get(inspectedName) : undefined}
        settings={detailSettings} preprocessingPath={detailPath} engine={detailEngine}
        images={validLimit && monitoredCase ? requestedImages(monitoredCase.frames) : undefined}
        toolchainIssue={toolchain.checking || monitoredPlan?.stage === 'tecplot' ? undefined : engineIssue(detailEngine)}
        inputIssue={!inspectedJob ? monitoredPlan && !monitoredPlan.stage ? monitoredPlan.reason
          : monitoredPlan?.stage === 'piv' ? preprocessing.configurationError || (!validLimit ? '请检查每工况图像数' : undefined)
            : undefined : undefined} />
    </div>
    <div className="actions piv-run-actions">
      <div className="row">
        <button type="button" className="button primary" disabled={!root || Boolean(blocked) || queueLocked
          || (mode !== 'tecplot' && model.recovering) || needsWorkers && !validWorkers
          || (!resumingQueue && planned.length === 0)
          || invalidNewPivCount || (needsSettings && (Boolean(preprocessing.configurationError) || loadingConfiguration || preprocessing.saving))}
          onClick={() => {
            setFocus('')
            if (resumingQueue) void model.resume(matlabWorkers, mode)
            else void model.run(planned, mode, settings, engine, matlabWorkers, preprocessing.configuration?.path,
              engine.pythonPreprocessing ? undefined : reusePreprocessed)
          }}>
          <Play size={16} aria-hidden="true" />{model.busy ? '正在运行…' : resumingQueue ? '继续运行' : '开始运行'}
        </button>
        <button type="button" className="button danger" disabled={queueLocked || model.recovering || !monitoredCase || mode === 'tecplot'}
          onClick={() => { if (monitoredCase) { setResetError(''); setResetCase({ root, name: monitoredCase.name }) } }}>重置进度</button>
        {running && running.stage !== 'tecplot' && supportsCheckpoint(running.engine) && <button type="button" className="button" disabled={model.pausing || model.cancelling}
          onClick={() => void model.pauseCurrent()}><Pause size={16} aria-hidden="true" />{model.pausing ? '正在暂停…' : '暂停并保存'}</button>}
        <button type="button" className="button danger" disabled={model.resetting || model.cancelling || model.pausing || !model.pendingJobs.length}
          onClick={model.cancelRemaining}><XCircle size={16} aria-hidden="true" />取消剩余队列</button>
      </div>
      {hint && <small className="piv-run-action-hint" role="status"><Info size={15} aria-hidden="true" />{hint}</small>}
    </div>
    {resetCase && <dialog className="panel case-dialog" ref={resetDialog} aria-labelledby="piv-reset-heading"
      onCancel={event => { event.preventDefault(); if (!model.resetting) setResetCase(null) }}>
      <h2 id="piv-reset-heading">重置工况进度</h2>
      <p>将永久删除 <strong>{resetCase.name}</strong> 由本软件生成的断点、运行缓存、日志、Session 和 Tecplot DAT。</p>
      <p className="case-dialog-root">下次从头计算矢量。使用 MATLAB 预处理时，可在执行流程中选择复用已保存的图片，或删除旧图并重新预处理。</p>
      {resetError && <p className="piv-run-error" role="alert">{resetError}</p>}
      <div className="row">
        <button type="button" className="button" autoFocus disabled={model.resetting} onClick={() => setResetCase(null)}>取消</button>
        <button type="button" className="button danger" disabled={queueLocked || resetCase.root !== root}
          onClick={async () => {
            try { await model.reset(resetCase.name); setFocus(resetCase.name); setResetCase(null) }
            catch (error) { setResetError(String(error)) }
          }}>{model.resetting ? '正在清理…' : '确认重置'}</button>
      </div>
    </dialog>}
  </div>
}
