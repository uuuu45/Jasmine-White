import { useEffect, useMemo, useRef, useState, type ChangeEvent, type MouseEvent } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { Crosshair, ExternalLink, FileUp, RefreshCw, Save, SplitSquareHorizontal } from 'lucide-react'
import { Panel } from '../components'
import { drawTecplotStreamlines, type TecplotFieldGrid, type TecplotStreamlineResult } from './tecplotLocalStreamlines'
import type { TecplotTraceReply, TecplotTraceRequest } from './tecplotLocalStreamlines.worker'
import {
  extractTecplotSeedPoints, maxStreamlinePoints, parseStreamlinePoints, pointFromPicker,
} from './tecplotStreamlinePoints'
import { tecplotDirections, type TecplotDirection, type TecplotPoint, type TecplotPreview, type TecplotSeedSelection } from './workbenchTecplot'
import type { TecplotProfile } from './tecplotSpeedSettings'

const imageSource = (content: string) => `data:image/png;base64,${content}`
const pointText = (points: TecplotPoint[]) => points.map(([x, y]) => `${x}, ${y}`).join('\n')
const axisNumber = new Intl.NumberFormat('en', { maximumSignificantDigits: 6 })
let previewQueue: Promise<void> = Promise.resolve()

type FieldPreview = Omit<TecplotPreview, 'invalidSeeds' | 'previewPng' | 'template'> & {
  field: TecplotFieldGrid
  levels: number[]
  palette: [number, number, number][]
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

function parseCoordinates(coordinates: string) {
  try {
    return { points: parseStreamlinePoints(coordinates), issue: '' }
  } catch (error) {
    return { points: [], issue: error instanceof Error ? error.message : String(error) }
  }
}

interface EditorProps {
  root: string
  name: string
  units: FieldPreview['units']
  caseSelection?: TecplotSeedSelection | null
  experimentSelection?: TecplotSeedSelection | null
  disabled: boolean
  nativeUnavailable: string
  onSaved: (profile: TecplotProfile, global: boolean) => void
}

export function TecplotStreamlineEditor({ root, name, units, caseSelection, experimentSelection, disabled, nativeUnavailable, onSaved }: EditorProps) {
  const inherited = experimentSelection?.units === units ? experimentSelection : undefined
  const selection = caseSelection ?? inherited
  const [direction, setDirection] = useState<TecplotDirection>(selection?.direction ?? 'both')
  const [coordinates, setCoordinates] = useState(() => pointText(selection?.points ?? []))
  const [frame, setFrame] = useState<number | ''>(1)
  const [reload, setReload] = useState(0)
  const [pending, setPending] = useState(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<{ text: string; error?: boolean }>()
  const [preview, setPreview] = useState<FieldPreview>()
  const [native, setNative] = useState<{ preview: TecplotPreview; key: string }>()
  const { points, issue } = useMemo(() => parseCoordinates(coordinates), [coordinates])
  const matchesFrame = Boolean(preview && preview.frame === frame)
  const traces = useTraces(preview?.field, points, direction)
  const invalid = traces.result?.invalidSeeds ?? []
  const comparisonKey = `${frame}:${direction}:${pointText(points)}`
  const comparison = native?.key === comparisonKey ? native.preview : undefined
  const canPreview = typeof frame === 'number' && Number.isInteger(frame) && frame >= 1 && (!preview || frame <= preview.total)
  const locked = disabled || pending || busy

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
          const rendered = await invoke<FieldPreview>('preview_tecplot_field', { root, case: name, frame })
          if (!superseded) setPreview(rendered)
        } catch (error) {
          if (!superseded) setMessage({ text: String(error), error: true })
        } finally {
          setPending(false)
        }
      })
    }, 250)
    return () => {
      superseded = true
      window.clearTimeout(timer)
    }
  }, [root, name, frame, disabled, canPreview, reload])

  const canSave = !locked && matchesFrame && Boolean(traces.result && points.length && !issue && !invalid.length)

  async function saveSelection(global: boolean, clear = false) {
    if (locked || (!clear && !canSave)) return
    setBusy(true)
    setMessage(undefined)
    try {
      const next = clear || !preview ? null : { units: preview.units, grid: preview.grid, points, direction }
      const profile = await invoke<TecplotProfile>('save_tecplot_streamlines', { root, case: name, global, selection: next })
      if (clear ? !global || !caseSelection : global && caseSelection) {
        const effective = global ? caseSelection : inherited
        setCoordinates(pointText(effective?.points ?? []))
        setDirection(effective?.direction ?? 'both')
        setNative(undefined)
      }
      onSaved(profile, global)
      const scope = global ? '全局' : '当前工况'
      setMessage({ text: clear ? `已清除${scope}起点。` : `已保存 ${points.length} 个${scope}起点。` })
    } catch (error) {
      setMessage({ text: String(error), error: true })
    } finally {
      setBusy(false)
    }
  }

  async function nativePreview(open: boolean) {
    if (locked || !matchesFrame || issue || nativeUnavailable) return
    setBusy(true)
    setMessage(undefined)
    try {
      const rendered = comparison ?? await invoke<TecplotPreview>('preview_tecplot_case', { root, case: name, frame, points, direction })
      setNative({ preview: rendered, key: comparisonKey })
      if (open) await invoke('open_tecplot_preview', { root, case: name, template: rendered.template })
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
    if (!file || locked) return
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
  const unitsChanged = Boolean(preview && selection && preview.units !== selection.units)
  const gridChanged = Boolean(preview && caseSelection && preview.grid !== caseSelection.grid)
  const plotWidth = bounds ? Math.min(840, 520 * (bounds[1] - bounds[0]) / (bounds[3] - bounds[2])) : 0

  return <Panel title="流线起点" className="tecplot-panel tecplot-seed-panel">
    <div className="tecplot-seed-toolbar">
      <label className="field"><span>预览帧{preview ? `（共 ${preview.total} 帧）` : ''}</span>
        <input type="number" min={1} max={preview?.total} step={1} value={frame} disabled={disabled || busy}
          onChange={event => setFrame(event.target.value === '' ? '' : event.target.valueAsNumber)} />
      </label>
      <label className="field"><span>积分方向</span><select value={direction} disabled={locked}
        onChange={event => setDirection(event.target.value as TecplotDirection)}>
        {Object.entries(tecplotDirections).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select></label>
      <button type="button" className="button" disabled={locked || !canPreview} onClick={() => setReload(value => value + 1)}>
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
    <label className="field"><span>起点坐标{preview || selection ? `（${coordinateUnit}）` : ''}</span>
      <textarea rows={4} value={coordinates} disabled={locked} placeholder="每行一组 X, Y，例如 120, 160"
        spellCheck={false} onChange={event => { setCoordinates(event.target.value); setMessage(undefined) }} />
    </label>
    {issue && <small role="alert">{issue}</small>}
    {traces.error && <small role="alert">{traces.error}</small>}
    {invalid.length > 0 && <small role="alert">起点 {invalid.map(index => index + 1).join('、')} 在当前帧无法生成流线，请调整坐标。</small>}
    {(unitsChanged || gridChanged) && <small role="status">单位、网格或校准与已保存起点不同。请按当前 {coordinateUnit} 坐标检查起点位置，再次保存以确认。</small>}
    <div className="tecplot-seed-actions">
      <button type="button" className="button primary" disabled={!canSave}
        onClick={() => void saveSelection(true)}><Save size={16} />保存为全局起点</button>
      <button type="button" className="button" disabled={!canSave}
        onClick={() => void saveSelection(false)}>保存当前工况起点</button>
      <button type="button" className="button" disabled={locked || !matchesFrame || Boolean(issue || nativeUnavailable)}
        title={nativeUnavailable || undefined} aria-expanded={Boolean(comparison)}
        onClick={() => comparison ? setNative(undefined) : void nativePreview(false)}>
        <SplitSquareHorizontal size={16} />{comparison ? '收起 Tecplot 对照' : '与 Tecplot 对照'}</button>
      <button type="button" className="button" disabled={locked || !matchesFrame || Boolean(issue || nativeUnavailable)}
        title={nativeUnavailable || undefined} onClick={() => void nativePreview(true)}>
        <ExternalLink size={16} />在 Tecplot 打开</button>
      <label className="button tecplot-seed-import" data-disabled={locked || Boolean(issue)}>
        <FileUp size={16} />导入录制宏坐标
        <input type="file" accept=".mcr" disabled={locked || Boolean(issue)} onChange={event => void importMacro(event)} />
      </label>
      {caseSelection && <button type="button" className="button" disabled={locked}
        onClick={() => void saveSelection(false, true)}>{inherited ? '继承全局起点' : '清除当前工况起点'}</button>}
      {experimentSelection && <button type="button" className="button" disabled={locked}
        onClick={() => void saveSelection(true, true)}>清除全局起点</button>}
    </div>
    {selection && <small>{caseSelection ? '当前工况使用单独保存的起点。' : '当前工况继承全局起点。'}已保存 {selection.points.length} 个点。</small>}
    {!caseSelection && experimentSelection && !inherited && <small role="status">全局起点的坐标单位与当前工况不同，请单独设置起点。</small>}
    <small>{disabled ? '修改出图参数后，请先保存配置再生成预览。' : !canPreview
      ? `请输入 ${preview ? `1–${preview.total} 之间的` : '大于或等于 1 的'}整数帧号。`
      : preview && !matchesFrame ? '帧号更改后自动加载。'
      : preview ? '点击图中有效区域添加起点。全局起点用于未单独设置且坐标单位相同的工况。'
        : '读取速度云图后，可直接在图上点选起点。'}</small>
    {comparison && <small>两种渲染使用同一速度场和种子。积分细节和箭头位置可能略有差异。</small>}
    {message && <small role={message.error ? 'alert' : 'status'}>{message.text}</small>}
    <details className="tecplot-details"><summary>Tecplot 内手动加流线</summary>
      <small>在左侧 Plot 面板打开 Streamtraces，使用旁边的 Add Streamtrace 工具点选起点。要把坐标带回批处理，请先用 Scripting → Record Macro 开始录制，再单击逐点添加并导入保存的 .mcr。</small>
    </details>
  </Panel>
}
