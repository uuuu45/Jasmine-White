import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { X, ZoomIn, ZoomOut } from 'lucide-react'
import type { CaseImage } from './useConditions'

export function PivPreviewViewer({ image, label, filename, onClose }: {
  image: CaseImage
  label: string
  filename?: string
  onClose: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const viewport = useRef<HTMLDivElement>(null)
  const [zoom, setZoom] = useState(1)

  useEffect(() => {
    const element = dialog.current
    if (element && !element.open) element.showModal()
  }, [])

  useLayoutEffect(() => {
    const element = viewport.current
    if (element) {
      element.scrollLeft = (element.scrollWidth - element.clientWidth) / 2
      element.scrollTop = (element.scrollHeight - element.clientHeight) / 2
    }
  }, [zoom])

  function close() {
    dialog.current?.close()
    onClose()
  }

  return <dialog ref={dialog} className="panel piv-viewer" aria-labelledby="piv-viewer-title"
    onCancel={event => { event.preventDefault(); close() }}>
    <div className="piv-viewer-header">
      <h2 id="piv-viewer-title">{label}</h2>
      <div className="row">
        <button type="button" className="button" aria-label="缩小" disabled={zoom <= 1}
          onClick={() => setZoom(value => Math.max(1, value / 1.25))}><ZoomOut size={16} /></button>
        <button type="button" className="button" onClick={() => setZoom(1)}>适合窗口</button>
        <button type="button" className="button" aria-label="放大" disabled={zoom >= 4}
          onClick={() => setZoom(value => Math.min(4, value * 1.25))}><ZoomIn size={16} /></button>
        <button type="button" className="button" aria-label="关闭大图" autoFocus
          onClick={close}><X size={18} /></button>
      </div>
    </div>
    <div className="piv-viewer-image" ref={viewport} tabIndex={0}>
      <div className="piv-viewer-stage" style={{ width: `${zoom * 100}%`, height: `${zoom * 100}%` }}>
        <img src={image.url} alt={label} draggable={false} />
      </div>
    </div>
    <div className="panel-foot canvas-meta">
      <span>{image.width} × {image.height}</span>
      <span>{Math.round(zoom * 100)}%</span>
      {filename && filename !== label && <span className="piv-filename">{filename}</span>}
    </div>
  </dialog>
}
