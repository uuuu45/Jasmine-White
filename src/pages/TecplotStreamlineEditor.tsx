import { useEffect, useRef, useState, type ChangeEvent, type MouseEvent } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { Crosshair, ExternalLink, FileUp, RefreshCw, SplitSquareHorizontal } from 'lucide-react'
import { Panel } from '../components'
import { drawTecplotStreamlines, type TecplotFieldGrid, type TecplotStreamlineResult } from './tecplotLocalStreamlines'
import type { TecplotTraceReply, TecplotTraceRequest } from './tecplotLocalStreamlines.worker'
import {
  extractTecplotSeedPoints, maxStreamlinePoints, parseStreamlinePoints, pointFromPicker, pointText,
} from './tecplotStreamlinePoints'
import { tecplotDirections, type TecplotDirection, type TecplotPoint, type TecplotPreview, type TecplotSeedSelection } from './workbenchTecplot'

const imageSource = (content: string) => `data:image/png;base64,${content}`
const axisNumber = new Intl.NumberFormat('en', { maximumSignificantDigits: 6 })
let previewQueue: Promise<void> = Promise.resolve()

type FieldPreview = Omit<TecplotPreview, 'invalidSeeds' | 'previewPng' | 'template'> & {
  field: TecplotFieldGrid
  levels: number[]
  palette: [number, number, number][]
  matlabPreview: boolean
}
type TraceRequest = { key: string; points: TecplotPoint[]; direction: TecplotDirection }

function useTraces(field: TecplotFieldGrid | undefined, points: TecplotPoint[], direction: TecplotDirection) {
  const key = `${direction}:${pointText(points)}`
  const [completed, setCompleted] = useState<{ field: TecplotFieldGrid; request: TraceRequest; result?: TecplotStreamlineResult; error?: string }>()
  const schedule = useRef<((request: TraceRequest) => void) | null>(null)
  useEffect(() => {
    if (!field) return
    const worker = new Worker(new URL('./tecplotLocalStreamlines.worker.ts', import.meta.url), { type: 'module' })
    let id = 0
    let loaded = false
    let active: TraceRequest | undefined
    let queued: TraceRequest | undefined

    function run(request: TraceRequest) {
      active = request
      const message: TecplotTraceRequest = { points: request.points, direction: request.direction, field: loaded ? undefined : field, id: ++id }
      worker.postMessage(message)
      loaded = true
    }

    worker.onmessage = ({ data }: MessageEvent<TecplotTraceReply>) => {
      if (!active || data.id !== id) return
      const request = active
      active = undefined
      if (queued) {
        const next = queued
        queued = undefined
        run(next)
      } else {
        setCompleted({ field, request, ...('result' in data ? { result: data.result } : { error: data.error }) })
      }
    }
    worker.onerror = () => {
      const request = queued ?? active
      active = undefined
      queued = undefined
      if (request) setCompleted({ field, request, error: '无法计算内置流线，请重新加载预览帧。' })
    }
    schedule.current = request => {
      if (active) queued = request
      else run(request)
    }
    return () => { schedule.current = null; worker.terminate() }
  }, [field])
  useEffect(() => {
    schedule.current?.({ key, points, direction })
  }, [field, key, points, direction])
  if (!completed || completed.field !== field) return { lines: noLines }
  if (completed.request.key === key) return { result: completed.result, error: completed.error, lines: completed.result?.lines ?? noLines }
  const kept = completed.request.direction === direction && points.length > completed.request.points.length
    && completed.request.points.every(([x, y], index) => points[index][0] === x && points[index][1] === y)
  return { lines: kept ? completed.result?.lines ?? noLines : noLines }
}

function CoordinateAxis({ low, high, label, vertical = false }: { low: number; high: number; label: string; vertical?: boolean }) {
  const target = (high - low) / 5
  const power = 10 ** Math.floor(Math.log10(target))
  const step = ([1, 2, 2.5, 5, 10].find(interval => interval * power >= target) ?? 10) * power
  const first = Math.ceil(low / step) * step
  const ticks = Array.from({ length: Math.max(0, Math.floor((high - first) / step) + 1) }, (_, index) => first + index * step)
  return <div className={`tecplot-coordinate-axis ${vertical ? 'is-y' : 'is-x'}`} aria-hidden="true">
    <strong>{label}</strong>
    {ticks.map(value => <span key={value} style={{ [vertical ? 'top' : 'left']: `${(value - low) / (high - low) * 100}%` }}>
      {axisNumber.format(value)}
    </span>)}
  </div>
}

function SpeedLegend({ palette, levels, range, units }: Pick<FieldPreview, 'palette' | 'levels' | 'range' | 'units'>) {
  const [low, high] = range
  const unit = units === 'physical' ? 'mm/s' : 'px/帧'
  return <div className="tecplot-speed-legend" role="img" aria-label={`速度色标 ${low} 至 ${high} ${unit}`}>
    <span>{unit}</span>
    <div className="tecplot-speed-swatches" style={{ height: Math.max(115, (levels.length - 1) * 24) }} aria-hidden="true">
      <div>{palette.slice(1, -1).map(([red, green, blue], index) => <i key={index}
        style={{ flexGrow: (levels[index + 1] - levels[index]) / (high - low), backgroundColor: `rgb(${red},${green},${blue})` }} />)}</div>
      <div>{[...levels].reverse().map(value => <span key={value} style={{ top: `${(high - value) / (high - low) * 100}%` }}>{value}</span>)}</div>
    </div>
  </div>
}

function StreamlineOverlay({ bounds, lines }: { bounds: FieldPreview['bounds']; lines: TecplotStreamlineResult['lines'] }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const element = canvas.current
    const frame = element?.parentElement
    const context = element?.getContext('2d')
    if (!element || !frame || !context) return
    function paint() {
      if (!element || !frame || !context) return
      const { width, height } = frame.getBoundingClientRect()
      if (!width || !height) return
      const scale = Math.min(window.devicePixelRatio, 2)
      element.width = Math.round(width * scale)
      element.height = Math.round(height * scale)
      context.setTransform(scale, 0, 0, scale, 0, 0)
      drawTecplotStreamlines(context, width, height, bounds, lines)
    }
    paint()
    const size = new ResizeObserver(paint)
    size.observe(frame)
    return () => size.disconnect()
  }, [bounds, lines])
  return <canvas ref={canvas} aria-hidden="true" />
}

const noLines: TecplotStreamlineResult['lines'] = []

interface EditorProps {
  request: string
  units: FieldPreview['units']
  global: boolean
  coordinates: string
  direction: TecplotDirection
  points: TecplotPoint[]
  issue: string
  savedSeeds?: TecplotSeedSelection | null
  edited: boolean
  gridChanged: boolean
  canResetSeeds: boolean
  disabled: boolean
  busySaving: boolean
  nativeUnavailable: string
  onEdit: (next: { coordinates: string; direction: TecplotDirection } | null) => void
  onPreview: (grid: (Pick<TecplotSeedSelection, 'grid' | 'units'> & { request: string; matlabPreview: boolean }) | undefined) => void
}

export function TecplotStreamlineEditor({ request, units, global, coordinates, direction, points, issue,
  savedSeeds, edited, gridChanged, canResetSeeds, disabled, busySaving, nativeUnavailable, onEdit, onPreview }: EditorProps) {
  const [frame, setFrame] = useState<number | ''>(1)
  const [reload, setReload] = useState(0)
  const [pending, setPending] = useState(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<{ text: string; error?: boolean }>()
  const [loaded, setLoaded] = useState<{ request: string; preview: FieldPreview }>()
  const [native, setNative] = useState<{ preview: TecplotPreview; key: string }>()
  const preview = loaded?.request === request ? loaded.preview : undefined
  const matchesFrame = Boolean(preview && preview.frame === frame)
  const traces = useTraces(matchesFrame ? preview?.field : undefined, points, direction)
  const invalid = traces.result?.invalidSeeds ?? []
  const comparisonKey = `${request}:${frame}:${direction}:${pointText(points)}`
  const comparison = native?.key === comparisonKey ? native.preview : undefined
  const canPreview = typeof frame === 'number' && Number.isInteger(frame) && frame >= 1 && (!preview || frame <= preview.total)
  const editingLocked = busy || busySaving
  const locked = disabled || pending || editingLocked

  useEffect(() => {
    if (disabled || !canPreview || typeof frame !== 'number') return
    let superseded = false
    const timer = window.setTimeout(() => {
      // The backend reads one preview at a time, including during a case change.
      previewQueue = previewQueue.then(async () => {
        if (superseded) return
        setPending(true)
        setMessage(undefined)
        setNative(undefined)
        try {
          const { root, case: name, draft, preprocessing } = JSON.parse(request)
          const rendered = await invoke<FieldPreview>('preview_tecplot_field', { root, case: name, draft, frame, preprocessing })
          if (!superseded) {
            setLoaded({ request, preview: rendered })
            onPreview({ request, grid: rendered.grid, units: rendered.units, matlabPreview: rendered.matlabPreview })
          }
        } catch (error) {
          if (!superseded) {
            setLoaded(undefined)
            onPreview(undefined)
            setMessage({ text: String(error), error: true })
          }
        } finally {
          setPending(false)
        }
      })
    }, 250)
    return () => {
      superseded = true
      window.clearTimeout(timer)
    }
  }, [request, frame, disabled, canPreview, reload, onPreview])

  function setCoordinates(value: string) {
    onEdit({ coordinates: value, direction })
    setMessage(undefined)
  }

  async function nativePreview(open: boolean) {
    if (locked || !matchesFrame || issue || nativeUnavailable) return
    setBusy(true)
    setMessage(undefined)
    try {
      const { root, case: name, draft, preprocessing } = JSON.parse(request)
      const args = { root, case: name, draft, preprocessing }
      const rendered = comparison ?? await invoke<TecplotPreview>('preview_tecplot_case', { ...args, frame, points, direction })
      setNative({ preview: rendered, key: comparisonKey })
      if (open) await invoke('open_tecplot_preview', { ...args, template: rendered.template })
    } catch (error) {
      setMessage({ text: String(error), error: true })
    } finally {
      setBusy(false)
    }
  }

  function addPoint(event: MouseEvent<HTMLImageElement>) {
    if (!preview || preview.frame !== frame || locked || issue || points.length >= maxStreamlinePoints) return
    const rect = event.currentTarget.getBoundingClientRect()
    const point = pointFromPicker(preview.bounds, (event.clientX - rect.left) / rect.width, (event.clientY - rect.top) / rect.height)
    setMessage(undefined)
    if (!points.some(([x, y]) => x === point[0] && y === point[1])) setCoordinates(pointText([...points, point]))
  }

  async function importMacro(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0]
    event.currentTarget.value = ''
    if (!file || editingLocked) return
    if (file.size > 1_000_000) {
      setMessage({ text: '请选择 1 MB 以内的录制宏。', error: true })
      return
    }
    setBusy(true)
    try {
      const imported = extractTecplotSeedPoints(await file.text())
      if (!imported.length) throw new Error('宏未包含可读取的单点坐标。可在 Tecplot 逐点录制，或直接填写 X、Y。')
      setCoordinates(pointText(parseStreamlinePoints(pointText([...points, ...imported]))))
      setMessage({ text: `已读取 ${imported.length} 个起点。` })
    } catch (error) {
      setMessage({ text: error instanceof Error ? error.message : String(error), error: true })
    } finally {
      setBusy(false)
    }
  }

  const bounds = preview?.bounds
  const coordinateUnit = units === 'physical' ? 'mm' : 'px'
  const plotWidth = bounds ? Math.min(840, 520 * (bounds[1] - bounds[0]) / (bounds[3] - bounds[2])) : 0

  return <Panel title="流线起点" className="tecplot-panel tecplot-seed-panel">
    <div className="tecplot-seed-toolbar">
      <label className="field"><span>预览帧{preview ? `（共 ${preview.total} 帧）` : ''}</span>
        <input type="number" min={1} max={preview?.total} step={1} value={frame} disabled={editingLocked}
          onChange={event => { onPreview(undefined); setFrame(event.target.value === '' ? '' : event.target.valueAsNumber) }} />
      </label>
      <label className="field"><span>积分方向</span><select value={direction} disabled={editingLocked}
        onChange={event => onEdit({ coordinates, direction: event.target.value as TecplotDirection })}>
        {Object.entries(tecplotDirections).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select></label>
      <button type="button" className="button" disabled={locked || !canPreview}
        onClick={() => { onPreview(undefined); setReload(value => value + 1) }}>
        {preview ? <RefreshCw size={16} /> : <Crosshair size={16} />}
        {pending ? '正在读取预览帧…' : preview ? (matchesFrame ? '重新加载当前帧' : '加载所选帧') : '生成预览'}
      </button>
    </div>
    {preview && bounds && <div className="tecplot-seed-frames" data-comparing={Boolean(comparison)}>
      <figure>
        <figcaption>内置流线预览 · {preview.source}</figcaption>
        <div className="tecplot-streamline-chart" style={{ gridTemplateColumns: `minmax(0, calc(${plotWidth}px + 3rem)) min-content` }}>
          <div className="tecplot-streamline-axes">
            <CoordinateAxis vertical label={`Y (${coordinateUnit})`} low={bounds[2]} high={bounds[3]} />
            <div className="tecplot-seed-picker" data-enabled={matchesFrame && !locked && !issue}>
              <img src={imageSource(preview.pickerPng)} alt="速度场点选图。也可在下方输入 X、Y 坐标。" onClick={addPoint} draggable={false} />
              <StreamlineOverlay bounds={bounds} lines={traces.lines} />
            </div>
            <CoordinateAxis label={`X (${coordinateUnit})`} low={bounds[0]} high={bounds[1]} />
          </div>
          <SpeedLegend palette={preview.palette} levels={preview.levels} range={preview.range} units={preview.units} />
        </div>
      </figure>
      {comparison && <figure className="tecplot-native-compare">
        <figcaption>Tecplot 原生对照 · {comparison.source}</figcaption>
        <img src={imageSource(comparison.previewPng)} alt="Tecplot 原生速度云图与流线预览" />
      </figure>}
    </div>}
    <label className="field"><span>起点坐标（{coordinateUnit}）</span>
      <textarea rows={4} value={coordinates} disabled={editingLocked} placeholder="每行一组 X, Y，例如 120, 160"
        spellCheck={false} onChange={event => setCoordinates(event.target.value)} />
    </label>
    {issue && <small role="alert">{issue}</small>}
    {traces.error && <small role="alert">{traces.error}</small>}
    {matchesFrame && invalid.length > 0 && <small role="status">当前帧自动跳过 {invalid.length} 个无法生成流线的起点。</small>}
    <div className="tecplot-seed-actions">
      <button type="button" className="button" disabled={locked || !matchesFrame || Boolean(issue || nativeUnavailable)}
        title={nativeUnavailable || undefined} aria-expanded={Boolean(comparison)}
        onClick={() => comparison ? setNative(undefined) : void nativePreview(false)}>
        <SplitSquareHorizontal size={16} />{comparison ? '收起 Tecplot 对照' : '与 Tecplot 对照'}</button>
      <button type="button" className="button" disabled={locked || !matchesFrame || Boolean(issue || nativeUnavailable)}
        title={nativeUnavailable || undefined} onClick={() => void nativePreview(true)}>
        <ExternalLink size={16} />在 Tecplot 打开</button>
      <label className="button tecplot-seed-import" data-disabled={editingLocked || Boolean(issue)}>
        <FileUp size={16} />导入录制宏坐标
        <input type="file" accept=".mcr" disabled={editingLocked || Boolean(issue)} onChange={event => void importMacro(event)} />
      </label>
      {canResetSeeds && <button type="button" className="button" disabled={editingLocked}
        onClick={() => { onEdit(null); setMessage(undefined) }}>{global ? '清空全局起点' : '使用全局起点'}</button>}
      {!edited && gridChanged && <button type="button" className="button" disabled={editingLocked}
        onClick={() => onEdit({ coordinates, direction })}>将起点用于当前网格</button>}
    </div>
    {edited && <small role="status">起点修改随{global ? '全局' : '单工况'}配置保存。</small>}
    {!edited && gridChanged && <small role="status">当前速度场的网格与已保存起点的网格不同。</small>}
    {!edited && savedSeeds && savedSeeds.units !== units && <small role="status">已保存起点的坐标单位与当前配置不同。</small>}
    <small>{disabled ? '请检查上方配置后生成预览。' : !canPreview
      ? `请输入 ${preview ? `1–${preview.total} 之间的` : '大于或等于 1 的'}整数帧号。`
      : preview && !matchesFrame ? '帧号更改后自动加载。'
      : preview ? '点击图中有效区域添加起点。'
        : '读取速度云图后，可直接在图上点选起点。'}</small>
    {comparison && <small>两种渲染使用同一速度场和种子。积分细节和箭头位置可能略有差异。</small>}
    {message && <small role={message.error ? 'alert' : 'status'}>{message.text}</small>}
    <details className="tecplot-details"><summary>Tecplot 内手动加流线</summary>
      <small>在左侧 Plot 面板打开 Streamtraces，使用旁边的 Add Streamtrace 工具点选起点。要把坐标带回批处理，请先用 Scripting → Record Macro 开始录制，再单击逐点添加并导入保存的 .mcr。</small>
    </details>
  </Panel>
}
