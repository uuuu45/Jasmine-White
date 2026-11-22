import jasmine from './assets/workspace-jasmine.webp'
import scroll from './assets/workspace-scroll.webp'

export const workspacePortraits = [
  { id: 'jasmine', label: '白茉莉', image: jasmine },
  { id: 'scroll', label: '卷轴', image: scroll },
] as const

type Portrait = typeof workspacePortraits[number]['id']

export type WorkspaceBackground = {
  enabled: boolean
  portrait: Portrait
  opacity: number
}

const storageKey = 'jasmine-white.workspace-background.v1'
const defaults: WorkspaceBackground = { enabled: true, portrait: 'jasmine', opacity: 38 }

export function readWorkspaceBackground(): WorkspaceBackground {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(storageKey) ?? 'null')
    if (typeof saved !== 'object' || saved === null) return defaults

    const { enabled, portrait, opacity } = saved as Partial<Record<keyof WorkspaceBackground, unknown>>
    return {
      enabled: typeof enabled === 'boolean' ? enabled : defaults.enabled,
      portrait: workspacePortraits.find(option => option.id === portrait)?.id ?? defaults.portrait,
      opacity: typeof opacity === 'number' && Number.isFinite(opacity)
        ? Math.min(100, Math.max(0, Math.round(opacity)))
        : defaults.opacity,
    }
  } catch {
    return defaults
  }
}

export function saveWorkspaceBackground(background: WorkspaceBackground) {
  try { localStorage.setItem(storageKey, JSON.stringify(background)) } catch { /* Keep the session preference. */ }
}
