import type { ReactNode } from 'react'
import { AlertTriangle } from 'lucide-react'
import type { BatchConfiguration } from '../plugins/python-piv-preview'
import type { Condition } from './useConditions'
import type { Preprocessing } from './usePivlab'
import '../styles/batch-task-details.css'

type DetailRow = [label: string, value?: ReactNode]

const backgrounds = { off: '关闭', mean: '减去平均背景', minimum: '减去最小背景' }
const calculationSources = { case: '工况配置', experiment: '实验配置', default: '未保存 · 默认设置' }
const geometrySources = { native: 'ROI 与 Mask 配置', legacy: '旧版 ROI 配置', none: '未配置' }
const amount = (count: number | undefined, unit: string) => count === undefined ? undefined : `${count.toLocaleString()} ${unit}`
const enabled = (flag: boolean, setting?: string) => flag ? setting ?? '开启' : '关闭'

function DetailGroup({ title, source, fallback, path, rows }: {
  title: string; source?: string; fallback?: boolean; path?: string; rows: DetailRow[]
}) {
  return <section className="piv-task-group">
    <div className="piv-task-group-heading">
      <h3>{title}</h3>
      {source && <span className="piv-task-source" data-fallback={fallback}>{source}</span>}
    </div>
    <dl className="piv-task-fields">
      {rows.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value ?? '—'}</dd></div>)}
    </dl>
    {path && <code className="piv-task-path" title={path}>{path}</code>}
  </section>
}

export function BatchTaskDetails({ expanded, item, images, preprocessing, preprocessingPath, configuration, configurationPending,
  configurationError, toolchainIssue, inputIssue, jobError, preprocessingEngine, vectorEngine }: {
  expanded: boolean; item?: Condition; images?: number; preprocessing: Preprocessing; preprocessingPath?: string;
  configuration?: BatchConfiguration; configurationPending: boolean; configurationError?: string;
  toolchainIssue?: string; inputIssue?: string; jobError?: string; preprocessingEngine: string; vectorEngine: string
}) {
  const calculation = configuration?.calculation
  const settings = calculation?.settings
  const geometry = configuration?.geometry
  const unavailable = configurationPending ? '读取中' : '未读取'
  const pairs = images === undefined ? undefined : preprocessing.pairing === 'pairwise' ? Math.floor(images / 2) : Math.max(0, images - 1)
  const actualOverlap = settings?.windows[0] ? (1 - settings.firstStep / settings.windows[0]) * 100 : undefined
  const roiFromFile = geometry?.source === 'native' && geometry.rect === undefined
  const maskFromFile = geometry?.source === 'native' && geometry.maskPresent === undefined
  const roi = geometry?.rect ? geometry.rect.join(', ') + ' px'
    : roiFromFile ? '从几何配置读取' : geometry ? '未设置 · 全图' : undefined
  const mask = geometry?.maskPresent ? '已应用' : maskFromFile ? '从几何配置读取' : geometry ? '未设置' : undefined
  const issues = [...new Set([inputIssue || item?.problem, toolchainIssue, configurationError, ...(configuration?.issues ?? []), jobError]
    .map(issue => issue?.trim()).filter(Boolean))]
  const overlap = settings?.firstOverlapPercent
  const overlapAdjusted = overlap !== undefined && actualOverlap !== undefined && Math.abs(overlap - actualOverlap) > 0.00001
  const fftWindows = settings && `${settings.windows.join(' / ')} px`
  const overlapText = actualOverlap === undefined ? undefined : `${actualOverlap.toLocaleString(undefined, { maximumFractionDigits: 2 })}%`
  const summary: DetailRow[] = [
    ['计划处理', images === undefined ? undefined : `${amount(images, '张')} · ${amount(pairs, '对')}`],
    ['预处理 → 矢量计算', preprocessingEngine === vectorEngine ? vectorEngine : `${preprocessingEngine} → ${vectorEngine}`],
    ['FFT 窗口 / 首轮重叠', fftWindows ? `${fftWindows} · ${overlapText ?? '—'}` : unavailable],
    ['ROI 与 Mask', geometry ? `${geometry.rect ? '已框选' : roiFromFile ? '按配置' : '全图'} · Mask ${maskFromFile ? '按配置' : mask}` : unavailable],
  ]

  return <div className="piv-task-details">
    {issues.length > 0 && <div className="piv-task-issues" role="alert">
      <AlertTriangle size={16} aria-hidden="true" />
      <div><strong>需要检查</strong><ul>{issues.map(issue => <li key={issue}>{issue}</li>)}</ul></div>
    </div>}
    {expanded ? <div className="piv-task-groups">
      <DetailGroup title="图像序列" path={item?.rawPath} rows={[
        ['可用图像', amount(item?.frames, '张')], ['计划处理', amount(images, '张')], ['计划图像对', amount(pairs, '对')],
        ['配对方式', preprocessing.pairing === 'pairwise' ? '间隔配对' : '相邻配对'],
        ['图像格式', item?.formats.length ? item.formats.join(' / ') : undefined],
      ]} />
      <DetailGroup title="图像预处理" source={preprocessingPath ? '实验配置' : '未保存 · 默认设置'}
        fallback={!preprocessingPath} path={preprocessingPath} rows={[
          ['执行引擎', preprocessingEngine], ['背景扣除', backgrounds[preprocessing.background]], ['自动对比度', enabled(preprocessing.autoContrast)],
          ['CLAHE', enabled(preprocessing.clahe, amount(preprocessing.claheSize, 'px'))],
          ['高通滤波', enabled(preprocessing.highpass, amount(preprocessing.highpassSize, 'px'))],
          ['维纳滤波', enabled(preprocessing.wiener, amount(preprocessing.wienerSize, 'px'))],
        ]} />
      <DetailGroup title="ROI 与 Mask" source={geometry ? geometrySources[geometry.source] : unavailable}
        fallback={geometry?.source === 'none'} path={geometry?.path} rows={[
          ['分析区域', roi], ['Mask', mask],
        ]} />
      <DetailGroup title="矢量计算" source={calculation ? calculationSources[calculation.source] : unavailable}
        fallback={calculation?.source === 'default'} path={calculation?.path} rows={[
          ['执行引擎', vectorEngine], ['FFT 多轮窗口', fftWindows], ['首轮步长', amount(settings?.firstStep, 'px')],
          ['首轮有效重叠', overlapText],
          ...(overlapAdjusted ? ([['首轮目标重叠', `${overlap}%`]] satisfies DetailRow[]) : []),
        ]} />
      <DetailGroup title="速度校核与插补" source={settings ? undefined : unavailable} rows={[
        ['速度 Auto 校验', settings && enabled(settings.velocityAuto)],
        ['局部中值阈值', settings && enabled(settings.localMedian, String(settings.medianThreshold))],
        ['缺失矢量插补', settings && enabled(settings.interpolate)],
      ]} />
      <DetailGroup title="图像校核" source={settings ? undefined : unavailable} rows={[
        ['相关阈值', settings && enabled(settings.correlation, String(settings.correlationThreshold))],
      ]} />
    </div> : <dl className="piv-task-summary">
      {summary.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value ?? '—'}</dd></div>)}
    </dl>}
  </div>
}
