import { useEffect, useState } from 'react'

export type ThemeMode = 'light' | 'dark' | 'system'
export type ResolvedTheme = 'light' | 'dark'

const THEME_KEY = 'inferbench-theme'
const listeners = new Set<() => void>()

export function getThemeMode(): ThemeMode {
  try {
    const saved = localStorage.getItem(THEME_KEY)
    if (saved === 'light' || saved === 'dark' || saved === 'system') return saved
  } catch {
    // Ignore storage errors in restricted contexts.
  }
  return 'system'
}

export function resolveTheme(mode: ThemeMode = getThemeMode()): ResolvedTheme {
  if (mode === 'light' || mode === 'dark') return mode
  if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches)
    return 'dark'
  return 'light'
}

export function applyTheme(mode: ThemeMode) {
  try {
    localStorage.setItem(THEME_KEY, mode)
  } catch {
    // Ignore storage errors.
  }
  const resolved = resolveTheme(mode)
  document.documentElement.setAttribute('data-theme', resolved)
  listeners.forEach((fn) => fn())
  return resolved
}

export function initTheme() {
  const mode = getThemeMode()
  const resolved = resolveTheme(mode)
  document.documentElement.setAttribute('data-theme', resolved)
  if (typeof window !== 'undefined' && window.matchMedia) {
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    media.addEventListener?.('change', () => {
      if (getThemeMode() === 'system') {
        document.documentElement.setAttribute('data-theme', resolveTheme('system'))
        listeners.forEach((fn) => fn())
      }
    })
  }
}

export function useTheme() {
  const [mode, setMode] = useState<ThemeMode>(getThemeMode)
  const [resolved, setResolved] = useState<ResolvedTheme>(() => resolveTheme(getThemeMode()))
  useEffect(() => {
    const sync = () => {
      const m = getThemeMode()
      setMode(m)
      setResolved(resolveTheme(m))
    }
    listeners.add(sync)
    return () => {
      listeners.delete(sync)
    }
  }, [])
  return {
    mode,
    resolved,
    setTheme: (next: ThemeMode) => {
      setMode(next)
      setResolved(applyTheme(next))
    },
    toggle: () => {
      const next: ThemeMode = resolved === 'dark' ? 'light' : 'dark'
      setMode(next)
      setResolved(applyTheme(next))
    },
  }
}
