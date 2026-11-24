import { invoke, isTauri } from '@tauri-apps/api/core'
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow'
import { LogOut, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import jasmineFlower from './assets/jasmine-flower.png'
import './styles/exit-dialog.css'

export function ExitDialog() {
  const dialog = useRef<HTMLDialogElement>(null)
  const cancelButton = useRef<HTMLButtonElement>(null)
  const confirming = useRef(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!isTauri()) return
    let disposed = false

    async function showRequestedExit() {
      if (disposed) return
      const requested = await invoke<boolean>('take_exit_request')
      if (disposed || !requested) return
      const element = dialog.current
      if (!element || element.open) return
      element.showModal()
      cancelButton.current?.focus()
    }

    const subscription = getCurrentWebviewWindow().listen('workstation-exit-requested', () => {
      void showRequestedExit().catch(console.error)
    })
    void subscription.then(showRequestedExit).catch(console.error)
    return () => {
      disposed = true
      void subscription.then(unlisten => unlisten()).catch(console.error)
    }
  }, [])

  function cancel() {
    if (confirming.current) return
    setError('')
    dialog.current?.close()
  }

  async function confirm() {
    if (confirming.current) return
    confirming.current = true
    setPending(true)
    setError('')
    try {
      await invoke('confirm_workstation_exit')
    } catch (reason) {
      setError(String(reason))
    } finally {
      confirming.current = false
      setPending(false)
    }
  }

  return <dialog className="exit-dialog" ref={dialog} aria-labelledby="exit-question"
    onCancel={event => { event.preventDefault(); cancel() }}>
    <header className="exit-dialog-header">
      <span className="exit-dialog-brand"><img src={jasmineFlower} width={23} height={23} alt="" /></span>
      <strong>Jasmine White</strong>
      <button className="exit-dialog-close" type="button" aria-label="关闭" aria-disabled={pending} onClick={cancel}>
        <X size={18} strokeWidth={1.7} aria-hidden="true" />
      </button>
    </header>
    <div className="exit-dialog-body">
      <span className="exit-dialog-icon"><LogOut size={26} strokeWidth={1.7} aria-hidden="true" /></span>
      <h2 id="exit-question">确定要退出 Jasmine White 吗？</h2>
    </div>
    {error && <p className="exit-dialog-error" role="alert">{error}</p>}
    <footer className="exit-dialog-actions">
      <button ref={cancelButton} type="button" aria-disabled={pending} onClick={cancel}>取消</button>
      <button className="exit-dialog-confirm" type="button" aria-disabled={pending} onClick={() => void confirm()}>
        {pending ? '正在退出…' : '确认退出'}
      </button>
    </footer>
  </dialog>
}
