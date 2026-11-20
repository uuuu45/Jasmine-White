import type { ComponentType } from 'react'
import type { LucideIcon } from 'lucide-react'

export interface PluginDefinition {
  id: string
  name: string
  version: string
  description: string
  defaultEnabled: boolean
  icon: LucideIcon
  sidebar?: ComponentType
}
