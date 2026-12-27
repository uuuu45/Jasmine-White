import { useEffect, useMemo, useRef, useState } from 'react'
import { isTauri } from '@tauri-apps/api/core'
import {
  Activity, AlertTriangle, ArrowDown, ArrowRight, ArrowUp, ChartNoAxesColumn, Check, ChevronDown, Circle,
  CircleCheck, CirclePlay, Cpu, Flame, Folder, HardDrive, Image, Info, Layers3, Leaf, Pause, Play,
  Scale, Search, Sliders, XCircle,
} from 'lucide-react'
import { Empty, Panel, Tabs } from '../components'
import { BatchTaskDetails } from './BatchTaskDetails'
import { TecplotTaskDetails } from './TecplotTaskDetails'
import {
  defaultBatchRunOptions, inspectBatchConfiguration, inspectSystemResources, supportsCheckpoint,
  type BatchConfiguration, type BatchRunOptions, type ChunkMode, type ChunkSessionInfo, type DatFormat,
  type PivEngine, type SystemResources,
} from '../plugins/python-piv-preview'
import { CalculationCanvas } from './CalculationCanvas'
import { mergedPivValidation, phaseRemainingSeconds } from './pivBatchEta'
import { jobLabels, phaseLabels, phases, stepPercent, type BatchJob, type PivBatchModel } from './usePivBatch'
import { defaults, type Preprocessing, type PreprocessingModel } from './usePivlab'
import type { Condition, useConditions } from './useConditions'
import type { Toolchain } from './useToolchain'
import {
  computeChunkPlan, formatChunkBreakdown, isValidPivBatchImageCount, pivBatchImageCount, planWorkbenchCase, workbenchModes,
  type CasePlan, type CaseReadiness, type WorkbenchMode,
} from './workbenchPlan'
import { inspectWorkbenchCases, tecplotPercent, tecplotStageLabel } from './workbenchTecplot'
import '../styles/piv-batch.css'

const tabs = ['任务详情', '运行日志', '输出文件'] as const
const queueLabels = { ...jobLabels, unavailable: '不可用' }
const statusFilters = Object.entries(queueLabels)
const countLabels = ['Mask 排除', '有效矢量', '无效矢量', '插补矢量']
const detailViewKey = 'jasmine-white.piv-batch.task-detail-view'
const workerPreference = 'jasmine-white.piv-batch.matlab-workers'
const modePreference = 'jasmine-white.workbench.mode'
const runOptionsPreference = 'jasmine-white.piv-batch.run-options.v1'
const noCases: Condition[] = []

const performanceTiers = [
  { id: 'eco' as const, label: '节能', cap: 3, hint: '低负载安静运行 · 上限 3 进程', icon: Leaf },
  { id: 'normal' as const, label: '正常', cap: 6, hint: '均衡吞吐与内存 · 上限 6 进程', icon: Scale },
  { id: 'fast' as const, label: '快速', cap: 10, hint: '极限压榨可用线程 · 上限 10 进程', icon: Flame },
]

function loadRunOptions(): BatchRunOptions {
  try {
    const raw = localStorage.getItem(runOptionsPreference)
    if (!raw) return defaultBatchRunOptions
    const parsed = JSON.parse(raw) as Partial<BatchRunOptions>
    const chunkMode: ChunkMode = parsed.chunkMode === 'pairs' || parsed.chunkMode === 'count' || parsed.chunkMode === 'none' || parsed.chunkMode === 'adaptive'
      ? parsed.chunkMode : defaultBatchRunOptions.chunkMode
    return {
      performanceMode: parsed.performanceMode === 'eco' || parsed.performanceMode === 'fast' ? parsed.performanceMode : 'normal',
      chunkMode,
      chunkPairs: typeof parsed.chunkPairs === 'number' && Number.isSafeInteger(parsed.chunkPairs) && parsed.chunkPairs >= 0
        ? parsed.chunkPairs : defaultBatchRunOptions.chunkPairs,
      datFormat: parsed.datFormat === 'extended14' ? 'extended14' : 'compact5',
      streamPreprocess: typeof parsed.streamPreprocess === 'boolean' ? parsed.streamPreprocess : true,
      finalSessionOnly: typeof parsed.finalSessionOnly === 'boolean' ? parsed.finalSessionOnly : true,
    }
  } catch { return defaultBatchRunOptions }
}

function duration(seconds: number) {
  const time = Math.floor(Math.max(0, seconds))
  return [Math.floor(time / 3600), Math.floor(time / 60) % 60, time % 60].map(value => String(value).padStart(2, '0')).join(':')
}

function formatGiB(bytes: number) {
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`
}

function engineName(python: boolean) { return python ? 'Python' : 'MATLAB / PIVlab' }

type AnalysisPhase = typeof phases[number]
type DisplayPhase = Exclude<AnalysisPhase, 'velocityValidation' | 'imageValidation'> | 'validation'

const phaseWeights: Record<DisplayPhase, number> = {
  read: 1, background: 6, preprocess: 10, analysis: 54, fftSession: 3, validation: 18, session: 4, export: 4,
}

function displayPhase(phase: AnalysisPhase): DisplayPhase {
  return phase === 'velocityValidation' || phase === 'imageValidation' ? 'validation' : phase
}

function displayLabel(phase: DisplayPhase) {
  return phase === 'validation' ? '速度与图像校核' : phaseLabels[phase]
}

function displayProgress(job: BatchJob | undefined, phase: DisplayPhase) {
  return phase === 'validation' ? mergedPivValidation(job?.steps.velocityValidation, job?.steps.imageValidation) : job?.steps[phase]
}

function casePhases(job: BatchJob | undefined, background: boolean, matlabVectors: boolean, runOptions: BatchRunOptions) {
  const effective = job?.runOptions ?? runOptions
  return phases.filter(phase => {
    if (phase === 'imageValidation') return false
    if (phase === 'background') return background
    if (phase === 'preprocess' && effective.streamPreprocess && !job?.engine.pythonPreprocessing) return false
    if (phase === 'fftSession') return matlabVectors && (!effective.finalSessionOnly || Boolean(job?.steps.fftSession))
    if (phase === 'session') return matlabVectors
    return true
  }).map(displayPhase)
}

function casePercent(job: BatchJob | undefined, stages: DisplayPhase[]) {
  if (job?.status === 'done') return 100
  let totalWeight = 0
  let weighted = 0
  for (const phase of stages) {
    const step = displayProgress(job, phase)
    if (step?.skipped) continue
    const w = phaseWeights[phase] ?? 5
    totalWeight += w
    weighted += w * stepPercent(step)
  }
  return totalWeight > 0 ? Math.min(99, Math.floor(weighted / totalWeight)) : 0
}

function Status({ status, label = queueLabels[status] }: { status: keyof typeof queueLabels; label?: string }) {
  const Icon = status === 'done' ? CircleCheck : status === 'running' ? CirclePlay
    : status === 'error' ? XCircle : status === 'paused' ? Pause : Circle
  return <span className="piv-run-status" data-status={status}><Icon size={12} aria-hidden="true" />{label}</span>
}

function PhaseProgress({ percent, label, active }: { percent?: number; label: string; active?: boolean }) {
  return percent === undefined ? <div className="piv-run-progress" aria-hidden="true" />
    : <progress className="piv-run-progress" data-active={active || undefined} aria-label={label} value={percent} max={100} />
}

function ChunkRibbon({ job, images, pairing, chunkMode, chunkPairs }: {
  job?: BatchJob; images?: number; pairing: Preprocessing['pairing']; chunkMode: ChunkMode; chunkPairs: number
}) {
  const effectiveImages = job?.images ?? images ?? 0
  const effectiveChunkMode = job?.runOptions?.chunkMode ?? chunkMode
  const effectiveChunkPairs = job?.runOptions?.chunkPairs ?? chunkPairs
  const plan = useMemo(
    () => computeChunkPlan(effectiveImages, pairing, effectiveChunkMode, effectiveChunkPairs),
    [effectiveImages, pairing, effectiveChunkMode, effectiveChunkPairs],
  )
  const [selectedChunk, setSelectedChunk] = useState<number | null>(null)
  if (plan.chunkCount <= 1) return null

  const completedMap = new Map<number, ChunkSessionInfo>()
  for (const info of job?.result?.sessions?.chunks ?? job?.sessions?.chunks ?? []) {
    completedMap.set(info.chunkIndex, info)
  }
  const activeIdx = job?.status === 'running' ? job.activeChunk?.chunkIndex : undefined
  const doneCount = job?.status === 'done' ? plan.chunkCount : completedMap.size
  const focusedIndex = selectedChunk && selectedChunk <= plan.chunkCount
    ? selectedChunk : (activeIdx ?? (completedMap.size > 0 ? Math.max(...completedMap.keys()) : 1))
  const focusedSlice = plan.chunks[focusedIndex - 1]
  const focusedSession = completedMap.get(focusedIndex)

  return <section className="piv-chunk-ribbon" aria-label="分段执行轨道">
    <div className="piv-chunk-ribbon-head">
      <div className="piv-chunk-ribbon-title">
        <strong>分段连续轨道</strong>
        <span>{doneCount} / {plan.chunkCount} 段已校核落盘 · 相邻段衔接 {plan.overlapFrames} 帧</span>
      </div>
      <span className="piv-chunk-ribbon-legend">
        <i data-state="done" />已完成
        <i data-state="active" />计算中
        <i data-state="waiting" />待计算
      </span>
    </div>
    <div className="piv-chunk-track" role="tablist" aria-label="分段列表">
      {plan.chunks.map(slice => {
        const isDone = job?.status === 'done' || completedMap.has(slice.chunkIndex)
        const isActive = !isDone && activeIdx === slice.chunkIndex
        const isError = !isDone && job?.status === 'error' && job.activeChunk?.chunkIndex === slice.chunkIndex
        const state = isDone ? 'done' : isError ? 'error' : isActive ? 'active' : 'waiting'
        return <button key={slice.chunkIndex} type="button" role="tab" aria-selected={focusedIndex === slice.chunkIndex}
          className="piv-chunk-cell" data-state={state}
          title={`第 ${slice.chunkIndex} 段 · 对 ${slice.pairStart}–${slice.pairEnd} · 图 ${slice.frameStart}–${slice.frameEnd}`}
          onClick={() => setSelectedChunk(slice.chunkIndex)}>
          <span>{String(slice.chunkIndex).padStart(2, '0')}</span>
        </button>
      })}
    </div>
    {focusedSlice && <div className="piv-chunk-inspector">
      <div className="piv-chunk-inspector-meta">
        <strong>第 {String(focusedSlice.chunkIndex).padStart(2, '0')} / {plan.chunkCount} 段</strong>
        <span>原图 #{focusedSlice.frameStart.toLocaleString()}–#{focusedSlice.frameEnd.toLocaleString()}
          {focusedSlice.chunkIndex > 1 && plan.overlapFrames > 0 ? `（含衔接帧 #${focusedSlice.frameStart.toLocaleString()}）` : ''}</span>
        <span>DAT #{focusedSlice.pairStart.toLocaleString()}–#{focusedSlice.pairEnd.toLocaleString()}</span>
        <span className="piv-chunk-badge" data-state={focusedSession || job?.status === 'done' ? 'done' : activeIdx === focusedSlice.chunkIndex ? 'active' : 'waiting'}>
          {focusedSession || job?.status === 'done' ? '最终 Session 已校验' : activeIdx === focusedSlice.chunkIndex ? '处理中' : '队列等待'}
        </span>
      </div>
      {focusedSession && <code className="piv-chunk-path" title={focusedSession.path}>{focusedSession.path}</code>}
    </div>}
  </section>
}

function TaskOutput({ result, sessions, tecplot, datPath, datCount }: Pick<BatchJob, 'result' | 'sessions' | 'tecplot' | 'datPath' | 'datCount'>) {
  const files = result?.sessions ?? sessions
  const chunkList = files?.chunks ?? []
  return <div className="piv-run-output">{result || files?.fft || files?.imageValidation || chunkList.length > 0 || datPath || tecplot ? <dl className="piv-run-output-files">
    {files?.fft && <div><dt>FFT Session</dt><dd><code title={files.fft}>{files.fft}</code></dd></div>}
    {files?.imageValidation && <div><dt>最终校核 Session</dt><dd><code title={files.imageValidation}>{files.imageValidation}</code></dd></div>}
    {chunkList.length > 0 && <div>
      <dt>分段最终 Session</dt>
      <dd>
        <div className="piv-session-chunks">
          <span>共 {chunkList.length} 段（每段均已全部校核完毕）</span>
          <ul>{chunkList.map(chunk => <li key={chunk.chunkIndex}>
            <b>#{String(chunk.chunkIndex).padStart(2, '0')}</b>
            <span>对 {chunk.pairStart}–{chunk.pairEnd}</span>
            <code title={chunk.path}>{chunk.path}</code>
          </li>)}</ul>
        </div>
      </dd>
    </div>}
    {result && <>
      {result.format === 'dat' && <div><dt>Tecplot DAT</dt><dd>{result.pairs.toLocaleString()} 个连续文件</dd></div>}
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

function CurrentFlow({ job, name, mode, plan, background, matlabVectors, runOptions, cancelling, pausing }: {
  job?: BatchJob; name?: string; mode: WorkbenchMode; plan?: CasePlan; background: boolean
  matlabVectors: boolean; runOptions: BatchRunOptions; cancelling: boolean; pausing: boolean
}) {
  const inTecplot = job?.stage === 'tecplot'
  const alreadyHasDat = inTecplot || plan?.stage === 'tecplot'
  const pivStatus = mode === 'tecplot' && !alreadyHasDat ? 'unavailable' : alreadyHasDat ? 'done' : job?.status ?? 'waiting'
  const chartStatus = mode === 'piv' || !job && plan && !plan.stage ? 'unavailable' : inTecplot ? job.status : 'waiting'
  const percent = alreadyHasDat ? 100 : casePercent(job, casePhases(job, background, matlabVectors, runOptions))
  const chartPercent = job?.tecplot ? 100 : tecplotPercent(job?.tecplotProgress)
  const effectiveOpts = job?.runOptions ?? runOptions
  const description = job?.result && job.result.format !== 'dat' ? '已保存 MAT 结果'
    : alreadyHasDat ? '已有可用的 PIVlab DAT'
      : job?.activePhase && job.status !== 'done'
        ? `${displayLabel(displayPhase(job.activePhase))}${job.activeChunk && job.activeChunk.chunkCount > 1 ? ` · 段 ${job.activeChunk.chunkIndex}/${job.activeChunk.chunkCount}` : ''}`
        : `${effectiveOpts.streamPreprocess ? '流式零落盘' : '缓存预处理'} · ${effectiveOpts.datFormat === 'compact5' ? '5 列并行 DAT' : '14 列 DAT'}`
  const note = pausing ? '正在保存当前断点' : cancelling ? '当前工况结束后取消剩余队列'
    : job?.status === 'paused' || job?.status === 'error' && job.recovered ? '检测到磁盘断点，可直接续跑' : ''
  return <section className="panel piv-run-flow" aria-label="当前工况执行流程">
    <div className="piv-run-flowline">
      <div className="piv-run-flowcase">
        <Folder size={22} aria-hidden="true" />
        <div><span>当前工况</span><strong title={name}>{name ?? '—'}</strong></div>
      </div>
      <ArrowRight className="piv-run-connector" size={18} aria-hidden="true" />
      <div className="piv-run-node" data-status={pivStatus}>
        <Image size={22} aria-hidden="true" />
        <div className="piv-run-node-body">
          <div className="piv-run-node-title"><strong>01 PIV 分段引擎</strong>
            <Status status={pivStatus} label={alreadyHasDat && !job?.result ? 'DAT 就绪' : mode === 'tecplot' ? '本流程跳过' : undefined} />
          </div>
          <small>{description}</small>
          <div className="piv-run-node-progress"><PhaseProgress percent={percent} label="PIV 工况总进度" active={pivStatus === 'running'} />
            {percent !== undefined && <span>{percent}%</span>}
          </div>
        </div>
      </div>
      <ArrowRight className="piv-run-connector" size={18} aria-hidden="true" />
      <div className="piv-run-node" data-status={chartStatus}>
        <ChartNoAxesColumn size={22} aria-hidden="true" />
        <div className="piv-run-node-body">
          <div className="piv-run-node-title"><strong>02 Tecplot 出图</strong>
            <Status status={chartStatus} label={mode === 'piv' ? '本流程跳过' : undefined} />
          </div>
          <small>{tecplotStageLabel(job?.tecplotProgress)}</small>
          <div className="piv-run-node-progress">
            <PhaseProgress percent={chartStatus === 'unavailable' ? undefined : chartPercent} label="Tecplot 进度" active={chartStatus === 'running'} />
            {inTecplot && <span>{chartPercent}%</span>}
          </div>
        </div>
      </div>
    </div>
    {note && <div className="piv-run-flow-note"><Info size={13} aria-hidden="true" />{note}</div>}
  </section>
}

function TaskMonitor({ job, item, status, now, root, visible, images, settings, preprocessingPath, engine, runOptions, toolchainIssue, inputIssue, plan, readiness, mode }: {
  job?: BatchJob; item?: Condition; status?: keyof typeof queueLabels; now: number
  root: string; visible: boolean; images?: number; settings: Preprocessing; preprocessingPath?: string
  engine: PivEngine; runOptions: BatchRunOptions; toolchainIssue?: string; inputIssue?: string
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
  const effectiveOptions = job?.runOptions ?? runOptions
  const stages = casePhases(job, settings.background !== 'off', !engine.python, effectiveOptions)
  const percent = inTecplot ? job?.tecplot ? 100 : tecplotPercent(job?.tecplotProgress)
    : status === 'done' ? 100 : casePercent(job, stages)
  const result = job?.result
  const statusLabel = item?.status === 'error' && !job ? '扫描异常' : undefined
  const fftStep = job?.steps.analysis
  const throughput = job?.status === 'running' && elapsed > 3 && fftStep && fftStep.completed > 0
    ? `${(fftStep.completed / elapsed).toFixed(1)} 对/秒` : undefined

  return <Panel title="任务监控" icon={Activity} className="piv-run-monitor">
    {name ? <>
      <div className="piv-run-current">
        <strong>{name}</strong>
        {status && <Status status={status} label={statusLabel} />}
        {throughput && <span className="piv-run-speed">{throughput}</span>}
      </div>
      <div className="piv-run-timing">
        <strong>{percent}%</strong>
        <span>{status === 'done' ? '处理完成' : inTecplot ? tecplotStageLabel(job?.tecplotProgress) : stage ? displayLabel(stage) : undefined}
          {!inTecplot && job?.status === 'running' && progress && progress.total > 0 && ` · ${progress.completed.toLocaleString()} / ${progress.total.toLocaleString()}`}
          {inTecplot && job?.status === 'running' && job.tecplotProgress && job.tecplotProgress.total > 0
            && ` · ${job.tecplotProgress.completed.toLocaleString()} / ${job.tecplotProgress.total.toLocaleString()}`}
          {showRemaining && <span className="piv-run-eta"> · 预计剩余 {remaining === undefined ? '估算中…' : duration(remaining)}</span>}</span>
        {job?.status && job.status !== 'waiting' && <time>已用时 {duration(elapsed)}</time>}
      </div>
      <PhaseProgress percent={percent} label="工况总进度" active={job?.status === 'running'} />
      {!inTecplot && <ChunkRibbon job={job} images={images} pairing={settings.pairing} chunkMode={effectiveOptions.chunkMode ?? 'adaptive'} chunkPairs={effectiveOptions.chunkPairs} />}
      {!inTecplot && <ol className="piv-run-stages" aria-label="执行阶段">
        {stages.map(phase => {
          const step = displayProgress(job, phase)
          const savedSession = (phase === 'fftSession' && Boolean(result?.sessions?.fft))
            || (phase === 'session' && Boolean(result?.sessions?.imageValidation || result?.sessions?.chunks?.length))
          const recorded = Boolean(step || savedSession || status !== 'done')
          const stagePct = savedSession ? 100 : stepPercent(step)
          const state = step?.skipped ? 'skipped' : stagePct === 100 ? 'done'
            : stage === phase && job?.status === 'error' ? 'error'
            : stage === phase && job?.status === 'paused' ? 'paused'
            : job?.status === 'running' && (stage === phase || step && step.total > 0) ? 'current' : 'waiting'
          const label = phase === 'export' && job?.result && job.result.format !== 'dat' ? '保存 MAT' : displayLabel(phase)
          return <li key={phase} data-stage={phase} data-state={state} aria-current={stage === phase ? 'step' : undefined}>
            <span className="piv-run-stage-dot" aria-hidden="true">{state === 'done' && <Check size={12} />}
              {state === 'error' && <XCircle size={13} />}{state === 'paused' && <Pause size={11} />}</span>
            <strong>{label}</strong>
            <small>{state === 'skipped' ? '已跳过' : recorded ? stagePct + '%' : '—'}</small>
            {recorded && state !== 'skipped' && <PhaseProgress percent={stagePct} label={label + '进度'} active={state === 'current'} />}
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
          runOptions={effectiveOptions}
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
  const [runOptions, setRunOptions] = useState<BatchRunOptions>(loadRunOptions)
  const [chunkInput, setChunkInput] = useState(() => String(runOptions.chunkPairs || (runOptions.chunkMode === 'count' ? 10 : 1000)))
  const [showAdvancedWorkers, setShowAdvancedWorkers] = useState(false)
  const [resources, setResources] = useState<SystemResources | null>(null)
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

  function updateRunOptions(patch: Partial<BatchRunOptions>) {
    setRunOptions(previous => {
      const next = { ...previous, ...patch }
      try { localStorage.setItem(runOptionsPreference, JSON.stringify(next)) } catch { /* ignore */ }
      return next
    })
  }

  useEffect(() => {
    if (resetCase) resetDialog.current?.showModal()
  }, [resetCase])

  useEffect(() => {
    if (!pageVisible || !isTauri()) return
    let active = true
    const poll = () => {
      void inspectSystemResources(root || undefined).then(
        data => { if (active) setResources(data) },
        () => { /* optional telemetry */ },
      )
    }
    poll()
    const timer = window.setInterval(poll, 8000)
    return () => { active = false; window.clearInterval(timer) }
  }, [root, pageVisible])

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
  const pairing = settings.pairing
  const engine = { python, pythonPreprocessing }
  const queueLocked = model.busy || model.resetting
  const loadingConfiguration = !!root && preprocessing.configuration === undefined && !preprocessing.configurationError
  const perCase = limit === '' ? undefined : Number(limit)
  const matlabWorkers = Number(workers)
  const validWorkers = /^\d+$/.test(workers) && Number.isSafeInteger(matlabWorkers) && matlabWorkers <= 32
  const validLimit = perCase === undefined || isValidPivBatchImageCount(perCase, pairing)
  const parsedChunk = Number(chunkInput)
  const needsChunkInput = runOptions.chunkMode === 'pairs' || runOptions.chunkMode === 'count'
  const maxChunkValue = runOptions.chunkMode === 'count' ? 500 : 50000
  const validChunk = !needsChunkInput || (/^\d+$/.test(chunkInput) && Number.isSafeInteger(parsedChunk) && parsedChunk >= 1 && parsedChunk <= maxChunkValue)
  const effectiveRunOptions: BatchRunOptions = {
    ...runOptions,
    chunkPairs: needsChunkInput && validChunk ? parsedChunk : 0,
    streamPreprocess: engine.pythonPreprocessing ? false : runOptions.streamPreprocess,
  }

  const planFor = (item: Condition) => planWorkbenchCase(mode, item, byReadiness.get(item.name), currentReadiness?.error)
  const casePlans = new Map(cases.map(item => [item.name, planFor(item)]))
  const casesByName = new Map(cases.map(item => [item.name, item]))
  const usable = (item: Condition) => Boolean(casePlans.get(item.name)?.stage)
  const selectedCases = [...selected].map(name => casesByName.get(name))
    .filter((item): item is Condition => item !== undefined && usable(item))
  function requestedImages(frames: number) {
    return pivBatchImageCount(frames, perCase, pairing)
  }
  const runnableCases = selectedCases.filter(item => {
    const job = jobsByName.get(item.name)
    return mode !== 'piv' || !item.dat || job?.status !== 'done' || job.images !== requestedImages(item.frames)
  })
  const pending = model.pendingJobs.filter(job => (job.mode ?? 'piv') === mode)
  const resumingQueue = selectedCases.length === 0 && pending.length > 0
  const planned = runnableCases.flatMap(({ name, frames, dat }) => {
    const plan = casePlans.get(name)
    return plan?.stage ? [{ ...plan, name, images: plan.stage === 'piv' ? requestedImages(frames) : 0, missingDat: dat === 0 }] : []
  })
  const runOrder = (resumingQueue ? pending : planned).map(item => item.name)
  const storedJob = ({ name, images }: { name: string; images: number }) => {
    const job = jobsByName.get(name)
    return job && job.stage !== 'tecplot' && isValidPivBatchImageCount(job.images, pairing) && job.images === images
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

  const previewFrames = monitoredCase ? requestedImages(monitoredCase.frames)
    : selectedCases[0] ? requestedImages(selectedCases[0].frames)
      : cases[0] ? requestedImages(cases[0].frames) : 0
  const continuityPreview = useMemo(
    () => previewFrames >= 2 ? computeChunkPlan(previewFrames, pairing, effectiveRunOptions.chunkMode, effectiveRunOptions.chunkPairs) : null,
    [previewFrames, pairing, effectiveRunOptions.chunkMode, effectiveRunOptions.chunkPairs],
  )
  const recommendedWorkers = resources
    ? (runOptions.performanceMode === 'eco' ? resources.recommendedWorkersEco
      : runOptions.performanceMode === 'fast' ? resources.recommendedWorkersFast
        : resources.recommendedWorkersNormal)
    : undefined
  const freeDiskGiB = resources ? resources.targetFreeDiskBytes / 1024 ** 3 : undefined
  const availRamGiB = resources ? resources.availableRamBytes / 1024 ** 3 : undefined
  const estimatedDatGiB = continuityPreview
    ? continuityPreview.pairs * (effectiveRunOptions.datFormat === 'compact5' ? 0.00067 : 0.002) : 0
  const diskTone = freeDiskGiB === undefined ? 'normal'
    : freeDiskGiB < Math.max(8, estimatedDatGiB * 1.4) ? 'danger'
      : freeDiskGiB < Math.max(25, estimatedDatGiB * 2.2) ? 'warn' : 'ok'
  const ramTone = availRamGiB === undefined ? 'normal'
    : availRamGiB < 2.2 ? 'danger' : availRamGiB < 4.5 ? 'warn' : 'ok'

  const metrics = [
    { label: '总工况', count: cases.length, icon: Layers3, status: '' },
    { label: '已完成', count: cases.filter(item => queueStatus(item) === 'done').length, icon: CircleCheck, status: 'done' },
    { label: '正在运行', count: Number(Boolean(running)), icon: CirclePlay, status: 'running' },
    { label: '异常', count: cases.filter(item => item.status === 'error' || jobsByName.get(item.name)?.status === 'error').length, icon: AlertTriangle, status: 'error' },
  ]
  const hint = !root ? '请先选择实验目录。' : model.pauseError || blocked || (mode !== 'piv' && currentReadiness?.error)
    || (mode !== 'tecplot' && model.recoveryError) || (model.recovering && mode !== 'tecplot' ? '正在扫描 MATLAB 断点…'
    : model.pausing ? '正在暂停，等待当前计算块安全落盘' : model.cancelling ? '当前工况完成后取消剩余队列'
      : needsWorkers && !validWorkers ? 'MATLAB 并行数须为 0 到 32 的整数。'
        : !validChunk ? (runOptions.chunkMode === 'count' ? '固定段数须为 1 到 500 之间的正整数。' : '每段图像对数须为 1 到 50,000 之间的正整数。')
        : invalidNewPivCount ? (pairing === 'pairwise' ? '独立配对模式下每工况图像数须为至少 2 张的偶数。' : '每工况图像数至少为 2 张。')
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
    <section className="piv-command-strip" aria-label="运行概况与性能挡位">
      <div className="piv-kpi-strip">
        {metrics.map(({ label, count, icon: Icon, status }) => <div className="piv-kpi-pill" key={label} data-status={status}>
          <Icon size={17} strokeWidth={1.8} aria-hidden="true" />
          <span>{label}</span>
          <strong>{count.toLocaleString()}</strong>
        </div>)}
      </div>
      {mode !== 'tecplot' && <div className="piv-tier-bar" aria-label="性能挡位">
        <div className="piv-tier-pills" role="radiogroup" aria-label="性能挡位">
          {performanceTiers.map(({ id, label, cap, hint: tierHint, icon: TierIcon }) => {
            const activeTier = runOptions.performanceMode === id
            return <button key={id} type="button" role="radio" aria-checked={activeTier}
              className="piv-tier-btn" data-tier={id} data-active={activeTier || undefined}
              title={tierHint} disabled={model.busy}
              onClick={() => updateRunOptions({ performanceMode: id })}>
              <TierIcon size={14} aria-hidden="true" />
              <span>{label}</span>
              <small>≤{cap}</small>
            </button>
          })}
        </div>
        {showWorkers && <button type="button" className="piv-tier-gear" aria-expanded={showAdvancedWorkers}
          title="自定义 MATLAB 进程上限" onClick={() => setShowAdvancedWorkers(prev => !prev)}>
          <Sliders size={14} aria-hidden="true" />
          <span>{matlabWorkers > 0 ? `上限 ${matlabWorkers}` : recommendedWorkers ? `实给 ${recommendedWorkers} 进程` : '按内存动态给'}</span>
        </button>}
      </div>}
    </section>

    <section className="panel piv-control-deck" aria-label="批处理引擎配置">
      <div className="piv-deck-row">
        <label className="piv-deck-field">
          <span>执行流程</span>
          <select aria-label="工作台执行流程" value={mode} disabled={queueLocked}
            onChange={event => changeMode(event.target.value as WorkbenchMode)}>
            {Object.entries(workbenchModes).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select>
        </label>

        {mode !== 'tecplot' && <>
          <label className="piv-deck-field piv-deck-narrow" title={pairing === 'pairwise' ? '留空取最大偶数' : '留空处理全部图像（支持奇数帧）'}>
            <span>图像数</span>
            <input type="number" min={2} step={pairing === 'pairwise' ? 2 : 1} value={limit} placeholder="全部"
              aria-label="每工况图像数" aria-invalid={!validLimit}
              onChange={event => setLimit(event.target.value)} disabled={queueLocked} />
          </label>

          <div className="piv-deck-field piv-deck-chunk">
            <span>分段策略（误差归尾段）</span>
            <div className="piv-chunk-inputs">
              <select aria-label="分段策略" value={runOptions.chunkMode} disabled={queueLocked}
                onChange={event => {
                  const next = event.target.value as ChunkMode
                  if (next === 'count' && (!/^\d+$/.test(chunkInput) || Number(chunkInput) > 500)) {
                    setChunkInput('10')
                    updateRunOptions({ chunkMode: next, chunkPairs: 10 })
                  } else if (next === 'pairs' && (!/^\d+$/.test(chunkInput) || Number(chunkInput) < 10)) {
                    setChunkInput('1000')
                    updateRunOptions({ chunkMode: next, chunkPairs: 1000 })
                  } else {
                    updateRunOptions({ chunkMode: next, chunkPairs: next === 'pairs' || next === 'count' ? (Number(chunkInput) || 1000) : 0 })
                  }
                }}>
                <option value="adaptive">自适应（推荐）</option>
                <option value="pairs">按每段对数</option>
                <option value="count">按固定段数</option>
                <option value="none">不分段</option>
              </select>
              {needsChunkInput && <input type="number" min={1} max={maxChunkValue} step={runOptions.chunkMode === 'count' ? 1 : 100}
                value={chunkInput} disabled={queueLocked}
                aria-label={runOptions.chunkMode === 'count' ? '固定分段数量' : '每段图像对数'} aria-invalid={!validChunk}
                placeholder={runOptions.chunkMode === 'count' ? '段数' : '对/段'}
                onChange={event => {
                  setChunkInput(event.target.value)
                  const v = Number(event.target.value)
                  if (/^\d+$/.test(event.target.value) && v >= 1 && v <= maxChunkValue) updateRunOptions({ chunkPairs: v })
                }} />}
            </div>
          </div>

          <div className="piv-deck-field">
            <span>DAT 格式</span>
            <div className="piv-segmented" role="radiogroup" aria-label="DAT 列数格式">
              {([['compact5', '5 列精简'], ['extended14', '14 列完整']] as const).map(([fmt, label]) => (
                <button key={fmt} type="button" role="radio" aria-checked={runOptions.datFormat === fmt}
                  disabled={queueLocked} data-active={runOptions.datFormat === fmt || undefined}
                  onClick={() => updateRunOptions({ datFormat: fmt as DatFormat })}>{label}</button>
              ))}
            </div>
          </div>

          {!engine.pythonPreprocessing && <label className="piv-deck-field">
            <span>预处理缓存</span>
            <select value={runOptions.streamPreprocess ? 'stream' : (reusePreprocessed ? 'reuse' : 'regenerate')} disabled={queueLocked}
              onChange={event => {
                const value = event.target.value
                if (value === 'stream') updateRunOptions({ streamPreprocess: true })
                else {
                  updateRunOptions({ streamPreprocess: false })
                  setReusePreprocessed(value === 'reuse')
                }
              }}>
              <option value="stream">流式零落盘（极速）</option>
              <option value="reuse">复用旧预处理图</option>
              <option value="regenerate">删旧图并保存</option>
            </select>
          </label>}

          {!engine.python && <label className="piv-deck-check" title="勾选：每段仅保存 1 份全部校核完毕的最终 Session（内部已含原始 FFT 与最终矢量）；不勾选：会额外再生成 1 份全量未校核的 01_fft_session.mat">
            <input type="checkbox" checked={runOptions.finalSessionOnly} disabled={queueLocked}
              onChange={event => updateRunOptions({ finalSessionOnly: event.target.checked })} />
            <span>仅存每段最终 Session</span>
          </label>}

          {showWorkers && showAdvancedWorkers && <label className="piv-deck-field piv-deck-narrow" title="0 跟随性能挡位自动按剩余内存分配；1 强制串行">
            <span>进程上限</span>
            <input type="number" min={0} max={32} step={1} value={workers} aria-label="MATLAB 并行数" aria-invalid={!validWorkers} disabled={model.busy}
              onChange={event => {
                const value = event.target.value
                setWorkers(value)
                if (/^\d+$/.test(value) && Number(value) <= 32) {
                  try { localStorage.setItem(workerPreference, value) } catch { /* ignore */ }
                }
              }} />
          </label>}
        </>}
      </div>

      {mode !== 'tecplot' && <div className="piv-radar-strip">
        <div className="piv-radar-continuity">
          <span className="piv-radar-tag">{engineName(readEngine.python)}</span>
          {continuityPreview ? <span>
            <strong>{previewFrames.toLocaleString()}</strong> 张 → <strong>{continuityPreview.pairs.toLocaleString()}</strong> 对
            {' · '}{formatChunkBreakdown(continuityPreview)}
            {!engine.python ? (effectiveRunOptions.finalSessionOnly
              ? ` · 保存 ${continuityPreview.chunkCount} 份最终 Session`
              : ` · 保存 ${continuityPreview.chunkCount} 份最终 + 1 份全量 FFT Session`) : ''}
          </span> : <span>选择实验目录后自动预览分段（自适应时余数归最后一段）与资源占用</span>}
        </div>
        {resources && <div className="piv-radar-health">
          <span className="piv-radar-chip" data-tone={ramTone} title="按当下空闲物理内存动态决定实际线程数">
            <Cpu size={13} aria-hidden="true" />
            可用内存 <b>{formatGiB(resources.availableRamBytes)}</b> / {formatGiB(resources.totalRamBytes)}
          </span>
          <span className="piv-radar-chip" data-tone={diskTone} title="目标实验所在磁盘当前可用空间">
            <HardDrive size={13} aria-hidden="true" />
            {resources.targetDrive} 剩 <b>{formatGiB(resources.targetFreeDiskBytes)}</b>
            {diskTone === 'danger' && '（空间偏紧）'}
          </span>
        </div>}
      </div>}
    </section>

    <CurrentFlow job={flowJob} name={flowJob?.name ?? inspectedName} background={background}
      mode={flowJob?.mode ?? mode} plan={flowJob && flowJob.name !== inspectedName ? casePlans.get(flowJob.name) : monitoredPlan}
      matlabVectors={!flowEngine.python} runOptions={effectiveRunOptions}
      cancelling={model.cancelling && !!running} pausing={model.pausing} />

    <div className="piv-run-layout">
      <Panel title="工况队列" icon={Layers3} className="piv-run-queue">
        <div className="piv-run-filters">
          <label><Search size={15} aria-hidden="true" /><input type="search" aria-label="搜索工况" value={search}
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
        settings={detailSettings} preprocessingPath={detailPath} engine={detailEngine} runOptions={effectiveRunOptions}
        images={validLimit && monitoredCase ? requestedImages(monitoredCase.frames) : undefined}
        toolchainIssue={toolchain.checking || monitoredPlan?.stage === 'tecplot' ? undefined : engineIssue(detailEngine)}
        inputIssue={!inspectedJob ? monitoredPlan && !monitoredPlan.stage ? monitoredPlan.reason
          : monitoredPlan?.stage === 'piv' ? preprocessing.configurationError || (!validLimit ? '请检查每工况图像数' : undefined)
            : undefined : undefined} />
    </div>

    <div className="actions piv-run-actions">
      <div className="row">
        <button type="button" className="button primary" disabled={!root || Boolean(blocked) || queueLocked
          || (mode !== 'tecplot' && model.recovering) || needsWorkers && !validWorkers || !validChunk
          || (!resumingQueue && planned.length === 0)
          || invalidNewPivCount || (needsSettings && (Boolean(preprocessing.configurationError) || loadingConfiguration || preprocessing.saving))}
          onClick={() => {
            setFocus('')
            if (resumingQueue) void model.resume(matlabWorkers, mode, effectiveRunOptions.performanceMode)
            else void model.run(planned, mode, settings, engine, matlabWorkers, effectiveRunOptions,
              preprocessing.configuration?.path,
              engine.pythonPreprocessing || effectiveRunOptions.streamPreprocess ? undefined : reusePreprocessed)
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
      <p>将永久删除 <strong>{resetCase.name}</strong> 由本软件生成的断点、运行缓存、日志、分段 Session 和 Tecplot DAT。</p>
      <p className="case-dialog-root">原图目录始终只读不受影响。下次将按当前参数重新计算。</p>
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
