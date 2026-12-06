export const themes = [
  { id: 'C', label: '蓝白碗' },
  { id: 'D', label: '小克橙' },
  { id: 'E', label: '嘉豪灰' },
] as const

export type Theme = typeof themes[number]['id']
