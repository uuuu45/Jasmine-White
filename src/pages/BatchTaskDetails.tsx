import type { ReactNode } from 'react'
import { AlertTriangle } from 'lucide-react'
import { defaultBatchRunOptions, type BatchConfiguration, type BatchRunOptions } from '../plugins/python-piv-preview'
import type { Condition } from './useConditions'
import type { Preprocessing } from './usePivlab'
import { computeChunkPlan, formatChunkBreakdown } from './workbenchPlan'
import '../styles/batch-task-details.css'

type DetailRow = [label: string, value?: ReactNode]

const backgrounds = { off: '关闭', mean: '减去平均背景', minimum: '减去最小背景' }
const calculationSources = { case: '工况配置', experiment: '实验配置', default: '未保存 · 默认设置' }
const geometrySources = { native: 'ROI 与 Mask 配置', legacy: '旧版 ROI 配置', none: '未配置' }
const performanceLabels = { eco: '节能档（上限 3 进程）', normal: '正常档（上限 6 进程）', fast: '快速档（上限 10 进程）' }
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
  configurationError, toolchainIssue, inputIssue, jobError, preprocessingEngine, vectorEngine, runOptions }: {
  expanded: boolean; item?: Condition; images?: number; preprocessing: Preprocessing; preprocessingPath?: string;
  configuration?: BatchConfiguration; configurationPending: boolean; configurationError?: string;
  toolchainIssue?: string; inputIssue?: string; jobError?: string; preprocessingEngine: string; vectorEngine: string
  runOptions?: BatchRunOptions
}) {
  const options = runOptions ?? defaultBatchRunOptions
  const calculation = configuration?.calculation
  const settings = calculation?.settings
  const geometry = configuration?.geometry
  const unavailable = configurationPending ? '读取中' : '未读取'
  const plan = images === undefined ? undefined : computeChunkPlan(images, preprocessing.pairing, options.chunkMode ?? 'adaptive', options.chunkPairs)
  const pairs = plan?.pairs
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
  const chunkText = plan ? formatChunkBreakdown(plan) : '自适应'
  const summary: DetailRow[] = [
    ['计划处理', images === undefined ? undefined : `${amount(images, '张')} · ${amount(pairs, '对')}`],
    ['分段与输出', `${plan && plan.chunkCount > 1 ? `${plan.chunkCount} 段` : '单段'} · ${options.datFormat === 'compact5' ? '5 列 DAT' : '14 列 DAT'}`],
    ['FFT 窗口 / 首轮重叠', fftWindows ? `${fftWindows} · ${overlapText ?? '—'}` : unavailable],
    ['性能与缓存', `${performanceLabels[options.performanceMode].split('（')[0]} · ${options.streamPreprocess ? '流式零落盘' : '缓存像素'}`],
  ]

  return <div className="piv-task-details">
    {issues.length > 0 && <div className="piv-task-issues" role="alert">
      <AlertTriangle size={16} aria-hidden="true" />
      <div><strong>需要检查</strong><ul>{issues.map(issue => <li key={issue}>{issue}</li>)}</ul></div>
    </div>}
    {expanded ? <div className="piv-task-groups">
      <DetailGroup title="图像序列与分段" path={item?.rawPath} rows={[
        ['可用图像', amount(item?.frames, '张')], ['计划处理', amount(images, '张')], ['计划图像对', amount(pairs, '对')],
        ['配对方式', preprocessing.pairing === 'pairwise' ? '间隔配对（0 衔接帧）' : '相邻配对（1 衔接帧）'],
        ['分段策略', chunkText],
      ]} />
      <DetailGroup title="性能与输出" rows={[
        ['性能挡位', performanceLabels[options.performanceMode]],
        ['预处理策略', options.streamPreprocess ? '流式零落盘（推荐）' : '磁盘缓存 .pixels'],
        ['DAT 格式', options.datFormat === 'compact5' ? '5 列精简（x,y,u,v,isNaN）' : '14 列完整'],
        ['Session 策略', options.finalSessionOnly ? '仅存每段最终校核 Session' : '保存 FFT + 最终双 Session'],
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
      <DetailGroup title="速度与图像校核" source={settings ? undefined : unavailable} rows={[
        ['速度 Auto 校验', settings && enabled(settings.velocityAuto,
          (settings.velocityAutoScale ?? 1) > 1.001
            ? `开启（${(settings.velocityAutoScale ?? 1).toFixed(2)}×）`
            : '开启（1.00× 原版）')],
        ['局部中值阈值', settings && enabled(settings.localMedian, String(settings.medianThreshold))],
        ['缺失矢量插补', settings && enabled(settings.interpolate)],
        ['相关阈值', settings && enabled(settings.correlation, String(settings.correlationThreshold))],
      ]} />
    </div> : <dl className="piv-task-summary">
      {summary.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value ?? '—'}</dd></div>)}
    </dl>}
  </div>
}
