type PhaseCount = { completed: number; total: number; skipped?: boolean }

export function mergedPivValidation(velocity?: PhaseCount, image?: PhaseCount): PhaseCount | undefined {
  if (!velocity && !image) return undefined
  if (velocity?.skipped && image?.skipped) return { completed: 0, total: 0, skipped: true }
  const pairs = Math.max(velocity?.total ?? 0, image?.total ?? 0)
  const steps = [velocity, image].filter(step => !step?.skipped)
  return {
    completed: steps.reduce((sum, step) => sum + (step?.completed ?? 0), 0),
    total: steps.reduce((sum, step) => sum + (step?.total ?? pairs), 0),
  }
}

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

export function phaseRemainingSeconds(timing?: PhaseTiming, now = timing?.latestAt): number | undefined {
  if (!timing || now === undefined) return undefined
  const elapsed = (timing.latestAt - timing.firstAt) / 1000
  const processed = timing.completed - timing.firstCompleted
  if (elapsed < 2 || processed < 2) return undefined
  const secondsSinceSample = Math.max(0, now - timing.latestAt) / 1000
  const remaining = Math.ceil((timing.total - timing.completed) * elapsed / processed - secondsSinceSample)
  return remaining > 0 ? remaining : undefined
}
