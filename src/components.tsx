import type { InputHTMLAttributes, ReactNode } from 'react'
import { FolderOpen, type LucideIcon } from 'lucide-react'

export function Panel({ title, icon: Icon, children, className = '' }: {
  title: string; icon?: LucideIcon; children: ReactNode; className?: string
}) {
  return <section className={`panel ${className}`}>
    <h2 className="panel-heading">{Icon && <Icon size={17} aria-hidden="true" />}{title}</h2>
    <div className="panel-body">{children}</div>
  </section>
}

export function Empty({ icon: Icon, label, detail }: {
  icon: LucideIcon; label: ReactNode; detail?: string
}) {
  return <div className="empty">
    <span className="empty-icon"><Icon size={24} strokeWidth={1.35} aria-hidden="true" /></span>
    <strong>{label}</strong>
    {detail && <small>{detail}</small>}
  </div>
}

export function Field({ label, wide, ...input }: InputHTMLAttributes<HTMLInputElement> & {
  label: string; wide?: boolean
}) {
  return <label className={wide ? 'field wide' : 'field'}>
    <span>{label}</span><input {...input} />
  </label>
}

export function PathField({ label, placeholder = '输入目录路径' }: {
  label: string; placeholder?: string
}) {
  return <div className="field wide">
    <label>{label}<input placeholder={placeholder} /></label>
    <button className="button path-button" disabled aria-label={`浏览${label}`}><FolderOpen size={16} /></button>
  </div>
}

export function Choice({ label, options }: { label: string; options: readonly string[] }) {
  return <label className="field"><span>{label}</span>
    <select defaultValue=""><option value="">请选择</option>
      {options.map(option => <option key={option}>{option}</option>)}
    </select>
  </label>
}

export function Toggle({ children, disabled = false, checked, onChange }: { children: ReactNode; disabled?: boolean; checked?: boolean; onChange?: (value: boolean) => void }) {
  return <label className="toggle"><input type="checkbox" disabled={disabled} checked={checked} onChange={onChange ? event => onChange(event.target.checked) : undefined} />{children}</label>
}

export function Action({ children, primary, danger, icon: Icon }: {
  children: ReactNode; primary?: boolean; danger?: boolean; icon?: LucideIcon
}) {
  return <button type="button" className={`button ${primary ? 'primary' : ''} ${danger ? 'danger' : ''}`} disabled>
    {Icon && <Icon size={16} aria-hidden="true" />}{children}
  </button>
}

export function Actions({ children, hint = '操作将在业务接入后可用', className = '' }: {
  children: ReactNode; hint?: ReactNode; className?: string
}) {
  return <div className={`actions ${className}`}>{hint != null && <small>{hint}</small>}<div className="row">{children}</div></div>
}

export function Tabs<T extends string>({ items, value, onChange, label }: {
  items: readonly T[]; value: T; onChange: (value: T) => void; label: string
}) {
  return <div className="tabs" role="group" aria-label={label}>
    {items.map(item => <button key={item} type="button" aria-pressed={item === value}
      onClick={() => onChange(item)}>{item}</button>)}
  </div>
}

export function Summary({ labels }: { labels: readonly string[] }) {
  return <div className="summary">
    {labels.map(label => <div key={label} className="metric"><span>{label}</span><strong>—</strong></div>)}
  </div>
}

export function Info({ labels }: { labels: readonly string[] }) {
  return <dl className="info">{labels.map(label => <div key={label}><dt>{label}</dt><dd>—</dd></div>)}</dl>
}

export function EmptyTable({ columns, icon, label }: { columns: readonly string[]; icon: LucideIcon; label: string }) {
  return <div className="table-wrap"><table aria-label={label}>
    <thead><tr>{columns.map(column => <th key={column} scope="col">{column}</th>)}</tr></thead>
    <tbody><tr><td colSpan={columns.length}><Empty icon={icon} label={label} /></td></tr></tbody>
  </table></div>
}
