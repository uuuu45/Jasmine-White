import { useCallback, useEffect, useRef, useState } from 'react'
import { invoke, isTauri } from '@tauri-apps/api/core'
import { ChevronLeft, ChevronRight, Eye, EyeOff, Image, Play, Plus, Save, Scan, SlidersHorizontal, SquarePen, Trash2 } from 'lucide-react'
import { Actions, Field, Panel, Toggle } from '../components'
import type { CaseImage, Condition } from './useConditions'
import { PivMaskCanvas } from './PivMaskCanvas'
import { editPolygon, emptyGeometry, type Geometry, type Pick, type Point, type Tool } from './maskGeometry'

interface Session {
  timeline: Geometry[]
  cursor: number
  saved?: Geometry
  applied?: Geometry
  shared?: boolean
  localOnly?: boolean
  assigned?: boolean
  orphanMat?: boolean
  size?: [number, number]
}
interface GeometryResponse { geometry: Geometry; saved?: boolean; applied?: boolean; shared?: boolean; localOnly?: boolean; assigned?: boolean; orphanMat?: boolean; size?: [number, number]; url?: string }
interface AssignmentTarget { name: string; size: [number, number] | null; eligible: boolean }
interface AssignmentResult { appliedCases: string[]; failedCases: { name: string; message: string }[] }
interface ExperimentCache { revision: number; sessions: Map<string, Session> }
type Operation = 'load' | 'validate' | 'offset' | 'align' | 'parallel' | 'collinear' | 'review' | 'save' | 'apply'
const initial: Session = { timeline: [emptyGeometry], cursor: 0 }

export function PivRoi({ root, current, cases, selectCase, unavailable, batchBusy, onApplied }: {
  root: string; current?: Condition; cases: Condition[]; selectCase: (name: string) => void
  unavailable: string; batchBusy: boolean; onApplied: (root: string) => void
}) {
  const cache = useRef(new Map<string, ExperimentCache>())
  const [, notifySharedChange] = useState(0)
  const key = JSON.stringify([root, current?.name, current?.sample])
  const cached = cache.current.get(root)
  const revision = cached?.revision ?? 0
  const remember = useCallback((session: Session, sharedChange = false) => {
    const entry = cache.current.get(root) ?? { revision: 0, sessions: new Map<string, Session>() }
    if (!sharedChange && revision !== entry.revision) return
    if (sharedChange) {
      entry.sessions.clear()
      entry.revision += 1
    }
    entry.sessions.set(key, session)
    cache.current.set(root, entry)
    if (sharedChange) notifySharedChange(previous => previous + 1)
    return entry.revision
  }, [root, key, revision])
  return <RoiWorkspace key={key} root={root} current={current} cases={cases} selectCase={selectCase}
    unavailable={unavailable} batchBusy={batchBusy} onApplied={onApplied} remembered={cached?.sessions.get(key)}
    revision={revision} remember={remember} />
}

function RoiWorkspace({ root, current, cases, selectCase, unavailable, batchBusy, onApplied, remembered, revision, remember }: {
  root: string; current?: Condition; cases: Condition[]; selectCase: (name: string) => void
  unavailable: string; batchBusy: boolean; onApplied: (root: string) => void
  remembered?: Session; revision: number; remember: (session: Session, sharedChange?: boolean) => number | undefined
}) {
  const name = current?.name
  const sample = current?.sample
  const [session, setSession] = useState(remembered ?? initial)
  const [loadedRevision, setLoadedRevision] = useState(remembered ? revision : undefined)
  const [frames, setFrames] = useState<string[]>(sample ? [sample] : [])
  const [frame, setFrame] = useState(0)
  const [picture, setPicture] = useState<{ file: string; image: CaseImage }>()
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState<Operation | 'targets' | 'assign'>()
  const [targets, setTargets] = useState<AssignmentTarget[]>()
  const [selectedTargets, setSelectedTargets] = useState<string[]>([])
  const assignmentDialog = useRef<HTMLDialogElement>(null)
  const inFlight = useRef(false)
  const [tool, setTool] = useState<Tool>('roi')
  const [expanded, setExpanded] = useState(false)
  const [draft, setDraft] = useState<Point[]>([])
  const [selected, setSelected] = useState(-1)
  const [vertices, setVertices] = useState<Pick[]>([])
  const [edges, setEdges] = useState<Pick[]>([])
  const [hidden, setHidden] = useState<number[]>([])
  const [review, setReview] = useState('')
  const [display, setDisplay] = useState({ roi: true, mask: true, points: true, opacity: 40, fit: true, brightness: 0 })
  const file = frames[frame]
  const image = picture?.file === file ? picture?.image : undefined
  const geometry = session.timeline[session.cursor]
  const loaded = loadedRevision === revision
  const mismatch = loaded && image && session.size && (image.width !== session.size[0] || image.height !== session.size[1])
    ? `原图为 ${image.width} × ${image.height}，${session.shared ? '实验 ROI / Mask' : '工况参考图'}为 ${session.size.join(' × ')}。请选择同尺寸图像。` : ''
  const showOverlay = loaded && !mismatch
  const canEdit = Boolean(image && !mismatch && loaded && !busy && !review && !unavailable)
  const ready = canEdit && !draft.length
  const selectedPolygon = geometry.polygons[selected]
  const resetSelection = useCallback(() => {
    setSelected(-1); setVertices([]); setEdges([]); setHidden([])
  }, [])

  useEffect(() => {
    if (!root || !name || !sample || !isTauri()) return
    let active = true
    invoke<string[]>('list_condition_images', { root, name }).then(
      result => { if (active && result.length) setFrames(result.slice(0, 10)) },
      failure => { if (active) setError(String(failure)) },
    )
    return () => { active = false }
  }, [root, name, sample])
  useEffect(() => {
    if (!root || !name || !file || !isTauri()) return
    let active = true
    invoke<CaseImage>('preview_condition_image', { root, name, sample: file, detailed: true }).then(
      image => { if (active) setPicture({ file, image }) },
      failure => { if (active) setError(String(failure)) },
    )
    return () => { active = false }
  }, [root, name, file])
  useEffect(() => {
    if (!root || !name || !sample || unavailable || loaded || !isTauri()) return
    let active = true
    invoke<GeometryResponse>('edit_mask_geometry', { root, case: name, sample, action: 'load', data: null }).then(
      result => {
        if (!active) return
        const next = { timeline: [result.geometry], cursor: 0, shared: result.shared, localOnly: result.localOnly,
          assigned: result.assigned, orphanMat: result.orphanMat, size: result.size,
          saved: result.saved ? result.geometry : undefined, applied: result.applied ? result.geometry : undefined }
        if (remember(next) === undefined) return
        setSession(next)
        setLoadedRevision(revision)
        resetSelection(); setDraft([]); setReview(''); setNotice('')
      },
      failure => { if (active) setError(String(failure)) },
    )
    return () => { active = false }
  }, [root, name, sample, unavailable, loaded, revision, remember, resetSelection])
  useEffect(() => {
    if (targets) assignmentDialog.current?.showModal()
  }, [targets])

  function updateSession(next: Session, sharedChange = false) {
    const storedRevision = remember(next, sharedChange)
    if (storedRevision === undefined) return
    setSession(next)
    setLoadedRevision(storedRevision)
  }
  function commit(next: Geometry) {
    if (JSON.stringify(geometry) === JSON.stringify(next)) return
    const timeline = [...session.timeline.slice(Math.max(0, session.cursor - 39), session.cursor + 1), next]
    updateSession({ ...session, timeline, cursor: timeline.length - 1 })
    setReview('')
    setNotice('')
    setError('')
  }
  function history(delta: number) {
    if (!canEdit) return
    const cursor = session.cursor + delta
    if (cursor < 0 || cursor >= session.timeline.length) return
    updateSession({ ...session, cursor })
    setDraft([]); setReview(''); resetSelection(); setNotice(''); setError('')
  }
  async function perform(action: Operation, candidate = geometry, extra: Record<string, unknown> = {}, success?: () => void) {
    if (!name || !sample || unavailable || inFlight.current) return
    inFlight.current = true
    setBusy(action); setError(''); setNotice('')
    try {
      const result = await invoke<GeometryResponse>('edit_mask_geometry', {
        root, case: name, sample, action, data: { geometry: candidate, ...extra },
      })
      if (action === 'save' || action === 'apply') {
        const shared = result.shared ?? session.shared
        updateSession({ ...session, saved: geometry, applied: action === 'apply' ? geometry : session.applied,
          shared, orphanMat: action === 'apply' ? false : result.orphanMat ?? session.orphanMat,
          size: result.size ?? session.size }, shared === true)
        if (action === 'apply') onApplied(root)
        setNotice(action === 'apply' ? shared ? '已应用到实验同尺寸工况' : '已应用到工况'
          : shared ? '已保存实验编辑稿' : '已保存工况编辑稿')
      } else if (action === 'review') setReview(result.url ?? '')
      else commit(result.geometry)
      success?.()
    } catch (failure) { setError(String(failure)) }
    finally { setBusy(undefined); inFlight.current = false }
  }

  function change(next: Geometry, validate?: boolean) {
    if (!canEdit) return
    if (validate) void perform('validate', next)
    else commit(next)
  }
  function selectTool(next: Tool) {
    if (tool !== next && draft.length) {
      setError('请先闭合当前 Mask，或按 Esc 放弃描点。')
      return
    }
    setTool(next); setError('')
  }
  function closePolygon(points = draft) {
    if (!canEdit) return
    if (points.length < 3) { setError('闭合 Mask 至少需要三个顶点。'); return }
    void perform('validate', { ...geometry, polygons: [...geometry.polygons, { kind: 'exclude', points, fixed_vertices: [] }] },
      {}, () => { setDraft([]); setSelected(geometry.polygons.length) })
  }
  function removePolygon(index: number) {
    if (!ready || index < 0) return
    if (geometry.polygons[index]?.fixed_vertices.length) { setError('请先解除轮廓上的固定点。'); return }
    commit({ ...geometry, polygons: geometry.polygons.filter((_,i) => i !== index) })
    resetSelection()
  }
  function remove() {
    if (!ready) return
    if (vertices.length !== 1) { if (!vertices.length) removePolygon(selected); return }
    const [i,j] = vertices[0]
    const polygon = geometry.polygons[i]
    if (polygon.fixed_vertices.includes(j)) { setError('请先解除此固定点。'); return }
    if (polygon.points.length === 3) { removePolygon(i); return }
    void perform('validate', editPolygon(geometry,i, p => ({ ...p, points: p.points.filter((_,k) => k !== j),
      fixed_vertices: p.fixed_vertices.map(k => k > j ? k - 1 : k) })), {}, resetSelection)
  }
  function lockPoints() {
    const edge = edges.at(-1)
    const selection: Pick[] = vertices.length ? vertices : edge
      ? [edge, [edge[0], (edge[1]+1) % geometry.polygons[edge[0]].points.length]] : []
    if (!selection.length) return
    const allFixed = selection.every(([i,j]) => geometry.polygons[i].fixed_vertices.includes(j))
    const next = selection.reduce((shape,[i,j]) => editPolygon(shape,i,p => ({ ...p, fixed_vertices: allFixed
      ? p.fixed_vertices.filter(k => k !== j) : [...new Set([...p.fixed_vertices,j])] })), geometry)
    commit(next)
  }
  function toggleReview() {
    if (review) setReview('')
    else if (canEdit) void perform('review')
  }
  function shortcut(key: string) {
    if (busy) return false
    if (key === 'b') { toggleReview(); return true }
    if (!canEdit) return false
    if (key === '2' || key === '3' || key === '4') {
      selectTool(key === '2' ? 'mask' : key === '3' ? 'edit' : 'roi')
      return true
    }
    if (!ready || tool !== 'edit') return false
    if (key === 'l') lockPoints()
    else if (key === 'p' || key === 'c') {
      if (edges.length === 2) void perform(key === 'p' ? 'parallel' : 'collinear', geometry, { selection: edges })
    } else if (key === 'h' || key === 'v') {
      if (vertices.length > 1) void perform('align', geometry, { selection: vertices, axis: key === 'h' ? 1 : 0 })
    } else return false
    return true
  }

  const currentRoi = geometry.roi ?? (image ? [0, 0, image.width - 1, image.height - 1] : [0,0,0,0])
  const [x,y,right,bottom] = currentRoi
  const rows = [x+1,y+1,right-x,bottom-y]
  function editRoi(index: number, value: number) {
    if (!image || !ready || !Number.isSafeInteger(value)) return
    const next = [...rows]
    next[index] = value
    if (index === 0) next[2] = Math.min(next[2], image.width - value)
    if (index === 1) next[3] = Math.min(next[3], image.height - value)
    const [nx,ny,width,height] = next
    if (nx < 1 || ny < 1 || width < 1 || height < 1 || nx + width > image.width || ny + height > image.height) {
      setError('ROI 坐标和跨度必须位于原图内。'); return
    }
    commit({ ...geometry, roi: [nx-1, ny-1, nx+width-1, ny+height-1] })
  }
  function save(action: 'save' | 'apply') {
    if (!ready || (action === 'apply' && batchBusy)) return
    const replaceExisting = action === 'apply' && Boolean((session.shared || session.localOnly) && session.orphanMat)
    if (replaceExisting && !window.confirm(`${session.shared ? '实验' : '工况'}已有独立的 roi_mask.mat。确认替换该配置？`)) return
    void perform(action, geometry, { replaceExisting })
  }
  async function openAssignment() {
    if (!ready || !name || !sample || batchBusy || inFlight.current) return
    inFlight.current = true
    setBusy('targets'); setError('')
    try {
      const result = await invoke<AssignmentTarget[]>('edit_mask_geometry', {
        root, case: name, sample, action: 'targets', data: { cases: cases.map(({ name, sample }) => ({ name, sample })) },
      })
      setSelectedTargets(result.some(target => target.name === name && target.eligible) ? [name] : [])
      setTargets(result)
    } catch (failure) { setError(String(failure)) }
    finally { setBusy(undefined); inFlight.current = false }
  }
  async function assignCases() {
    if (!name || !sample || !ready || batchBusy || inFlight.current || !selectedTargets.length) return
    const selected = cases.filter(target => selectedTargets.includes(target.name)).map(({ name, sample }) => ({ name, sample }))
    setTargets(undefined)
    inFlight.current = true
    setBusy('assign'); setError(''); setNotice('')
    try {
      const result = await invoke<AssignmentResult>('edit_mask_geometry', {
        root, case: name, sample, action: 'assign', data: { geometry, cases: selected },
      })
      if (result.appliedCases.length) {
        const next = result.appliedCases.includes(name) ? { ...session, saved: geometry, applied: geometry,
          shared: false, localOnly: true, assigned: true, orphanMat: false } : session
        updateSession(next, true)
        onApplied(root)
        setNotice(`已应用到 ${result.appliedCases.length} 个工况`)
      }
      if (result.failedCases.length) {
        setError(result.failedCases.map(({ name, message }) => `${name}：${message}`).join('；'))
      }
    } catch (failure) { setError(String(failure)) }
    finally { setBusy(undefined); inFlight.current = false }
  }
  function toggleDisplay<K extends keyof typeof display>(key: K, value: typeof display[K]) {
    setDisplay(previous => ({ ...previous, [key]: value }))
  }

  return <>
    <div className="layout roi-layout" data-expanded={expanded}>
      <div className="mask-sidebar">
        <Panel title="显示与辅助" icon={SlidersHorizontal} className="mask-side-panel">
          <div className="mask-options">
            <div className="mask-layer-setting"><Toggle checked={display.roi} onChange={value => toggleDisplay('roi',value)}>显示 ROI</Toggle><i className="mask-roi-swatch" /></div>
            <div className="mask-layer-setting"><Toggle checked={display.mask} onChange={value => toggleDisplay('mask',value)}>显示 Mask</Toggle><i className="mask-exclude-swatch" /></div>
            <Toggle checked={display.points} onChange={value => toggleDisplay('points',value)}>显示控制点</Toggle>
            <Field label={`Mask 透明度 ${display.opacity}%`} type="range" value={display.opacity} onChange={e => toggleDisplay('opacity', +e.target.value)} />
            <button type="button" className="button" aria-pressed={Boolean(review)} disabled={(!canEdit && !review) || Boolean(busy)} onClick={toggleReview}>
              {review ? '返回编辑' : '黑白校核 (B)'}</button>
            {review && <small>灰色为 ROI 外，白色为排除区，黑色为有效区。</small>}
          </div>
          <h3 className="mask-subheading"><Image size={15}/>图像信息</h3>
          <label className="field"><span>工况</span><select aria-label="ROI 工况" value={name ?? ''} disabled={!cases.length || Boolean(busy)} onChange={event => selectCase(event.target.value)}>
            {!name && <option value="">未选择工况</option>}
            {cases.map(item => <option key={item.name} value={item.name}>{item.name} | {item.frames.toLocaleString()} 张</option>)}
          </select></label>
          <div className="mask-frame-pager">
            <button type="button" className="button" aria-label="上一张 ROI 原图" disabled={frame === 0} onClick={() => setFrame(frame-1)}><ChevronLeft size={16}/></button>
            <span>{frames.length ? frame+1 : '—'} / {frames.length}</span>
            <button type="button" className="button" aria-label="下一张 ROI 原图" disabled={frame+1 >= frames.length} onClick={() => setFrame(frame+1)}><ChevronRight size={16}/></button>
          </div>
          {!!frames.length && <label className="field"><span>图像文件</span><select aria-label="ROI 图像文件" value={frame} onChange={event => setFrame(+event.target.value)}>
            {frames.map((file,i) => <option key={file} value={i}>{file.split(/[\\/]/).at(-1)}</option>)}
          </select></label>}
          <h3 className="mask-subheading">视图控制</h3>
          <Toggle checked={display.fit} onChange={value => toggleDisplay('fit',value)}>自动适应窗口</Toggle>
          <Field label={`预览提亮 ${(2 ** (display.brightness / 25)).toFixed(1)}×`} type="range" min={0} max={100} value={display.brightness} onChange={e => toggleDisplay('brightness',+e.target.value)} />
        </Panel>
      </div>
      <PivMaskCanvas image={image} filename={file} geometry={geometry} tool={tool} selectTool={selectTool} selected={selected}
        select={setSelected} hidden={hidden} display={display} vertices={vertices} edges={edges}
        selectVertices={setVertices} selectEdges={setEdges} draft={draft} setDraft={setDraft} finish={closePolygon}
        remove={remove} undo={() => history(-1)} redo={() => history(1)} canUndo={session.cursor > 0}
        canRedo={session.cursor + 1 < session.timeline.length} change={change}
        offset={(edge,delta) => void perform('offset',geometry,{ selection: [edge], delta })}
        shortcut={shortcut} expanded={expanded} setExpanded={setExpanded} fitWindow={() => toggleDisplay('fit',true)} save={save}
        busy={!loaded || Boolean(busy || unavailable || mismatch)} showOverlay={showOverlay} review={showOverlay ? review : ''} error={error} />
      <div className="mask-sidebar">
        <Panel title="ROI 设置" icon={Scan} className="mask-side-panel">
          {loaded && session.assigned && <small role="status">当前工况使用专用 ROI / Mask。</small>}
          {loaded && session.localOnly && !session.assigned && <small role="status">原图与实验共享 ROI / Mask 尺寸不同，此处的编辑和应用仅影响当前工况。</small>}
          <div className="mask-roi-fields">
            {['X','Y','W','H'].map((label,index) => <RoiField key={label} label={label} value={rows[index]} disabled={!ready} onCommit={value => editRoi(index,value)} />)}
          </div>
          <button type="button" className="button mask-clear" disabled={!ready || !geometry.roi} onClick={() => commit({ ...geometry, roi: null })}><Trash2 size={15}/>清除 ROI</button>
          <h3 className="mask-subheading">Mask 管理</h3>
          <div className="mask-layer-actions">
            <button type="button" className="button primary" disabled={!canEdit} onClick={() => selectTool('mask')}><Plus size={15}/>添加 Mask</button>
            <button type="button" className="button" disabled={!canEdit || !selectedPolygon} onClick={() => selectTool('edit')} title="编辑选中 Mask" aria-label="编辑选中 Mask"><SquarePen size={15}/></button>
            <button type="button" className="button" disabled={!ready || !selectedPolygon} onClick={() => removePolygon(selected)} title="删除选中 Mask" aria-label="删除选中 Mask"><Trash2 size={15}/></button>
          </div>
          {draft.length > 0 && <button type="button" className="button" disabled={!canEdit || draft.length < 3} onClick={() => closePolygon()}>闭合轮廓</button>}
          <ul className="mask-layer-list" aria-label="Mask 列表">
            {!geometry.polygons.length && <li className="mask-list-empty">暂无 Mask</li>}
            {geometry.polygons.map((polygon,index) => <li key={index} data-selected={selected === index}>
              <button type="button" className="mask-layer-label" aria-pressed={selected === index} onClick={() => {
                setSelected(index); setVertices([]); setEdges([])
              }} title={`${polygon.points.length} 个顶点`}><i className="mask-exclude-swatch"/>Mask_{index+1}</button>
              <button type="button" className="mask-layer-eye" aria-label={`${hidden.includes(index) ? '显示' : '隐藏'} Mask_${index+1}`}
                onClick={() => setHidden(previous => previous.includes(index) ? previous.filter(i => i !== index) : [...previous,index])}>
                {hidden.includes(index) ? <EyeOff size={16}/> : <Eye size={16}/>}
              </button>
            </li>)}
          </ul>
          {tool === 'edit' && <small className="mask-shortcuts">Ctrl 多选点或边。H/V 对齐，P 平行，C 共线，L 固定。</small>}
        </Panel>
      </div>
    </div>
    {(error || unavailable || mismatch) && <p className="piv-error" role="alert">{mismatch || error || unavailable}</p>}
    <Actions className="mask-footer" hint={<span role="status">{busy ? '正在处理…' : notice ||
      (geometry === session.applied ? session.shared ? '已应用到实验同尺寸工况' : '已应用到工况'
        : geometry === session.saved ? session.shared ? '已保存实验编辑稿' : '已保存工况编辑稿' : '')}</span>}>
      <button type="button" className="button" disabled={!ready} onClick={() => {
        commit(session.saved ?? emptyGeometry)
        resetSelection()
      }}>还原参数</button>
      <button type="button" className="button" disabled={!ready} onClick={() => save('save')}
        title={session.shared ? '保存实验 ROI / Mask 编辑稿' : '保存当前工况 ROI / Mask 编辑稿'}><Save size={16} />保存编辑稿</button>
      <button type="button" className="button" disabled={!ready || batchBusy} onClick={() => void openAssignment()}>应用到所选工况</button>
      <button type="button" className="button primary" disabled={!ready || batchBusy} onClick={() => save('apply')}
        title={session.localOnly ? '写入当前工况的 roi_mask.mat' : '写入实验的 roi_mask.mat，应用到同尺寸工况'}><Play size={15} />应用配置</button>
    </Actions>
    {targets && <dialog className="panel case-dialog mask-assignment" ref={assignmentDialog}
      aria-labelledby="mask-assignment-heading" onCancel={() => setTargets(undefined)}>
      <h2 id="mask-assignment-heading">应用 ROI / Mask 到所选工况</h2>
      <p>所选工况会使用这套配置。请选择与当前原图同尺寸的工况。</p>
      <div className="mask-assignment-list">
        {targets.map(target => <label key={target.name} data-eligible={target.eligible}>
          <input type="checkbox" aria-label={target.name} disabled={!target.eligible}
            checked={selectedTargets.includes(target.name)} onChange={event => {
              setSelectedTargets(previous => event.target.checked ? [...previous, target.name] : previous.filter(name => name !== target.name))
            }} />
          <span>{target.name}</span>
          <small>{target.size ? target.size.join(' × ') + (target.eligible ? '' : ' · 尺寸不同') : '无可读原图'}</small>
        </label>)}
      </div>
      <Actions hint={`已选 ${selectedTargets.length} 个工况`}>
        <button type="button" className="button" onClick={() => setTargets(undefined)}>取消</button>
        <button type="button" className="button primary" disabled={!selectedTargets.length || batchBusy} onClick={() => void assignCases()}>确认应用</button>
      </Actions>
    </dialog>}
  </>
}

function RoiField({ label, value, disabled, onCommit }: { label: string; value: number; disabled: boolean; onCommit: (value: number) => void }) {
  const [draft, setDraft] = useState<string>()
  return <Field label={label} type="number" min={1} step={1} disabled={disabled} value={draft ?? value}
    onChange={event => setDraft(event.target.value)} onBlur={() => { if (draft !== undefined) onCommit(Number(draft)); setDraft(undefined) }}
    onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur() }} />
}
