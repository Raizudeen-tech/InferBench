import { type ReactNode, useEffect, useState, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import {
  Activity,
  ArrowRight,
  ArrowUpRight,
  Bot,
  GitCompareArrows,
  LayoutDashboard,
  Menu,
  Moon,
  Network,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Server,
  Settings2,
  SlidersHorizontal,
  Square,
  Sun,
  Trash2,
  Upload,
  X,
  Coins,
} from 'lucide-react'
import {
  active,
  applyRecipe,
  dashboardSample,
  dashboardView,
  comparisonWarnings,
  api,
  date,
  imported,
  modes,
  num,
  stats,
  thinkingLabel,
  type Bootstrap,
  type Meta,
  type Plan,
  type Run,
  type Row,
} from './data'
import { Editor } from './editor'
import { AgentsPage } from './agents'
import { GatewayPage } from './gateway'
import { Results } from './results'
import { ComparisonBarChart, DetailsPanel, Panel, Table } from './charts'
import { InfoTip, Select } from './controls'
import { initTheme, useTheme, type ThemeMode } from './theme'
import './style.css'

initTheme()

const dashboard = 'Dashboard',
  editor = 'New benchmark',
  gatewayPage = 'Gateway',
  agentsPage = 'Agents',
  historyCompare = 'History & Compare',
  settings = 'Settings'

const nav = [
  [dashboard, LayoutDashboard],
  [gatewayPage, Network],
  [agentsPage, Bot],
  [historyCompare, GitCompareArrows],
] as const

const NAV_KEY = 'inferbench-compact-nav'
const offlineDefaults = (window as any).__DEFAULTS__ as Plan | undefined
const embedded = (window as any).__REPORT__
let snapshot: Run | undefined
let reportError = ''
if (embedded !== undefined) {
  try {
    snapshot = imported(
      embedded,
      offlineDefaults!,
      document.getElementById('report')?.textContent ?? undefined,
    )
  } catch (e) {
    reportError = e instanceof Error ? e.message : 'Could not open report'
  }
}
const reportRoute = (m?: Meta) => (m ? (m.shared ? 'agent-report/' : 'report/') + m.id : '')

async function completedReport(id: number): Promise<Run> {
  for (const wait of [0, 150, 500, 1000]) {
    if (wait) await new Promise((resolve) => window.setTimeout(resolve, wait))
    try {
      return await api('report/' + id)
    } catch {
      // Preserve last live snapshot when store is unavailable.
    }
  }
  throw new Error('The full report is unavailable. Showing the last live snapshot.')
}

function pctDelta(a?: number | null, b?: number | null): number | null {
  if (!a || b == null || !Number.isFinite(a) || !Number.isFinite(b)) return null
  return (100 * (b - a)) / a
}

function MiniTicks({ ok, total }: { ok: number | null; total: number | null }) {
  if (!total || total <= 0 || ok == null) return null
  const ratio = Math.max(0, Math.min(1, ok / total))
  const filled = Math.round(ratio * 8)
  const bad = ratio < 0.9
  return (
    <span className="mini-ticks" aria-hidden="true">
      {Array.from({ length: 8 }, (_, i) => (
        <i key={i} className={i < filled ? (bad ? 'on bad' : 'on') : ''} />
      ))}
    </span>
  )
}

// This fixture is only rendered in an empty workspace. Never persist it or send it to an endpoint.
function PreviewReport({
  defaults,
  notify,
  actions,
}: {
  defaults: Plan
  actions: ReactNode
  notify: (message: string) => void
}) {
  const [example] = useState(() => dashboardSample(defaults))
  return <Results actions={actions} run={example} offline={false} notify={notify} />
}

function Comparison({ saved, notify }: { saved: Meta[]; notify: (s: string) => void }) {
  const [a, chooseA] = useState(reportRoute(saved[1]))
  const [b, chooseB] = useState(reportRoute(saved[0]))
  const [runs, set] = useState<Run[]>([])

  useEffect(() => {
    let valid = true
    set([])
    if (a && b && a !== b)
      Promise.all([a, b].map((path) => api(path)))
        .then((rs) => {
          if (valid) set(rs)
        })
        .catch((e) => {
          if (valid) notify(e.message)
        })
    return () => {
      valid = false
    }
  }, [a, b])

  const options = Object.fromEntries(
    saved.map((v) => [
      reportRoute(v),
      (v.agent ? 'Agent' : 'Studio') +
        ' · ' +
        v.name +
        ' · ' +
        v.model +
        ' · ' +
        date(v.id) +
        ' · #' +
        v.id,
    ]),
  )

  const summary = runs.map((r) => {
    const s = stats(r.rows, r.plan)
    return {
      'Success %': s.r.length ? (100 * s.ok.length) / s.r.length : null,
      'Output tok/s': s.rate,
      'P50 prompt processing (tok/s)': s.prompt.p50,
      'P50 input / TTFT (tok/s)': s.inputRate.p50,
      'Target output per reply': r.plan.target_output ?? null,
      'Mean visible output': s.actual.mean,
      'Reached target %': s.reached == null ? null : (100 * s.reached) / s.actual.count,
      'Requests/s': s.rps,
      'P50 first byte (ms)': s.ttfb.p50,
      'P95 first byte (ms)': s.ttfb.p95,
      'P50 first visible token (ms)': s.ttft.p50,
      'P95 first visible token (ms)': s.ttft.p95,
      'P50 byte to text (ms)': s.byteToText.p50,
      'P95 latency (ms)': s.latency.p95,
      'P95 to last text (ms)': s.contentLatency.p95,
      'P50 stream tail (ms)': s.streamTail.p50,
      'P50 tok/s to last text': s.contentRate.p50,
      'P50 per token (ms)': s.tpot.p50,
      'P50 estimated per token (ms)': s.estimatedTpot.p50,
      'Good requests/s': s.good,
      'Cache read %': s.hit,
      'Recall %': r.plan.mode === 'retention' ? s.accuracy : null,
      'Graded accuracy %': s.gradedAccuracy,
      'Dropped arrivals': r.rows.filter((v) => v.phase === 'drop').length,
      'Energy per output token (J)': r.energy?.joules_per_token,
      'Total USD': s.cost == null ? null : s.cost + r.hourly,
    }
  })

  if (saved.length < 2)
    return (
      <Panel title="Compare two runs">
        <p>Complete at least two benchmarks to compare throughput, latency, cache, and cost.</p>
      </Panel>
    )

  const bothComplete =
    runs.length === 2 && runs.every((r) => ['completed', 'imported'].includes(r.state))
  const cards =
    summary.length === 2
      ? [
          {
            label: 'Throughput',
            unit: 'tok/s',
            base: summary[0]['Output tok/s'],
            cand: summary[1]['Output tok/s'],
            higherBetter: true,
          },
          {
            label: 'TTFT P50',
            unit: 'ms',
            base: summary[0]['P50 first visible token (ms)'],
            cand: summary[1]['P50 first visible token (ms)'],
            higherBetter: false,
          },
          {
            label: 'Latency P95',
            unit: 'ms',
            base: summary[0]['P95 latency (ms)'],
            cand: summary[1]['P95 latency (ms)'],
            higherBetter: false,
          },
          {
            label: 'Total cost',
            unit: 'USD',
            base: summary[0]['Total USD'],
            cand: summary[1]['Total USD'],
            higherBetter: false,
          },
        ]
      : []

  return (
    <>
      <Panel title="Select runs" info="Baseline uses green bars; Candidate uses violet bars.">
        <div className="grid">
          <label className="field">
            <span className="field-label">Baseline (green)</span>
            <Select value={a} options={options} set={chooseA} />
          </label>
          <label className="field">
            <span className="field-label">Candidate (violet)</span>
            <Select value={b} options={options} set={chooseB} />
          </label>
        </div>
        {a === b && <div className="warn">Choose two different runs to compare.</div>}
        {runs.length === 2 && (
          <small>
            {runs
              .map(
                (r) =>
                  r.plan.model +
                  ' · ' +
                  modes[r.plan.mode] +
                  ' · ' +
                  thinkingLabel(r.plan) +
                  ' · ' +
                  r.plan.lengths.join('/') +
                  ' tok · ' +
                  r.plan.levels.join('/') +
                  '×',
              )
              .join('  vs  ')}
          </small>
        )}
        {runs.length === 2 &&
          comparisonWarnings(runs[0], runs[1]).map((w) => (
            <div key={w} className="warn">
              {w}
            </div>
          ))}
      </Panel>

      {summary.length === 2 && (
        <>
          <div className="metrics-strip">
            {cards.map((c) => {
              const delta = bothComplete ? pctDelta(c.base, c.cand) : null
              const good = delta == null ? null : c.higherBetter ? delta >= 0 : delta <= 0
              return (
                <div className="metric-cell" key={c.label}>
                  <div className="metric-head">
                    <span className="inline-title">{c.label}</span>
                  </div>
                  <div className="delta-values">
                    <strong>
                      {num(c.cand, c.unit === 'USD' ? 4 : 1)}
                      {c.cand != null && c.unit !== 'USD' ? ' ' + c.unit : ''}
                    </strong>
                    <span className={'delta-pill ' + (good == null ? '' : good ? 'good' : 'bad')}>
                      {delta == null ? '—' : (delta >= 0 ? '+' : '') + num(delta, 1) + '%'}
                    </span>
                  </div>
                  <div className="metric-foot">
                    <small>Base: {num(c.base, c.unit === 'USD' ? 4 : 1)}</small>
                    <small>{c.higherBetter ? 'Higher better' : 'Lower better'}</small>
                  </div>
                </div>
              )
            })}
          </div>

          <div className="split">
            <Panel
              title="Latency comparison"
              info="Grouped bar chart comparing Baseline (green) vs Candidate (violet) with percentage deltas."
            >
              <ComparisonBarChart
                labels={['TTFB P50', 'TTFT P50', 'TTFT P95', 'Latency P95']}
                baseline={[
                  summary[0]['P50 first byte (ms)'],
                  summary[0]['P50 first visible token (ms)'],
                  summary[0]['P95 first visible token (ms)'],
                  summary[0]['P95 latency (ms)'],
                ]}
                candidate={[
                  summary[1]['P50 first byte (ms)'],
                  summary[1]['P50 first visible token (ms)'],
                  summary[1]['P95 first visible token (ms)'],
                  summary[1]['P95 latency (ms)'],
                ]}
                unit="ms"
                showDeltas={bothComplete}
                title="latency-comparison"
              />
            </Panel>
            <Panel
              title="Throughput & efficiency"
              info="Output tokens per second, requests per second, and cache read share comparison."
            >
              <ComparisonBarChart
                labels={['Output tok/s', 'Req/s', 'Good req/s', 'Cache read %']}
                baseline={[
                  summary[0]['Output tok/s'],
                  summary[0]['Requests/s'],
                  summary[0]['Good requests/s'],
                  summary[0]['Cache read %'],
                ]}
                candidate={[
                  summary[1]['Output tok/s'],
                  summary[1]['Requests/s'],
                  summary[1]['Good requests/s'],
                  summary[1]['Cache read %'],
                ]}
                showDeltas={bothComplete}
                title="throughput-comparison"
              />
            </Panel>
          </div>

          <DetailsPanel title="Detailed metric comparison" summaryLabel="View details">
            <Table
              heads={['Metric', 'Baseline', 'Candidate', 'Change']}
              rows={Object.keys(summary[0]).map((k) => {
                const [x, y] = summary.map((r: Row) => r[k])
                const d = bothComplete ? pctDelta(x, y) : null
                return [
                  k,
                  num(x, 5),
                  num(y, 5),
                  d == null ? '—' : (d >= 0 ? '+' : '') + num(d, 2) + '%',
                ]
              })}
            />
          </DetailsPanel>

          {runs.some((run) => run.experiment?.groups.some((group) => group.trials.length > 1)) && (
            <DetailsPanel title="Repeated trials" summaryLabel="View details">
              <Table
                heads={[
                  'Run',
                  'Input target',
                  'Concurrency',
                  'Trials',
                  'Mean req/s',
                  '95% interval',
                  'Qualified',
                ]}
                rows={runs.flatMap((run, i) =>
                  (run.experiment?.groups ?? []).map((group) => {
                    const rate = group.request_rate
                    return [
                      i ? 'Candidate' : 'Baseline',
                      num(group.target),
                      group.concurrency,
                      group.trials.length,
                      num(rate.mean, 3),
                      rate.low == null ? '—' : num(rate.low, 3) + ' – ' + num(rate.high, 3),
                      group.qualified ? 'Yes' : 'No',
                    ]
                  }),
                )}
              />
            </DetailsPanel>
          )}
        </>
      )}
    </>
  )
}

function App() {
  const { mode: themeMode, resolved: theme, setTheme, toggle: toggleTheme } = useTheme()
  const [boot, update] = useState<Bootstrap | null>(null)
  const [p, set] = useState<Plan | null>(null)
  const [step, selectStep] = useState(0)
  const [page, view] = useState<string>(dashboard)
  const [hcTab, setHcTab] = useState<'history' | 'compare'>('history')
  const [sourceFilter, setSourceFilter] = useState<'all' | 'studio' | 'agent'>('all')
  const [current, change] = useState<Run | null>(null)
  const [startingId, setStartingId] = useState<number | null>(null)
  const [selected, inspect] = useState<Run | null>(snapshot || null)
  const [online, connected] = useState(false)
  const [msg, notify] = useState('')
  const [open, toggle] = useState(false)
  const [collapsed, setCollapsed] = useState(() => {
    try {
      return localStorage.getItem(NAV_KEY) === '1'
    } catch {
      return false
    }
  })
  const [filter, search] = useState('')
  const [agentRuns, agents] = useState<Meta[]>([])
  const [refresh, refreshHistory] = useState(0)
  const [historyError, warnHistory] = useState('')
  const [historyBusy, loadingHistory] = useState(false)

  const toggleCollapsed = () => {
    setCollapsed((prev) => {
      const next = !prev
      try {
        localStorage.setItem(NAV_KEY, next ? '1' : '0')
      } catch {
        // ignore
      }
      return next
    })
  }

  useEffect(() => {
    if (snapshot) return
    if (![dashboard, agentsPage, historyCompare].includes(page)) return
    let valid = true
    loadingHistory(true)
    warnHistory('')
    let timer: number | undefined
    const read = async (poll = false) => {
      const [local, shared] = await Promise.allSettled([
        poll ? Promise.resolve(null) : api('bootstrap'),
        api('agent-history', {}),
      ])
      if (!valid) return
      if (local.status === 'fulfilled' && local.value) update(local.value)
      else if (page === historyCompare) warnHistory('Could not refresh Studio history.')
      if (shared.status === 'fulfilled') {
        if (poll) warnHistory('')
        agents(
          shared.value.runs.map((v: Meta) => ({
            ...v,
            name: v.name || 'Agent run',
            model: v.model || '—',
            agent: true,
            shared: true,
          })),
        )
      } else if (page === historyCompare || page === agentsPage)
        warnHistory('Agent history is unavailable. Check INFERBENCH_HOME and local storage.')
      loadingHistory(false)
      if (page === dashboard || page === agentsPage)
        timer = window.setTimeout(() => void read(true), 3000)
    }
    void read()
    return () => {
      window.clearTimeout(timer)
      valid = false
    }
  }, [page, refresh])

  const last = useRef<Run | null>(null)
  const handle = (e: Error) => notify(e.message)

  async function reload() {
    const b = (await api('bootstrap')) as Bootstrap
    update(b)
    set((prev) => prev || b.defaults)
    return b
  }

  useEffect(() => {
    if (snapshot) return
    reload()
      .then(async (b) => {
        if (b.history.length) {
          const r = await api('report/' + b.history[0].id)
          if (!last.current) inspect((prev) => prev || r)
        }
      })
      .catch(handle)
    const es = new EventSource('/api/events')
    es.onopen = () => connected(true)
    es.onerror = () => connected(false)
    es.onmessage = (e) => {
      const patch = JSON.parse(e.data)
      if (!patch) {
        if (last.current) {
          last.current = null
          change(null)
        }
        return
      }
      const prev = last.current
      if (
        !patch.plan &&
        prev &&
        prev.state === patch.state &&
        !active(prev) &&
        prev.detail === patch.detail
      )
        return
      const r = patch.plan
        ? patch
        : {
            ...prev,
            ...patch,
            rows: prev!.rows.concat(patch.rows),
            samples: prev!.samples.concat(patch.samples),
          }
      last.current = r
      change(r)
      if (patch.plan) {
        setStartingId(null)
        if (prev?.id !== r.id) inspect(null)
      }
      if (!active(r)) {
        const done = r.experiment ? Promise.resolve(r) : completedReport(r.id)
        done
          .then((saved) => {
            if (last.current !== r) return
            last.current = saved
            change(saved)
          })
          .catch(handle)
          .finally(() => reload().catch(handle))
      }
    }
    return () => es.close()
  }, [])

  useEffect(() => {
    if (msg) {
      const t = setTimeout(() => notify(''), 4800)
      return () => clearTimeout(t)
    }
  }, [msg])

  const go = (to: string) => {
    toggle(false)
    view(to)
    if (to === editor) selectStep(0)
    window.scrollTo(0, 0)
  }
  const config = (plan: Plan, i = 0) => {
    set(plan)
    toggle(false)
    view(editor)
    selectStep(i)
    window.scrollTo(0, 0)
  }

  const { run, starting, monitoring } = dashboardView(current, selected, startingId)
  const busy = starting || active(current)
  const showDashboard = () => {
    if (busy) inspect(null)
    go(dashboard)
  }
  const openReport = (defaults: Plan) => (
    <label
      className="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          e.currentTarget.querySelector('input')?.click()
        }
      }}
    >
      <Upload size={14} /> Open JSON
      <input
        type="file"
        hidden
        accept=".json"
        onChange={async (event) => {
          const file = event.target.files?.[0]
          event.target.value = ''
          if (!file) return
          try {
            const raw = await file.text()
            inspect(imported(JSON.parse(raw), defaults, raw))
            go(dashboard)
          } catch (e) {
            notify(e instanceof Error ? e.message : 'Could not open report')
          }
        }}
      />
    </label>
  )

  const actions = !snapshot && (
    <div className="flex workspace-actions">
      {page === dashboard && boot && openReport(boot.defaults)}
      <button className="primary" onClick={() => go(editor)}>
        <Plus size={16} /> New benchmark
      </button>
    </div>
  )
  const activeAgents = agentRuns.filter(active)
  const anyActive = busy || activeAgents.length > 0

  if (!snapshot && (!boot || !p))
    return <div className="loading">{msg || 'Connecting to InferBench…'}</div>

  const agentIds = new Set(agentRuns.filter((m) => m.report_available).map((m) => m.id))
  const allRuns = [
    ...agentRuns,
    ...(boot?.history || []).filter((m) => !m.agent || !agentIds.has(m.id)),
  ].sort((a, b) => b.id - a.id)
  const recent = allRuns.filter((r) => !active(r))
  const saved = allRuns.filter((m) => m.report_available !== false)

  const pick = async (m: Meta) => {
    inspect(await api(reportRoute(m)))
    go(dashboard)
  }
  const control = async (action: string) => {
    if (
      action === 'stop' &&
      !confirm('Stop dispatch and cancel active requests? The provider may still bill them.')
    )
      return
    await api('control', { id: current?.id, action })
  }
  const controlAgentRun = async (id: number, action: 'pause' | 'resume' | 'stop') => {
    if (
      action === 'stop' &&
      !confirm('Stop this agent run? The provider may still bill active requests.')
    )
      return
    try {
      await api('agent-control', { id, action })
      notify('Sent ' + action + ' to agent run #' + id)
      refreshHistory((n) => n + 1)
    } catch (e: unknown) {
      notify(e instanceof Error ? e.message : 'Control failed')
    }
  }

  return (
    <div className={'app ' + (open ? 'open ' : '') + (collapsed ? 'collapsed' : '')}>
      {open && <div className="shade" onClick={() => toggle(false)} />}
      <main>
        <header className="mast">
          {!snapshot && (
            <button
              type="button"
              className="mobile icon-btn"
              aria-label="Toggle navigation"
              aria-expanded={open}
              onClick={() => toggle(!open)}
            >
              {open ? <X /> : <Menu />}
            </button>
          )}
          <button className="wordmark" onClick={showDashboard} aria-label="InferBench dashboard">
            <svg viewBox="0 0 34 30" width="32" height="28" aria-hidden="true" fill="currentColor">
              <path d="M0 22 9 6h7L7 22zm10 5L24 2h7L17 27zm12-4 7-12h5l-7 12z" />
            </svg>
            InferBench
          </button>
          {!snapshot && (
            <nav aria-label="Primary navigation">
              {nav.map(([name, Icon]) => (
                <button
                  key={name}
                  title={name}
                  aria-label={name}
                  aria-current={page === name ? 'page' : undefined}
                  onClick={name === dashboard ? showDashboard : () => go(name)}
                >
                  <Icon size={16} />
                  <span>{name === historyCompare ? 'History' : name}</span>
                  {name === dashboard && anyActive && <i className="dot running" />}
                </button>
              ))}
            </nav>
          )}
          <div className="topright">
            {!anyActive && (
              <span
                className="connection"
                title={snapshot ? 'Read only' : 'InferBench v' + boot!.version}
              >
                <i className={'dot ' + (online ? '' : 'off')} />
                {snapshot ? 'Offline report' : online ? 'Connected' : 'Reconnecting'}
              </span>
            )}
            {!snapshot && anyActive && (
              <button
                type="button"
                className="live-pill"
                aria-label="Show active runs on Dashboard"
                onClick={showDashboard}
              >
                <i className="dot running" />
                {busy
                  ? monitoring
                    ? 'Run active'
                    : 'View active run'
                  : activeAgents.length +
                    (activeAgents.length === 1 ? ' active agent' : ' active agents')}
              </button>
            )}
            <button
              type="button"
              className="icon-btn"
              aria-label={'Switch to ' + (theme === 'dark' ? 'light' : 'dark') + ' theme'}
              title={'Switch to ' + (theme === 'dark' ? 'light' : 'dark') + ' theme'}
              onClick={toggleTheme}
            >
              {theme === 'dark' ? <Sun size={15} /> : <Moon size={15} />}
            </button>
            {!snapshot && (
              <button
                type="button"
                className="icon-btn"
                title="Settings"
                aria-label="Settings"
                onClick={() => go(settings)}
              >
                <Settings2 size={15} />
              </button>
            )}
            {snapshot && offlineDefaults && openReport(offlineDefaults)}
          </div>
        </header>

        <div className="content workspace">
          {msg && (
            <div role="status" className="toast">
              {msg}
              <button type="button" aria-label="Dismiss notification" onClick={() => notify('')}>
                <X size={15} />
              </button>
            </div>
          )}

          {!snapshot &&
            page !== editor &&
            (page !== dashboard || (!run && !starting && !!allRuns.length)) && (
              <div className="runbar">
                <h1 className="page-heading">{page}</h1>
                {actions}
              </div>
            )}
          {page === editor && <h1 className="page-heading">{editor}</h1>}
          {page === dashboard && !run && !starting && boot && !allRuns.length && (
            <>
              <section className="card pad setup-top">
                <div>
                  <h2>Benchmark a deployed model</h2>
                  <p>Enter an API endpoint, choose a model and review the limits before sending traffic.</p>
                </div>
                <div className="flex">
                  <button className="primary" onClick={() => config(applyRecipe(boot.defaults, boot.recipes.smoke))}>
                    Quick chat · 1 request <ArrowRight size={14} />
                  </button>
                  <button onClick={() => config(applyRecipe(boot.defaults, boot.recipes.automatic))}>
                    Auto capacity
                  </button>
                </div>
              </section>
              <PreviewReport actions={actions} defaults={boot.defaults} notify={notify} />
            </>
          )}

          {page === dashboard && starting && !selected && (
            <div className="card pad" role="status">
              Waiting for the first update from benchmark #{startingId}...
            </div>
          )}
          {page === dashboard && activeAgents.length > 0 && (
            <Panel
              title="Active agent runs"
              info="These benchmarks run in separate local workers. Open a live view for detailed metrics."
            >
              <Table
                heads={['Run', 'Model', 'Status', 'OK / Total', 'Duration', 'Controls']}
                rows={activeAgents.map((r) => [
                  <b>{r.name}</b>,
                  r.model,
                  <span className={'badge ' + r.state}>{r.state}</span>,
                  r.total == null ? '—' : r.ok + ' / ' + r.total,
                  r.elapsed == null ? '—' : num(r.elapsed) + 's',
                  <div className="flex" style={{ justifyContent: 'flex-end' }}>
                    {r.dashboard_url && (
                      <a className="button" href={r.dashboard_url} target="_blank" rel="noreferrer">
                        Live view <ArrowUpRight size={13} />
                      </a>
                    )}
                    {['running', 'paused'].includes(r.state) && (
                      <button
                        type="button"
                        onClick={() =>
                          controlAgentRun(r.id, r.state === 'paused' ? 'resume' : 'pause')
                        }
                      >
                        {r.state === 'paused' ? <Play size={13} /> : <Pause size={13} />}
                        {r.state === 'paused' ? 'Resume' : 'Pause'}
                      </button>
                    )}
                    <button
                      type="button"
                      className="danger"
                      onClick={() => controlAgentRun(r.id, 'stop')}
                    >
                      <Square size={13} /> Stop
                    </button>
                  </div>,
                ])}
              />
            </Panel>
          )}

          {/* Dashboard Results */}
          {page === dashboard && run && (
            <Results
              actions={monitoring ? undefined : actions}
              key={run.id + '-dash'}
              run={run}
              offline={!!snapshot}
              notify={notify}
              control={monitoring ? (a) => control(a).catch(handle) : undefined}
              reuse={
                boot
                  ? () =>
                      config({
                        ...boot.defaults,
                        ...run.plan,
                        hooks: undefined,
                        routes: undefined,
                        target_output: run.plan.target_output ?? null,
                        key: '',
                      })
                  : undefined
              }
            />
          )}
          {page === dashboard && !snapshot && recent.length > 0 && (
            <Panel
              title="Recent runs"
              action={
                <button
                  type="button"
                  className="link"
                  onClick={() => {
                    setHcTab('history')
                    go(historyCompare)
                  }}
                >
                  View all <ArrowRight size={13} />
                </button>
              }
            >
              <Table
                heads={['Run', 'Model', 'Source', 'OK / Total', 'Duration', 'Status', 'Started']}
                rows={recent.slice(0, 6).map((m) => [
                  <button
                    type="button"
                    className="link"
                    onClick={() =>
                      m.report_available === false ? go(agentsPage) : pick(m).catch(handle)
                    }
                  >
                    {m.name} <ArrowUpRight size={13} />
                  </button>,
                  m.model,
                  <span className="source-label">{m.agent ? 'Agent' : 'Studio'}</span>,
                  m.total == null ? (
                    '—'
                  ) : (
                    <span>
                      {m.ok} / {m.total}
                      <MiniTicks ok={m.ok} total={m.total} />
                    </span>
                  ),
                  m.elapsed == null ? '—' : num(m.elapsed) + 's',
                  <span className={'badge ' + m.state}>{m.state}</span>,
                  date(m.id),
                ])}
              />
            </Panel>
          )}

          {boot && p && (
            <>
              {/* Guided Manual Benchmark Setup */}
              {page === editor && (
                <Editor
                  p={p}
                  set={set}
                  initial={step}
                  go={go}
                  boot={boot}
                  reload={async () => {
                    await reload()
                  }}
                  notify={notify}
                  busy={busy}
                  onStart={(id) => {
                    setStartingId(last.current?.id === id ? null : id)
                    set((draft) => draft && { ...draft, hooks: undefined, routes: undefined })
                    inspect(null)
                    go(dashboard)
                  }}
                />
              )}

              {page === gatewayPage && (
                <GatewayPage
                  notify={notify}
                  benchmark={(alias, baseUrl, key, protocol) => {
                    const draft = applyRecipe(boot.defaults, boot.recipes.smoke)
                    config(
                      {
                        ...draft,
                        name: 'Gateway / ' + alias,
                        base_url: baseUrl,
                        model: alias,
                        key,
                        provider:
                          protocol === 'embeddings'
                            ? 'Embeddings'
                            : protocol === 'responses'
                              ? 'Responses'
                              : 'OpenAI compatible',
                        stream: protocol !== 'embeddings',
                        logprobs: false,
                        monitor: false,
                        target_output: null,
                      },
                      3,
                    )
                  }}
                />
              )}

              {/* Optional Agents Wizard */}
              {page === agentsPage && (
                <AgentsPage
                  agentRuns={agentRuns}
                  refreshRuns={() => refreshHistory((n) => n + 1)}
                  openRun={(m) => pick(m).catch(handle)}
                  notify={notify}
                />
              )}

              {/* History & Compare */}
              {page === historyCompare && (
                <>
                  <div className="history-actions flex">
                    <div className="segmented" role="tablist" aria-label="History and compare mode">
                      <button
                        type="button"
                        role="tab"
                        aria-selected={hcTab === 'history'}
                        className={hcTab === 'history' ? 'active' : ''}
                        onClick={() => setHcTab('history')}
                      >
                        History ({allRuns.length})
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={hcTab === 'compare'}
                        className={hcTab === 'compare' ? 'active' : ''}
                        onClick={() => setHcTab('compare')}
                      >
                        Compare
                      </button>
                    </div>
                    <div className="flex">
                      {openReport(boot.defaults)}
                      <button
                        type="button"
                        disabled={historyBusy}
                        onClick={() => refreshHistory((n) => n + 1)}
                      >
                        <RefreshCw size={14} /> {historyBusy ? 'Refreshing…' : 'Refresh'}
                      </button>
                    </div>
                  </div>
                  {historyError && (
                    <div className="warn" role="alert">
                      {historyError}
                    </div>
                  )}

                  {hcTab === 'history' ? (
                    <Panel
                      title="Saved runs"
                      info="Includes Studio runs and up to 100 recent agent runs from INFERBENCH_HOME. Agent reports are read-only here."
                      action={
                        <div className="flex">
                          <div className="segmented" role="group" aria-label="Source filter">
                            {(['all', 'studio', 'agent'] as const).map((src) => (
                              <button
                                key={src}
                                type="button"
                                className={sourceFilter === src ? 'active' : ''}
                                onClick={() => setSourceFilter(src)}
                              >
                                {src === 'all' ? 'All' : src === 'studio' ? 'Studio' : 'Agent'}
                              </button>
                            ))}
                          </div>
                          <input
                            className="search"
                            type="search"
                            placeholder="Filter name or model"
                            value={filter}
                            onChange={(e) => search(e.target.value)}
                          />
                        </div>
                      }
                    >
                      <Table
                        heads={[
                          'Name',
                          'Source',
                          'Model',
                          'Scenario',
                          'Status',
                          'OK / Total',
                          'Duration',
                          'Started',
                          '',
                        ]}
                        rows={allRuns
                          .filter((h) =>
                            sourceFilter === 'all'
                              ? true
                              : sourceFilter === 'agent'
                                ? !!h.agent
                                : !h.agent,
                          )
                          .filter((h) =>
                            (h.name + ' ' + h.model + (h.agent ? ' agent' : ' studio'))
                              .toLowerCase()
                              .includes(filter.toLowerCase()),
                          )
                          .map((h) => [
                            h.report_available === false ? (
                              h.dashboard_url ? (
                                <a href={h.dashboard_url} target="_blank" rel="noreferrer">
                                  Open live <ArrowUpRight size={13} />
                                </a>
                              ) : (
                                <span title={h.detail}>No report · #{h.id}</span>
                              )
                            ) : (
                              <button className="link" onClick={() => pick(h).catch(handle)}>
                                {h.name} <ArrowUpRight size={13} />
                              </button>
                            ),
                            <span className="source-label">{h.agent ? 'Agent' : 'Studio'}</span>,
                            h.model,
                            modes[h.mode] || '—',
                            <span className={'badge ' + h.state}>{h.state}</span>,
                            h.total == null ? '—' : h.ok + ' / ' + h.total,
                            h.elapsed == null ? '—' : num(h.elapsed) + 's',
                            date(h.id),
                            h.agent ? (
                              '—'
                            ) : (
                              <button
                                type="button"
                                aria-label="Remove run"
                                onClick={async () => {
                                  if (confirm('Delete ' + h.name + ' from history?'))
                                    try {
                                      await api('remove', { id: h.id })
                                      if (selected?.id === h.id) inspect(null)
                                      await reload()
                                    } catch (e: any) {
                                      notify(e.message)
                                    }
                                }}
                              >
                                <Trash2 size={14} />
                              </button>
                            ),
                          ])}
                      />
                    </Panel>
                  ) : (
                    !historyBusy && (
                      <Comparison
                        key={saved.map(reportRoute).join(',')}
                        saved={saved}
                        notify={notify}
                      />
                    )
                  )}
                </>
              )}

              {/* Settings */}
              {page === settings && (
                <>
                  <Panel
                    title="Appearance"
                    info="Theme preference is stored locally in your browser."
                  >
                    <div className="pair">
                      <small>Color theme</small>
                      <div className="segmented" role="group" aria-label="Theme mode">
                        {(['light', 'dark', 'system'] as ThemeMode[]).map((m) => (
                          <button
                            key={m}
                            type="button"
                            className={themeMode === m ? 'active' : ''}
                            onClick={() => setTheme(m)}
                          >
                            {m === 'light' ? 'Light' : m === 'dark' ? 'Dark' : 'System'}
                          </button>
                        ))}
                      </div>
                    </div>
                    <div className="pair">
                      <small>Navigation</small>
                      <button type="button" onClick={toggleCollapsed}>
                        {collapsed ? 'Show labels' : 'Icons only'}
                      </button>
                    </div>
                  </Panel>

                  <Panel
                    title="Workspace defaults"
                    info="Jump straight to editing your active manual benchmark draft."
                  >
                    <div className="pair">
                      <small>Inference endpoint</small>
                      <b>{p.base_url}</b>
                    </div>
                    <div className="pair">
                      <small>Model</small>
                      <b>{p.model || 'Not set'}</b>
                    </div>
                    <div className="pair">
                      <small>Pricing</small>
                      <b>{p.prices.enabled ? p.prices.name : 'Off'}</b>
                    </div>
                    <div className="pair">
                      <small>Host telemetry</small>
                      <b>{p.monitor ? 'Enabled' : 'Off'}</b>
                    </div>
                    <div className="flex actions" style={{ marginTop: 14 }}>
                      <button type="button" onClick={() => config(p, 0)}>
                        <Server size={14} /> Connection &amp; model
                      </button>
                      <button type="button" onClick={() => config(p, 2)}>
                        <SlidersHorizontal size={14} /> Limits &amp; telemetry
                      </button>
                      <button type="button" onClick={() => config(p, 2)}>
                        <Coins size={14} /> Pricing profiles
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          set(boot.defaults)
                          notify('Draft reset')
                        }}
                      >
                        Reset draft
                      </button>
                    </div>
                  </Panel>

                  <DetailsPanel
                    title="Local storage & privacy"
                    summaryLabel="View details"
                    info="Everything stays local on this machine."
                  >
                    <p>
                      History and presets are stored in local SQLite. API keys remain in memory
                      only. Saved replies are included in local history and HTML/JSON exports.
                      Uploaded tokenizers remain on this machine.
                    </p>
                  </DetailsPanel>
                </>
              )}
            </>
          )}
        </div>
      </main>
    </div>
  )
}

function RunLink({ id }: { id: number }) {
  const { resolved: theme, toggle: toggleTheme } = useTheme()
  const [run, setRun] = useState<Run | null>(null)
  const [message, notify] = useState('')
  useEffect(() => {
    if (!Number.isSafeInteger(id) || id <= 0) {
      notify('Invalid run ID')
      return
    }
    const stream = new EventSource('/api/events')
    stream.onerror = () => notify('Reconnecting to InferBench…')
    stream.onopen = () => notify('')
    stream.onmessage = (event) => {
      const patch = JSON.parse(event.data)
      if (patch?.id !== id) {
        stream.close()
        api('report/' + id)
          .then(setRun)
          .catch((e) => notify(e.message))
        return
      }
      setRun((prev) =>
        patch.plan || !prev
          ? patch
          : {
              ...prev,
              ...patch,
              rows: prev.rows.concat(patch.rows),
              samples: prev.samples.concat(patch.samples),
            },
      )
      if (!active(patch)) {
        stream.close()
        if (!patch.experiment)
          completedReport(id)
            .then(setRun)
            .catch((e) => notify(e.message))
      }
    }
    return () => stream.close()
  }, [id])
  return (
    <>
      <header>
        <div className="logo">
          <Activity />
        </div>
        <div className="header-title">
          <h1>InferBench</h1>
          <span className="header-sub">· Run {id}</span>
        </div>
        <div className="topright">
          {run && <span className={'badge ' + run.state}>{run.state}</span>}
          <button
            type="button"
            className="icon-btn"
            aria-label={'Switch to ' + (theme === 'dark' ? 'light' : 'dark') + ' theme'}
            title={'Switch to ' + (theme === 'dark' ? 'light' : 'dark') + ' theme'}
            onClick={toggleTheme}
          >
            {theme === 'dark' ? <Sun size={15} /> : <Moon size={15} />}
          </button>
        </div>
      </header>
      <div className="content">
        {message && (
          <div role="status" className="warn">
            {message}
          </div>
        )}
        {run ? (
          <Results
            run={run}
            offline={false}
            notify={notify}
            control={(action) => {
              if (action !== 'stop' || confirm('Stop dispatch and cancel active requests?'))
                api('control', { id, action }).catch((e) => notify(e.message))
            }}
          />
        ) : (
          !message && <div className="loading">Connecting to InferBench…</div>
        )}
      </div>
    </>
  )
}

const linkedId = new URLSearchParams(window.location.search).get('run')
createRoot(document.getElementById('root')!).render(
  reportError ? (
    <div className="loading" role="alert">
      {reportError}
    </div>
  ) : !snapshot && linkedId !== null ? (
    <RunLink id={Number(linkedId)} />
  ) : (
    <App />
  ),
)
