type PhaseCount = { completed: number; total: number; skipped?: boolean }

export type PhaseTiming = {
  firstAt: number
  firstCompleted: number
  latestAt: number
  completed: number
  total: number
}

export function samplePhaseTiming(timing: PhaseTiming | undefined, { completed, total, skipped }: PhaseCount, now: number): PhaseTiming | undefined {
  if (skipped || total < 2 || completed >= total) return undefined
  if (!timing || timing.total !== total || completed < timing.completed) {
    return { firstAt: now, latestAt: now, firstCompleted: completed, completed, total }
  }
  if (completed === timing.completed || now <= timing.latestAt) return timing
  return { ...timing, latestAt: now, completed }
}

export function phaseRemainingSeconds(timing?: PhaseTiming): number | undefined {
  if (!timing) return undefined
  const elapsed = (timing.latestAt - timing.firstAt) / 1000
  const processed = timing.completed - timing.firstCompleted
  if (elapsed < 2 || processed < 2) return undefined
  return Math.ceil((timing.total - timing.completed) * elapsed / processed)
}
