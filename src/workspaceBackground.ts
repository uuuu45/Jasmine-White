import jasmine from './assets/workspace-jasmine.webp'
import scroll from './assets/workspace-scroll.webp'
import duet from './assets/workspace-duet.png'

export type PortraitImage = {
  image: string
  size: readonly [width: number, height: number]
  bounds: readonly [left: number, top: number, right: number, bottom: number]
}

export const workspacePortraits = [
  { id: 'jasmine', label: '白茉莉', image: jasmine, size: [960, 960], bounds: [128, 7, 821, 951] },
  { id: 'scroll', label: '卷轴', image: scroll, size: [960, 960], bounds: [37, 18, 917, 960] },
  { id: 'duet', label: '双人立绘', image: duet, size: [1673, 940], bounds: [659, 0, 1673, 940] },
] as const satisfies readonly (PortraitImage & { id: string; label: string })[]

export type PortraitId = typeof workspacePortraits[number]['id'] | 'custom'
export type WorkspacePortrait = PortraitImage & { id: PortraitId; label: string; filename?: string }

export type BackgroundPlacement = {
  alignment: 'left' | 'right'
  offset: number
  mirror: boolean
  flip: boolean
}

export const backgroundOffsetLimit = 400
export const defaultBackgroundPlacement: BackgroundPlacement = { alignment: 'right', offset: 0, mirror: false, flip: false }

export type WorkspaceBackground = {
  enabled: boolean
  portrait: PortraitId
  opacity: number
  placements: Partial<Record<PortraitId, BackgroundPlacement>>
}

const storageKey = 'jasmine-white.workspace-background.v1'
const portraitIds: readonly PortraitId[] = [...workspacePortraits.map(option => option.id), 'custom']
const defaults: WorkspaceBackground = { enabled: true, portrait: 'jasmine', opacity: 38, placements: {} }

export function clampBackgroundOffset(offset: number) {
  return Math.max(-backgroundOffsetLimit, Math.min(backgroundOffsetLimit, Math.round(offset)))
}

function readPlacements(value: unknown): WorkspaceBackground['placements'] {
  if (typeof value !== 'object' || value === null) return {}
  const saved = value as Partial<Record<PortraitId, unknown>>
  const placements: WorkspaceBackground['placements'] = {}
  for (const id of portraitIds) {
    const entry = saved[id]
    if (typeof entry !== 'object' || entry === null) continue
    const { alignment, offset, mirror, flip } = entry as Partial<Record<keyof BackgroundPlacement, unknown>>
    placements[id] = {
      alignment: alignment === 'left' ? 'left' : 'right',
      offset: typeof offset === 'number' && Number.isFinite(offset) ? clampBackgroundOffset(offset) : 0,
      mirror: mirror === true,
      flip: flip === true,
    }
  }
  return placements
}

export function readWorkspaceBackground(): WorkspaceBackground {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(storageKey) ?? 'null')
    if (typeof saved !== 'object' || saved === null) return defaults

    const { enabled, portrait, opacity, placements } = saved as Partial<Record<keyof WorkspaceBackground, unknown>>
    return {
      enabled: typeof enabled === 'boolean' ? enabled : defaults.enabled,
      portrait: portraitIds.find(id => id === portrait) ?? defaults.portrait,
      opacity: typeof opacity === 'number' && Number.isFinite(opacity)
        ? Math.min(100, Math.max(0, Math.round(opacity)))
        : defaults.opacity,
      placements: readPlacements(placements),
    }
  } catch {
    return defaults
  }
}

export function saveWorkspaceBackground(background: WorkspaceBackground) {
  try { localStorage.setItem(storageKey, JSON.stringify(background)) } catch { /* Keep the session preference. */ }
}
