export const themes = [
  { id: 'C', label: '海军蓝 + 科技蓝', english: 'Scientific Blue' },
  { id: 'D', label: '暖灰 + 赤陶铜', english: 'Warm Laboratory' },
  { id: 'E', label: '全深色 + 柔和琥珀', english: 'Midnight Workstation' },
] as const

export type Theme = typeof themes[number]['id']
