import { useEffect, useRef, useState, type PointerEvent } from 'react'
import type { CaseImage } from './useConditions'

type Nullable = number | null
type Point = [number, number]
type Vector = [number, number, Nullable, Nullable, Nullable, Nullable, 0 | 1 | 2 | 3]

export interface Trial {
  names: [string, string]
  overlayUrl: string
  vectors: Vector[]
  width: number
  height: number
  roi: number[]
  masks: Point[][]
  autoApplied: boolean
}

const colorVariables = ['--case-empty', '--good', '--case-error', '--case-renderable', '--case-rendered']

export function CalculationCanvas({ image, result, zoom }: { image: CaseImage; result?: Trial; zoom: number }) {
  const viewport = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const pan = useRef<{ x: number; y: number; left: number; top: number }>(null)
  const [size, setSize] = useState({ width: 0, height: 0 })
  const fit = Math.min(size.width / image.width, size.height / image.height)
  const width = Math.max(1, Math.round(image.width * fit * zoom))
  const height = Math.max(1, Math.round(image.height * fit * zoom))

  useEffect(() => {
    const element = viewport.current
    if (!element) return
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect
      if (width && height) setSize({ width, height })
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    const element = viewport.current
    if (!element) return
    element.scrollLeft = (element.scrollWidth - element.clientWidth) / 2
    element.scrollTop = (element.scrollHeight - element.clientHeight) / 2
  }, [width, height])

  useEffect(() => {
    const layer = canvas.current
    if (!layer || !result || result.width !== image.width || result.height !== image.height) return
    const context = layer.getContext('2d')
    if (!context) return
    const ctx = context
    const scaleX = width / image.width
    const scaleY = height / image.height
    const resolution = Math.min(window.devicePixelRatio, 2, 4096 / Math.max(width, height))
    layer.width = width * resolution
    layer.height = height * resolution

    function paint() {
      ctx.setTransform(resolution, 0, 0, resolution, 0, 0)
      ctx.clearRect(0, 0, width, height)
      const tokens = getComputedStyle(document.documentElement)
      const colors = colorVariables.map(key => tokens.getPropertyValue(key).trim())
      const data = result!
      ctx.lineWidth = 1.3
      ctx.setLineDash([5, 4])
      const [x, y, w, h] = data.roi
      if (w > 0 && h > 0) {
        ctx.strokeStyle = colors[0]
        ctx.strokeRect((x - .5) * scaleX, (y - .5) * scaleY, w * scaleX, h * scaleY)
      }
      ctx.strokeStyle = colors[4]
      for (const path of data.masks) {
        ctx.beginPath()
        path.forEach(([px, py], index) => index
          ? ctx.lineTo((px - .5) * scaleX, (py - .5) * scaleY)
          : ctx.moveTo((px - .5) * scaleX, (py - .5) * scaleY))
        ctx.closePath()
        ctx.stroke()
      }
      ctx.setLineDash([])
      const displayed = new Map<number, Vector>()
      const spacing = 19
      const columns = Math.ceil(width / spacing) + 1
      for (const vector of data.vectors) {
        const [x, y, , , , , status] = vector
        if (!status || x == null || y == null) continue
        const cell = Math.floor((x - .5) * scaleX / spacing)
          + columns * Math.floor((y - .5) * scaleY / spacing)
        const previous = displayed.get(cell)
        if (!previous || (previous[6] === 1 && status !== 1)) displayed.set(cell, vector)
      }
      for (const [x, y, u, v, rawU, rawV, status] of displayed.values()) {
        const dx = status === 2 ? rawU : u
        const dy = status === 2 ? rawV : v
        const px = (x - .5) * scaleX
        const py = (y - .5) * scaleY
        ctx.strokeStyle = colors[status]
        ctx.fillStyle = colors[status]
        ctx.beginPath()
        if (dx == null || dy == null || Math.hypot(dx, dy) < .1) {
          ctx.arc(px, py, 2, 0, Math.PI * 2)
          ctx.fill()
          continue
        }
        // A minimum length keeps small displacements readable on a fitted image.
        const vx = dx * scaleX
        const vy = dy * scaleY
        const magnitude = Math.hypot(vx, vy)
        const length = Math.max(6, Math.min(1.15 * spacing, magnitude * 2))
        const ex = px + length * vx / magnitude
        const ey = py + length * vy / magnitude
        const angle = Math.atan2(vy, vx)
        ctx.moveTo(px, py)
        ctx.lineTo(ex, ey)
        ctx.lineTo(ex - 4 * Math.cos(angle - .54), ey - 4 * Math.sin(angle - .54))
        ctx.moveTo(ex, ey)
        ctx.lineTo(ex - 4 * Math.cos(angle + .54), ey - 4 * Math.sin(angle + .54))
        ctx.stroke()
      }
    }
    paint()
    const theme = new MutationObserver(paint)
    theme.observe(document.documentElement, { attributeFilter: ['data-theme'] })
    return () => theme.disconnect()
  }, [result, image.width, image.height, width, height])

  function startPan(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || zoom <= 1) return
    const element = event.currentTarget
    pan.current = { x: event.clientX, y: event.clientY, left: element.scrollLeft, top: element.scrollTop }
    element.setPointerCapture(event.pointerId)
  }

  return <div className="calculation-viewport" data-zoomed={zoom > 1} ref={viewport}
    onPointerDown={startPan} onLostPointerCapture={() => { pan.current = null }}
    onPointerMove={event => {
      if (!pan.current) return
      event.currentTarget.scrollLeft = pan.current.left - event.clientX + pan.current.x
      event.currentTarget.scrollTop = pan.current.top - event.clientY + pan.current.y
    }}>
    <div className="calculation-stage">
      <div className="calculation-image" style={{ width, height }}>
        <img src={image.url} alt="当前粒子图" draggable={false} />
        {result && <canvas ref={canvas} aria-label="矢量与校验状态叠加" />}
      </div>
    </div>
  </div>
}
