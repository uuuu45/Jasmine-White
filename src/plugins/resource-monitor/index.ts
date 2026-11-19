import { Activity } from 'lucide-react'
import { lazy } from 'react'
import type { PluginDefinition } from '../types'

export const resourceMonitor = {
  id: 'resource-monitor',
  name: '资源监控',
  version: '1.0.0',
  description: '在侧栏实时显示系统 CPU、内存和 GPU 使用率。',
  defaultEnabled: true,
  icon: Activity,
  sidebar: lazy(() => import('./ResourceMonitor').then(module => ({ default: module.ResourceMonitor }))),
} satisfies PluginDefinition
