import type { TecplotRangeMode, TecplotSeedSelection, TecplotUnits } from './workbenchTecplot'

export type TecplotNumeric = number | ''
type Range = [TecplotNumeric, TecplotNumeric]
type RawProfile = Record<string, unknown> & {
  version?: number
  streamlineSeeds?: TecplotSeedSelection | null
}
export type TecplotProfile = { path: string; settings: RawProfile }

export type TecplotSettings = {
  template: string
  speedTemplate: string
  calibration: string
  units: TecplotUnits
  normalPng: boolean
  highPng: boolean
  width: TecplotNumeric
  highWidth: TecplotNumeric
  scaleMode: 'shared' | 'per_case'
  instantRangeMode: TecplotRangeMode
  limit: TecplotNumeric
  chunkSize: TecplotNumeric
  timeoutSeconds: TecplotNumeric
  parallelWorkers: TecplotNumeric
  saveLpk: boolean
  nativeZones: boolean
  automaticSeeds: boolean
  seedMeshPng: boolean
  speedRanges: Record<TecplotUnits, Range>
}

const units = ['pixel', 'physical'] as const
const rangeKey = (unit: TecplotUnits) => `instant:${unit}`
const defaults = {
  template: '', calibration: '', units: 'pixel', normalPng: true, highPng: true, width: 1920, highWidth: 3840,
  scaleMode: 'per_case', instantRangeMode: 'auto_robust', limit: 0, chunkSize: 25, timeoutSeconds: 600,
  parallelWorkers: 0, saveLpk: false, nativeZones: false, automaticSeeds: false, seedMeshPng: false,
} as const satisfies Partial<TecplotSettings>
const persisted = Object.keys(defaults) as (keyof typeof defaults)[]
const defaultSpeedRanges: TecplotSettings['speedRanges'] = { pixel: [0, 12], physical: [0, 600] }

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function speedRange(value: unknown): Range | undefined {
  return Array.isArray(value) && value.length === 2 && value.every(entry => entry === '' || typeof entry === 'number')
    ? value as Range : undefined
}

function instantLegacy(raw: RawProfile, inherited: TecplotUnits) {
  return (raw.mode ?? 'instant_four') === 'instant_four' ? (raw.units ?? inherited) : undefined
}

function same(left: unknown, right: unknown) {
  return JSON.stringify(left) === JSON.stringify(right)
}

export function speedSettings(raw: RawProfile = {}, inherited?: TecplotSettings): TecplotSettings {
  const settings: TecplotSettings = { ...defaults, speedTemplate: '', speedRanges: defaultSpeedRanges, ...inherited }
  for (const key of persisted) {
    const setting = raw[key]
    if (setting !== undefined) Object.assign(settings, { [key]: setting })
  }
  const templates = object(raw.instantTemplates)
  if (typeof templates.speed === 'string') settings.speedTemplate = templates.speed
  const ranges = object(raw.rangeProfiles)
  const legacyUnit = instantLegacy(raw, inherited?.units ?? 'pixel')
  settings.speedRanges = {
    pixel: settings.speedRanges.pixel,
    physical: settings.speedRanges.physical,
  }
  for (const unit of units) {
    const range = speedRange(object(ranges[rangeKey(unit)]).speed ?? (legacyUnit === unit ? object(raw.ranges).speed : undefined))
    if (range) settings.speedRanges[unit] = range
  }
  if (raw.instantRangeMode === undefined && settings.scaleMode === 'per_case') {
    const active = settings.units
    const hasLocalRange = object(ranges[rangeKey(active)]).speed !== undefined || (legacyUnit === active && object(raw.ranges).speed !== undefined)
    if (hasLocalRange && !same(settings.speedRanges[active], defaultSpeedRanges[active])) settings.instantRangeMode = 'manual'
  }
  return settings
}

function withSpeed(raw: unknown, speed: unknown) {
  const result = { ...object(raw) }
  if (speed === undefined) delete result.speed
  else result.speed = speed
  return result
}

export function saveSpeedSettings(raw: RawProfile, settings: TecplotSettings, inherited: TecplotSettings, caseProfile: boolean): RawProfile {
  const result: RawProfile = { ...raw, version: 1 }
  for (const key of persisted) {
    if (caseProfile && same(settings[key], inherited[key])) delete result[key]
    else if (caseProfile || result[key] !== undefined || !same(settings[key], inherited[key])) result[key] = settings[key]
  }
  const templates = withSpeed(raw.instantTemplates, same(settings.speedTemplate, inherited.speedTemplate) ? undefined : settings.speedTemplate)
  if (Object.keys(templates).length) result.instantTemplates = templates
  else delete result.instantTemplates

  const activeLegacy = instantLegacy(raw, inherited.units)
  if (activeLegacy && object(raw.ranges).speed !== undefined) {
    const legacy = withSpeed(raw.ranges, undefined)
    if (Object.keys(legacy).length) result.ranges = legacy
    else delete result.ranges
  }
  const rangeProfiles = { ...object(raw.rangeProfiles) }
  for (const unit of units) {
    const key = rangeKey(unit)
    const range = same(settings.speedRanges[unit], inherited.speedRanges[unit]) ? undefined : settings.speedRanges[unit]
    const updated = withSpeed(rangeProfiles[key], range)
    if (Object.keys(updated).length) rangeProfiles[key] = updated
    else delete rangeProfiles[key]
  }
  if (Object.keys(rangeProfiles).length) result.rangeProfiles = rangeProfiles
  else delete result.rangeProfiles
  return result
}
