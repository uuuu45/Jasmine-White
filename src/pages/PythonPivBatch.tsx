import { useRef, useState } from 'react'
import { Activity, Aperture, Image, Play } from 'lucide-react'
import { Actions, Empty, Panel } from '../components'
import { CalculationCanvas, type Trial } from './CalculationCanvas'
import type { Condition } from './useConditions'
import type { Preprocessing } from './usePivlab'
import { analyzeImages, type AnalysisProgress, type AnalysisResult } from '../plugins/python-piv-preview'
import '../styles/python-batch.css'

const phases = { background: '计算背景', analysis: '计算矢量', sample: '计算矢量', export: '保存 MAT' }
const counts = ['Mask 排除', '有效矢量', '无效矢量', '插补矢量']

type Run = {
  caseName: string
  status: 'running' | 'done' | 'error'
  progress: AnalysisProgress
  preview?: Trial
  result?: AnalysisResult
  error?: string
}

export function PythonPivBatch({ root, cases, current, selectCase, preprocessing, blocked, batchBusy }: {
  root: string; cases: readonly Condition[]; current?: Condition; selectCase: (name: string) => void
  preprocessing: Preprocessing; blocked: string; batchBusy: boolean
}) {
  const [requested, setRequested] = useState<number | ''>()
  const [job, setJob] = useState<Run>()
  const running = useRef(false)
  const available = current?.frames ?? 0
  const paired = preprocessing.pairing === 'pairwise'
  const images = requested ?? Math.min(600, available - Number(paired && available % 2 === 1))
  const valid = typeof images === 'number' && Number.isInteger(images) && images >= 2 && images <= available
    && (!paired || images % 2 === 0)
  const pairs = valid ? paired ? images / 2 : images - 1 : 0
  const busy = job?.status === 'running'
  const progress = job?.progress
  const result = job?.result
  const preview = job?.preview
  const phase = job?.status === 'done' ? '已完成' : job?.status === 'error' ? '分析失败'
    : progress ? phases[progress.phase] : '等待开始'

  async function start() {
    if (!root || !current || !valid || blocked || batchBusy || running.current) return
    running.current = true
    const input: Run = { caseName: current.name, status: 'running', progress: { phase: 'analysis', completed: 0, total: pairs, elapsedSeconds: 0 } }
    setJob(input)
    try {
      const result = await analyzeImages(root, current.name, images, preprocessing, event => {
        setJob(previous => previous?.status === 'running'
          ? { ...previous, progress: { phase: event.phase, completed: event.completed, total: event.total,
            elapsedSeconds: event.elapsedSeconds }, preview: event.preview ?? previous.preview }
          : previous)
      })
      setJob(previous => ({ ...(previous ?? input), status: 'done', result }))
    } catch (error) {
      setJob(previous => ({ ...(previous ?? input), status: 'error', error: String(error) }))
    } finally {
      running.current = false
    }
  }

  return <>
    <div className="layout python-batch-layout">
      <div className="stack">
        <Panel title="分析设置">
          <div className="stack tight">
            <label className="field"><span>工况</span>
              <select aria-label="Python 分析工况" value={current?.name ?? ''} disabled={!cases.length || busy}
                onChange={event => { setRequested(undefined); selectCase(event.target.value) }}>
                {!cases.length && <option value="">暂无工况</option>}
                {cases.map(item => <option key={item.name} value={item.name}>{item.name} | {item.frames.toLocaleString()} 张</option>)}
              </select>
            </label>
            <label className="field"><span>图像数量</span>
              <input aria-label="分析图像数量" type="number" min={2} max={available} step={paired ? 2 : 1}
                value={available > 1 ? images : ''} disabled={available < 2 || busy}
                onChange={event => setRequested(event.target.value === '' ? '' : event.target.valueAsNumber)} />
            </label>
            <dl className="info">
              <div><dt>配对</dt><dd>{paired ? '隔组配对' : '连续配对'}</dd></div>
              <div><dt>图像对</dt><dd>{pairs.toLocaleString()}</dd></div>
            </dl>
          </div>
        </Panel>
        <Panel title="处理进度" icon={Activity}>
          <div className="python-batch-progress">
            <div className="python-batch-stage"><strong>{phase}</strong>
              <span>{result?.pairs ?? progress?.completed ?? 0} / {result?.pairs ?? progress?.total ?? pairs}</span>
            </div>
            <progress aria-label="Python 分析进度" max={result?.pairs || progress?.total || pairs || 1}
              value={result?.pairs ?? progress?.completed ?? 0} />
            {progress && <small>已用时 {formatTime(result?.elapsedSeconds ?? progress.elapsedSeconds)}</small>}
          </div>
          {job?.error && <p role="alert" className="python-batch-error">{job.error}</p>}
          {result && <dl className="info python-batch-summary">
            {counts.map((label,index) => <div key={label}><dt>{label}</dt><dd>{result.counts[index].toLocaleString()}</dd></div>)}
          </dl>}
        </Panel>
      </div>
      <Panel title="矢量预览" icon={Aperture} className="canvas-panel python-batch-panel">
        <div className="canvas-surface python-batch-canvas">
          {preview ? <CalculationCanvas image={{ url: preview.overlayUrl, width: preview.width, height: preview.height }}
            result={preview} zoom={1} /> : <Empty icon={Image} label={busy ? '等待首对图像结果…' : '暂无分析结果'} />}
        </div>
        {preview && <div className="panel-foot canvas-meta python-batch-meta">
          <span>{job?.caseName}</span><span>第 1 对</span><span>{preview.width} × {preview.height}</span><span>px / 对</span>
        </div>}
      </Panel>
    </div>
    <Actions className="python-batch-actions" hint={result ? <span className="python-batch-file" title={result.path}>{result.path}</span>
      : blocked || (!root ? '请先选择实验目录。' : !valid && current ? (paired ? '输入偶数张图像，且不超过工况原图数量。' : '输入工况内可用的图像数量。') : '')}>
      <button type="button" className="button primary" disabled={!root || !current || !valid || busy || Boolean(blocked) || batchBusy}
        onClick={() => void start()}><Play size={16} />开始分析</button>
    </Actions>
  </>
}

function formatTime(seconds: number) {
  const whole = Math.floor(seconds)
  return whole < 60 ? whole + ' 秒' : Math.floor(whole/60) + ' 分 ' + whole%60 + ' 秒'
}
