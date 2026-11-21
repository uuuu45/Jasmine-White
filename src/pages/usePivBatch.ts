import { useEffect, useRef, useState } from 'react'
import { analyzeImages, pausePivBatch, supportsCheckpoint, type AnalysisPhase, type AnalysisProgress, type BatchConfiguration, type AnalysisResult, type PivEngine } from '../plugins/python-piv-preview'
import type { Trial } from './CalculationCanvas'
import type { Preprocessing } from './usePivlab'

export const phaseLabels = {
  read: '读取序列', background: '计算背景', preprocess: '图像预处理', analysis: 'PIV 矢量计算', fftSession: '保存 FFT Session',
  velocityValidation: '速度校核与插补', imageValidation: '图像校核', session: '保存图像校核 Session', export: '导出 Tecplot DAT',
} satisfies Record<AnalysisPhase, string>
export const phases = Object.keys(phaseLabels) as AnalysisPhase[]
type PhaseProgress = Pick<AnalysisProgress, 'completed' | 'total' | 'skipped'>

export function stepPercent(step?: PhaseProgress) {
  return step && step.total > 0 ? Math.floor(100 * Math.min(step.completed, step.total) / step.total) : 0
}

export const jobLabels = { waiting: '等待中', running: '运行中', paused: '已暂停', done: '已完成', error: '失败', cancelled: '已取消' }
type Input = { name: string; images: number }
export type BatchJob = Input & {
  id: string
  status: keyof typeof jobLabels
  started?: number
  elapsed?: number
  steps: Partial<Record<AnalysisPhase, PhaseProgress>>
  activePhase?: AnalysisPhase
  preview?: Trial
  result?: Omit<AnalysisResult, 'format'> & { format?: AnalysisResult['format'] }
  configuration?: BatchConfiguration
  error?: string
  log: string[]
}

function recordProgress(job: BatchJob, { phase, completed, total, skipped }: AnalysisProgress): BatchJob {
  if (!Object.hasOwn(phaseLabels, phase)) return job
  // A resumed run can report earlier stages whose outputs are already on disk.
  const activePhase = !skipped && (!job.activePhase || phases.indexOf(phase) >= phases.indexOf(job.activePhase))
    ? phase : job.activePhase
  const label = phaseLabels[phase]
  return {
    ...job, activePhase,
    steps: { ...job.steps, [phase]: { completed, total, skipped } },
    log: !skipped && activePhase === phase && !job.log.includes(label) ? [...job.log, label] : job.log,
  }
}

type Execution = { root: string; engine: PivEngine; preprocessing: Preprocessing; preprocessingPath?: string; jobs: BatchJob[] }
type History = Record<string, Execution>
const storageKey = 'jasmine-white.piv-batch.v1'

function restore(): History {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) ?? '{}') as History
    return Object.fromEntries(Object.entries(saved).filter(([, execution]) => execution?.engine && supportsCheckpoint(execution.engine)
      && execution.preprocessing && Array.isArray(execution.jobs)).map(([root, execution]) => [root, {
        ...execution, jobs: execution.jobs.map(job => ({
          ...job,
          status: job.status === 'running' ? 'paused' : job.status,
          started: job.status === 'running' ? undefined : job.started,
          activePhase: job.activePhase && Object.hasOwn(phaseLabels, job.activePhase) ? job.activePhase : undefined,
          steps: Object.fromEntries(Object.entries(job.steps ?? {}).filter(([phase]) => Object.hasOwn(phaseLabels, phase))),
        })),
      }]))
  } catch { return {} }
}

function persist(history: History) {
  try {
    const saved = Object.fromEntries(Object.entries(history).filter(([, run]) => supportsCheckpoint(run.engine)
      && run.jobs.some(job => ['waiting', 'running', 'paused'].includes(job.status)))
      .map(([root, run]) => [root, { ...run, jobs: run.jobs.map(job => ({ ...job, preview: undefined })) }]))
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
  const running = useRef(false)
  const cancel = useRef(false)
  const pause = useRef(false)
  const current = useRef<BatchJob | undefined>(undefined)

  useEffect(() => {
    if (!busy) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [busy])

  function save(key: string, change: (previous?: Execution) => Execution, durable = false) {
    const updated = { ...stored.current, [key]: change(stored.current[key]) }
    stored.current = updated
    setHistory(updated)
    if (durable) persist(updated)
  }

  async function execute(execution: Execution) {
    if (running.current) return
    running.current = true
    cancel.current = false
    pause.current = false
    setCancelling(false)
    setPausing(false)
    setPauseError('')
    setBusy(true)
    const { root, engine, preprocessing } = execution
    let exported = false
    save(root, () => execution, true)
    function update(name: string, change: (job: BatchJob) => BatchJob, durable = false) {
      save(root, previous => {
        const run = previous ?? execution
        return { ...run, jobs: run.jobs.map(job => job.name === name ? change(job) : job) }
      }, durable)
    }
    try {
      for (const job of execution.jobs) {
        if (cancel.current || pause.current) break
        if (job.status !== 'waiting' && job.status !== 'paused') continue
        const { name, images, id } = job
        const started = Date.now()
        setNow(started)
        current.current = job
        update(name, previous => ({ ...previous, started, status: 'running', error: undefined,
          log: [...previous.log, job.status === 'paused' ? '继续计算' : images.toLocaleString() + ' 张图像'] }), true)
        const elapsed = () => (job.elapsed ?? 0) + (Date.now() - started) / 1000
        try {
          const result = await analyzeImages(engine, root, name, images, preprocessing, id, progress => {
            update(name, previous => {
              if (previous.status !== 'running') return previous
              if (progress.phase === 'configuration') return { ...previous, configuration: progress.configuration }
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
              return recordProgress(previous, progress)
            })
          })
          if ('paused' in result) {
            pause.current = true
            update(name, previous => ({ ...previous, started: undefined, status: 'paused', elapsed: elapsed(),
              log: [...previous.log, '已保存断点'] }), true)
          } else {
            exported = true
            update(name, previous => ({ ...previous, started: undefined, status: 'done', result, elapsed: elapsed(),
              log: [...previous.log, '已导出 ' + result.pairs.toLocaleString() + ' 个 Tecplot DAT 文件'] }), true)
          }
        } catch (failure) {
          const error = String(failure)
          const recoverable = supportsCheckpoint(engine) && (job.status === 'paused' || pause.current)
          if (recoverable) pause.current = true
          update(name, previous => ({ ...previous, started: undefined, status: recoverable ? 'paused' : 'error',
            error, elapsed: elapsed(), log: [...previous.log, error] }), true)
        }
        current.current = undefined
      }
    } finally {
      if (cancel.current) {
        save(root, previous => {
          const run = previous ?? execution
          return { ...run, jobs: run.jobs.map(job => job.status === 'waiting' ? { ...job, status: 'cancelled' } : job) }
        }, true)
      }
      current.current = undefined
      running.current = false
      setBusy(false)
      setCancelling(false)
      setPausing(false)
      if (exported) void refreshPublished(root)
    }
  }

  function run(cases: Input[], preprocessing: Preprocessing, engine: PivEngine, preprocessingPath?: string) {
    if (!root || !cases.length) return
    return execute({ root, engine, preprocessing, preprocessingPath, jobs: cases.map(item => ({
      ...item, id: crypto.randomUUID().replaceAll('-', ''), status: 'waiting', steps: {}, log: [],
    })) })
  }

  async function pauseCurrent() {
    const active = current.current
    if (!active || pause.current) return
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

  function resume() {
    const execution = stored.current[root]
    if (execution && supportsCheckpoint(execution.engine)) return execute(execution)
  }

  function cancelRemaining() {
    if (running.current) {
      cancel.current = true
      setCancelling(true)
    } else if (stored.current[root]) {
      save(root, previous => ({ ...previous!, jobs: previous!.jobs.map(job =>
        job.status === 'paused' || job.status === 'waiting' ? { ...job, status: 'cancelled' } : job) }), true)
    }
  }

  return { execution: history[root], busy, now, run, pauseCurrent, pausing, pauseError, resume, cancelling, cancelRemaining }
}

export type PivBatchModel = ReturnType<typeof usePivBatch>
