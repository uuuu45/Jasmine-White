import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { Expand, Image, Maximize2, Minimize2, MousePointer2, Pentagon, Redo2, RotateCcw, Scan, SquarePen, Undo2, ZoomIn, ZoomOut } from 'lucide-react'
import { Empty } from '../components'
import type { CaseImage } from './useConditions'
import { constrain, editPolygon, hitGeometry, modes, polygonContains, rectangle, samePick, type Geometry, type Pick, type Point, type Rectangle, type Tool } from './maskGeometry'

interface CanvasProps {
  image?: CaseImage
  filename?: string
  geometry: Geometry
  tool: Tool
  selectTool: (tool: Tool) => void
  selected: number
  select: (index: number) => void
  hidden: number[]
  display: { roi: boolean; mask: boolean; points: boolean; opacity: number; fit: boolean; brightness: number }
  vertices: Pick[]
  edges: Pick[]
  selectVertices: (picks: Pick[]) => void
  selectEdges: (picks: Pick[]) => void
  draft: Point[]
  setDraft: (points: Point[]) => void
  finish: (points?: Point[]) => void
  remove: () => void
  undo: () => void
  redo: () => void
  canUndo: boolean
  canRedo: boolean
  change: (geometry: Geometry, validate?: boolean) => void
  offset: (edge: Pick, delta: Point) => void
  shortcut: (key: string) => boolean
  review: string
  expanded: boolean
  setExpanded: (value: boolean) => void
  fitWindow: () => void
  save: (action: 'save' | 'apply') => void
  showOverlay: boolean
  busy: boolean
  error: string
}

type Drag =
  | { mode: 'pan'; start: Point; origin: Point; selectOnClick: boolean }
  | { mode: 'roi'; start: Point; handle?: Point }
  | { mode: 'vertex' | 'edge'; start: Point; pick: Pick }

const toolbar = [
  ['roi', Scan], ['mask', Pentagon], ['edit', SquarePen], ['pan', MousePointer2],
] as const
const points = (positions: Point[]) => positions.map(p => p.join(',')).join(' ')
const margin = 16
const samePoint = (a: Point, b: Point) => Math.hypot(a[0]-b[0], a[1]-b[1]) <= 1e-9
const handleDirections: Point[] = [[-1,-1],[0,-1],[1,-1],[1,0],[1,1],[0,1],[-1,1],[-1,0]]
const handleCursors = ['nwse-resize','ns-resize','nesw-resize','ew-resize','nwse-resize','ns-resize','nesw-resize','ew-resize']
const handles = (r: Rectangle): Point[] => {
  const [x, y, right, bottom] = r
  const midX = (x + right) / 2
  const midY = (y + bottom) / 2
  return [[x,y],[midX,y],[right,y],[right,midY],[right,bottom],[midX,bottom],[x,bottom],[x,midY]]
}

export function PivMaskCanvas(props: CanvasProps) {
  const { image, geometry, display, tool, review, busy } = props
  const panel = useRef<HTMLElement>(null)
  const viewport = useRef<HTMLDivElement>(null)
  const surface = useRef<SVGSVGElement>(null)
  const gesture = useRef<Drag | undefined>(undefined)
  const addedMaskPoint = useRef(false)
  const space = useRef(false)
  const [dimensions, setDimensions] = useState<Point>([1,1])
  const [pan, setPan] = useState<Point>([0,0])
  const [zoom, setZoom] = useState(1)
  const [pointer, setPointer] = useState<Point>()
  const [temporary, setTemporary] = useState<Geometry>()
  const [menu, setMenu] = useState<Point>()
  const rendered = temporary ?? geometry
  const fit = image && display.fit ? Math.min(Math.max(1, dimensions[0] - 2 * margin) / image.width,
    Math.max(1, dimensions[1] - 2 * margin) / image.height) : 1
  const scale = (fit || 1) * zoom
  const x = image ? (dimensions[0] - image.width * scale) / 2 + pan[0] : 0
  const y = image ? (dimensions[1] - image.height * scale) / 2 + pan[1] : 0

  useEffect(() => {
    const element = viewport.current
    if (!element) return
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect
      if (width > 1 && height > 1) setDimensions([width, height])
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  useEffect(() => {
    const element = viewport.current
    if (!element) return
    function wheel(event: WheelEvent) {
      if (!image) return
      event.preventDefault()
      const rect = element!.getBoundingClientRect()
      zoomAt(event.deltaY < 0 ? 1.18 : 1 / 1.18, [event.clientX - rect.left, event.clientY - rect.top])
    }
    element.addEventListener('wheel', wheel, { passive: false })
    return () => element.removeEventListener('wheel', wheel)
  })

  function zoomAt(factor: number, anchor: Point = [dimensions[0] / 2, dimensions[1] / 2]) {
    const next = Math.min(24, Math.max(.2, zoom * factor))
    const ratio = next / zoom
    setPan([pan[0] + (1 - ratio) * (anchor[0] - dimensions[0] / 2 - pan[0]),
      pan[1] + (1 - ratio) * (anchor[1] - dimensions[1] / 2 - pan[1])])
    setZoom(next)
  }

  useEffect(() => {
    if (props.expanded) panel.current?.scrollIntoView({ block: 'start' })
  }, [props.expanded])

  function resetView() { setPan([0,0]); setZoom(1); props.fitWindow() }
  function originalSize() { setPan([0,0]); setZoom(1 / (fit || 1)) }
  function origin(event: PointerEvent<SVGSVGElement>): Point {
    const bounds = event.currentTarget.getBoundingClientRect()
    return [(event.clientX - bounds.left - x) / scale, (event.clientY - bounds.top - y) / scale]
  }
  function clamp(point: Point): Point {
    return image ? [Math.max(0, Math.min(image.width - 1, point[0])), Math.max(0, Math.min(image.height - 1, point[1]))] : point
  }
  function inside(p: Point) { return image && p[0]>=0 && p[1]>=0 && p[0]<image.width && p[1]<image.height }

  function handleDrag(drag: Drag, p: Point, shift: boolean): Geometry | undefined {
    if (drag.mode === 'roi') {
      if (!drag.handle || !geometry.roi) return { ...geometry, roi: rectangle(clamp(drag.start), clamp(p)) }
      const [a,b,c,d] = geometry.roi
      const [hx,hy] = drag.handle
      const [x,y] = clamp([
        Math.round((hx < 0 ? a : c) + p[0] - drag.start[0]),
        Math.round((hy < 0 ? b : d) + p[1] - drag.start[1]),
      ])
      const next: Rectangle = [hx < 0 ? Math.min(c - 1, x) : a, hy < 0 ? Math.min(d - 1, y) : b,
        hx > 0 ? Math.max(a + 1, x) : c, hy > 0 ? Math.max(b + 1, y) : d]
      return { ...geometry, roi: next }
    }
    if (drag.mode === 'vertex') {
      const [i,j] = drag.pick
      const target = shift ? constrain(drag.start, p) : p
      return editPolygon(geometry, i, polygon => ({ ...polygon, points: polygon.points.map((prior,k) => k === j ? target : prior) }))
    }
  }

  function pointerDown(event: PointerEvent<SVGSVGElement>) {
    setMenu(undefined)
    addedMaskPoint.current = false
    event.currentTarget.focus()
    const point = origin(event)
    const capture = (drag: Drag) => {
      gesture.current = drag
      event.currentTarget.setPointerCapture(event.pointerId)
    }
    if (event.button === 1 || (event.button === 0 && (space.current || tool === 'pan' || review))) {
      event.preventDefault()
      capture({ mode: 'pan', start: [event.clientX,event.clientY], origin: pan, selectOnClick: tool === 'pan' && event.button === 0 && !space.current && !review && !busy })
      return
    }
    if (event.button !== 0 || busy || review || !image) return
    if (tool === 'roi' || tool === 'edit') {
      const roi = geometry.roi
      let handle: Point | undefined
      if (roi && display.roi && display.points) {
        let closest = 9 / scale
        handles(roi).forEach(([hx, hy], index) => {
          const distance = Math.hypot(hx - point[0], hy - point[1])
          if (distance < closest) {
            closest = distance
            handle = handleDirections[index]
          }
        })
      }
      if (handle || tool === 'roi') {
        capture({ mode: 'roi', start: point, handle })
        return
      }
    }
    const p = clamp(point)
    if (tool === 'mask') {
      const [first] = props.draft
      const previous = props.draft.at(-1)
      const vertex = clamp(event.shiftKey && previous ? constrain(previous, point) : point)
      if (props.draft.length < 5000 && (!previous || !samePoint(previous, vertex)) && (!first || !samePoint(first, vertex))) {
        props.setDraft([...props.draft, vertex])
        addedMaskPoint.current = true
      }
    } else if (tool === 'edit' && display.mask) {
      const { vertex, edge } = hitGeometry(geometry.polygons, props.hidden, point, 9 / scale)
      const hit = vertex ?? edge
      if (!hit) { props.select(-1); props.selectVertices([]); props.selectEdges([]); return }
      props.select(hit[0])
      const group = vertex ? props.vertices : props.edges
      const toggled = group.some(item => samePick(item, hit)) ? group.filter(item => !samePick(item, hit))
        : vertex || group.length < 2 ? [...group, hit] : group
      props.selectVertices(vertex ? (event.ctrlKey ? toggled : [hit]) : [])
      props.selectEdges(edge && !vertex ? (event.ctrlKey ? toggled : [hit]) : [])
      if (event.ctrlKey) return
      const polygon = geometry.polygons[hit[0]]
      if (vertex && polygon.fixed_vertices.includes(hit[1])) return
      capture({ mode: vertex ? 'vertex' : 'edge', start: vertex ? polygon.points[hit[1]] : p, pick: hit })
    }
  }

  function pointerMove(event: PointerEvent<SVGSVGElement>) {
    const p = origin(event)
    const project = !review && !busy && (tool === 'roi' || tool === 'mask')
    setPointer(inside(p) || project ? clamp(p) : undefined)
    const drag = gesture.current
    if (drag?.mode === 'pan') {
      setPan([drag.origin[0] + event.clientX - drag.start[0], drag.origin[1] + event.clientY - drag.start[1]])
    } else if (drag) { setTemporary(handleDrag(drag, drag.mode === 'roi' ? p : clamp(p), event.shiftKey)) }
  }

  function pointerUp(event: PointerEvent<SVGSVGElement>) {
    const drag = gesture.current
    gesture.current = undefined
    setTemporary(undefined)
    if (!drag) return
    if (drag.mode === 'pan') {
      if (drag.selectOnClick && Math.hypot(event.clientX - drag.start[0], event.clientY - drag.start[1]) < 3) {
        const point = origin(event)
        let selected = -1
        if (display.mask) geometry.polygons.forEach((p,i) => {
          if (!props.hidden.includes(i) && polygonContains(p.points,point)) selected = i
        })
        props.select(selected)
        props.selectVertices([])
        props.selectEdges([])
      }
      return
    }
    const point = origin(event)
    const p = drag.mode === 'roi' ? point : clamp(point)
    if (!dragHasMoved(drag, p)) return
    if (drag.mode === 'edge') props.offset(drag.pick, [p[0] - drag.start[0], p[1] - drag.start[1]])
    else {
      const candidate = handleDrag(drag, p, event.shiftKey)
      const roi = candidate?.roi
      if (candidate && (drag.mode !== 'roi' || (roi && roi[0] < roi[2] && roi[1] < roi[3]))) props.change(candidate, drag.mode !== 'roi')
    }
  }
  function dragHasMoved(drag: Exclude<Drag, { mode: 'pan' }>, p: Point) {
    return Math.hypot(p[0]-drag.start[0],p[1]-drag.start[1]) * scale > 2
  }

  function insert(event: React.MouseEvent<SVGSVGElement>) {
    if (busy || review || !image) return
    if (tool === 'mask') { props.finish(addedMaskPoint.current ? props.draft.slice(0,-1) : props.draft); return }
    if (tool !== 'edit') return
    const bounds = event.currentTarget.getBoundingClientRect()
    const p = clamp([(event.clientX - bounds.left - x) / scale, (event.clientY - bounds.top - y) / scale])
    const { edge, vertex } = hitGeometry(geometry.polygons, props.hidden, p, 8 / scale)
    if (!edge || vertex) return
    const [i,j] = edge
    props.change(editPolygon(geometry, i, polygon => ({ ...polygon,
      points: [...polygon.points.slice(0,j+1),p,...polygon.points.slice(j+1)],
      fixed_vertices: polygon.fixed_vertices.map(k => k > j ? k + 1 : k),
    })), true)
  }

  function keyDown(event: KeyboardEvent<SVGSVGElement>) {
    const key = event.key.toLowerCase()
    const cmd = event.ctrlKey || event.metaKey
    let handled = true
    if (key === ' ') space.current = true
    else if (key === 'f') resetView()
    else if (cmd && key === '1') originalSize()
    else if (cmd && key === 'z') { if (event.shiftKey) props.redo(); else props.undo() }
    else if (cmd && key === 'y') props.redo()
    else if (cmd && (key === 's' || key === 'e')) props.save(key === 's' ? 'save' : 'apply')
    else if (key === 'escape') { setMenu(undefined); props.setDraft([]); props.selectVertices([]); props.selectEdges([]) }
    else if (!busy && !review && key === 'enter' && tool === 'mask') props.finish()
    else if (!busy && !review && key === 'backspace' && tool === 'mask') props.setDraft(props.draft.slice(0,-1))
    else if (!busy && !review && key === 'delete') props.remove()
    else handled = props.shortcut(key)
    if (handled) event.preventDefault()
  }

  const roi = rendered.roi
  const polygonStyle = { fillOpacity: display.opacity / 100 }
  const radius = 4 / scale
  return <section ref={panel} className="panel mask-canvas-panel" aria-label="ROI 与 Mask 工作区">
    <div className="mask-toolbar">
      <div className="mask-tools">
        {toolbar.map(([mode, Icon]) => <button type="button" className="button" key={mode} aria-pressed={mode === tool}
          disabled={(!image || Boolean(review) || busy) && mode !== 'pan'} onClick={() => { props.selectTool(mode); surface.current?.focus() }}>
          <Icon size={15} />{modes[mode]}</button>)}
      </div>
      <div className="mask-tools">
        <button type="button" className="button" aria-label="放大" title="放大" disabled={!image} onClick={() => zoomAt(1.25)}><ZoomIn size={16} /></button>
        <button type="button" className="button" aria-label="缩小" title="缩小" disabled={!image} onClick={() => zoomAt(.8)}><ZoomOut size={16} /></button>
        <button type="button" className="button" aria-label="适合窗口" title="适合窗口 (F)" disabled={!image} onClick={resetView}><Expand size={16} /></button>
        <button type="button" className="button" aria-label="原始尺寸" title="原始尺寸 (Ctrl+1)" disabled={!image} onClick={originalSize}>1:1</button>
        <button type="button" className="button" aria-pressed={props.expanded}
          title={props.expanded ? '恢复三栏' : '展开画布'} onClick={() => props.setExpanded(!props.expanded)}>
          {props.expanded ? <Minimize2 size={16} /> : <Maximize2 size={16} />}{props.expanded ? '恢复三栏' : '展开画布'}
        </button>
        <button type="button" className="button" aria-label="撤销" title="撤销 (Ctrl+Z)" disabled={!props.canUndo || busy} onClick={props.undo}><Undo2 size={16} /></button>
        <button type="button" className="button" aria-label="重做" title="重做 (Ctrl+Y)" disabled={!props.canRedo || busy} onClick={props.redo}><Redo2 size={16} /></button>
        <button type="button" className="button" aria-label="重置视图" title="重置视图" disabled={!image} onClick={resetView}><RotateCcw size={16} /></button>
      </div>
    </div>
    <div className="mask-viewport" ref={viewport} data-tool={review ? 'pan' : tool}>
      {image ? <svg ref={surface} tabIndex={0} aria-label="ROI 与 Mask 编辑画布" data-testid="mask-surface"
        viewBox={`0 0 ${dimensions[0]} ${dimensions[1]}`} onPointerDown={pointerDown} onPointerMove={pointerMove}
        onPointerUp={pointerUp} onPointerCancel={() => { gesture.current = undefined; setTemporary(undefined) }}
        onPointerLeave={() => setPointer(undefined)} onDoubleClick={insert}
        onContextMenu={event => {
          event.preventDefault()
          if (review || busy) return
          if (tool === 'mask') props.finish()
          if (tool === 'edit' && (props.edges.length || props.vertices.length || props.selected >= 0)) {
            const bounds = event.currentTarget.getBoundingClientRect()
            setMenu([Math.max(0, Math.min(bounds.width - 148, event.clientX - bounds.left)),
              Math.max(0, Math.min(bounds.height - 198, event.clientY - bounds.top))])
          }
        }}
        onKeyDown={keyDown} onKeyUp={event => { if (event.key === ' ') space.current = false }} onBlur={() => { space.current = false }}>
        <g transform={`translate(${x} ${y}) scale(${scale})`} data-image-transform="true">
          <image href={review || image.url} data-editor-image="true" width={image.width} height={image.height} preserveAspectRatio="none"
            style={review ? { imageRendering: 'pixelated' } : { filter: `brightness(${2 ** (display.brightness / 25)})` }} />
          {!review && props.showOverlay && <>
            <svg width={image.width} height={image.height} overflow="hidden">
              {display.mask && rendered.polygons.map((polygon, i) => !props.hidden.includes(i) && <g key={i} className="mask-shape" data-selected={i === props.selected}>
                <polygon points={points(polygon.points)} style={polygonStyle} />
                {props.edges.map(([index,j], k) => index === i && <line key={j} className={k ? 'mask-target-line' : 'mask-reference-line'}
                  x1={polygon.points[j][0]} y1={polygon.points[j][1]} x2={polygon.points[(j+1)%polygon.points.length][0]} y2={polygon.points[(j+1)%polygon.points.length][1]} />)}
                {display.points && polygon.points.map(([px,py],j) => <circle key={j} cx={px} cy={py} r={polygon.fixed_vertices.includes(j) ? radius * 1.25 : radius}
                  data-fixed={polygon.fixed_vertices.includes(j)} data-selected={props.vertices.some(item => samePick(item,[i,j]))} />)}
              </g>)}
              {props.draft.length > 0 && <g className="mask-draft">
                <polyline points={points(pointer ? [...props.draft,pointer] : props.draft)} />
                {display.points && props.draft.map(([px,py],j) => <circle key={j} cx={px} cy={py} r={radius} />)}
              </g>}
            </svg>
            {roi && display.roi && <g className="mask-roi">
              <rect x={roi[0]} y={roi[1]} width={roi[2]-roi[0]+1} height={roi[3]-roi[1]+1} />
              {display.points && handles(roi).map(([px,py],i) => <rect key={i} className="mask-roi-handle"
                style={tool === 'roi' || tool === 'edit' ? { cursor: handleCursors[i] } : undefined} x={px-radius} y={py-radius} width={radius*2} height={radius*2} />)}
            </g>}
          </>}
        </g>
      </svg> : <Empty icon={Image} label={props.error || (props.filename ? '正在载入原图…' : '请选择含原图的工况')} />}
      {menu && <div className="mask-context-menu" style={{ left: menu[0], top: menu[1] }}>
        {([['l','固定 / 解锁'], ['p','设为平行'], ['c','设为共线'], ['h','水平对齐'], ['v','垂直对齐'], ['delete','删除选中']] as const)
          .map(([key,label]) => <button key={key} type="button" className="button"
            disabled={(key === 'p' || key === 'c') ? props.edges.length !== 2
              : (key === 'h' || key === 'v') ? props.vertices.length < 2
              : key === 'l' && !props.vertices.length && !props.edges.length}
            onClick={() => { if (key === 'delete') props.remove(); else props.shortcut(key); setMenu(undefined); surface.current?.focus() }}>{label}</button>)}
      </div>}
    </div>
    <div className="mask-status">
      <span className="piv-filename" title={props.filename}>{props.filename?.split(/[\\/]/).at(-1) ?? '—'}</span>
      <span>{image ? `${image.width} × ${image.height}` : '—'}</span>
      <span>缩放 {Math.round(scale*100)}%</span>
      <span>{pointer ? `坐标 ${Math.round(pointer[0])+1}, ${Math.round(pointer[1])+1}` : '坐标 —'}</span>
    </div>
  </section>
}
