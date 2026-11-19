import { useState } from 'react'
import { Images, Palette, Plus, Puzzle } from 'lucide-react'
import { Action, Actions, Choice, EmptyTable, Field, Panel, Tabs, Toggle } from '../components'
import { themes, type Theme } from '../themes'

const settings = ['背景设置', '插件管理'] as const

export function Settings({ theme, applyTheme }: { theme: Theme; applyTheme: (value: Theme) => void }) {
  const [tab, setTab] = useState<typeof settings[number]>(settings[0])

  return <>
    <Tabs items={settings} value={tab} onChange={setTab} label="设置页面" />
    {tab === '背景设置' ? <>
      <Panel title="主题" icon={Palette}>
        <div className="theme-options">
          {themes.map(option => <button key={option.id} type="button" aria-pressed={theme === option.id}
            onClick={() => applyTheme(option.id)}>
            <span className={`swatch swatch-${option.id}`} aria-hidden="true"><i /><i /><i /></span>
            <span><strong>{option.id} · {option.label}</strong><small>{option.english}</small></span>
          </button>)}
        </div>
      </Panel>
      <Panel title="背景图库" icon={Images}>
        <div className="stack">
          <Toggle disabled>使用图片背景</Toggle>
          <div className="gallery-empty"><Action icon={Plus}>添加背景图片</Action><small>暂无背景图片</small></div>
          <div className="form-grid"><Choice label="显示方式" options={[]} /><Field label="背景透明度" type="range" disabled /></div>
          <Toggle disabled>定时切换</Toggle>
        </div>
      </Panel>
      <Actions hint="主题即时切换"><button className="button" type="button" onClick={() => applyTheme('E')}>恢复默认主题</button><Action primary>应用背景设置</Action></Actions>
    </> : <>
      <Panel title="插件列表" icon={Puzzle}>
        <EmptyTable icon={Puzzle} label="暂无插件记录" columns={['插件名称', '版本', '运行状态', '启用', '配置']} />
      </Panel>
      <Actions><Action>重新扫描</Action><Action primary>应用插件设置</Action></Actions>
    </>}
  </>
}
