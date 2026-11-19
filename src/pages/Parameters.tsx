import { useState } from 'react'
import { Aperture, Crosshair, Expand, Image, Layers3, MousePointer2, Scan, SlidersHorizontal } from 'lucide-react'
import { Action, Actions, Choice, Empty, Field, Info, Panel, PathField, Tabs, Toggle } from '../components'

const tools = ['PIVlab', 'Tecplot'] as const
const views = ['图像与预处理', 'ROI 与 Mask', '计算与校验'] as const
type View = typeof views[number]

function CanvasPanel({ view }: { view: View }) {
  const roi = view === 'ROI 与 Mask'
  const results = view === '计算与校验'
  return <Panel title={results ? '计算结果' : '图像工作区'} icon={Aperture} className="canvas-panel">
    <div className="row canvas-tools">
      {roi ? <>
        <Action icon={MousePointer2}>选择</Action><Action icon={Scan}>绘制 ROI</Action><Action icon={Crosshair}>绘制 Mask</Action>
      </> : <><Action>原图</Action><Action>{results ? '矢量叠加' : '处理后图'}</Action></>}
      <Action icon={Expand}>适合窗口</Action>
    </div>
    <div className="canvas-surface">
      <Empty icon={Image} label={results ? '暂无计算结果' : '未载入图像'} />
    </div>
    <div className="panel-foot canvas-meta"><span>帧 — / —</span><span>尺寸 —</span><span>缩放 —</span></div>
  </Panel>
}

function PivParameters({ view }: { view: View }) {
  return <div className="layout parameters-layout" key={view}>
    {view === '图像与预处理' && <>
      <div className="stack">
        <Panel title="图像来源" icon={Image}><div className="form-grid"><PathField label="图像目录" /><Choice label="图像配对" options={[]} /></div></Panel>
        <Panel title="预处理设置" icon={SlidersHorizontal}>
          <div className="stack tight"><Toggle>对比度增强</Toggle><Toggle>背景去除</Toggle><Toggle>高通滤波</Toggle><Toggle>强度限制</Toggle></div>
        </Panel>
      </div>
      <CanvasPanel view={view} />
      <div className="stack">
        <Panel title="图像直方图"><Empty icon={Image} label="暂无图像数据" /></Panel>
        <Panel title="预处理摘要"><Info labels={['当前工况', '处理方式', '图像尺寸']} /></Panel>
      </div>
    </>}
    {view === 'ROI 与 Mask' && <>
      <div className="stack">
        <Panel title="图层与辅助" icon={Layers3}><div className="stack tight"><Toggle>显示 ROI</Toggle><Toggle>显示 Mask</Toggle><Toggle>显示坐标辅助</Toggle><Field label="叠加透明度" type="range" /></div></Panel>
      </div>
      <CanvasPanel view={view} />
      <div className="stack">
        <Panel title="ROI 属性"><Info labels={['X', 'Y', '宽度', '高度']} /></Panel>
        <Panel title="Mask 图层"><Empty icon={Layers3} label="暂无 Mask" /></Panel>
        <Panel title="几何校验"><Info labels={['校验状态', '有效区域']} /></Panel>
      </div>
    </>}
    {view === '计算与校验' && <>
      <div className="stack">
        <Panel title="计算参数"><div className="stack tight"><Choice label="分析方法" options={[]} /><Field label="窗口尺寸 (px)" type="number" /><Field label="步长 (px)" type="number" /></div></Panel>
        <Panel title="校验设置"><div className="stack tight"><Toggle>速度校验</Toggle><Toggle>图像校验</Toggle></div></Panel>
      </div>
      <CanvasPanel view={view} />
      <div className="stack">
        <Panel title="计算摘要"><Info labels={['参数版本', '处理帧数', '有效矢量']} /></Panel>
        <Panel title="矢量图例"><Info labels={['有效矢量', '无效矢量']} /></Panel>
      </div>
    </>}
  </div>
}

export function Parameters() {
  const [tool, setTool] = useState<typeof tools[number]>('PIVlab')
  const [view, setView] = useState<View>(views[0])

  return <>
    <Tabs items={tools} value={tool} onChange={setTool} label="参数工具" />
    <div className="context"><Layers3 size={17} /><strong>当前工况</strong><span>未选择工况</span></div>
    {tool === 'PIVlab' ? <>
      <Tabs items={views} value={view} onChange={setView} label="PIVlab 配置页面" />
      <PivParameters view={view} />
    </> : <div className="layout thirds">
      <Panel title="输入与模板"><div className="form-grid"><PathField label="输入位置" /><PathField label="出图模板" placeholder="输入模板路径" /></div></Panel>
      <Panel title="校准与单位"><Info labels={['校准来源', '单位约定']} /></Panel>
      <Panel title="输出设置"><div className="form-grid"><PathField label="输出目录" /></div></Panel>
    </div>}
    <Actions><Action>还原参数</Action><Action primary>保存参数</Action><Action>应用配置</Action></Actions>
  </>
}
