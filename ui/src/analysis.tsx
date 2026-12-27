import { useState } from 'react'
import { Activity, Gauge, Timer, Zap } from 'lucide-react'
import { Chart, Panel, Table, Metrics } from './charts'
import { Select } from './controls'
import { dist, num, known, stats, type Run, type Row } from './data'

const pct = (n?: number | null) => (n == null ? '—' : num(n, 2) + '%')
const ci = (rate: Row) => (rate.low == null ? '—' : num(rate.low, 3) + ' – ' + num(rate.high, 3))
const streamMetrics = [
  ['Server route', 'route'],
  ['DNS lookup (ms)', 'dns_ms'],
  ['New connection incl. DNS and TLS (ms)', 'connect_ms'],
  ['TCP connection (ms)', 'tcp_connect_ms'],
  ['Headers to first body byte (ms)', 'headers_to_body_ms'],
  ['First visible after connection setup (ms)', 'ttft_after_connect_ms'],
  ['First byte after connection setup (ms)', 'ttfb_after_connect_ms'],
  ['Latency after connection setup (ms)', 'latency_after_connect_ms'],
  ['Request body bytes', 'sent_bytes'],
  ['Upload and wait for headers after observed setup (ms)', 'server_wait_ms'],
  ['First body byte to completion (ms)', 'receive_ms'],
  ['Response headers (ms)', 'headers_ms'],
  ['Body bytes received', 'received_bytes'],
  ['First generated chunk (ms)', 'first_generated_ms'],
  ['First visible answer (ms)', 'ttft'],
  ['Second generated chunk (ms)', 'second_chunk_ms'],
  ['First to second chunk (ms)', 'first_gap_ms'],
  ['Visible decode (ms)', 'visible_decode_ms'],
  ['Full decode (ms)', 'full_decode_ms'],
  ['End-to-end visible tok/s', 'e2e_output_tok_per_sec'],
  ['Visible token difference', 'visible_tokens_delta'],
  ['Input token difference', 'input_content_delta'],
  ['Draft tokens', 'draft_tokens'],
  ['Accepted draft tokens', 'accepted_draft_tokens'],
  ['Draft acceptance (%)', 'draft_acceptance_pct'],
  ['Verification steps', 'verification_steps'],
  ['Accepted prediction tokens', 'accepted_prediction_tokens'],
  ['Rejected prediction tokens', 'rejected_prediction_tokens'],
  ['Audio input tokens', 'input_audio_tokens'],
  ['Audio output tokens', 'output_audio_tokens'],
  ['Tool input tokens', 'tool_input_tokens'],
  ['Dispatch lag (ms)', 'dispatch_lag_ms'],
  ['Queue depth', 'queue_depth'],
]

export function RequestDiagnostics({ row }: { row: Row }) {
  if (
    !streamMetrics.some(([, k]) => k !== 'ttft' && row[k] != null) &&
    !row.inter_chunk_ms &&
    !row.grade
  )
    return null
  return (
    <details className="advanced-box">
      <summary>Timing and token details</summary>
      {row.headers_ms != null && (
        <small>
          DNS and connection times appear only when observed. Reused connections may have neither.
          Header wait includes upload and server processing.
        </small>
      )}
      <div className="grid">
        {row.connection_reused != null && (
          <div>
            <small>Connection</small>
            <div>{row.connection_reused ? 'Reused' : 'New'}</div>
          </div>
        )}
        {streamMetrics
          .filter(([, k]) => row[k] != null)
          .map(([label, k]) => (
            <div key={k}>
              <small>{label}</small>
              <div>{num(row[k], 3)}</div>
            </div>
          ))}
        {row.grade && (
          <div>
            <small>{row.grader} grading</small>
            <div>{row.grade}</div>
          </div>
        )}
        {row.acceptance_histogram && (
          <div className="wide">
            <small>Accepted tokens per verification step</small>
            <Table
              heads={['Accepted', 'Steps']}
              rows={row.acceptance_histogram.map((v: number, i: number) => [i, num(v)])}
            />
          </div>
        )}
        {['inter_chunk_ms', 'token_gap_ms'].map((k, i) => {
          const d = row[k]
          return (
            d && (
              <div className="wide" key={k}>
                <small>
                  {i ? 'Verified token' : 'Visible chunk'} intervals (ms) · {num(d.count)} samples
                </small>
                <Table
                  heads={['Min', 'P50', 'P95', 'P99', 'Max', 'Std. dev.']}
                  rows={[[d.min, d.p50, d.p95, d.p99, d.max, d.stddev].map((v) => num(v, 3))]}
                />
                {!i && d.count < row.gap_count && (
                  <small>Estimated from a sample of {num(row.gap_count)} gaps.</small>
                )}
              </div>
            )
          )
        })}
      </div>
    </details>
  )
}
export function StreamingReport({ r }: { r: Run }) {
  const { ok, seconds } = stats(r.rows, r.plan)
  const combined = known(ok, (row) =>
    row.input_tokens != null && row.completion_tokens != null
      ? row.input_tokens + row.completion_tokens
      : null,
  )
  const ordered = [...ok].sort((a, b) => a.start_ms - b.start_ms)
  const intervals = ordered.filter((row) => row.inter_chunk_ms)
  const metrics = streamMetrics.filter(([, k]) => ok.some((row) => row[k] != null))
  const labels = ordered.map((_, i) => '#' + (i + 1))
  return (
    <>
      <Metrics
        items={[
          [
            'First generated',
            num(dist(ok, 'first_generated_ms').p50),
            'P50 · ms including reasoning',
            <Zap />,
          ],
          [
            'Second chunk',
            num(dist(ok, 'second_chunk_ms').p50),
            'P50 · ms from dispatch',
            <Timer />,
          ],
          [
            'Stream stalls',
            num(known(intervals, (row) => row.stall_count)),
            num(intervals.length) + ' replies with visible intervals',
            <Activity />,
          ],
          [
            'Combined tok/s',
            num(seconds && combined != null ? combined / seconds : null),
            'Input + completion tokens',
            <Gauge />,
          ],
        ]}
      />
      <div className="split">
        <Panel title="Answer timeline" subtitle="Successful requests by dispatch time · ms">
          <Chart
            labels={labels}
            series={[
              {
                name: 'First generated',
                data: ordered.map((row) => row.first_generated_ms),
              },
              { name: 'First visible', data: ordered.map((row) => row.ttft) },
            ]}
            unit="ms"
          />
        </Panel>
        <Panel
          title="Visible stream gaps"
          subtitle="Per reply · gaps of at least 250 ms count as stalls"
        >
          <Chart
            labels={labels}
            series={[
              {
                name: 'P95 gap',
                data: ordered.map((row) => row.inter_chunk_ms?.p95),
              },
              {
                name: 'Longest',
                data: ordered.map((row) => row.longest_gap_ms),
              },
            ]}
            unit="ms"
          />
        </Panel>
      </div>
      <Panel
        title="Streaming analysis"
        subtitle="One observation per successful measured reply with the relevant data"
      >
        <Table
          heads={['Metric', 'Samples', 'Mean', 'P50', 'P95', 'P99', 'Max']}
          rows={metrics.map(([label, k]) => {
            const d = dist(ok, k)
            return [label, d.count, ...[d.mean, d.p50, d.p95, d.p99, d.max].map((n) => num(n, 3))]
          })}
        />
        <p>
          First generated can include reasoning. A single chunk can contain multiple tokens. Open a
          request to inspect its chunk intervals and any verified token intervals. Token differences
          subtract local counts from reported counts. Input differences can include chat formatting.
        </p>
      </Panel>
    </>
  )
}

export function Energy({ energy }: { energy?: Row }) {
  if (!energy?.source) return null
  return (
    <Panel
      title="GPU energy"
      subtitle={
        (energy.source === 'dcgm' ? 'DCGM' : 'Local NVIDIA GPU') +
        ' · integrated over measured trials, excluding warm-ups and cooldowns'
      }
    >
      <Table
        heads={['Coverage', 'Joules', 'J / token', 'Tokens / J', 'J / request', 'Good req/s / W']}
        rows={[
          [
            pct(energy.coverage_pct),
            ...[
              energy.joules,
              energy.joules_per_token,
              energy.tokens_per_joule,
              energy.joules_per_request,
              energy.goodput_per_watt,
            ].map((n) => num(n, 5)),
          ],
        ]}
      />
      <p>
        Power includes other workloads on the sampled devices. Gaps and short trials can leave
        energy unavailable.
      </p>
    </Panel>
  )
}

export function ExperimentReport({ r }: { r: Run }) {
  const [group, set] = useState('all')
  const e = r.experiment,
    spec = r.plan.experiment
  const gs = e?.groups ?? [],
    slices = e?.slices ?? []
  const selected = gs.filter((g) => group === 'all' || String(g.group) === group)
  const trialRows = selected.flatMap((g) =>
    g.trials.map((t: Row) => [
      g.group,
      t.trial,
      t.successful + ' / ' + t.measured,
      num(t.dropped),
      num(t.requests_per_second, 3),
      num(t.output_tokens_per_second),
      num(t.goodput, 3),
      pct(t.pass_pct),
      pct(t.error_pct),
      num(t.unknown),
    ]),
  )
  const offered = r.rows.filter(
    (row) => ['measure', 'drop'].includes(row.phase) && row.scheduled_ms != null,
  )
  const drops = r.rows.filter((row) => row.phase === 'drop').length
  const lag = dist(offered, 'dispatch_lag_ms')
  const grades = r.rows.filter((row) => row.phase === 'measure' && row.grade)
  const [sessionPage, setSessionPage] = useState(0)
  const sessions = r.rows.filter(
    (row) =>
      row.phase === 'measure' &&
      row.workflow_step != null &&
      (group === 'all' || String(row.group) === group),
  )
  const pageSize = 100
  const lastPage = Math.max(0, Math.ceil(sessions.length / pageSize) - 1)
  const page = Math.min(lastPage, sessionPage)
  return (
    <>
      {!!sessions.length && (
        <Panel
          title="Agent sessions"
          subtitle="One row per measured turn. Next step shows the decision made before dispatch."
        >
          {e?.sessions && (
            <p>
              All groups · {num(e.sessions.completed)} completed · {num(e.sessions.failed)} failed ·{' '}
              {num(e.sessions.unfinished)} unfinished · {num(e.sessions.simulated_calls)} simulated
              calls
            </p>
          )}
          <div className="row">
            <Select
              value={group}
              options={{
                all: 'All groups',
                ...Object.fromEntries(gs.map((g) => [g.group, 'Group ' + g.group])),
              }}
              set={(value) => {
                set(value)
                setSessionPage(0)
              }}
            />
            {lastPage > 0 && (
              <>
                <button disabled={page === 0} onClick={() => setSessionPage(page - 1)}>
                  Previous
                </button>
                <span>
                  Page {page + 1} of {lastPage + 1}
                </span>
                <button disabled={page === lastPage} onClick={() => setSessionPage(page + 1)}>
                  Next
                </button>
              </>
            )}
          </div>
          <Table
            heads={[
              'Group',
              'Trial',
              'Session',
              'Turn',
              'Step',
              'Tool result',
              'Next step',
              'Latency (ms)',
              'Status',
            ]}
            rows={sessions
              .slice(page * pageSize, (page + 1) * pageSize)
              .map((row) => [
                row.group,
                row.trial,
                row.session,
                row.turn,
                row.workflow_step,
                row.simulated_tool ? 'Yes' : 'No',
                row.next_step ?? '—',
                num(row.latency),
                row.status,
              ])}
          />
        </Panel>
      )}
      {(offered.length > 0 || drops > 0) && (
        <Panel
          title="Offered load"
          subtitle="Dispatch lag measures how late the client sent a scheduled request."
        >
          <Table
            heads={[
              'Scheduled',
              'Dropped',
              'Peak queue',
              'P50 lag (ms)',
              'P95 lag (ms)',
              'Max lag (ms)',
            ]}
            rows={[
              [
                offered.length,
                drops,
                num(dist(offered, 'queue_depth').max),
                num(lag.p50, 3),
                num(lag.p95, 3),
                num(lag.max, 3),
              ],
            ]}
          />
          {(drops > 0 ||
            (r.plan.traffic?.arrival === 'fixed' &&
              !r.plan.traffic.phases?.length &&
              (lag.max ?? 0) > 1000 / r.plan.rps)) && (
            <p className="warn">
              The client dropped arrivals or fell behind the target by more than one interval. Check
              scheduling before attributing delays to the server.
            </p>
          )}
        </Panel>
      )}
      {!!grades.length && (
        <Panel
          title="Answer accuracy"
          subtitle="All graded measurements, including unparsed replies and request errors"
        >
          <Table
            heads={['Grader', 'Graded', 'Correct', 'Incorrect', 'Unparsed', 'Errors', 'Accuracy']}
            rows={[...new Set(grades.map((row) => row.grader))].map((key) => {
              const rows = grades.filter((row) => row.grader === key)
              const counts = ['correct', 'incorrect', 'unparsed', 'error'].map(
                (status) => rows.filter((row) => row.grade === status).length,
              )
              return [key, rows.length, ...counts, pct((counts[0] * 100) / rows.length)]
            })}
          />
        </Panel>
      )}
      {!!gs.length && (
        <>
          <Panel
            title="Capacity explorer"
            subtitle={
              spec?.hold_trials
                ? 'Capacity requires a passing search and all confirmation trials'
                : 'Highest tested concurrency that passed every trial'
            }
          >
            <div className="note">
              {e?.capacity.map((c) => (
                <div key={c.target}>
                  <b>{num(c.target)} input tokens</b> ·{' '}
                  {c.concurrency == null ? 'No confirmed level' : c.concurrency + '× concurrency'}
                </div>
              ))}
            </div>
            <p>
              At least {pct(spec?.min_pass_pct ?? 95)} must meet both timing targets
              {spec?.latency_ms != null
                ? ' and the ' + num(spec.latency_ms) + ' ms end-to-end limit'
                : ''}
              , with at most {pct(spec?.max_error_pct ?? 1)} errors. Qualification requires fixed
              concurrency or stress, a complete group, and first-token and per-token measurements.
              Small samples are exploratory.
            </p>
            <Table
              heads={[
                'Group',
                'Target',
                'Concurrency',
                'Trials',
                'Qualified',
                'Mean goodput (req/s)',
                'P95 latency (ms)',
                'Pareto frontier',
                'Mean req/s',
                '95% interval',
                'Std. dev.',
                'Mean tok/s',
                '95% interval (tok/s)',
              ]}
              rows={gs.map((g) => [
                g.hold ? g.group + ' · confirmation' : g.group,
                num(g.target),
                g.concurrency + '×',
                g.trials.length,
                g.qualified ? 'Yes' : 'No',
                num(g.goodput?.mean, 3),
                num(g.p95_latency_ms),
                g.pareto == null ? '—' : g.pareto ? 'Yes' : 'No',
                num(g.request_rate.mean, 3),
                ci(g.request_rate),
                num(g.request_rate.stddev, 3),
                num(g.output_rate.mean),
                ci(g.output_rate),
              ])}
            />
            <small>
              Rates average individual trials and exclude cooldowns. Intervals require at least two
              available trial rates. Performance uses the full measured window. A group is on the
              Pareto frontier when no other qualifying level for the same input length improves mean
              goodput or P95 latency without worsening the other measure.
            </small>
          </Panel>
          <Panel
            title="Trial results"
            action={
              <Select
                value={group}
                options={{
                  all: 'All groups',
                  ...Object.fromEntries(gs.map((g) => [g.group, 'Group ' + g.group])),
                }}
                set={set}
              />
            }
          >
            <Table
              heads={[
                'Group',
                'Trial',
                'OK / measured',
                'Dropped',
                'Req/s',
                'Visible tok/s',
                'Good req/s',
                'Pass',
                'Error',
                'Missing timings',
              ]}
              rows={trialRows.slice(0, 200)}
            />
            {trialRows.length > 200 && (
              <small>
                Showing the first 200 trials. Filter by group or export JSON for all results.
              </small>
            )}
          </Panel>
        </>
      )}
      {!!slices.length && (
        <Panel
          title="Timing over the run"
          subtitle={
            'Non-empty ' +
            num(spec?.slice_seconds ?? 5) +
            ' second windows by dispatch time · successful measurements'
          }
        >
          <Chart
            labels={slices.map((v) => num(v.start_ms / 1000) + 's')}
            series={[
              {
                name: 'P95 first visible',
                data: slices.map((v) => v.p95_ttft_ms),
              },
              {
                name: 'P95 end to end',
                data: slices.map((v) => v.p95_latency_ms),
              },
            ]}
            unit="ms"
          />
        </Panel>
      )}
    </>
  )
}
