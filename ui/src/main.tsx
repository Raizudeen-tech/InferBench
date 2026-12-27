import { useEffect, useMemo, useState, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import {
  Activity,
  ArrowRight,
  ChartNoAxesCombined,
  ChevronRight,
  Coins,
  Database,
  FileClock,
  FlaskConical,
  GitCompareArrows,
  LayoutDashboard,
  Layers3,
  Menu,
  Plus,
  Radio,
  Settings2,
  SlidersHorizontal,
  Trash2,
  Upload,
  X,
  ArrowUpRight,
  Server,
  RefreshCw,
} from 'lucide-react'
import {
  active,
  applyRecipe,
  comparisonWarnings,
  api,
  date,
  demo,
  descriptions,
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
import { Editor, recipe, cacheModes, contexts, Select } from './editor'
import { Panel, Results, Table, Chart } from './results'
import './style.css'
const overview = 'Overview',
  editor = 'New benchmark',
  live = 'Live monitor',
  history = 'History',
  compare = 'Compare',
  cost = 'Cost analysis',
  settings = 'Settings'
const nav = [
  [overview, LayoutDashboard],
  [editor, Plus],
  [live, Radio],
  ['Context lab', Layers3],
  ['Cache lab', Database],
  [cost, Coins],
  [compare, GitCompareArrows],
  [history, FileClock],
  [settings, Settings2],
] as const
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

// A terminal live patch can arrive before the transaction containing the
// completed trial summaries and energy estimates is visible to the browser.
async function completedReport(id: number): Promise<Run> {
  for (const wait of [0, 150, 500, 1000]) {
    if (wait) await new Promise((resolve) => window.setTimeout(resolve, wait))
    try {
      return await api('report/' + id)
    } catch {
      // Preserve the last live snapshot when the store is unavailable.
    }
  }
  throw new Error('The full report is unavailable. Showing the last live snapshot.')
}

function Comparison({ saved, notify }: { saved: Meta[]; notify: (s: string) => void }) {
  const [a, chooseA] = useState(reportRoute(saved[1])),
    [b, chooseB] = useState(reportRoute(saved[0]))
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
  const rows = runs.map((r) => {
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
      'P50 tok/s to last text per request': s.contentRate.p50,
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
        <p>Complete at least two runs to compare throughput, latency, cache use and total cost.</p>
      </Panel>
    )
  return (
    <>
      <Panel title="Choose saved runs">
        <div className="grid">
          <label className="field">
            Baseline
            <Select value={a} options={options} set={chooseA} />
          </label>
          <label className="field">
            Candidate
            <Select value={b} options={options} set={chooseB} />
          </label>
        </div>
        {a === b && <div className="warn">Choose two different runs to compare.</div>}
        {runs.length === 2 && (
          <p>
            {runs
              .map(
                (r) =>
                  r.plan.model +
                  ' · ' +
                  modes[r.plan.mode] +
                  ' · Thinking ' +
                  thinkingLabel(r.plan) +
                  ' · ' +
                  r.plan.lengths.join('/') +
                  ' tokens · ' +
                  r.plan.levels.join('/') +
                  '×',
              )
              .join('  vs  ')}
          </p>
        )}
        {runs.length === 2 &&
          comparisonWarnings(runs[0], runs[1]).map((w) => (
            <div key={w} className="warn">
              {w}
            </div>
          ))}
      </Panel>
      {rows.length === 2 && (
        <>
          <Panel title="Latency comparison">
            <Chart
              height={198}
              labels={['First byte P50', 'First visible P50', 'First visible P95', 'Latency P95']}
              series={rows.map((v, i) => ({
                name: i ? 'Candidate' : 'Baseline',
                bar: true,
                data: [
                  v['P50 first byte (ms)'],
                  v['P50 first visible token (ms)'],
                  v['P95 first visible token (ms)'],
                  v['P95 latency (ms)'],
                ],
              }))}
              unit="ms"
            />
          </Panel>
          <Panel title="Change from baseline">
            <Table
              heads={['Metric', 'Baseline', 'Candidate', 'Change']}
              rows={Object.keys(rows[0]).map((k) => {
                const [x, y] = rows.map((r: Row) => r[k])
                return [
                  k,
                  num(x, 5),
                  num(y, 5),
                  x && y != null && runs.every((r) => ['completed', 'imported'].includes(r.state))
                    ? num((100 * (y - x)) / x, 2) + '%'
                    : '—',
                ]
              })}
            />
          </Panel>
          {runs.some((run) => run.experiment?.groups.some((group) => group.trials.length > 1)) && (
            <Panel
              title="Repeated trials"
              subtitle="Requests per second by workload, excluding cooldowns"
            >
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
            </Panel>
          )}
        </>
      )}
    </>
  )
}
function App() {
  const [boot, update] = useState<Bootstrap | null>(null)
  const [p, set] = useState<Plan | null>(null),
    [tab, select] = useState(0),
    [page, view] = useState(overview)
  const [current, change] = useState<Run | null>(null),
    [selected, inspect] = useState<Run | null>(snapshot || null)
  const [online, connected] = useState(false),
    [msg, notify] = useState(''),
    [open, toggle] = useState(false)
  const [filter, search] = useState('')
  const [agentRuns, agents] = useState<Meta[]>([])
  const [refresh, refreshHistory] = useState(0)
  const [historyError, warnHistory] = useState('')
  const [historyBusy, loadingHistory] = useState(false)
  useEffect(() => {
    if (snapshot || (page !== history && page !== compare)) return
    let valid = true
    loadingHistory(true)
    warnHistory('')
    const read = async () => {
      const [local, shared] = await Promise.allSettled([api('bootstrap'), api('agent-history', {})])
      if (!valid) return
      if (local.status === 'fulfilled') update(local.value)
      else warnHistory('Could not refresh Studio history.')
      if (shared.status === 'fulfilled') {
        agents(
          shared.value.runs.map((v: Meta) => ({
            ...v,
            name: v.name || 'Agent run',
            model: v.model || '—',
            agent: true,
            shared: true,
          })),
        )
      } else warnHistory('Agent history is unavailable. Check INFERBENCH_HOME and local storage.')
      loadingHistory(false)
    }
    void read()
    return () => {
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
      if (!active(r)) {
        inspect(r)
        const done = r.experiment ? Promise.resolve(r) : completedReport(r.id)
        done
          .then((saved) => {
            if (last.current !== r) return
            last.current = saved
            change(saved)
            inspect((view) => (view === r ? saved : view))
          })
          .catch(handle)
          .finally(() => reload().catch(handle))
      } else if (!active(prev)) inspect(null)
    }
    return () => es.close()
  }, [])
  useEffect(() => {
    if (msg) {
      const t = setTimeout(() => notify(''), 5200)
      return () => clearTimeout(t)
    }
  }, [msg])
  const sample = useMemo(() => (boot ? demo(boot.defaults) : null), [boot])
  const go = (to: string) => {
    toggle(false)
    view(to)
    if (to === editor) select(0)
    window.scrollTo(0, 0)
  }
  const config = (plan: Plan, i = 0) => {
    set(plan)
    go(editor)
    select(i)
  }
  const run = page === live ? current : selected || current || sample
  const openReport = (defaults: Plan) => (
    <label className="button">
      <Upload /> Open JSON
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
            go(overview)
          } catch (e) {
            notify(e instanceof Error ? e.message : 'Could not open report')
          }
        }}
      />
    </label>
  )
  const busy = active(current)
  if (!snapshot && (!boot || !p))
    return <div className="loading">{msg || 'Connecting to InferBench…'}</div>
  const agentIds = new Set(agentRuns.filter((m) => m.report_available).map((m) => m.id))
  const allRuns = [
    ...agentRuns,
    ...(boot?.history || []).filter((m) => !m.agent || !agentIds.has(m.id)),
  ].sort((a, b) => b.id - a.id)
  const saved = allRuns.filter((m) => m.report_available !== false)
  const pick = async (m: Meta) => {
    inspect(await api(reportRoute(m)))
    go(overview)
  }
  const control = async (action: string) => {
    if (
      action === 'stop' &&
      !confirm('Stop dispatch and cancel active requests? The provider may still bill them.')
    )
      return
    await api('control', { id: current?.id, action })
  }
  return (
    <div className={'app ' + (open ? 'open' : '')}>
      {open && <div className="shade" onClick={() => toggle(false)} />}
      <aside className="rail">
        <div className="brand">
          <span className="logo">
            <Activity />
          </span>
          InferBench
        </div>
        <nav>
          {nav.map(([name, Icon], i) =>
            snapshot && ![overview, cost].includes(name) ? null : (
              <div key={name}>
                {[0, 3, 5, 8].includes(i) && (
                  <div className="navlabel">
                    {i === 0
                      ? 'Workspace'
                      : i === 3
                        ? 'Experiments'
                        : i === 5
                          ? 'Analysis'
                          : 'System'}
                  </div>
                )}
                <button className={page === name ? 'active' : ''} onClick={() => go(name)}>
                  <Icon />
                  {name}
                  {name === live && busy && <i className="dot" />}
                </button>
              </div>
            ),
          )}
        </nav>
        <div className="railfoot">
          <div>
            <i className={'dot ' + (!online ? 'off' : '')} />
            {snapshot ? 'Offline report' : online ? 'Runner connected' : 'Reconnecting'}
          </div>
          <small>{snapshot ? 'Read only' : 'Local workspace · v' + boot!.version}</small>
        </div>
      </aside>
      <main>
        <header>
          <button className="mobile" aria-label="Toggle navigation" onClick={() => toggle(!open)}>
            <Menu />
          </button>
          <span>InferBench</span>
          <ChevronRight />
          <b>{page}</b>
          {!snapshot && (
            <div className="topright">
              {busy && (
                <button className="link" onClick={() => go(live)}>
                  <i className="dot" />
                  Run active
                </button>
              )}
              <button title="Settings" onClick={() => go(settings)}>
                <Settings2 />
              </button>
            </div>
          )}
        </header>
        <div className="content">
          <div className="title">
            <h1>{page}</h1>
            {snapshot && offlineDefaults && openReport(offlineDefaults)}
            {!snapshot && page !== editor && !(page === overview && run?.id === 0) && (
              <button className="primary" onClick={() => go(editor)}>
                <Plus />
                New benchmark
              </button>
            )}
          </div>
          {msg && (
            <div role="status" className="toast">
              {msg}
              <button onClick={() => notify('')}>
                <X />
              </button>
            </div>
          )}
          {page === overview && run?.id === 0 && boot && p && (
            <section className="welcome">
              <div>
                <div className="eyebrow">Get started</div>
                <h2>Check your model with one request</h2>
                <p>
                  Choose a server and review Quick chat before sending. The charts below use
                  simulated data.
                </p>
              </div>
              <div className="welcome-actions">
                <button
                  className="primary"
                  onClick={() => config(applyRecipe(p, boot.recipes.smoke))}
                >
                  Set up Quick chat <ArrowRight />
                </button>
                <button className="link" onClick={() => go(history)}>
                  Open saved results
                </button>
              </div>
            </section>
          )}
          {[overview, live, cost].includes(page) &&
            (run ? (
              <Results
                key={run.id + '-' + page}
                run={run}
                page={page}
                offline={!!snapshot}
                notify={notify}
                control={(a) => control(a).catch(handle)}
                reuse={() =>
                  config({
                    ...boot!.defaults,
                    ...run.plan,
                    hooks: undefined,
                    routes: undefined,
                    target_output: run.plan.target_output ?? null,
                    key: '',
                  })
                }
              />
            ) : (
              <Panel title="No active benchmark">
                <p>Start a run to see live timings, usage and request status here.</p>
                <button onClick={() => go(editor)}>
                  Configure benchmark <ArrowRight />
                </button>
              </Panel>
            ))}
          {boot && p && (
            <>
              {page === editor && (
                <Editor
                  p={p}
                  set={set}
                  initial={tab}
                  go={go}
                  boot={boot}
                  reload={async () => {
                    await reload()
                  }}
                  notify={notify}
                  busy={busy}
                  onStart={() => {
                    set((draft) => draft && { ...draft, hooks: undefined, routes: undefined })
                    inspect(null)
                    go(live)
                  }}
                />
              )}
              {page.endsWith('lab') && (
                <>
                  <p className="intro">
                    {page === 'Context lab'
                      ? 'Build long prompts, feed answers into the next turn, or test retrieval at different depths.'
                      : 'Separate reported cache reads from changes in first-token latency. Each recipe starts a fresh group.'}
                  </p>
                  <div className="recipes">
                    {(page === 'Context lab' ? contexts : cacheModes).map((m, i) => (
                      <button className="card recipe" key={m} onClick={() => config(recipe(p, m))}>
                        <div className="flex">
                          <span className="symbol">
                            {i % 3 === 0 ? (
                              <FlaskConical />
                            ) : i % 3 === 1 ? (
                              <Database />
                            ) : (
                              <Layers3 />
                            )}
                          </span>
                          <ArrowUpRight />
                        </div>
                        <h2>{modes[m]}</h2>
                        <p>{descriptions[m]}</p>
                        <b>
                          Configure test <ArrowRight />
                        </b>
                      </button>
                    ))}
                  </div>
                </>
              )}
              {page === settings && (
                <>
                  <Panel
                    title="Workspace defaults"
                    subtitle="Change the current draft or save it as a named preset"
                  >
                    <div className="pair">
                      <small>Inference endpoint</small>
                      <b>{p.base_url}</b>
                    </div>
                    <div className="pair">
                      <small>Model</small>
                      <b>{p.model || 'Choose a model'}</b>
                    </div>
                    <div className="pair">
                      <small>Pricing</small>
                      <b>{p.prices.enabled ? p.prices.name : 'Disabled'}</b>
                    </div>
                    <div className="pair">
                      <small>Local telemetry</small>
                      <b>{p.monitor ? 'Enabled' : 'Off'}</b>
                    </div>
                    <div className="flex actions">
                      <button onClick={() => config(p, 1)}>
                        <Server /> Connection & model
                      </button>
                      <button onClick={() => config(p, 2)}>
                        <SlidersHorizontal /> Limits & telemetry
                      </button>
                      <button onClick={() => config(p, 3)}>
                        <Coins /> Pricing profiles
                      </button>
                    </div>
                  </Panel>
                  <Panel title="Local storage & privacy">
                    <p>
                      The runner stores history and presets in SQLite on this machine. Keys stay in
                      memory. Save model responses includes replies in history and HTML/JSON
                      exports. Advanced text saving also retains prompts, stop sequences and
                      provider options. URLs and model IDs remain in snapshots.
                    </p>
                    <p>
                      Uploaded tokenizer files stay on this machine. Input counts exclude chat
                      templates until the provider reports usage. Close this tab without
                      interrupting an active benchmark.
                    </p>
                    <button
                      onClick={() => {
                        set(boot.defaults)
                        notify('Draft reset')
                      }}
                    >
                      Reset draft
                    </button>
                  </Panel>
                </>
              )}
              {(page === history || page === compare) && (
                <>
                  <div className="history-actions flex">
                    <small>
                      Studio history and the 100 most recent agent runs · Agent reports are
                      read-only here
                    </small>
                    <button disabled={historyBusy} onClick={() => refreshHistory((n) => n + 1)}>
                      <RefreshCw /> {historyBusy ? 'Refreshing…' : 'Refresh'}
                    </button>
                  </div>
                  {historyError && (
                    <div className="warn" role="alert">
                      {historyError}
                    </div>
                  )}
                </>
              )}
              {page === history && (
                <Panel
                  title="Saved benchmarks"
                  subtitle="Select a run to inspect its results"
                  action={openReport(boot.defaults)}
                >
                  <input
                    className="search"
                    type="search"
                    placeholder="Filter by name, model or source"
                    value={filter}
                    onChange={(e) => search(e.target.value)}
                  />
                  <Table
                    heads={[
                      'Name',
                      'Source',
                      'Model',
                      'Scenario',
                      'Status',
                      'Successful',
                      'Duration',
                      'Started',
                      'Remove',
                    ]}
                    rows={allRuns
                      .filter((h) =>
                        (h.name + ' ' + h.model + (h.agent ? ' agent' : ' studio'))
                          .toLowerCase()
                          .includes(filter.toLowerCase()),
                      )
                      .map((h) => [
                        h.report_available === false ? (
                          h.dashboard_url ? (
                            <a href={h.dashboard_url} target="_blank" rel="noreferrer">
                              Open live run <ArrowUpRight />
                            </a>
                          ) : (
                            <span title={h.detail}>No report · #{h.id}</span>
                          )
                        ) : (
                          <button className="link" onClick={() => pick(h).catch(handle)}>
                            {h.name}
                            <ArrowUpRight />
                          </button>
                        ),
                        h.agent ? 'Agent' : 'Studio',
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
                            aria-label="Remove run"
                            onClick={async () => {
                              if (confirm('Delete ' + h.name + ' from history?'))
                                try {
                                  await api('remove', { id: h.id })
                                  if (selected?.id === h.id) inspect(sample)
                                  await reload()
                                } catch (e: any) {
                                  notify(e.message)
                                }
                            }}
                          >
                            <Trash2 />
                          </button>
                        ),
                      ])}
                  />
                  {!historyBusy && !allRuns.length && (
                    <p>
                      Completed runs will appear here. Use Open JSON to explore an exported report.
                    </p>
                  )}
                </Panel>
              )}
              {page === compare && !historyBusy && (
                <Comparison key={saved.map(reportRoute).join(',')} saved={saved} notify={notify} />
              )}
            </>
          )}
        </div>
      </main>
    </div>
  )
}
// A shared link stays pinned to a single run, even when a new job starts or
// the browser reconnects to a different worker on the same port.
function RunLink({ id }: { id: number }) {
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
        <b>InferBench</b>
        <ChevronRight />
        <span>Run {id}</span>
        {run && <b className="topright">{active(run) ? 'Live monitor' : 'Run report'}</b>}
      </header>
      <div className="content">
        {message && <div role="status">{message}</div>}
        {run ? (
          <Results
            run={run}
            page={overview}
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
