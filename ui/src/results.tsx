import { useEffect, useRef, useState, useMemo } from 'react'
import {
  Activity,
  AlertCircle,
  ArrowDownToLine,
  ChartNoAxesCombined,
  CheckCheck,
  Clock3,
  Coins,
  Database,
  Timer,
  Pause,
  Play,
  RotateCcw,
  Square,
  X,
  ArrowUpRight,
  Info,
} from 'lucide-react'
import {
  stats,
  cumulativeCost,
  scalingRate,
  byteToText,
  deliveryMetrics,
  thinkingLabel,
  download,
  explainResults,
  capacityAdvice,
  bestGroup,
  latencyResult,
  promptMetrics,
  active,
  date,
  dist,
  groups,
  known,
  money,
  num,
  save,
  sum,
  modes,
  type Run,
  type Row,
} from './data'
import { InfoTip, Select } from './controls'
import { cause, issueKey, summarizeIssues } from './issues'
import {
  Chart,
  HistogramChart,
  HeatmapChart,
  TimingBreakdownChart,
  RequestWaterfallChart,
  chartPalette,
  BudgetBars,
  Panel,
  DetailsPanel,
  Table,
  Metrics,
} from './charts'
import { useTheme } from './theme'
import { ExperimentReport, StreamingReport, RequestDiagnostics, Energy } from './analysis'
export { Chart, Panel, DetailsPanel, Table, Metrics } from './charts'

const ms = (v: number | null | undefined) =>
  v != null && Number.isFinite(v) ? num(v) + ' ms' : '—'
const pct = (v: number | null | undefined) => (v != null && Number.isFinite(v) ? num(v) + '%' : '—')
const signed = (n: number) => (n > 0 ? '+' : '') + num(n)

function ModelResponse({ row }: { row: Row }) {
  const [escaped, setEscaped] = useState(false)
  const reply = row.response
  if (typeof reply !== 'string')
    return (
      <p>
        Response text was not saved. Enable Save visible replies locally in Model for future runs.
      </p>
    )
  if (!reply.length) return <p>No visible response was received.</p>
  return (
    <section className="model-response">
      <div className="heading tight">
        <h3 className="inline-title">
          Model response
          <InfoTip text="Visible answer text captured from the server. Saved replies stay local and are included in HTML/JSON exports." />
        </h3>
        <div className="flex">
          <label className="check">
            <input
              type="checkbox"
              checked={escaped}
              onChange={(e) => setEscaped(e.target.checked)}
            />
            Escapes
          </label>
          <button
            onClick={() =>
              download('response-' + row.group + '-' + row.index + '.txt', reply, 'text/plain')
            }
          >
            <ArrowDownToLine /> Text
          </button>
        </div>
      </div>
      <pre tabIndex={0}>{escaped ? JSON.stringify(reply) : reply}</pre>
      {row.response_truncated && <small>Truncated at the report text storage limit.</small>}
      {row.finish_reason === 'length' && <small>Stopped at the completion length limit.</small>}
    </section>
  )
}

function ThinkingMetrics({ rows, single = false }: { rows: Row[]; single?: boolean }) {
  const row = single ? rows[0] : undefined
  const meta = row?.stream_metadata
  const fields = (values: unknown) =>
    Array.isArray(values) && values.length ? values.join(', ') : 'None'
  const hasEstimate = rows.some((a) => Number.isFinite(a.estimated_reasoning_tokens))
  const providerTime = rows.some((a) => Number.isFinite(a.reasoning_ms))
  const providerRate = rows.some((a) => Number.isFinite(a.reasoning_tokens_per_second))
  const metric = (key: string, label: string, info: string, unit = '') => {
    const d = dist(rows, key)
    return (
      <div>
        <small className="inline-title">
          {label}
          <InfoTip text={info} />
        </small>
        <strong>{d.count ? num(d.p50) + unit : '—'}</strong>
      </div>
    )
  }
  const hasAny = rows.some(
    (r) =>
      r.reasoning_tokens != null ||
      r.estimated_reasoning_tokens != null ||
      r.reasoning_ms != null ||
      r.reasoning_window_ms != null ||
      r.reasoning_events > 0,
  )
  if (!hasAny && !meta) return null
  return (
    <section className="thinking-metrics">
      <div className="heading tight">
        <h3 className="inline-title">
          {single ? 'Thinking' : 'Thinking · P50'}
          <InfoTip text="Reasoning tokens and time measured from provider usage or explicit stream events. Estimated counts subtract locally tokenized answer text from completion usage." />
        </h3>
      </div>
      <div className="request-timing">
        {metric('reasoning_tokens', 'Tokens', 'Provider-reported reasoning tokens.')}
        {hasEstimate &&
          metric(
            'estimated_reasoning_tokens',
            'Est. tokens',
            'Completion usage minus locally tokenized answer.',
          )}
        {providerTime &&
          metric('reasoning_ms', 'Time', 'Provider-reported thinking duration.', ' ms')}
        {metric(
          'reasoning_window_ms',
          'Stream gap',
          'Time from first explicit reasoning event to first visible answer.',
          ' ms',
        )}
        {providerRate &&
          metric('reasoning_tokens_per_second', 'Tok/s', 'Provider-reported reasoning speed.')}
        {(!providerRate || rows.some((a) => a.estimated_reasoning_tokens_per_second != null)) &&
          hasEstimate &&
          metric(
            'estimated_reasoning_tokens_per_second',
            'Est. tok/s',
            'Estimated reasoning speed.',
          )}
        {metric('reasoning_events', 'Events', 'Stream events containing reasoning fields.')}
      </div>
      {meta && (
        <details>
          <summary>Stream diagnostics</summary>
          <div>Empty deltas before text · {num(meta.empty_deltas_before_text)}</div>
          <div>Reply fields · {fields(meta.delta_fields)}</div>
          <div>Usage fields · {fields(meta.usage_fields)}</div>
          {meta.other_fields && <div>Additional fields omitted for privacy.</div>}
        </details>
      )}
    </section>
  )
}

function RequestTiming({ row }: { row: Row }) {
  const d = deliveryMetrics(row)
  return (
    <div className="request-timing">
      <div>
        <small className="inline-title">
          TTFB
          <InfoTip text="Time to first byte from dispatch, including metadata or empty stream events. Lower is better." />
        </small>
        <strong>{ms(row.ttfb)}</strong>
      </div>
      <div>
        <small className="inline-title">
          TTFT
          <InfoTip text="Time to first visible answer token from dispatch. Lower is better." />
        </small>
        <strong>{ms(row.ttft)}</strong>
      </div>
      <div>
        <small className="inline-title">
          Byte to text
          <InfoTip text="Gap between the first stream byte and the first visible text token. Often reflects thinking or gateway buffering." />
        </small>
        <strong>{ms(byteToText(row))}</strong>
      </div>
      <div>
        <small className="inline-title">
          Latency
          <InfoTip text="Total end-to-end request duration from dispatch to final byte." />
        </small>
        <strong>{ms(row.latency)}</strong>
      </div>
      {d.content_latency_ms != null && (
        <>
          <div>
            <small className="inline-title">
              Last text
              <InfoTip text="Elapsed time from dispatch to the last visible answer chunk." />
            </small>
            <strong>{ms(d.content_latency_ms)}</strong>
          </div>
          <div>
            <small className="inline-title">
              Stream tail
              <InfoTip text="Time between the last visible text chunk and connection close." />
            </small>
            <strong>{ms(d.stream_tail_ms)}</strong>
          </div>
          <div>
            <small className="inline-title">
              Tok/s (text)
              <InfoTip text="Visible output tokens divided by time to last text chunk." />
            </small>
            <strong>{num(d.content_output_tok_per_sec, 2)}</strong>
          </div>
          <div>
            <small className="inline-title">
              {d.estimated_tpot_ms == null ? 'TPOT' : 'Est. TPOT'}
              <InfoTip text="Time per output token after the first chunk. Estimated TPOT assumes 1 token in the first chunk when exact count is missing." />
            </small>
            <strong>
              {d.estimated_tpot_ms == null
                ? ms(row.tpot)
                : '≈ ' + num(d.estimated_tpot_ms, 2) + ' ms'}
            </strong>
          </div>
        </>
      )}
    </div>
  )
}

function ReplyLength({ s, plan }: { s: ReturnType<typeof stats>; plan: Run['plan'] }) {
  const target = plan.target_output
  if (!target) return null
  const { mean, count } = s.actual
  const truncated = s.ok.filter((r) => r.finish_reason === 'length').length
  const noText = s.r.filter((r) => r.error === 'length_before_text').length
  const ratio = mean == null ? 0 : Math.min(100, (100 * mean) / target)
  return (
    <section className="card pad" aria-label="Output length comparison">
      <div className="length-summary">
        <div>
          <h3 className="inline-title">
            Visible output
            <InfoTip
              text={
                'Tokens per successful reply vs target. Completion limit: ' +
                (plan.max_output == null ? 'model default' : num(plan.max_output)) +
                (truncated ? ' · ' + truncated + ' hit limit' : '') +
                (noText ? ' · ' + noText + ' hit limit before text' : '')
              }
            />
          </h3>
          <small>
            {count ? num(count) + ' / ' + num(s.ok.length) + ' counted' : 'Unavailable'}
          </small>
        </div>
        <div>
          <small>Target</small>
          <strong>{num(target)}</strong>
        </div>
        <div>
          <small>Actual mean</small>
          <strong>{num(mean)}</strong>
        </div>
        <div>
          <small>Delta</small>
          <strong>{mean == null ? '—' : signed(mean - target)}</strong>
        </div>
        <div>
          <small>Reached</small>
          <strong>{count ? s.reached + ' / ' + count : '—'}</strong>
        </div>
      </div>
      <div className="length-track">
        <div style={{ width: ratio + '%' }} />
      </div>
    </section>
  )
}

function IssueSummary({
  issues,
  open,
}: {
  issues: ReturnType<typeof summarizeIssues>
  open: (key: string) => void
}) {
  const [expanded, expand] = useState(false)
  if (!issues.groups.length) return null
  return (
    <section className="issue-summary" aria-label="Request issues">
      <h3 role="status">
        <AlertCircle />
        {issues.headline}
      </h3>
      {issues.groups.slice(0, expanded ? undefined : 3).map(({ key, row, count }) => {
        const [title, help] = cause(row)
        return (
          <div className="issue-item" key={key}>
            <div>
              <b>{title}</b>
              <div className="issue-code">
                {row.http_status != null && <span>HTTP {row.http_status}</span>}
                <code>{row.error || row.status}</code>
                {row.phase !== 'measure' && <span>{row.phase}</span>}
                {row.finish_reason && <span>Finish · {row.finish_reason}</span>}
              </div>
              <p>{help}</p>
            </div>
            <button onClick={() => open(key)}>
              View {count} {count === 1 ? 'request' : 'requests'} <ArrowUpRight />
            </button>
          </div>
        )
      })}
      {issues.groups.length > 3 && (
        <button className="link" onClick={() => expand(!expanded)}>
          {expanded ? 'Show fewer causes' : 'Show all ' + issues.groups.length + ' causes'}
        </button>
      )}
    </section>
  )
}

function Requests({ run, initial }: { run: Run; initial: string }) {
  const [sort, order] = useState('newest')
  const [level, chooseLevel] = useState('all')
  const [phase, set] = useState(initial === 'all' ? 'all' : 'issue'),
    [selected, inspect] = useState<Row | null>(null),
    [page, show] = useState(0)
  const p = run.plan
  const data = run.rows
    .filter((r) => level === 'all' || String(r.concurrency) === level)
    .filter(
      (r) =>
        phase === 'all' ||
        (phase === 'errors'
          ? r.status !== 'ok'
          : phase === 'miss' || phase === 'unknown' || phase === 'pass'
            ? latencyResult(r, p) === phase
            : phase === 'issue'
              ? issueKey(r) === initial
              : r.phase === phase),
    )
    .reverse()
  if (sort !== 'newest') data.sort((a, b) => (b[sort] ?? -1) - (a[sort] ?? -1))
  const count = Math.max(1, Math.ceil(data.length / 12))
  const index = Math.min(page, count - 1)
  useEffect(() => {
    if (!selected) return
    const close = (e: KeyboardEvent) => {
      if (e.key === 'Escape') inspect(null)
    }
    window.addEventListener('keydown', close)
    return () => window.removeEventListener('keydown', close)
  }, [selected])
  return (
    <Panel
      title="Request log"
      info="Click any request ID to view its timing breakdown, stream diagnostics, and saved response text."
      action={
        <div className="flex">
          {run.legacy && (
            <Select
              value={level}
              set={(v) => {
                chooseLevel(v)
                show(0)
              }}
              options={{
                all: 'All levels',
                ...Object.fromEntries(p.levels.map((n) => [n, n + '×'])),
              }}
            />
          )}
          <Select
            value={sort}
            set={(v) => {
              order(v)
              show(0)
            }}
            options={{
              newest: 'Newest',
              ttfb: 'Highest TTFB',
              ttft: 'Highest TTFT',
              tpot: 'Highest TPOT',
              latency: 'Longest latency',
            }}
          />
          <Select
            value={phase}
            set={(v) => {
              set(v)
              show(0)
            }}
            options={{
              ...(initial !== 'all' ? { issue: 'Selected issue' } : {}),
              all: 'All attempts',
              ...(run.legacy
                ? { pass: 'Met targets', miss: 'Missed targets', unknown: 'Missing timings' }
                : {
                    measure: 'Measured',
                    warmup: 'Warm-up',
                    prepare: 'Preparation',
                    pressure: 'Pressure',
                    retry: 'Retries',
                    drop: 'Dropped',
                  }),
              errors: 'Errors & cancelled',
            }}
          />
        </div>
      }
    >
      <Table
        heads={[
          'Request',
          ...((p.experiment?.trials ?? 1) > 1 ? ['Trial'] : []),
          ...(p.dataset?.hash ? ['Grade'] : []),
          'Stage',
          'Status',
          'Reply',
          'TTFB',
          'TTFT',
          'Byte→text',
          ...(run.legacy ? ['Targets'] : []),
          ...(p.target_output ? ['Target'] : []),
          'Visible',
          ...(p.target_output ? ['Delta'] : []),
          'Finish',
          'Completion/cap',
          'HTTP',
          'Input',
          'Cached',
          'Reasoning',
          'Prefill tok/s',
          'Latency',
          'Cost',
        ]}
        rows={data.slice(index * 12, index * 12 + 12).map((r) => [
          <button className="link" onClick={() => inspect(r)}>
            #{r.group}.{r.index}
            {r.turn > 1 ? '.' + r.turn : ''} <ArrowUpRight />
          </button>,
          ...((p.experiment?.trials ?? 1) > 1 ? [r.trial] : []),
          ...(p.dataset?.hash ? [r.grade ?? '—'] : []),
          r.phase,
          r.status === 'ok' ? (
            <span className="badge">ok</span>
          ) : (
            <button
              className={'issue-link badge ' + (r.status === 'cancelled' ? 'stopped' : 'bad')}
              onClick={() => inspect(r)}
            >
              {r.error || r.status} <ArrowUpRight />
            </button>
          ),
          typeof r.response === 'string' && r.response.length > 0 ? (
            <button className="link" onClick={() => inspect(r)}>
              View <ArrowUpRight />
            </button>
          ) : (
            '—'
          ),
          ms(r.ttfb),
          ms(r.ttft),
          ms(byteToText(r)),
          ...(run.legacy ? [latencyResult(r, p)] : []),
          ...(p.target_output ? [num(r.target_output)] : []),
          r.status === 'ok' &&
          r.output_tokens == null &&
          r.local_visible != null &&
          !['Embeddings', 'Rerank'].includes(p.provider)
            ? '≈ ' + num(r.local_visible)
            : num(r.output_tokens),
          ...(p.target_output ? [r.target_delta == null ? '—' : signed(r.target_delta)] : []),
          r.finish_reason ?? '—',
          num(r.completion_tokens) + ' / ' + (r.cap == null && !run.legacy ? 'Model' : num(r.cap)),
          r.http_status ?? '—',
          num(r.input_tokens),
          num(r.cached_tokens),
          num(r.reasoning_tokens),
          num(promptMetrics(r).prompt),
          ms(r.latency),
          money(r.cost?.total, p.prices),
        ])}
      />
      <div className="pager">
        <small>{data.length} records</small>
        <button disabled={index === 0} onClick={() => show(index - 1)}>
          Previous
        </button>
        {index + 1} / {count}
        <button disabled={index + 1 === count} onClick={() => show(index + 1)}>
          Next
        </button>
      </div>
      {selected && (
        <div className="veil" onClick={() => inspect(null)}>
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Request details"
            className="card modal pad"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="heading">
              <h2>
                Request {selected.group}.{selected.index}
                {selected.trial ? ' · Trial ' + selected.trial : ''}
              </h2>
              <button autoFocus aria-label="Close request details" onClick={() => inspect(null)}>
                <X />
              </button>
            </div>
            <RequestTiming row={selected} />
            <RequestDiagnostics row={selected} />
            <ThinkingMetrics rows={[selected]} single />
            <ModelResponse row={selected} />
            {selected.status !== 'ok' && (
              <section className="issue-summary">
                <b>{cause(selected)[0]}</b>
                <div className="issue-code">
                  {selected.http_status != null && <span>HTTP {selected.http_status}</span>}
                  <code>{selected.error || selected.status}</code>
                  {selected.finish_reason && <span>Finish · {selected.finish_reason}</span>}
                </div>
                <p>{cause(selected)[1]}</p>
              </section>
            )}
            <DetailsPanel title="Raw fields" summaryLabel="Inspect JSON">
              {Object.entries(selected)
                .filter(([k]) => !['response', 'response_truncated', 'stream_metadata'].includes(k))
                .map(([k, v]) => (
                  <div className="pair" key={k}>
                    <small>{k.replaceAll('_', ' ')}</small>
                    <b>{typeof v === 'object' && v ? JSON.stringify(v) : String(v ?? '—')}</b>
                  </div>
                ))}
            </DetailsPanel>
          </div>
        </div>
      )}
    </Panel>
  )
}

function Usage({ r }: { r: Run }) {
  const rows = r.rows.filter((row) => row.phase !== 'drop'),
    p = r.plan.prices
  const total = known(rows, (row) => row.cost?.total),
    hit = known(rows, (row) => row.cached_tokens),
    input = known(rows, (row) => row.input_tokens),
    completion = known(rows, (row) => row.completion_tokens),
    reasoning = known(rows, (row) => row.reasoning_tokens),
    saved = known(rows, (row) => row.cost?.saved)
  const totalCost = total == null ? null : total + r.hourly
  const stages = ['measure', 'prepare', 'pressure', 'warmup', 'retry'].filter((s) =>
    rows.some((row) => row.phase === s),
  )
  const categories = [
    ['Standard input', known(rows, (row) => row.cost?.input)],
    ['Cache reads', known(rows, (row) => row.cost?.cached)],
    ['Cache writes', known(rows, (row) => row.cost?.write)],
    ['Visible output', known(rows, (row) => row.cost?.output)],
    ['Reasoning', known(rows, (row) => row.cost?.reasoning)],
  ] as [string, number | null][]
  const maxCost = Math.max(...categories.map(([, v]) => v || 0), 1e-10)
  const ordered = rows
    .filter((a) => a.phase === 'measure')
    .sort((a, b) => a.start_ms + (a.clockOffset ?? 0) - b.start_ms - (b.clockOffset ?? 0))
  const labels = ordered.map((a, i) => '#' + (i + 1) + (a.turn > 1 ? '·t' + a.turn : ''))

  const cumulative = cumulativeCost(ordered)
  const currencyFactor = p.currency === 'INR' ? p.inr : 1
  const currencyLabel = p.currency === 'INR' ? 'INR' : 'USD'

  const budgetItems: {
    label: string
    value: string
    pct: number
    info?: string
    tone?: 'default' | 'secondary' | 'warn' | 'danger'
  }[] = []
  const usedTokens =
    input != null || completion != null ? (input ?? 0) + (completion ?? 0) : r.tokens || null
  if (r.plan.budget > 0) {
    const pctUsed = usedTokens != null ? (100 * usedTokens) / r.plan.budget : 0
    budgetItems.push({
      label: 'Token budget',
      value: num(usedTokens) + ' / ' + num(r.plan.budget),
      pct: pctUsed,
      info: 'Dispatch stops new requests before exceeding this configured limit.',
      tone: pctUsed >= 95 ? 'danger' : pctUsed >= 75 ? 'warn' : 'default',
    })
  } else if (usedTokens != null) {
    const pctCached = input && hit != null ? (100 * hit) / input : 0
    budgetItems.push({
      label: 'Cached input share',
      value:
        input && hit != null ? num(hit) + ' / ' + num(input) + ' (' + num(pctCached) + '%)' : '—',
      pct: pctCached,
      info: 'Fraction of reported input tokens served from provider prompt cache.',
      tone: 'secondary',
    })
  }
  if (r.plan.spend > 0) {
    const pctSpend = totalCost != null ? (100 * totalCost) / r.plan.spend : 0
    budgetItems.push({
      label: 'Spend limit',
      value: money(totalCost, p) + ' / $' + num(r.plan.spend, 4),
      pct: pctSpend,
      info: 'Estimated spend limit for dispatch. Set hard caps at your provider.',
      tone: pctSpend >= 95 ? 'danger' : pctSpend >= 75 ? 'warn' : 'default',
    })
  }
  categories.forEach(([label, val]) => {
    budgetItems.push({
      label,
      value: money(val, p),
      pct: val != null ? (100 * val) / maxCost : 0,
      info: 'Estimated charge based on configured USD rates per million tokens.',
    })
  })

  return (
    <>
      <Metrics
        items={[
          [
            'Input tokens',
            num(input),
            hit != null ? num(hit) + ' cached' : 'Cache —',
            <Database />,
            'Total provider-reported prompt tokens across non-dropped attempts.',
          ],
          [
            'Completion tokens',
            num(completion),
            reasoning != null ? num(reasoning) + ' reasoning' : 'Reasoning —',
            <Activity />,
            'Total generated tokens including reasoning where reported.',
          ],
          [
            'Estimated cost',
            money(totalCost, p),
            p.enabled ? p.name : 'Pricing off',
            <Coins />,
            'Estimated token cost plus hourly compute charge. Shown as — when required usage counts are missing.',
          ],
          [
            'Cache savings',
            money(saved, p),
            input && hit != null ? num((100 * hit) / input) + '% hit' : 'Unavailable',
            <ChartNoAxesCombined />,
            'Difference between standard input rate and configured cache read rate.',
          ],
        ]}
      />
      <div className="split">
        <Panel
          title="Cache efficiency"
          info="Stacked token breakdown across measured requests. Missing cache counts stay unavailable instead of zero."
        >
          <Chart
            labels={labels}
            series={[
              {
                name: 'Cached input',
                data: ordered.map((a) => a.cached_tokens ?? null),
                stack: 'tokens',
                area: true,
              },
              {
                name: 'Uncached input',
                data: ordered.map((a) =>
                  a.input_tokens != null && a.cached_tokens != null
                    ? Math.max(0, a.input_tokens - a.cached_tokens)
                    : null,
                ),
                stack: 'tokens',
                area: true,
              },
              {
                name: 'Completion',
                data: ordered.map((a) => a.completion_tokens ?? null),
                stack: 'tokens',
                area: true,
              },
            ]}
            unit="tok"
          />
        </Panel>
        <Panel
          title="Cumulative cost"
          info="Accumulated estimated token cost over measured requests in dispatch order. The series ends at the first missing cost."
        >
          <Chart
            labels={labels}
            series={[
              {
                name: 'Cumulative cost',
                data: cumulative.map((v) => (v == null ? null : v * currencyFactor)),
                area: true,
              },
            ]}
            unit={currencyLabel}
            markLines={
              r.plan.spend > 0
                ? [{ label: 'Spend limit', value: r.plan.spend * currencyFactor }]
                : undefined
            }
          />
        </Panel>
      </div>
      <div className="split">
        <Panel
          title="Token & cost budgets"
          info="Progress toward configured limits and relative cost contribution per token category."
        >
          <BudgetBars items={budgetItems} />
          {p.enabled && (
            <div className="pair" style={{ marginTop: 10 }}>
              <small>Compute time</small>
              <b>{money(r.hourly, p)}</b>
            </div>
          )}
        </Panel>
        <Panel
          title="Input tokens vs target"
          info="Compares provider-reported input tokens against the requested target and local estimate."
        >
          <Chart
            labels={labels}
            series={[
              { name: 'Provider input', data: ordered.map((a) => a.input_tokens ?? null) },
              { name: 'Target', data: ordered.map((a) => a.target ?? null), dashed: true },
              {
                name: r.plan.tokenizer ? 'Tokenizer' : 'Local est.',
                data: ordered.map((a) => a.local_input ?? null),
              },
            ]}
            unit="tok"
          />
        </Panel>
      </div>
      {rows.some((row) => row.cost?.assumed) && (
        <div className="warn">
          Some cache or reasoning fields were unreported and priced using standard input/output
          rates.
        </div>
      )}
      <DetailsPanel
        title="Token ledger & usage coverage"
        summaryLabel="View details"
        info="Exact per-stage token counts and how many attempts reported each usage field."
      >
        <Table
          heads={[
            'Stage',
            'Calls',
            'Input',
            'Cached',
            'Uncached',
            'Writes',
            'Visible',
            'Reasoning',
            'Completion',
            'Cost',
          ]}
          rows={stages.map((s) => {
            const a = rows.filter((row) => row.phase === s)
            return [
              s,
              a.length,
              num(known(a, (row) => row.input_tokens)),
              num(known(a, (row) => row.cached_tokens)),
              num(
                known(a, (row) =>
                  row.cached_tokens != null ? row.input_tokens - row.cached_tokens : null,
                ),
              ),
              ...[
                'cache_write_tokens',
                'output_tokens',
                'reasoning_tokens',
                'completion_tokens',
              ].map((k) => num(known(a, (row) => row[k]))),
              money(
                known(a, (row) => row.cost?.total),
                p,
              ),
            ]
          })}
        />
        <div className="grid" style={{ marginTop: 14, marginBottom: 0 }}>
          {[
            'input_tokens',
            'cached_tokens',
            'cache_write_tokens',
            'completion_tokens',
            'reasoning_tokens',
            'output_tokens',
          ].map((k) => (
            <div className="pair" key={k}>
              <small>{k.replaceAll('_', ' ')}</small>
              <b>
                {rows.filter((row) => row[k] != null).length} / {rows.length}
              </b>
            </div>
          ))}
        </div>
        {p.enabled && total == null && (
          <p>
            Known token charges total{' '}
            {money(
              sum(rows, (row) => row.cost?.total),
              p,
            )}
            . Full total unavailable.
          </p>
        )}
      </DetailsPanel>
    </>
  )
}

function Hardware({ r }: { r: Run }) {
  const last = r.samples.at(-1)
  const labels = r.samples.map((s) => num(s.time) + 's')
  const groupKey = 'hw-' + r.id
  return (
    <Panel
      title="Hardware & server telemetry"
      info="Synchronized local samples collected every 2 seconds. Hovering one chart aligns the cursor across all telemetry charts."
    >
      {last ? (
        <>
          <div className="chart-grid-3">
            <div>
              <small className="inline-title">
                Utilization
                <InfoTip text="Host CPU and GPU compute utilization percentage." />
              </small>
              <Chart
                height={196}
                connectGroup={groupKey}
                labels={labels}
                unit="%"
                series={[
                  { name: 'CPU %', data: r.samples.map((s) => s.cpu ?? null) },
                  ...(last.devices?.length
                    ? last.devices.map((_: Row, i: number) => ({
                        name: 'GPU ' + i + ' %',
                        data: r.samples.map((s) => s.devices?.[i]?.gpu ?? null),
                      }))
                    : []),
                ]}
              />
            </div>
            <div>
              <small className="inline-title">
                Memory
                <InfoTip text="System RAM and GPU VRAM allocated in MiB." />
              </small>
              <Chart
                height={196}
                connectGroup={groupKey}
                labels={labels}
                unit="MiB"
                series={[
                  { name: 'RAM', data: r.samples.map((s) => s.ram ?? null) },
                  ...(last.devices?.length
                    ? [{ name: 'VRAM 0', data: r.samples.map((s) => s.devices?.[0]?.vram ?? null) }]
                    : []),
                ]}
              />
            </div>
            <div>
              <small className="inline-title">
                Power / temp
                <InfoTip text="GPU board power draw in watts and temperature in °C when available." />
              </small>
              <Chart
                height={196}
                connectGroup={groupKey}
                labels={labels}
                unit=""
                series={
                  last.devices?.length
                    ? [
                        {
                          name: 'Watts',
                          data: r.samples.map((s) => s.devices?.[0]?.watts ?? null),
                        },
                        {
                          name: 'Temp °C',
                          data: r.samples.map((s) => s.devices?.[0]?.temperature_c ?? null),
                        },
                      ]
                    : [{ name: 'Power', data: r.samples.map(() => null) }]
                }
              />
            </div>
          </div>
          {Object.keys(last.server || {}).length > 0 && (
            <DetailsPanel title="Server Prometheus metrics" summaryLabel="View details">
              {Object.entries(last.server || {}).map(([k, v]) => (
                <div key={k} className="pair">
                  <small>{k}</small>
                  <b>{num(v as number, 4)}</b>
                </div>
              ))}
            </DetailsPanel>
          )}
        </>
      ) : (
        <p>Waiting for telemetry samples. Short runs may complete before the first sample.</p>
      )}
    </Panel>
  )
}

function GroupPicker({
  all,
  filter,
  focus,
}: {
  all: ReturnType<typeof groups>
  filter: string
  focus: (value: string) => void
}) {
  return (
    <Select
      value={filter}
      options={{
        all: 'All groups',
        ...Object.fromEntries(
          all.map((a) => [
            a.n,
            '#' + a.n + ' · ' + (a.target == null ? '' : a.target + ' / ') + a.level + '×',
          ]),
        ),
      }}
      set={focus}
    />
  )
}

function RequestTimeline({ run }: { run: Run }) {
  const [filter, focus] = useState('all')
  const all = useMemo(() => groups(run.rows, run.plan), [run.rows, run.plan])
  const rows = filter === 'all' ? run.rows : all.find((g) => String(g.n) === filter)?.records || []
  return (
    <RequestWaterfallChart
      rows={rows}
      key={filter}
      action={all.length > 1 && <GroupPicker all={all} filter={filter} focus={focus} />}
    />
  )
}

function Performance({ r }: { r: Run }) {
  const p = r.plan
  const { resolved } = useTheme()
  const pal = chartPalette(resolved)
  const [histMetric, setHistMetric] = useState<'latency' | 'ttft' | 'ttfb' | 'tpot'>('latency')
  const [heatMetric, setHeatMetric] = useState<'ttft' | 'rate' | 'hit'>('ttft')
  const [filter, focus] = useState('all')
  const all = useMemo(() => groups(r.rows, p), [r.rows, p])
  const best = bestGroup(all)
  const rows = filter === 'all' ? r.rows : all.find((g) => String(g.n) === filter)?.records || []
  const s = stats(rows, p)
  const sweep = all.length > 1 && filter === 'all'
  const g = sweep ? all : groups(rows, p)
  const ordered = [...s.ok].sort((a, b) => a.start_ms - b.start_ms)
  const labels = sweep
    ? g.map((v) => (p.lengths.length > 1 ? num(v.target) + ' · ' + v.level + '×' : v.level + '×'))
    : ordered.map((_, i) => '#' + (i + 1))
  const perf = ordered.map((a) =>
    a.output_tokens && a.latency ? (1000 * a.output_tokens) / a.latency : null,
  )

  const distinctLevels = useMemo(
    () => [...new Set(all.map((v) => v.level))].sort((a, b) => a - b),
    [all],
  )
  const distinctTargets = useMemo(
    () => [...new Set(all.map((v) => v.target).filter((t) => t != null))].sort((a, b) => a - b),
    [all],
  )
  const showScaling = distinctLevels.length > 1 && filter === 'all'
  const showHeatmap = distinctTargets.length > 1 && distinctLevels.length > 1 && filter === 'all'

  const dists = [
    ['Time to first byte', 'ttfb'],
    ['Time to first visible token', 'ttft'],
    ['First byte to visible text', 'byte_to_text_ms'],
    ['End-to-end latency', 'latency'],
    ['Time to last text', 'content_latency_ms'],
    ['Stream tail', 'stream_tail_ms'],
    ['Tok/s to last text', 'content_output_tok_per_sec'],
    ['Time per output token', 'tpot'],
    ['Estimated TPOT', 'estimated_tpot_ms'],
    ['Longest stream gap', 'longest_gap_ms'],
    ['Decode tok/s', 'decode'],
    ['Prompt processing (tok/s)', 'prompt'],
    ['Input / TTFT (tok/s)', 'inputRate'],
    ['Provider prefill', 'prefill_ms'],
    ['Provider decode', 'decode_ms'],
    ['Model load', 'load_ms'],
  ]
  const measured = s.ok.map((a) => ({
    ...a,
    byte_to_text_ms: byteToText(a),
    ...promptMetrics(a),
    ...deliveryMetrics(a),
    decode: a.tpot ? 1000 / a.tpot : null,
  }))

  // Retrieval models (Embeddings / Rerank)
  if (['Embeddings', 'Rerank'].includes(p.provider)) {
    return (
      <>
        <Metrics
          items={[
            [
              'Requests/s',
              num(s.rps, 3),
              'Throughput',
              <Activity />,
              'Completed retrieval requests per second over the measured window.',
            ],
            [
              'First byte',
              ms(s.ttfb.p50),
              'P50 TTFB',
              <Timer />,
              'Median time from dispatch to the first response byte. Lower is better.',
            ],
            [
              'Latency',
              ms(s.latency.p95),
              'P95 end-to-end',
              <Clock3 />,
              '95th percentile total request duration. Lower is better.',
            ],
            [
              'Success rate',
              pct(s.r.length ? (100 * s.ok.length) / s.r.length : null),
              num(s.ok.length) + ' / ' + num(s.r.length),
              <CheckCheck />,
              'Percentage of measured retrieval requests that succeeded.',
              s.r.length ? s.ok.length / s.r.length : null,
            ],
          ]}
        />
        <div className="split">
          <Panel
            title="Latency timeline"
            info="End-to-end latency for successful retrieval requests in dispatch order."
          >
            <Chart
              labels={ordered.map((_, i) => '#' + (i + 1))}
              series={[{ name: 'Latency', data: ordered.map((v) => v.latency), area: true }]}
              unit="ms"
            />
          </Panel>
          <Panel
            title="Latency distribution"
            info="Histogram of retrieval request durations with P50 and P95 markers."
          >
            <HistogramChart
              values={ordered.map((v) => v.latency)}
              unit="ms"
              p50={s.latency.p50}
              p95={s.latency.p95}
            />
          </Panel>
        </div>
        <DetailsPanel title="Performance by group" summaryLabel="View details">
          <Table
            heads={[
              'Input target',
              'Concurrency',
              'OK / Total',
              'Req/s',
              'P50',
              'P95',
              'P99',
              'Mean input',
            ]}
            rows={all.map((a) => [
              num(a.target),
              a.level + '×',
              a.ok.length + ' / ' + a.r.length,
              num(a.rps, 3),
              ms(a.latency.p50),
              ms(a.latency.p95),
              ms(a.latency.p99),
              num(dist(a.ok, 'input_tokens').mean),
            ])}
          />
        </DetailsPanel>
        {(p.monitor || p.prom_url || r.samples.length > 0) && <Hardware r={r} />}
        <Energy energy={r.energy} />
      </>
    )
  }

  // Single-request smoke test adaptive layout
  const isSingle = s.r.length === 1 && all.length === 1
  if (isSingle) {
    const row = s.r[0]
    const d = deliveryMetrics(row)
    const decodeMs =
      d.content_latency_ms != null && row.ttft != null
        ? Math.max(0, d.content_latency_ms - row.ttft)
        : row.latency != null && row.ttft != null
          ? Math.max(0, row.latency - row.ttft)
          : null
    return (
      <>
        <Metrics
          items={[
            [
              'Throughput',
              num(s.rate),
              'Visible tok/s',
              <Activity />,
              'Output tokens delivered per second across the request window.',
            ],
            [
              'TTFT',
              ms(s.ttft.p50),
              'First visible token',
              <Timer />,
              'Time from dispatch until the first visible answer token arrived. Lower is better.',
            ],
            [
              'Latency',
              ms(s.latency.p95),
              'End-to-end',
              <Clock3 />,
              'Total duration from dispatch to final response byte. Lower is better.',
            ],
            [
              'Success',
              pct(s.r.length ? (s.ok.length / s.r.length) * 100 : null),
              num(s.ok.length) + ' / ' + num(s.r.length) + ' measured',
              <CheckCheck />,
              'Single smoke test verifies connectivity only. Use Latency or Capacity for tail percentiles.',
              s.r.length ? s.ok.length / s.r.length : null,
            ],
          ]}
        />
        <Panel
          title="Timing breakdown"
          info="Stacked horizontal timeline showing how this single request spent its total latency."
        >
          <TimingBreakdownChart
            segments={[
              { name: 'TTFB (wait)', value: row.ttfb },
              { name: 'Byte to text', value: byteToText(row) },
              { name: 'Generation', value: decodeMs },
              { name: 'Stream tail', value: d.stream_tail_ms },
            ]}
          />
          <RequestTiming row={row} />
          <ThinkingMetrics rows={s.r} single />
          {typeof row.response === 'string' && <ModelResponse row={row} />}
        </Panel>
        {r.id !== 0 && !active(r) && (
          <div className="insight-strip">
            <Info size={14} />
            <span>{explainResults(r, s, all)}</span>
          </div>
        )}
        <ReplyLength s={s} plan={p} />
        {(p.monitor || p.prom_url || r.samples.length > 0) && <Hardware r={r} />}
        <Energy energy={r.energy} />
      </>
    )
  }

  // Status stacked bar series across groups
  const statusLabels = g.map((v) =>
    p.lengths.length > 1 ? num(v.target) + ' · ' + v.level + '×' : v.level + '×',
  )
  const statusCounts = g.map((grp) => {
    const measuredRows = grp.records.filter((x) => x.phase === 'measure')
    const droppedRows = grp.records.filter((x) => x.phase === 'drop')
    return {
      ok: measuredRows.filter((x) => x.status === 'ok').length,
      failed: measuredRows.filter((x) => x.status !== 'ok' && x.status !== 'cancelled').length,
      cancelled: measuredRows.filter((x) => x.status === 'cancelled').length,
      dropped: droppedRows.length,
    }
  })

  // Scaling series (aggregated per concurrency level when multiple levels exist)
  const scalingRows = distinctLevels.map((lvl) => {
    const matching = all.filter((v) => v.level === lvl)
    const combinedRows = matching.flatMap((v) => v.records)
    const st = stats(combinedRows, p)
    return {
      level: lvl + '×',
      rate: scalingRate(matching),
      ttftP50: st.ttft.p50,
      latP95: st.latency.p95,
    }
  })

  // Heatmap matrix (target length × concurrency)
  const heatData: [number, number, number | null][] = []
  if (showHeatmap) {
    distinctTargets.forEach((tgt, x) => {
      distinctLevels.forEach((lvl, y) => {
        const match = all.find((v) => v.target === tgt && v.level === lvl)
        const val = !match
          ? null
          : heatMetric === 'ttft'
            ? match.ttft.p50
            : heatMetric === 'rate'
              ? match.rate
              : match.hit
        heatData.push([x, y, val ?? null])
      })
    })
  }

  const histValues = ordered.map((a) => a[histMetric]).filter(Number.isFinite)
  const histDist = dist(ordered, histMetric)

  return (
    <>
      {all.length > 1 && (
        <div className="flex">
          <GroupPicker all={all} filter={filter} focus={focus} />
        </div>
      )}
      <Metrics
        trends={[perf, ordered.map((a) => a.ttft), ordered.map((a) => a.latency)]}
        items={[
          [
            'Throughput',
            num(s.rate),
            'Visible tok/s',
            <Activity />,
            'Visible output tokens generated per second across the measured window. Higher is better.',
          ],
          [
            'TTFT',
            ms(s.ttft.p50),
            'P95 ' + ms(s.ttft.p95),
            <Timer />,
            'Time to first visible token. P50 is median; P95 is the 95th percentile tail. Lower is better.',
          ],
          [
            'Latency',
            ms(s.latency.p95),
            'P95 end-to-end',
            <Clock3 />,
            '95th percentile total request duration from dispatch to final byte. Lower is better.',
          ],
          [
            'Success rate',
            pct(s.r.length ? (s.ok.length / s.r.length) * 100 : null),
            num(s.ok.length) + ' / ' + num(s.r.length) + ' measured',
            <CheckCheck />,
            'Percentage of measured attempts that completed with a valid response.',
            s.r.length ? s.ok.length / s.r.length : null,
          ],
        ]}
      />
      {r.id !== 0 && !active(r) && filter === 'all' && (
        <div className="insight-strip">
          <Info size={14} />
          <span>{explainResults(r, s, all)}</span>
        </div>
      )}
      {r.legacy && all.length > 1 && (
        <div className="flex">
          <button disabled={!best} onClick={() => best && focus(String(best.n))}>
            {best
              ? 'Best goodput · ' + best.level + '× · ' + num(best.good, 2) + ' req/s'
              : 'No confirmed goodput'}
          </button>
          {filter !== 'all' && <button onClick={() => focus('all')}>Show all levels</button>}
        </div>
      )}

      {/* Primary Graphs */}
      <div className="split performance-charts">
        <Panel
          title={sweep ? 'Throughput by group' : 'Throughput per request'}
          info={
            sweep
              ? 'Output tokens per second across each workload group.'
              : 'Effective visible output tokens per second per completed request.'
          }
        >
          <Chart
            height={266}
            labels={labels}
            series={[
              {
                name: 'Output tok/s',
                data: sweep ? g.map((v) => v.rate) : perf,
                area: true,
              },
            ]}
            unit="tok/s"
          />
        </Panel>
        <Panel
          title="Latency distribution"
          info="Histogram of raw request timing samples with dashed P50 and P95 percentile markers."
          action={
            <Select
              value={histMetric}
              options={{
                latency: 'End-to-end',
                ttft: 'TTFT',
                ttfb: 'TTFB',
                tpot: 'TPOT',
              }}
              set={(v) => setHistMetric(v as typeof histMetric)}
            />
          }
        >
          <HistogramChart
            height={260}
            values={histValues}
            unit="ms"
            p50={histDist.p50}
            p95={histDist.p95}
            name={histMetric.toUpperCase()}
          />
        </Panel>
      </div>
      <div className="split performance-charts">
        <Panel
          title="TTFT percentiles"
          info="Time to first visible token across groups (P50, P95, P99) or observed per request with P50/P95 reference lines."
        >
          <Chart
            labels={labels}
            series={
              sweep
                ? [
                    { name: 'P50', data: g.map((v) => v.ttft.p50) },
                    { name: 'P95', data: g.map((v) => v.ttft.p95) },
                    { name: 'P99', data: g.map((v) => v.ttft.p99), dashed: true },
                  ]
                : [
                    { name: 'TTFT', data: ordered.map((a) => a.ttft ?? null), area: true },
                    { name: 'P50', data: ordered.map(() => s.ttft.p50), dashed: true },
                    { name: 'P95', data: ordered.map(() => s.ttft.p95), dashed: true },
                  ]
            }
            unit="ms"
          />
        </Panel>
        <Panel
          title="Success & failures"
          info="Outcomes of measured requests and dropped arrivals by group."
        >
          {statusCounts.length === 1 ? (
            <div className="outcome-list">
              {Object.entries(statusCounts[0]).map(([key, count], i) => (
                <div key={key}>
                  <i
                    style={{ backgroundColor: [pal.secondary, pal.red, pal.amber, pal.slate][i] }}
                  />
                  <span>{key === 'ok' ? 'Succeeded' : key}</span>
                  <b>{num(count, 0)}</b>
                  <small>{pct((100 * count) / (s.r.length + statusCounts[0].dropped || 1))}</small>
                </div>
              ))}
            </div>
          ) : (
            <Chart
              labels={statusLabels}
              unit="req"
              series={[
                {
                  name: 'OK',
                  data: statusCounts.map((c) => c.ok),
                  bar: true,
                  stack: 'status',
                  color: pal.secondary,
                },
                {
                  name: 'Failed',
                  data: statusCounts.map((c) => c.failed),
                  bar: true,
                  stack: 'status',
                  color: pal.red,
                },
                {
                  name: 'Cancelled',
                  data: statusCounts.map((c) => c.cancelled),
                  bar: true,
                  stack: 'status',
                  color: pal.amber,
                },
                ...(statusCounts.some((c) => c.dropped > 0)
                  ? [
                      {
                        name: 'Dropped',
                        data: statusCounts.map((c) => c.dropped),
                        bar: true,
                        stack: 'status',
                        color: pal.slate,
                      },
                    ]
                  : []),
              ]}
            />
          )}
        </Panel>
      </div>

      {/* Adaptive Scaling Curve & Context Heatmap */}
      {(showScaling || showHeatmap) && (
        <div className={showScaling && showHeatmap ? 'split' : undefined}>
          {showScaling && (
            <Panel
              title="Concurrency scaling"
              info="Multi-series comparison of throughput (left axis) against P50 TTFT and P95 latency (right axis) as concurrency increases."
            >
              <Chart
                labels={scalingRows.map((x) => x.level)}
                yAxisNames={['tok/s', 'ms']}
                series={[
                  { name: 'Throughput', data: scalingRows.map((x) => x.rate), yAxisIndex: 0 },
                  { name: 'TTFT P50', data: scalingRows.map((x) => x.ttftP50), yAxisIndex: 1 },
                  {
                    name: 'Latency P95',
                    data: scalingRows.map((x) => x.latP95),
                    yAxisIndex: 1,
                    dashed: true,
                  },
                ]}
              />
            </Panel>
          )}
          {showHeatmap && (
            <Panel
              title="Context performance heatmap"
              info="Matrix of input token lengths versus concurrency levels. Switch metrics to spot bottlenecks."
              action={
                <Select
                  value={heatMetric}
                  options={{
                    ttft: 'TTFT P50 (ms)',
                    rate: 'Output tok/s',
                    hit: 'Cache read %',
                  }}
                  set={(v) => setHeatMetric(v as typeof heatMetric)}
                />
              }
            >
              <HeatmapChart
                xLabels={distinctTargets.map((n) => num(n))}
                yLabels={distinctLevels.map((n) => n + '×')}
                data={heatData}
                unit={heatMetric === 'ttft' ? 'ms' : heatMetric === 'rate' ? 'tok/s' : '%'}
              />
            </Panel>
          )}
        </div>
      )}

      {/* Compact inline reply length & prompt processing strip */}
      <ReplyLength s={s} plan={p} />
      <div className="card pad">
        <div className="request-timing" style={{ margin: 0 }}>
          <div>
            <small className="inline-title">
              P50 TTFB
              <InfoTip text="Median time to first byte from dispatch." />
            </small>
            <strong>{ms(s.ttfb.p50)}</strong>
          </div>
          <div>
            <small className="inline-title">
              P50 byte→text
              <InfoTip text="Median gap between first byte and first visible token." />
            </small>
            <strong>{ms(s.byteToText.p50)}</strong>
          </div>
          <div>
            <small className="inline-title">
              Prefill tok/s
              <InfoTip text="Provider-timed input processing speed for newly processed tokens." />
            </small>
            <strong>
              {s.unknownCache && '≈ '}
              {num(s.prompt.p50)}
            </strong>
          </div>
          <div>
            <small className="inline-title">
              Input / TTFT
              <InfoTip text="Input tokens divided by TTFT. Includes cache reuse, queueing, and network." />
            </small>
            <strong>{num(s.inputRate.p50)}</strong>
          </div>
          <div>
            <small className="inline-title">
              Cache read
              <InfoTip text="Reported share of input tokens served from prompt cache." />
            </small>
            <strong>{pct(s.hit)}</strong>
          </div>
          <div>
            <small className="inline-title">
              Thinking
              <InfoTip text="Thinking parameter configured for this benchmark." />
            </small>
            <strong>{thinkingLabel(p)}</strong>
          </div>
        </div>
        <ThinkingMetrics rows={s.ok} />
      </div>

      {(p.monitor || p.prom_url || r.samples.length > 0) && <Hardware r={r} />}
      <Energy energy={r.energy} />

      {/* Detailed tables hidden behind View details */}
      <DetailsPanel
        title="Performance by group"
        summaryLabel="View details"
        info="Measured calls only. Goodput requires all configured latency targets."
      >
        <Table
          heads={[
            'Input',
            'Level',
            'OK',
            'Mean visible',
            ...(p.target_output ? ['Reached'] : []),
            'Req/s',
            'Tok/s',
            'Prefill',
            'TTFB P50',
            'Byte→text',
            'TTFT P50',
            'TTFT P95',
            'TPOT P50',
            ...(s.estimatedTpot.count ? ['Est. TPOT'] : []),
            'Good req/s',
            'Cached',
            s.gradedAccuracy == null ? 'Recall' : 'Accuracy',
          ]}
          rows={g.map((a) => [
            num(a.target),
            a.level + '×',
            a.ok.length + ' / ' + a.r.length,
            num(a.actual.mean),
            ...(p.target_output
              ? [a.reached == null ? '—' : a.reached + ' / ' + a.actual.count]
              : []),
            num(a.rps, 2),
            num(a.rate),
            num(a.prompt.p50),
            ms(a.ttfb.p50),
            ms(a.byteToText.p50),
            ms(a.ttft.p50),
            ms(a.ttft.p95),
            ms(a.tpot.p50),
            ...(s.estimatedTpot.count ? [ms(a.estimatedTpot.p50)] : []),
            num(a.good, 2),
            pct(a.hit),
            pct(a.gradedAccuracy ?? a.accuracy),
          ])}
        />
      </DetailsPanel>

      <DetailsPanel
        title="Latency & speed distributions"
        summaryLabel="View details"
        info="Full percentile breakdown (min, mean, P50, P90, P95, P99, max) across successful measurements."
      >
        <Table
          heads={['Metric', 'Samples', 'Min', 'Mean', 'P50', 'P90', 'P95', 'P99', 'Max']}
          rows={dists.map(([label, k]) => {
            const d = dist(measured, k)
            return [
              label,
              d.count,
              ...[d.min, d.mean, d.p50, d.p90, d.p95, d.p99, d.max].map((n) => num(n, 2)),
            ]
          })}
        />
      </DetailsPanel>

      {s.r.length > 0 && (
        <DetailsPanel
          title="Context & cache evidence"
          summaryLabel="View details"
          info="Provider-reported cache reads are required to confirm reuse. Latency changes alone are inconclusive."
        >
          <Table
            heads={[
              'Group',
              'Input mean',
              'Cached',
              'Read %',
              'First TTFT',
              'Later P50',
              'Change',
              'Evidence',
            ]}
            rows={g.map((a) => {
              const b = [...a.ok].sort((x, y) => x.start_ms - y.start_ms)
              const first = b[0]?.ttft,
                next = dist(b.slice(1), 'ttft').p50
              return [
                '#' + a.n,
                num(dist(a.ok, 'input_tokens').mean),
                num(a.cached),
                pct(a.hit),
                ms(first),
                ms(next),
                first && next != null ? pct(((next - first) * 100) / first) : '—',
                a.cached == null ? 'Incomplete' : a.cached > 0 ? 'Reads reported' : 'Zero reads',
              ]
            })}
          />
          {[
            'mutate',
            'progressive',
            'pressure',
            'shared',
            'identical',
            'expiry',
            'generated',
            'parallel',
          ].includes(p.mode) && (
            <div style={{ marginTop: 14 }}>
              <Table
                heads={[
                  'Variant',
                  'Calls',
                  'Mean input',
                  'Mean cached',
                  'P50 TTFT',
                  'P95 TTFT',
                  'Read %',
                ]}
                rows={[...new Set(s.ok.map((a) => a.variant))].map((name) => {
                  const a = stats(
                    s.ok.filter((x) => x.variant === name),
                    p,
                  )
                  return [
                    name,
                    a.ok.length,
                    num(dist(a.ok, 'input_tokens').mean),
                    num(dist(a.ok, 'cached_tokens').mean),
                    ms(a.ttft.p50),
                    ms(a.ttft.p95),
                    pct(a.hit),
                  ]
                })}
              />
            </div>
          )}
        </DetailsPanel>
      )}
    </>
  )
}

type ResultProps = {
  actions?: React.ReactNode
  run: Run
  offline: boolean
  control?: (a: string) => void
  reuse?: () => void
  notify: (m: string) => void
}

export function Results({ run: r, actions, offline, control, reuse, notify }: ResultProps) {
  const [targets, adjust] = useState({ ttft: String(r.plan.ttft), tpot: String(r.plan.tpot) })
  const p = useMemo(
    () =>
      r.legacy
        ? {
            ...r.plan,
            ttft: Number(targets.ttft) > 0 ? Number(targets.ttft) : r.plan.ttft,
            tpot: Number(targets.tpot) > 0 ? Number(targets.tpot) : r.plan.tpot,
          }
        : r.plan,
    [r.legacy, r.plan, targets],
  )
  const display = r.legacy ? { ...r, plan: p } : r
  const [tab, set] = useState('Performance')
  const [requestFilter, filterRequests] = useState('all')
  const issues = useMemo(() => summarizeIssues(r.rows), [r.rows])
  const log = useRef<HTMLDivElement>(null)

  function openIssue(key: string) {
    filterRequests(key)
    set('Requests')
    requestAnimationFrame(() => log.current?.focus())
  }

  const graded = r.rows.filter(row => row.phase === 'measure' && row.grade)
  const correct = graded.filter(row => row.grade === 'correct').length
  const tabs = [
    'Performance',
    'Tokens & cost',
    ...(r.experiment ||
    r.rows.some((row) => row.grade || row.scheduled_ms != null || row.phase === 'drop')
      ? ['Experiment']
      : []),
    ...(r.rows.some(
      (row) =>
        row.first_generated_ms != null ||
        row.visible_tokens_delta != null ||
        row.draft_tokens != null,
    )
      ? ['Streaming']
      : []),
    'Requests',
    'Configuration',
  ]
  const inProgress = active(r) && !offline && !!control
  const n = r.rows.filter((x) => x.phase === 'measure').length
  const dropped = r.rows.filter((x) => x.phase === 'drop').length
  const show = tab
  const advice = capacityAdvice(r)

  return (
    <>
      <div className="runbar">
        <div className="identity">
          <div className="identity-top">
            <h2>{p.name}</h2>
            <span className={'badge ' + r.state}>{r.state}</span>
          </div>
          <div className="identity-meta">
            <span className="model-id">{p.model}</span>
            <span className="sep">·</span>
            {r.legacy ? (
              <span>{r.detail}</span>
            ) : (
              <>
                <span>{modes[p.mode]}</span>
                <span className="sep">·</span>
                <span>{r.id ? date(r.id) : 'Date unavailable'}</span>
              </>
            )}
            {n > 0 && (
              <>
                <span className="sep">·</span>
                <span>
                  {num(n, 0)} {n === 1 ? 'request' : 'requests'}
                </span>
              </>
            )}
          </div>
        </div>
        <div className="flex">
          {inProgress && (
            <>
              {['running', 'paused'].includes(r.state) && (
                <button onClick={() => control(r.state === 'paused' ? 'resume' : 'pause')}>
                  {r.state === 'paused' ? <Play /> : <Pause />}
                  {r.state === 'paused' ? 'Resume' : 'Pause'}
                </button>
              )}
              <button className="danger" onClick={() => control('stop')}>
                <Square />
                Stop
              </button>
            </>
          )}
          {!inProgress && !offline && !r.legacy && reuse && r.id !== 0 && (
            <button onClick={reuse}>
              <RotateCcw />
              Reuse
            </button>
          )}
          {r.id !== 0 && (
            <label className="button export">
              <ArrowDownToLine />
              Export
              <select
                aria-label="Export format"
                value=""
                onChange={(e) => save(r, e.target.value).catch((err) => notify(err.message))}
              >
                <option value="" disabled>
                  Export format
                </option>
                <option value="json">JSON</option>
                <option value="jsonl">Request metrics · JSONL</option>
                <option value="csv">CSV</option>
                {!offline && <option value="html">Offline HTML</option>}
              </select>
            </label>
          )}
          {actions}
        </div>
      </div>

      {r.legacy && (
        <details className="target-settings">
          <summary>
            Latency targets &middot; TTFT {p.ttft} ms / TPOT {p.tpot} ms
          </summary>
          <section className="card pad flex cli-targets">
            <div>
              <h3>Latency targets</h3>
              <small>Applies to this view only</small>
            </div>
            {(['ttft', 'tpot'] as const).map((key) => (
              <label key={key}>
                {key === 'ttft' ? 'TTFT (ms)' : 'TPOT (ms)'}
                <input
                  type="number"
                  min="1"
                  value={targets[key]}
                  onChange={(e) => adjust({ ...targets, [key]: e.target.value })}
                  onBlur={() => adjust({ ...targets, [key]: String(p[key]) })}
                />
              </label>
            ))}
            <button
              onClick={() => adjust({ ttft: String(r.plan.ttft), tpot: String(r.plan.tpot) })}
            >
              Reset
            </button>
          </section>
        </details>
      )}

      {graded.length > 0 && (
        <section className="card pad setup-top">
          <div>
            <h2>Answer accuracy · {pct(100 * correct / graded.length)}</h2>
            <p>{correct} of {graded.length} graded responses correct · {graded.filter(row => row.grade === 'incorrect').length} incorrect · {graded.filter(row => row.grade === 'unparsed').length} unparsed · {graded.filter(row => row.grade === 'error').length} errors</p>
          </div>
          <button onClick={() => set('Experiment')}>View grading breakdown</button>
        </section>
      )}

      {!r.legacy && r.id !== 0 && r.state !== 'completed' && (
        <div className="card pad progress">
          <div className="heading tight">
            <b>{r.detail}</b>
            <small>
              {n} measured{dropped > 0 && ' · ' + dropped + ' dropped'} / {r.preview.measured}{' '}
              planned · {r.active} active · {num(r.elapsed)}s
            </small>
          </div>
          <progress value={n + dropped} max={Math.max(1, r.preview.measured)} />
          <div className="progress-line">
            <span>
              {num(r.tokens)} tokens{p.budget ? ' / ' + num(p.budget) : ''} ·{' '}
              {p.prices.enabled ? money(r.spend + r.hourly, p.prices) : 'Pricing off'}
            </span>
            <span>{r.rows.length} records</span>
          </div>
        </div>
      )}

      {advice && <div className="insight-strip"><strong>Capacity</strong><span>{advice}</span></div>}
      {show !== 'Requests' && <IssueSummary issues={issues} open={openIssue} />}

      <div className="tabs">
        {tabs.map((t) => (
          <button
            key={t}
            className={show === t ? 'chosen' : ''}
            onClick={() => {
              filterRequests('all')
              set(t)
            }}
          >
            {t}
          </button>
        ))}
      </div>

      {show === 'Performance' ? (
        <Performance r={display} />
      ) : show === 'Experiment' ? (
        <ExperimentReport r={display} />
      ) : show === 'Streaming' ? (
        <StreamingReport r={display} />
      ) : show === 'Tokens & cost' ? (
        <Usage r={r} />
      ) : show === 'Requests' ? (
        <div ref={log} tabIndex={-1} className="request-log">
          {requestFilter !== 'all' && (
            <button className="link" onClick={() => set('Performance')}>
              ← Back to performance
            </button>
          )}
          {requestFilter === 'all' && r.rows.length > 1 && <RequestTimeline run={display} />}
          <Requests run={display} key={requestFilter} initial={requestFilter} />
        </div>
      ) : (
        <DetailsPanel title="Saved configuration" summaryLabel="JSON snapshot" defaultOpen>
          <pre>{JSON.stringify(r.legacy?.config ?? p, null, 2)}</pre>
        </DetailsPanel>
      )}
    </>
  )
}
