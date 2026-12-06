import { useEffect, useState, type MouseEvent } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { Image, Save } from 'lucide-react'
import { Empty, Panel } from '../components'
import type { Condition } from './useConditions'

type Point = [number, number]
type Preview = { url: string; width: number; height: number }
type Circle = { center: Point; radius: number }

function circleThrough(a: Point, b: Point, c: Point): Circle | undefined {
  const [abx, aby] = [b[0] - a[0], b[1] - a[1]]
  const [acx, acy] = [c[0] - a[0], c[1] - a[1]]
  const span = Math.max(Math.hypot(abx, aby), Math.hypot(acx, acy), Math.hypot(acx - abx, acy - aby))
  if (!span) return undefined
  const [bx, by, cx, cy] = [abx / span, aby / span, acx / span, acy / span]
  const cross = bx * cy - by * cx
  // The save command checks the same normalized area against the source dimensions.
  if (Math.abs(cross) < 0.01) return undefined
  const b2 = bx * bx + by * by
  const c2 = cx * cx + cy * cy
  const x = (cy * b2 - by * c2) * span / (2 * cross)
  const y = (bx * c2 - cx * b2) * span / (2 * cross)
  return { center: [a[0] + x, a[1] + y], radius: Math.hypot(x, y) }
}

function imagePoint(event: MouseEvent<HTMLImageElement>, preview: Preview): Point {
  const rect = event.currentTarget.getBoundingClientRect()
  return [
    Math.min(preview.width - 1, Math.max(0, (event.clientX - rect.left) / rect.width * preview.width)),
    Math.min(preview.height - 1, Math.max(0, (event.clientY - rect.top) / rect.height * preview.height)),
  ]
}

export function CaseCalibration({ root, condition, active, disabled, onSaved }: {
  root: string; condition: Condition; active: boolean; disabled: boolean; onSaved: (path: string) => void
}) {
  const [names, setNames] = useState<string[]>()
  const [index, setIndex] = useState(0)
  const [frameText, setFrameText] = useState('1')
  const [image, setImage] = useState<{ sample: string; preview: Preview }>()
  const [method, setMethod] = useState<'segment' | 'circle'>('segment')
  const [points, setPoints] = useState<Point[]>([])
  const [cursor, setCursor] = useState<Point>()
  const [length, setLength] = useState('')
  const [interval, setInterval] = useState('')
  const [message, setMessage] = useState('')
  const [imageError, setImageError] = useState('')
  const [saving, setSaving] = useState(false)
  const sample = names?.[index]
  const preview = image?.sample === sample ? image?.preview : undefined
  const circular = method === 'circle'
  const fittedCircle = circular && points.length === 3 ? circleThrough(points[0], points[1], points[2]) : undefined
  const predicting = circular && points.length >= 2 && !fittedCircle
  const predictedCircle = predicting && cursor ? circleThrough(points[0], points[1], cursor) : undefined
  const visibleCircle = fittedCircle ?? predictedCircle
  const pixels = circular ? (fittedCircle ? 2 * fittedCircle.radius : 0)
    : points.length === 2 ? Math.hypot(points[0][0] - points[1][0], points[0][1] - points[1][1]) : 0
  const millimetres = Number(length)
  const milliseconds = Number(interval)
  const scale = millimetres / pixels
  const fps = condition.captureFps
  const valid = Number.isFinite(scale) && scale > 0 && Number.isFinite(milliseconds) && milliseconds > 0
  const circleIssue = circular && points.length === 3 && !fittedCircle
  const circleHint = ['在同一条圆边上点第一个点。', '沿同一条圆边点第二个点。', '移动鼠标预览圆，再点第三个圆边点。'][points.length]

  useEffect(() => {
    if (!active || names) return
    let live = true
    invoke<string[]>('list_condition_images', { root, name: condition.name }).then(
      result => { if (live) setNames(result) },
      error => { if (live) setImageError(String(error)) },
    )
    return () => { live = false }
  }, [active, root, condition.name, names])

  useEffect(() => {
    if (!active || !sample || preview) return
    let live = true
    invoke<Preview>('preview_condition_image', { root, name: condition.name, sample, detailed: true }).then(
      result => { if (live) setImage({ sample, preview: result }) },
      error => { if (live) setImageError(String(error)) },
    )
    return () => { live = false }
  }, [active, root, condition.name, sample, preview])

  function mark(event: MouseEvent<HTMLImageElement>) {
    if (!preview || disabled || saving) return
    const point = imagePoint(event, preview)
    if (circular && points.length === 1 && Math.hypot(point[0] - points[0][0], point[1] - points[0][1]) < 1) {
      setMessage('第二点请与第一点分开。')
      return
    }
    setPoints(previous => {
      if (circular && previous.length === 3 && !circleThrough(previous[0], previous[1], previous[2])) {
        return [previous[0], previous[1], point]
      }
      return previous.length === (circular ? 3 : 2) ? [point] : [...previous, point]
    })
    setCursor(undefined)
    setMessage('')
  }

  function clearPoints() {
    setPoints([])
    setCursor(undefined)
    setMessage('')
  }

  async function save() {
    if (disabled || saving || !valid || !sample || !preview) return
    setSaving(true)
    try {
      const path = await invoke<string>('save_case_calibration', {
        root, name: condition.name, measurement: { sample, points, lengthMm: millimetres, intervalMs: milliseconds },
      })
      onSaved(path)
      setMessage('已保存工况校准。可在「出图设置」保存物理单位配置。')
    } catch (error) {
      setMessage(String(error))
    } finally {
      setSaving(false)
    }
  }

  return <>
    <Panel title="标定原图" icon={Image} className="case-calibration-preview tecplot-panel">
      <div className="case-calibration-controls">
        <label className="case-calibration-frame"><span>原图序号</span><input type="number" min={1} max={names?.length} value={names?.length ? frameText : ''}
          disabled={disabled || saving || !names?.length} onBlur={() => setFrameText(String(index + 1))} onChange={event => {
            setFrameText(event.target.value)
            const frame = event.target.valueAsNumber
            if (Number.isInteger(frame) && frame >= 1 && frame <= (names?.length ?? 0) && frame !== index + 1) {
              setIndex(frame - 1)
              clearPoints()
              setImageError('')
            }
          }} /><span>/ {names?.length ?? '—'}</span></label>
        <button type="button" className="button" disabled={!points.length || disabled || saving} onClick={clearPoints}>清除测点</button>
        {sample && <small className="case-calibration-filename" title={sample}>{sample}</small>}
      </div>
      {preview ? <div className="case-calibration-image" style={{ aspectRatio: `${preview.width}/${preview.height}`,
        maxWidth: `calc(min(60vh, 720px) * ${preview.width / preview.height})` }}>
        <img src={preview.url} alt={`${sample}，${circular ? '在同一圆边上点选三点' : '点选参考长度的两个端点'}`}
          draggable={false} onClick={mark} onPointerLeave={() => setCursor(undefined)} onPointerMove={event => {
            if (predicting && !disabled && !saving) setCursor(imagePoint(event, preview))
          }} />
        <svg viewBox={`0 0 ${preview.width} ${preview.height}`} preserveAspectRatio="none" aria-hidden="true">
          {!circular && points.length === 2 && <line x1={points[0][0]} y1={points[0][1]} x2={points[1][0]} y2={points[1][1]} />}
          {visibleCircle && <>
            <circle className="case-calibration-circle" data-provisional={!fittedCircle}
              cx={visibleCircle.center[0]} cy={visibleCircle.center[1]} r={visibleCircle.radius} />
            <path className="case-calibration-center" transform={`translate(${visibleCircle.center.join(' ')})`}
              d={`M ${-preview.width / 110} 0 h ${preview.width / 55} M 0 ${-preview.width / 110} v ${preview.width / 55}`} />
          </>}
          {points.map(([x, y], i) => <circle key={i} cx={x} cy={y} r={preview.width / 170} />)}
        </svg>
      </div> : <Empty icon={Image} label={imageError || (sample ? '正在读取原图…' : names ? '此工况没有原图' : '正在查找工况原图…')} />}
    </Panel>
    <Panel title="校准参数" className="case-calibration-settings tecplot-panel">
      <label className="field"><span>校准方式</span><select value={method} disabled={disabled || saving} onChange={event => {
        setMethod(event.target.value === 'circle' ? 'circle' : 'segment')
        clearPoints()
        setLength('')
      }}>
        <option value="segment">两点测距</option>
        <option value="circle">三点取圆</option>
      </select></label>
      <div className="case-calibration-numeric">
        <label className="field"><span>{circular ? '真实直径 (mm)' : '参考长度 (mm)'}</span><input type="number" min="0" step="any" value={length}
          disabled={disabled || saving} onChange={event => setLength(event.target.value)} /></label>
        <label className="field"><span>A/B 间隔 (ms)</span><input type="number" min="0" step="any" value={interval}
          disabled={disabled || saving} onChange={event => setInterval(event.target.value)} /></label>
      </div>
      <button type="button" className="button" disabled={disabled || saving || !fps}
        onClick={() => { if (fps) setInterval(String(1000 / fps)) }}>按拍摄频率填入{fps ? `（${fps} Hz）` : ''}</button>
      {circular ? (circleIssue ? <small role="alert">测点重合或近共线，请在离前两点连线更远的圆边上重选第三点。</small>
        : circleHint && <small>{circleHint}</small>)
        : points.length < 2 && <small>{points.length ? '点选参考长度的另一个端点。' : '在原图上点选参考长度的两个端点。'}</small>}
      <dl className="info case-calibration-summary">
        {circular ? <>
          <div><dt>圆心 (px)</dt><dd>{visibleCircle ? `${fittedCircle ? '' : '约 '}${visibleCircle.center.map(value => value.toFixed(2)).join(', ')}` : '—'}</dd></div>
          <div><dt>像素直径</dt><dd>{visibleCircle ? `${fittedCircle ? '' : '约 '}${(2 * visibleCircle.radius).toFixed(2)} px` : '—'}</dd></div>
        </> : <div><dt>两点间距</dt><dd>{points.length === 2 ? `${pixels.toFixed(2)} px` : '—'}</dd></div>}
        <div><dt>空间分辨率</dt><dd>{Number.isFinite(scale) && scale > 0 ? `${scale.toPrecision(6)} mm/px` : '—'}</dd></div>
      </dl>
      <button type="button" className="button primary" disabled={!valid || !preview || saving || disabled}
        onClick={() => void save()}><Save size={16} />{saving ? '正在保存…' : '保存工况校准'}</button>
      {message && <small role="status">{message}</small>}
    </Panel>
  </>
}
