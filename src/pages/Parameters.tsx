import { useState } from 'react'
import { Aperture, Expand, Image } from 'lucide-react'
import { Action, Actions, Choice, Empty, Field, Info, Panel, PathField, Tabs, Toggle } from '../components'

import { PivRoi } from './PivRoi'
import { PivPreprocessing } from './PivPreprocessing'
import type { PreprocessingModel } from './usePivlab'
import type { useConditions } from './useConditions'
import type { Toolchain } from './useToolchain'

const tools = ['PIVlab', 'Tecplot'] as const
const views = ['图像与预处理', 'ROI 与 Mask', '计算与校验'] as const
type View = typeof views[number]

function PivCalculation() {
  return <div className="layout parameters-layout">
    <div className="stack">
      <Panel title="计算参数"><div className="stack tight"><Choice label="分析方法" options={[]} /><Field label="窗口尺寸 (px)" type="number" /><Field label="步长 (px)" type="number" /></div></Panel>
      <Panel title="校验设置"><div className="stack tight"><Toggle>速度校验</Toggle><Toggle>图像校验</Toggle></div></Panel>
    </div>
    <Panel title="计算结果" icon={Aperture} className="canvas-panel">
      <div className="row canvas-tools"><Action>原图</Action><Action>矢量叠加</Action><Action icon={Expand}>适合窗口</Action></div>
      <div className="canvas-surface"><Empty icon={Image} label="暂无计算结果" /></div>
    </Panel>
    <div className="stack">
      <Panel title="计算摘要"><Info labels={['参数版本', '处理帧数', '有效矢量']} /></Panel>
      <Panel title="矢量图例"><Info labels={['有效矢量', '无效矢量']} /></Panel>
    </div>
  </div>
}

export function Parameters({ root, toolchain, model, conditions, batchBusy }: {
  root: string; toolchain: Toolchain; model: PreprocessingModel; conditions: ReturnType<typeof useConditions>; batchBusy: boolean
}) {
  const snapshot = conditions.snapshot?.root === root ? conditions.snapshot : null
  const cases = snapshot?.cases ?? []
  const current = cases.find(item => item.name === conditions.activeName) ?? cases[0]
  const scanError = !snapshot && conditions.message?.error ? conditions.message.text : ''
  const pivMissing = toolchain.unavailable('matlab', 'pivlab')
  const tecMissing = toolchain.unavailable('tecplot')
  const [tool, setTool] = useState<typeof tools[number]>('PIVlab')
  const [view, setView] = useState<View>(views[0])
  const [roiOpened, setRoiOpened] = useState(false)
  function selectView(next: View) {
    if (next === 'ROI 与 Mask') setRoiOpened(true)
    setView(next)
  }

  return <>
    <div className="parameter-nav">
      <div className="parameter-subnav" hidden={tool !== 'PIVlab'}>
        <Tabs items={views} value={view} onChange={selectView} label="PIVlab 配置页面" />
      </div>
      <Tabs items={tools} value={tool} onChange={setTool} label="参数工具" />
    </div>
    <div className="tab-content" hidden={tool !== 'PIVlab'}>
      <div className="tab-content" hidden={view !== '图像与预处理'}>
        <PivPreprocessing root={root} current={current} cases={cases} selectCase={conditions.setActiveName}
          unavailable={scanError || toolchain.unavailable('python')} model={model} batchBusy={batchBusy} loading={Boolean(root && !snapshot && !scanError)} />
      </div>
      {roiOpened && <div className="tab-content" hidden={view !== 'ROI 与 Mask'}>
        <PivRoi root={root} current={current} cases={cases} selectCase={conditions.setActiveName} batchBusy={batchBusy}
          unavailable={toolchain.unavailable('maskEditor')} />
      </div>}
      <div className="tab-content" hidden={view !== '计算与校验'}>
        {pivMissing && <p className="notice">{pivMissing}</p>}
        <div className="tab-content" hidden={Boolean(pivMissing)}><PivCalculation /></div>
      </div>
    </div>
    <div className="tab-content" hidden={tool !== 'Tecplot'}>
      {tecMissing && <p className="notice">{tecMissing}</p>}
      <div className="tab-content" hidden={Boolean(tecMissing)}>
        <div className="layout thirds">
          <Panel title="输入与模板"><div className="form-grid"><PathField label="输入位置" /><PathField label="出图模板" placeholder="输入模板路径" /></div></Panel>
          <Panel title="校准与单位"><Info labels={['校准来源', '单位约定']} /></Panel>
          <Panel title="输出设置"><div className="form-grid"><PathField label="输出目录" /></div></Panel>
        </div>
        <Actions><Action>还原参数</Action><Action primary>保存参数</Action><Action>应用配置</Action></Actions>
      </div>
    </div>
  </>
}
