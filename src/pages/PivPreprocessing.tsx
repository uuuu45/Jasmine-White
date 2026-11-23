import { useId, useState } from 'react'
import { Aperture, ChevronLeft, ChevronRight, Image, SlidersHorizontal } from 'lucide-react'
import { Actions, Empty, Panel, Toggle } from '../components'
import { defaults, type ImageView, type Preprocessing, type PreprocessingModel } from './usePivlab'
import { PivPreviewViewer } from './PivPreviewViewer'
import type { Condition } from './useConditions'
import '../styles/pivlab.css'

const filters = [
  { key: 'clahe', label: '对比度增强（CLAHE）', size: 'claheSize', min: 2, max: 4096 },
  { key: 'highpass', label: '高通滤波', size: 'highpassSize', min: 1, max: 255 },
  { key: 'wiener', label: '维纳滤波', size: 'wienerSize', min: 1, max: 255 },
] as const

function Histogram({ data }: { data: number[] }) {
  const peak = Math.max(1, ...data)
  const shape = data.map((count, index) => `${index},${86 - (count / peak) * 84}`).join(' ')
  const title = useId()
  return <div className="piv-histogram">
    <svg viewBox="0 0 255 86" preserveAspectRatio="none" role="img" aria-labelledby={title}>
      <title id={title}>亮度分布直方图</title>
      <polygon points={`0,86 ${shape} 255,86`} />
    </svg>
    <div><span>0</span><span>255</span></div>
  </div>
}

export function PivPreprocessing({ root, current, cases, selectCase, unavailable, model, loading, batchBusy }: {
  root: string; current: Condition | undefined; cases: Condition[]; selectCase: (name: string) => void
  unavailable: string; model: PreprocessingModel; loading: boolean; batchBusy: boolean
}) {
  const [viewerOpen, setViewerOpen] = useState(false)
  const { draft, setDraft, configuration, configurationError, saving } = model
  const preview = model.job?.root === root && model.job.name === current?.name ? model.job : undefined
  const index = preview?.index ?? 0
  const view = preview?.view ?? 'raw'
  const busy = preview?.status === 'running'
  const running = model.job?.status === 'running'
  const frame = preview?.frames[index]
  const stale = Boolean(frame && preview?.settings !== draft)
  const background = preview?.backgrounds[preview.backgrounds.length === 2 ? index % 2 : 0]
  const backgroundLabel = preview?.backgrounds.length === 2
    ? (index % 2 === 0 ? '奇数帧背景' : '偶数帧背景') : '背景图'
  const image = view === 'background' ? background : frame?.[view]
  const filename = view === 'background' ? backgroundLabel : frame?.name
  const imageLabel = view === 'raw' ? '当前帧原图' : view === 'processed' ? '当前帧处理后图像' : backgroundLabel
  const progress = preview?.progress
  const percent = progress ? Math.floor(100 * progress.completed / progress.total) : undefined
  const count = preview?.frames.length ?? 0
  const caseBlocked = loading ? '正在读取工况…' : !current ? (root ? '当前实验没有可预览的工况。' : '请先在工况管理中选择实验目录。') : current.frames < 2 ? '所选工况至少需要两张原始图像。' : ''
  const blocked = unavailable || caseBlocked

  function update<K extends keyof Preprocessing>(key: K, value: Preprocessing[K]) {
    setDraft(previous => previous[key] === value ? previous : { ...previous, [key]: value })
  }
  function setIndex(next: number) {
    model.setJob(job => job && job === preview ? { ...job, index: next } : job)
  }
  function setView(next: ImageView) {
    model.setJob(job => job && job === preview ? { ...job, view: next } : job)
  }
  function load() {
    if (blocked || !current || running) return
    void model.preview(root, current.name)
  }
  return <>
    <div className="layout parameters-layout">
      <div className="stack">
        <Panel title="图像来源" icon={Image}>
          <div className="stack tight">
            <label className="field"><span>工况</span>
              <select aria-label="选择工况" value={current?.name ?? ''} disabled={!cases.length}
                onChange={event => selectCase(event.target.value)}>
                {!cases.length && <option value="">{loading ? '正在读取工况…' : '暂无工况'}</option>}
                {cases.map(item => <option key={item.name} value={item.name}>{item.name} | {item.frames.toLocaleString()} 张图片</option>)}
              </select>
            </label>
            <label className="field"><span>图像配对</span><select value={draft.pairing} disabled={Boolean(caseBlocked)}
              onChange={event => update('pairing', event.target.value as Preprocessing['pairing'])}>
              <option value="adjacent">连续配对（1–2、2–3）</option><option value="pairwise">隔组配对（1–2、3–4）</option>
            </select></label>
          </div>
        </Panel>
        <Panel title="预处理设置" icon={SlidersHorizontal}>
          <fieldset className="stack tight piv-filters" disabled={Boolean(caseBlocked)} aria-label="PIVlab 滤镜">
            {filters.map(filter => <div className="piv-filter" key={filter.key}>
              <Toggle checked={draft[filter.key]} onChange={value => update(filter.key, value)}>{filter.label}</Toggle>
              {'size' in filter && draft[filter.key] && <label className="field"><span>窗口尺寸 (px)</span>
                <input type="number" min={filter.min} max={filter.max} step="1" value={draft[filter.size]}
                  onChange={event => {
                    const value = event.target.valueAsNumber
                    if (Number.isInteger(value)) update(filter.size, value)
                  }}
                  onBlur={event => update(filter.size, Math.min(filter.max, Math.max(filter.min, event.target.valueAsNumber || filter.min)))} />
              </label>}
            </div>)}
            <label className="field"><span>背景去除</span><select value={draft.background}
              onChange={event => update('background', event.target.value as Preprocessing['background'])}>
              <option value="off">关闭</option><option value="mean">减去平均背景</option><option value="minimum">减去最小背景</option>
            </select></label>
          </fieldset>
        </Panel>
      </div>
      <Panel title="图像工作区" icon={Aperture} className="canvas-panel">
        <div className="row canvas-tools piv-canvas-tools">
          <button type="button" className="button" aria-pressed={view === 'raw'} onClick={() => setView('raw')}>原图</button>
          <button type="button" className="button" aria-pressed={view === 'processed'} onClick={() => setView('processed')}>处理后图</button>
          <button type="button" className="button" aria-pressed={view === 'background'} disabled={!background}
            onClick={() => setView('background')}>背景图</button>
          <Toggle checked={draft.autoContrast} disabled={Boolean(caseBlocked)}
            onChange={value => update('autoContrast', value)}>自动拉伸对比度</Toggle>
          <div className="row piv-frames" aria-label="预览帧切换">
            <button className="button" type="button" aria-label="上一张" disabled={index === 0} onClick={() => setIndex(index - 1)}><ChevronLeft size={15} /></button>
            <span className="piv-frame-count" aria-label="预览帧">{count ? index + 1 : 0} / {count}</span>
            <button className="button" type="button" aria-label="下一张" disabled={index + 1 >= count} onClick={() => setIndex(index + 1)}><ChevronRight size={15} /></button>
          </div>
        </div>
        <div className="canvas-surface piv-image" aria-busy={busy}>
          {image ? <button type="button" className="piv-preview-trigger" aria-label={`查看大图 · ${imageLabel}`}
            title="双击查看大图" onDoubleClick={() => setViewerOpen(true)}
            onClick={event => { if (event.detail === 0) setViewerOpen(true) }}>
            <img src={image.url} alt={imageLabel} draggable={false} />
          </button> :
            <Empty icon={Image} label={busy
              ? <>正在生成预览<span className="piv-progress-dots" aria-hidden="true">...</span>
                <span className="piv-progress">
                  <progress aria-label="预览处理进度" max={progress?.total ?? 100} value={progress?.completed} />
                  <span className="piv-progress-stage">
                    {progress ? (progress.completed === progress.total
                      ? '正在整理图像'
                      : progress.phase === 'background' ? '正在计算背景' : '正在处理预览帧') : '正在准备图像'}
                    {percent !== undefined && <span>{percent}%</span>}
                  </span>
                </span></>
              : blocked || '点击生成预览，查看前 10 张图像'} />}
        </div>
        <div className="panel-foot canvas-meta"><span>{image ? `${image.width} × ${image.height}` : '尺寸 —'}</span><span className="piv-filename" title={filename}>{filename}</span></div>
      </Panel>
      <div className="stack">
        <Panel title="图像直方图">{image ? <Histogram data={image.histogram} /> : <Empty icon={Image} label="暂无图像数据" />}</Panel>
        <Panel title="预处理摘要"><dl className="info">
          <div><dt>预览工况</dt><dd>{current?.name ?? '—'}</dd></div>
          <div><dt>预览张数</dt><dd>{current ? Math.min(10, current.frames) : '—'}</dd></div>
          {preview?.backgroundSample && <div><dt>背景图样本</dt><dd>
            {preview.backgroundSample.used.toLocaleString()} / {preview.backgroundSample.available.toLocaleString()} 张
          </dd></div>}
          <div><dt>批量参数</dt><dd>{configuration ? (JSON.stringify(draft) === JSON.stringify(configuration.settings) ? '使用当前设置' : '有未保存的修改') : '未保存 MAT 文件'}</dd></div>
        </dl></Panel>
      </div>
    </div>
    {viewerOpen && image && <PivPreviewViewer image={image} label={imageLabel} filename={filename}
      onClose={() => setViewerOpen(false)} />}
    {(configurationError || preview?.error) && <p className="piv-error" role="alert">{configurationError || preview?.error}</p>}
    {configuration && <p className="notice" role="status">MATLAB 配置已保存 <span className="piv-config-path">{configuration.path}</span></p>}
    <Actions hint={busy ? (preview.settings.background === 'mean' ? '正在读取样本计算平均背景。'
      : preview.settings.background === 'minimum' ? '正在读取样本计算最小背景。' : '正在生成预览。') : running ? '另一个工况正在生成预览。' : blocked || (stale ? '参数已更改，请重新生成预览。' : '')}>
      <button type="button" className="button" disabled={Boolean(caseBlocked)} onClick={() => setDraft(configuration?.settings ?? defaults)}>还原参数</button>
      <button type="button" className="button" disabled={!root || saving || batchBusy} title="写入实验的 pivlab_preprocessing.mat" onClick={() => void model.save()}>{saving ? '保存中…' : '保存 MAT'}</button>
      <button type="button" className="button primary" disabled={Boolean(blocked) || running} onClick={load}>{busy ? '正在生成…' : '生成预览'}</button>
    </Actions>
  </>
}
