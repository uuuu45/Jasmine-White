import { useState } from 'react'
import { Tabs } from '../components'

import { PivRoi } from './PivRoi'
import { PivCalculation } from './PivCalculation'
import { PivPreprocessing } from './PivPreprocessing'
import { TecplotParameters } from './TecplotParameters'
import { defaults, type PreprocessingModel } from './usePivlab'
import type { BatchJob } from './usePivBatch'
import type { useConditions } from './useConditions'
import type { Toolchain } from './useToolchain'

const tools = ['PIVlab', 'Tecplot'] as const
const views = ['图像与预处理', 'ROI 与 Mask', '计算与校验'] as const
const tecplotViews = ['出图设置', '工况校准'] as const
type View = typeof views[number]

export function Parameters({ root, toolchain, model, conditions, active, batchBusy, runningBatch, previewEnabled, trialEnabled }: {
  root: string; toolchain: Toolchain; model: PreprocessingModel; conditions: ReturnType<typeof useConditions>; batchBusy: boolean; previewEnabled: boolean; trialEnabled: boolean
  runningBatch?: BatchJob
  active: boolean
}) {
  const snapshot = conditions.snapshot?.root === root ? conditions.snapshot : null
  const cases = snapshot?.cases ?? []
  const current = cases.find(item => item.name === conditions.activeName) ?? cases[0]
  const scanError = !snapshot && conditions.message?.error ? conditions.message.text : ''
  const matlabUnavailable = toolchain.unavailable('matlab', 'pivlab')
  const previewUnavailable = previewEnabled ? '' : matlabUnavailable
  const trialUnavailable = previewUnavailable || (trialEnabled ? '' : matlabUnavailable)
  const tecMissing = toolchain.unavailable('tecplot')
  const [tool, setTool] = useState<typeof tools[number]>('PIVlab')
  const [tecplotOpened, setTecplotOpened] = useState(false)
  const [tecplotView, setTecplotView] = useState<typeof tecplotViews[number]>(tecplotViews[0])
  const [view, setView] = useState<View>(views[0])
  const [roiOpened, setRoiOpened] = useState(false)
  const [calculationOpened, setCalculationOpened] = useState(false)
  const [geometryRevisions, setGeometryRevisions] = useState<Record<string, number>>({})
  function geometryApplied(experiment: string) {
    setGeometryRevisions(previous => ({ ...previous, [experiment]: (previous[experiment] ?? 0) + 1 }))
  }
  function selectView(next: View) {
    if (next === 'ROI 与 Mask') setRoiOpened(true)
    if (next === '计算与校验') setCalculationOpened(true)
    setView(next)
  }

  return <>
    <div className="parameter-nav">
      <div className="parameter-subnav" hidden={tool !== 'PIVlab'}>
        <Tabs items={views} value={view} onChange={selectView} label="PIVlab 配置页面" />
      </div>
      <div className="parameter-subnav" hidden={tool !== 'Tecplot'}>
        <Tabs items={tecplotViews} value={tecplotView} onChange={setTecplotView} label="Tecplot 配置页面" />
      </div>
      <Tabs items={tools} value={tool} onChange={next => {
        if (next === 'Tecplot') setTecplotOpened(true)
        setTool(next)
      }} label="参数工具" />
    </div>
    <div className="tab-content" hidden={tool !== 'PIVlab'}>
      <div className="tab-content" hidden={view !== '图像与预处理'}>
        <PivPreprocessing root={root} current={current} cases={cases} selectCase={conditions.setActiveName}
          unavailable={scanError || previewUnavailable} model={model} batchBusy={batchBusy} loading={Boolean(root && !snapshot && !scanError)} />
      </div>
      {roiOpened && <div className="tab-content" hidden={view !== 'ROI 与 Mask'}>
        <PivRoi root={root} current={current} cases={cases} selectCase={conditions.setActiveName} batchBusy={batchBusy}
          unavailable={scanError} onApplied={geometryApplied} />
      </div>}
      {calculationOpened && <div className="tab-content" hidden={view !== '计算与校验'}>
        <PivCalculation root={root} current={current} cases={cases} selectCase={conditions.setActiveName}
          preprocessing={model.draft} geometryRevision={geometryRevisions[root] ?? 0}
          unavailable={trialUnavailable || scanError} batchBusy={batchBusy} pythonTrial={trialEnabled} pythonPreprocessing={previewEnabled}
          loading={Boolean(root && !snapshot && !scanError)} />
      </div>}
    </div>
    {tecplotOpened && <div className="tab-content" hidden={tool !== 'Tecplot'}>
      <TecplotParameters root={root} cases={cases} unavailable={tecMissing} active={active && tool === 'Tecplot'}
        showCalibration={tecplotView === '工况校准'}
        preprocessing={model.configuration?.settings ?? defaults} batchBusy={batchBusy} runningBatch={runningBatch}
        previewUnavailable={matlabUnavailable || model.configurationError
          || (model.configuration === undefined || model.saving ? '正在读取预处理参数。' : '')} />
    </div>}
  </>
}
