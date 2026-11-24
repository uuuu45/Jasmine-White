import { CircleCheck, FlipHorizontal2, FlipVertical2, ImagePlus, Images, RotateCcw } from 'lucide-react'
import { useRef, useState } from 'react'
import { Panel, Toggle } from '../components'
import { PortraitArtwork } from '../PortraitArtwork'
import {
  backgroundOffsetLimit, clampBackgroundOffset, defaultBackgroundPlacement,
  type BackgroundPlacement, type PortraitId, type WorkspaceBackground, type WorkspacePortrait,
} from '../workspaceBackground'
import { importCustomPortrait } from '../workspacePortraitFile'

export function BackgroundSettings({ background, portraits, selected, changeBackground, onImport }: {
  background: WorkspaceBackground; portraits: readonly WorkspacePortrait[]; selected: PortraitId
  changeBackground: (value: WorkspaceBackground) => void; onImport: (portrait: WorkspacePortrait) => void
}) {
  const fileInput = useRef<HTMLInputElement>(null)
  const importing = useRef(false)
  const [loading, setLoading] = useState(false)
  const [importError, setImportError] = useState('')
  const placement = background.placements[selected] ?? defaultBackgroundPlacement

  function adjustPlacement(changes: Partial<BackgroundPlacement>) {
    changeBackground({
      ...background,
      portrait: selected,
      placements: { ...background.placements, [selected]: { ...placement, ...changes } },
    })
  }

  async function importImage(file: File) {
    if (importing.current) return
    importing.current = true
    setLoading(true)
    setImportError('')
    try {
      onImport(await importCustomPortrait(file))
    } catch (error) {
      setImportError(error instanceof Error ? error.message : String(error))
    } finally {
      importing.current = false
      setLoading(false)
    }
  }

  return <Panel title="背景图库" icon={Images}>
    <div className="stack">
      <Toggle checked={background.enabled} onChange={enabled => changeBackground({ ...background, enabled })}>显示人物背景</Toggle>
      <fieldset className="background-gallery" aria-label="背景人物" disabled={!background.enabled}>
        {portraits.map(option => {
          const checked = selected === option.id
          return <label key={option.id} className="background-option" title={option.filename}>
            <input type="radio" name="workspace-portrait" value={option.id} checked={checked}
              onChange={() => changeBackground({ ...background, portrait: option.id })} />
            <div className="background-thumbnail"><PortraitArtwork portrait={option} /></div>
            <span>{option.label}{checked && <CircleCheck size={15} aria-hidden="true" />}</span>
          </label>
        })}
      </fieldset>
      <div className="row background-import">
        <input ref={fileInput} type="file" accept=".png,.jpg,.jpeg,.webp" aria-label="导入本地背景图" hidden
          onChange={event => {
            const file = event.currentTarget.files?.[0]
            event.currentTarget.value = ''
            if (file) void importImage(file)
          }} />
        <button className="button" type="button" disabled={loading} onClick={() => fileInput.current?.click()}>
          <ImagePlus size={16} aria-hidden="true" />{loading ? '正在导入…' : '导入本地图'}
        </button>
        <small>PNG、JPG、WebP · 最大 20 MB</small>
      </div>
      {importError && <p className="background-import-error" role="alert">{importError}</p>}
      <label className="field background-opacity">
        <span>背景不透明度 <output aria-hidden="true">{background.opacity}%</output></span>
        <input type="range" aria-label="背景不透明度" aria-valuetext={`${background.opacity}%`}
          min={0} max={100} value={background.opacity} disabled={!background.enabled}
          onChange={event => changeBackground({ ...background, opacity: event.target.valueAsNumber })} />
      </label>
      <BackgroundPosition key={selected} placement={placement} disabled={!background.enabled} adjust={adjustPlacement} />
    </div>
  </Panel>
}

function BackgroundPosition({ placement, disabled, adjust }: {
  placement: BackgroundPlacement; disabled: boolean; adjust: (changes: Partial<BackgroundPlacement>) => void
}) {
  const [offsetDraft, setOffsetDraft] = useState<string | null>(null)

  return <fieldset className="background-placement" disabled={disabled}>
    <legend>图片摆放</legend>
    <div className="row background-orientation">
      <button className="button" type="button" aria-pressed={placement.mirror} onClick={() => adjust({ mirror: !placement.mirror })}>
        <FlipHorizontal2 size={16} aria-hidden="true" />左右镜像
      </button>
      <button className="button" type="button" aria-pressed={placement.flip} onClick={() => adjust({ flip: !placement.flip })}>
        <FlipVertical2 size={16} aria-hidden="true" />上下翻转
      </button>
    </div>
    <div className="row background-position-fields">
      <label className="field">
        <span>水平对齐</span>
        <select aria-label="水平对齐" value={placement.alignment}
          onChange={event => adjust({ alignment: event.target.value === 'left' ? 'left' : 'right' })}>
          <option value="left">左对齐</option>
          <option value="right">右对齐</option>
        </select>
      </label>
      <label className="field">
        <span>上下偏移 (px)</span>
        <input type="number" min={-backgroundOffsetLimit} max={backgroundOffsetLimit} step={1}
          aria-label="上下偏移量" aria-describedby="background-offset-hint" value={offsetDraft ?? placement.offset}
          onChange={event => {
            setOffsetDraft(event.target.value)
            const value = event.target.valueAsNumber
            if (Number.isFinite(value)) adjust({ offset: clampBackgroundOffset(value) })
          }}
          onBlur={() => setOffsetDraft(null)}
          onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur() }} />
      </label>
      <button className="button" type="button" disabled={placement.alignment === 'right' && placement.offset === 0}
        onClick={() => {
          setOffsetDraft(null)
          adjust({ alignment: defaultBackgroundPlacement.alignment, offset: defaultBackgroundPlacement.offset })
        }}>
        <RotateCcw size={16} aria-hidden="true" />恢复默认位置
      </button>
    </div>
    <small id="background-offset-hint">正值上移，负值下移</small>
  </fieldset>
}
