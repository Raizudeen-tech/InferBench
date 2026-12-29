import { Plus, Trash2 } from 'lucide-react'
import { Field, NumberBox, NumberList, Select } from './controls'
import { datasetSource, num, type Plan, type Experiment, type Dataset, type Traffic } from './data'

type Builder = { p: Plan; change: (patch: Partial<Plan>) => void }
const arrivals = {
  '': 'Pace after dispatch',
  fixed: 'Fixed intervals',
  poisson: 'Poisson',
  gamma: 'Gamma',
  schedule: 'Replay timestamps',
}
const searches = {
  grid: 'All combinations',
  paired: 'Pair lengths with levels',
  adaptive: 'Adaptive search',
  automatic: 'Auto capacity',
  bayesian: 'Bayesian search',
}
export function workloadSummary(p: Plan) {
  const { experiment: e, dataset: d, traffic: t } = p
  return {
    ...Object.fromEntries(
      (p.routes ?? []).map((r, i) => ['Route ' + (i + 2), r.model + ' · ' + r.base_url]),
    ),
    ...((e?.trials ?? 1) > 1 ? { 'Trials per group': num(e?.trials) } : {}),
    ...(e?.search && e.search !== 'grid'
      ? { Search: searches[e.search as keyof typeof searches] }
      : {}),
    ...(e?.workload_seed != null ? { 'Workload seed': String(e.workload_seed) } : {}),
    ...(d?.jsonl
      ? {
          'Dataset rows': num(d.jsonl.split(/\r?\n/).filter((s) => s.trim()).length),
        }
      : {}),
    ...(d?.mix?.length ? { 'Size pairs': num(d.mix.length) } : {}),
    ...(t?.arrival ? { Arrivals: arrivals[t.arrival as keyof typeof arrivals] } : {}),
    ...(p.hooks?.ready_seconds
      ? { 'Health check': 'Up to ' + num(p.hooks.ready_seconds) + ' s' }
      : {}),
    ...(p.hooks?.reset_cache ? { 'Reset prefix cache': 'Yes' } : {}),
    ...(p.hooks?.profiler ? { 'Server profiler': 'Start and stop' } : {}),
    ...(t?.cancel_fraction ? { Cancellation: num(100 * t.cancel_fraction) + '%' } : {}),
  }
}

export function ExperimentBuilder({
  p,
  change,
  notify,
  autoCapacity,
}: Builder & { notify: (text: string) => void; autoCapacity: () => void }) {
  const e = p.experiment ?? {}
  const d = p.dataset ?? {}
  const edit = (patch: Partial<Experiment>) =>
    change({
      experiment: {
        ...e,
        ...patch,
        ...(patch.trials === 1 ? { confidence_pct: 0, cooldown_seconds: 0, vary_seed: false } : {}),
      },
    })
  const field = (key: keyof Experiment, label: string, initial: number | null, hint?: string) => (
    <Field label={label} hint={hint}>
      <NumberBox
        value={(e[key] as number) ?? initial}
        optional={initial === null}
        placeholder={initial === null ? 'Off' : undefined}
        set={(n) => edit({ [key]: n })}
      />
    </Field>
  )
  const mix = d.mix ?? []
  const source = datasetSource(d)
  const dataset = (patch: Partial<Dataset>) =>
    change({
      dataset: {
        ...d,
        hash: '',
        ...(source === 'jsonl' ? { mix: undefined } : {}),
        ...patch,
      },
    })
  const checked = (name: 'wrap' | 'shuffle', label: string) => (
    <label className="check">
      <input
        type="checkbox"
        checked={!!d[name]}
        onChange={(ev) => dataset({ [name]: ev.target.checked })}
      />
      {label}
    </label>
  )
  return (
    <>
      <h2>Experiment builder</h2>
      <div className="grid">
        <Field label="Search strategy" hint="Set concurrency levels in Workload.">
          <Select
            options={searches}
            value={e.search ?? 'grid'}
            set={(search) => search === 'automatic' ? autoCapacity() : edit({ search, search_budget: 0, hold_trials: 0 })}
          />
        </Field>
        {e.search === 'bayesian' &&
          field(
            'search_budget',
            'Levels per input length',
            0,
            '0 tests every selected concurrency.',
          )}
        {field('trials', 'Trials per group', 1, 'Each trial includes its own warm-up.')}
        {(e.search === 'adaptive' || e.search === 'bayesian' || e.search === 'automatic') &&
          field(
            'hold_trials',
            'Confirmation trials',
            0,
            'Run the highest passing level again. Every confirmation trial must pass.',
          )}
        {field(
          'workload_seed',
          'Workload seed',
          null,
          'Use the same value to repeat synthetic inputs.',
        )}
        {field('slice_seconds', 'Time slice (s)', 5)}
        {((e.trials ?? 1) > 1 || !!e.hold_trials) &&
          field('cooldown_seconds', 'Cooldown between trials (s)', 0)}
        {(e.trials ?? 1) > 1 && (
          <>
            {field(
              'confidence_pct',
              'Stop at relative margin (%)',
              0,
              '0 runs every trial. Uses the 95% interval for requests/s.',
            )}
            {!!e.confidence_pct && field('min_trials', 'Minimum trials before stopping', 3)}
            <label className="check">
              <input
                type="checkbox"
                checked={!!e.vary_seed}
                onChange={(ev) => edit({ vary_seed: ev.target.checked })}
              />
              Vary the workload seed across trials
            </label>
          </>
        )}
      </div>
      {e.search === 'adaptive' && (
        <p>
          Test the lowest concurrency first, then narrow the range between passing and failing
          levels. This assumes higher loads are harder to serve.
        </p>
      )}
      {e.search === 'bayesian' && (
        <p>Visit the selected levels in an order guided by measured goodput and uncertainty.</p>
      )}
      <details className="advanced-box">
        <summary>Route synthetic requests across servers</summary>
        <p>
          The primary server receives the first request. Each additional server gets the next
          request in order. All use the selected protocol. Use unique synthetic inputs without keys,
          custom options, pricing or server controls. Routes are omitted from presets.
        </p>
        {(p.routes ?? []).map((r, i) => (
          <div className="grid" key={i}>
            <Field label={'API base URL ' + (i + 2)}>
              <input
                value={r.base_url}
                onChange={(ev) =>
                  change({
                    routes: p.routes?.map((v, j) =>
                      i === j ? { ...v, base_url: ev.target.value } : v,
                    ),
                  })
                }
              />
            </Field>
            <Field label={'Model ' + (i + 2)}>
              <input
                value={r.model}
                onChange={(ev) =>
                  change({
                    routes: p.routes?.map((v, j) =>
                      i === j ? { ...v, model: ev.target.value } : v,
                    ),
                  })
                }
              />
            </Field>
            <button
              type="button"
              onClick={() => change({ routes: p.routes?.filter((_, j) => i !== j) })}
            >
              Remove route {i + 2}
            </button>
          </div>
        ))}
        <button
          type="button"
          disabled={(p.routes?.length ?? 0) >= 15}
          onClick={() =>
            change({
              routes: [...(p.routes ?? []), { base_url: '', model: p.model }],
            })
          }
        >
          Add route
        </button>
      </details>
      <h2>Capacity requirements</h2>
      <div className="grid">
        {field('min_pass_pct', 'Minimum passing requests (%)', 95)}
        {field('max_error_pct', 'Maximum error rate (%)', 1)}
        {field('latency_ms', 'End-to-end limit (ms)', null)}
        <div className="note">
          First visible token ≤ {num(p.ttft)} ms · per output token ≤ {num(p.tpot)} ms. Change these
          targets in Limits.
        </div>
      </div>
      <details className="advanced-box">
        <summary>Connections and streamed usage</summary>
        <div className="grid">
          <label className="check">
            <input
              type="checkbox"
              checked={!!p.no_reuse}
              onChange={(ev) => change({ no_reuse: ev.target.checked })}
            />
            Open a new HTTP/1.1 connection for each request
          </label>
          <label className="check">
            <input
              type="checkbox"
              checked={!!p.session_header}
              onChange={(ev) => change({ session_header: ev.target.checked })}
            />
            Send X-InferBench-Session for related turns and retries
          </label>
          <label className="check">
            <input
              type="checkbox"
              checked={!!p.continuous_usage}
              disabled={
                !p.continuous_usage && (p.provider !== 'OpenAI compatible' || !p.stream || !p.usage)
              }
              onChange={(ev) => change({ continuous_usage: ev.target.checked })}
            />
            Request cumulative usage on each chat chunk
          </label>
          <p className="wide">
            Continuous usage needs a server that supports continuous_usage_stats. It can establish
            the first visible chunk size when the reply contains no preceding hidden content.
          </p>
        </div>
      </details>
      <h2>Dataset</h2>
      <div className="grid">
        <Field label="Input source" wide>
          <Select
            options={{
              generated: 'Use Quick setup',
              jsonl: 'Replay JSONL records',
              workflow: 'Live agent sessions',
              mix: 'Mix request sizes',
            }}
            value={source}
            set={(v) => {
              if (
                (d.jsonl || d.workflow || mix.length) &&
                !confirm('Discard this dataset from the draft?')
              )
                return
              if (
                (p.prompt || p.system || p.target_output) &&
                v !== 'generated' &&
                !confirm('Clear custom prompts and the visible reply target to use this dataset?')
              )
                return
              change({
                dataset:
                  v === 'mix'
                    ? {
                        mix: [
                          {
                            input: p.lengths[0] || 512,
                            output: p.max_output ?? 128,
                            weight: 1,
                          },
                        ],
                      }
                    : v === 'jsonl'
                      ? { jsonl: '' }
                      : v === 'workflow'
                        ? {
                            workflow: JSON.stringify(
                              {
                                steps: [
                                  {
                                    prompt: 'Choose red or blue. Reply with one word.',
                                    branches: [{ contains: 'red', next: 2 }],
                                    next: 3,
                                  },
                                  { prompt: 'Name a fruit in this color.', think_ms: 200 },
                                  { prompt: 'Name a flower in this color.', think_ms: 200 },
                                ],
                              },
                              null,
                              2,
                            ),
                          }
                        : undefined,
                ...(v !== 'generated'
                  ? {
                      mode: 'unique',
                      lengths: [p.lengths[0] || 512],
                      prompt: '',
                      system: '',
                      target_output: null,
                    }
                  : {}),
              })
            }}
          />
        </Field>
        {source === 'workflow' && (
          <>
            <Field
              label="Agent workflow JSON"
              wide
              hint="Each request starts an independent session. Number steps from 1. Branches match reply text in order."
            >
              <textarea
                rows={14}
                value={d.workflow ?? ''}
                onChange={(ev) => dataset({ workflow: ev.target.value })}
              />
            </Field>
            <p className="wide">
              Each step waits for the previous reply. A tool can return only a fixed result from
              this plan. Workflow text stays out of presets and reports. The review includes the
              longest possible path.
            </p>
          </>
        )}
        {source === 'jsonl' && (
          <>
            <Field
              label="Import local file"
              wide
              hint="Review the contents before starting. Keep secrets out of datasets."
            >
              <input
                type="file"
                accept=".jsonl,.ndjson"
                onChange={async (ev) => {
                  const file = ev.target.files?.[0]
                  ev.target.value = ''
                  if (!file) return
                  if (!file.size || file.size > 8_000_000)
                    return notify('Use a nonempty file up to 8 MB.')
                  try {
                    dataset({ jsonl: await file.text() })
                  } catch {
                    notify('Could not read this file.')
                  }
                }}
              />
            </Field>
            <Field
              label="One JSON object per line"
              wide
              hint="Use prompt or messages. Add max_tokens within the run cap, or expected and grading (exact, contains, json, mmlu, aime) for scoring."
            >
              <textarea
                rows={6}
                spellCheck={false}
                value={d.jsonl ?? ''}
                onChange={(ev) => dataset({ jsonl: ev.target.value })}
                placeholder={'{"prompt":"What is 2 + 2?","expected":"4","grading":"exact"}'}
              />
            </Field>
            {checked('shuffle', 'Shuffle records before replay')}
            {checked('wrap', 'Cycle through records if the request count exceeds the dataset')}
            <small className="wide">
              Warm-up and measurement each start at the first record. Edit requests per group in
              Limits.
            </small>
            <small className="wide">
              For OpenAI-compatible chat, use inline image_url data URLs or base64 input_audio in
              message content. Remote media is unsupported. Token and pricing estimates may omit
              media.
            </small>
            <small className="wide">
              Dataset records stay out of reports and presets. Reimport the file to replay it. Saved
              model responses can repeat private input.
            </small>
          </>
        )}
        {source === 'mix' && (
          <>
            <small className="wide">
              Higher weights make a pair more likely. Output limits include reasoning.
            </small>
            {mix.map((pair, i) => (
              <div className="wide experiment-row" key={i}>
                {(['input', 'output', 'weight'] as const).map((key) => (
                  <Field
                    key={key}
                    label={
                      {
                        input: 'Input tokens',
                        output: 'Output cap',
                        weight: 'Weight',
                      }[key]
                    }
                  >
                    <NumberBox
                      value={pair[key]}
                      set={(n) =>
                        dataset({
                          mix: mix.map((v, j) => (i === j ? { ...v, [key]: n } : v)),
                        })
                      }
                    />
                  </Field>
                ))}
                <button
                  aria-label={'Remove pair ' + (i + 1)}
                  disabled={mix.length < 2}
                  onClick={() => dataset({ mix: mix.filter((_, j) => j !== i) })}
                >
                  <Trash2 />
                </button>
              </div>
            ))}
            <button
              onClick={() =>
                dataset({
                  mix: [
                    ...mix,
                    {
                      input: 1024,
                      output: Math.min(128, p.max_output ?? 128),
                      weight: 1,
                    },
                  ],
                })
              }
            >
              <Plus />
              Add size pair
            </button>
          </>
        )}
      </div>
    </>
  )
}

export function ServerControls({ p, change }: Builder) {
  const hooks = p.hooks ?? {}
  const edit = (patch: Plan['hooks']) => change({ hooks: { ...hooks, ...patch } })
  return (
    <details className="advanced-box">
      <summary>
        Advanced server controls <small>Optional · applies only to this run</small>
      </summary>
      <p>
        These controls call routes on the model server’s origin. Enable them only on a server you
        manage. Clearing the cache or profiling may affect other users.
      </p>
      <div className="grid">
        <Field
          label="Readiness timeout (s)"
          wide
          hint="0 disables checks. Wait up to 300 seconds for GET /health before starting."
        >
          <NumberBox
            value={hooks.ready_seconds ?? 0}
            set={(ready_seconds) => edit({ ready_seconds })}
          />
        </Field>
        <label className="check">
          <input
            type="checkbox"
            checked={!!hooks.reset_cache}
            onChange={(ev) => edit({ reset_cache: ev.target.checked })}
          />
          Reset the prefix cache before the run with POST /reset_prefix_cache
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={!!hooks.profiler}
            onChange={(ev) => edit({ profiler: ev.target.checked })}
          />
          Profile the run with POST /start_profile and /stop_profile
        </label>
      </div>
    </details>
  )
}

export function TrafficBuilder({ p, change }: Builder) {
  const t = p.traffic ?? {}
  const edit = (patch: Partial<Traffic>) => change({ traffic: { ...t, ...patch } })
  const field = (key: keyof Traffic, label: string, hint?: string) => (
    <Field label={label} hint={hint}>
      <NumberBox value={(t[key] as number) ?? 0} set={(n) => edit({ [key]: n })} />
    </Field>
  )
  const phases = t.phases ?? []
  return (
    <>
      {p.load === 'rate' && (
        <>
          <h2>Arrival schedule</h2>
          <div className="grid">
            <Field
              label="Dispatch timing"
              wide
              hint="Open-loop patterns keep a fixed clock under load. Use unique, custom or length sweep inputs."
            >
              <Select
                options={arrivals}
                value={t.arrival ?? ''}
                set={(arrival) =>
                  edit({
                    arrival,
                    phases: [],
                    schedule_ms: [],
                    ramp_seconds: 0,
                    ...(!arrival
                      ? {
                          concurrency_ramp_seconds: 0,
                          drain_ms: 0,
                          queue_limit: 0,
                        }
                      : {}),
                  })
                }
              />
            </Field>
            {t.arrival && (
              <>
                {t.arrival === 'gamma' &&
                  field(
                    'gamma_shape',
                    'Gamma shape',
                    '0 uses shape 1. Lower positive values increase bursts.',
                  )}
                {t.arrival === 'schedule' ? (
                  <Field
                    label="Offsets from start (ms)"
                    wide
                    hint={'Enter ' + p.requests + ' ordered values, separated by commas.'}
                  >
                    <NumberList
                      values={t.schedule_ms ?? []}
                      set={(schedule_ms) => edit({ schedule_ms })}
                    />
                  </Field>
                ) : (
                  !phases.length && field('ramp_seconds', 'Rate ramp (s)')
                )}
                {field('concurrency_ramp_seconds', 'Concurrency ramp (s)')}
                {field(
                  'queue_limit',
                  'Maximum queued requests',
                  '0 drops arrivals when all slots are busy.',
                )}
                {field('drain_ms', 'Drain limit (ms)', '0 lets all outstanding work finish.')}
                {t.arrival !== 'schedule' && (
                  <>
                    {phases.map((phase, i) => (
                      <div className="wide experiment-row" key={i}>
                        {(['requests', 'rps', 'pause_seconds', 'ramp_seconds'] as const).map(
                          (key) => (
                            <Field
                              key={key}
                              label={
                                {
                                  requests: 'Requests',
                                  rps: 'Req/s',
                                  pause_seconds: 'Pause (s)',
                                  ramp_seconds: 'Ramp (s)',
                                }[key]
                              }
                            >
                              <NumberBox
                                value={phase[key] ?? 0}
                                set={(n) =>
                                  edit({
                                    phases: phases.map((v, j) =>
                                      i === j ? { ...v, [key]: n } : v,
                                    ),
                                  })
                                }
                              />
                            </Field>
                          ),
                        )}
                        <button
                          aria-label={'Remove phase ' + (i + 1)}
                          onClick={() => edit({ phases: phases.filter((_, j) => j !== i) })}
                        >
                          <Trash2 />
                        </button>
                      </div>
                    ))}
                    <button
                      onClick={() =>
                        edit({
                          phases: [
                            ...phases,
                            {
                              requests: Math.max(
                                1,
                                p.requests - phases.reduce((n, x) => n + x.requests, 0),
                              ),
                              rps: p.rps,
                              ramp_seconds: t.ramp_seconds ?? 0,
                            },
                          ],
                          ramp_seconds: 0,
                        })
                      }
                    >
                      <Plus />
                      Add rate phase
                    </button>
                    {!!phases.length && (
                      <small>
                        Phase requests must total {num(p.requests)}. Each phase uses its own rate.
                      </small>
                    )}
                  </>
                )}
              </>
            )}
          </div>
        </>
      )}
      <details className="advanced-box">
        <summary>
          Warm-up and resilience<small>Zero keeps the default behavior.</small>
        </summary>
        <div className="grid">
          {field('warmup_rps', 'Warm-up requests/s')}
          {field('warmup_concurrency', 'Warm-up concurrency')}
          {field('warmup_duration_ms', 'Warm-up time limit (ms)')}
          {field('settle_ms', 'Wait after warm-up (ms)')}
          {field('prefill_limit', 'Concurrent prompt processing', 'Requires streaming.')}
          {field('failure_limit', 'Stop after failures')}
          {field(
            'cancel_fraction',
            'Cancellation fraction',
            'Use 0 to 1. A server may keep generating after cancellation.',
          )}
          {field('cancel_after_ms', 'Cancel after (ms)')}
        </div>
      </details>
    </>
  )
}
