export const themes = [
  { id: 'C', label: '海军蓝 + 科技蓝' },
  { id: 'D', label: '暖灰 + 赤陶铜' },
  { id: 'E', label: '全深色 + 柔和琥珀' },
] as const

export type Theme = typeof themes[number]['id']
