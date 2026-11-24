import { CircleCheck, FlipHorizontal2, FlipVertical2, ImagePlus, Images, Pencil, RotateCcw } from 'lucide-react'
import { useRef, useState } from 'react'
import { Panel, Toggle } from '../components'
import { PortraitArtwork } from '../PortraitArtwork'
import {
  backgroundOffsetLimit, clampBackgroundOffset, defaultBackgroundPlacement, isCustomPortraitId,
  type BackgroundPlacement, type CustomPortrait, type PortraitId, type WorkspaceBackground, type WorkspacePortrait,
} from '../workspaceBackground'
import { importCustomPortrait, portraitNameLimit, renameCustomPortrait } from '../workspacePortraitFile'

export function BackgroundSettings({ background, portraits, selected, changeBackground, onImport, onRename }: {
  background: WorkspaceBackground; portraits: readonly WorkspacePortrait[]; selected: PortraitId
  changeBackground: (value: WorkspaceBackground) => void
  onImport: (portraits: CustomPortrait[]) => void; onRename: (portrait: CustomPortrait) => void
}) {
  const fileInput = useRef<HTMLInputElement>(null)
  const importing = useRef(false)
  const [loading, setLoading] = useState(false)
  const [errors, setErrors] = useState<string[]>([])
  const [nameDraft, setNameDraft] = useState<string>()
  const [renaming, setRenaming] = useState(false)
  const placement = background.placements[selected] ?? defaultBackgroundPlacement
  const custom = isCustomPortraitId(selected) ? portraits.find(option => option.id === selected) : undefined

  function adjustPlacement(changes: Partial<BackgroundPlacement>) {
    changeBackground({
      ...background,
      portrait: selected,
      placements: { ...background.placements, [selected]: { ...placement, ...changes } },
    })
  }

  async function importImages(files: File[]) {
    if (importing.current) return
    importing.current = true
    setLoading(true)
    setErrors([])
    setNameDraft(undefined)
    const imported: CustomPortrait[] = []
    const failures: string[] = []
    try {
      for (const file of files) {
        try { imported.push(await importCustomPortrait(file)) }
        catch (error) { failures.push(`${file.name} · ${error instanceof Error ? error.message : String(error)}`) }
      }
      if (imported.length) onImport(imported)
      setErrors(failures)
    } finally {
      importing.current = false
      setLoading(false)
    }
  }

  async function saveName() {
    if (!custom || !nameDraft?.trim() || renaming) return
    setRenaming(true)
    setErrors([])
    try {
      onRename(await renameCustomPortrait(custom.id, nameDraft))
      setNameDraft(undefined)
    } catch (error) {
      setErrors([error instanceof Error ? error.message : String(error)])
    } finally {
      setRenaming(false)
    }
  }

  return <Panel title="背景图库" icon={Images}>
    <div className="stack">
      <Toggle checked={background.enabled} onChange={enabled => changeBackground({ ...background, enabled })}>显示人物背景</Toggle>
      <fieldset className="background-gallery" aria-label="背景人物" disabled={!background.enabled || renaming}>
        {portraits.map(option => {
          const checked = selected === option.id
          return <label key={option.id} className="background-option" title={option.label}>
            <input type="radio" name="workspace-portrait" value={option.id} checked={checked}
              onChange={() => {
                setNameDraft(undefined)
                changeBackground({ ...background, portrait: option.id })
              }} />
            <div className="background-thumbnail"><PortraitArtwork portrait={option} /></div>
            <span><span className="background-option-name">{option.label}</span>{checked && <CircleCheck size={15} aria-hidden="true" />}</span>
          </label>
        })}
      </fieldset>
      <div className="row background-import">
        <input ref={fileInput} type="file" multiple accept=".png,.jpg,.jpeg,.webp" aria-label="导入本地背景图" hidden
          onChange={event => {
            const files = Array.from(event.currentTarget.files ?? [])
            event.currentTarget.value = ''
            if (files.length) void importImages(files)
          }} />
        <button className="button" type="button" disabled={loading || renaming} onClick={() => fileInput.current?.click()}>
          <ImagePlus size={16} aria-hidden="true" />{loading ? '正在导入…' : '导入本地图'}
        </button>
        {custom && nameDraft === undefined && <button className="button" type="button" disabled={loading}
          onClick={() => { setErrors([]); setNameDraft(custom.label) }}>
          <Pencil size={16} aria-hidden="true" />重命名
        </button>}
      </div>
      {custom && nameDraft !== undefined && <form className="row background-rename" onSubmit={event => { event.preventDefault(); void saveName() }}>
        <input aria-label="立绘名称" value={nameDraft} maxLength={portraitNameLimit} disabled={renaming} autoFocus
          onChange={event => setNameDraft(event.target.value)} />
        <button className="button primary" type="submit" disabled={renaming || !nameDraft.trim()}>保存名称</button>
        <button className="button" type="button" disabled={renaming} onClick={() => setNameDraft(undefined)}>取消</button>
      </form>}
      {errors.length > 0 && <div className="background-import-error" role="alert">
        {errors.map((error, index) => <p key={index}>{error}</p>)}
      </div>}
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

const offsetFields = [
  { key: 'horizontalOffset', label: '左右偏移', hint: '正值右移，负值左移' },
  { key: 'offset', label: '上下偏移', hint: '正值上移，负值下移' },
] as const

function BackgroundPosition({ placement, disabled, adjust }: {
  placement: BackgroundPlacement; disabled: boolean; adjust: (changes: Partial<BackgroundPlacement>) => void
}) {
  const [offsetDrafts, setOffsetDrafts] = useState<Partial<Record<typeof offsetFields[number]['key'], string>>>({})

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
      {offsetFields.map(({ key, label, hint }) => <label className="field" key={key}>
        <span>{label} (px)</span>
        <input type="number" min={-backgroundOffsetLimit} max={backgroundOffsetLimit} step={1}
          aria-label={label + '量'} title={hint} value={offsetDrafts[key] ?? placement[key]}
          onChange={event => {
            const draft = event.target.value
            setOffsetDrafts(previous => ({ ...previous, [key]: draft }))
            const value = event.target.valueAsNumber
            if (Number.isFinite(value)) adjust({ [key]: clampBackgroundOffset(value) })
          }}
          onBlur={() => setOffsetDrafts(previous => ({ ...previous, [key]: undefined }))}
          onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur() }} />
      </label>)}
      <button className="button" type="button" disabled={placement.alignment === 'right' && placement.horizontalOffset === 0 && placement.offset === 0}
        onClick={() => {
          setOffsetDrafts({})
          const { alignment, horizontalOffset, offset } = defaultBackgroundPlacement
          adjust({ alignment, horizontalOffset, offset })
        }}>
        <RotateCcw size={16} aria-hidden="true" />恢复默认位置
      </button>
    </div>
  </fieldset>
}
