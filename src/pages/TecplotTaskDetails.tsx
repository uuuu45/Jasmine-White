import { Check, XCircle } from 'lucide-react'
import type { BatchJob } from './usePivBatch'
import type { CaseReadiness } from './workbenchPlan'
import { tecplotDirections, tecplotProductLabels, type TecplotDetails } from './workbenchTecplot'

const sources = { builtIn: '软件默认', experiment: '全局设置', case: '单工况配置' }
const datUnits = { pixel: '像素单位', si: '物理单位（m、m/s）', millimetres: '物理单位（mm、mm/s）' }
const meanLayouts = { independent: '独立图', combined: '四图组合', both: '独立图 + 四图组合' }
const rangeModes = { manual: '手动范围', auto_robust: '随机抽样 5% · 稳健范围', auto_full: '随机抽样 5% · 全范围' }
const rangeNumber = new Intl.NumberFormat('zh-CN', { maximumSignificantDigits: 6 })
const stageLabels = {
  read: '检查 DAT', template: '准备 LPK', sample: '抽样色标', prepare: '计算时均场', seeds: '迭代选点',
  render: '批量出图', publish: '发布结果',
} as const
type Step = keyof typeof stageLabels

function TecplotStages({ job, details }: { job?: BatchJob; details?: TecplotDetails | null }) {
  const settings = details?.configuration.settings
  const mean = settings?.mode === 'mean_four'
  const steps: Step[] = ['read']
  if (!mean && settings?.scaleMode === 'per_case' && settings.instantRangeMode && settings.instantRangeMode !== 'manual') {
    steps.push('sample')
  }
  if (!mean && settings && (settings.automaticSeeds || !settings.streamlineSeeds?.points.length)) steps.push('seeds')
  steps.push('template')
  if (mean) {
    if (settings.rangeMode !== 'manual' && details?.frames !== 1) steps.push('sample')
    steps.push('prepare')
  }
  steps.push('render', 'publish')
  const event = job?.tecplotProgress
  const active = steps.findIndex(step => step === (event?.phase === 'done' ? 'publish' : event?.phase))
  return <ol className="piv-run-stages" aria-label="Tecplot 执行阶段">
    {steps.map((step, index) => {
      const current = active === index
      const done = job?.status === 'done' || index < active || (current && event?.phase === 'publish')
      const state = done ? 'done' : current && job?.status === 'error' ? 'error'
        : current && job?.status === 'running' ? 'current' : 'waiting'
      const count = current && event?.phase === step && event.total > 0
        ? `${event.completed.toLocaleString()} / ${event.total.toLocaleString()}` : ''
      return <li key={step} data-state={state} aria-current={current ? 'step' : undefined}>
        <span className="piv-run-stage-dot" aria-hidden="true">
          {done && <Check size={13} />}{state === 'error' && <XCircle size={14} />}
        </span>
        <strong>{stageLabels[step]}</strong>
        <small>{count || (done ? '已完成' : state === 'current' ? '进行中' : state === 'error' ? '失败' : '等待中')}</small>
      </li>
    })}
  </ol>
}

export function TecplotTaskDetails({ job, readiness, issue }: {
  job?: BatchJob; readiness?: CaseReadiness; issue?: string
}) {
  const planned = !job || job.status === 'waiting' || job.status === 'paused' && !job.tecplotDetails
  const details = job?.tecplotDetails ?? (planned ? readiness?.tecplotDetails : undefined)
  const configuration = details?.configuration
  const settings = configuration?.settings
  const available = job?.datCount ?? readiness?.datCount
  const dataPath = job?.datPath ?? readiness?.datPath
  const mean = settings?.mode === 'mean_four'
  const rangeMode = settings && (mean ? settings.rangeMode : settings.instantRangeMode ?? 'manual')
  const products = mean ? Object.keys(tecplotProductLabels) as (keyof typeof tecplotProductLabels)[] : settings?.products ?? []
  const templates = settings ? products.map(product => (mean ? '' : settings.instantTemplates[product]) || settings.template) : []
  const customTemplates = templates.filter(Boolean)
  const outputFormats = settings ? [
    settings.normalPng && `普通 PNG · ${settings.width} px`,
    settings.highPng && `高分辨 PNG · ${settings.highWidth} px`,
    settings.saveLpk && 'LPK',
    settings.nativeZones && '多 zone 布局',
    !mean && (settings.automaticSeeds || !settings.streamlineSeeds?.points.length) && settings.seedMeshPng && '选点网格 PNG',
  ].filter(Boolean).join('、') : ''
  const origin = job?.mode === 'chain' && job.result ? 'PIV 已完成，进入 Tecplot' : '从已有 DAT 开始出图'
  const missing = planned ? readiness ? '未能读取有效的 Tecplot 配置。' : '正在读取工况的 Tecplot 配置…'
    : '此任务没有保存运行配置。'
  const failure = job?.error || issue

  return <div id="piv-run-details-view" className="piv-run-output piv-run-tecplot-details">
    <TecplotStages job={job} details={details} />
    <div className="piv-run-tecplot-grid">
      <section>
        <h3>输入与配置</h3>
        <dl className="piv-run-output-files">
          <div><dt>本次起点</dt><dd>{origin}</dd></div>
          <div><dt>可用 DAT</dt><dd>{available === undefined ? '—' : `${available.toLocaleString()} 个文件`}</dd></div>
          {details?.datUnits && <div><dt>DAT 单位</dt><dd>{datUnits[details.datUnits]}</dd></div>}
          {details?.frames != null && <div><dt>{planned ? '计划使用' : '选用 DAT'}</dt><dd>{details.frames.toLocaleString()} 帧</dd></div>}
          {configuration && <div><dt>{planned ? '配置来源' : '运行配置'}</dt><dd title={configuration.path ?? undefined}>{sources[configuration.source]}</dd></div>}
          {settings && <div><dt>出图单位</dt><dd>{settings.units === 'physical' ? '物理单位' : '像素单位'}</dd></div>}
        </dl>
      </section>
      {settings && <section>
        <h3>出图与输出</h3>
        <dl className="piv-run-output-files">
          <div><dt>出图模式</dt><dd>{mean ? `时均四图 · ${meanLayouts[settings.figureLayout]}` : '瞬态'}</dd></div>
          <div><dt>出图变量</dt><dd>{products.map(product => tecplotProductLabels[product]).join('、')}</dd></div>
          <div><dt>输出格式</dt><dd>{outputFormats}</dd></div>
          <div><dt>色标</dt><dd>{!mean && settings.scaleMode === 'shared' ? '全局色标' : rangeModes[rangeMode ?? 'manual']}</dd></div>
          {!mean && <div><dt>流线起点</dt><dd>{!settings.automaticSeeds && settings.streamlineSeeds?.points.length
            ? `${settings.streamlineSeeds.points.length} 个 · ${tecplotDirections[settings.streamlineSeeds.direction]}`
            : '自动网格选点 · 双向'}</dd></div>}
          {job?.tecplotRanges && products.map(product => {
            const range = job.tecplotRanges?.[product]
            return range && <div key={product}><dt>{tecplotProductLabels[product]}</dt>
              <dd>{rangeNumber.format(range[0])} 至 {rangeNumber.format(range[1])}</dd></div>
          })}
          {products.includes('vorticity') && (settings.vorticitySmoothing || settings.vorticityWideDifference) && <div>
            <dt>涡量后处理</dt><dd>{[
              settings.vorticitySmoothing && `二维平滑 ${settings.vorticitySmoothingStrength}`,
              settings.vorticityWideDifference && `差分半径 ${settings.vorticityDifferenceStep} 个网格`,
            ].filter(Boolean).join(' · ')}</dd>
          </div>}
          <div><dt>批次与并发</dt><dd>每批 {settings.chunkSize} 帧 · {settings.parallelWorkers === 0 ? '自动并发' : `最多 ${settings.parallelWorkers} 个进程`}</dd></div>
          <div><dt>单批超时</dt><dd>{settings.timeoutSeconds} 秒</dd></div>
          {job?.tecplot && <div><dt>已发布</dt><dd>{job.tecplot.files.toLocaleString()} 个文件</dd></div>}
        </dl>
      </section>}
    </div>
    {dataPath && <dl className="piv-run-output-files">
      <div><dt>数据目录</dt><dd><code>{dataPath}</code></dd></div>
    </dl>}
    {details && <details className="piv-run-tecplot-paths">
      <summary>配置文件、模板与输出路径</summary>
      <dl className="piv-run-output-files">
        {configuration?.path && <div><dt>配置文件</dt><dd><code>{configuration.path}</code></dd></div>}
        <div><dt>模板来源</dt><dd>{customTemplates.length === 0 ? '按工况自动生成'
          : customTemplates.length === templates.length ? '指定模板' : '指定模板与自动模板'}</dd></div>
        {templates.map((template, index) => template && <div key={products[index]}>
          <dt>{tecplotProductLabels[products[index]]}</dt><dd><code>{template}</code></dd>
        </div>)}
        {settings?.units === 'physical' && settings.calibration && <div><dt>校准文件</dt><dd><code>{settings.calibration}</code></dd></div>}
        <div><dt>输出目录</dt><dd><code>{job?.tecplot?.path ?? details.outputDirectory}</code></dd></div>
      </dl>
    </details>}
    {!details && !failure && <p>{missing}</p>}
    {failure && <p className="piv-run-error" role="alert">{failure}</p>}
  </div>
}
