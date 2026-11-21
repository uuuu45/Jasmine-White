import { useEffect, useState } from 'react'
import { Activity, AlertTriangle, ArrowRight, ChartNoAxesColumn, Check, ChevronDown, Circle, CircleCheck, CirclePlay, Folder, Image, Info, Layers3, Pause, Play, Search, XCircle } from 'lucide-react'
import { Empty, Panel, Tabs } from '../components'
import { BatchTaskDetails } from './BatchTaskDetails'
import { inspectBatchConfiguration, supportsCheckpoint, type BatchConfiguration, type PivEngine } from '../plugins/python-piv-preview'
import { CalculationCanvas } from './CalculationCanvas'
import { jobLabels, phaseLabels, phases, stepPercent, type BatchJob, type PivBatchModel } from './usePivBatch'
import { defaults, type Preprocessing, type PreprocessingModel } from './usePivlab'
import type { Condition, useConditions } from './useConditions'
import type { Toolchain } from './useToolchain'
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

function casePhases(job: BatchJob | undefined, background: boolean, matlabVectors: boolean) {
  return phases.filter(phase => {
    if (phase === 'background') return background
    if (phase !== 'fftSession' && phase !== 'session') return true
    if (!matlabVectors) return false
    if (job?.status !== 'done' || job.steps[phase]) return true
    return phase === 'session' && Boolean(job.result?.sessions)
  })
}

function casePercent(job: BatchJob | undefined, stages: typeof phases) {
  if (job?.status === 'done') return 100
  const active = stages.filter(phase => !job?.steps[phase]?.skipped)
  return Math.floor(active.reduce((sum, phase) => sum + stepPercent(job?.steps[phase]), 0) / active.length)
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

function TaskOutput({ result }: { result?: BatchJob['result'] }) {
  return <div className="piv-run-output">{result ? <dl className="piv-run-output-files">
    {result.format === 'dat' && <div><dt>Tecplot DAT</dt><dd>{result.pairs.toLocaleString()} 个文件</dd></div>}
    <div><dt>{result.format === 'dat' ? '输出目录' : 'MAT 结果文件'}</dt>
      <dd><code title={result.path}>{result.path}</code></dd></div>
    {result.sessions && <>
      <div><dt>FFT Session</dt><dd><code title={result.sessions.fft}>{result.sessions.fft}</code></dd></div>
      <div><dt>图像校核 Session</dt><dd><code title={result.sessions.imageValidation}>{result.sessions.imageValidation}</code></dd></div>
    </>}
  </dl> : '暂无输出文件'}</div>
}

function CurrentFlow({ job, name, background, matlabVectors, busy, cancelling, pausing }: {
  job?: BatchJob; name?: string; background: boolean; matlabVectors: boolean; busy: boolean; cancelling: boolean; pausing: boolean
}) {
  const percent = casePercent(job, casePhases(job, background, matlabVectors))
  const description = job?.result && job.result.format !== 'dat' ? '已保存 MAT 结果'
    : job?.activePhase && job.status !== 'done' ? phaseLabels[job.activePhase] : '图像预处理 · 矢量计算 · 校核 · 导出 DAT'
  return <section className="panel piv-run-flow" aria-labelledby="piv-run-flow-title">
    <h2 id="piv-run-flow-title">当前工况执行流程</h2>
    <div className="piv-run-flowline">
      <div className="piv-run-flowcase">
        <Folder size={25} aria-hidden="true" />
        <div><span>当前工况</span><strong title={name}>{name ?? '—'}</strong></div>
      </div>
      <ArrowRight className="piv-run-connector" size={21} aria-hidden="true" />
      <div className="piv-run-node" data-status={job?.status ?? 'waiting'}>
        <Image size={26} aria-hidden="true" />
        <div className="piv-run-node-body">
          <div className="piv-run-node-title"><strong>01 PIV 图像分析</strong><Status status={job?.status ?? 'waiting'} /></div>
          <small>{description}</small>
          <div className="piv-run-node-progress"><PhaseProgress percent={percent} label="PIV 工况总进度" />
            {percent !== undefined && <span>{percent}%</span>}
          </div>
        </div>
      </div>
      <ArrowRight className="piv-run-connector" size={21} aria-hidden="true" />
      <div className="piv-run-node piv-run-node-unavailable">
        <ChartNoAxesColumn size={26} aria-hidden="true" />
        <div className="piv-run-node-body">
          <div className="piv-run-node-title"><strong>02 Tecplot 数据出图</strong><Status status="unavailable" label="未接入" /></div>
          <small>读取 DAT · 加载模板 · 批量出图</small>
          <PhaseProgress label="Tecplot 进度" />
        </div>
      </div>
    </div>
    <div className="piv-run-flow-note"><Info size={14} aria-hidden="true" />
      {pausing ? '正在保存断点' : job?.status === 'paused' ? '可从断点继续' : cancelling ? '当前工况结束后取消剩余队列' : busy ? '当前工况结束后继续下一工况' : '所选工况按队列顺序执行'}
    </div>
  </section>
}

function TaskMonitor({ job, item, status, now, root, visible, images, settings, preprocessingPath, engine, toolchainIssue, inputIssue }: {
  job?: BatchJob; item?: Condition; status?: keyof typeof queueLabels; now: number
  root: string; visible: boolean; images?: number; settings: Preprocessing; preprocessingPath?: string
  engine: PivEngine; toolchainIssue?: string; inputIssue?: string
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
  useEffect(() => {
    if (!visible || tab !== '任务详情' || !root || !name || job?.configuration) return
    let active = true
    inspectBatchConfiguration(root, name).then(
      value => { if (active) setInspection({ key: profileKey, value }) },
      error => { if (active) setInspection({ key: profileKey, error: String(error) }) },
    )
    return () => { active = false }
  }, [visible, tab, root, name, profileKey, job?.configuration])
  const stage = job?.activePhase
  const progress = stage ? job?.steps[stage] : undefined
  const elapsed = (job?.elapsed ?? 0) + (job?.started === undefined ? 0 : (now - job.started) / 1000)
  const stages = casePhases(job, settings.background !== 'off', !engine.python)
  const percent = casePercent(job, stages)
  const result = job?.result
  const statusLabel = item?.status === 'error' && !job ? '扫描异常' : undefined
  return <Panel title="任务监控" icon={Activity} className="piv-run-monitor">
    {name ? <>
      <div className="piv-run-current"><strong>{name}</strong>{status && <Status status={status} label={statusLabel} />}</div>
      <div className="piv-run-timing">
        <strong>{percent}%</strong>
        <span>{job?.status === 'done' ? '处理完成' : stage ? phaseLabels[stage] : undefined}
          {job?.status === 'running' && progress && progress.total > 0 && ` · ${progress.completed.toLocaleString()} / ${progress.total.toLocaleString()}`}</span>
        {job?.status && job.status !== 'waiting' && <time>已用时 {duration(elapsed)}</time>}
      </div>
      <PhaseProgress percent={percent} label="工况总进度" />
      <ol className="piv-run-stages" aria-label="执行阶段">
        {stages.map(phase => {
          const step = job?.steps[phase]
          const savedSession = (phase === 'fftSession' || phase === 'session') && result?.sessions
          const percent = savedSession ? 100 : stepPercent(step)
          const state = step?.skipped ? 'skipped' : percent === 100 ? 'done'
            : stage === phase && job?.status === 'error' ? 'error'
            : stage === phase && job?.status === 'paused' ? 'paused'
            : job?.status === 'running' && (stage === phase || step && step.total > 0) ? 'current' : 'waiting'
          const label = phase === 'export' && job?.result && job.result.format !== 'dat' ? '保存 MAT' : phaseLabels[phase]
          return <li key={phase} data-stage={phase} data-state={state} aria-current={stage === phase ? 'step' : undefined}>
            <span className="piv-run-stage-dot" aria-hidden="true">{state === 'done' && <Check size={13} />}
              {state === 'error' && <XCircle size={14} />}{state === 'paused' && <Pause size={12} />}</span>
            <strong>{label}</strong>
            <small>{state === 'skipped' ? '已关闭' : percent + '%'}</small>
            {state !== 'skipped' && <PhaseProgress percent={percent} label={label + '进度'} />}
          </li>
        })}
      </ol>
      <div className="piv-run-monitor-tabs">
        <Tabs items={tabs} value={tab} onChange={setTab} label="任务监控视图" />
        {tab === '任务详情' && <button type="button" className="button piv-run-detail-toggle"
          aria-expanded={detailsExpanded} aria-controls="piv-run-details-view" onClick={toggleDetails}>
          <ChevronDown size={14} aria-hidden="true" />{detailsExpanded ? '收起详情' : '展开详情'}
        </button>}
      </div>
      {tab === '任务详情' && <div id="piv-run-details-view" className="piv-run-detail">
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
      {tab === '输出文件' && <TaskOutput result={result} />}
    </> : <div className="piv-run-monitor-empty"><Empty icon={Image} label="等待运行" /></div>}
  </Panel>
}

export function PivBatch({ root, toolchain, preprocessing, model, conditions, python, pythonPreprocessing, visible: pageVisible }: {
  root: string; toolchain: Toolchain; preprocessing: PreprocessingModel; model: PivBatchModel
  conditions: ReturnType<typeof useConditions>; python: boolean; pythonPreprocessing: boolean; visible: boolean
}) {
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState('all')
  const [limit, setLimit] = useState('0')
  const [focus, setFocus] = useState('')
  const snapshot = conditions.snapshot?.root === root ? conditions.snapshot : null
  const cases = snapshot?.cases ?? []
  const execution = model.execution?.root === root ? model.execution : undefined
  const jobs = execution?.jobs ?? []
  const settings = preprocessing.configuration?.settings ?? defaults
  const engine = { python, pythonPreprocessing }
  const pending = !model.busy && execution && supportsCheckpoint(execution.engine)
    && jobs.some(job => job.status === 'paused' || job.status === 'waiting')
  const queueLocked = model.busy || pending
  const readEngine = queueLocked && execution ? execution.engine : engine
  const background = (execution?.preprocessing.background ?? settings.background) !== 'off'
  const loadingConfiguration = !!root && preprocessing.configuration === undefined && !preprocessing.configurationError
  const perCase = Number(limit)
  const validLimit = limit !== '' && Number.isSafeInteger(perCase) && perCase >= 0 && perCase !== 1
    && (settings.pairing !== 'pairwise' || perCase % 2 === 0)
  const usable = (item: Condition) => item.frames >= 2 && item.status !== 'error'
  const selectedCases = cases.filter(item => usable(item) && selected.has(item.name))
  function requestedImages(frames: number) {
    const count = perCase === 0 ? frames : Math.min(frames, perCase)
    return settings.pairing === 'pairwise' ? count - count % 2 : count
  }
  const planned = selectedCases.map(({ name, frames }) => ({ name, images: requestedImages(frames) }))
  const jobsByName = new Map(jobs.map(job => [job.name, job]))
  function queueStatus(item: Condition) {
    if (item.status === 'error') return 'error'
    return jobsByName.get(item.name)?.status ?? (usable(item) ? 'waiting' : 'unavailable')
  }
  const visible = cases.filter(item => item.name.toLowerCase().includes(search.trim().toLowerCase())
    && (filter === 'all' || queueStatus(item) === filter))
  const running = jobs.find(job => job.status === 'running')
  const active = running ?? jobs.find(job => job.status === 'paused') ?? [...jobs].reverse().find(job => job.status === 'done' || job.status === 'error')
  const inspectedCase = cases.find(item => item.name === focus)
  const inspectedJob = jobsByName.get(focus) ?? (inspectedCase ? undefined : active)
  const inspectedName = inspectedJob?.name ?? inspectedCase?.name
  const monitoredCase = inspectedCase ?? cases.find(item => item.name === inspectedName)
  const detailSettings = inspectedJob && execution ? execution.preprocessing : settings
  const detailPath = inspectedJob && execution ? execution.preprocessingPath : preprocessing.configuration?.path
  const detailEngine = inspectedJob && execution ? execution.engine : readEngine
  const flowEngine = active && execution ? execution.engine : detailEngine
  const inspectedStatus = inspectedJob?.status ?? (inspectedCase ? queueStatus(inspectedCase) : undefined)
  const pythonUnavailable = toolchain.paths?.maskEditor ? '' : toolchain.unavailable('python')
  const blocked = (readEngine.python || readEngine.pythonPreprocessing ? pythonUnavailable : '')
    || (!readEngine.python || !readEngine.pythonPreprocessing ? toolchain.unavailable('matlab', 'pivlab') : '')
  const metrics = [
    { label: '总工况', count: cases.length, icon: Layers3, status: '' },
    { label: '已完成', count: jobs.filter(job => job.status === 'done').length, icon: CircleCheck, status: 'done' },
    { label: '正在运行', count: Number(Boolean(running)), icon: CirclePlay, status: 'running' },
    { label: '异常', count: cases.filter(item => item.status === 'error' || jobsByName.get(item.name)?.status === 'error').length, icon: AlertTriangle, status: 'error' },
  ]
  const hint = !root ? '请先选择实验目录。' : model.pauseError || blocked || (model.pausing ? '正在暂停，等待当前图像对完成' : pending ? '已保存断点' : !validLimit ? '每工况图像数为 0 或至少 2 张，间隔配对使用偶数。'
    : !snapshot ? (conditions.message?.error ? conditions.message.text : '正在读取工况…')
    : preprocessing.configurationError || (loadingConfiguration ? '正在读取参数…' : '') || (model.cancelling ? '当前工况完成后取消剩余队列' : '已选 ' + selectedCases.length + ' 个工况'))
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
        <span><Check size={15} aria-hidden="true" />PIV 图像分析</span>
      </div>
      <dl className="piv-run-engines" aria-label="处理引擎">
        <div><dt>图像预处理</dt><dd>{engineName(readEngine.pythonPreprocessing)}</dd></div>
        <div><dt>PIV 矢量计算</dt><dd>{engineName(readEngine.python)}</dd></div>
      </dl>
      <label className="field piv-run-limit"><span>每工况图像数 <small>0 为全部</small></span>
        <input type="number" min={0} step={settings.pairing === 'pairwise' ? 2 : 1} value={limit}
          onChange={event => setLimit(event.target.value)} disabled={queueLocked} />
      </label>
    </section>
    <CurrentFlow job={active} name={active?.name ?? inspectedName} background={background}
      matlabVectors={!flowEngine.python}
      busy={model.busy && !!execution} cancelling={model.cancelling && !!execution} pausing={model.pausing} />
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
            <th scope="col">图像</th><th scope="col">状态</th></tr></thead>
          <tbody>{visible.map(item => {
            const job = jobsByName.get(item.name)
            const status = queueStatus(item)
            return <tr key={item.name} data-selected={selected.has(item.name) || Boolean(queueLocked && job && (job.status === 'paused' || job.status === 'waiting'))} data-focused={inspectedName === item.name}>
              <td><div className="piv-run-case">
                <input type="checkbox" aria-label={`选择 ${item.name}`} checked={selected.has(item.name) || Boolean(queueLocked && job && (job.status === 'paused' || job.status === 'waiting'))} disabled={queueLocked || !usable(item)}
                  onChange={event => choose([item.name], event.target.checked)} />
                <button type="button" className="piv-run-case-link"
                  aria-pressed={!queueLocked && usable(item) ? selected.has(item.name) : inspectedName === item.name}
                  title={item.name} onClick={() => {
                    if (!queueLocked && usable(item)) choose([item.name], !selected.has(item.name))
                    setFocus(item.name)
                  }}>{item.name}</button>
              </div></td>
              <td>{item.frames.toLocaleString()}</td>
              <td>{job ? <button type="button" className="piv-run-status-link" tabIndex={-1}
                aria-label={`${job.name} 的任务详情`} onClick={() => setFocus(job.name)}><Status status={status} /></button>
                : <Status status={status} label={status === 'error' ? '扫描异常' : undefined} />}</td>
            </tr>
          })}
          {!visible.length && <tr><td colSpan={3}><Empty icon={Layers3} label={cases.length ? '没有匹配的工况' : '暂无工况'} /></td></tr>}</tbody>
        </table></div>
        <div className="piv-run-queue-foot">当前显示 {visible.length.toLocaleString()} / {cases.length.toLocaleString()} 个工况</div>
      </Panel>
      <TaskMonitor job={inspectedJob} item={monitoredCase} status={inspectedStatus} now={model.now} root={root} visible={pageVisible}
        settings={detailSettings} preprocessingPath={detailPath} engine={detailEngine}
        images={validLimit && monitoredCase ? requestedImages(monitoredCase.frames) : undefined}
        toolchainIssue={toolchain.checking ? undefined : blocked}
        inputIssue={!inspectedJob && (preprocessing.configurationError || (!validLimit ? '请检查每工况图像数'
          : monitoredCase && monitoredCase.frames < 2 ? '原始图像不足两张' : '')) || undefined} />
    </div>
    <div className="actions piv-run-actions">
      <div className="row">
        <button type="button" className="button primary" disabled={!root || Boolean(blocked) || model.busy
          || (!pending && (Boolean(preprocessing.configurationError) || loadingConfiguration || preprocessing.saving || !validLimit || planned.length === 0))}
          onClick={() => { setFocus(''); if (pending) void model.resume(); else void model.run(planned, settings, engine, preprocessing.configuration?.path) }}>
          <Play size={16} aria-hidden="true" />{model.busy ? '正在运行…' : pending ? '继续运行' : '开始运行'}
        </button>
        {execution && supportsCheckpoint(execution.engine) && model.busy && <button type="button" className="button" disabled={model.pausing || model.cancelling || !running}
          onClick={() => void model.pauseCurrent()}><Pause size={16} aria-hidden="true" />{model.pausing ? '正在暂停…' : '暂停并保存'}</button>}
        <button type="button" className="button danger" disabled={model.cancelling || model.pausing || (!pending
          && (!model.busy || !jobs.some(job => job.status === 'waiting')))}
          onClick={model.cancelRemaining}><XCircle size={16} aria-hidden="true" />取消剩余队列</button>
      </div>
      <small className="piv-run-action-hint" role="status"><Info size={15} aria-hidden="true" />{hint}</small>
    </div>
  </div>
}
