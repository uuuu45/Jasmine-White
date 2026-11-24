import { useEffect, useRef, useState } from 'react'
import { Channel, invoke, isTauri } from '@tauri-apps/api/core'
import { CheckCircle2, ChevronRight, Clock3, Clapperboard, FolderOpen, Layers, ListOrdered, Pause, Play, Plus, ScanLine, Trash2 } from 'lucide-react'
import { Empty, Panel, Toggle } from '../components'
import '../styles/video.css'

type Source = 'raw' | 'tecplot'
type Sequence = { folder: string; label: string; format: string; fingerprint: string; frames: number; width: number; height: number }
type Config = { captureFps: string; fps: string; start: string; limit: string; sample: boolean; duration: string }
type Request = {
  root: string; source: Source; folder: string; format: string; fingerprint: string; frames: number
  start: number; limit: number; captureFps?: number; fps: number; duration?: number; output: string; encoder: string
}
type Exported = { path: string; frames: number; seconds: number }
type State = 'waiting' | 'running' | 'done' | 'error'
type Job = {
  id: string; name: string; request: Request; total: number; completed: number; seconds: number
  status: State; path?: string; error?: string
}
const statusLabels: Record<State, string> = { waiting: '等待中', running: '导出中', done: '已完成', error: '失败' }
const queueKey = 'jasmine-white.video-queue.v1'
const defaults: Config = { captureFps: '', fps: '30', start: '1', limit: '0', sample: false, duration: '' }
const sequenceKey = ({ folder, format }: Sequence) => JSON.stringify([folder, format])

function restoreQueue(): Job[] {
  try {
    const value: Job[] = JSON.parse(localStorage.getItem(queueKey) ?? '[]')
    if (!Array.isArray(value)) return []
    return value.filter(item => item && item.request && item.status in statusLabels).map(
      item => item.status === 'running' ? { ...item, status: 'waiting', completed: 0 } : item,
    )
  } catch { return [] }
}

function estimated(frames: number, config: Config): number {
  const start = Number(config.start)
  const limit = Number(config.limit)
  const fps = Number(config.fps)
  if (!(Number.isInteger(start) && start > 0 && start <= frames && Number.isInteger(limit) && limit >= 0
    && Number.isFinite(fps) && fps > 0)) return 0
  const available = frames-start+1
  const count = limit === 0 ? available : Math.min(available,limit)
  if (!config.sample) return count
  const sampled = Math.round(Number(config.duration)*fps)
  return Number.isFinite(sampled) && sampled >= Math.min(2,count) && sampled <= count ? sampled : 0
}

function PathInput({ label, value, purpose, onChange, onError }: {
  label: string; value: string; purpose: 'source' | 'output' | 'encoder'; onChange: (value: string) => void; onError: (value: string) => void
}) {
  async function browse() {
    try {
      const chosen = await invoke<string | null>('choose_video_path', { current: value, purpose })
      if (chosen) onChange(chosen)
    } catch (error) { onError(String(error)) }
  }
  return <div className="video-path">
    <label className="field"><span>{label}</span><input value={value} title={value || undefined}
      onChange={event => onChange(event.target.value)} spellCheck={false} autoComplete="off"
      placeholder={purpose === 'encoder' ? '选择 ffmpeg.exe' : '选择目录'} /></label>
    <button className="button" type="button" aria-label={'浏览' + label} title={'浏览' + label}
      onClick={() => void browse()} disabled={!isTauri()}><FolderOpen size={16} /></button>
  </div>
}

export function Video({ root, onRunningChange }: { root: string; onRunningChange: (busy: boolean) => void }) {
  const [directory, setDirectory] = useState<string>()
  const [outputDir, setOutputDir] = useState<string>()
  const [encoder, setEncoder] = useState<string>()
  const [detected, setDetected] = useState('')
  const [source, setSource] = useState<Source>('raw')
  const [config, setConfig] = useState(defaults)
  const [listing, setListing] = useState<{ key: string; sequences: Sequence[] }>()
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [jobs, setJobs] = useState(restoreQueue)
  const [messages, setMessages] = useState<string[]>([])
  const [error, setError] = useState('')
  const [scanning, setScanning] = useState(false)
  const [running, setRunning] = useState(false)
  const [pausing, setPausing] = useState(false)
  const runLock = useRef(false)
  const queueSerial = useRef(0)
  const pause = useRef(false)
  const input = directory ?? root
  const output = outputDir ?? (input ? input.replace(/[\\/]+$/, '') + (source === 'raw' ? '\\01_raw_videos' : '\\02_tecplot_videos') : '')
  const ffmpeg = encoder ?? detected
  const listingKey = JSON.stringify([input,source])
  const sequences = listing?.key === listingKey ? listing.sequences : []
  const selectedItems = sequences.filter(item => selected.has(sequenceKey(item)))
  const count = selectedItems.reduce((total,item) => total + estimated(item.frames,config),0)
  const captureFps = source === 'raw' ? Number(config.captureFps) : undefined
  const captureValid = captureFps === undefined || (Number.isFinite(captureFps) && captureFps > 0)
  const valid = captureValid && selectedItems.length > 0 && selectedItems.every(item => estimated(item.frames, config) > 0)
  const sourceDuration = valid && captureFps !== undefined ? selectedItems.reduce((total,item) => {
    const available = item.frames-Number(config.start)+1
    return total + (Number(config.limit) === 0 ? available : Math.min(available,Number(config.limit)))
  },0)/captureFps : undefined
  const current = jobs.find(item => item.status === 'running')
  const done = jobs.filter(item => item.status === 'done').length
  const waiting = jobs.filter(item => item.status === 'waiting').length
  const failures = jobs.filter(item => item.status === 'error')

  useEffect(() => {
    if (isTauri()) void invoke<string | null>('detect_video_encoder').then(value => setDetected(value ?? ''), () => {})
  }, [])
  useEffect(() => {
    try { localStorage.setItem(queueKey,JSON.stringify(jobs)) } catch { /* Keep the session usable. */ }
  },[jobs])

  function log(text: string) {
    const time = new Date().toLocaleTimeString('zh-CN',{hour12:false})
    setMessages(previous => [...previous.slice(-29), '['+time+'] '+text])
  }
  function setNumber(key: keyof Omit<Config,'sample'>, value: string) {
    setConfig(previous => ({ ...previous, [key]: value }))
  }

  async function scan() {
    if (!input.trim() || scanning || !isTauri()) return
    setScanning(true)
    setError('')
    try {
      const sequences = await invoke<Sequence[]>('scan_video_sequences',{root:input,source})
      setListing({ key:listingKey, sequences })
      setSelected(new Set())
      log('扫描到 '+sequences.length+' 组图片序列')
    } catch (reason) { setError(String(reason)) }
    finally { setScanning(false) }
  }

  function add() {
    if (!valid || !output.trim() || !ffmpeg.trim()) return
    const stamp = Date.now().toString(36)+'-'+queueSerial.current++
    const additions: Job[] = selectedItems.map((item,index) => {
      const total = estimated(item.frames,config)
      const fps = Number(config.fps)
      return { id:stamp+'-'+index, name:item.label,total,completed:0,seconds:total/fps,status:'waiting',
        request:{root:input,source,folder:item.folder,format:item.format,fingerprint:item.fingerprint,frames:item.frames,
          start:Number(config.start),limit:Number(config.limit),fps,captureFps,
          duration:config.sample ? Number(config.duration) : undefined,output,encoder:ffmpeg} }
    })
    setJobs(previous => [...previous,...additions])
    log('已加入 '+additions.length+' 项')
  }

  async function start() {
    const pending = jobs.filter(item => item.status === 'waiting')
    if (!pending.length || runLock.current || !isTauri()) return
    runLock.current = true
    pause.current = false
    setPausing(false)
    setRunning(true)
    onRunningChange(true)
    setError('')
    function update(id: string, patch: Partial<Job>) {
      setJobs(previous => previous.map(item => item.id === id ? { ...item,...patch } : item))
    }
    try {
      for (const item of pending) {
        if (pause.current) break
        update(item.id,{ status:'running', completed:0, error:undefined })
        log('开始导出 '+item.name)
        const onProgress = new Channel<{ completed: number; total: number }>()
        onProgress.onmessage = ({ completed }) => update(item.id,{ completed })
        try {
          const result = await invoke<Exported>('export_video',{ request:item.request,onProgress })
          update(item.id,{ status:'done', path:result.path, completed:result.frames,total:result.frames,seconds:result.seconds })
          log('已完成 '+item.name)
        } catch(reason) {
          update(item.id,{ status:'error', error:String(reason) })
          log('导出失败 '+item.name)
        }
      }
    } finally {
      runLock.current = false
      setRunning(false)
      onRunningChange(false)
      setPausing(false)
    }
  }

  const metrics = [
    { label:'扫描到的序列',value:sequences.length,icon:Layers,kind:'scan' },
    { label:'已完成',value:done,icon:CheckCircle2,kind:'done' },
    { label:'进行中',value:Number(Boolean(current)),icon:Play,kind:'running' },
    { label:'等待中',value:waiting,icon:Clock3,kind:'waiting' },
  ] as const
  function choose(id: string, checked: boolean) {
    setSelected(previous => {
      const next = new Set(previous)
      if (checked) next.add(id)
      else next.delete(id)
      return next
    })
  }
  let errorHint = ''
  if (selectedItems.length && !valid) {
    errorHint = captureValid ? '检查播放 FPS、帧范围和目标时长。' : '请填写 RAW 原图的实际采集 FPS。'
  }

  return <>
    <div className="summary video-metrics">{metrics.map(({label,value,icon:Icon,kind}) => <div className="metric" data-kind={kind} key={kind}>
      <Icon size={27} aria-hidden="true" /><div><span>{label}</span><strong>{value.toLocaleString()}</strong></div>
    </div>)}</div>
    <div className="layout video-workspace">
      <Panel title="图片来源" className="video-settings">
        <fieldset className="video-source"><legend>视频图片来源</legend>
          <label data-active={source === 'raw'}><input type="radio" name="video-source" checked={source === 'raw'}
            onChange={() => setSource('raw')} />Raw 原图</label>
          <label data-active={source === 'tecplot'}><input type="radio" name="video-source" checked={source === 'tecplot'}
            onChange={() => setSource('tecplot')} />Tecplot 瞬态结果</label>
        </fieldset>
        <PathInput label="实验目录" value={input} purpose="source" onChange={setDirectory} onError={setError} />
        <PathInput label="FFmpeg 路径" value={ffmpeg} purpose="encoder" onChange={setEncoder} onError={setError} />
        <div className="row video-source-actions">
          <button type="button" className="button primary" disabled={!input.trim() || scanning || !isTauri()}
            onClick={() => void scan()}><ScanLine size={16} />{scanning ? '正在扫描…' : '扫描图片序列'}</button>
          <button type="button" className="button" disabled={!sequences.length}
            onClick={() => setSelected(new Set(sequences.map(sequenceKey)))}>全选</button>
          <button type="button" className="button" disabled={!selectedItems.length} onClick={() => setSelected(new Set())}>清空选择</button>
        </div>
      </Panel>
      <Panel title="图片序列列表" className="video-sequences">
        <small className="video-selection">共 {sequences.length} 组 · 已选 {selectedItems.length} 组</small>
        <div className="table-wrap video-table"><table aria-label="图片序列">
          <thead><tr><th><input type="checkbox" aria-label="全选图片序列"
            checked={sequences.length > 0 && selectedItems.length === sequences.length} disabled={!sequences.length}
            onChange={event => setSelected(event.target.checked ? new Set(sequences.map(sequenceKey)) : new Set())}/></th>
            <th>序列名称</th><th>帧数</th><th>分辨率</th></tr></thead>
          <tbody>{sequences.length ? sequences.map(item => <tr key={sequenceKey(item)} data-checked={selected.has(sequenceKey(item))}>
            <td><input type="checkbox" aria-label={'选择 '+item.label} checked={selected.has(sequenceKey(item))}
              onChange={event => choose(sequenceKey(item),event.target.checked)} /></td>
            <td className="video-truncate" title={item.label}>{item.label}</td>
            <td>{item.frames.toLocaleString()}</td><td>{item.width} × {item.height}</td>
          </tr>) : <tr><td colSpan={4}><Empty icon={ListOrdered} label={scanning ? '正在扫描…' : '暂无图片序列'} /></td></tr>}</tbody>
        </table></div>
      </Panel>
      <Panel title="导出参数设置" className="video-settings">
        <div className="video-field-grid">
          {source === 'raw' && <label className="field"><span>源图采集 FPS</span><input type="number" min="0.001" step="any" value={config.captureFps}
            onChange={event => setNumber('captureFps',event.target.value)} required /></label>}
          <label className="field"><span>视频播放 FPS</span><input type="number" min="0.001" step="any" value={config.fps}
            onChange={event => setNumber('fps',event.target.value)} /></label>
          <label className="field"><span>起始序号</span><input type="number" min="1" step="1" value={config.start}
            onChange={event => setNumber('start',event.target.value)} /></label>
          <label className="field"><span>使用帧数（0 为全部）</span><input type="number" min="0" step="1" value={config.limit}
            onChange={event => setNumber('limit',event.target.value)} /></label>
        </div>
        <div className="video-sampling">
          <Toggle checked={config.sample} onChange={sample => setConfig(previous=>({...previous,sample}))}>按目标时长均匀抽帧</Toggle>
          {config.sample && <label className="field"><span>目标时长（秒）</span><input type="number" min="0.001" step="any" value={config.duration}
            onChange={event => setNumber('duration',event.target.value)} /></label>}
        </div>
        <PathInput label="输出目录" value={output} purpose="output" onChange={setOutputDir} onError={setError} />
        <dl className="info"><div><dt>输出格式</dt><dd>MP4 (H.264)</dd></div></dl>
        <div className="video-estimate"><Clapperboard size={15}/><strong>导出预览</strong>
          <span title={sourceDuration === undefined ? undefined : '源图时长 '+sourceDuration.toFixed(2)+' 秒'}>{valid ? count.toLocaleString()+' 帧 · '+(count/Number(config.fps)).toFixed(2)+' 秒 · '+config.fps+' FPS' : '—'}</span>
        </div>
      </Panel>
    </div>
    <section className="panel video-queue">
      <div className="video-queue-heading"><h2>视频导出队列</h2><div className="row video-queue-actions">
        <button type="button" className="button" disabled={!valid || !output.trim() || !ffmpeg.trim() || running}
          onClick={add}><Plus size={16}/>加入视频队列</button>
        <button type="button" className="button primary" disabled={!waiting || running || !isTauri()}
          onClick={() => void start()}><Play size={16}/>开始／继续队列</button>
        <button type="button" className="button" disabled={!running || pausing} title="当前视频完成后暂停队列"
          onClick={() => { pause.current=true; setPausing(true); log('当前视频完成后暂停') }}><Pause size={16}/>暂停并保存</button>
        <button type="button" className="button" disabled={!jobs.length || running}
          onClick={() => setJobs([])}><Trash2 size={16}/>清空队列记录</button>
      </div></div>
      <div className="panel-body">
      {(error || errorHint) && <small className="video-error" role="alert">{error || errorHint}</small>}
      <div className="table-wrap video-table"><table aria-label="视频导出队列">
        <thead><tr><th>序列名称</th><th>播放 FPS</th><th>状态</th><th>已处理／总帧数</th>
          <th>进度</th><th>输出文件</th><th>预计时长</th></tr></thead>
        <tbody>{jobs.length ? jobs.map(job => <tr key={job.id}>
          <td className="video-truncate" title={job.name}>{job.name}</td><td>{job.request.fps}</td>
          <td><span className="video-status" data-status={job.status}>{statusLabels[job.status]}</span></td>
          <td>{job.completed.toLocaleString()} / {job.total.toLocaleString()}</td>
          <td><div className="video-queue-progress"><progress value={job.completed} max={job.total} aria-label={'进度 '+job.name}/>
            <span>{Math.round(100*job.completed/job.total)}%</span></div></td>
          <td className="video-truncate" title={job.path}>{job.path?.split(/[\\/]/).at(-1) ?? '—'}</td>
          <td>{job.seconds.toFixed(2)} 秒</td>
        </tr>) : <tr><td colSpan={7}><Empty icon={ListOrdered} label="暂无导出任务" /></td></tr>}</tbody>
      </table></div></div>
    </section>
    <div className="layout video-diagnostics">
      <Panel title="操作消息"><div className="video-log" role="log">{messages.length ? messages.map((message,index) =>
        <div key={index}>{message}</div>) : '暂无操作'}</div></Panel>
      <Panel title="队列状态"><div className="video-state">
        <strong>{pausing ? '即将暂停' : running ? '导出中' : waiting ? '等待开始' : jobs.length ? '已结束' : '空闲'}</strong>
        <span>{current ? current.name+' · '+current.completed+' / '+current.total+' 帧' : done+' 已完成 · '+failures.length+' 失败 · '+waiting+' 等待中'}</span>
      </div></Panel>
    </div>
    {failures.length > 0 && <details className="video-failures"><summary><ChevronRight size={16}/>错误详情</summary>
      {failures.map(job => <p key={job.id}><strong>{job.name}</strong><br />{job.error}</p>)}
    </details>}
  </>
}
