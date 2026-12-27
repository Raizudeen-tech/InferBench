import { useState, useEffect, type ReactNode } from 'react'
import type { Opts } from './data'

export function Field({
  label,
  children,
  wide = false,
  hint,
  issue,
}: {
  label: string
  children: ReactNode
  wide?: boolean
  hint?: string
  issue?: string
}) {
  return (
    <label className={wide ? 'field wide' : 'field'}>
      <span>{label}</span>
      {children}
      {issue && (
        <small role="alert" className="field-error">
          {issue}
        </small>
      )}
      {hint && <small>{hint}</small>}
    </label>
  )
}
export function Select({
  value,
  options,
  set,
}: {
  value: string
  options: Opts
  set: (s: string) => void
}) {
  return (
    <select value={value} onChange={(e) => set(e.target.value)}>
      {Object.entries(options).map(([k, v]) => (
        <option key={k} value={k}>
          {v}
        </option>
      ))}
    </select>
  )
}
export function NumberBox({
  value,
  set,
  optional = false,
  placeholder,
}: {
  value: number | null
  set: (n: any) => void
  optional?: boolean
  placeholder?: string
}) {
  const [text, write] = useState(String(value ?? ''))
  useEffect(() => {
    if (Number(text) !== value || (text === '' && value === 0)) write(String(value ?? ''))
  }, [value])
  return (
    <input
      type="number"
      step="any"
      value={text}
      placeholder={placeholder ?? (optional ? 'Provider default' : '0')}
      onChange={(e) => {
        write(e.target.value)
        set(e.target.value === '' && optional ? null : Number(e.target.value))
      }}
    />
  )
}
const parseList = (text: string) =>
  text
    .trim()
    .split(/[,\s]+/)
    .filter(Boolean)
    .map(Number)
export function NumberList({
  values,
  set,
  list,
}: {
  values: number[]
  set: (values: number[]) => void
  list?: string
}) {
  const [draft, write] = useState(values.join(', '))
  useEffect(() => {
    if (parseList(draft).join(',') !== values.join(',')) write(values.join(', '))
  }, [values])
  return (
    <input
      list={list}
      value={draft}
      onChange={(e) => {
        write(e.target.value)
        set(parseList(e.target.value))
      }}
      onBlur={() => write(values.join(', '))}
    />
  )
}
