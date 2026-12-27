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
  Layers,
  Server,
  ArrowUpRight,
} from 'lucide-react'
import {
  stats,
  byteToText,
  deliveryMetrics,
  thinkingLabel,
  download,
  explainResults,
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
import { Select } from './editor'
import { cause, issueKey, summarizeIssues } from './issues'
import { Chart, Panel, Table, Metrics } from './charts'
import { ExperimentReport, StreamingReport, RequestDiagnostics, Energy } from './analysis'
export { Chart, Panel, Table, Metrics } from './charts'

const ms = (v: number | null) => (v != null ? num(v) + ' ms' : '—')
const pct = (v: number | null) => (v != null ? num(v) + '%' : '—')
const signed = (n: number) => (n > 0 ? '+' : '') + num(n)
function ModelResponse({ row }: { row: Row }) {
  const [escaped, setEscaped] = useState(false)
  const reply = row.response
  if (typeof reply !== 'string')
    return (
      <p>
        Response text was not saved. Enable Save model responses in Quick setup for future runs.
      </p>
    )
  if (!reply.length) return <p>No visible response was received.</p>
  return (
    <section className="model-response">
      <div className="heading">
        <h3>Model response</h3>
        <div className="flex">
          <label className="check">
            <input
              type="checkbox"
              checked={escaped}
              onChange={(e) => setEscaped(e.target.checked)}
            />
            Show escapes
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
      {row.response_truncated && (
        <small>Only the beginning was saved because the report reached its text limit.</small>
      )}
      {row.finish_reason === 'length' && <small>The server stopped at a length limit.</small>}
    </section>
  )
}

function ThinkingMetrics({ rows, single = false }: { rows: Row[]; single?: boolean }) {
  const row = single ? rows[0] : undefined
  const meta = row?.stream_metadata
  const fields = (values: unknown) =>
    Array.isArray(values) && values.length ? values.join(', ') : 'None observed'
  const metric = (key: string, label: string, source: string, unit = '') => {
    const d = dist(rows, key)
    return (
      <div>
        <small>{label}</small>
        <strong>{d.count ? num(d.p50) + unit : '—'}</strong>
        <small>
          {d.count ? source + (single ? '' : ' · ' + d.count + ' samples') : 'Unavailable'}
        </small>
      </div>
    )
  }
  const hasEstimate = rows.some((a) => Number.isFinite(a.estimated_reasoning_tokens))
  const providerTime = rows.some((a) => Number.isFinite(a.reasoning_ms))
  const providerRate = rows.some((a) => Number.isFinite(a.reasoning_tokens_per_second))
  return (
    <section className="thinking-metrics">
      <h3>{single ? 'Thinking' : 'Thinking · P50 per successful reply'}</h3>
      <div className="request-timing">
        {metric('reasoning_tokens', 'Thinking tokens', 'Measured · provider')}
        {hasEstimate &&
          metric('estimated_reasoning_tokens', 'Thinking tokens', 'Estimated · tokenizer')}
        {providerTime && metric('reasoning_ms', 'Thinking time', 'Measured · provider', ' ms')}
        {metric('reasoning_window_ms', 'Reasoning to answer', 'Measured · stream', ' ms')}
        {providerRate &&
          metric('reasoning_tokens_per_second', 'Thinking tok/s', 'Measured · provider')}
        {(!providerRate || rows.some((a) => a.estimated_reasoning_tokens_per_second != null)) &&
          metric('estimated_reasoning_tokens_per_second', 'Thinking tok/s', 'Estimated')}
        {metric('reasoning_events', 'Reasoning events', 'Measured · stream')}
      </div>
      <small>
        {hasEstimate &&
          'Estimated tokens subtract locally tokenized answer text from completion usage. Formatting can affect this count. '}
        {row &&
          row.reasoning_tokens == null &&
          !hasEstimate &&
          'The provider supplied no recognized thinking count. '}
        {row &&
          row.reasoning_events > 0 &&
          row.reasoning_tokens == null &&
          !hasEstimate &&
          'Estimation needs a matching tokenizer and completion usage on a successful text reply. '}
        The stream interval starts at the first explicit reasoning event and ends at the first
        visible answer. Empty events and time before the answer alone cannot establish thinking
        time.
      </small>
      {meta && (
        <details>
          <summary>Stream diagnostics</summary>
          <div>Empty deltas before text · {num(meta.empty_deltas_before_text)}</div>
          <div>Recognized reply fields · {fields(meta.delta_fields)}</div>
          <div>Recognized usage fields · {fields(meta.usage_fields)}</div>
          {meta.other_fields && <div>Additional fields were omitted for privacy.</div>}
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
        <small>First byte</small>
        <strong>{ms(row.ttfb)}</strong>
      </div>
      <div>
        <small>First visible token</small>
        <strong>{ms(row.ttft)}</strong>
      </div>
      <div>
        <small>Byte to text</small>
        <strong>{ms(byteToText(row))}</strong>
      </div>
      <div>
        <small>Events before text</small>
        <strong>{num(row.events_before_text)}</strong>
      </div>
      {d.content_latency_ms != null && (
        <>
          <div>
            <small>Time to last text</small>
            <strong>{ms(d.content_latency_ms)}</strong>
          </div>
          <div>
            <small>Stream tail</small>
            <strong>{ms(d.stream_tail_ms)}</strong>
          </div>
          <div>
            <small>Tok/s to last text</small>
            <strong>{num(d.content_output_tok_per_sec, 2)}</strong>
          </div>
          <div>
            <small>{d.estimated_tpot_ms == null ? 'Time per token' : 'Estimated TPOT'}</small>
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
  const local = s.ok.filter((r) => r.output_source === 'tokenizer').length
  const truncated = s.ok.filter((r) => r.finish_reason === 'length').length
  const noText = s.r.filter((r) => r.error === 'length_before_text').length
  return (
    <section className="card reply-length" aria-label="Output length comparison">
      <div className="length-summary">
        <div>
          <h3>Visible output</h3>
          <small>Tokens per successful reply</small>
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
          <small>Difference</small>
          <strong>{mean == null ? '—' : signed(mean - target)}</strong>
        </div>
        <div>
          <small>Reached target</small>
          <strong>{count ? s.reached + ' / ' + count : '—'}</strong>
        </div>
      </div>
      <div className="length-track">
        <div style={{ width: (mean == null ? 0 : Math.min(100, (100 * mean) / target)) + '%' }} />
      </div>
      <small>
        {count
          ? num(count) +
            ' of ' +
            num(s.ok.length) +
            ' replies counted · ' +
            num(count - local) +
            ' provider · ' +
            num(local) +
            ' local tokenizer'
          : s.ok.length
            ? 'Visible counts unavailable. Enable streamed usage or upload a matching tokenizer.'
            : 'No successful replies to compare yet.'}
        {' · '}Completion limit {plan.max_output == null ? 'set by model' : num(plan.max_output)}
        {truncated > 0 && ' · ' + truncated + ' ended at the limit'}
        {noText > 0 && ' · ' + noText + ' reached the cap without visible text'}
      </small>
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
                {row.finish_reason && <span>Finish reason · {row.finish_reason}</span>}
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
      subtitle={
        phase === 'issue' && data.length
          ? cause(data[0])[0] + ' · select a status for details'
          : 'Select a request for the saved response, timing and usage'
      }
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
                ...Object.fromEntries(p.levels.map((n) => [n, n + '× concurrency'])),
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
              newest: 'Newest first',
              ttfb: 'Highest first-byte time',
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
                    drop: 'Dropped arrivals',
                  }),
              errors: 'Errors & cancellations',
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
          'Response',
          'First byte',
          'First visible token',
          'Byte to text',
          ...(run.legacy ? ['Targets'] : []),
          ...(p.target_output ? ['Output target'] : []),
          'Actual visible',
          ...(p.target_output ? ['Difference'] : []),
          'Finish',
          'Completion / cap',
          'HTTP',
          'Input target',
          'Input',
          'Cached',
          'Reasoning',
          'Prompt tok/s',
          'Input / TTFT (tok/s)',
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
              View reply <ArrowUpRight />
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
          num(r.sampled_input ?? r.target),
          num(r.input_tokens),
          num(r.cached_tokens),
          num(r.reasoning_tokens),
          num(promptMetrics(r).prompt),
          num(promptMetrics(r).inputRate),
          ms(r.latency),
          money(r.cost?.total, p.prices),
        ])}
      />
      {!['Embeddings', 'Rerank'].includes(p.provider) &&
        data.some(
          (r) => r.status === 'ok' && r.output_tokens == null && r.local_visible != null,
        ) && (
          <small>
            ≈ uses a character estimate. Estimates are excluded from target comparisons and
            throughput.
          </small>
        )}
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
                {selected.trial && ' · Trial ' + selected.trial}
              </h2>
              <button autoFocus aria-label="Close request details" onClick={() => inspect(null)}>
                <X />
              </button>
            </div>
            <RequestTiming row={selected} />
            <RequestDiagnostics row={selected} />
            <ThinkingMetrics rows={[selected]} single />
            <ModelResponse row={selected} />
            {selected.target_output != null && (
              <div className="note">
                Visible output · {num(selected.output_tokens)} actual /{' '}
                {num(selected.target_output)} target
                {selected.target_delta != null
                  ? ' (' + signed(selected.target_delta) + ')'
                  : ''} ·{' '}
                {selected.output_source === 'tokenizer'
                  ? 'Local tokenizer'
                  : selected.output_tokens == null
                    ? 'Count unavailable'
                    : 'Provider usage'}
              </div>
            )}
            {selected.status !== 'ok' && (
              <section className="issue-summary">
                <b>{cause(selected)[0]}</b>
                <div className="issue-code">
                  {selected.http_status != null && <span>HTTP {selected.http_status}</span>}
                  <code>{selected.error || selected.status}</code>
                  {selected.finish_reason && <span>Finish reason · {selected.finish_reason}</span>}
                </div>
                {selected.reasoning_events > 0 && (
                  <p>
                    Reasoning appeared in {num(selected.reasoning_events)} response{' '}
                    {selected.reasoning_events === 1 ? 'event' : 'events'}.
                  </p>
                )}
                {selected.completion_tokens != null && (
                  <p>
                    {num(selected.completion_tokens)} completion tokens
                    {selected.cap != null ? ' of ' + num(selected.cap) + ' allowed' : ''}
                    {selected.content_events != null
                      ? ' · ' + num(selected.content_events) + ' visible text events'
                      : ''}
                    {selected.reasoning_tokens == null
                      ? ' · Reasoning tokens unreported'
                      : ' · ' + num(selected.reasoning_tokens) + ' reasoning tokens'}
                  </p>
                )}
                <p>{cause(selected)[1]}</p>
              </section>
            )}
            {Object.entries(selected)
              .filter(([k]) => !['response', 'response_truncated', 'stream_metadata'].includes(k))
              .map(([k, v]) => (
                <div className="pair" key={k}>
                  <small>{k.replaceAll('_', ' ')}</small>
                  <b>{typeof v === 'object' && v ? JSON.stringify(v) : String(v ?? '—')}</b>
                </div>
              ))}
          </div>
        </div>
      )}
    </Panel>
  )
}
function Usage({ r }: { r: Run }) {
  const rows = r.rows.filter((row) => row.phase !== 'drop'),
    p = r.plan.prices
  const total = known(rows, (r) => r.cost?.total),
    hit = known(rows, (r) => r.cached_tokens),
    input = known(rows, (r) => r.input_tokens)
  const stages = ['measure', 'prepare', 'pressure', 'warmup', 'retry'].filter((s) =>
    rows.some((r) => r.phase === s),
  )
  const labels = [
    'Standard input',
    'Cache reads',
    'Cache writes',
    'Visible / other output',
    'Reasoning',
  ]
  const values = ['input', 'cached', 'write', 'output', 'reasoning'].map((k) =>
    known(rows, (r) => r.cost?.[k]),
  )
  const max = Math.max(...values.map((v) => v || 0), 1e-10)
  const measured = rows
    .filter((a) => a.phase === 'measure')
    .sort((a, b) => a.start_ms + (a.clockOffset ?? 0) - b.start_ms - (b.clockOffset ?? 0))
  return (
    <>
      <Metrics
        items={[
          ['Input tokens', num(input), num(hit) + ' cached', <Database />],
          [
            'Completion tokens',
            num(known(rows, (r) => r.completion_tokens)),
            num(known(rows, (r) => r.reasoning_tokens)) + ' reasoning',
            <Layers />,
          ],
          [
            'Estimated cost',
            money(total == null ? null : total + r.hourly, p),
            p.enabled ? p.name : 'Pricing disabled',
            <Coins />,
          ],
          [
            'Read savings',
            money(
              known(rows, (r) => r.cost?.saved),
              p,
            ),
            'Relative to standard input',
            <ChartNoAxesCombined />,
          ],
        ]}
      />
      <Panel
        title="Context growth & cache reuse"
        subtitle="Measured requests in dispatch order · hover for individual counts"
      >
        <Chart
          labels={measured.map(
            (a, i) => '#' + (i + 1) + ' · ' + a.variant + (a.turn > 1 ? ' · turn ' + a.turn : ''),
          )}
          series={[
            { name: 'Provider input', data: measured.map((a) => a.input_tokens) },
            { name: 'Cached input', data: measured.map((a) => a.cached_tokens) },
            { name: 'Target', data: measured.map((a) => a.target) },
            {
              name: r.plan.tokenizer ? 'Local tokenizer' : 'Local estimate',
              data: measured.map((a) => a.local_input),
            },
          ]}
          unit="tokens"
        />
        <p>
          Local counts cover message content.{' '}
          {r.plan.tokenizer
            ? 'The selected tokenizer counts each message separately.'
            : 'The estimate assumes four characters per token.'}{' '}
          Provider input also includes chat formatting. Missing cache counts do not prove
          recomputation.
        </p>
      </Panel>
      <div className="split">
        <Panel title="Estimated charges" subtitle="All attempts · configured rates">
          {labels.map((label, i) => (
            <div className="bar" key={label}>
              <span>{label}</span>
              <div>
                <i style={{ width: (100 * (values[i] || 0)) / max + '%' }} />
              </div>
              <b>{money(values[i], p)}</b>
            </div>
          ))}
          <div className="pair">
            <small>Compute time</small>
            <b>{p.enabled ? money(r.hourly, p) : '—'}</b>
          </div>
        </Panel>
        <Panel title="Usage coverage" subtitle="Missing fields stay unavailable">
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
                {rows.filter((r) => r[k] != null).length} / {rows.length} attempts
              </b>
            </div>
          ))}
        </Panel>
      </div>
      <Panel
        title="Token ledger"
        subtitle="Completion includes reasoning where reported. Uncached input includes cache writes."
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
            const a = rows.filter((r) => r.phase === s)
            return [
              s,
              a.length,
              num(known(a, (r) => r.input_tokens)),
              num(known(a, (r) => r.cached_tokens)),
              num(
                known(a, (r) =>
                  r.cached_tokens != null ? r.input_tokens - r.cached_tokens : null,
                ),
              ),
              ...[
                'cache_write_tokens',
                'output_tokens',
                'reasoning_tokens',
                'completion_tokens',
              ].map((k) => num(known(a, (r) => r[k]))),
              money(
                known(a, (r) => r.cost?.total),
                p,
              ),
            ]
          })}
        />
        {p.enabled ? (
          <p>
            Costs use USD rates per million tokens. Input {num(p.input, 5)}, read {num(p.cached, 5)}
            , write {num(p.write, 5)}, output {num(p.output, 5)}, reasoning{' '}
            {num(p.reasoning ?? p.output, 5)}.{' '}
            {p.currency === 'INR' ? '₹' + p.inr + ' per USD.' : ''}
          </p>
        ) : (
          <p>Enable pricing in the benchmark editor to estimate charges for future runs.</p>
        )}
        {rows.some((r) => r.cost?.assumed) && (
          <p className="warn">
            Some cache or reasoning fields are missing. Those tokens use standard input or output
            rates.
          </p>
        )}
        {p.enabled && total == null && (
          <p>
            Known token charges total{' '}
            {money(
              sum(rows, (r) => r.cost?.total),
              p,
            )}
            . The complete cost is unavailable.
          </p>
        )}
      </Panel>
    </>
  )
}
function Hardware({ r }: { r: Run }) {
  const last = r.samples.at(-1)
  const labels = r.samples.map((s) => num(s.time) + 's')
  return (
    <Panel
      title="Hardware & server"
      subtitle="Local machine samples every two seconds · server counters are shared across clients"
    >
      {last ? (
        <>
          <div className="split">
            <Chart
              labels={labels}
              series={[
                { name: 'CPU %', data: r.samples.map((s) => s.cpu) },
                { name: 'GPU 0 %', data: r.samples.map((s) => s.devices?.[0]?.gpu) },
              ]}
            />
            <div>
              <div className="pair">
                <small>RAM · MiB</small>
                <b>
                  {num(last.ram)} / {num(last.ram_total)}
                </b>
              </div>
              {last.devices?.map((d: Row, i: number) => (
                <div key={i} className="pair">
                  <small>GPU {i} · VRAM · power</small>
                  <b>
                    {num(d.gpu)}% · {num(d.vram)} / {num(d.capacity)} MiB · {num(d.watts)} W
                    {d.temperature_c != null && ' · ' + num(d.temperature_c) + ' °C'}
                  </b>
                </div>
              ))}
              {!last.devices?.length && <p>NVIDIA telemetry unavailable.</p>}
              {Object.entries(last.server || {}).map(([k, v]) => (
                <div key={k} className="pair">
                  <small>{k}</small>
                  <b>{num(v as number, 4)}</b>
                </div>
              ))}
              {r.plan.prom_url && !Object.keys(last.server || {}).length && (
                <p>No supported server metrics received.</p>
              )}
            </div>
          </div>
        </>
      ) : (
        <p>Waiting for telemetry. Short runs may end before the first sample.</p>
      )}
    </Panel>
  )
}
function Performance({ r }: { r: Run }) {
  const p = r.plan
  const [metric, set] = useState('ttft')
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
  const p95 = dist(ordered, metric).p95
  const dists = [
    ['Time to first byte', 'ttfb'],
    ['Time to first visible token', 'ttft'],
    ['First byte to visible text', 'byte_to_text_ms'],
    ['End-to-end latency', 'latency'],
    ['Time to last text', 'content_latency_ms'],
    ['Stream tail', 'stream_tail_ms'],
    ['Tok/s to last text per request', 'content_output_tok_per_sec'],
    ['Time per output token', 'tpot'],
    ['Estimated TPOT (first chunk assumed to be one token)', 'estimated_tpot_ms'],
    ['Longest stream gap', 'longest_gap_ms'],
    ['Decode tokens/s', 'decode'],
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
  if (['Embeddings', 'Rerank'].includes(p.provider)) {
    return (
      <>
        <Metrics
          items={[
            ['Requests/s', num(s.rps, 3), 'Successful retrievals', <Activity />],
            ['First byte', ms(s.ttfb.p50), 'Median time to first byte', <Timer />],
            ['Latency', ms(s.latency.p95), 'P95 · end to end', <Clock3 />],
            [
              'Success rate',
              pct(s.r.length ? (100 * s.ok.length) / s.r.length : null),
              num(s.ok.length) + ' of ' + num(s.r.length) + ' measured',
              <CheckCheck />,
            ],
          ]}
        />
        <Panel
          title={p.provider === 'Embeddings' ? 'Embedding requests' : 'Reranking requests'}
          subtitle="Successful requests in dispatch order · end-to-end latency"
        >
          <Chart
            labels={ordered.map((_, i) => '#' + (i + 1))}
            series={[{ name: 'Latency', data: ordered.map((v) => v.latency) }]}
            unit="ms"
          />
          <p>
            Retrieval does not generate answer text. First-token timing and output speed are
            unavailable. Reports omit vectors and ranked passages.
          </p>
        </Panel>
        <Panel title="Performance by group">
          <Table
            heads={[
              'Input target',
              'Concurrency',
              'Successful',
              'Req/s',
              'P50 latency',
              'P95 latency',
              'P99 latency',
              'Mean input tokens',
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
        </Panel>
        {(p.monitor || p.prom_url || r.samples.length > 0) && <Hardware r={r} />}
        <Energy energy={r.energy} />
      </>
    )
  }
  return (
    <>
      <Metrics
        items={[
          ['Throughput', num(s.rate), 'Visible tok/s · full window', <Activity />],
          ['First visible token', ms(s.ttft.p50), 'P50 · ' + ms(s.ttft.p95) + ' P95', <Timer />],
          ['Latency', ms(s.latency.p95), 'P95 · end to end', <Clock3 />],
          [
            'Success rate',
            pct(s.r.length ? (s.ok.length / s.r.length) * 100 : null),
            num(s.ok.length) + ' of ' + num(s.r.length) + ' measured',
            <CheckCheck />,
          ],
        ]}
      />
      <section className="card reply-length">
        <div className="heading">
          <h3>Response timing</h3>
          <small>Thinking · {thinkingLabel(p)}</small>
        </div>
        {s.r.length === 1 ? (
          <>
            <RequestTiming row={s.r[0]} />
            <ThinkingMetrics rows={s.r} single />
            {typeof s.r[0].response === 'string' && <ModelResponse row={s.r[0]} />}
          </>
        ) : (
          <div className="request-timing">
            <div>
              <small>P50 first byte</small>
              <strong>{ms(s.ttfb.p50)}</strong>
            </div>
            <div>
              <small>P50 first visible token</small>
              <strong>{ms(s.ttft.p50)}</strong>
            </div>
            <div>
              <small>P50 byte to text</small>
              <strong>{ms(s.byteToText.p50)}</strong>
            </div>
            <div>
              <small>Paired samples</small>
              <strong>
                {s.byteToText.count} / {s.ok.length}
              </strong>
            </div>
          </div>
        )}
        {s.r.length > 1 && <ThinkingMetrics rows={s.ok} />}
        <small>
          Both clocks start at dispatch. The first byte may carry metadata. The first visible token
          requires streamed answer text.
          {s.streamTail.count > 0 &&
            ' End-to-end latency includes the stream tail from the last text to completion. Tok/s to last text excludes that tail.'}
          {s.estimatedTpot.count > 0 &&
            ' When the first chunk size is missing, estimated TPOT assumes one token in that chunk. Goodput requires measured TPOT.'}
          {s.r.length > 1 &&
            s.r.some((row) => row.response) &&
            ' Open Requests to read individual replies.'}
        </small>
      </section>
      {r.id !== 0 && !active(r) && filter === 'all' && (
        <div className="note interpretation">
          <b>What this run shows</b>
          <div>{explainResults(r, s, all)}</div>
        </div>
      )}
      <section className="card reply-length prompt-speed">
        <div className="length-summary">
          <div>
            <h2>Prompt processing</h2>
            <small>Input tokens per second</small>
          </div>
          <div>
            <small>Median prefill</small>
            <strong>
              {s.unknownCache && '≈ '}
              {num(s.prompt.p50)}
            </strong>
          </div>
          <div>
            <small>Mean prefill</small>
            <strong>
              {s.unknownCache && '≈ '}
              {num(s.prompt.mean)}
            </strong>
          </div>
          <div>
            <small>Timed prompts</small>
            <strong>
              {s.prompt.count} / {s.ok.length}
            </strong>
          </div>
          <div>
            <small>Median input / TTFT</small>
            <strong>{num(s.inputRate.p50)}</strong>
          </div>
        </div>
        <small>
          {s.prompt.count === 0
            ? 'No usable provider prefill timing yet. '
            : s.unknownCache
              ? 'Some cache counts are missing. Prefill speed may be overstated. '
              : 'Prefill uses provider timing for newly processed tokens. '}
          Input / TTFT includes cache effects, queueing and network time.
        </small>
      </section>
      <ReplyLength s={s} plan={p} />
      {r.legacy && (
        <div className="flex">
          <button disabled={!best} onClick={() => best && focus(String(best.n))}>
            {best
              ? 'Best goodput · ' + best.level + '× concurrency · ' + num(best.good, 2) + ' req/s'
              : 'No confirmed goodput'}
          </button>
          {filter !== 'all' && <button onClick={() => focus('all')}>Show all levels</button>}
        </div>
      )}
      <div className="split">
        <Panel
          title="Output throughput"
          subtitle={
            sweep ? 'By test group · tokens/s' : 'Per request · visible tokens / total seconds'
          }
          action={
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
          }
        >
          <Chart
            labels={labels}
            series={[
              {
                name: sweep ? 'Tokens / second' : 'Effective tokens / second',
                data: sweep ? g.map((v) => v.rate) : perf,
              },
            ]}
            unit="tok/s"
          />
        </Panel>
        <Panel
          title="Response time"
          subtitle={sweep ? 'Latency percentiles · ms' : 'By request · ms'}
          action={
            <Select
              value={metric}
              options={{
                ttfb: 'First byte',
                ttft: 'First visible token',
                latency: 'Total latency',
                tpot: 'Per token',
                first_generated_ms: 'First generated',
                second_chunk_ms: 'Second chunk',
                dispatch_lag_ms: 'Dispatch lag',
              }}
              set={set}
            />
          }
        >
          <Chart
            labels={labels}
            series={
              sweep
                ? [
                    { name: 'P50', data: g.map((v) => dist(v.ok, metric).p50) },
                    { name: 'P95', data: g.map((v) => dist(v.ok, metric).p95) },
                  ]
                : [
                    { name: 'Observed', data: ordered.map((a) => a[metric]) },
                    { name: 'P95', data: ordered.map(() => p95) },
                  ]
            }
            unit="ms"
          />
        </Panel>
      </div>
      <Panel
        title="Performance by group"
        subtitle="Measured calls only · goodput requires all configured latency targets"
      >
        <Table
          heads={[
            'Input target',
            'Concurrency',
            'Successful',
            'Mean visible',
            ...(p.target_output ? ['Reached target'] : []),
            'Req/s',
            'Output tok/s',
            'P50 prompt tok/s',
            'P50 input / TTFT',
            'P50 first byte',
            'P95 first byte',
            'P50 byte to text',
            'P50 TTFT',
            'P95 TTFT',
            'P50 TPOT',
            ...(s.estimatedTpot.count ? ['P50 estimated TPOT'] : []),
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
            num(a.inputRate.p50),
            ms(a.ttfb.p50),
            ms(a.ttfb.p95),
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
      </Panel>
      <Panel
        title="Distributions"
        subtitle="Milliseconds unless specified · successful calls with available measurements"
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
        <p>
          TTFT starts at dispatch and ends at the first visible text. TPOT requires a known first
          chunk size and a later text event. Use per-chunk usage, logprobs or a matching local
          tokenizer. Missing usage is shown as —.
        </p>
      </Panel>
      {s.r.length > 0 && (
        <Panel
          title="Context & cache"
          subtitle="Provider usage is the evidence for reuse. Timing differences alone are inconclusive."
        >
          <Table
            heads={[
              'Group',
              'Input mean',
              'Cached tokens',
              'Read share',
              'First TTFT',
              'Later P50',
              'TTFT change',
              'Provider evidence',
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
                a.cached == null
                  ? 'Incomplete'
                  : a.cached > 0
                    ? 'Reads reported'
                    : 'Zero reads reported',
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
            <Table
              heads={[
                'Variant',
                'Calls',
                'Mean input',
                'Mean cached',
                'P50 TTFT',
                'P95 TTFT',
                'Read share',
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
          )}
        </Panel>
      )}
      {(p.monitor || p.prom_url) && <Hardware r={r} />}
      <Energy energy={r.energy} />
    </>
  )
}
type ResultProps = {
  run: Run
  page: string
  offline: boolean
  control: (a: string) => void
  reuse?: () => void
  notify: (m: string) => void
}
export function Results({ run: r, page, offline, control, reuse, notify }: ResultProps) {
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
  const [tab, set] = useState(page === 'Cost analysis' ? 'Tokens & cost' : 'Performance')
  const [requestFilter, filterRequests] = useState('all')
  const issues = useMemo(() => summarizeIssues(r.rows), [r.rows])
  const log = useRef<HTMLDivElement>(null)
  function openIssue(key: string) {
    filterRequests(key)
    set('Requests')
    requestAnimationFrame(() => log.current?.focus())
  }
  const tabs = [
    'Performance',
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
    'Tokens & cost',
    'Requests',
    'Configuration',
  ]
  const inProgress = active(r) && !offline
  const n = r.rows.filter((x) => x.phase === 'measure').length
  const dropped = r.rows.filter((x) => x.phase === 'drop').length
  const show = tab
  return (
    <>
      <div className="runbar">
        <div className="identity">
          <div className="symbol">
            <Server />
          </div>
          <div>
            <h2>
              {p.name}{' '}
              <span className={'badge ' + r.state}>{r.id === 0 ? 'Sample data' : r.state}</span>
            </h2>
            <small>
              {p.model} <em>·</em>{' '}
              {r.legacy ? (
                r.detail
              ) : (
                <>
                  {modes[p.mode]} <em>·</em> {r.id ? date(r.id) : 'Illustration only'}
                </>
              )}
            </small>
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
          <label className="button export">
            <ArrowDownToLine />
            Export
            <select
              aria-label="Export format"
              value=""
              onChange={(e) => save(r, e.target.value).catch((e) => notify(e.message))}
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
        </div>
      </div>
      {r.legacy && (
        <section className="card pad flex cli-targets">
          <div>
            <h2>Latency targets</h2>
            <small>Changes apply to this view only</small>
          </div>
          {(['ttft', 'tpot'] as const).map((key) => (
            <label key={key}>
              {key === 'ttft' ? 'First token (ms)' : 'Per output token (ms)'}
              <input
                type="number"
                min="1"
                value={targets[key]}
                onChange={(e) => adjust({ ...targets, [key]: e.target.value })}
                onBlur={() => adjust({ ...targets, [key]: String(p[key]) })}
              />
            </label>
          ))}
          <button onClick={() => adjust({ ttft: String(r.plan.ttft), tpot: String(r.plan.tpot) })}>
            Reset
          </button>
        </section>
      )}
      {!r.legacy &&
        r.id !== 0 &&
        (page === 'Live monitor' || inProgress || r.state !== 'completed') && (
          <div className="card pad progress">
            <div className="heading">
              <b>{r.detail}</b>
              <small>
                {n} measured{dropped > 0 && ' · ' + dropped + ' dropped'} · up to{' '}
                {r.preview.measured} planned · {r.active} active · {num(r.elapsed)}s
              </small>
            </div>
            <progress value={n + dropped} max={Math.max(1, r.preview.measured)} />
            <small>
              {num(r.tokens)} tokens {p.max_output == null ? 'reported' : 'used or reserved'}{' '}
              {p.budget ? ' / ' + num(p.budget) : ''} ·{' '}
              {p.prices.enabled
                ? money(r.spend + r.hourly, p.prices) +
                  (p.max_output == null ? ' known cost' : ' charged or reserved')
                : 'No pricing configured'}{' '}
              · {r.rows.length} records
            </small>
          </div>
        )}
      {show !== 'Requests' && <IssueSummary issues={issues} open={openIssue} />}
      {(page !== 'Cost analysis' || show === 'Requests') && (
        <div className="tabs plain">
          {(page === 'Cost analysis' ? ['Tokens & cost', 'Requests'] : tabs).map((t) => (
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
      )}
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
            <button
              className="link"
              onClick={() => set(page === 'Cost analysis' ? 'Tokens & cost' : 'Performance')}
            >
              ← Back to issue summary
            </button>
          )}
          <Requests run={display} key={requestFilter} initial={requestFilter} />
        </div>
      ) : (
        <Panel title="Saved configuration">
          <pre>{JSON.stringify(r.legacy?.config ?? p, null, 2)}</pre>
        </Panel>
      )}
    </>
  )
}
