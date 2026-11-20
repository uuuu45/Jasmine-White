import { useState } from 'react'
import { Activity, Archive, Clapperboard, Database, FolderOpen, ListOrdered, Play, Terminal } from 'lucide-react'
import { Action, Actions, Choice, EmptyTable, Field, Info, Panel, PathField, Summary, Toggle } from '../components'

import { PivBatch } from './PivBatch'
import type { PreprocessingModel, PivBatchModel } from './usePivlab'
import type { Toolchain } from './useToolchain'

export function Run({ root, toolchain, configuration, savingConfiguration, batch }: { root: string; toolchain: Toolchain; configuration: PreprocessingModel['configuration']; savingConfiguration: boolean; batch: PivBatchModel }) {
  const [tool, setTool] = useState('PIVlab')
  const pivMissing = toolchain.unavailable('matlab', 'pivlab')
  const tecMissing = toolchain.unavailable('tecplot')
  const [mode, setMode] = useState<'case' | 'resume'>('case')
  return <>

    <Panel title="工作流配置" icon={Activity}>
      <div className="flow-options">
        <label className="field"><span>工作流</span><select value={tool} onChange={event => setTool(event.target.value)}>
          <option value="PIVlab">PIVlab 预处理{pivMissing ? '（不可用）' : ''}</option>
          <option value="Tecplot" disabled={Boolean(tecMissing)}>Tecplot{tecMissing ? '（不可用）' : ''}</option>
        </select></label>
        {tool === 'Tecplot' && !tecMissing && <>
        <fieldset className="check-row">
          <legend>执行模式</legend>
          {(['case', 'resume'] as const).map(option => <label key={option}>
            <input type="radio" name="run-mode" checked={mode === option} onChange={() => setMode(option)} />{option}
          </label>)}
        </fieldset>
        {mode === 'resume' && <Choice label="恢复记录" options={[]} />}
        </>}
      </div>
    </Panel>
    <div className="tab-content" hidden={tool !== 'PIVlab'}><PivBatch key={root} root={root} configuration={configuration} blocked={pivMissing || (savingConfiguration ? '正在保存 MATLAB 参数…' : '')} model={batch} /></div>
    {tool === 'Tecplot' && (tecMissing ? <p className="notice">{tecMissing}</p> : <>
    <div className="layout queue-layout">
      <Panel title="任务队列" icon={ListOrdered}><EmptyTable icon={ListOrdered} label="暂无任务" columns={['工况', '工作流', '状态']} /></Panel>
      <div className="stack">
        <Panel title="执行阶段" icon={Activity}>
          <ol className="pipeline" aria-label="执行阶段布局">
            <li>输入校验</li><li>工作流处理</li><li>产物检查</li>
          </ol>
          <Info labels={['当前工况', '当前阶段', '进度']} />
        </Panel>
        <Panel title="运行日志" icon={Terminal}><div className="log-empty">暂无运行日志</div></Panel>
      </div>
    </div>
    <Actions><Action>运行前检查</Action><Action>停止当前工况</Action><Action primary icon={Play}>开始运行</Action></Actions>
    </>)}
  </>
}

export function Video() {
  return <>
    <Summary labels={['扫描序列', '已完成', '导出中', '等待中']} />
    <div className="layout video-layout">
      <Panel title="图片来源" icon={FolderOpen}>
        <div className="stack tight"><PathField label="实验目录" /><Choice label="来源类型" options={['Raw 原图', 'Tecplot 瞬态结果']} /><Action>扫描图片</Action></div>
      </Panel>
      <Panel title="图片序列" icon={ListOrdered}>
        <EmptyTable icon={ListOrdered} label="暂无图片序列" columns={['工况 / 序列', '帧数', '尺寸']} />
      </Panel>
      <Panel title="输出参数" icon={Clapperboard}>
        <div className="stack tight"><Field label="播放帧率 (FPS)" placeholder="输入帧率" /><PathField label="输出目录" /><Info labels={['输出摘要', '预计时长']} /></div>
      </Panel>
    </div>
    <Panel title="导出队列"><EmptyTable icon={Clapperboard} label="暂无导出任务" columns={['图片序列', '帧数', '进度', '输出位置', '状态']} /></Panel>
    <Actions><Action>加入导出队列</Action><Action primary>生成视频</Action></Actions>
  </>
}

export function ArchivePage() {
  return <>
    <div className="context"><FolderOpen size={17} /><strong>实验目录</strong><span>未选择目录</span></div>
    <Summary labels={['工况总数', '当前占用', '预计释放', '实际释放']} />
    <div className="layout queue-layout">
      <Panel title="范围与文件类别" icon={Database}>
        <div className="stack tight">
          <Choice label="工况范围" options={['当前实验', '所选工况']} />
          <Toggle>分析产物</Toggle><Toggle>渲染图像</Toggle><Toggle>导出视频</Toggle>
          <p className="notice">保留原始图像与运行配置。清理范围由清理计划确认。</p>
        </div>
      </Panel>
      <Panel title="工况清单" icon={Archive}><EmptyTable icon={Archive} label="暂无工况记录" columns={['工况', '文件类别', '数量', '占用空间', '状态']} /></Panel>
    </div>
    <div className="layout split">
      <Panel title="操作日志" icon={Terminal}><div className="log-empty">暂无归档或清理记录</div></Panel>
      <Panel title="结果摘要"><Info labels={['归档文件', '实际释放空间']} /></Panel>
    </div>
    <Actions><Action>归档所选产物</Action><Action primary>生成清理计划</Action><Action danger>删除并释放空间</Action></Actions>
  </>
}
