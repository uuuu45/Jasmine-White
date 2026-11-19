import { invoke } from '@tauri-apps/api/core'
import { useEffect, useState } from 'react'
import './resource-monitor.css'

const metrics = [
  { key: 'cpu', label: 'CPU', title: '系统 CPU 使用率' },
  { key: 'memory', label: '内存', title: '系统物理内存使用率' },
  { key: 'gpu', label: 'GPU', title: '使用率最高的 GPU 引擎' },
] as const

type ResourceUsage = Record<typeof metrics[number]['key'], number | null>

export function ResourceMonitor() {
  const [usage, setUsage] = useState<ResourceUsage | null>(null)

  useEffect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined

    async function refresh() {
      try {
        const sample = await invoke<ResourceUsage>('plugin:resource-monitor|sample_usage')
        if (!cancelled) setUsage(sample)
      } catch {
        if (!cancelled) setUsage({ cpu: null, memory: null, gpu: null })
      } finally {
        if (!cancelled) timer = setTimeout(refresh, 2000)
      }
    }

    void refresh()
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [])

  return <section className="resource-monitor" aria-label="系统资源监控">
    <h2>资源监控</h2>
    {metrics.map(({ key, label, title }) => {
      const value = usage?.[key]
      const percent = value == null ? null : Math.round(value)
      const load = percent === null ? undefined : percent >= 80 ? 'high' : percent >= 60 ? 'elevated' : 'normal'
      return <div key={key} className="resource-monitor-row" data-load={load}
        title={percent !== null ? title : usage ? `${title}暂不可用` : '正在采样'}>
        <span>{label}</span><strong>{percent === null ? '—' : `${percent}%`}</strong>
        {value != null
          ? <meter aria-label={label} min={0} max={100} value={value} />
          : <div className="resource-monitor-track" aria-hidden="true" />}
      </div>
    })}
  </section>
}
