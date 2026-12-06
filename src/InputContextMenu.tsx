import { invoke, isTauri } from '@tauri-apps/api/core'
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import './styles/input-context-menu.css'

type Field = HTMLInputElement | HTMLTextAreaElement
type Menu = { field: Field; x: number; y: number; error?: string }
const textTypes = new Set(['text', 'search', 'url', 'tel', 'email', 'password', 'number'])
const actions = [
  { command: 'cut', label: '剪切', shortcut: 'Ctrl+X', writes: true },
  { command: 'copy', label: '复制', shortcut: 'Ctrl+C', writes: false },
  { command: 'paste', label: '粘贴', shortcut: 'Ctrl+V', writes: true },
  { command: 'selectAll', label: '全选', shortcut: 'Ctrl+A', writes: false },
] as const

export function InputContextMenu() {
  const [menu, setMenu] = useState<Menu>()
  const element = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!isTauri()) return
    function close() {
      setMenu(undefined)
    }
    function open(event: MouseEvent) {
      // The Mask canvas owns its context gesture.
      if (event.defaultPrevented) { close(); return }
      event.preventDefault()
      const field = event.target
      if (!(field instanceof HTMLTextAreaElement || field instanceof HTMLInputElement && textTypes.has(field.type))
        || field.matches(':disabled')) { close(); return }
      const bounds = field.getBoundingClientRect()
      const keyboard = event.button !== 2
      setMenu({ field, x: keyboard ? bounds.left : event.clientX, y: keyboard ? bounds.bottom : event.clientY })
    }
    function dismiss(event: PointerEvent) {
      if (!element.current || !event.composedPath().includes(element.current)) close()
    }
    document.addEventListener('contextmenu', open)
    document.addEventListener('pointerdown', dismiss, true)
    window.addEventListener('scroll', close, true)
    window.addEventListener('resize', close)
    window.addEventListener('blur', close)
    return () => {
      document.removeEventListener('contextmenu', open)
      document.removeEventListener('pointerdown', dismiss, true)
      window.removeEventListener('scroll', close, true)
      window.removeEventListener('resize', close)
      window.removeEventListener('blur', close)
    }
  }, [])

  useLayoutEffect(() => {
    const node = element.current
    if (!menu || !node) return
    const margin = 8
    node.style.left = `${Math.max(margin, Math.min(menu.x, window.innerWidth - node.offsetWidth - margin))}px`
    node.style.top = `${Math.max(margin, Math.min(menu.y, window.innerHeight - node.offsetHeight - margin))}px`
    node.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true })
  }, [menu])

  if (!menu) return null
  const currentMenu = menu
  const { field } = currentMenu

  async function choose(command: typeof actions[number]['command']) {
    setMenu(undefined)
    if (!field.isConnected || field.matches(':disabled')) return
    field.focus({ preventScroll: true })
    if (command !== 'paste') {
      document.execCommand(command)
      return
    }
    try {
      const text = await invoke<string | null>('read_input_clipboard')
      if (text && document.activeElement === field && !field.readOnly && !field.matches(':disabled')) {
        const clipboardData = new DataTransfer()
        clipboardData.setData('text/plain', text)
        const canInsert = field.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
        if (canInsert) document.execCommand('insertText', false, text)
      }
    } catch {
      if (document.activeElement === field) setMenu({ ...currentMenu, error: '无法读取剪贴板，请重试。' })
    }
  }

  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape' || event.key === 'Tab') {
      if (event.key === 'Escape') event.preventDefault()
      setMenu(undefined)
      field.focus({ preventScroll: true })
    } else if (['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
      event.preventDefault()
      const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
      const current = items.indexOf(document.activeElement as HTMLButtonElement)
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
        : (current + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length
      items[next]?.focus({ preventScroll: true })
    }
  }

  return createPortal(<div ref={element} className="input-context-menu" role="menu" aria-label="编辑文本" onKeyDown={navigate}>
    {actions.map(({ command, label, shortcut, writes }) => <button key={command} type="button" role="menuitem" tabIndex={-1}
      disabled={writes && field.readOnly} onClick={() => void choose(command)}>
      <span>{label}</span><kbd>{shortcut}</kbd>
    </button>)}
    {menu.error && <small role="alert">{menu.error}</small>}
  </div>, field.closest('dialog[open]') ?? document.body)
}
