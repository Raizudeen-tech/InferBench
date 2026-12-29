import { Children, cloneElement, isValidElement, useState, useEffect, useRef, useId, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Info } from 'lucide-react'
import type { Opts } from './data'

export function InfoTip({
  text,
  label = 'More information',
}: {
  text?: string
  label?: string
}) {
  const [open, setOpen] = useState(false)
  const [pinned, setPinned] = useState(false)
  const [pos, setPos] = useState<{ top: number; left: number; place: 'top' | 'bottom' }>({
    top: 0,
    left: 0,
    place: 'top',
  })
  const triggerRef = useRef<HTMLButtonElement>(null)
  const tipRef = useRef<HTMLSpanElement>(null)
  const closeTimer = useRef<number | null>(null)
  const tipId = useId()

  const clearTimer = () => {
    if (closeTimer.current != null) {
      window.clearTimeout(closeTimer.current)
      closeTimer.current = null
    }
  }

  const updatePos = () => {
    const el = triggerRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const tipWidth = Math.min(280, window.innerWidth - 24)
    const center = rect.left + rect.width / 2
    const left = Math.max(12, Math.min(window.innerWidth - tipWidth - 12, center - tipWidth / 2))
    const showBelow = rect.top < 110
    setPos({
      top: showBelow ? rect.bottom + 8 : rect.top - 8,
      left,
      place: showBelow ? 'bottom' : 'top',
    })
  }

  const show = () => {
    clearTimer()
    updatePos()
    setOpen(true)
  }

  const scheduleHide = () => {
    if (pinned) return
    clearTimer()
    closeTimer.current = window.setTimeout(() => setOpen(false), 120)
  }

  useEffect(() => {
    if (!open) return
    const onResize = () => updatePos()
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setPinned(false)
        setOpen(false)
      }
    }
    const onClickOutside = (e: MouseEvent | TouchEvent) => {
      const target = e.target as Node
      if (
        !triggerRef.current?.contains(target) &&
        !tipRef.current?.contains(target)
      ) {
        setPinned(false)
        setOpen(false)
      }
    }
    window.addEventListener('resize', onResize)
    window.addEventListener('scroll', onResize, true)
    window.addEventListener('keydown', onKey)
    document.addEventListener('mousedown', onClickOutside)
    document.addEventListener('touchstart', onClickOutside)
    return () => {
      window.removeEventListener('resize', onResize)
      window.removeEventListener('scroll', onResize, true)
      window.removeEventListener('keydown', onKey)
      document.removeEventListener('mousedown', onClickOutside)
      document.removeEventListener('touchstart', onClickOutside)
    }
  }, [open])

  useEffect(() => () => clearTimer(), [])

  if (!text) return null

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="info-tip-btn"
        aria-label={label}
        aria-expanded={open}
        aria-describedby={open ? tipId : undefined}
        onMouseEnter={show}
        onMouseLeave={scheduleHide}
        onFocus={show}
        onBlur={() => {
          if (!pinned) scheduleHide()
        }}
        onClick={(e) => {
          e.preventDefault()
          e.stopPropagation()
          clearTimer()
          if (open && pinned) {
            setPinned(false)
            setOpen(false)
          } else {
            updatePos()
            setPinned(true)
            setOpen(true)
          }
        }}
      >
        <Info size={13} aria-hidden="true" />
      </button>
      {open &&
        createPortal(
          <span
            ref={tipRef}
            id={tipId}
            role="tooltip"
            className={'info-tip-pop ' + pos.place}
            style={{ top: pos.top, left: pos.left }}
            onMouseEnter={clearTimer}
            onMouseLeave={scheduleHide}
            onClick={(e) => e.stopPropagation()}
          >
            {text}
          </span>,
          document.body,
        )}
    </>
  )
}

export function Field({
  label,
  children,
  wide = false,
  hint,
  info,
  issue,
}: {
  label: string
  children: ReactNode
  wide?: boolean
  hint?: string
  info?: string
  issue?: string
}) {
  const id = useId()
  const controls = Children.map(children, (child, index) =>
    index === 0 && isValidElement<{ id?: string }>(child) ? cloneElement(child, { id }) : child,
  )
  return (
    <div className={wide ? 'field wide' : 'field'}>
      <span className="field-label">
        <label htmlFor={id}>{label}</label>
        {info && <InfoTip text={info} label={'About ' + label} />}
      </span>
      {controls}
      {issue && (
        <small role="alert" className="field-error">
          {issue}
        </small>
      )}
      {hint && <small>{hint}</small>}
    </div>
  )
}

export function Select({
  id,
  value,
  options,
  set,
  ariaLabel,
}: {
  id?: string
  value: string
  options: Opts
  set: (s: string) => void
  ariaLabel?: string
}) {
  return (
    <select id={id} aria-label={ariaLabel} value={value} onChange={(e) => set(e.target.value)}>
      {Object.entries(options).map(([k, v]) => (
        <option key={k} value={k}>
          {v}
        </option>
      ))}
    </select>
  )
}

export function NumberBox({
  id,
  value,
  set,
  optional = false,
  placeholder,
}: {
  id?: string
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
      id={id}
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
  id,
  values,
  set,
  list,
}: {
  id?: string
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
      id={id}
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
