import { useState } from 'react'
import { Activity, Play } from 'lucide-react'
import { Actions, Panel } from '../components'
import { usePivCases, type PreprocessingModel, type PivBatchModel } from './usePivlab'

export function PivBatch({ root, configuration, blocked, model }: { root: string; configuration: PreprocessingModel['configuration']; blocked: string; model: PivBatchModel }) {
  const snapshot = usePivCases(root)
  const [selected, setSelected] = useState<string[]>([])
  const cases = snapshot?.cases.filter(item => item.frames >= 2 && item.status !== 'error') ?? []
  const selectedCases = cases.filter(item => selected.includes(item.name)).map(item => item.name)
  const hint = blocked || (root && !configuration ? '请先在参数配置中保存 MATLAB 参数。' : '') || snapshot?.error || (!root ? '请先在工况管理中选择实验目录。' : !snapshot ? '正在读取工况…' :
    !cases.length ? '没有至少包含两张原图的工况。' : '读取已保存的 MATLAB 参数和各工况的 ROI，输出到 PIVlab 阶段目录。')
  return <>
    <Panel title="PIVlab 批量预处理" icon={Activity}>
      <fieldset className="stack tight piv-filters" disabled={Boolean(blocked) || model.busy} aria-label="批量工况">
        {cases.map(item => <label className="toggle" key={item.name}>
          <input type="checkbox" checked={selected.includes(item.name)} onChange={event =>
            setSelected(previous => event.target.checked ? [...previous, item.name] : previous.filter(name => name !== item.name))} />
          <span>{item.name} <small>（{item.frames.toLocaleString()} 张）</small></span>
        </label>)}
      </fieldset>
      <Actions hint={hint}>
        <button type="button" className="button primary" disabled={Boolean(blocked) || model.busy || !configuration || selectedCases.length === 0}
          onClick={() => void model.run(root, selectedCases)}><Play size={16} />{model.busy ? '正在处理…' : '开始预处理'}</button>
      </Actions>
    </Panel>
    {model.jobs.length > 0 && <Panel title="任务队列">
      <div className="table-wrap"><table className="piv-job-table">
        <thead><tr><th scope="col">工况</th><th scope="col">状态</th><th scope="col">结果</th></tr></thead>
        <tbody>{model.jobs.map(job => <tr key={job.name}><td>{job.name}</td><td>{job.status}</td>
          <td className={job.status === '失败' ? 'piv-error' : undefined}>{job.detail || '—'}</td></tr>)}</tbody>
      </table></div>
    </Panel>}
  </>
}
