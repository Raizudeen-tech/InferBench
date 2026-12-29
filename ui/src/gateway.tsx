import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  Ban,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  Coins,
  Copy,
  Eye,
  EyeOff,
  Gauge,
  GitBranch,
  History,
  KeyRound,
  Layers,
  Lock,
  LogOut,
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCw,
  Search,
  Server,
  Shield,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  Users,
  Wallet,
  X,
  Zap,
} from 'lucide-react'
import { api } from './data'
import './gateway.css'

type Protocol = 'chat' | 'embeddings' | 'responses'
type LimitKey =
  | 'rpm'
  | 'burst'
  | 'concurrency'
  | 'max_output'
  | 'tpm'
  | 'daily_tokens'
  | 'daily_usd'
  | 'monthly_usd'

export type Limits = {
  rpm: number
  burst: number
  concurrency: number
  max_output: number
  tpm: number
  daily_tokens: number
  daily_usd: number
  monthly_usd: number
  observe: string[]
}

export type RouteTarget = {
  base_url: string
  model: string
  key_env: string
  weight: number
}

export type Route = {
  alias: string
  critic?: { alias: string; rounds: number } | null
  enabled: boolean
  protocol: Protocol
  targets: RouteTarget[]
  failover: boolean
  timeout_ms: number
  input_price: number | null
  output_price: number | null
  context_tokens: number
  limits: Limits
}

export type Client = {
  name: string
  user: string
  routes: string[]
  prefix: string
  revoked: boolean
  limits: Limits
}

type GatewayEvent = {
  stage: string
  parent_id?: string
  user: string
  rejected: boolean
  attempts: number
  revision: number
  id: string
  ts: number
  route: string
  client: string
  source: string
  protocol: string
  target: string
  status: number
  upstream_status: number | null
  reason: string
  latency_ms: number
  first_byte_ms: number | null
  ttft_ms: number | null
  input_tokens: number | null
  output_tokens: number | null
  cost_usd: number | null
  warnings: string[]
}

type AuditEntry = {
  ts: number
  action: string
  subject: string
}

type UnresolvedItem = {
  id: string
  tokens: number
  micros: number
}

type GatewaySummary = {
  requests: number
  in_flight: number
  rpm: number
  failures: number
  rejected: number
  tokens: number | null
  cost_usd: number | null
  usage_count: number
  cost_count: number
  p50_ms: number | null
  p95_ms: number | null
  ttft_ms: number | null
  latency_count: number
  ttft_count: number
  dropped: number
}

type SeriesPoint = {
  ts: number
  requests: number
  failures: number
  rejected: number
}

type GatewayStatus = {
  missing_credentials?: string[]
  readonly: boolean
  users: Record<string, Limits>
  base_url: string
  routes: Route[]
  clients: Client[]
  limits: Limits
  retention_days: number
  rollup_days: number
  events: GatewayEvent[]
  audit: AuditEntry[]
  unresolved: UnresolvedItem[]
  summary: GatewaySummary
  series: SeriesPoint[]
}

type PreviewResult = {
  evaluated: number
  rejected: number
  warned: number
  at: number
}

type Tab = 'overview' | 'traffic' | 'routes' | 'access'

type Filters = {
  minutes: number
  route: string
  client: string
  source: '' | 'application' | 'benchmark'
  search: string
}

type Connection = { managed: true } | { managed: false; port: number; admin: string }
type ServiceState = { enabled: boolean; running: boolean }
type ServiceAction = 'inspect' | 'enable' | 'start' | 'restart' | 'stop' | 'disable'

type SecretReveal = {
  title: string
  subtitle: string
  key: string
  baseUrl?: string
  routeHint?: string
}

type LimitMeta = {
  key: LimitKey
  label: string
  unit: string
  integer: boolean
  hint: string
}

const LIMIT_FIELDS: LimitMeta[] = [
  {
    key: 'rpm',
    label: 'Requests / min',
    unit: 'req/m',
    integer: true,
    hint: 'Sustained request rate limit (0 disables).',
  },
  {
    key: 'burst',
    label: 'Burst capacity',
    unit: 'req',
    integer: true,
    hint: 'Burst capacity for the RPM rule. Zero uses the RPM value.',
  },
  {
    key: 'concurrency',
    label: 'Concurrency',
    unit: 'active',
    integer: true,
    hint: 'Simultaneous permits held through final byte.',
  },
  {
    key: 'max_output',
    label: 'Max output',
    unit: 'tok',
    integer: true,
    hint: 'Per-request output token ceiling.',
  },
  {
    key: 'tpm',
    label: 'Tokens / min',
    unit: 'tok/m',
    integer: true,
    hint: 'Tokens per UTC minute (0 disables).',
  },
  {
    key: 'daily_tokens',
    label: 'Daily tokens',
    unit: 'tok/d',
    integer: true,
    hint: 'UTC daily token quota (0 disables).',
  },
  {
    key: 'daily_usd',
    label: 'Daily spend',
    unit: 'USD/d',
    integer: false,
    hint: 'UTC daily USD budget cap (0 disables).',
  },
  {
    key: 'monthly_usd',
    label: 'Monthly spend',
    unit: 'USD/mo',
    integer: false,
    hint: 'UTC monthly USD budget cap (0 disables).',
  },
]

const LIMIT_LABEL_MAP: Record<string, string> = Object.fromEntries(
  LIMIT_FIELDS.map((f) => [f.key, f.label]),
)

const TIME_RANGES: { minutes: number; label: string }[] = [
  { minutes: 15, label: '15m' },
  { minutes: 60, label: '1h' },
  { minutes: 360, label: '6h' },
  { minutes: 1440, label: '24h' },
  { minutes: 10080, label: '7d' },
]

const DEFAULT_FILTERS: Filters = {
  minutes: 60,
  route: '',
  client: '',
  source: '',
  search: '',
}

const POLL_MS = 5000
const EVENTS_PER_PAGE = 25

const emptyLimits = (): Limits => ({
  rpm: 0,
  burst: 0,
  concurrency: 0,
  max_output: 0,
  tpm: 0,
  daily_tokens: 0,
  daily_usd: 0,
  monthly_usd: 0,
  observe: [],
})

function normalizeLimits(l?: Partial<Limits> | null): Limits {
  return {
    rpm: Number.isFinite(l?.rpm) ? (l!.rpm as number) : 0,
    burst: Number.isFinite(l?.burst) ? (l!.burst as number) : 0,
    concurrency: Number.isFinite(l?.concurrency) ? (l!.concurrency as number) : 0,
    max_output: Number.isFinite(l?.max_output) ? (l!.max_output as number) : 0,
    tpm: Number.isFinite(l?.tpm) ? (l!.tpm as number) : 0,
    daily_tokens: Number.isFinite(l?.daily_tokens) ? (l!.daily_tokens as number) : 0,
    daily_usd: Number.isFinite(l?.daily_usd) ? (l!.daily_usd as number) : 0,
    monthly_usd: Number.isFinite(l?.monthly_usd) ? (l!.monthly_usd as number) : 0,
    observe: Array.isArray(l?.observe) ? [...new Set(l!.observe)] : [],
  }
}

function cloneRoute(r: Route): Route {
  return {
    ...r,
    targets: (r.targets ?? []).map((t) => ({ ...t })),
    limits: normalizeLimits(r.limits),
  }
}

function newRouteDraft(): Route {
  return {
    alias: '',
    enabled: true,
    protocol: 'chat',
    targets: [{ base_url: '', model: '', key_env: '', weight: 1 }],
    failover: false,
    timeout_ms: 60000,
    input_price: null,
    output_price: null,
    context_tokens: 0,
    limits: emptyLimits(),
  }
}

function cloneClient(c: Client): Client {
  return {
    ...c,
    routes: [...(c.routes ?? [])],
    limits: normalizeLimits(c.limits),
  }
}

function newClientDraft(): Client {
  return {
    name: '',
    user: '',
    routes: [],
    prefix: '',
    revoked: false,
    limits: emptyLimits(),
  }
}

function errMsg(e: unknown): string {
  if (e instanceof Error && e.message) return e.message
  return 'Request failed'
}

function fmtNum(v: number | null | undefined, maxDecimals = 1): string {
  if (v == null || !Number.isFinite(v)) return '—'
  return v.toLocaleString('en-US', { maximumFractionDigits: maxDecimals })
}

function fmtInt(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return '—'
  return Math.round(v).toLocaleString('en-US')
}

function fmtCompact(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return '—'
  const abs = Math.abs(v)
  if (abs >= 1_000_000) return fmtNum(v / 1_000_000, abs >= 10_000_000 ? 1 : 2) + 'M'
  if (abs >= 1_000) return fmtNum(v / 1_000, abs >= 10_000 ? 1 : 2) + 'k'
  return fmtNum(v, 0)
}

function fmtMs(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return '—'
  if (v >= 1000) return fmtNum(v / 1000, 2) + ' s'
  return fmtNum(v, v < 10 ? 1 : 0) + ' ms'
}

function fmtUsd(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return '—'
  if (v === 0) return '$0.00'
  if (Math.abs(v) < 0.01) return '$' + v.toFixed(6).replace(/0+$/, '').replace(/\.$/, '.00')
  return '$' + v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 })
}

function fmtTime(ts: number, showDate = true): string {
  if (!Number.isFinite(ts) || ts <= 0) return '—'
  return new Date(ts).toLocaleString(
    undefined,
    showDate
      ? { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' }
      : { hour: '2-digit', minute: '2-digit', second: '2-digit' },
  )
}

function fmtAxisTime(ts: number, spanMs: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return ''
  const d = new Date(ts)
  if (spanMs > 36 * 3600_000) {
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
  }
  return d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
}

function fmtRel(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return '—'
  const diff = Math.max(0, Date.now() - ts)
  if (diff < 60_000) return `${Math.floor(diff / 1000)}s ago`
  if (diff < 3600_000) return `${Math.floor(diff / 60_000)}m ago`
  if (diff < 86_400_000) return `${Math.floor(diff / 3600_000)}h ago`
  return `${Math.floor(diff / 86_400_000)}d ago`
}

function windowLabel(minutes: number): string {
  const hit = TIME_RANGES.find((r) => r.minutes === minutes)
  if (hit) return hit.label
  if (minutes % 1440 === 0) return `${minutes / 1440}d`
  if (minutes % 60 === 0) return `${minutes / 60}h`
  return `${minutes}m`
}

function formatLimitVal(meta: LimitMeta, v: number): string {
  if (meta.key === 'daily_usd' || meta.key === 'monthly_usd') return fmtUsd(v)
  return `${fmtNum(v, 0)} ${meta.unit}`
}

function activeLimitEntries(limits?: Limits | null) {
  const norm = normalizeLimits(limits)
  const obs = new Set(norm.observe)
  return LIMIT_FIELDS.filter((f) => norm[f.key] > 0).map((f) => ({
    ...f,
    value: norm[f.key],
    mode: obs.has(f.key) ? ('observe' as const) : ('enforce' as const),
  }))
}

type EventKind = 'ok' | 'rejected' | 'upstream' | 'error'

function classifyEvent(ev: GatewayEvent): { kind: EventKind; label: string } {
  const blockedLocally =
    ev.upstream_status == null &&
    (ev.status === 401 || ev.status === 403 || ev.status === 413 || ev.status === 429)
  if (ev.rejected || blockedLocally) {
    return {
      kind: 'rejected',
      label: ev.reason || (ev.status === 429 ? 'Policy limit' : 'Policy denied'),
    }
  }
  if (ev.status === 429 && ev.upstream_status === 429) {
    return { kind: 'upstream', label: ev.reason || 'Upstream 429' }
  }
  if (ev.upstream_status != null && ev.upstream_status >= 400) {
    return { kind: 'upstream', label: ev.reason || `Upstream ${ev.upstream_status}` }
  }
  if (ev.status >= 400 || ev.status === 0) {
    return { kind: 'error', label: ev.reason || 'Failed' }
  }
  return { kind: 'ok', label: ev.reason || 'OK' }
}

function validateLimits(limits: Limits): string | null {
  if (limits.burst && !limits.rpm) return 'Set requests per minute before enabling a burst.'
  for (const f of LIMIT_FIELDS) {
    const v = limits[f.key]
    if (!Number.isFinite(v) || v < 0) return `${f.label} must be zero or a positive number.`
    if (f.integer && !Number.isSafeInteger(v)) return `${f.label} must be a whole number.`
  }
  return null
}

function validateRoute(r: Route): string | null {
  const alias = r.alias.trim()
  if (!alias || /\s/.test(alias) || /[\x00-\x1f\x7f]/.test(alias)) {
    return 'Route alias is required and cannot contain whitespace or control characters.'
  }
  if (!Number.isSafeInteger(r.timeout_ms) || r.timeout_ms < 1) {
    return 'Timeout must be a positive whole number of milliseconds.'
  }
  if (!Number.isSafeInteger(r.context_tokens) || r.context_tokens < 0) {
    return 'Context tokens must be zero (unknown) or a positive whole number.'
  }
  if (r.input_price != null && (!Number.isFinite(r.input_price) || r.input_price < 0)) {
    return 'Input price must be blank (unknown) or a nonnegative number.'
  }
  if (r.output_price != null && (!Number.isFinite(r.output_price) || r.output_price < 0)) {
    return 'Output price must be blank (unknown) or a nonnegative number.'
  }
  if (!r.targets.length) return 'Add at least one upstream target.'
  for (let i = 0; i < r.targets.length; i++) {
    const t = r.targets[i]
    const n = i + 1
    try {
      const u = new URL(t.base_url.trim())
      if (
        !['http:', 'https:'].includes(u.protocol) ||
        u.username ||
        u.password ||
        u.search ||
        u.hash
      ) {
        return `Target ${n}: use an HTTP or HTTPS base URL without credentials, query, or fragment.`
      }
    } catch {
      return `Target ${n}: enter a valid HTTP or HTTPS base URL.`
    }
    if (!t.model.trim()) return `Target ${n}: upstream model ID is required.`
    const env = t.key_env.trim()
    if (env && !/^INFERBENCH_UPSTREAM_[A-Z0-9_]+$/.test(env)) {
      return `Target ${n} needs a variable name starting with INFERBENCH_UPSTREAM_.`
    }
    if (!Number.isInteger(t.weight) || t.weight <= 0 || t.weight > 100000) {
      return `Target ${n} needs a whole-number weight between 1 and 100000.`
    }
  }
  return validateLimits(r.limits)
}

function validateClient(c: Client): string | null {
  if (!c.name.trim()) return 'Client key name is required.'
  if (!c.user.trim()) return 'Assign an owner to this key.'
  if (!c.routes.length) return 'Select a route before issuing a client key.'
  return validateLimits(c.limits)
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}

/* ---------- Reusable small components ---------- */

function NumInput({
  value,
  onChange,
  min = 0,
  step = 'any',
  optional = false,
  disabled = false,
  placeholder,
  ariaLabel,
}: {
  value: number | null
  onChange: (next: number | null) => void
  min?: number
  step?: number | 'any'
  optional?: boolean
  disabled?: boolean
  placeholder?: string
  ariaLabel?: string
}) {
  const [text, setText] = useState(value == null ? '' : String(value))
  useEffect(() => {
    setText((prev) => {
      if (value == null) return prev === '' ? prev : ''
      if (prev.trim() !== '' && Number(prev) === value) return prev
      return String(value)
    })
  }, [value])
  return (
    <input
      type="number"
      min={min}
      step={step}
      disabled={disabled}
      placeholder={placeholder}
      aria-label={ariaLabel}
      value={text}
      onChange={(e) => {
        const raw = e.target.value
        setText(raw)
        if (raw.trim() === '') {
          onChange(optional ? null : 0)
          return
        }
        const n = Number(raw)
        if (Number.isFinite(n)) onChange(n)
      }}
      onBlur={() => {
        setText(value == null ? '' : String(value))
      }}
    />
  )
}

function CopyBtn({
  text,
  label = 'Copy',
  notify,
  small = true,
}: {
  text: string
  label?: string
  notify: (s: string) => void
  small?: boolean
}) {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const t = window.setTimeout(() => setCopied(false), 1800)
    return () => window.clearTimeout(t)
  }, [copied])
  return (
    <button
      type="button"
      className={small ? 'gw-btn-sm' : undefined}
      onClick={async () => {
        const ok = await copyText(text)
        if (ok) {
          setCopied(true)
        } else {
          notify('Clipboard unavailable — select and copy manually.')
        }
      }}
    >
      {copied ? <Check size={13} /> : <Copy size={13} />}
      {copied ? 'Copied' : label}
    </button>
  )
}

function GwModal({
  title,
  subtitle,
  drawer = false,
  onClose,
  children,
}: {
  title: string
  subtitle?: string
  drawer?: boolean
  onClose: () => void
  children: ReactNode
}) {
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  return (
    <div
      className={drawer ? 'gw-backdrop drawer' : 'gw-backdrop'}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div className="gw-modal" role="dialog" aria-modal="true" aria-label={title}>
        <div className="gw-modal-head">
          <div>
            <h3>{title}</h3>
            {subtitle && <small>{subtitle}</small>}
          </div>
          <button type="button" className="gw-btn-sm" aria-label="Close dialog" onClick={onClose}>
            <X size={14} />
          </button>
        </div>
        {children}
      </div>
    </div>
  )
}

/* ---------- Interactive SVG Stacked Bar Chart ---------- */

function TrafficSeriesChart({ series, minutes }: { series: SeriesPoint[]; minutes: number }) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null)
  const [showOk, setShowOk] = useState(true)
  const [showRejected, setShowRejected] = useState(true)
  const [showFailed, setShowFailed] = useState(true)

  const normalized = useMemo(
    () =>
      (series ?? []).map((pt) => {
        const failed = Math.max(0, pt.failures || 0)
        const rejected = Math.max(0, pt.rejected || 0)
        const ok = Math.max(0, (pt.requests || 0) - failed - rejected)
        return {
          ts: pt.ts,
          total: pt.requests || 0,
          ok,
          rejected,
          failed,
        }
      }),
    [series],
  )

  const maxVisible = useMemo(() => {
    let m = 0
    for (const p of normalized) {
      const s = (showOk ? p.ok : 0) + (showRejected ? p.rejected : 0) + (showFailed ? p.failed : 0)
      if (s > m) m = s
    }
    if (m <= 0) return 4
    if (m <= 4) return 4
    const pow = Math.pow(10, Math.floor(Math.log10(m)))
    const step = m / pow <= 2 ? pow / 2 : m / pow <= 5 ? pow : pow * 2
    return Math.ceil(m / step) * step
  }, [normalized, showOk, showRejected, showFailed])

  const totalOk = normalized.reduce((n, p) => n + p.ok, 0)
  const totalRejected = normalized.reduce((n, p) => n + p.rejected, 0)
  const totalFailed = normalized.reduce((n, p) => n + p.failed, 0)

  if (!normalized.length) {
    return (
      <div className="gw-chart-empty">
        <div>
          No traffic buckets in the selected {windowLabel(minutes)} window.
          <br />
          <small>Send requests through the gateway or widen the time range.</small>
        </div>
      </div>
    )
  }

  const W = 680
  const H = 220
  const padL = 38
  const padR = 12
  const padT = 12
  const padB = 26
  const plotW = W - padL - padR
  const plotH = H - padT - padB
  const n = normalized.length
  const slotW = plotW / n
  const barW = Math.max(2, Math.min(24, slotW * 0.68))
  const spanMs = n > 1 ? Math.max(1, normalized[n - 1].ts - normalized[0].ts) : minutes * 60_000

  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((f) => ({
    y: padT + plotH * (1 - f),
    label: fmtCompact(Math.round(maxVisible * f)),
  }))

  const xTickIndices =
    n <= 6
      ? normalized.map((_, i) => i)
      : [
          0,
          Math.floor((n - 1) * 0.25),
          Math.floor((n - 1) * 0.5),
          Math.floor((n - 1) * 0.75),
          n - 1,
        ]
  const uniqueXTicks = [...new Set(xTickIndices)]

  const hovered = hoverIdx != null && normalized[hoverIdx] ? normalized[hoverIdx] : null
  const tooltipStyle =
    hoverIdx != null ? (hoverIdx + 0.5 > n / 2 ? { right: 8 } : { left: 8 }) : undefined

  return (
    <div className="gw-chart-wrap" onMouseLeave={() => setHoverIdx(null)}>
      <div className="gw-chart-legend">
        <button
          type="button"
          className={'gw-legend-btn' + (showOk ? '' : ' off')}
          aria-pressed={showOk}
          onClick={() => setShowOk((v) => !v)}
        >
          <span className="gw-legend-swatch" style={{ background: 'var(--secondary)' }} />
          Succeeded ({fmtInt(totalOk)})
        </button>
        <button
          type="button"
          className={'gw-legend-btn' + (showRejected ? '' : ' off')}
          aria-pressed={showRejected}
          onClick={() => setShowRejected((v) => !v)}
        >
          <span className="gw-legend-swatch" style={{ background: 'var(--amber)' }} />
          Policy rejected ({fmtInt(totalRejected)})
        </button>
        <button
          type="button"
          className={'gw-legend-btn' + (showFailed ? '' : ' off')}
          aria-pressed={showFailed}
          onClick={() => setShowFailed((v) => !v)}
        >
          <span className="gw-legend-swatch" style={{ background: 'var(--red)' }} />
          Upstream / failed ({fmtInt(totalFailed)})
        </button>
      </div>

      {hovered && (
        <div className="gw-chart-tooltip" style={tooltipStyle}>
          <div className="gw-chart-tooltip-time">{fmtTime(hovered.ts, spanMs > 86_400_000)}</div>
          <div className="gw-chart-tooltip-row">
            <span className="gw-chart-tooltip-label">Total</span>
            <b>{fmtInt(hovered.total)}</b>
          </div>
          {showOk && (
            <div className="gw-chart-tooltip-row">
              <span className="gw-chart-tooltip-label">
                <span className="gw-legend-swatch" style={{ background: 'var(--secondary)' }} />
                Succeeded
              </span>
              <b>{fmtInt(hovered.ok)}</b>
            </div>
          )}
          {showRejected && (
            <div className="gw-chart-tooltip-row">
              <span className="gw-chart-tooltip-label">
                <span className="gw-legend-swatch" style={{ background: 'var(--amber)' }} />
                Policy rejected
              </span>
              <b>{fmtInt(hovered.rejected)}</b>
            </div>
          )}
          {showFailed && (
            <div className="gw-chart-tooltip-row">
              <span className="gw-chart-tooltip-label">
                <span className="gw-legend-swatch" style={{ background: 'var(--red)' }} />
                Upstream / failed
              </span>
              <b>{fmtInt(hovered.failed)}</b>
            </div>
          )}
        </div>
      )}

      <svg
        className="gw-chart-svg"
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label={`Traffic over ${windowLabel(minutes)}: ${fmtInt(totalOk)} succeeded, ${fmtInt(totalRejected)} policy rejected, ${fmtInt(totalFailed)} failed`}
      >
        {yTicks.map((t, i) => (
          <g key={i}>
            <line
              x1={padL}
              y1={t.y}
              x2={W - padR}
              y2={t.y}
              stroke="var(--line)"
              strokeDasharray={i === 0 ? undefined : '3 3'}
              strokeWidth={1}
            />
            <text
              x={padL - 7}
              y={t.y + 3.5}
              textAnchor="end"
              fill="var(--muted)"
              fontSize={10.5}
              style={{ fontVariantNumeric: 'tabular-nums' }}
            >
              {t.label}
            </text>
          </g>
        ))}

        {normalized.map((pt, i) => {
          const cx = padL + slotW * (i + 0.5)
          const x = cx - barW / 2
          const okVal = showOk ? pt.ok : 0
          const rejVal = showRejected ? pt.rejected : 0
          const failVal = showFailed ? pt.failed : 0

          const hOk = (okVal / maxVisible) * plotH
          const hRej = (rejVal / maxVisible) * plotH
          const hFail = (failVal / maxVisible) * plotH
          const yOk = padT + plotH - hOk
          const yRej = yOk - hRej
          const yFail = yRej - hFail

          return (
            <g
              key={`${pt.ts}-${i}`}
              onMouseEnter={() => setHoverIdx(i)}
              onClick={() => setHoverIdx((cur) => (cur === i ? null : i))}
            >
              {hoverIdx === i && (
                <rect
                  x={padL + slotW * i}
                  y={padT}
                  width={slotW}
                  height={plotH}
                  fill="var(--surface-3)"
                  opacity={0.55}
                  rx={3}
                />
              )}
              {hOk > 0 && (
                <rect x={x} y={yOk} width={barW} height={hOk} fill="var(--secondary)" rx={1.5} />
              )}
              {hRej > 0 && (
                <rect x={x} y={yRej} width={barW} height={hRej} fill="var(--amber)" rx={1.5} />
              )}
              {hFail > 0 && (
                <rect x={x} y={yFail} width={barW} height={hFail} fill="var(--red)" rx={1.5} />
              )}
              <rect x={padL + slotW * i} y={padT} width={slotW} height={plotH} fill="transparent" />
            </g>
          )
        })}

        {uniqueXTicks.map((i) => {
          const cx = padL + slotW * (i + 0.5)
          const anchor = i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle'
          return (
            <text
              key={i}
              x={i === 0 ? padL : i === n - 1 ? W - padR : cx}
              y={H - 6}
              textAnchor={anchor}
              fill="var(--muted)"
              fontSize={10.5}
            >
              {fmtAxisTime(normalized[i].ts, spanMs)}
            </text>
          )
        })}
      </svg>
    </div>
  )
}

/* ---------- Limits Editor + Dry-run Preview ---------- */

function LimitsEditor({
  limits,
  onChange,
  onPreview,
  preview,
  previewBusy,
  disabled,
}: {
  limits: Limits
  onChange: (next: Limits) => void
  onPreview?: () => void
  preview?: PreviewResult | null
  previewBusy?: boolean
  disabled?: boolean
}) {
  const obsSet = new Set(limits.observe)

  const setField = (meta: LimitMeta, next: number | null) => {
    onChange({
      ...limits,
      [meta.key]: next != null && Number.isFinite(next) ? next : 0,
    })
  }

  const toggleObserve = (key: LimitKey) => {
    const next = new Set(limits.observe)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    onChange({ ...limits, observe: [...next] })
  }

  return (
    <div>
      <div className="gw-limits-grid">
        {LIMIT_FIELDS.map((meta) => {
          const val = limits[meta.key]
          const isObserve = obsSet.has(meta.key)
          const active = val > 0
          return (
            <div
              key={meta.key}
              className={'gw-limit-card' + (active ? (isObserve ? ' observe' : ' on') : '')}
            >
              <div className="gw-limit-head">
                <label>{meta.label}</label>
                {meta.key === 'burst' ? (
                  <small>RPM</small>
                ) : (
                  <button
                    type="button"
                    disabled={disabled}
                    className={'gw-mode-btn ' + (active ? (isObserve ? 'observe' : 'enforce') : '')}
                    title={
                      isObserve
                        ? 'Warning only — logs warning without blocking'
                        : 'Enforced — blocks traffic exceeding this limit'
                    }
                    onClick={() => toggleObserve(meta.key)}
                  >
                    {isObserve ? 'Observe' : 'Enforce'}
                  </button>
                )}
              </div>
              <div className="gw-limit-input-row">
                <NumInput
                  min={0}
                  step={meta.integer ? 1 : 'any'}
                  disabled={disabled}
                  value={val}
                  ariaLabel={meta.label}
                  onChange={(next) => setField(meta, next)}
                />
                <span className="gw-limit-unit">{meta.unit}</span>
              </div>
              <small style={{ fontSize: 10.5, lineHeight: 1.3 }}>{meta.hint}</small>
            </div>
          )
        })}
      </div>

      {onPreview && (
        <div className="gw-preview-box">
          <div className="gw-preview-metrics">
            {preview ? (
              <>
                <div className="gw-preview-stat">
                  <small>Evaluated</small>
                  <strong>{fmtInt(preview.evaluated)}</strong>
                </div>
                <div className="gw-preview-stat">
                  <small>Would reject</small>
                  <strong className={preview.rejected > 0 ? 'bad' : undefined}>
                    {fmtInt(preview.rejected)}
                  </strong>
                </div>
                <div className="gw-preview-stat">
                  <small>Would warn</small>
                  <strong className={preview.warned > 0 ? 'warn' : undefined}>
                    {fmtInt(preview.warned)}
                  </strong>
                </div>
                <small className="gw-subtle">
                  Checked {fmtTime(preview.at, false)} against recent metadata
                </small>
              </>
            ) : (
              <span className="gw-subtle">
                Test this draft policy against recent recorded metadata before saving.
              </span>
            )}
          </div>
          <button
            type="button"
            className="gw-btn-sm"
            disabled={previewBusy || disabled}
            onClick={onPreview}
          >
            {previewBusy ? <RefreshCw size={13} className="gw-spin" /> : <Eye size={13} />}
            {previewBusy ? 'Previewing…' : 'Preview policy'}
          </button>
        </div>
      )}
    </div>
  )
}

/* ---------- Event timing waterfall ---------- */

function TimingWaterfall({ ev }: { ev: GatewayEvent }) {
  const total = Math.max(0, ev.latency_ms || 0)
  const scale = Math.max(total, ev.first_byte_ms ?? 0, ev.ttft_ms ?? 0, 1)
  const ttfb =
    ev.first_byte_ms != null && ev.first_byte_ms >= 0 ? Math.min(ev.first_byte_ms, scale) : null
  const ttft = ev.ttft_ms != null && ev.ttft_ms >= 0 ? Math.min(ev.ttft_ms, scale) : null

  const pTtfb = ttfb != null ? (ttfb / scale) * 100 : 0
  const pTtftStart = ttfb != null ? pTtfb : 0
  const pTtftEnd = ttft != null ? Math.max(pTtftStart, (ttft / scale) * 100) : pTtftStart
  const pStreamStart = ttft != null ? pTtftEnd : ttfb != null ? pTtfb : 0
  const pTotalEnd = (total / scale) * 100

  return (
    <div className="gw-waterfall">
      <div className="gw-wf-track" aria-hidden="true">
        {ttfb != null && (
          <div
            className="gw-wf-seg"
            style={{ left: '0%', width: `${Math.max(1.5, pTtfb)}%`, background: 'var(--accent)' }}
          />
        )}
        {ttft != null && pTtftEnd > pTtftStart && (
          <div
            className="gw-wf-seg"
            style={{
              left: `${pTtftStart}%`,
              width: `${Math.max(1.5, pTtftEnd - pTtftStart)}%`,
              background: 'var(--amber)',
            }}
          />
        )}
        {pTotalEnd > pStreamStart && (
          <div
            className="gw-wf-seg"
            style={{
              left: `${pStreamStart}%`,
              width: `${Math.max(1.5, pTotalEnd - pStreamStart)}%`,
              background: 'var(--secondary)',
            }}
          />
        )}
      </div>
      <div className="gw-wf-legend">
        <div className="gw-wf-item">
          <small>
            <span className="gw-legend-swatch" style={{ background: 'var(--accent)' }} />
            First byte
          </small>
          <strong>{fmtMs(ev.first_byte_ms)}</strong>
        </div>
        <div className="gw-wf-item">
          <small>
            <span className="gw-legend-swatch" style={{ background: 'var(--amber)' }} />
            First token (TTFT)
          </small>
          <strong>{fmtMs(ev.ttft_ms)}</strong>
        </div>
        <div className="gw-wf-item">
          <small>
            <span className="gw-legend-swatch" style={{ background: 'var(--secondary)' }} />
            Total latency
          </small>
          <strong>{fmtMs(ev.latency_ms)}</strong>
        </div>
      </div>
    </div>
  )
}

/* ---------- Main GatewayPage ---------- */

export function GatewayPage({
  benchmark,
  notify,
}: {
  benchmark: (alias: string, baseUrl: string, key: string, protocol: string) => void
  notify: (s: string) => void
}) {
  const rootRef = useRef<HTMLDivElement>(null)
  const sessionGenRef = useRef(0)
  const reqSeqRef = useRef(0)
  const inFlightPollRef = useRef(false)

  const [service, setService] = useState<ServiceState | null>(null)
  const [pending, setPending] = useState<ServiceAction | null>('inspect')
  const [serviceError, setServiceError] = useState('')
  const [showControls, setShowControls] = useState(false)

  // Only a manually connected session holds a management token in the browser.
  const [portInput, setPortInput] = useState('8091')
  const [adminInput, setAdminInput] = useState('')
  const [showAdmin, setShowAdmin] = useState(false)
  const [connecting, setConnecting] = useState(false)
  const [connectError, setConnectError] = useState('')

  // Active session & live data
  const [conn, setConn] = useState<Connection | null>(null)
  const [status, setStatus] = useState<GatewayStatus | null>(null)
  const [pollError, setPollError] = useState('')
  const [refreshing, setRefreshing] = useState(false)
  const [lastSync, setLastSync] = useState<number | null>(null)
  const [livePoll, setLivePoll] = useState(true)
  const [tab, setTab] = useState<Tab>('overview')
  const [owner, setOwner] = useState('')
  const [ownerLimits, setOwnerLimits] = useState<Limits>(emptyLimits)
  const [ownerPreview, setOwnerPreview] = useState<PreviewResult | null>(null)
  const [ownerBusy, setOwnerBusy] = useState(false)

  // Filters (shared between Overview & Traffic)
  const [filters, setFilters] = useState<Filters>(DEFAULT_FILTERS)
  const [debouncedSearch, setDebouncedSearch] = useState('')
  const [trafficPage, setTrafficPage] = useState(0)
  const [selectedEvent, setSelectedEvent] = useState<GatewayEvent | null>(null)

  // Drafts — kept strictly separate from polled status so edits are never lost
  const [routeDraft, setRouteDraft] = useState<Route | null>(null)
  const [routeEditingExisting, setRouteEditingExisting] = useState<string | null>(null)
  const [routeDirty, setRouteDirty] = useState(false)
  const [routeBusy, setRouteBusy] = useState(false)
  const [routeError, setRouteError] = useState('')
  const [routeMsg, setRouteMsg] = useState('')
  const [routePreview, setRoutePreview] = useState<PreviewResult | null>(null)
  const [routePreviewBusy, setRoutePreviewBusy] = useState(false)
  const [routeToggleBusy, setRouteToggleBusy] = useState<string | null>(null)
  const [benchmarkBusy, setBenchmarkBusy] = useState<string | null>(null)

  const [settingsDraft, setSettingsDraft] = useState<{
    limits: Limits
    retention_days: number
    rollup_days: number
  } | null>(null)
  const [settingsDirty, setSettingsDirty] = useState(false)
  const settingsDirtyRef = useRef(false)
  settingsDirtyRef.current = settingsDirty
  const [settingsBusy, setSettingsBusy] = useState(false)
  const [settingsError, setSettingsError] = useState('')
  const [settingsPreview, setSettingsPreview] = useState<PreviewResult | null>(null)
  const [settingsPreviewBusy, setSettingsPreviewBusy] = useState(false)

  const [clientDraft, setClientDraft] = useState<Client | null>(null)
  const [clientEditingExisting, setClientEditingExisting] = useState<string | null>(null)
  const [clientDirty, setClientDirty] = useState(false)
  const [clientBusy, setClientBusy] = useState(false)
  const [clientError, setClientError] = useState('')
  const [clientPreview, setClientPreview] = useState<PreviewResult | null>(null)
  const [clientPreviewBusy, setClientPreviewBusy] = useState(false)
  const [customAllowRoute, setCustomAllowRoute] = useState('')
  const [ownerFilter, setOwnerFilter] = useState('')
  const [clientSearch, setClientSearch] = useState('')
  const [clientActionBusy, setClientActionBusy] = useState<string | null>(null)
  const [confirmClientAction, setConfirmClientAction] = useState<{
    kind: 'rotate' | 'revoke'
    name: string
  } | null>(null)

  const [resolveDrafts, setResolveDrafts] = useState<
    Record<string, { tokens: string; micros: string; busy?: boolean; error?: string }>
  >({})

  // One-time secret reveal modal (never persisted, cleared on close/disconnect/unmount)
  const [secretReveal, setSecretReveal] = useState<SecretReveal | null>(null)

  // Clear secret drafts on unmount
  useEffect(() => {
    return () => {
      sessionGenRef.current += 1
    }
  }, [])

  // Debounce traffic search filter
  useEffect(() => {
    const t = window.setTimeout(() => {
      setDebouncedSearch(filters.search.trim())
      setTrafficPage(0)
    }, 280)
    return () => window.clearTimeout(t)
  }, [filters.search])

  const queryPayload = useMemo(
    () => ({
      minutes: filters.minutes,
      route: filters.route,
      client: filters.client,
      source: filters.source,
      search: debouncedSearch,
    }),
    [filters.minutes, filters.route, filters.client, filters.source, debouncedSearch],
  )

  const callGateway = useCallback(
    async (session: Connection, op: string, payload: Record<string, unknown> = {}) => {
      return session.managed
        ? api('gateway/managed', { op, ...payload })
        : api('gateway', { port: session.port, admin: session.admin, op, ...payload })
    },
    [],
  )

  const applyStatus = useCallback((data: GatewayStatus, forceSyncSettings = false) => {
    setStatus(data)
    setLastSync(Date.now())
    setPollError('')
    setSettingsDraft((prev) => {
      if (!prev || forceSyncSettings || !settingsDirtyRef.current) {
        return {
          limits: normalizeLimits(data.limits),
          retention_days: data.retention_days,
          rollup_days: data.rollup_days,
        }
      }
      return prev
    })
  }, [])

  const fetchStatus = useCallback(
    async (
      session: Connection,
      payload: typeof queryPayload,
      opts?: { silent?: boolean; forceSyncSettings?: boolean },
    ) => {
      const gen = sessionGenRef.current
      const seq = ++reqSeqRef.current
      if (!opts?.silent) setRefreshing(true)
      inFlightPollRef.current = true
      try {
        const res = (await callGateway(session, 'status', payload)) as GatewayStatus
        if (gen !== sessionGenRef.current || seq !== reqSeqRef.current) return null
        applyStatus(res, opts?.forceSyncSettings)
        return res
      } catch (e) {
        if (gen !== sessionGenRef.current || seq !== reqSeqRef.current) return null
        setPollError(errMsg(e))
        return null
      } finally {
        if (seq === reqSeqRef.current) inFlightPollRef.current = false
        if (gen === sessionGenRef.current && !opts?.silent) setRefreshing(false)
      }
    },
    [applyStatus, callGateway],
  )

  const disconnect = useCallback(() => {
    sessionGenRef.current += 1
    reqSeqRef.current += 1
    inFlightPollRef.current = false
    setConn(null)
    setShowControls(false)
    setOwner('')
    setOwnerLimits(emptyLimits())
    setOwnerPreview(null)
    setStatus(null)
    setAdminInput('')
    setShowAdmin(false)
    setConnectError('')
    setPollError('')
    setRefreshing(false)
    setLastSync(null)
    setLivePoll(true)
    setTab('overview')
    setFilters(DEFAULT_FILTERS)
    setDebouncedSearch('')
    setTrafficPage(0)
    setSelectedEvent(null)
    setRouteDraft(null)
    setRouteEditingExisting(null)
    setRouteDirty(false)
    setRouteError('')
    setRouteMsg('')
    setRoutePreview(null)
    setSettingsDraft(null)
    setSettingsDirty(false)
    setSettingsError('')
    setSettingsPreview(null)
    setClientDraft(null)
    setClientEditingExisting(null)
    setClientDirty(false)
    setClientError('')
    setClientPreview(null)
    setCustomAllowRoute('')
    setOwnerFilter('')
    setClientSearch('')
    setConfirmClientAction(null)
    setResolveDrafts({})
    setSecretReveal(null)
  }, [])

  const runService = useCallback(
    async (action: ServiceAction) => {
      const generation = ++sessionGenRef.current
      setPending(action)
      setServiceError('')
      const inspect = () => api('gateway/service', { action: 'inspect' }) as Promise<ServiceState>
      try {
        const next: ServiceState = await api('gateway/service', { action })
        if (generation !== sessionGenRef.current) return
        setService(next)
        if (next.running) {
          const session: Connection = { managed: true }
          const data = await callGateway(session, 'status', DEFAULT_FILTERS)
          if (generation !== sessionGenRef.current) return
          setConn(session)
          setAdminInput('')
          applyStatus(data, true)
          setShowControls(false)
        } else if (action === 'stop' || action === 'disable') {
          setPending(null)
          disconnect()
        }
      } catch (err) {
        if (generation !== sessionGenRef.current) return
        setServiceError(errMsg(err))
        // A task can be registered even if its first launch failed.
        if (action !== 'inspect') {
          const actual = await inspect().catch(() => null)
          if (generation === sessionGenRef.current && actual) setService(actual)
        }
      } finally {
        if (generation === sessionGenRef.current) setPending(null)
      }
    },
    [applyStatus, callGateway, disconnect],
  )

  useEffect(() => {
    void runService('inspect')
  }, [runService])

  const handleConnect = async (e?: React.FormEvent) => {
    e?.preventDefault()
    const port = Number(portInput.trim())
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
      setConnectError('Enter a valid loopback management port between 1 and 65535.')
      return
    }
    const admin = adminInput.trim()
    if (!admin) {
      setConnectError('Enter an administrator or viewer token.')
      return
    }
    setConnectError('')
    setConnecting(true)
    const gen = ++sessionGenRef.current
    const seq = ++reqSeqRef.current
    try {
      const session: Connection = { managed: false, port, admin }
      const res = (await callGateway(session, 'status', DEFAULT_FILTERS)) as GatewayStatus
      if (gen !== sessionGenRef.current || seq !== reqSeqRef.current) return
      if (!res || typeof res.base_url !== 'string' || !res.summary) {
        throw new Error('Unexpected response from gateway status endpoint.')
      }
      setFilters(DEFAULT_FILTERS)
      setDebouncedSearch('')
      setConn(session)
      setAdminInput('')
      setShowAdmin(false)
      applyStatus(res, true)
      notify('Connected to gateway on port ' + port)
    } catch (err) {
      if (gen !== sessionGenRef.current) return
      setConnectError(errMsg(err))
    } finally {
      if (gen === sessionGenRef.current) setConnecting(false)
    }
  }

  // Refresh immediately when filters change or switching back to overview/traffic
  useEffect(() => {
    if (!conn) return
    if (tab !== 'overview' && tab !== 'traffic') return
    void fetchStatus(conn, queryPayload, { silent: false })
  }, [conn, queryPayload, tab, fetchStatus])

  // Poll overview / traffic every 5s while connected & visible
  useEffect(() => {
    if (!conn || !livePoll) return
    if (tab !== 'overview' && tab !== 'traffic') return
    const isVisible = () => {
      if (document.hidden) return false
      const el = rootRef.current
      if (!el) return true
      if (el.closest('[hidden]')) return false
      if (window.getComputedStyle(el).position !== 'fixed' && el.offsetParent === null) {
        return false
      }
      return true
    }

    const timer = window.setInterval(() => {
      if (!inFlightPollRef.current && isVisible()) {
        void fetchStatus(conn, queryPayload, { silent: true })
      }
    }, POLL_MS)

    const onVisibility = () => {
      if (!inFlightPollRef.current && isVisible()) {
        void fetchStatus(conn, queryPayload, { silent: true })
      }
    }
    document.addEventListener('visibilitychange', onVisibility)

    let ro: ResizeObserver | undefined
    let wasZero = rootRef.current ? rootRef.current.getClientRects().length === 0 : false
    if (rootRef.current && typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver((entries) => {
        const w = entries[0]?.contentRect.width ?? 0
        if (wasZero && w > 0 && !inFlightPollRef.current && isVisible()) {
          void fetchStatus(conn, queryPayload, { silent: true })
        }
        wasZero = w === 0
      })
      ro.observe(rootRef.current)
    }

    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibility)
      ro?.disconnect()
    }
  }, [conn, livePoll, tab, queryPayload, fetchStatus])

  /* ---------- Derived metrics, alerts & breakdowns ---------- */

  const routes = status?.routes ?? []
  const clients = status?.clients ?? []
  const events = status?.events ?? []
  const audit = useMemo(
    () => [...(status?.audit ?? [])].sort((a, b) => (b.ts || 0) - (a.ts || 0)),
    [status?.audit],
  )
  const unresolved = status?.unresolved ?? []
  const summary = status?.summary

  const clientOwnerMap = useMemo(() => {
    const m = new Map<string, string>()
    for (const c of clients) {
      if (c.user) m.set(c.name, c.user)
    }
    return m
  }, [clients])

  const routeBreakdowns = useMemo(() => {
    const map = new Map<
      string,
      {
        name: string
        total: number
        ok: number
        rejected: number
        failed: number
        latencySum: number
        latN: number
      }
    >()
    for (const ev of events) {
      const key = ev.route || '(unknown)'
      let row = map.get(key)
      if (!row) {
        row = { name: key, total: 0, ok: 0, rejected: 0, failed: 0, latencySum: 0, latN: 0 }
        map.set(key, row)
      }
      row.total += 1
      const c = classifyEvent(ev)
      if (c.kind === 'ok') row.ok += 1
      else if (c.kind === 'rejected') row.rejected += 1
      else row.failed += 1
      if (Number.isFinite(ev.latency_ms)) {
        row.latencySum += ev.latency_ms
        row.latN += 1
      }
    }
    return [...map.values()].sort((a, b) => b.total - a.total)
  }, [events])

  const clientBreakdowns = useMemo(() => {
    const map = new Map<
      string,
      { name: string; owner: string; total: number; ok: number; rejected: number; failed: number }
    >()
    for (const ev of events) {
      const key = ev.client || '(unauthenticated)'
      let row = map.get(key)
      if (!row) {
        row = {
          name: key,
          owner: clientOwnerMap.get(key) || '',
          total: 0,
          ok: 0,
          rejected: 0,
          failed: 0,
        }
        map.set(key, row)
      }
      row.total += 1
      const c = classifyEvent(ev)
      if (c.kind === 'ok') row.ok += 1
      else if (c.kind === 'rejected') row.rejected += 1
      else row.failed += 1
    }
    return [...map.values()].sort((a, b) => b.total - a.total)
  }, [events, clientOwnerMap])

  const warningEvents = useMemo(
    () => events.filter((ev) => Array.isArray(ev.warnings) && ev.warnings.length > 0),
    [events],
  )

  const budgetAlerts = useMemo(() => {
    const alerts: { tone: 'warn' | 'bad'; text: string; actionTab?: Tab; actionLabel?: string }[] =
      []
    if (!status || !summary) return alerts
    if (unresolved.length > 0) {
      alerts.push({
        tone: 'bad',
        text: `${unresolved.length} unresolved usage ${unresolved.length === 1 ? 'reservation needs' : 'reservations need'} review. Conservative holds stay active until final tokens and cost are confirmed.`,
        actionTab: 'access',
        actionLabel: 'Resolve now',
      })
    }
    if (summary.dropped > 0) {
      alerts.push({
        tone: 'warn',
        text: `${fmtInt(summary.dropped)} telemetry ${summary.dropped === 1 ? 'event was' : 'events were'} dropped due to bounded queue backpressure. Enforcement remains active.`,
      })
    }
    if (warningEvents.length > 0) {
      alerts.push({
        tone: 'warn',
        text: `${fmtInt(warningEvents.length)} visible ${warningEvents.length === 1 ? 'request triggered' : 'requests triggered'} observe-mode or budget warnings.`,
        actionTab: 'traffic',
        actionLabel: 'Inspect traffic',
      })
    }
    const gl = normalizeLimits(status.limits)
    if (
      !status.readonly &&
      filters.minutes === 1440 &&
      gl.daily_usd > 0 &&
      summary.cost_usd != null
    ) {
      const pct = (100 * summary.cost_usd) / gl.daily_usd
      if (pct >= 80) {
        alerts.push({
          tone: pct >= 100 ? 'bad' : 'warn',
          text: `Observed 24h spend (${fmtUsd(summary.cost_usd)}) is at ${fmtNum(pct, 0)}% of the global daily cap (${fmtUsd(gl.daily_usd)})${gl.observe.includes('daily_usd') ? ' [observe only]' : ''}.`,
          actionTab: 'access',
          actionLabel: 'View limits',
        })
      }
    }
    if (
      !status.readonly &&
      filters.minutes === 1440 &&
      gl.daily_tokens > 0 &&
      summary.tokens != null
    ) {
      const pct = (100 * summary.tokens) / gl.daily_tokens
      if (pct >= 80) {
        alerts.push({
          tone: pct >= 100 ? 'bad' : 'warn',
          text: `Observed 24h token usage (${fmtCompact(summary.tokens)}) is at ${fmtNum(pct, 0)}% of the global daily token cap (${fmtCompact(gl.daily_tokens)})${gl.observe.includes('daily_tokens') ? ' [observe only]' : ''}.`,
          actionTab: 'access',
          actionLabel: 'View limits',
        })
      }
    }
    return alerts
  }, [status, summary, unresolved.length, warningEvents.length, filters.minutes])

  const knownOwners = useMemo(
    () =>
      [
        ...new Set([
          ...clients.map((c) => c.user.trim()).filter(Boolean),
          ...Object.keys(status?.users ?? {}),
        ]),
      ].sort(),
    [clients, status?.users],
  )
  async function ownerAction(preview: boolean) {
    if (!conn || !owner) return
    const problem = validateLimits(ownerLimits)
    if (problem) return notify(problem)
    setOwnerBusy(true)
    try {
      const payload = { name: owner, limits: ownerLimits, scope: 'user' }
      if (preview) setOwnerPreview(await callGateway(conn, 'preview', payload))
      else {
        await callGateway(conn, 'user', payload)
        notify('Updated shared limits for ' + owner)
        await fetchStatus(conn, queryPayload, { silent: true })
      }
    } catch (error) {
      notify(errMsg(error))
    } finally {
      setOwnerBusy(false)
    }
  }

  const filteredClients = useMemo(() => {
    const q = clientSearch.trim().toLowerCase()
    return clients.filter((c) => {
      if (ownerFilter && c.user !== ownerFilter) return false
      if (!q) return true
      return (
        c.name.toLowerCase().includes(q) ||
        c.user.toLowerCase().includes(q) ||
        c.prefix.toLowerCase().includes(q) ||
        c.routes.some((r) => r.toLowerCase().includes(q))
      )
    })
  }, [clients, ownerFilter, clientSearch])

  const routeNames = useMemo(() => routes.map((r) => r.alias), [routes])
  const clientNames = useMemo(() => clients.map((c) => c.name), [clients])
  const activeRouteCount = useMemo(() => routes.filter((r) => r.enabled).length, [routes])
  const activeClientCount = useMemo(() => clients.filter((c) => !c.revoked).length, [clients])
  const globalLimitEntries = useMemo(() => activeLimitEntries(status?.limits), [status?.limits])
  const scopedControlCounts = useMemo(() => {
    let routesWithLimits = 0
    let clientsWithLimits = 0
    let observeCount = globalLimitEntries.filter((e) => e.mode === 'observe').length
    let enforceCount = globalLimitEntries.filter((e) => e.mode === 'enforce').length
    for (const r of routes) {
      const entries = activeLimitEntries(r.limits)
      if (entries.length) routesWithLimits += 1
      for (const e of entries) {
        if (e.mode === 'observe') observeCount += 1
        else enforceCount += 1
      }
    }
    for (const c of clients) {
      const entries = activeLimitEntries(c.limits)
      if (entries.length) clientsWithLimits += 1
      for (const e of entries) {
        if (e.mode === 'observe') observeCount += 1
        else enforceCount += 1
      }
    }
    return { routesWithLimits, clientsWithLimits, observeCount, enforceCount }
  }, [routes, clients, globalLimitEntries])

  const pageCount = Math.max(1, Math.ceil(events.length / EVENTS_PER_PAGE))
  const safePage = Math.min(trafficPage, pageCount - 1)
  const pagedEvents = events.slice(safePage * EVENTS_PER_PAGE, (safePage + 1) * EVENTS_PER_PAGE)

  /* ---------- Actions ---------- */

  const startNewRoute = () => {
    setRouteDraft(newRouteDraft())
    setRouteEditingExisting(null)
    setRouteDirty(false)
    setRouteError('')
    setRouteMsg('')
    setRoutePreview(null)
  }

  const editRoute = (r: Route) => {
    setRouteDraft(cloneRoute(r))
    setRouteEditingExisting(r.alias)
    setRouteDirty(false)
    setRouteError('')
    setRouteMsg('')
    setRoutePreview(null)
  }

  const updateRouteDraft = (next: Route) => {
    setRouteDraft(next)
    setRouteDirty(true)
    setRouteError('')
    setRouteMsg('')
  }

  const handleValidateRoute = async () => {
    if (!conn || !routeDraft) return
    const payloadRoute: Route = {
      ...routeDraft,
      alias: routeDraft.alias.trim(),
      targets: routeDraft.targets.map((t) => ({
        base_url: t.base_url.trim(),
        model: t.model.trim(),
        key_env: t.key_env.trim(),
        weight: Number(t.weight),
      })),
    }
    const issue = validateRoute(payloadRoute)
    if (issue) {
      setRouteError(issue)
      return
    }
    setRouteBusy(true)
    setRouteError('')
    setRouteMsg('')
    try {
      await callGateway(conn, 'validate', { route: payloadRoute })
      setRouteMsg('Configuration validated without generating text.')
      notify('Route configuration is valid.')
    } catch (e) {
      setRouteError(errMsg(e))
    } finally {
      setRouteBusy(false)
    }
  }

  const handleSaveRoute = async () => {
    if (!conn || !routeDraft) return
    const payloadRoute: Route = {
      ...routeDraft,
      alias: routeDraft.alias.trim(),
      targets: routeDraft.targets.map((t) => ({
        base_url: t.base_url.trim(),
        model: t.model.trim(),
        key_env: t.key_env.trim(),
        weight: Number(t.weight),
      })),
    }
    const issue = validateRoute(payloadRoute)
    if (issue) {
      setRouteError(issue)
      return
    }
    setRouteBusy(true)
    setRouteError('')
    setRouteMsg('')
    try {
      await callGateway(conn, 'route', { route: payloadRoute })
      setRouteDirty(false)
      setRouteEditingExisting(payloadRoute.alias)
      setRouteDraft(cloneRoute(payloadRoute))
      setRouteMsg(`Saved route "${payloadRoute.alias}".`)
      notify(`Saved route "${payloadRoute.alias}".`)
      void fetchStatus(conn, queryPayload, { silent: true })
    } catch (e) {
      setRouteError(errMsg(e))
    } finally {
      setRouteBusy(false)
    }
  }

  const handlePreviewRoute = async () => {
    if (!conn || !routeDraft) return
    const issue = validateLimits(routeDraft.limits)
    if (issue) {
      setRouteError(issue)
      return
    }
    setRoutePreviewBusy(true)
    setRouteError('')
    try {
      const res = (await callGateway(conn, 'preview', {
        scope: 'route',
        name: routeDraft.alias.trim(),
        limits: routeDraft.limits,
      })) as { evaluated: number; rejected: number; warned: number }
      setRoutePreview({ ...res, at: Date.now() })
    } catch (e) {
      setRouteError(errMsg(e))
    } finally {
      setRoutePreviewBusy(false)
    }
  }

  const handleToggleRouteEnabled = async (r: Route) => {
    if (!conn) return
    setRouteToggleBusy(r.alias)
    try {
      const next = { ...cloneRoute(r), enabled: !r.enabled }
      await callGateway(conn, 'route', { route: next })
      notify(`${next.enabled ? 'Enabled' : 'Disabled'} route "${r.alias}".`)
      void fetchStatus(conn, queryPayload, { silent: true })
    } catch (e) {
      notify(errMsg(e))
    } finally {
      setRouteToggleBusy(null)
    }
  }

  const handleBenchmarkRoute = async (r: Route) => {
    if (!conn) return
    setBenchmarkBusy(r.alias)
    try {
      const res = (await callGateway(conn, 'benchmark', { alias: r.alias })) as {
        key?: string
        base_url?: string
      }
      if (
        !res ||
        typeof res.key !== 'string' ||
        !res.key ||
        typeof res.base_url !== 'string' ||
        !res.base_url
      ) {
        throw new Error('Gateway did not return an expiring benchmark grant.')
      }
      benchmark(r.alias, res.base_url, res.key, r.protocol)
      notify(`Opened benchmark review for "${r.alias}" with an expiring grant. Nothing started.`)
    } catch (e) {
      notify(errMsg(e))
    } finally {
      setBenchmarkBusy(null)
    }
  }

  const handleSaveSettings = async () => {
    if (!conn || !settingsDraft) return
    const limitIssue = validateLimits(settingsDraft.limits)
    if (limitIssue) {
      setSettingsError(limitIssue)
      return
    }
    if (!Number.isSafeInteger(settingsDraft.retention_days) || settingsDraft.retention_days < 1) {
      setSettingsError('Raw metadata retention must be at least 1 whole day.')
      return
    }
    if (!Number.isSafeInteger(settingsDraft.rollup_days) || settingsDraft.rollup_days < 1) {
      setSettingsError('Hourly rollup retention must be at least 1 whole day.')
      return
    }
    setSettingsBusy(true)
    setSettingsError('')
    try {
      await callGateway(conn, 'settings', settingsDraft)
      setSettingsDirty(false)
      notify('Saved global gateway limits and retention settings.')
      void fetchStatus(conn, queryPayload, { silent: true })
    } catch (e) {
      setSettingsError(errMsg(e))
    } finally {
      setSettingsBusy(false)
    }
  }

  const handlePreviewGlobal = async () => {
    if (!conn || !settingsDraft) return
    const issue = validateLimits(settingsDraft.limits)
    if (issue) {
      setSettingsError(issue)
      return
    }
    setSettingsPreviewBusy(true)
    setSettingsError('')
    try {
      const res = (await callGateway(conn, 'preview', {
        scope: 'global',
        name: '',
        limits: settingsDraft.limits,
      })) as { evaluated: number; rejected: number; warned: number }
      setSettingsPreview({ ...res, at: Date.now() })
    } catch (e) {
      setSettingsError(errMsg(e))
    } finally {
      setSettingsPreviewBusy(false)
    }
  }

  const startNewClient = () => {
    setClientDraft(newClientDraft())
    setClientEditingExisting(null)
    setClientDirty(false)
    setClientError('')
    setClientPreview(null)
    setCustomAllowRoute('')
  }

  const editClient = (c: Client) => {
    setClientDraft(cloneClient(c))
    setClientEditingExisting(c.name)
    setClientDirty(false)
    setClientError('')
    setClientPreview(null)
    setCustomAllowRoute('')
  }

  const updateClientDraft = (next: Client) => {
    setClientDraft(next)
    setClientDirty(true)
    setClientError('')
  }

  const handleSaveClient = async () => {
    if (!conn || !clientDraft) return
    const payloadClient: Client = {
      name: clientDraft.name.trim(),
      user: clientDraft.user.trim(),
      routes: [...new Set(clientDraft.routes.map((r) => r.trim()).filter(Boolean))],
      prefix: '',
      revoked: false,
      limits: normalizeLimits(clientDraft.limits),
    }
    const issue = validateClient(payloadClient)
    if (issue) {
      setClientError(issue)
      return
    }
    setClientBusy(true)
    setClientError('')
    try {
      const res = (await callGateway(conn, 'client', { client: payloadClient })) as {
        key?: string
        ok?: boolean
      }
      const isNew = clientEditingExisting == null
      setClientDirty(false)
      setClientDraft(null)
      setClientEditingExisting(null)
      setClientPreview(null)
      if (res && typeof res.key === 'string' && res.key) {
        setSecretReveal({
          title: `Client key issued: ${payloadClient.name}`,
          subtitle:
            'This secret is shown once and is not stored by Studio. Copy it before closing.',
          key: res.key,
          baseUrl: status?.base_url,
          routeHint: payloadClient.routes[0] || '<route-alias>',
        })
      } else {
        notify(
          isNew
            ? `Created client "${payloadClient.name}".`
            : `Updated client "${payloadClient.name}".`,
        )
      }
      void fetchStatus(conn, queryPayload, { silent: true })
    } catch (e) {
      setClientError(errMsg(e))
    } finally {
      setClientBusy(false)
    }
  }

  const handlePreviewClient = async () => {
    if (!conn || !clientDraft) return
    const issue = validateLimits(clientDraft.limits)
    if (issue) {
      setClientError(issue)
      return
    }
    setClientPreviewBusy(true)
    setClientError('')
    try {
      const res = (await callGateway(conn, 'preview', {
        scope: 'client',
        name: clientDraft.name.trim(),
        limits: clientDraft.limits,
      })) as { evaluated: number; rejected: number; warned: number }
      setClientPreview({ ...res, at: Date.now() })
    } catch (e) {
      setClientError(errMsg(e))
    } finally {
      setClientPreviewBusy(false)
    }
  }

  const executeConfirmedClientAction = async () => {
    if (!conn || !confirmClientAction) return
    const { kind, name } = confirmClientAction
    setClientActionBusy(name)
    try {
      if (kind === 'rotate') {
        const res = (await callGateway(conn, 'rotate', { name })) as { key?: string }
        setConfirmClientAction(null)
        if (!res || typeof res.key !== 'string' || !res.key) {
          throw new Error('Gateway did not return a rotated key.')
        }
        const matched = clients.find((c) => c.name === name)
        setSecretReveal({
          title: `Key rotated: ${name}`,
          subtitle: 'The previous key is replaced. Copy this new key now — it is shown once.',
          key: res.key,
          baseUrl: status?.base_url,
          routeHint: matched?.routes[0] || '<route-alias>',
        })
        notify(`Rotated key for "${name}".`)
      } else {
        await callGateway(conn, 'revoke', { name })
        setConfirmClientAction(null)
        notify(`Revoked client key "${name}".`)
      }
      void fetchStatus(conn, queryPayload, { silent: true })
    } catch (e) {
      notify(errMsg(e))
    } finally {
      setClientActionBusy(null)
    }
  }

  const handleResolveItem = async (item: UnresolvedItem) => {
    if (!conn) return
    const draft = resolveDrafts[item.id] ?? {
      tokens: String(item.tokens ?? 0),
      micros: String(item.micros ?? 0),
    }
    const tokens = Number(draft.tokens.trim())
    const micros = Number(draft.micros.trim())
    if (!draft.tokens.trim() || !Number.isSafeInteger(tokens) || tokens < 0) {
      setResolveDrafts((prev) => ({
        ...prev,
        [item.id]: { ...draft, error: 'Tokens must be a nonnegative whole number.' },
      }))
      return
    }
    if (!draft.micros.trim() || !Number.isSafeInteger(micros) || micros < 0) {
      setResolveDrafts((prev) => ({
        ...prev,
        [item.id]: { ...draft, error: 'Micro-USD must be a nonnegative whole number.' },
      }))
      return
    }
    setResolveDrafts((prev) => ({
      ...prev,
      [item.id]: { ...draft, busy: true, error: '' },
    }))
    try {
      await callGateway(conn, 'resolve', { id: item.id, tokens, micros })
      setResolveDrafts((prev) => {
        const next = { ...prev }
        delete next[item.id]
        return next
      })
      notify(`Resolved usage reservation ${item.id}.`)
      void fetchStatus(conn, queryPayload, { silent: true })
    } catch (e) {
      setResolveDrafts((prev) => ({
        ...prev,
        [item.id]: { ...draft, busy: false, error: errMsg(e) },
      }))
    }
  }

  const filterTraffic = (patch: Partial<Filters>, goToTraffic = true) => {
    setFilters((prev) => ({ ...prev, ...patch }))
    setTrafficPage(0)
    if (goToTraffic) setTab('traffic')
  }

  const hasFilters =
    filters.route !== '' ||
    filters.client !== '' ||
    filters.source !== '' ||
    filters.search.trim() !== '' ||
    filters.minutes !== 60

  const serviceAlert = serviceError && (
    <div className="gw-alert bad" role="alert">
      <div className="gw-alert-body">
        <AlertTriangle size={15} />
        {serviceError}
      </div>
    </div>
  )
  const changeService = (action: 'stop' | 'restart' | 'disable') => {
    const question =
      action === 'disable'
        ? 'Stop the gateway and turn off startup at system boot? Routes and keys will be kept.'
        : action === 'stop'
          ? 'Stop the gateway until the next boot or manual start?'
          : 'Restart the gateway now?'
    if (
      window.confirm(question + (service?.running ? ' Active requests may be interrupted.' : ''))
    ) {
      void runService(action)
    }
  }

  if (!conn) {
    const action = !service || service.running ? 'inspect' : service.enabled ? 'start' : 'enable'
    const button =
      action === 'inspect' ? 'Reconnect' : action === 'start' ? 'Start gateway' : 'Enable gateway'
    return (
      <div className="gw-page" ref={rootRef}>
        <div className="card pad gw-connect-shell">
          <div className="gw-connect-hero">
            <span className="gw-connect-eyebrow">
              <Server size={14} /> Local gateway
            </span>
            <h2>
              {pending === 'inspect'
                ? 'Checking gateway…'
                : service?.running
                  ? 'Gateway is running'
                  : service?.enabled
                    ? 'Gateway is stopped'
                    : 'Run Gateway in the background'}
            </h2>
            <p>
              Route your apps through InferBench to track model usage and set limits. Gateway keeps
              working when you close Studio.
            </p>
            <div className="gw-service-buttons">
              <button
                className="primary"
                type="button"
                disabled={!!pending || connecting}
                onClick={() => void runService(action)}
              >
                {pending ? <RefreshCw className="gw-spin" size={16} /> : <Play size={16} />}
                {pending ? (pending === 'inspect' ? 'Checking…' : 'Updating gateway…') : button}
              </button>
              {service?.enabled && (
                <button
                  type="button"
                  disabled={!!pending || connecting}
                  onClick={() => changeService('disable')}
                >
                  Disable gateway
                </button>
              )}
            </div>
            <small className="gw-subtle">
              Your operating system may ask for administrator approval.
            </small>
            {serviceAlert}
          </div>
          <div className="gw-service-details">
            <div>
              <Clock size={18} />
              <div>
                <strong>Start at system boot</strong>
                <small>Available before sign-in, without a terminal or browser window.</small>
              </div>
            </div>
            <div>
              <Lock size={18} />
              <div>
                <strong>Only on this computer</strong>
                <small>Studio handles the connection. Each app gets its own client key.</small>
              </div>
            </div>
            <div>
              <GitBranch size={18} />
              <div>
                <strong>Connect your first app</strong>
                <small>Add a model route, then issue a key and copy the gateway URL.</small>
              </div>
            </div>
          </div>
        </div>

        <details className="card gw-advanced">
          <summary>Advanced · Connect to an existing gateway</summary>
          <form className="gw-connect-form" onSubmit={(e) => void handleConnect(e)}>
            <div className="heading tight">
              <div>
                <h3>Standalone gateway</h3>
                <small>Credentials stay in memory for this session only.</small>
              </div>
              <span className="gw-pill">
                <Lock size={11} /> Loopback
              </span>
            </div>

            <label className="gw-field">
              Management port
              <input
                type="number"
                min={1}
                max={65535}
                step={1}
                inputMode="numeric"
                value={portInput}
                onChange={(e) => {
                  setPortInput(e.target.value)
                  setConnectError('')
                }}
                placeholder="8091"
              />
              <small>Default local management channel port is 8091.</small>
            </label>

            <label className="gw-field">
              Management token
              <div className="gw-token-wrap">
                <input
                  type={showAdmin ? 'text' : 'password'}
                  autoComplete="off"
                  spellCheck={false}
                  value={adminInput}
                  onChange={(e) => {
                    setAdminInput(e.target.value)
                    setConnectError('')
                  }}
                  placeholder="Paste admin or viewer token"
                />
                <button
                  type="button"
                  className="gw-token-toggle"
                  aria-label={showAdmin ? 'Hide management token' : 'Show management token'}
                  onClick={() => setShowAdmin((v) => !v)}
                >
                  {showAdmin ? <EyeOff size={15} /> : <Eye size={15} />}
                </button>
              </div>
              <small>
                Held strictly in browser memory. Never saved to disk, storage, or URLs. Forgotten
                immediately on disconnect.
              </small>
            </label>

            {connectError && (
              <div className="gw-alert bad" role="alert">
                <div className="gw-alert-body">
                  <AlertTriangle size={15} />
                  <span>{connectError}</span>
                </div>
              </div>
            )}

            <button type="submit" className="primary" disabled={connecting || !!pending}>
              {connecting ? <RefreshCw size={15} className="gw-spin" /> : <Zap size={15} />}
              {connecting ? 'Connecting…' : 'Connect'}
            </button>

            <p className="gw-subtle" style={{ margin: 0 }}>
              Use the port and token from your standalone gateway. App keys cannot manage it.
            </p>
          </form>
        </details>
      </div>
    )
  }

  /* ---------- Shared Filter Bar (Overview & Traffic) ---------- */

  const filterBar = (
    <div className="card pad" style={{ padding: '12px 16px' }}>
      <div className="gw-filters">
        <div className="gw-range-pills" role="group" aria-label="Time window">
          {TIME_RANGES.map((r) => (
            <button
              key={r.minutes}
              type="button"
              className={filters.minutes === r.minutes ? 'active' : ''}
              onClick={() => {
                setFilters((prev) => ({ ...prev, minutes: r.minutes }))
                setTrafficPage(0)
              }}
            >
              {r.label}
            </button>
          ))}
        </div>

        <select
          aria-label="Filter by route"
          value={filters.route}
          onChange={(e) => {
            setFilters((prev) => ({ ...prev, route: e.target.value }))
            setTrafficPage(0)
          }}
        >
          <option value="">All routes</option>
          {routeNames.map((a) => (
            <option key={a} value={a}>
              {a}
            </option>
          ))}
        </select>

        <select
          aria-label="Filter by client"
          value={filters.client}
          onChange={(e) => {
            setFilters((prev) => ({ ...prev, client: e.target.value }))
            setTrafficPage(0)
          }}
        >
          <option value="">All clients</option>
          {clientNames.map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </select>

        <select
          aria-label="Filter by source"
          value={filters.source}
          onChange={(e) => {
            setFilters((prev) => ({
              ...prev,
              source: e.target.value as Filters['source'],
            }))
            setTrafficPage(0)
          }}
        >
          <option value="">All sources</option>
          <option value="application">Application</option>
          <option value="benchmark">Benchmark</option>
        </select>

        <div className="gw-search-wrap">
          <Search size={14} />
          <input
            type="search"
            aria-label="Search traffic"
            placeholder="Search ID, stage, reason, target…"
            value={filters.search}
            onChange={(e) => setFilters((prev) => ({ ...prev, search: e.target.value }))}
          />
        </div>

        <button
          type="button"
          className="gw-btn-sm"
          disabled={!hasFilters}
          onClick={() => {
            setFilters(DEFAULT_FILTERS)
            setDebouncedSearch('')
            setTrafficPage(0)
          }}
        >
          Reset
        </button>
      </div>
    </div>
  )

  /* ---------- Connected View ---------- */

  const succeededCount = summary
    ? Math.max(0, summary.requests - summary.failures - summary.rejected)
    : 0
  const maxLatencyScale = summary
    ? Math.max(summary.p95_ms ?? 0, summary.p50_ms ?? 0, summary.ttft_ms ?? 0, 1)
    : 1

  const serverRouteForDraft = routeEditingExisting
    ? routes.find((r) => r.alias === routeEditingExisting)
    : undefined
  const serverClientForDraft = clientEditingExisting
    ? clients.find((c) => c.name === clientEditingExisting)
    : undefined

  return (
    <div className="gw-page" ref={rootRef}>
      {/* Connected workspace bar */}
      <div className="card pad gw-topbar" style={{ padding: '14px 18px' }}>
        <div className="gw-topbar-meta">
          <div className="gw-topbar-title">
            <h2>{status?.readonly ? 'Read-only access' : 'Gateway'}</h2>
            <span className={'gw-pill ' + (pollError ? 'warn' : 'ok')}>
              <span className="gw-pill-dot" />
              {pollError
                ? 'Connection lost'
                : conn.managed
                  ? 'Running · Starts at boot'
                  : 'Connected · :' + conn.port}
            </span>
          </div>
          {status?.base_url && (
            <div className="gw-endpoint-line">
              <span>Inference base URL</span>
              <span className="gw-endpoint-pill">{status.base_url}</span>
              <CopyBtn text={status.base_url} label="Copy URL" notify={notify} />
            </div>
          )}
        </div>

        <div className="gw-topbar-actions">
          {(tab === 'overview' || tab === 'traffic') && (
            <button
              type="button"
              className="gw-btn-sm"
              aria-pressed={livePoll}
              onClick={() => setLivePoll((v) => !v)}
              title={livePoll ? 'Pause 5s auto-refresh' : 'Resume 5s auto-refresh'}
            >
              {livePoll ? <Pause size={13} /> : <Play size={13} />}
              {livePoll ? 'Live 5s' : 'Paused'}
            </button>
          )}
          <button
            type="button"
            className="gw-btn-sm"
            disabled={refreshing}
            onClick={() => void fetchStatus(conn, queryPayload, { silent: false })}
          >
            <RefreshCw size={13} className={refreshing ? 'gw-spin' : undefined} />
            Refresh
          </button>
          {conn.managed ? (
            <button
              type="button"
              className="gw-btn-sm"
              aria-expanded={showControls}
              onClick={() => setShowControls(!showControls)}
            >
              <SlidersHorizontal size={13} /> Manage gateway
            </button>
          ) : (
            <button type="button" className="gw-btn-sm gw-btn-danger" onClick={disconnect}>
              <LogOut size={13} /> Disconnect
            </button>
          )}
        </div>
      </div>

      {conn.managed && showControls && (
        <div className="card pad gw-topbar">
          <div className="gw-topbar-meta">
            <h3>Start at system boot</h3>
            <small className="gw-subtle">
              Stopping pauses the gateway until the next boot. Disabling also removes automatic
              startup.
            </small>
          </div>
          <div className="gw-topbar-actions">
            {pending && <RefreshCw className="gw-spin" size={15} />}
            <button type="button" disabled={!!pending} onClick={disconnect}>
              Use another gateway
            </button>
            <button type="button" disabled={!!pending} onClick={() => changeService('restart')}>
              Restart
            </button>
            <button type="button" disabled={!!pending} onClick={() => changeService('stop')}>
              Stop
            </button>
            <button
              type="button"
              className="gw-btn-danger"
              disabled={!!pending}
              onClick={() => changeService('disable')}
            >
              Disable gateway
            </button>
          </div>
        </div>
      )}
      {conn.managed && serviceAlert}
      {!!status?.missing_credentials?.length && (
        <div role="alert" className="gw-alert warn">
          <div className="gw-alert-body">
            <AlertTriangle size={15} />
            <span>
              Provider credentials are missing for {status.missing_credentials.join(', ')}. Set the
              required variables in the gateway environment and restart it.
            </span>
          </div>
        </div>
      )}
      {conn.managed && tab === 'overview' && (!routes.length || !clients.length) && (
        <div className="card pad gw-topbar">
          <div className="gw-topbar-meta">
            <h3>{routes.length ? 'Give your app access' : 'Connect a model'}</h3>
            <small className="gw-subtle">
              {routes.length
                ? 'Issue a client key for an app and choose which routes it can use.'
                : 'Add a route to tell Gateway where to send model requests.'}
            </small>
          </div>
          <button
            type="button"
            className="primary"
            onClick={() => {
              if (routes.length) {
                setTab('access')
                startNewClient()
              } else {
                setTab('routes')
                startNewRoute()
              }
            }}
          >
            <Plus size={15} />
            {routes.length ? 'Create client key' : 'Add route'}
          </button>
        </div>
      )}
      {/* Tabs + sync timestamp */}
      <div className="gw-nav-row">
        <div className="tabs gw-tabs" role="tablist" aria-label="Gateway sections">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'overview'}
            className={tab === 'overview' ? 'chosen' : undefined}
            onClick={() => setTab('overview')}
          >
            <Activity size={14} />
            Overview
            {budgetAlerts.length > 0 && (
              <span className="gw-tab-count warn">{budgetAlerts.length}</span>
            )}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'traffic'}
            className={tab === 'traffic' ? 'chosen' : undefined}
            onClick={() => setTab('traffic')}
          >
            <Layers size={14} />
            Traffic
            <span className="gw-tab-count">{events.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'routes'}
            hidden={status?.readonly}
            className={tab === 'routes' ? 'chosen' : undefined}
            onClick={() => setTab('routes')}
          >
            <GitBranch size={14} />
            Routes
            <span className="gw-tab-count">{routes.length}</span>
            {routeDirty && <span className="gw-dirty-dot" title="Unsaved route draft" />}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'access'}
            hidden={status?.readonly}
            className={tab === 'access' ? 'chosen' : undefined}
            onClick={() => setTab('access')}
          >
            <ShieldCheck size={14} />
            Access &amp; limits
            {unresolved.length > 0 ? (
              <span className="gw-tab-count warn">{unresolved.length}</span>
            ) : (
              <span className="gw-tab-count">{clients.length}</span>
            )}
            {(settingsDirty || clientDirty) && (
              <span className="gw-dirty-dot" title="Unsaved edits" />
            )}
          </button>
        </div>

        <span className="gw-sync-meta">
          <Clock size={12} />
          {lastSync ? `Updated ${fmtTime(lastSync, false)}` : 'Syncing…'}
          {tab !== 'overview' && tab !== 'traffic' && ' · polling paused while editing'}
        </span>
      </div>

      {/* Poll warning banner (non-destructive) */}
      {pollError && (
        <div className="gw-alert bad" role="alert">
          <div className="gw-alert-body">
            <AlertTriangle size={15} />
            <span>
              Could not refresh gateway status: {pollError}. Existing data and unsaved drafts are
              preserved.
            </span>
          </div>
          <div className="flex">
            <button
              type="button"
              className="gw-btn-sm"
              onClick={() => void fetchStatus(conn, queryPayload, { silent: false })}
            >
              Retry
            </button>
            <button
              type="button"
              className="gw-btn-sm"
              disabled={!!pending}
              onClick={() => {
                disconnect()
                if (conn.managed) void runService('inspect')
              }}
            >
              {conn.managed ? 'Check service' : 'Disconnect'}
            </button>
          </div>
        </div>
      )}

      {/* ==================== OVERVIEW TAB ==================== */}
      {tab === 'overview' && (
        <>
          {filterBar}

          {budgetAlerts.length > 0 && (
            <div className="gw-alert-list">
              {budgetAlerts.map((a, i) => (
                <div key={i} className={'gw-alert ' + a.tone} role="status">
                  <div className="gw-alert-body">
                    {a.tone === 'bad' ? <ShieldAlert size={15} /> : <AlertTriangle size={15} />}
                    <span>{a.text}</span>
                  </div>
                  {a.actionTab && (
                    <button
                      type="button"
                      className="gw-btn-sm"
                      onClick={() => setTab(a.actionTab!)}
                    >
                      {a.actionLabel} <ArrowRight size={12} />
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}

          {summary && (
            <>
              {/* Primary KPI Strip */}
              <div className="gw-kpi-grid">
                <div className="gw-kpi">
                  <div className="gw-kpi-head">
                    <span>Requests</span>
                    <Activity size={14} />
                  </div>
                  <strong>{fmtInt(summary.requests)}</strong>
                  <div className="gw-kpi-foot">
                    <span>{fmtNum(summary.rpm, 1)} req/min</span>
                    <span>{windowLabel(filters.minutes)} window</span>
                  </div>
                </div>

                <div className="gw-kpi">
                  <div className="gw-kpi-head">
                    <span>Latency P50 / P95</span>
                    <Gauge size={14} />
                  </div>
                  <div className="gw-kpi-pair">
                    <strong>{fmtMs(summary.p50_ms)}</strong>
                    <span className="gw-kpi-sec">/ {fmtMs(summary.p95_ms)}</span>
                  </div>
                  <div className="gw-kpi-foot">
                    <span>
                      Sample n={fmtInt(summary.latency_count)} / {fmtInt(summary.requests)}
                    </span>
                  </div>
                </div>

                <div className="gw-kpi">
                  <div className="gw-kpi-head">
                    <span>First visible token</span>
                    <Zap size={14} />
                  </div>
                  <strong>{fmtMs(summary.ttft_ms)}</strong>
                  <div className="gw-kpi-foot">
                    <span>
                      TTFT n={fmtInt(summary.ttft_count)} / {fmtInt(summary.requests)}
                    </span>
                  </div>
                </div>

                <div
                  className={
                    'gw-kpi' +
                    (summary.failures > 0
                      ? ' alert-bad'
                      : summary.rejected > 0
                        ? ' alert-warn'
                        : '')
                  }
                >
                  <div className="gw-kpi-head">
                    <span>Failures / Rejected</span>
                    <ShieldAlert size={14} />
                  </div>
                  <div className="gw-kpi-pair">
                    <strong>{fmtInt(summary.failures)}</strong>
                    <span className="gw-kpi-sec">/ {fmtInt(summary.rejected)}</span>
                  </div>
                  <div className="gw-kpi-foot">
                    <span>Upstream vs policy blocks</span>
                  </div>
                </div>

                <div className="gw-kpi">
                  <div className="gw-kpi-head">
                    <span>Token usage</span>
                    <Layers size={14} />
                  </div>
                  <strong>{fmtCompact(summary.tokens)}</strong>
                  <div className="gw-coverage-bar" aria-hidden="true">
                    <i
                      style={{
                        width: `${summary.requests > 0 ? Math.min(100, (100 * summary.usage_count) / summary.requests) : 0}%`,
                      }}
                    />
                  </div>
                  <div className="gw-kpi-foot">
                    <span>
                      Coverage {fmtInt(summary.usage_count)} / {fmtInt(summary.requests)}
                    </span>
                  </div>
                </div>

                <div className="gw-kpi">
                  <div className="gw-kpi-head">
                    <span>Estimated cost</span>
                    <Coins size={14} />
                  </div>
                  <strong>{fmtUsd(summary.cost_usd)}</strong>
                  <div className="gw-coverage-bar" aria-hidden="true">
                    <i
                      className="ok"
                      style={{
                        width: `${summary.requests > 0 ? Math.min(100, (100 * summary.cost_count) / summary.requests) : 0}%`,
                      }}
                    />
                  </div>
                  <div className="gw-kpi-foot">
                    <span>
                      Coverage {fmtInt(summary.cost_count)} / {fmtInt(summary.requests)}
                    </span>
                  </div>
                </div>

                <div className="gw-kpi">
                  <div className="gw-kpi-head">
                    <span>In-flight</span>
                    <Server size={14} />
                  </div>
                  <strong>{fmtInt(summary.in_flight)}</strong>
                  <div className="gw-kpi-foot">
                    <span>
                      {status?.limits.concurrency
                        ? `Global cap: ${fmtInt(status.limits.concurrency)}${status.limits.observe.includes('concurrency') ? ' (obs)' : ''}`
                        : 'No global concurrency cap'}
                    </span>
                  </div>
                </div>

                <div className={'gw-kpi' + (summary.dropped > 0 ? ' alert-warn' : '')}>
                  <div className="gw-kpi-head">
                    <span>Dropped telemetry</span>
                    <AlertTriangle size={14} />
                  </div>
                  <strong>{fmtInt(summary.dropped)}</strong>
                  <div className="gw-kpi-foot">
                    <span>
                      {summary.dropped > 0 ? 'Queue pressure detected' : 'All metadata recorded'}
                    </span>
                  </div>
                </div>
              </div>

              {/* Charts Row */}
              <div className="gw-grid-main">
                <div className="card pad">
                  <div className="heading">
                    <div>
                      <h3>Traffic over time</h3>
                      <small>
                        Distinguishes succeeded replies, gateway policy rejections, and upstream
                        failures.
                      </small>
                    </div>
                    <button type="button" className="gw-btn-sm" onClick={() => setTab('traffic')}>
                      Inspect events <ArrowRight size={12} />
                    </button>
                  </div>
                  <TrafficSeriesChart series={status?.series ?? []} minutes={filters.minutes} />
                </div>

                <div className="card pad">
                  <div className="heading">
                    <div>
                      <h3>Outcomes &amp; latency profile</h3>
                      <small>Missing timings remain unavailable, never zero.</small>
                    </div>
                  </div>
                  <div className="gw-outcome-stack" aria-hidden="true">
                    {summary.requests > 0 ? (
                      <>
                        {succeededCount > 0 && (
                          <i
                            style={{
                              width: `${(100 * succeededCount) / summary.requests}%`,
                              background: 'var(--secondary)',
                            }}
                          />
                        )}
                        {summary.rejected > 0 && (
                          <i
                            style={{
                              width: `${(100 * summary.rejected) / summary.requests}%`,
                              background: 'var(--amber)',
                            }}
                          />
                        )}
                        {summary.failures > 0 && (
                          <i
                            style={{
                              width: `${(100 * summary.failures) / summary.requests}%`,
                              background: 'var(--red)',
                            }}
                          />
                        )}
                      </>
                    ) : null}
                  </div>
                  <div className="gw-outcome-rows">
                    <div className="gw-outcome-row">
                      <span
                        className="gw-legend-swatch"
                        style={{ background: 'var(--secondary)' }}
                      />
                      <span>Succeeded</span>
                      <b>{fmtInt(succeededCount)}</b>
                      <small>
                        {summary.requests > 0
                          ? `${fmtNum((100 * succeededCount) / summary.requests, 1)}%`
                          : '—'}
                      </small>
                    </div>
                    <div className="gw-outcome-row">
                      <span className="gw-legend-swatch" style={{ background: 'var(--amber)' }} />
                      <span>Policy rejected</span>
                      <b>{fmtInt(summary.rejected)}</b>
                      <small>
                        {summary.requests > 0
                          ? `${fmtNum((100 * summary.rejected) / summary.requests, 1)}%`
                          : '—'}
                      </small>
                    </div>
                    <div className="gw-outcome-row">
                      <span className="gw-legend-swatch" style={{ background: 'var(--red)' }} />
                      <span>Upstream / failed</span>
                      <b>{fmtInt(summary.failures)}</b>
                      <small>
                        {summary.requests > 0
                          ? `${fmtNum((100 * summary.failures) / summary.requests, 1)}%`
                          : '—'}
                      </small>
                    </div>
                  </div>

                  <div className="gw-latency-bars">
                    <div className="gw-lat-row">
                      <div className="gw-lat-meta">
                        <span>TTFT (n={fmtInt(summary.ttft_count)})</span>
                        <b>{fmtMs(summary.ttft_ms)}</b>
                      </div>
                      <div className="gw-lat-track">
                        <i
                          style={{
                            width:
                              summary.ttft_ms != null
                                ? `${Math.min(100, (100 * summary.ttft_ms) / maxLatencyScale)}%`
                                : '0%',
                            background: 'var(--amber)',
                          }}
                        />
                      </div>
                    </div>
                    <div className="gw-lat-row">
                      <div className="gw-lat-meta">
                        <span>Latency P50 (n={fmtInt(summary.latency_count)})</span>
                        <b>{fmtMs(summary.p50_ms)}</b>
                      </div>
                      <div className="gw-lat-track">
                        <i
                          style={{
                            width:
                              summary.p50_ms != null
                                ? `${Math.min(100, (100 * summary.p50_ms) / maxLatencyScale)}%`
                                : '0%',
                            background: 'var(--secondary)',
                          }}
                        />
                      </div>
                    </div>
                    <div className="gw-lat-row">
                      <div className="gw-lat-meta">
                        <span>Latency P95 (n={fmtInt(summary.latency_count)})</span>
                        <b>{fmtMs(summary.p95_ms)}</b>
                      </div>
                      <div className="gw-lat-track">
                        <i
                          style={{
                            width:
                              summary.p95_ms != null
                                ? `${Math.min(100, (100 * summary.p95_ms) / maxLatencyScale)}%`
                                : '0%',
                            background: 'var(--accent)',
                          }}
                        />
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              {/* Route & Client Capacity Breakdowns */}
              <div className="gw-grid-2">
                <div className="card pad">
                  <div className="heading">
                    <div>
                      <h3>Traffic by route</h3>
                      <small>
                        {summary.requests > events.length
                          ? `From latest ${fmtInt(events.length)} of ${fmtInt(summary.requests)} requests`
                          : 'Click a route to filter traffic'}
                      </small>
                    </div>
                    <button type="button" className="gw-btn-sm" onClick={() => setTab('routes')}>
                      Manage routes
                    </button>
                  </div>
                  {routeBreakdowns.length ? (
                    <div className="gw-breakdown">
                      {routeBreakdowns.slice(0, 6).map((b) => (
                        <button
                          key={b.name}
                          type="button"
                          className="gw-break-btn"
                          onClick={() =>
                            filterTraffic({ route: b.name === '(unknown)' ? '' : b.name })
                          }
                        >
                          <div className="gw-break-head">
                            <div className="gw-break-name">
                              <b className="gw-mono">{b.name}</b>
                              <small>
                                avg {b.latN ? fmtMs(b.latencySum / b.latN) : '—'}
                                {b.rejected ? ` · ${b.rejected} rejected` : ''}
                                {b.failed ? ` · ${b.failed} failed` : ''}
                              </small>
                            </div>
                            <div className="gw-break-stats">
                              <strong>{fmtInt(b.total)}</strong>
                              <span>req</span>
                            </div>
                          </div>
                          <div className="gw-mini-stack" aria-hidden="true">
                            <i
                              style={{
                                width: `${(100 * b.ok) / Math.max(1, b.total)}%`,
                                background: 'var(--secondary)',
                              }}
                            />
                            <i
                              style={{
                                width: `${(100 * b.rejected) / Math.max(1, b.total)}%`,
                                background: 'var(--amber)',
                              }}
                            />
                            <i
                              style={{
                                width: `${(100 * b.failed) / Math.max(1, b.total)}%`,
                                background: 'var(--red)',
                              }}
                            />
                          </div>
                        </button>
                      ))}
                    </div>
                  ) : (
                    <div className="gw-empty">No route activity in this window.</div>
                  )}
                </div>

                <div className="card pad">
                  <div className="heading">
                    <div>
                      <h3>Capacity by client</h3>
                      <small>Identify which caller or owner consumes capacity.</small>
                    </div>
                    <button type="button" className="gw-btn-sm" onClick={() => setTab('access')}>
                      Manage keys
                    </button>
                  </div>
                  {clientBreakdowns.length ? (
                    <div className="gw-breakdown">
                      {clientBreakdowns.slice(0, 6).map((b) => (
                        <button
                          key={b.name}
                          type="button"
                          className="gw-break-btn"
                          onClick={() =>
                            filterTraffic({ client: b.name === '(unauthenticated)' ? '' : b.name })
                          }
                        >
                          <div className="gw-break-head">
                            <div className="gw-break-name">
                              <b className="gw-mono">{b.name}</b>
                              <small>
                                {b.owner ? `Owner: ${b.owner}` : 'No owner assigned'}
                                {b.rejected ? ` · ${b.rejected} rejected` : ''}
                                {b.failed ? ` · ${b.failed} failed` : ''}
                              </small>
                            </div>
                            <div className="gw-break-stats">
                              <strong>{fmtInt(b.total)}</strong>
                              <span>req</span>
                            </div>
                          </div>
                          <div className="gw-mini-stack" aria-hidden="true">
                            <i
                              style={{
                                width: `${(100 * b.ok) / Math.max(1, b.total)}%`,
                                background: 'var(--secondary)',
                              }}
                            />
                            <i
                              style={{
                                width: `${(100 * b.rejected) / Math.max(1, b.total)}%`,
                                background: 'var(--amber)',
                              }}
                            />
                            <i
                              style={{
                                width: `${(100 * b.failed) / Math.max(1, b.total)}%`,
                                background: 'var(--red)',
                              }}
                            />
                          </div>
                        </button>
                      ))}
                    </div>
                  ) : (
                    <div className="gw-empty">No client activity in this window.</div>
                  )}
                </div>
              </div>

              {/* Active Controls & Recent Audit */}
              <div className="gw-grid-2">
                <div className="card pad">
                  <div className="heading">
                    <div>
                      <h3>Active controls &amp; budget</h3>
                      <small>
                        {activeRouteCount}/{routes.length} routes enabled · {activeClientCount}/
                        {clients.length} active keys · {scopedControlCounts.enforceCount} enforced /{' '}
                        {scopedControlCounts.observeCount} observe · retention{' '}
                        {status?.retention_days ?? '—'}d / {status?.rollup_days ?? '—'}d
                      </small>
                    </div>
                    <button type="button" className="gw-btn-sm" onClick={() => setTab('access')}>
                      <SlidersHorizontal size={12} /> Configure
                    </button>
                  </div>

                  {globalLimitEntries.length ? (
                    <div className="gw-controls-grid">
                      {globalLimitEntries.map((entry) => (
                        <div key={entry.key} className="gw-control-chip">
                          <div className="gw-control-chip-top">
                            <span>{entry.label}</span>
                            <span
                              className={
                                'gw-pill ' + (entry.mode === 'observe' ? 'observe' : 'accent')
                              }
                            >
                              {entry.mode === 'observe' ? 'Observe' : 'Enforce'}
                            </span>
                          </div>
                          <strong>{formatLimitVal(entry, entry.value)}</strong>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="gw-empty">
                      No global limits enabled
                      {scopedControlCounts.routesWithLimits || scopedControlCounts.clientsWithLimits
                        ? ` (${scopedControlCounts.routesWithLimits} route and ${scopedControlCounts.clientsWithLimits} client policies active).`
                        : '. Configure rate, concurrency, token, or spend caps in Access & limits.'}
                    </div>
                  )}
                  {(scopedControlCounts.routesWithLimits > 0 ||
                    scopedControlCounts.clientsWithLimits > 0) && (
                    <small className="gw-subtle" style={{ display: 'block', marginTop: 10 }}>
                      Scoped policies active on {scopedControlCounts.routesWithLimits}{' '}
                      {scopedControlCounts.routesWithLimits === 1 ? 'route' : 'routes'} and{' '}
                      {scopedControlCounts.clientsWithLimits}{' '}
                      {scopedControlCounts.clientsWithLimits === 1 ? 'client' : 'clients'}.
                    </small>
                  )}

                  {status && (status.limits.daily_usd > 0 || status.limits.daily_tokens > 0) && (
                    <div className="gw-budget-rows" style={{ marginTop: 14 }}>
                      {status.limits.daily_usd > 0 && (
                        <div className="gw-budget-row">
                          <div className="gw-budget-head">
                            <span>
                              <Wallet size={13} />
                              {filters.minutes === 1440
                                ? '24h spend vs daily cap'
                                : `Observed ${windowLabel(filters.minutes)} spend vs daily cap`}
                              {status.limits.observe.includes('daily_usd') && (
                                <span className="gw-pill observe">Observe</span>
                              )}
                            </span>
                            <b>
                              {fmtUsd(summary.cost_usd)} / {fmtUsd(status.limits.daily_usd)}
                            </b>
                          </div>
                          <div className="gw-coverage-bar" style={{ height: 7 }}>
                            <i
                              className={
                                summary.cost_usd != null &&
                                summary.cost_usd >= status.limits.daily_usd
                                  ? 'bad'
                                  : summary.cost_usd != null &&
                                      summary.cost_usd >= status.limits.daily_usd * 0.8
                                    ? 'warn'
                                    : 'ok'
                              }
                              style={{
                                width:
                                  summary.cost_usd != null
                                    ? `${Math.min(100, (100 * summary.cost_usd) / status.limits.daily_usd)}%`
                                    : '0%',
                              }}
                            />
                          </div>
                        </div>
                      )}
                      {status.limits.daily_tokens > 0 && (
                        <div className="gw-budget-row">
                          <div className="gw-budget-head">
                            <span>
                              <Layers size={13} />
                              {filters.minutes === 1440
                                ? '24h tokens vs daily cap'
                                : `Observed ${windowLabel(filters.minutes)} tokens vs daily cap`}
                              {status.limits.observe.includes('daily_tokens') && (
                                <span className="gw-pill observe">Observe</span>
                              )}
                            </span>
                            <b>
                              {fmtCompact(summary.tokens)} /{' '}
                              {fmtCompact(status.limits.daily_tokens)}
                            </b>
                          </div>
                          <div className="gw-coverage-bar" style={{ height: 7 }}>
                            <i
                              className={
                                summary.tokens != null &&
                                summary.tokens >= status.limits.daily_tokens
                                  ? 'bad'
                                  : summary.tokens != null &&
                                      summary.tokens >= status.limits.daily_tokens * 0.8
                                    ? 'warn'
                                    : ''
                              }
                              style={{
                                width:
                                  summary.tokens != null
                                    ? `${Math.min(100, (100 * summary.tokens) / status.limits.daily_tokens)}%`
                                    : '0%',
                              }}
                            />
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>

                <div className="card pad">
                  <div className="heading">
                    <div>
                      <h3>Recent change history</h3>
                      <small>Administrative audit events from the gateway database.</small>
                    </div>
                    <button type="button" className="gw-btn-sm" onClick={() => setTab('access')}>
                      <History size={12} /> View all
                    </button>
                  </div>
                  {audit.length ? (
                    <div className="gw-audit-list">
                      {audit.slice(0, 6).map((a, i) => (
                        <div key={`${a.ts}-${a.action}-${i}`} className="gw-audit-row">
                          <span className="gw-audit-ts" title={fmtTime(a.ts)}>
                            {fmtRel(a.ts)}
                          </span>
                          <span className="gw-pill mono">{a.action}</span>
                          <span className="gw-audit-subject">{a.subject || '—'}</span>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="gw-empty">No administrative changes recorded yet.</div>
                  )}
                </div>
              </div>
            </>
          )}
        </>
      )}

      {/* ==================== TRAFFIC TAB ==================== */}
      {tab === 'traffic' && (
        <>
          {filterBar}

          <div className="card pad">
            <div className="heading">
              <div>
                <h3>Request records</h3>
                <small>
                  Showing {fmtInt(events.length)} events in {windowLabel(filters.minutes)}
                  {summary && summary.requests > events.length
                    ? ` (of ${fmtInt(summary.requests)} total)`
                    : ''}
                  . Click any row for timing breakdown and gateway decision.
                </small>
              </div>
              {summary && summary.dropped > 0 && (
                <span className="gw-pill warn">
                  <AlertTriangle size={11} /> {fmtInt(summary.dropped)} dropped
                </span>
              )}
            </div>

            {events.length ? (
              <>
                <div className="gw-table-wrap">
                  <table className="gw-table">
                    <thead>
                      <tr>
                        <th className="gw-left">Time</th>
                        <th className="gw-left">Request ID</th>
                        <th className="gw-left">Route</th>
                        <th className="gw-left">Client</th>
                        <th>Status</th>
                        <th className="gw-left">Decision</th>
                        <th>Latency</th>
                        <th>TTFT</th>
                        <th>Tokens (in / out)</th>
                        <th>Cost</th>
                      </tr>
                    </thead>
                    <tbody>
                      {pagedEvents.map((ev) => {
                        const cls = classifyEvent(ev)
                        const hasWarn = Array.isArray(ev.warnings) && ev.warnings.length > 0
                        return (
                          <tr
                            key={ev.id}
                            className="gw-row-click"
                            tabIndex={0}
                            onClick={() => setSelectedEvent(ev)}
                            onKeyDown={(e: KeyboardEvent<HTMLTableRowElement>) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault()
                                setSelectedEvent(ev)
                              }
                            }}
                          >
                            <td className="gw-left" title={fmtTime(ev.ts)}>
                              {fmtTime(ev.ts, filters.minutes > 1440)}
                            </td>
                            <td className="gw-left gw-mono" title={ev.id}>
                              {ev.id.length > 12 ? ev.id.slice(0, 12) + '…' : ev.id}
                            </td>
                            <td className="gw-left">
                              <div className="gw-cell-stack">
                                <span className="gw-mono">{ev.route || '—'}</span>
                                <small>
                                  {ev.protocol || '—'}
                                  {ev.source === 'benchmark' ? ' · benchmark' : ''}
                                </small>
                              </div>
                            </td>
                            <td className="gw-left">
                              <div className="gw-cell-stack">
                                <span className="gw-mono">{ev.client || '—'}</span>
                                {clientOwnerMap.get(ev.client) && (
                                  <small>{clientOwnerMap.get(ev.client)}</small>
                                )}
                              </div>
                            </td>
                            <td>
                              <span
                                className={
                                  'gw-pill mono ' +
                                  (cls.kind === 'ok'
                                    ? 'ok'
                                    : cls.kind === 'rejected'
                                      ? 'warn'
                                      : 'bad')
                                }
                              >
                                {ev.status}
                                {ev.upstream_status != null && ev.upstream_status !== ev.status
                                  ? ` / ↑${ev.upstream_status}`
                                  : ''}
                              </span>
                            </td>
                            <td className="gw-left">
                              <div className="flex" style={{ gap: 5, flexWrap: 'nowrap' }}>
                                <span>{cls.label}</span>
                                {hasWarn && (
                                  <span className="gw-pill observe" title={ev.warnings.join('; ')}>
                                    <AlertTriangle size={10} /> {ev.warnings.length}
                                  </span>
                                )}
                              </div>
                            </td>
                            <td>{fmtMs(ev.latency_ms)}</td>
                            <td>{fmtMs(ev.ttft_ms)}</td>
                            <td className="gw-mono">
                              {ev.input_tokens == null && ev.output_tokens == null
                                ? '—'
                                : `${fmtInt(ev.input_tokens)} / ${fmtInt(ev.output_tokens)}`}
                            </td>
                            <td>{fmtUsd(ev.cost_usd)}</td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>

                <div className="gw-pager">
                  <span>
                    Page {safePage + 1} of {pageCount} · {fmtInt(events.length)} events
                  </span>
                  <div className="gw-pager-btns">
                    <button
                      type="button"
                      className="gw-btn-sm"
                      disabled={safePage === 0}
                      onClick={() => setTrafficPage((p) => Math.max(0, p - 1))}
                    >
                      <ChevronLeft size={13} /> Prev
                    </button>
                    <button
                      type="button"
                      className="gw-btn-sm"
                      disabled={safePage >= pageCount - 1}
                      onClick={() => setTrafficPage((p) => Math.min(pageCount - 1, p + 1))}
                    >
                      Next <ChevronRight size={13} />
                    </button>
                  </div>
                </div>
              </>
            ) : (
              <div className="gw-empty">
                No requests match the current filters in the {windowLabel(filters.minutes)} window.
              </div>
            )}
          </div>
        </>
      )}

      {/* ==================== ROUTES TAB ==================== */}
      {tab === 'routes' && !status?.readonly && (
        <>
          <div className="card pad">
            <div className="heading">
              <div>
                <h3>Configured routes</h3>
                <small>
                  Map aliases server-side to approved upstream targets. Credentials are referenced
                  by environment variable name only.
                </small>
              </div>
              <button type="button" className="primary" onClick={startNewRoute}>
                <Plus size={14} /> New route
              </button>
            </div>

            {routes.length ? (
              <div className="gw-route-grid">
                {routes.map((r) => {
                  const activeLimits = activeLimitEntries(r.limits)
                  const isEditing = routeEditingExisting === r.alias && routeDraft != null
                  return (
                    <div
                      key={r.alias}
                      className={
                        'gw-route-card' +
                        (isEditing ? ' editing' : '') +
                        (!r.enabled ? ' disabled' : '')
                      }
                    >
                      <div className="gw-route-head">
                        <div>
                          <div className="gw-route-alias">{r.alias}</div>
                          <div className="flex" style={{ gap: 5, marginTop: 5 }}>
                            <span className={'gw-pill ' + (r.enabled ? 'ok' : '')}>
                              <span className="gw-pill-dot" />
                              {r.enabled ? 'Enabled' : 'Disabled'}
                            </span>
                            <span className="gw-pill mono">{r.protocol}</span>
                            {r.failover && <span className="gw-pill accent">Failover</span>}
                            {r.critic && (
                              <span className="gw-pill accent">Reviewed by {r.critic.alias}</span>
                            )}
                          </div>
                        </div>
                        <button
                          type="button"
                          className="gw-btn-sm"
                          disabled={routeToggleBusy === r.alias}
                          onClick={() => void handleToggleRouteEnabled(r)}
                        >
                          {r.enabled ? 'Disable' : 'Enable'}
                        </button>
                      </div>

                      <div className="gw-route-targets">
                        {(r.targets ?? []).map((t, idx) => (
                          <div key={`${t.base_url}-${t.model}-${idx}`} className="gw-target-line">
                            <span title={`${t.base_url} → ${t.model}`}>
                              <b className="gw-mono">{t.model}</b> · {t.base_url}
                            </span>
                            <div className="flex" style={{ gap: 4, flexWrap: 'nowrap' }}>
                              <span className="gw-pill mono">
                                {t.key_env ? t.key_env : 'no auth'}
                              </span>
                              <span className="gw-pill mono">w={t.weight}</span>
                            </div>
                          </div>
                        ))}
                      </div>

                      <div className="gw-route-meta">
                        <span>Timeout: {fmtMs(r.timeout_ms)}</span>
                        <span>
                          Price:{' '}
                          {r.input_price == null && r.output_price == null
                            ? 'Unpriced'
                            : `${r.input_price == null ? '—' : fmtUsd(r.input_price)} / ${r.output_price == null ? '—' : fmtUsd(r.output_price)} per 1M`}
                        </span>
                        <span>
                          Context:{' '}
                          {r.context_tokens > 0 ? `${fmtCompact(r.context_tokens)} tok` : 'Unknown'}
                        </span>
                      </div>

                      {activeLimits.length > 0 && (
                        <div className="flex" style={{ gap: 5 }}>
                          {activeLimits.map((entry) => (
                            <span
                              key={entry.key}
                              className={
                                'gw-pill ' + (entry.mode === 'observe' ? 'observe' : 'accent')
                              }
                            >
                              {entry.label}: {formatLimitVal(entry, entry.value)}
                              {entry.mode === 'observe' ? ' (obs)' : ''}
                            </span>
                          ))}
                        </div>
                      )}

                      <div className="gw-route-foot">
                        <div className="flex" style={{ gap: 6 }}>
                          <button type="button" className="gw-btn-sm" onClick={() => editRoute(r)}>
                            Edit
                          </button>
                          <button
                            type="button"
                            className="gw-btn-sm"
                            onClick={() => filterTraffic({ route: r.alias })}
                          >
                            Traffic
                          </button>
                        </div>
                        <button
                          type="button"
                          className="gw-btn-sm"
                          disabled={!r.enabled || !!r.critic || benchmarkBusy === r.alias}
                          title={
                            r.critic
                              ? 'Use a direct route to benchmark without review calls'
                              : r.enabled
                                ? 'Open benchmark review with an expiring grant'
                                : 'Enable this route before benchmarking'
                          }
                          onClick={() => void handleBenchmarkRoute(r)}
                        >
                          {benchmarkBusy === r.alias ? (
                            <RefreshCw size={12} className="gw-spin" />
                          ) : (
                            <Gauge size={12} />
                          )}
                          Benchmark route
                        </button>
                      </div>
                    </div>
                  )
                })}
              </div>
            ) : (
              <div className="gw-empty">
                No routes configured yet. Click <b>New route</b> to add your first model alias.
              </div>
            )}
          </div>

          {routeDraft && (
            <div className="card pad">
              <div className="heading">
                <div>
                  <h3>
                    {routeEditingExisting ? `Edit route: ${routeEditingExisting}` : 'New route'}
                  </h3>
                  <small>
                    Validate checks syntax and configuration without generating text. Save applies
                    the upsert atomically.
                  </small>
                </div>
                <div className="flex">
                  {routeDirty && serverRouteForDraft && (
                    <button
                      type="button"
                      className="gw-btn-sm"
                      onClick={() => editRoute(serverRouteForDraft)}
                    >
                      Discard &amp; reload
                    </button>
                  )}
                  <button
                    type="button"
                    className="gw-btn-sm"
                    onClick={() => {
                      if (routeDirty && !confirm('Discard unsaved route edits?')) return
                      setRouteDraft(null)
                      setRouteEditingExisting(null)
                      setRouteDirty(false)
                      setRouteError('')
                      setRouteMsg('')
                      setRoutePreview(null)
                    }}
                  >
                    <X size={13} /> Close
                  </button>
                </div>
              </div>

              <div className="gw-form-grid-3">
                <label className="gw-field">
                  Alias
                  <input
                    className="gw-mono"
                    value={routeDraft.alias}
                    disabled={routeEditingExisting != null}
                    placeholder="chat-fast"
                    onChange={(e) => updateRouteDraft({ ...routeDraft, alias: e.target.value })}
                  />
                  <small>Model name applications send to the gateway.</small>
                </label>

                <label className="gw-field">
                  Protocol
                  <select
                    value={routeDraft.protocol}
                    onChange={(e) =>
                      updateRouteDraft({
                        ...routeDraft,
                        protocol: e.target.value as Protocol,
                        critic: null,
                      })
                    }
                  >
                    <option value="chat">chat (/v1/chat/completions)</option>
                    <option value="embeddings">embeddings (/v1/embeddings)</option>
                    <option value="responses">responses (/v1/responses)</option>
                  </select>
                </label>

                <label className="gw-field">
                  Timeout (ms)
                  <NumInput
                    min={1}
                    step={1}
                    value={routeDraft.timeout_ms}
                    onChange={(next) =>
                      updateRouteDraft({
                        ...routeDraft,
                        timeout_ms: next ?? 0,
                      })
                    }
                  />
                </label>

                <label className="gw-field">
                  Input price (USD / 1M tokens)
                  <NumInput
                    min={0}
                    step="any"
                    optional
                    placeholder="Unknown"
                    value={routeDraft.input_price}
                    onChange={(next) =>
                      updateRouteDraft({
                        ...routeDraft,
                        input_price: next,
                      })
                    }
                  />
                  <small>Leave blank when unpriced; distinct from 0.</small>
                </label>

                <label className="gw-field">
                  Output price (USD / 1M tokens)
                  <NumInput
                    min={0}
                    step="any"
                    optional
                    placeholder="Unknown"
                    value={routeDraft.output_price}
                    onChange={(next) =>
                      updateRouteDraft({
                        ...routeDraft,
                        output_price: next,
                      })
                    }
                  />
                </label>

                <label className="gw-field">
                  Context tokens (0 = unknown)
                  <NumInput
                    min={0}
                    step={1}
                    value={routeDraft.context_tokens}
                    onChange={(next) =>
                      updateRouteDraft({
                        ...routeDraft,
                        context_tokens: next ?? 0,
                      })
                    }
                  />
                  <small>
                    Use the maximum input enforced by every target. Strict quotas reserve this
                    amount for each input.
                  </small>
                </label>
              </div>

              <div className="flex" style={{ marginTop: 12, gap: 18 }}>
                <label className="gw-check">
                  <input
                    type="checkbox"
                    checked={routeDraft.enabled}
                    onChange={(e) => updateRouteDraft({ ...routeDraft, enabled: e.target.checked })}
                  />
                  Route enabled
                </label>
                <label className="gw-check">
                  <input
                    type="checkbox"
                    checked={routeDraft.failover}
                    onChange={(e) =>
                      updateRouteDraft({ ...routeDraft, failover: e.target.checked })
                    }
                  />
                  Allow target failover before streamed output
                </label>
              </div>

              {routeDraft.protocol === 'chat' && (
                <div className="gw-form-grid" style={{ marginTop: 18 }}>
                  <label className="gw-field">
                    Critic route
                    <select
                      value={routeDraft.critic?.alias ?? ''}
                      onChange={(e) =>
                        updateRouteDraft({
                          ...routeDraft,
                          critic: e.target.value ? { alias: e.target.value, rounds: 2 } : null,
                        })
                      }
                    >
                      <option value="">Off</option>
                      {routes
                        .filter(
                          (r) =>
                            r.enabled &&
                            r.protocol === 'chat' &&
                            !r.critic &&
                            r.alias !== routeDraft.alias,
                        )
                        .map((r) => (
                          <option key={r.alias} value={r.alias}>
                            {r.alias}
                          </option>
                        ))}
                    </select>
                    <small>
                      Choose a separate chat route. Clients need access to both routes. The critic
                      receives the conversation and draft.
                    </small>
                  </label>
                  {routeDraft.critic && (
                    <label className="gw-field">
                      Maximum reviews
                      <select
                        value={routeDraft.critic.rounds}
                        onChange={(e) =>
                          updateRouteDraft({
                            ...routeDraft,
                            critic: {
                              alias: routeDraft.critic!.alias,
                              rounds: Number(e.target.value),
                            },
                          })
                        }
                      >
                        <option value="1">1 review, no revisions</option>
                        <option value="2">2 reviews, up to 1 revision</option>
                        <option value="3">3 reviews, up to 2 revisions</option>
                      </select>
                      <small>
                        Text chat only. Each call consumes quota. Streaming waits for approval.
                        Unapproved drafts are withheld.
                      </small>
                    </label>
                  )}
                </div>
              )}
              <div className="gw-section-title">
                <div>
                  <h4>Upstream targets ({routeDraft.targets.length})</h4>
                  <small className="gw-subtle">
                    Use a variable such as INFERBENCH_UPSTREAM_KEY or leave it blank for local
                    endpoints.
                    {conn.managed &&
                      ' Set it in the boot service environment. Shell variables are unavailable at startup.'}
                  </small>
                </div>
                <button
                  type="button"
                  className="gw-btn-sm"
                  onClick={() =>
                    updateRouteDraft({
                      ...routeDraft,
                      targets: [
                        ...routeDraft.targets,
                        { base_url: '', model: '', key_env: '', weight: 1 },
                      ],
                    })
                  }
                >
                  <Plus size={13} /> Add target
                </button>
              </div>

              <div className="gw-target-editor" style={{ marginTop: 10 }}>
                {routeDraft.targets.map((t, i) => {
                  const totalWeight = routeDraft.targets.reduce(
                    (n, x) => n + (Number.isFinite(x.weight) && x.weight > 0 ? x.weight : 0),
                    0,
                  )
                  const share =
                    routeDraft.targets.length > 1 && totalWeight > 0 && t.weight > 0
                      ? ` (${fmtNum((100 * t.weight) / totalWeight, 0)}%)`
                      : ''
                  return (
                    <div key={i} className="gw-target-row">
                      <label className="gw-field">
                        Base URL
                        <input
                          className="gw-mono"
                          placeholder="http://127.0.0.1:8000/v1"
                          value={t.base_url}
                          onChange={(e) => {
                            const next = [...routeDraft.targets]
                            next[i] = { ...t, base_url: e.target.value }
                            updateRouteDraft({ ...routeDraft, targets: next })
                          }}
                        />
                      </label>
                      <label className="gw-field">
                        Upstream model
                        <input
                          className="gw-mono"
                          placeholder="model-id"
                          value={t.model}
                          onChange={(e) => {
                            const next = [...routeDraft.targets]
                            next[i] = { ...t, model: e.target.value }
                            updateRouteDraft({ ...routeDraft, targets: next })
                          }}
                        />
                      </label>
                      <label className="gw-field">
                        API key env var
                        <input
                          className="gw-mono"
                          placeholder="(optional)"
                          value={t.key_env}
                          onChange={(e) => {
                            const next = [...routeDraft.targets]
                            next[i] = { ...t, key_env: e.target.value }
                            updateRouteDraft({ ...routeDraft, targets: next })
                          }}
                        />
                      </label>
                      <label className="gw-field">
                        Weight{share}
                        <NumInput
                          min={1}
                          step={1}
                          value={t.weight}
                          onChange={(next) => {
                            const updated = [...routeDraft.targets]
                            updated[i] = { ...t, weight: next ?? 0 }
                            updateRouteDraft({ ...routeDraft, targets: updated })
                          }}
                        />
                      </label>
                      <button
                        type="button"
                        className="gw-btn-sm gw-btn-danger"
                        aria-label={`Remove target ${i + 1}`}
                        disabled={routeDraft.targets.length <= 1}
                        onClick={() => {
                          const next = routeDraft.targets.filter((_, idx) => idx !== i)
                          updateRouteDraft({ ...routeDraft, targets: next })
                        }}
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  )
                })}
              </div>

              <div className="gw-section-title">
                <div>
                  <h4>Route limits</h4>
                  <small className="gw-subtle">
                    Enforced together with global and client limits atomically before dispatch.
                  </small>
                </div>
              </div>
              <div style={{ marginTop: 10 }}>
                <LimitsEditor
                  limits={routeDraft.limits}
                  onChange={(limits) => updateRouteDraft({ ...routeDraft, limits })}
                  onPreview={() => void handlePreviewRoute()}
                  preview={routePreview}
                  previewBusy={routePreviewBusy}
                />
              </div>

              {routeError && (
                <div className="gw-alert bad" role="alert" style={{ marginTop: 12 }}>
                  <div className="gw-alert-body">
                    <AlertTriangle size={15} />
                    <span>{routeError}</span>
                  </div>
                </div>
              )}
              {routeMsg && (
                <div className="gw-alert ok" role="status" style={{ marginTop: 12 }}>
                  <div className="gw-alert-body">
                    <CheckCircle2 size={15} />
                    <span>{routeMsg}</span>
                  </div>
                </div>
              )}

              <div className="gw-footer-bar">
                <span className="gw-subtle">
                  {routeDirty
                    ? 'Unsaved changes preserved during refreshes.'
                    : 'Matches saved state.'}
                </span>
                <div className="flex">
                  <button
                    type="button"
                    disabled={routeBusy}
                    onClick={() => void handleValidateRoute()}
                  >
                    <ShieldCheck size={14} />
                    Validate
                  </button>
                  <button
                    type="button"
                    className="primary"
                    disabled={routeBusy}
                    onClick={() => void handleSaveRoute()}
                  >
                    {routeBusy ? <RefreshCw size={14} className="gw-spin" /> : <Check size={14} />}
                    {routeBusy ? 'Saving…' : 'Save route'}
                  </button>
                </div>
              </div>
            </div>
          )}
        </>
      )}

      {/* ==================== ACCESS & LIMITS TAB ==================== */}
      {tab === 'access' && !status?.readonly && (
        <>
          {/* Unresolved payment unknowns (always prominent when present) */}
          <div className="card pad">
            <div className="heading">
              <div>
                <h3>Unresolved usage reservations</h3>
                <small>
                  Incomplete metering retains conservative holds until reviewed with final actual
                  tokens and cost (1,000,000 micros = $1.00 USD).
                </small>
              </div>
              <span className={'gw-pill ' + (unresolved.length > 0 ? 'bad' : 'ok')}>
                {unresolved.length > 0 ? `${unresolved.length} pending` : 'All clear'}
              </span>
            </div>

            {unresolved.length ? (
              <div className="gw-unresolved-list">
                {unresolved.map((item) => {
                  const d = resolveDrafts[item.id] ?? {
                    tokens: String(item.tokens ?? 0),
                    micros: String(item.micros ?? 0),
                  }
                  const microsNum = Number(d.micros)
                  return (
                    <div key={item.id} className="gw-unresolved-item">
                      <div className="gw-unresolved-id">
                        <code>{item.id}</code>
                        <small>
                          Reserved: {fmtInt(item.tokens)} tok · {fmtUsd(item.micros / 1_000_000)} (
                          {fmtInt(item.micros)} micros)
                        </small>
                        {d.error && (
                          <small style={{ color: 'var(--red-ink)', fontWeight: 600 }}>
                            {d.error}
                          </small>
                        )}
                      </div>
                      <label className="gw-field">
                        Final tokens
                        <input
                          type="number"
                          min={0}
                          step={1}
                          value={d.tokens}
                          onChange={(e) =>
                            setResolveDrafts((prev) => ({
                              ...prev,
                              [item.id]: { ...d, tokens: e.target.value, error: '' },
                            }))
                          }
                        />
                      </label>
                      <label className="gw-field">
                        Final cost (micros)
                        <input
                          type="number"
                          min={0}
                          step={1}
                          value={d.micros}
                          onChange={(e) =>
                            setResolveDrafts((prev) => ({
                              ...prev,
                              [item.id]: { ...d, micros: e.target.value, error: '' },
                            }))
                          }
                        />
                        <small>
                          {Number.isFinite(microsNum) && microsNum >= 0
                            ? fmtUsd(microsNum / 1_000_000)
                            : 'Invalid'}
                        </small>
                      </label>
                      <button
                        type="button"
                        className="primary gw-btn-sm"
                        style={{ minHeight: 34 }}
                        disabled={d.busy}
                        onClick={() => void handleResolveItem(item)}
                      >
                        {d.busy ? <RefreshCw size={13} className="gw-spin" /> : <Check size={13} />}
                        Resolve
                      </button>
                    </div>
                  )
                })}
              </div>
            ) : (
              <div className="gw-empty">All usage reservations are settled.</div>
            )}
          </div>

          {/* Client Keys & Allowlists */}
          <div className="card pad">
            <div className="heading">
              <div>
                <h3>Client keys &amp; allowlists</h3>
                <small>
                  Issue revocable keys scoped by owner and route allowlist. Keys are displayed once
                  at creation or rotation.
                </small>
              </div>
              <button type="button" className="primary" onClick={startNewClient}>
                <Plus size={14} /> Issue key
              </button>
            </div>

            <div className="flex" style={{ marginBottom: 12 }}>
              <div className="gw-search-wrap" style={{ flex: '1 1 200px', maxWidth: 280 }}>
                <Search size={14} />
                <input
                  type="search"
                  aria-label="Filter client keys"
                  placeholder="Filter name, owner, prefix, route…"
                  value={clientSearch}
                  onChange={(e) => setClientSearch(e.target.value)}
                />
              </div>
              {knownOwners.length > 0 && (
                <select
                  aria-label="Filter clients by owner"
                  style={{ minHeight: 32, fontSize: 12.5, padding: '4px 9px', borderRadius: 8 }}
                  value={ownerFilter}
                  onChange={(e) => setOwnerFilter(e.target.value)}
                >
                  <option value="">All owners ({knownOwners.length})</option>
                  {knownOwners.map((owner) => (
                    <option key={owner} value={owner}>
                      {owner}
                    </option>
                  ))}
                </select>
              )}
              <span className="gw-pill">
                <Users size={11} /> {activeClientCount} active ·{' '}
                {clients.length - activeClientCount} revoked
              </span>
            </div>

            {filteredClients.length ? (
              <div className="gw-table-wrap">
                <table className="gw-table">
                  <thead>
                    <tr>
                      <th className="gw-left">Name</th>
                      <th className="gw-left">Owner</th>
                      <th className="gw-left">Key prefix</th>
                      <th className="gw-left">Allowed routes</th>
                      <th className="gw-left">Limits</th>
                      <th>Status</th>
                      <th>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredClients.map((c) => {
                      const activeLimits = activeLimitEntries(c.limits)
                      return (
                        <tr key={c.name}>
                          <td className="gw-left">
                            <b className="gw-mono">{c.name}</b>
                          </td>
                          <td className="gw-left">
                            {c.user || <span className="gw-subtle">—</span>}
                          </td>
                          <td className="gw-left gw-mono">{c.prefix || '—'}</td>
                          <td className="gw-left">
                            {(c.routes ?? []).length ? (
                              <div className="flex" style={{ gap: 4 }}>
                                {c.routes.map((rt) => (
                                  <span
                                    key={rt}
                                    className={
                                      'gw-pill mono ' + (routeNames.includes(rt) ? '' : 'warn')
                                    }
                                  >
                                    {rt}
                                  </span>
                                ))}
                              </div>
                            ) : (
                              <span className="gw-pill bad">None (denied)</span>
                            )}
                          </td>
                          <td className="gw-left">
                            {activeLimits.length ? (
                              <div className="flex" style={{ gap: 4 }}>
                                {activeLimits.slice(0, 3).map((e) => (
                                  <span
                                    key={e.key}
                                    className={
                                      'gw-pill ' + (e.mode === 'observe' ? 'observe' : 'accent')
                                    }
                                  >
                                    {LIMIT_LABEL_MAP[e.key]}: {formatLimitVal(e, e.value)}
                                    {e.mode === 'observe' ? ' (obs)' : ''}
                                  </span>
                                ))}
                                {activeLimits.length > 3 && (
                                  <span className="gw-pill">+{activeLimits.length - 3}</span>
                                )}
                              </div>
                            ) : (
                              <span className="gw-subtle">Global only</span>
                            )}
                          </td>
                          <td>
                            <span className={'gw-pill ' + (c.revoked ? 'bad' : 'ok')}>
                              <span className="gw-pill-dot" />
                              {c.revoked ? 'Revoked' : 'Active'}
                            </span>
                          </td>
                          <td>
                            <div className="gw-actions-cell">
                              <button
                                type="button"
                                className="gw-btn-sm"
                                onClick={() => editClient(c)}
                              >
                                Edit
                              </button>
                              <button
                                type="button"
                                className="gw-btn-sm"
                                disabled={clientActionBusy === c.name}
                                onClick={() =>
                                  setConfirmClientAction({ kind: 'rotate', name: c.name })
                                }
                              >
                                <RotateCw size={12} /> Rotate
                              </button>
                              {!c.revoked && (
                                <button
                                  type="button"
                                  className="gw-btn-sm gw-btn-danger"
                                  disabled={clientActionBusy === c.name}
                                  onClick={() =>
                                    setConfirmClientAction({ kind: 'revoke', name: c.name })
                                  }
                                >
                                  <Ban size={12} /> Revoke
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="gw-empty">
                {clients.length
                  ? 'No clients match the current filter.'
                  : 'No client keys issued yet. Click Issue key to grant access to an application.'}
              </div>
            )}
          </div>

          {/* Client Editor */}
          {clientDraft && (
            <div className="card pad">
              <div className="heading">
                <div>
                  <h3>
                    {clientEditingExisting
                      ? `Edit client: ${clientEditingExisting}`
                      : 'Issue new client key'}
                  </h3>
                  <small>
                    {clientEditingExisting
                      ? 'Prefix and revocation status are server-managed. Use Rotate or Revoke from the table.'
                      : 'Returns the generated key once upon creation. Store it in the calling application.'}
                  </small>
                </div>
                <div className="flex">
                  {clientDirty && serverClientForDraft && (
                    <button
                      type="button"
                      className="gw-btn-sm"
                      onClick={() => editClient(serverClientForDraft)}
                    >
                      Discard &amp; reload
                    </button>
                  )}
                  <button
                    type="button"
                    className="gw-btn-sm"
                    onClick={() => {
                      if (clientDirty && !confirm('Discard unsaved client edits?')) return
                      setClientDraft(null)
                      setClientEditingExisting(null)
                      setClientDirty(false)
                      setClientError('')
                      setClientPreview(null)
                    }}
                  >
                    <X size={13} /> Close
                  </button>
                </div>
              </div>

              <div className="gw-form-grid">
                <label className="gw-field">
                  Key label / name
                  <input
                    className="gw-mono"
                    disabled={clientEditingExisting != null}
                    placeholder="support-dev"
                    value={clientDraft.name}
                    onChange={(e) => updateClientDraft({ ...clientDraft, name: e.target.value })}
                  />
                </label>

                <label className="gw-field">
                  Owner / user
                  <input
                    placeholder="team-support or alice"
                    list="gw-owner-suggestions"
                    value={clientDraft.user}
                    onChange={(e) => updateClientDraft({ ...clientDraft, user: e.target.value })}
                  />
                  <datalist id="gw-owner-suggestions">
                    {knownOwners.map((o) => (
                      <option key={o} value={o} />
                    ))}
                  </datalist>
                  <small>Tracks multi-user ownership across keys and capacity breakdowns.</small>
                </label>
              </div>

              {serverClientForDraft && (
                <div className="flex" style={{ marginTop: 10 }}>
                  <span className="gw-pill mono">Prefix: {serverClientForDraft.prefix || '—'}</span>
                  <span className={'gw-pill ' + (serverClientForDraft.revoked ? 'bad' : 'ok')}>
                    {serverClientForDraft.revoked ? 'Revoked' : 'Active'}
                  </span>
                </div>
              )}

              <div className="gw-section-title">
                <div>
                  <h4>Route allowlist ({clientDraft.routes.length} selected)</h4>
                  <small className="gw-subtle">
                    Only checked aliases are visible in /v1/models and callable by this key.
                  </small>
                </div>
                <div className="flex">
                  <button
                    type="button"
                    className="gw-btn-sm"
                    disabled={!routeNames.length}
                    onClick={() =>
                      updateClientDraft({
                        ...clientDraft,
                        routes: [...new Set([...clientDraft.routes, ...routeNames])],
                      })
                    }
                  >
                    Select all
                  </button>
                  <button
                    type="button"
                    className="gw-btn-sm"
                    disabled={!clientDraft.routes.length}
                    onClick={() => updateClientDraft({ ...clientDraft, routes: [] })}
                  >
                    Clear
                  </button>
                </div>
              </div>

              <div className="gw-allowlist" style={{ marginTop: 10 }}>
                <div className="gw-chip-grid">
                  {routeNames.map((alias) => {
                    const selected = clientDraft.routes.includes(alias)
                    return (
                      <button
                        key={alias}
                        type="button"
                        aria-pressed={selected}
                        className={'gw-chip-toggle' + (selected ? ' selected' : '')}
                        onClick={() => {
                          const next = selected
                            ? clientDraft.routes.filter((x) => x !== alias)
                            : [...clientDraft.routes, alias]
                          updateClientDraft({ ...clientDraft, routes: next })
                        }}
                      >
                        {selected ? <Check size={12} /> : <Plus size={12} />}
                        {alias}
                      </button>
                    )
                  })}
                  {clientDraft.routes
                    .filter((x) => !routeNames.includes(x))
                    .map((stale) => (
                      <button
                        key={stale}
                        type="button"
                        className="gw-chip-toggle stale"
                        title="Not currently in configured routes — click to remove"
                        onClick={() =>
                          updateClientDraft({
                            ...clientDraft,
                            routes: clientDraft.routes.filter((x) => x !== stale),
                          })
                        }
                      >
                        <AlertTriangle size={12} />
                        {stale}
                        <X size={11} />
                      </button>
                    ))}
                </div>

                <div className="gw-inline-add">
                  <input
                    placeholder="Add custom route alias…"
                    value={customAllowRoute}
                    onChange={(e) => setCustomAllowRoute(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        const v = customAllowRoute.trim()
                        if (!v) return
                        updateClientDraft({
                          ...clientDraft,
                          routes: [...new Set([...clientDraft.routes, v])],
                        })
                        setCustomAllowRoute('')
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="gw-btn-sm"
                    onClick={() => {
                      const v = customAllowRoute.trim()
                      if (!v) return
                      updateClientDraft({
                        ...clientDraft,
                        routes: [...new Set([...clientDraft.routes, v])],
                      })
                      setCustomAllowRoute('')
                    }}
                  >
                    Add
                  </button>
                </div>

                {clientDraft.routes.length === 0 && (
                  <div className="gw-alert warn">
                    <div className="gw-alert-body">
                      <AlertTriangle size={14} />
                      <span>No routes selected — this key will receive 403 on all routes.</span>
                    </div>
                  </div>
                )}
              </div>

              <div className="gw-section-title">
                <div>
                  <h4>Client limits</h4>
                  <small className="gw-subtle">
                    Applied independently per client alongside global and route policies.
                  </small>
                </div>
              </div>
              <div style={{ marginTop: 10 }}>
                <LimitsEditor
                  limits={clientDraft.limits}
                  onChange={(limits) => updateClientDraft({ ...clientDraft, limits })}
                  onPreview={() => void handlePreviewClient()}
                  preview={clientPreview}
                  previewBusy={clientPreviewBusy}
                />
              </div>

              {clientError && (
                <div className="gw-alert bad" role="alert" style={{ marginTop: 12 }}>
                  <div className="gw-alert-body">
                    <AlertTriangle size={15} />
                    <span>{clientError}</span>
                  </div>
                </div>
              )}

              <div className="gw-footer-bar">
                <span className="gw-subtle">
                  {clientDirty
                    ? 'Unsaved changes preserved during refreshes.'
                    : 'Matches saved state.'}
                </span>
                <div className="flex">
                  <button
                    type="button"
                    className="primary"
                    disabled={clientBusy}
                    onClick={() => void handleSaveClient()}
                  >
                    {clientBusy ? (
                      <RefreshCw size={14} className="gw-spin" />
                    ) : (
                      <KeyRound size={14} />
                    )}
                    {clientEditingExisting ? 'Save client' : 'Create & issue key'}
                  </button>
                </div>
              </div>
            </div>
          )}

          <div className="card pad">
            <div className="heading">
              <div>
                <h3>Shared owner limits</h3>
                <small>
                  All keys assigned to an owner share one allowance across routes and replicas.
                </small>
              </div>
              <select
                disabled={ownerBusy}
                aria-label="Select owner"
                value={owner}
                onChange={(e) => {
                  setOwner(e.target.value)
                  setOwnerLimits(normalizeLimits(status?.users?.[e.target.value]))
                  setOwnerPreview(null)
                }}
              >
                <option value="">Select owner</option>
                {knownOwners.map((o) => (
                  <option key={o} value={o}>
                    {o}
                  </option>
                ))}
              </select>
            </div>
            {owner && (
              <>
                <LimitsEditor
                  limits={ownerLimits}
                  disabled={ownerBusy}
                  onChange={(l) => {
                    setOwnerLimits(l)
                    setOwnerPreview(null)
                  }}
                  onPreview={() => void ownerAction(true)}
                  preview={ownerPreview}
                  previewBusy={ownerBusy}
                />
                <div className="gw-footer-bar">
                  <button
                    className="primary"
                    disabled={ownerBusy}
                    onClick={() => void ownerAction(false)}
                  >
                    Save owner limits
                  </button>
                </div>
              </>
            )}
          </div>
          {/* Global Limits & Retention */}
          {settingsDraft && (
            <div className="card pad">
              <div className="heading">
                <div>
                  <h3>Global limits &amp; retention</h3>
                  <small>
                    Caps apply across all callers and routes. Retention defines how long metadata
                    and hourly rollups remain in the gateway database.
                  </small>
                </div>
                {settingsDirty && status && (
                  <button
                    type="button"
                    className="gw-btn-sm"
                    onClick={() => {
                      setSettingsDraft({
                        limits: normalizeLimits(status.limits),
                        retention_days: status.retention_days,
                        rollup_days: status.rollup_days,
                      })
                      setSettingsDirty(false)
                      setSettingsError('')
                    }}
                  >
                    Discard &amp; reload
                  </button>
                )}
              </div>

              <div className="gw-form-grid" style={{ marginBottom: 14 }}>
                <label className="gw-field">
                  Request metadata retention (days)
                  <NumInput
                    min={1}
                    step={1}
                    value={settingsDraft.retention_days}
                    onChange={(next) => {
                      setSettingsDraft({
                        ...settingsDraft,
                        retention_days: next ?? 0,
                      })
                      setSettingsDirty(true)
                      setSettingsError('')
                    }}
                  />
                  <small>
                    Default proposal is 7 days of metadata; no prompts or responses stored.
                  </small>
                </label>

                <label className="gw-field">
                  Hourly rollup retention (days)
                  <NumInput
                    min={1}
                    step={1}
                    value={settingsDraft.rollup_days}
                    onChange={(next) => {
                      setSettingsDraft({
                        ...settingsDraft,
                        rollup_days: next ?? 0,
                      })
                      setSettingsDirty(true)
                      setSettingsError('')
                    }}
                  />
                  <small>Default proposal is 90 days of hourly aggregates.</small>
                </label>
              </div>

              <LimitsEditor
                limits={settingsDraft.limits}
                onChange={(limits) => {
                  setSettingsDraft({ ...settingsDraft, limits })
                  setSettingsDirty(true)
                  setSettingsError('')
                }}
                onPreview={() => void handlePreviewGlobal()}
                preview={settingsPreview}
                previewBusy={settingsPreviewBusy}
              />

              {settingsError && (
                <div className="gw-alert bad" role="alert" style={{ marginTop: 12 }}>
                  <div className="gw-alert-body">
                    <AlertTriangle size={15} />
                    <span>{settingsError}</span>
                  </div>
                </div>
              )}

              <div className="gw-footer-bar">
                <span className="gw-subtle">
                  {settingsDirty
                    ? 'Unsaved global policy changes.'
                    : 'Global settings match the gateway.'}
                </span>
                <button
                  type="button"
                  className="primary"
                  disabled={settingsBusy}
                  onClick={() => void handleSaveSettings()}
                >
                  {settingsBusy ? <RefreshCw size={14} className="gw-spin" /> : <Check size={14} />}
                  {settingsBusy ? 'Saving…' : 'Save global settings'}
                </button>
              </div>
            </div>
          )}

          {/* Full Audit Trail */}
          <div className="card pad">
            <div className="heading">
              <div>
                <h3>Audit history</h3>
                <small>{fmtInt(audit.length)} administrative change events recorded.</small>
              </div>
            </div>
            {audit.length ? (
              <div className="gw-audit-list gw-audit-scroll">
                {audit.map((a, i) => (
                  <div key={`${a.ts}-${a.action}-${i}`} className="gw-audit-row">
                    <span className="gw-audit-ts">{fmtTime(a.ts)}</span>
                    <span className="gw-pill mono">{a.action}</span>
                    <span className="gw-audit-subject">{a.subject || '—'}</span>
                  </div>
                ))}
              </div>
            ) : (
              <div className="gw-empty">No administrative audit entries yet.</div>
            )}
          </div>
        </>
      )}

      {/* ==================== REQUEST DETAIL DRAWER ==================== */}
      {selectedEvent && (
        <GwModal
          drawer
          title="Request details"
          subtitle={fmtTime(selectedEvent.ts)}
          onClose={() => setSelectedEvent(null)}
        >
          {(() => {
            const cls = classifyEvent(selectedEvent)
            return (
              <>
                <div className="gw-code-line">
                  <code>{selectedEvent.id}</code>
                  <CopyBtn text={selectedEvent.id} label="Copy ID" notify={notify} />
                </div>

                <div className="flex" style={{ gap: 6 }}>
                  <span
                    className={
                      'gw-pill mono ' +
                      (cls.kind === 'ok' ? 'ok' : cls.kind === 'rejected' ? 'warn' : 'bad')
                    }
                  >
                    HTTP {selectedEvent.status}
                  </span>
                  <span
                    className={
                      'gw-pill ' +
                      (cls.kind === 'ok' ? 'ok' : cls.kind === 'rejected' ? 'warn' : 'bad')
                    }
                  >
                    {cls.kind === 'rejected'
                      ? 'Gateway policy'
                      : cls.kind === 'upstream'
                        ? 'Upstream response'
                        : cls.kind === 'error'
                          ? 'Failure'
                          : 'Succeeded'}
                  </span>
                  <span className="gw-pill mono">{selectedEvent.source || 'application'}</span>
                  <span className="gw-pill mono">{selectedEvent.stage}</span>
                  <span className="gw-pill mono">{selectedEvent.protocol || '—'}</span>
                </div>

                <TimingWaterfall ev={selectedEvent} />
                {selectedEvent.parent_id && (
                  <p>
                    Original request <code>{selectedEvent.parent_id}</code>
                  </p>
                )}
                <small>
                  {selectedEvent.attempts} upstream attempts · Route revision{' '}
                  {selectedEvent.revision}
                </small>

                <div className="gw-kv-grid">
                  <div className="gw-kv">
                    <small>Route alias</small>
                    <strong className="gw-mono">{selectedEvent.route || '—'}</strong>
                  </div>
                  <div className="gw-kv">
                    <small>Upstream target</small>
                    <strong className="gw-mono">{selectedEvent.target || 'Not dispatched'}</strong>
                  </div>
                  <div className="gw-kv">
                    <small>Client key</small>
                    <strong className="gw-mono">{selectedEvent.client || '—'}</strong>
                  </div>
                  <div className="gw-kv">
                    <small>Owner</small>
                    <strong>{clientOwnerMap.get(selectedEvent.client) || '—'}</strong>
                  </div>
                  <div className="gw-kv">
                    <small>Upstream status</small>
                    <strong className="gw-mono">
                      {selectedEvent.upstream_status != null
                        ? selectedEvent.upstream_status
                        : 'None (blocked before upstream)'}
                    </strong>
                  </div>
                  <div className="gw-kv">
                    <small>Reason</small>
                    <strong>{selectedEvent.reason || '—'}</strong>
                  </div>
                  <div className="gw-kv">
                    <small>Input / Output tokens</small>
                    <strong className="gw-mono">
                      {selectedEvent.input_tokens == null && selectedEvent.output_tokens == null
                        ? 'Unavailable'
                        : `${fmtInt(selectedEvent.input_tokens)} / ${fmtInt(selectedEvent.output_tokens)}`}
                    </strong>
                  </div>
                  <div className="gw-kv">
                    <small>Estimated cost</small>
                    <strong>
                      {selectedEvent.cost_usd == null
                        ? 'Unavailable'
                        : fmtUsd(selectedEvent.cost_usd)}
                    </strong>
                  </div>
                </div>

                {selectedEvent.warnings?.length > 0 && (
                  <div className="gw-alert warn">
                    <div className="gw-alert-body">
                      <AlertTriangle size={15} />
                      <div>
                        <strong>Policy &amp; budget warnings</strong>
                        <ul style={{ margin: '5px 0 0', paddingLeft: 16 }}>
                          {selectedEvent.warnings.map((w, i) => (
                            <li key={i}>{w}</li>
                          ))}
                        </ul>
                      </div>
                    </div>
                  </div>
                )}

                <small className="gw-subtle">
                  Prompts, responses, raw keys, and authorization headers are never persisted or
                  displayed by the gateway.
                </small>
              </>
            )
          })()}
        </GwModal>
      )}

      {/* ==================== CONFIRM ROTATE / REVOKE ==================== */}
      {confirmClientAction && (
        <GwModal
          title={
            confirmClientAction.kind === 'rotate'
              ? `Rotate key "${confirmClientAction.name}"?`
              : `Revoke key "${confirmClientAction.name}"?`
          }
          subtitle={
            confirmClientAction.kind === 'rotate'
              ? 'Issues a new random secret immediately. The current key stops authenticating.'
              : 'Denies future requests from this key before the next admission.'
          }
          onClose={() => {
            if (!clientActionBusy) setConfirmClientAction(null)
          }}
        >
          <p style={{ margin: 0, fontSize: 13, color: 'var(--ink-2)' }}>
            {confirmClientAction.kind === 'rotate'
              ? 'Applications using the previous key will fail with 401 until updated with the new key shown in the next dialog.'
              : 'Revocation cannot be undone here. You can issue a new key later if access is needed again.'}
          </p>
          <div className="gw-footer-bar">
            <span />
            <div className="flex">
              <button
                type="button"
                disabled={clientActionBusy != null}
                onClick={() => setConfirmClientAction(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className={confirmClientAction.kind === 'revoke' ? 'gw-btn-danger' : 'primary'}
                disabled={clientActionBusy != null}
                onClick={() => void executeConfirmedClientAction()}
              >
                {clientActionBusy != null && <RefreshCw size={13} className="gw-spin" />}
                {confirmClientAction.kind === 'rotate' ? 'Rotate key' : 'Revoke key'}
              </button>
            </div>
          </div>
        </GwModal>
      )}

      {/* ==================== ONE-TIME SECRET REVEAL ==================== */}
      {secretReveal && (
        <GwModal
          title={secretReveal.title}
          subtitle={secretReveal.subtitle}
          onClose={() => setSecretReveal(null)}
        >
          <div className="gw-alert warn">
            <div className="gw-alert-body">
              <KeyRound size={15} />
              <span>
                Shown <b>once</b>. Only a verifier and short display prefix are stored on the
                gateway. Closing this dialog clears the key from memory.
              </span>
            </div>
          </div>

          <div className="gw-secret-box">
            <div className="flex" style={{ justifyContent: 'space-between' }}>
              <small>Client API key</small>
              <CopyBtn text={secretReveal.key} label="Copy key" notify={notify} />
            </div>
            <div className="gw-secret-value">{secretReveal.key}</div>
          </div>

          {secretReveal.baseUrl && (
            <div className="gw-launch-box">
              <div className="gw-launch-head">
                <span>OpenAI client settings (secret redacted)</span>
                <CopyBtn text={secretReveal.baseUrl} label="Copy base URL" notify={notify} />
              </div>
              <div className="gw-code-line">
                <code>{`base_url="${secretReveal.baseUrl}"  model="${secretReveal.routeHint || '<route-alias>'}"  api_key="<CLIENT_KEY>"`}</code>
              </div>
            </div>
          )}

          <div className="gw-footer-bar">
            <span className="gw-subtle">Never paste raw keys into tracked files or logs.</span>
            <button type="button" className="primary" onClick={() => setSecretReveal(null)}>
              I saved this key
            </button>
          </div>
        </GwModal>
      )}
    </div>
  )
}
