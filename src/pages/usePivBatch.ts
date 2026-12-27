import { useEffect, useRef, useState } from 'react'
import {
  analyzeImages, defaultBatchRunOptions, pausePivBatch, recoverMatlabBatches, resetPivCase, supportsCheckpoint,
  type AnalysisPhase, type AnalysisProgress, type AnalysisResult, type BatchConfiguration, type BatchRunOptions,
  type ChunkSessionInfo, type PivEngine, type SessionFiles,
} from '../plugins/python-piv-preview'
import type { Trial } from './CalculationCanvas'
import { samplePhaseTiming, type PhaseTiming } from './pivBatchEta'
import type { Preprocessing } from './usePivlab'
import { isValidPivBatchImageCount, type WorkbenchMode, type WorkbenchStage } from './workbenchPlan'
import { inspectWorkbenchCases, renderTecplotCase, type TecplotDetails, type TecplotProgress, type TecplotRanges, type TecplotResult } from './workbenchTecplot'

export const phaseLabels = {
  read: '读取序列', background: '全局背景', preprocess: '图像预处理', analysis: '流式 FFT', fftSession: 'FFT Session',
  velocityValidation: '速度校核', imageValidation: '图像校核', session: '最终 Session', export: '并行导出 DAT',
} satisfies Record<AnalysisPhase, string>
export const phases = Object.keys(phaseLabels) as AnalysisPhase[]
type PhaseProgress = Pick<AnalysisProgress, 'completed' | 'total' | 'skipped'>

export function stepPercent(step?: PhaseProgress) {
  return step && step.total > 0 ? Math.floor(100 * Math.min(step.completed, step.total) / step.total) : 0
}

export interface ActiveChunkState {
  chunkIndex: number
  chunkCount: number
  pairStart: number
  pairEnd: number
  frameStart: number
  frameEnd: number
  phase: AnalysisPhase
}

export const jobLabels = { waiting: '等待中', running: '运行中', paused: '已暂停', done: '已完成', error: '失败', cancelled: '已取消' }
type Input = { name: string; images: number }
type RunInput = Input & { stage: WorkbenchStage; datPath?: string; datCount?: number; missingDat?: boolean }
export type BatchJob = Input & {
  id: string
  engine: PivEngine
  status: keyof typeof jobLabels
  started?: number
  elapsed?: number
  steps: Partial<Record<AnalysisPhase, PhaseProgress>>
  phaseTiming?: Partial<Record<AnalysisPhase, PhaseTiming>>
  activePhase?: AnalysisPhase
  activeChunk?: ActiveChunkState
  mode?: WorkbenchMode
  stage?: WorkbenchStage
  datPath?: string
  datCount?: number
  tecplotProgress?: TecplotProgress
  tecplotTiming?: PhaseTiming
  tecplotDetails?: TecplotDetails
  tecplotRanges?: TecplotRanges
  tecplot?: TecplotResult
  preview?: Trial
  result?: Omit<AnalysisResult, 'format'> & { format?: AnalysisResult['format'] }
  sessions?: SessionFiles
  configuration?: BatchConfiguration
  preprocessing: Preprocessing
  preprocessingPath?: string
  reusePreprocessed?: boolean
  runOptions?: BatchRunOptions
  recovered?: boolean
  error?: string
  log: string[]
}

function timestamped(message: string) {
  const timestamp = new Date().toLocaleString('sv-SE', { hour12: false })
  return message.split(/\r?\n/).filter(Boolean).map(line => `[${timestamp}] ${line}`)
}

function mergeChunkSession(existing: ChunkSessionInfo[] | undefined, entry: ChunkSessionInfo): ChunkSessionInfo[] {
  const list = (existing ?? []).filter(item => item.chunkIndex !== entry.chunkIndex)
  list.push(entry)
  list.sort((a, b) => a.chunkIndex - b.chunkIndex)
  return list
}

function recordProgress(job: BatchJob, progress: AnalysisProgress, receivedAt?: number): BatchJob {
  const { phase, completed, total, skipped, outputPath, chunkIndex, chunkCount, pairStart, pairEnd, frameStart, frameEnd } = progress
  if (!Object.hasOwn(phaseLabels, phase)) return job
  // In chunked mode, phases cycle cleanly across chunks (analysis -> validation -> session -> next chunk).
  const activePhase = !skipped ? phase : job.activePhase
  const activeChunk = chunkIndex && chunkCount && pairStart && pairEnd && frameStart && frameEnd
    ? { chunkIndex, chunkCount, pairStart, pairEnd, frameStart, frameEnd, phase }
    : job.activeChunk

  let sessions = job.sessions
  let addedSession = false
  if (outputPath) {
    if (phase === 'fftSession' && sessions?.fft !== outputPath) {
      sessions = { ...sessions, fft: outputPath }
      addedSession = true
    } else if (phase === 'session') {
      if (chunkIndex && chunkCount && chunkCount > 1 && pairStart && pairEnd && frameStart && frameEnd) {
        const prev = sessions?.chunks?.find(item => item.chunkIndex === chunkIndex)
        if (prev?.path !== outputPath) {
          sessions = {
            ...sessions,
            chunks: mergeChunkSession(sessions?.chunks, { chunkIndex, pairStart, pairEnd, frameStart, frameEnd, path: outputPath }),
          }
          addedSession = true
        }
      } else if (sessions?.imageValidation !== outputPath) {
        sessions = { ...sessions, imageValidation: outputPath }
        addedSession = true
      }
    }
  }

  const step = job.steps[phase]
  const finished = total > 0 && completed >= total
  const wasFinished = step && step.total > 0 && step.completed >= step.total
  const chunkTag = chunkIndex && chunkCount && chunkCount > 1 ? ` [段 ${chunkIndex}/${chunkCount}]` : ''
  const message = addedSession ? `${phaseLabels[phase]}${chunkTag}：${outputPath}`
    : skipped && !step ? `${phaseLabels[phase]}（跳过）`
      : !skipped && finished && !wasFinished ? `${phaseLabels[phase]}（完成）`
        : !skipped && activePhase === phase && !step ? `${phaseLabels[phase]}（开始）` : undefined
  return {
    ...job, activePhase, activeChunk,
    steps: { ...job.steps, [phase]: { completed, total, skipped } },
    phaseTiming: receivedAt === undefined ? job.phaseTiming : {
      ...job.phaseTiming, [phase]: samplePhaseTiming(job.phaseTiming?.[phase], { completed, total, skipped }, receivedAt),
    },
    sessions,
    log: message ? [...job.log, ...timestamped(message)] : job.log,
  }
}

type ExperimentJobs = { jobs: BatchJob[]; queue: string[] }
type History = Record<string, ExperimentJobs>
type LegacyExecution = Pick<BatchJob, 'engine' | 'preprocessing' | 'preprocessingPath'> & { jobs: BatchJob[] }
const emptyHistory: ExperimentJobs = { jobs: [], queue: [] }
const storageKey = 'jasmine-white.piv-batch.v2'
const newRunId = () => crypto.randomUUID().replaceAll('-', '')

function queueJobs({ jobs, queue }: ExperimentJobs) {
  const byId = new Map(jobs.map(job => [job.id, job]))
  return queue.map(id => byId.get(id)).filter((job): job is BatchJob => !!job && (job.status === 'waiting' || job.status === 'paused'))
}

function sameRunOptions(a?: BatchRunOptions, b?: BatchRunOptions) {
  const left = a ?? defaultBatchRunOptions
  const right = b ?? defaultBatchRunOptions
  return (left.chunkMode ?? 'pairs') === (right.chunkMode ?? 'pairs')
    && left.chunkPairs === right.chunkPairs
    && left.datFormat === right.datFormat
    && left.streamPreprocess === right.streamPreprocess
    && left.finalSessionOnly === right.finalSessionOnly
}

function restoreJob(job: BatchJob): BatchJob {
  const interrupted = job.status === 'running'
  const pairing = job.preprocessing?.pairing ?? 'adjacent'
  const invalidImages = job.stage !== 'tecplot' && !isValidPivBatchImageCount(job.images, pairing)
    && ['waiting', 'paused', 'running', 'error'].includes(job.status)
  const saved = job.stage === 'tecplot' || supportsCheckpoint(job.engine)
  const error = invalidImages ? '原任务图像数无效（独立配对须为偶数），请重新勾选工况开始新任务。'
    : interrupted && job.stage === 'tecplot' ? '上次出图中断，可从 Tecplot 重新开始。'
    : interrupted && !saved ? '上次运行已中断，此引擎组合需要重新运行本工况。' : job.error
  return {
    ...job, error,
    status: invalidImages ? 'error' : interrupted ? saved ? 'paused' : 'error' : job.status,
    started: interrupted ? undefined : job.started,
    phaseTiming: undefined,
    tecplotTiming: undefined,
    activePhase: job.activePhase && Object.hasOwn(phaseLabels, job.activePhase) ? job.activePhase : undefined,
    steps: Object.fromEntries(Object.entries(job.steps ?? {}).filter(([phase]) => Object.hasOwn(phaseLabels, phase))),
  }
}

function restore(): History {
  try {
    const stored = localStorage.getItem(storageKey)
    if (stored) {
      const saved = JSON.parse(stored) as History
      return Object.fromEntries(Object.entries(saved).filter(([, entry]) => Array.isArray(entry?.jobs) && Array.isArray(entry.queue))
        .map(([root, entry]) => [root, { jobs: entry.jobs.filter(job => job?.engine && job.preprocessing).map(restoreJob), queue: entry.queue }]))
    }
    const legacy = JSON.parse(localStorage.getItem('jasmine-white.piv-batch.v1') ?? '{}') as Record<string, LegacyExecution>
    return Object.fromEntries(Object.entries(legacy).filter(([, entry]) => entry?.engine && entry.preprocessing && Array.isArray(entry.jobs))
      .map(([root, entry]) => {
        const jobs = entry.jobs.map(job => restoreJob({ ...job, engine: entry.engine,
          preprocessing: job.preprocessing ?? entry.preprocessing, preprocessingPath: entry.preprocessingPath }))
        return [root, { jobs, queue: jobs.filter(job => job.status === 'waiting' || job.status === 'paused').map(job => job.id) }]
      }))
  } catch { return {} }
}

function persist(history: History) {
  try {
    const saved = Object.fromEntries(Object.entries(history)
      .map(([root, entry]) => [root, { ...entry, jobs: entry.jobs.map(job => ({ ...job, preview: undefined, phaseTiming: undefined, tecplotTiming: undefined, log: job.log.slice(-200) })) }]))
    localStorage.setItem(storageKey, JSON.stringify(saved))
  } catch { /* The per-case checkpoint remains on disk. */ }
}

export function usePivBatch(root: string, refreshPublished: (root: string) => Promise<void>) {
  const [history, setHistory] = useState(restore)
  const stored = useRef(history)
  const [busy, setBusy] = useState(false)
  const [now, setNow] = useState(0)
  const [cancelling, setCancelling] = useState(false)
  const [pausing, setPausing] = useState(false)
  const [pauseError, setPauseError] = useState('')
  const [resetting, setResetting] = useState(false)
  const resettingRef = useRef(false)
  const [scan, setScan] = useState({ root: '', error: '' })
  const running = useRef(false)
  const cancel = useRef(false)
  const pause = useRef(false)
  const current = useRef<BatchJob | undefined>(undefined)

  useEffect(() => {
    if (!root || busy || resetting) return
    let disposed = false
    void recoverMatlabBatches(root).then(batches => {
      if (disposed || running.current || resettingRef.current) return
      if (batches.length) {
        const known = stored.current[root] ?? emptyHistory
        const jobs = [...known.jobs]
        const queue = [...known.queue]
        for (const batch of batches) {
          const { name, id, images, preprocessing, reusePreprocessed, paused, progress, error } = batch
          const index = jobs.findIndex(job => job.name === name)
          const existing = jobs[index]
          if (existing && (existing.stage === 'tecplot' || existing.id !== id
            || !['error', 'paused', 'running'].includes(existing.status))) continue
          const message = paused ? '已从磁盘恢复暂停断点。' : '上次 MATLAB 任务未完成，已从磁盘恢复断点。'
          const recoveredOptions: BatchRunOptions = {
            performanceMode: batch.performanceMode ?? defaultBatchRunOptions.performanceMode,
            chunkMode: batch.chunkMode ?? (batch.chunkPairs ? 'pairs' : 'none'),
            chunkPairs: batch.chunkPairs ?? 0,
            datFormat: batch.datFormat ?? 'extended14',
            streamPreprocess: batch.streamPreprocess ?? false,
            finalSessionOnly: batch.finalSessionOnly ?? false,
          }
          const initial: BatchJob = existing ?? {
            name, id, images, preprocessing, reusePreprocessed: reusePreprocessed ?? undefined,
            runOptions: recoveredOptions,
            recovered: true, engine: { python: false, pythonPreprocessing: false },
            status: paused ? 'paused' : 'error', error: paused ? undefined : error ?? message, steps: {},
            log: timestamped(error ? `${message}\n${error}` : message),
          }
          const resumed = progress.reduce((job, step) => {
            const previous = job.steps[step.phase]
            return !previous || previous.completed <= step.completed ? recordProgress(job, step) : job
          }, initial)
          const job = restoreJob({ ...resumed, elapsed: Math.max(initial.elapsed ?? 0, ...progress.map(step => step.elapsedSeconds)) })
          if (existing) jobs[index] = job
          else {
            jobs.push(job)
            if (job.status === 'paused') queue.push(id)
          }
        }
        const updated = { ...stored.current, [root]: { jobs, queue } }
        stored.current = updated
        setHistory(updated)
        persist(updated)
      }
      setScan({ root, error: '' })
    }).catch(error => {
      if (!disposed) setScan({ root, error: `无法扫描 MATLAB 断点：${String(error)}` })
    })
    return () => { disposed = true }
  }, [root, busy, resetting])

  useEffect(() => {
    if (!busy) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [busy])

  function save(key: string, change: (previous: ExperimentJobs) => ExperimentJobs, durable = false) {
    const updated = { ...stored.current, [key]: change(stored.current[key] ?? emptyHistory) }
    stored.current = updated
    setHistory(updated)
    if (durable) persist(updated)
  }

  async function execute(root: string, jobs: BatchJob[], matlabWorkers: number, livePerformanceMode?: BatchRunOptions['performanceMode']) {
    if (running.current || resettingRef.current || !jobs.length) return
    running.current = true
    cancel.current = false
    pause.current = false
    setCancelling(false)
    setPausing(false)
    setPauseError('')
    setBusy(true)
    let exported = false
    function update(id: string, change: (job: BatchJob) => BatchJob, durable = false) {
      save(root, previous => ({ ...previous, jobs: previous.jobs.map(job => job.id === id ? change(job) : job) }), durable)
    }
    try {
      for (const job of jobs) {
        if (cancel.current || pause.current) break
        const { name, images, id, engine, preprocessing } = job
        const effectiveOptions: BatchRunOptions = {
          ...(job.runOptions ?? defaultBatchRunOptions),
          ...(livePerformanceMode ? { performanceMode: livePerformanceMode } : {}),
        }
        const started = Date.now()
        setNow(started)
        current.current = job
        update(id, previous => ({
          ...previous, started, status: 'running', error: undefined, phaseTiming: undefined,
          runOptions: effectiveOptions,
          log: [...previous.log, ...timestamped(job.stage === 'tecplot' ? '进入 Tecplot 出图阶段'
            : job.status === 'waiting' ? images.toLocaleString() + ' 张图像' : '从已保存进度继续计算')],
        }), true)
        const elapsed = () => (job.elapsed ?? 0) + (Date.now() - started) / 1000
        async function runTecplot(datPath: string, datCount: number) {
          current.current = { ...job, stage: 'tecplot', datPath, datCount }
          update(id, previous => ({ ...previous, stage: 'tecplot', datPath, datCount,
            tecplotDetails: undefined, tecplotProgress: undefined, tecplotTiming: undefined, tecplotRanges: undefined }), true)
          const [readiness] = await inspectWorkbenchCases(root, [name])
          if (readiness?.tecplotSeedIssue) {
            const message = readiness.tecplotSeedIssue
            update(id, previous => ({ ...previous, started: undefined, status: 'paused', elapsed: elapsed(),
              tecplotProgress: { phase: 'awaitSeeds', completed: 0, total: datCount, message },
              log: [...previous.log, ...timestamped(message)] }), true)
            return
          }
          const result = await renderTecplotCase(root, name, datPath, ({ details, ranges, ...progress }) => {
            const receivedAt = Date.now()
            update(id, previous => ({ ...previous, tecplotProgress: progress,
              tecplotTiming: progress.phase === 'render' ? samplePhaseTiming(previous.tecplotTiming, progress, receivedAt) : undefined,
              tecplotDetails: details ?? previous.tecplotDetails,
              tecplotRanges: ranges ?? previous.tecplotRanges,
              log: progress.message ? [...previous.log, ...timestamped(progress.message)] : previous.log,
            }), Boolean(details || ranges))
          })
          exported = true
          update(id, previous => ({ ...previous, started: undefined, status: 'done',
            tecplot: result, elapsed: elapsed(),
            log: [...previous.log, ...timestamped(`Tecplot 已导出 ${result.files.toLocaleString()} 个文件`)] }), true)
        }
        try {
          if (job.stage === 'tecplot') {
            if (!job.datPath) throw new Error('缺少可供 Tecplot 使用的 DAT 目录。')
            await runTecplot(job.datPath, job.datCount ?? 0)
            continue
          }
          const result = await analyzeImages(
            engine, root, name, images, preprocessing, id, matlabWorkers, job.reusePreprocessed, effectiveOptions,
            progress => {
              update(id, previous => {
                if (previous.status !== 'running') return previous
                if (progress.phase === 'configuration') return { ...previous, configuration: progress.configuration }
                if (progress.phase === 'notice') return { ...previous, log: [...previous.log, ...timestamped(progress.message)] }
                if (progress.phase === 'sample') {
                  const preview = progress.preview
                  const configuration = previous.configuration
                  if (!preview || !configuration || configuration.geometry?.source !== 'native') {
                    return { ...previous, preview: preview ?? previous.preview }
                  }
                  const [x, y, width, height] = preview.roi
                  return { ...previous, preview, configuration: { ...configuration, geometry: {
                    ...configuration.geometry,
                    rect: preview.roi.length === 4 ? [x, y, width, height] : null,
                    maskPresent: preview.masks.length > 0,
                  } } }
                }
                return recordProgress(previous, progress, performance.now())
              }, 'outputPath' in progress && Boolean(progress.outputPath) || progress.phase === 'notice')
            },
          )
          if ('paused' in result) {
            pause.current = true
            update(id, previous => ({ ...previous, started: undefined, status: 'paused', elapsed: elapsed(),
              log: [...previous.log, ...timestamped('已保存断点')] }), true)
          } else {
            exported = true
            update(id, previous => ({ ...previous, result, sessions: result.sessions ?? previous.sessions,
              log: [...previous.log, ...timestamped('已导出 ' + result.pairs.toLocaleString() + ' 个 Tecplot DAT 文件')] }), true)
            if (job.mode === 'chain') {
              if (pause.current) {
                update(id, previous => ({ ...previous, started: undefined, status: 'paused', elapsed: elapsed(),
                  stage: 'tecplot', datPath: result.path, datCount: result.pairs }), true)
              } else {
                await runTecplot(result.path, result.pairs)
              }
            } else {
              update(id, previous => ({ ...previous, started: undefined, status: 'done', elapsed: elapsed() }), true)
            }
          }
        } catch (failure) {
          const error = String(failure)
          update(id, previous => {
            const awaitSeeds = previous.stage === 'tecplot' && error.includes('网格、单位或校准已变更，请重新预览并确认流线起点')
            return { ...previous, started: undefined, status: awaitSeeds ? 'paused' : 'error',
              error: awaitSeeds ? undefined : error, elapsed: elapsed(), log: [...previous.log, ...timestamped(error)],
              tecplotProgress: awaitSeeds ? { phase: 'awaitSeeds', completed: 0, total: previous.datCount ?? 0,
                message: '正式 DAT 的网格、单位或校准已变化。请在参数配置 → Tecplot 重新确认起点后继续。' }
                : previous.tecplotProgress }
          }, true)
        } finally { current.current = undefined }
      }
    } finally {
      if (cancel.current) {
        const activeIds = new Set(jobs.map(job => job.id))
        save(root, previous => ({ queue: previous.queue.filter(id => !activeIds.has(id)), jobs: previous.jobs.map(job =>
          activeIds.has(job.id) && job.status === 'waiting' ? { ...job, status: 'cancelled' } : job) }), true)
      }
      current.current = undefined
      running.current = false
      setBusy(false)
      setCancelling(false)
      setPausing(false)
      if (exported) void refreshPublished(root)
    }
  }

  function run(cases: RunInput[], mode: WorkbenchMode, preprocessing: Preprocessing, engine: PivEngine, matlabWorkers: number,
    runOptions: BatchRunOptions, preprocessingPath?: string, reusePreprocessed?: boolean) {
    if (!root || running.current || resettingRef.current || !cases.length) return
    const known = new Map(stored.current[root]?.jobs.map(job => [job.name, job]))
    const jobs = cases.flatMap<BatchJob>(({ missingDat, ...item }) => {
      const previous = known.get(item.name)
      const regenerate = previous?.status === 'error' && reusePreprocessed === false && previous.reusePreprocessed === true
        && previous.error?.includes('无法复用 MATLAB 预处理图片')
      if (previous?.status === 'running') return []
      if (item.stage === 'tecplot' && previous?.mode === mode && previous.status === 'paused'
        && previous.stage === 'tecplot' && previous.datPath && previous.tecplotProgress?.phase === 'awaitSeeds') {
        return [previous]
      }
      if (item.stage === 'piv' && previous && !regenerate && previous.stage !== 'tecplot'
        && isValidPivBatchImageCount(previous.images, preprocessing.pairing)
        && previous.images === item.images && sameRunOptions(previous.runOptions, runOptions)) {
        if (previous?.status === 'done' && mode === 'piv' && !missingDat) return []
        if (previous?.status === 'waiting' || previous?.status === 'paused') {
          return [{ ...previous, mode, stage: 'piv', runOptions: { ...previous.runOptions, ...runOptions } }]
        }
        if (previous?.status === 'error') {
          if (supportsCheckpoint(previous.engine)) return [{ ...previous, mode, stage: 'piv', runOptions: { ...previous.runOptions, ...runOptions } }]
          return [{ ...item, mode, images: previous.images, engine: previous.engine, preprocessing: previous.preprocessing,
            preprocessingPath: previous.preprocessingPath, reusePreprocessed: previous.reusePreprocessed, runOptions,
            id: newRunId(), status: 'waiting', steps: {}, log: [] }]
        }
      }
      const priorResult = item.stage === 'tecplot' && item.datPath === previous?.result?.path ? previous?.result : undefined
      return [{ ...item, mode, engine, preprocessing, preprocessingPath, reusePreprocessed, runOptions, id: newRunId(), result: priorResult,
        status: 'waiting', steps: {}, log: [] }]
    })
    if (!jobs.length) return
    const names = new Set(jobs.map(job => job.name))
    save(root, previous => ({
      jobs: [...previous.jobs.filter(job => !names.has(job.name)), ...jobs],
      queue: [...jobs.map(job => job.id), ...queueJobs(previous).filter(job => !names.has(job.name)).map(job => job.id)],
    }), true)
    return execute(root, jobs, matlabWorkers, runOptions.performanceMode)
  }

  async function pauseCurrent() {
    const active = current.current
    if (!active || active.stage === 'tecplot' || !supportsCheckpoint(active.engine) || pause.current) return
    pause.current = true
    setPauseError('')
    setPausing(true)
    try {
      await pausePivBatch(active.id)
    } catch (error) {
      if (current.current?.id !== active.id) return
      setPauseError(String(error))
      pause.current = false
      setPausing(false)
    }
  }

  function resume(matlabWorkers: number, mode: WorkbenchMode, performanceMode?: BatchRunOptions['performanceMode']) {
    return execute(root, queueJobs(stored.current[root] ?? emptyHistory).filter(job => (job.mode ?? 'piv') === mode), matlabWorkers, performanceMode)
  }

  function swapPending(mode: WorkbenchMode, name: string, other: string) {
    if (!root || running.current || resettingRef.current) return
    const pending = queueJobs(stored.current[root] ?? emptyHistory).filter(job => (job.mode ?? 'piv') === mode)
    const first = pending.find(job => job.name === name)?.id
    const second = pending.find(job => job.name === other)?.id
    if (!first || !second || first === second) return
    save(root, previous => ({ ...previous, queue: previous.queue.map(id => id === first ? second : id === second ? first : id) }), true)
  }

  async function reset(name: string) {
    if (!root || running.current || resettingRef.current) return
    resettingRef.current = true
    setResetting(true)
    try {
      await resetPivCase(root, name)
      save(root, previous => ({
        queue: previous.queue.filter(id => !previous.jobs.some(job => job.id === id && job.name === name)),
        jobs: previous.jobs.filter(job => job.name !== name),
      }), true)
      void refreshPublished(root)
    } finally {
      resettingRef.current = false
      setResetting(false)
    }
  }

  function cancelRemaining() {
    if (resettingRef.current) return
    if (running.current) {
      cancel.current = true
      setCancelling(true)
    } else if (!running.current && stored.current[root]) {
      save(root, previous => ({ queue: [], jobs: previous.jobs.map(job =>
        previous.queue.includes(job.id) && (job.status === 'paused' || job.status === 'waiting') ? { ...job, status: 'cancelled' } : job) }), true)
    }
  }

  const records = history[root] ?? emptyHistory
  return { jobs: records.jobs, pendingJobs: queueJobs(records), busy, now, run, pauseCurrent, pausing, pauseError, resume, swapPending, reset, resetting, cancelling, cancelRemaining,
    jobsForRoot: (path: string) => (history[path] ?? emptyHistory).jobs,
    recovering: Boolean(root && scan.root !== root), recoveryError: scan.root === root ? scan.error : '' }
}

export type PivBatchModel = ReturnType<typeof usePivBatch>
