import { useState, type ChangeEvent, type MouseEvent } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { Crosshair, ExternalLink, FileUp, RefreshCw, Save } from 'lucide-react'
import { Panel } from '../components'
import {
  extractTecplotSeedPoints, maxStreamlinePoints, parseStreamlinePoints, pointFromPicker,
} from './tecplotStreamlinePoints'
import { tecplotDirections, type TecplotDirection, type TecplotPoint, type TecplotPreview, type TecplotSeedSelection } from './workbenchTecplot'
import type { TecplotProfile } from './tecplotSpeedSettings'

const imageSource = (content: string) => `data:image/png;base64,${content}`
const pointText = (points: TecplotPoint[]) => points.map(([x, y]) => `${x}, ${y}`).join('\n')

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
  selection?: TecplotSeedSelection | null
  disabled: boolean
  onSaved: (profile: TecplotProfile) => void
}

export function TecplotStreamlineEditor({ root, name, selection, disabled, onSaved }: EditorProps) {
  const [direction, setDirection] = useState<TecplotDirection>(selection?.direction ?? 'both')
  const [coordinates, setCoordinates] = useState(() => pointText(selection?.points ?? []))
  const [frame, setFrame] = useState<number | ''>(1)
  const [pending, setPending] = useState(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<{ text: string; error?: boolean }>()
  const [render, setRender] = useState<{ preview: TecplotPreview; points: string; direction: TecplotDirection }>()
  const { points, issue } = parseCoordinates(coordinates)
  const preview = render?.preview
  const matchesPreview = Boolean(render && render.preview.frame === frame && render.points === pointText(points) && render.direction === direction)
  const invalid = matchesPreview ? preview?.invalidSeeds ?? [] : []
  const canPreview = typeof frame === 'number' && Number.isInteger(frame) && frame >= 1 && (!preview || frame <= preview.total)
  const locked = disabled || pending || busy

  async function previewFrame() {
    if (locked || issue || !canPreview || typeof frame !== 'number') return
    setPending(true)
    setMessage(undefined)
    try {
      const preview = await invoke<TecplotPreview>('preview_tecplot_case', { root, case: name, frame, points, direction })
      setRender({ preview, points: pointText(points), direction })
      setFrame(preview.frame)
    } catch (error) {
      setMessage({ text: String(error), error: true })
    } finally {
      setPending(false)
    }
  }

  async function saveSelection(clear: boolean) {
    if (locked || (!clear && (!preview || !matchesPreview || !points.length || invalid.length || issue))) return
    setBusy(true)
    setMessage(undefined)
    try {
      const selection = clear || !preview ? null : { units: preview.units, grid: preview.grid, points, direction }
      const profile = await invoke<TecplotProfile>('save_tecplot_streamlines', { root, case: name, selection })
      if (clear) {
        setCoordinates('')
        setRender(undefined)
      }
      onSaved(profile)
      setMessage({ text: clear ? '已清除本工况的流线起点。' : `已保存 ${points.length} 个流线起点。` })
    } catch (error) {
      setMessage({ text: String(error), error: true })
    } finally {
      setBusy(false)
    }
  }

  async function openNative() {
    if (!preview || locked || !matchesPreview) return
    setBusy(true)
    setMessage(undefined)
    try {
      await invoke('open_tecplot_preview', { root, case: name, template: preview.template })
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
      setMessage({ text: `已读取 ${imported.length} 个起点，请刷新预览确认。` })
    } catch (error) {
      setMessage({ text: error instanceof Error ? error.message : String(error), error: true })
    } finally {
      setBusy(false)
    }
  }

  const bounds = preview?.bounds
  const coordinateUnit = (preview?.units ?? selection?.units) === 'physical' ? 'mm' : 'px'
  const gridChanged = Boolean(preview && selection && (preview.units !== selection.units || preview.grid !== selection.grid))

  return <Panel title="流线起点" className="tecplot-panel tecplot-seed-panel">
    <div className="tecplot-seed-toolbar">
      <label className="field"><span>预览帧{preview ? `（共 ${preview.total} 帧）` : ''}</span>
        <input type="number" min={1} max={preview?.total} step={1} value={frame} disabled={locked}
          onChange={event => setFrame(event.target.value === '' ? '' : event.target.valueAsNumber)} />
      </label>
      <label className="field"><span>积分方向</span><select value={direction} disabled={locked}
        onChange={event => setDirection(event.target.value as TecplotDirection)}>
        {Object.entries(tecplotDirections).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select></label>
      <button type="button" className="button" disabled={locked || !canPreview || Boolean(issue)} onClick={() => void previewFrame()}>
        {preview ? <RefreshCw size={16} /> : <Crosshair size={16} />}
        {pending ? '正在生成预览…' : preview ? '刷新流线预览' : '生成预览'}
      </button>
    </div>
    {preview && <div className="tecplot-seed-frames">
      <figure>
        <figcaption>点选起点 · {preview.source}</figcaption>
        <div className="tecplot-seed-picker">
          <img src={imageSource(preview.pickerPng)} alt="速度场点选图。也可在下方输入 X、Y 坐标。" onClick={addPoint} draggable={false} />
          {bounds && points.map(([x, y], index) => {
            const [left, right, top, bottom] = bounds
            if (x < left || x > right || y < top || y > bottom) return null
            return <span aria-hidden="true" className="tecplot-seed-marker" data-invalid={invalid.includes(index)} key={index}
              style={{ left: `${100 * (x - left) / (right - left)}%`, top: `${100 * (y - top) / (bottom - top)}%` }}>{index + 1}</span>
          })}
        </div>
      </figure>
      <figure>
        <figcaption>{matchesPreview ? 'Tecplot 预览' : '上次生成的 Tecplot 预览'} · {preview.range.join(' 至 ')} {preview.units === 'physical' ? 'mm/s' : 'px/帧'}</figcaption>
        <img src={imageSource(preview.previewPng)} alt="Tecplot 速度云图与流线预览" />
      </figure>
    </div>}
    <label className="field"><span>起点坐标{preview || selection ? `（${coordinateUnit}）` : ''}</span>
      <textarea rows={4} value={coordinates} disabled={locked} placeholder="每行一组 X, Y，例如 120, 160"
        spellCheck={false} onChange={event => { setCoordinates(event.target.value); setMessage(undefined) }} />
    </label>
    {issue && <small role="alert">{issue}</small>}
    {invalid.length > 0 && <small role="alert">起点 {invalid.map(index => index + 1).join('、')} 在当前帧无法生成流线。请调整坐标后刷新。</small>}
    {gridChanged && <small role="status">网格或校准与已保存布局不同。请按当前 {coordinateUnit} 坐标检查起点位置，再次保存以确认。</small>}
    <div className="tecplot-seed-actions">
      <button type="button" className="button primary" disabled={locked || !matchesPreview || !points.length || Boolean(issue) || invalid.length > 0}
        onClick={() => void saveSelection(false)}><Save size={16} />保存当前工况起点</button>
      <button type="button" className="button" disabled={locked || !matchesPreview} onClick={() => void openNative()}>
        <ExternalLink size={16} />在 Tecplot 打开</button>
      <label className="button tecplot-seed-import" data-disabled={locked || Boolean(issue)}>
        <FileUp size={16} />导入录制宏坐标
        <input type="file" accept=".mcr" disabled={locked || Boolean(issue)} onChange={event => void importMacro(event)} />
      </label>
      {Boolean(selection?.points.length) && <button type="button" className="button" disabled={locked || Boolean(points.length) || Boolean(issue)}
        onClick={() => void saveSelection(true)}>清除已保存起点</button>}
    </div>
    <small>{disabled ? '修改出图参数后，请先保存配置再生成预览。' : preview && !matchesPreview
      ? '起点、帧或方向已调整。刷新预览后可确认保存。'
      : `当前 ${points.length} 个点，工况已保存 ${selection?.points.length ?? 0} 个点。`}</small>
    {message && <small role={message.error ? 'alert' : 'status'}>{message.text}</small>}
    <details className="tecplot-details"><summary>Tecplot 内手动加流线</summary>
      <small>在左侧 Plot 面板打开 Streamtraces，使用旁边的 Add Streamtrace 工具点选起点。要把坐标带回批处理，请先用 Scripting → Record Macro 开始录制，再单击逐点添加并导入保存的 .mcr。</small>
    </details>
  </Panel>
}
