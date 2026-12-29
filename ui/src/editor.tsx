import { useState, useEffect, useRef } from 'react'
import {
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronRight,
  Play,
  RefreshCw,
  Save,
  Upload,
  ShieldCheck,
  AlertTriangle,
  Trash2,
  Radar,
  Database,
  Layers3,
} from 'lucide-react'
import {
  api,
  applyRecipe,
  recipeMatches,
  thinkingLabel,
  draftIssue,
  datasetSource,
  type DraftIssue,
  type LocalServer,
  descriptions,
  loads,
  modes,
  money,
  num,
  type Plan,
  type Bootstrap,
  type Row,
  type Opts,
  type Prices,
} from './data'
import { Field, InfoTip, Select, NumberBox, NumberList } from './controls'
import { ExperimentBuilder, TrafficBuilder, ServerControls, workloadSummary } from './builder'
export { Field, Select } from './controls'

const choices = (a: string[]) => Object.fromEntries(a.map((v) => [v, v]))
export const cacheModes = ['identical', 'shared', 'mutate', 'expiry', 'pressure', 'parallel']
export const contexts = ['sweep', 'progressive', 'generated', 'retention', 'static']

export function recipe(p: Plan, mode: string): Plan {
  const cache = cacheModes.includes(mode)
  return {
    ...p,
    experiment: undefined,
    dataset: undefined,
    traffic: undefined,
    hooks: undefined,
    routes: undefined,
    name: modes[mode],
    mode,
    target_output: mode === 'retention' || mode === 'static' ? null : p.target_output,
    levels: [mode === 'parallel' ? 4 : 1],
    requests: mode === 'progressive' ? 1 : cache ? 4 : 3,
    lengths: mode === 'sweep' ? [512, 2048, 8192] : [cache || contexts.includes(mode) ? 4096 : 512],
    load: 'concurrency',
    warmup: 0,
    duration: 0,
  }
}

type Props = {
  p: Plan
  set: (p: Plan) => void
  boot: Bootstrap
  reload: () => Promise<void>
  go: (s: string) => void
  notify: (s: string) => void
  busy: boolean
  initial: number
  onStart: (id: number) => void
}

const steps = ['Model', 'Workload', 'Limits', 'Review & Run'] as const

const advancedFields = new Set([
  'extra',
  'temperature',
  'top_p',
  'top_k',
  'presence',
  'frequency',
  'seed',
  'target_output',
  'max_output',
  'window',
  'experiment',
  'dataset',
  'traffic',
  'hooks',
  'warmup',
  'retries',
  'duration',
  'rps',
  'ramp',
  'burst',
  'interval',
  'ttft',
  'tpot',
  'input',
  'cached',
  'write',
  'output',
  'reasoning',
  'hourly',
  'threshold',
  'multiplier',
  'inr',
])

function issueStep(issue: DraftIssue): number {
  if (
    [
      'base_url',
      'model',
      'provider',
      'extra',
      'temperature',
      'top_p',
      'top_k',
      'presence',
      'frequency',
      'seed',
    ].includes(issue.field)
  )
    return 0
  if (
    [
      'name',
      'lengths',
      'levels',
      'requests',
      'prompt',
      'parts',
      'part_output',
      'turns',
      'depth',
      'prefix',
      'documents',
      'delay',
      'dataset',
    ].includes(issue.field)
  )
    return 1
  return 2
}

export function Editor({ p, set, boot, reload, notify, busy, initial, onStart }: Props) {
  const [step, select] = useState(Math.min(Math.max(initial, 0), 2))
  const [advanced, setAdvanced] = useState(false)
  const [labGroup, setLabGroup] = useState<'presets' | 'context' | 'cache'>('presets')
  const [err, error] = useState('')
  const [review, show] = useState<Row | null>(null)
  const [models, list] = useState<string[]>([])
  const [servers, discovered] = useState<LocalServer[] | null>(null)
  const [issue, flag] = useState<DraftIssue | null>(null)
  const [looking, searching] = useState('')
  const [sending, pending] = useState(false)
  const form = useRef<HTMLDivElement>(null)
  const problem = (key: string) => (issue?.field === key ? issue.message : undefined)

  useEffect(() => {
    // Review must go through the same local validation as the Preview button.
    if (initial === 3) open(3)
    else select(Math.min(Math.max(initial, 0), 2))
  }, [initial])

  useEffect(() => {
    if (!issue && !err) return
    const target = form.current?.querySelector<HTMLElement>('.field-error, .form-error')
    const details = target?.closest('details')
    if (details) details.open = true
    const field = target?.closest('.field')?.querySelector<HTMLElement>('input,textarea,select')
    ;(field ?? target)?.focus({ preventScroll: true })
    target?.scrollIntoView({ block: 'center' })
  }, [issue, err, step, advanced])

  const autoName = Object.values(boot.recipes).some((r) => r.name === p.name)
  const change = (patch: Partial<Plan>) => {
    const next = { ...p, ...patch }
    if (
      !patch.name &&
      autoName &&
      !Object.values(boot.recipes).some((r) => r.name === p.name && recipeMatches(next, r))
    )
      next.name = 'Custom benchmark'
    if (next.provider !== p.provider || next.base_url !== p.base_url) {
      list([])
      next.hooks = undefined
    }
    set(next)
    error('')
    flag(null)
    show(null)
  }
  const price = (patch: Partial<Prices>) => change({ prices: { ...p.prices, ...patch } })
  const c = p.prices

  const tasks = async (f: () => Promise<void>) => {
    if (sending) return
    error('')
    flag(null)
    pending(true)
    try {
      await f()
    } catch (e: unknown) {
      error(e instanceof Error ? e.message : 'Request failed')
    } finally {
      pending(false)
      searching('')
    }
  }

  function validate() {
    const bad = draftIssue(p)
    if (!bad) return true
    if (advancedFields.has(bad.field)) setAdvanced(true)
    select(p.dataset?.quality && bad.field === 'dataset' ? 1 : issueStep(bad))
    flag(bad)
    error('')
    show(null)
    return false
  }

  const open = (i: number) => {
    if (i === 3) {
      if (!validate()) return
      tasks(async () => {
        const v = await api('preview', { ...p, key: undefined })
        show(v)
        select(3)
        form.current?.scrollIntoView({ block: 'start' })
      })
    } else {
      select(i)
      error('')
      flag(null)
    }
  }

  const text = (
    name: keyof Plan,
    label: string,
    info?: string,
    wide = false,
    placeholder = '',
  ) => (
    <Field label={label} info={info} wide={wide} issue={problem(name)}>
      <input
        autoComplete="off"
        type={name === 'key' ? 'password' : 'text'}
        value={String(p[name] ?? '')}
        placeholder={placeholder}
        onChange={(e) =>
          change({ [name]: e.target.value, ...(name === 'base_url' ? { key: '' } : {}) })
        }
      />
    </Field>
  )

  const number = (name: keyof Plan, label: string, optional = false, info?: string) => (
    <Field label={label} info={info} issue={problem(name)}>
      <NumberBox optional={optional} value={p[name] as number} set={(n) => change({ [name]: n })} />
    </Field>
  )

  const pick = (name: keyof Plan, label: string, options: Opts, info?: string) => (
    <Field label={label} info={info}>
      <Select value={String(p[name])} options={options} set={(v) => change({ [name]: v })} />
    </Field>
  )

  const array = (name: 'lengths' | 'levels', label: string, info?: string) => (
    <Field label={label} info={info} issue={problem(name)}>
      <NumberList
        values={p[name]}
        list={name === 'lengths' ? 'input-lengths' : undefined}
        set={(values) => change({ [name]: values })}
      />
      {name === 'lengths' && (
        <datalist id="input-lengths">
          {[512, 1024, 2048, 4096, 8192, 32768, 65536, 100000, 200000, 250000].map((n) => (
            <option key={n} value={n} />
          ))}
        </datalist>
      )}
    </Field>
  )

  const check = (name: keyof Plan, label: string, info?: string) => (
    <label className="check">
      <input
        type="checkbox"
        checked={!!p[name]}
        onChange={(e) => change({ [name]: e.target.checked })}
      />
      <span className="inline-title">
        {label}
        {info && <InfoTip text={info} label={'About ' + label} />}
      </span>
    </label>
  )

  const area = (name: 'prompt' | 'system' | 'extra', label: string, placeholder = '', info?: string) => (
    <Field label={label} info={info} wide issue={problem(name)}>
      <textarea
        rows={name === 'prompt' ? 4 : 2}
        placeholder={placeholder}
        value={p[name]}
        onChange={(e) => change({ [name]: e.target.value })}
      />
    </Field>
  )

  const rate = (name: keyof Prices, label: string, optional = false) => (
    <Field label={label} issue={problem(name)}>
      <NumberBox optional={optional} value={c[name] as number} set={(n) => price({ [name]: n })} />
    </Field>
  )

  const serial = cacheModes.includes(p.mode) && p.mode !== 'parallel'
  const retrieval = ['Embeddings', 'Rerank'].includes(p.provider)
  const chat = ['OpenAI compatible', 'LM Studio', 'vLLM', 'MLflow'].includes(p.provider)
  const thinking = chat || p.provider === 'Ollama'
  const quality = p.dataset?.quality
  const setQuestions = (jsonl: string) => change({
    dataset: {quality: true, jsonl},
    requests: Math.max(1, jsonl.split(/\r?\n/).filter(line => line.trim()).length),
  })
  const replay = datasetSource(p.dataset) !== 'generated'
  const hasKey = !!p.key
  const customReply = p.max_output != null || p.target_output != null
  const automatic = p.experiment?.search === 'automatic'

  const estimatedAttempts = p.dataset?.workflow || automatic || (quality && !p.dataset?.jsonl?.trim())
    ? null
    : ((p.experiment?.trials ?? 1) *
        (p.experiment?.search === 'paired'
          ? 1
          : p.experiment?.search_budget || p.levels.length) +
        (p.experiment?.hold_trials ?? 0)) *
      (p.mode === 'static' ? 1 : p.lengths.length) *
      (p.requests * (p.mode === 'progressive' ? p.turns : 1) +
        p.warmup +
        (p.mode === 'generated' ? p.parts : p.mode === 'pressure' ? p.documents : 0)) *
      (p.retries + 1)

  const estimatedInputTokens =
    p.mode === 'static' || replay
      ? null
      : (estimatedAttempts ?? 0) * (p.lengths.reduce((a, b) => a + b, 0) / Math.max(1, p.lengths.length))

  return (
    <div className="editor" ref={form} aria-busy={sending}>
      <div className="card">
        <div className="stepper" role="tablist" aria-label="Benchmark setup steps">
          {steps.map((label, i) => (
            <button
              key={label}
              type="button"
              role="tab"
              aria-selected={step === i}
              className={step === i ? 'active' : i < step ? 'done' : ''}
              disabled={sending}
              onClick={() => open(i)}
            >
              <span className="step-num">{i < step ? <Check size={12} /> : i + 1}</span>
              <span>{label}</span>
            </button>
          ))}
        </div>

        <div className="pad" inert={sending}>
          <div className="setup-top" style={{ marginBottom: 14 }}>
            <div className="inline-title">
              <h2>{steps[step]}</h2>
              <InfoTip text="Configure and launch directly from Studio. No AI agent or TOML file is needed." />
            </div>
            <div className="segmented" role="group" aria-label="Setup detail mode">
              <button
                type="button"
                className={!advanced ? 'active' : ''}
                onClick={() => setAdvanced(false)}
              >
                Quick setup
              </button>
              <button
                type="button"
                className={advanced ? 'active' : ''}
                onClick={() => setAdvanced(true)}
              >
                Advanced
              </button>
            </div>
          </div>

          {err && (
            <div tabIndex={-1} role="alert" className="warn form-error">
              {err}
            </div>
          )}
          {issue &&
            ['experiment', 'dataset', 'traffic', 'hooks', 'provider'].includes(issue.field) && (
              <div tabIndex={-1} role="alert" className="warn form-error">
                {issue.message}
              </div>
            )}
          {p.redacted && (
            <div className="warn">
              Private fields were omitted. Re-enter them or keep current values.{' '}
              <button onClick={() => change({ redacted: false })}>Keep current</button>
            </div>
          )}

          {/* STEP 1: MODEL */}
          {step === 0 && (
            <>
              <p>Enter the API base URL and optional key. Choose List models to check the connection, or type the served model ID. No prompt is sent until you start the benchmark.</p>
              <div className="setup-heading">
                <span className="inline-title">
                  <small>Direct connection</small>
                  <InfoTip text="Connect to any local or remote inference server. Keys remain in memory only and are never written to disk." />
                </span>
                <button
                  type="button"
                  className="link"
                  disabled={sending}
                  onClick={() =>
                    tasks(async () => {
                      searching('Checking ports 11434, 1234, 8000…')
                      const found: LocalServer[] = (await api('discover', {})).servers
                      discovered(found)
                    })
                  }
                >
                  <Radar size={15} /> Find local servers
                </button>
              </div>

              {servers && (
                <div className="discovery note">
                  <div>
                    {servers.length
                      ? 'Select a discovered loopback server:'
                      : 'No local model lists found on 11434, 1234 or 8000. Enter an endpoint below.'}
                  </div>
                  {servers.map(({ label, target, models: ids, total }) => (
                    <button
                      key={target.base_url}
                      onClick={() => {
                        change({
                          ...target,
                          key: '',
                          reasoning: '',
                          enable_thinking: null,
                          model: ids.length === 1 ? ids[0] : '',
                        })
                        list(ids)
                        discovered(null)
                      }}
                    >
                      {label} · {target.base_url} · {total} {total === 1 ? 'model' : 'models'}
                    </button>
                  ))}
                </div>
              )}

              <div className="grid">
                <Field
                  label="Protocol"
                  info="API compatibility format used by your inference server or gateway."
                >
                  <Select
                    value={p.provider}
                    options={choices([
                      'OpenAI compatible',
                      'Ollama',
                      'LM Studio',
                      'vLLM',
                      'MLflow',
                      'Completions',
                      'Responses',
                      'Anthropic',
                      'TGI',
                      'Embeddings',
                      'Rerank',
                    ])}
                    set={(provider) =>
                      change({
                        ...(automatic && ['Embeddings', 'Rerank'].includes(provider)
                          ? applyRecipe(p, boot.recipes.smoke)
                          : {}),
                        provider,
                        ...(automatic ? {logprobs: !p.tokenizer && ['OpenAI compatible', 'LM Studio', 'vLLM', 'Completions'].includes(provider)} : {}),
                        continuous_usage: false,
                        ...(['Embeddings', 'Rerank'].includes(provider)
                          ? { stream: false, target_output: null, logprobs: false }
                          : {}),
                        ...(p.provider === 'Rerank' ? { extra: '' } : {}),
                        key: '',
                        model: '',
                        reasoning: '',
                        enable_thinking: null,
                        base_url:
                          provider === 'Ollama'
                            ? 'http://127.0.0.1:11434'
                            : provider === 'LM Studio'
                              ? 'http://127.0.0.1:1234/v1'
                              : ['Ollama', 'LM Studio'].includes(p.provider)
                                ? boot.defaults.base_url
                                : p.base_url,
                      })
                    }
                  />
                </Field>
                {text(
                  'base_url',
                  'Endpoint URL',
                  'Use the API base URL, e.g. https://api.example.com/v1. Editing it clears the key. Check the model ID before starting.',
                )}
                <div>
                  <Field
                    label="Model ID"
                    info="Served model name. Click List models to auto-fetch or type any ID manually."
                    issue={problem('model')}
                  >
                    <input
                      list="models"
                      value={p.model}
                      placeholder="Served model name"
                      onChange={(e) => change({ model: e.target.value })}
                    />
                    <datalist id="models">
                      {models.map((m) => (
                        <option key={m}>{m}</option>
                      ))}
                    </datalist>
                  </Field>
                  {models.length > 1 && (
                    <div style={{ marginTop: 8 }}>
                      <Field label="Discovered models">
                        <Select
                          value={models.includes(p.model) ? p.model : ''}
                          options={{ '': 'Select a model', ...choices(models) }}
                          set={(model) => change({ model })}
                        />
                      </Field>
                    </div>
                  )}
                </div>
                <div className="lookup">
                  <button
                    type="button"
                    disabled={sending}
                    onClick={() =>
                      tasks(async () => {
                        searching('Fetching models…')
                        const m: string[] = await api('models', {
                          provider: p.provider,
                          base_url: p.base_url,
                          key: p.key,
                        })
                        list(m)
                        if (m.length === 1) change({ model: m[0] })
                        notify(m.length === 1 ? '1 model selected' : m.length + ' models found')
                      })
                    }
                  >
                    <RefreshCw size={15} /> List models
                  </button>
                </div>
                {text(
                  'key',
                  p.provider === 'Anthropic' ? 'API key' : 'Bearer key',
                  'Optional. Kept in memory only and never saved to presets or reports.',
                  false,
                  'Optional · memory only',
                )}
                {thinking && (
                  <Field
                    label="Thinking"
                    info={
                      p.provider === 'Ollama'
                        ? 'Controls the Ollama think parameter.'
                        : 'Sends enable_thinking in chat_template_kwargs. Requires server template support.'
                    }
                  >
                    <Select
                      value={thinkingLabel(p)}
                      options={choices(['Provider default', 'On', 'Off'])}
                      set={(v) =>
                        change({
                          enable_thinking: v === 'Provider default' ? null : v === 'On',
                          reasoning: v === 'Provider default' ? p.reasoning : '',
                        })
                      }
                    />
                  </Field>
                )}
              </div>

              {looking && (
                <div role="status" className="note">
                  {looking}
                </div>
              )}
              {p.base_url.startsWith('http://') && hasKey && (
                <div className="warn">
                  HTTP sends the API key unencrypted. Use HTTPS for remote endpoints.
                </div>
              )}
              {p.provider === 'Anthropic' && (
                <div className="note">
                  Anthropic requires a completion limit (Limits step) and temperature 0–1.
                </div>
              )}
              {retrieval && (
                <div className="note">
                  Non-streaming single-turn requests with no output target.
                  {p.provider === 'Rerank' && ' Add {"documents":[...]} under Advanced options.'}
                </div>
              )}

              {!retrieval && (
                <div className="grid" style={{ marginBottom: 8 }}>
                  <label className="check">
                    <input
                      type="checkbox"
                      checked={!!(p.save_text || p.save_responses)}
                      disabled={p.save_text}
                      onChange={(e) => change({ save_responses: e.target.checked })}
                    />
                    Save visible replies locally
                  </label>
                  <small>
                    {p.save_text
                      ? 'Included with advanced text saving in Workload. Disable it there first.'
                      : 'Replies go into local history and HTML/JSON exports and may repeat private input.'}
                  </small>
                </div>
              )}

              {advanced && (
                <details className="advanced-box" open>
                  <summary>
                    {retrieval ? 'Retrieval payload' : 'Streaming & sampling parameters'}
                  </summary>
                  {!retrieval && (
                    <div className="grid">
                      {check('stream', 'Stream responses', 'Required for TTFT and TPOT metrics.')}
                      {(chat || p.provider === 'Completions') && (
                        <>
                          {check('usage', 'Request streamed usage', 'Ask server for token counts in the final SSE event.')}
                          {check('logprobs', 'Request token logprobs', 'Helps determine first-chunk size for exact TPOT.')}
                          {chat &&
                            pick(
                              'output_field',
                              'Output cap field',
                              choices(['max_tokens', 'max_completion_tokens']),
                            )}
                        </>
                      )}
                      {number('temperature', 'Temperature', false, '0 = deterministic; higher = more varied.')}
                      {!['Responses', 'Anthropic'].includes(p.provider) && number('seed', 'Seed', true)}
                      {number('top_p', 'Top P', true)}
                      {p.provider !== 'Responses' && number('top_k', 'Top K', true)}
                      {(thinking || p.provider === 'Completions') &&
                        number('presence', 'Presence penalty', true)}
                      {(thinking || p.provider === 'Completions') &&
                        number('frequency', 'Frequency penalty', true)}
                      {(thinking || p.provider === 'Responses') &&
                        p.enable_thinking == null &&
                        pick('reasoning', 'Reasoning effort', {
                          '': 'Provider default',
                          ...choices(
                            p.provider === 'Ollama'
                              ? ['on', 'off', 'low', 'medium', 'high']
                              : ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'],
                          ),
                        })}
                      {p.provider !== 'Responses' && (
                        <Field label="Stop sequences" info="One stop sequence per line.">
                          <textarea
                            rows={2}
                            value={p.stop.join('\n')}
                            onChange={(e) =>
                              change({ stop: e.target.value ? e.target.value.split('\n') : [] })
                            }
                          />
                        </Field>
                      )}
                    </div>
                  )}
                  <div className="grid">
                    {area(
                      'extra',
                      'Extra provider JSON',
                      p.provider === 'Rerank'
                        ? '{"documents":["First passage","Second passage"]}'
                        : '{}',
                      'Merged into each request payload.',
                    )}
                  </div>
                </details>
              )}
            </>
          )}

          {/* STEP 2: WORKLOAD */}
          {step === 1 && (
            <>
              <div className="setup-heading">
                <div className="segmented" role="group" aria-label="Workload library">
                  <button
                    type="button"
                    className={labGroup === 'presets' ? 'active' : ''}
                    onClick={() => setLabGroup('presets')}
                  >
                    Presets
                  </button>
                  <button
                    type="button"
                    className={labGroup === 'context' ? 'active' : ''}
                    onClick={() => setLabGroup('context')}
                  >
                    <Layers3 size={13} /> Context lab
                  </button>
                  <button
                    type="button"
                    className={labGroup === 'cache' ? 'active' : ''}
                    onClick={() => setLabGroup('cache')}
                  >
                    <Database size={13} /> Cache lab
                  </button>
                </div>
                <InfoTip text="Pick a preset or specialized Context / Cache test. Switching resets traffic while keeping your endpoint, cap, and budgets." />
              </div>

              {labGroup === 'presets' && (
                <div className="size-presets">
                  {['smoke', 'latency', 'capacity', 'automatic', 'cache', 'long_context', 'quality'].map((id) => {
                    const r = boot.recipes[id]
                    const template = applyRecipe(p, r)
                    const attempts =
                      (template.requests + template.warmup) *
                      template.levels.length *
                      template.lengths.length
                    return (
                      <button
                        key={id}
                        type="button"
                        disabled={['automatic', 'quality'].includes(id) && retrieval}
                        aria-pressed={id === 'automatic' ? automatic : recipeMatches(p, r)}
                        title={r.description}
                        onClick={() => change(template)}
                      >
                        <strong>{r.name}</strong>
                        <span>
                          {id === 'quality' ? 'One per labeled record' : id === 'automatic' ? 'Find and confirm a limit' : attempts + (attempts === 1 ? ' req' : ' reqs')}
                          {id === 'long_context' && ' · 100K'}
                        </span>
                      </button>
                    )
                  })}
                </div>
              )}

              {labGroup === 'context' && (
                <div className="recipe-grid-compact" style={{ marginBottom: 16 }}>
                  {contexts.map((m) => (
                    <button
                      key={m}
                      type="button"
                      className="recipe-chip"
                      aria-pressed={p.mode === m}
                      onClick={() => change(recipe(p, m))}
                    >
                      <strong>{modes[m]}</strong>
                      <small>{descriptions[m]}</small>
                    </button>
                  ))}
                </div>
              )}

              {labGroup === 'cache' && (
                <div className="recipe-grid-compact" style={{ marginBottom: 16 }}>
                  {cacheModes.map((m) => (
                    <button
                      key={m}
                      type="button"
                      className="recipe-chip"
                      aria-pressed={p.mode === m}
                      onClick={() => change(recipe(p, m))}
                    >
                      <strong>{modes[m]}</strong>
                      <small>{descriptions[m]}</small>
                    </button>
                  ))}
                </div>
              )}

              <div className="grid">
                {quality && (
                  <>
                    <Field wide label="Labeled questions" hint="Import up to 10,000 questions (8 MB). Each line needs a prompt or messages and an expected answer. Grading defaults to exact.">
                      <input type="file" accept=".jsonl,.ndjson" onChange={async ev => {
                        const file = ev.target.files?.[0]
                        ev.target.value = ''
                        if (!file) return
                        if (!file.size || file.size > 8_000_000) return notify('Use a nonempty file up to 8 MB.')
                        try { setQuestions(await file.text()) }
                        catch { notify('Could not read this file.') }
                      }} />
                    </Field>
                    <Field wide label="Or paste JSONL" issue={problem('dataset')} hint="Use grading exact, contains, json, mmlu or aime. Reference answers stay local.">
                      <textarea rows={6} spellCheck={false} value={p.dataset?.jsonl ?? ''} onChange={ev => setQuestions(ev.target.value)} />
                    </Field>
                    <div className="note wide">{p.dataset?.jsonl?.trim() ? num(p.requests) : 0} questions · One request per question, in file order. Failed and unparsed replies count as misses.</div>
                  </>
                )}
                {replay && !quality && (
                  <div className="note wide">
                    Input sizes come from the attached dataset.
                    <button
                      className="link"
                      onClick={() => {
                        setAdvanced(true)
                        open(2)
                      }}
                    >
                      Edit dataset
                    </button>
                  </div>
                )}
                {p.mode !== 'static' &&
                  !replay &&
                  array(
                    'lengths',
                    p.mode === 'progressive' ? 'Max input tokens' : 'Target input tokens',
                    'Comma-separated token lengths to test (e.g. 512, 2048, 8192).',
                  )}
                {!quality && number(
                  'requests',
                  p.mode === 'progressive' ? 'Conversations / group' : 'Requests / group',
                  false,
                  'Measured requests dispatched per (length × concurrency) group.',
                )}
                {automatic ? (
                  <Field label="Maximum concurrency" issue={problem('levels')}>
                    <Select value={String(p.levels.length)}
                      options={choices(Array.from({length: 63}, (_, i) => String(i + 2)))}
                      set={value => change({
                        levels: Array.from({length: Number(value)}, (_, i) => i + 1),
                        requests: Math.max(p.requests, Number(value)),
                      })} />
                  </Field>
                ) : serial ? (
                  <Field
                    label="Concurrency"
                    info="Cache probe modes run sequentially to isolate reuse behavior."
                  >
                    <input readOnly value="Sequential (1×)" />
                  </Field>
                ) : (
                  array(
                    'levels',
                    'Concurrency',
                    'Simultaneous in-flight requests, comma-separated (e.g. 1, 2, 4).',
                  )
                )}
                <Field label="Scenario" info={descriptions[p.mode]}>
                  <Select
                    value={p.mode}
                    options={modes}
                    set={(mode) => {
                      if (
                        replay &&
                        !confirm('Switch scenarios and remove the dataset from this draft?')
                      )
                        return
                      const defaults = recipe(p, mode)
                      const cache = cacheModes.includes(mode)
                      change({
                        mode,
                        ...(automatic ? {experiment: undefined} : {}),
                        dataset: undefined,
                        name:
                          autoName || Object.values(modes).includes(p.name)
                            ? defaults.name
                            : p.name,
                        target_output: defaults.target_output,
                        requests: cache ? Math.max(p.requests, defaults.requests) : p.requests,
                        levels:
                          automatic || (cache && (mode !== 'parallel' || Math.max(...p.levels) <= 1))
                            ? defaults.levels
                            : p.levels,
                        lengths:
                          (mode === 'sweep' && p.lengths.length === 1) || p.mode === 'static'
                            ? defaults.lengths
                            : p.lengths,
                      })
                    }}
                  />
                </Field>
                {text('name', 'Run name', 'Label shown in History and Comparisons.')}
                {p.mode === 'static' &&
                  area('prompt', 'Full prompt', 'Paste or load the prompt text')}
                {p.mode === 'generated' && (
                  <>
                    {number('parts', 'Source notes')}
                    {number('part_output', 'Output cap / note')}
                  </>
                )}
                {p.mode === 'progressive' && number('turns', 'Max turns')}
                {p.mode === 'retention' && number('depth', 'Passcode depth (%)')}
                {p.mode === 'shared' && number('prefix', 'Shared prefix (%)')}
                {p.mode === 'expiry' && number('delay', 'Delay (s)')}
                {p.mode === 'pressure' && number('documents', 'Intervening docs')}
              </div>

              {advanced && (
                <details className="advanced-box" open>
                  <summary>Tokenizer, custom prompts &amp; text storage</summary>
                  <div className="grid">
                    <Field
                      label="Token counter"
                      info="Upload a HuggingFace tokenizer.json for exact local token counting and reasoning estimates."
                    >
                      <Select
                        value={p.tokenizer}
                        options={{
                          '': 'Estimate · 4 chars/token',
                          ...Object.fromEntries(
                            boot.tokenizers.map((id) => [id, 'Tokenizer · ' + id.slice(0, 10)]),
                          ),
                        }}
                        set={(v) => change({ tokenizer: v })}
                      />
                    </Field>
                    <div className="lookup">
                      <label className="button">
                        <Upload size={14} /> Upload tokenizer.json
                        <input
                          hidden
                          type="file"
                          accept=".json"
                          onChange={(e) => {
                            const file = e.target.files?.[0]
                            if (file)
                              tasks(async () => {
                                const v = await api('tokenizer', file)
                                await reload()
                                change({ tokenizer: v.id })
                              })
                          }}
                        />
                      </label>
                      {!replay && (
                        <label className="button">
                          <Upload size={14} /> Load prompt
                          <input
                            hidden
                            type="file"
                            accept=".txt,.md,.json,.csv"
                            onChange={(e) => {
                              const f = e.target.files?.[0]
                              if (f) tasks(async () => change({ prompt: await f.text() }))
                            }}
                          />
                        </label>
                      )}
                    </div>
                    {!replay &&
                      area('system', 'System message', 'Optional system prompt')}
                    {!replay &&
                      p.mode !== 'retention' &&
                      p.mode !== 'static' &&
                      area(
                        'prompt',
                        p.mode === 'generated' ? 'Subject / final question' : 'User instruction',
                        'Leave empty for built-in workload',
                      )}
                    {check(
                      'save_text',
                      'Save prompts, options & responses',
                      'Stores full request text and options in local reports and presets.',
                    )}
                  </div>
                </details>
              )}
            </>
          )}

          {/* STEP 3: LIMITS */}
          {step === 2 && (
            <>
              {automatic && (
                <>
                  <p>Start at one request, double concurrency up to {p.levels.length}, then narrow the range after a miss. A fresh trial must confirm the highest passing level. Each passing request must meet both timing targets.</p>
                  <div className="grid">
                    {number('ttft', 'First visible token (ms)')}
                    {number('tpot', 'Per output token (ms)')}
                    <Field label="Minimum passing (%)">
                      <NumberBox value={p.experiment?.min_pass_pct ?? 95} set={n => change({experiment: {...p.experiment, min_pass_pct: n}})} />
                    </Field>
                    <Field label="Maximum errors (%)">
                      <NumberBox value={p.experiment?.max_error_pct ?? 1} set={n => change({experiment: {...p.experiment, max_error_pct: n}})} />
                    </Field>
                    {number('duration', 'Stop dispatch after (s)')}
                    <Field label="Stop after failures (0 disables)">
                      <NumberBox value={p.traffic?.failure_limit ?? 0} set={n => change({traffic: {...p.traffic, failure_limit: n}})} />
                    </Field>
                    {(chat || p.provider === 'Completions') && check('logprobs', 'Request token logprobs')}
                  </div>
                  <p>Per-token timing needs first-chunk counts. If logprobs are unsupported, turn them off and supply a matching tokenizer under Workload or use per-chunk usage.</p>
                </>
              )}
              {!retrieval && (
                <div className="target-note">
                  <span>
                    {customReply ? (
                      <>
                        {p.target_output != null && (
                          <span>Target: {num(p.target_output)} visible tok · </span>
                        )}
                        {p.max_output != null && (
                          <span>Cap: {num(p.max_output)} tok (incl. reasoning)</span>
                        )}
                      </>
                    ) : (
                      'Model controls reply length.'
                    )}
                  </span>
                  {customReply && (
                    <button
                      type="button"
                      className="link"
                      onClick={() => change({ target_output: null, max_output: null })}
                    >
                      Use model defaults
                    </button>
                  )}
                </div>
              )}

              <div className="grid">
                {number(
                  'max_output',
                  'Max output tokens',
                  true,
                  'Completion limit including reasoning tokens. Required to enforce token or spend caps.',
                )}
                {number(
                  'window',
                  'Context window',
                  false,
                  'Local validation limit matching your server context size (up to 2,000,000).',
                )}
                {number(
                  'timeout',
                  'Request timeout (s)',
                  false,
                  'Cancel a request if it exceeds this wall-clock duration.',
                )}
                {number(
                  'budget',
                  'Token budget',
                  false,
                  'Stops new dispatches before exceeding this total. 0 disables.',
                )}
                {number(
                  'spend',
                  'Spend limit (USD)',
                  false,
                  'Stops new dispatches before exceeding this estimated cost. 0 disables.',
                )}
                {p.mode !== 'retention' && !retrieval && !replay && (
                  <Field
                    label="Target output tokens"
                    info="Optional prompt hint asking for approximately this many visible tokens."
                    issue={problem('target_output')}
                  >
                    <NumberBox
                      optional
                      value={p.target_output ?? null}
                      placeholder="No target"
                      set={(n) => change({ target_output: n })}
                    />
                  </Field>
                )}
                {check(
                  'monitor',
                  'Sample local CPU, RAM & GPU',
                  'Collects host metrics every 2 seconds for synchronized hardware charts.',
                )}
              </div>

              {advanced && (
                <>
                  <details className="advanced-box" open>
                    <summary>Traffic, retries &amp; SLO targets</summary>
                    <div className="grid">
                      <Field label="Load pattern">
                        <Select
                          value={p.load}
                          options={loads}
                          set={(v) =>
                            change({
                              load: v,
                              ...(v !== 'rate' && p.traffic?.arrival ? { traffic: undefined } : {}),
                              ...(v === 'stress'
                                ? { levels: [1, 2, 4, 8, 16], requests: 32 }
                                : v === 'soak'
                                  ? { duration: 60, requests: 1000 }
                                  : {}),
                            })
                          }
                        />
                      </Field>
                      {number('warmup', 'Warm-up / group')}
                      {p.load === 'rate' && number('rps', 'Target req/s')}
                      {p.load === 'ramp' && number('ramp', 'Ramp duration (s)')}
                      {p.load === 'burst' && (
                        <>
                          {number('burst', 'Burst size')}
                          {number('interval', 'Interval (s)')}
                        </>
                      )}
                      {!automatic && number('duration', 'Duration limit (s)', false, '0 disables.')}
                      {number('retries', 'Retries / request')}
                      {!automatic && number('ttft', 'TTFT target (ms)', false, 'Used for goodput calculation.')}
                      {!automatic && number('tpot', 'TPOT target (ms)', false, 'Used for goodput calculation.')}
                      {text(
                        'prom_url',
                        'Prometheus URL',
                        'Optional /metrics endpoint for shared server counters.',
                        false,
                        'http://127.0.0.1:8000/metrics',
                      )}
                    </div>
                    <div style={{ margin: '0 14px 14px' }}>
                      <TrafficBuilder p={p} change={change} />
                      <ServerControls p={p} change={change} />
                    </div>
                  </details>

                  <details className="advanced-box">
                    <summary>Pricing profile</summary>
                    <div className="grid">
                      <label className="check">
                        <input
                          type="checkbox"
                          checked={c.enabled}
                          onChange={(e) => price({ enabled: e.target.checked })}
                        />
                        Calculate estimated costs
                      </label>
                      <Field label="Load from preset">
                        <Select
                          value=""
                          options={{
                            '': 'Choose preset',
                            ...Object.fromEntries(
                              boot.presets
                                .filter((b) => b.prices.enabled)
                                .map((b) => [b.name, b.prices.name + ' · ' + b.name]),
                            ),
                          }}
                          set={(name) => {
                            const b = boot.presets.find((b) => b.name === name)
                            if (b) price(b.prices)
                          }}
                        />
                      </Field>
                      {c.enabled && (
                        <>
                          <Field label="Profile name">
                            <input
                              value={c.name}
                              onChange={(e) => price({ name: e.target.value })}
                            />
                          </Field>
                          {rate('input', 'Input ($/M)')}
                          {rate('cached', 'Cache read ($/M)')}
                          {rate('write', 'Cache write ($/M)')}
                          {rate('output', 'Output ($/M)')}
                          {rate('reasoning', 'Reasoning ($/M)', true)}
                          {rate('hourly', 'Compute ($/hr)')}
                          {rate('threshold', 'Long-context threshold')}
                          {rate('multiplier', 'Multiplier')}
                          <Field label="Currency">
                            <Select
                              value={c.currency}
                              options={choices(['USD', 'INR'])}
                              set={(currency) => price({ currency })}
                            />
                          </Field>
                          {c.currency === 'INR' && rate('inr', 'INR / USD')}
                        </>
                      )}
                    </div>
                  </details>

                  {!quality && <details className="advanced-box">
                    <summary>Experiment builder &amp; datasets</summary>
                    <div style={{ padding: '0 14px 14px' }}>
                      <ExperimentBuilder p={p} change={change} notify={notify}
                        autoCapacity={() => change(applyRecipe(p, boot.recipes.automatic))} />
                    </div>
                  </details>}
                </>
              )}
            </>
          )}

          {/* STEP 4: REVIEW & RUN */}
          {step === 3 && review && (
            <>
              <div className="note" style={{ marginBottom: 12 }}>
                <b>{p.model}</b>
                <span>· POST {review.url}</span>
              </div>
              {p.hooks?.ready_seconds || p.hooks?.reset_cache || p.hooks?.profiler ? (
                <div className="warn">
                  Selected server controls will also call {new URL(review.url).origin}.
                </div>
              ) : null}
              {review.max_steps_per_session && (
                <p>
                  {review.sessions_per_trial} sessions / trial · up to{' '}
                  {review.max_steps_per_session} steps · {review.simulated_tools} simulated tools
                </p>
              )}
              {quality && <p>Score {num(review.measured)} questions against local references. Inspect individual grades in Requests.</p>}
              {review.dataset_hash && (
                <p style={{ overflowWrap: 'anywhere' }}>Dataset SHA-256 · {review.dataset_hash}</p>
              )}
              <div className="review">
                {Object.entries({
                  'Measured (max)': num(review.measured),
                  'Warm-up': num(review.warmup),
                  'Prep / pressure': num(review.prep),
                  'Maximum attempts': num(review.attempts),
                  ...(automatic ? {
                    'Concurrency ceiling': p.levels.length,
                    'First / per token': p.ttft + ' / ' + p.tpot + ' ms',
                    'Pass / errors': '≥ ' + (p.experiment?.min_pass_pct ?? 95) + '% / ≤ ' + (p.experiment?.max_error_pct ?? 1) + '%',
                    'Confirmations': p.experiment?.hold_trials,
                    'Dispatch limit': p.duration + ' s',
                    'Failure stop': p.traffic?.failure_limit || 'Off',
                    'Request logprobs': p.logprobs ? 'Yes' : 'No',
                  } : {}),
                  'Content tok/req': num(review.content_tokens),
                  'Output cap':
                    review.max_output == null ? 'Model default' : num(review.max_output),
                  ...(review.max_output != null
                    ? {
                        'Tokens at caps': num(review.tokens),
                        'Est. cost (caps)': money(review.cost, c),
                      }
                    : {}),
                  ...workloadSummary(p),
                  ...(thinking ? { Thinking: thinkingLabel(p) } : {}),
                  'Save replies': !retrieval && (p.save_text || p.save_responses) ? 'Yes' : 'No',
                  'Token budget': p.budget ? num(p.budget) : 'Off',
                  'Spend limit': p.spend ? '$' + p.spend : 'Off',
                }).map(([k, v]) => (
                  <div key={k}>
                    <small>{k}</small>
                    <strong>{v}</strong>
                  </div>
                ))}
              </div>
              {p.budget > 0 && p.budget < review.first_reservation && (
                <div className="warn">
                  Token budget is smaller than the first reservation ({num(review.first_reservation)}).
                  Raise the budget or shorten input lengths.
                </div>
              )}
              {p.base_url.startsWith('http://') && (
                <div className="warn">
                  <AlertTriangle size={15} /> HTTP sends prompts and keys unencrypted.
                </div>
              )}
              {busy && <div className="warn">Finish or stop the active run first.</div>}
            </>
          )}

          <div className="foot">
            <div className="flex">
              {step > 0 && (
                <button type="button" disabled={sending} onClick={() => open(step - 1)}>
                  <ArrowLeft size={15} /> Back
                </button>
              )}
              <button
                type="button"
                disabled={sending}
                onClick={() =>
                  tasks(async () => {
                    if (!validate()) return
                    if (
                      boot.presets.some((b) => b.name === p.name) &&
                      !confirm('Replace the existing preset?')
                    )
                      return
                    await api('preset', { ...p, key: undefined })
                    await reload()
                    notify('Preset saved locally')
                  })
                }
              >
                <Save size={15} /> Save preset
              </button>
            </div>
            {step < 2 ? (
              <button type="button" className="primary" disabled={sending} onClick={() => open(step + 1)}>
                Next: {steps[step + 1]} <ArrowRight size={15} />
              </button>
            ) : step === 2 ? (
              <button type="button" className="primary" disabled={sending} onClick={() => open(3)}>
                Preview &amp; Review <ArrowRight size={15} />
              </button>
            ) : (
              <button
                type="button"
                className="primary"
                disabled={sending || busy || !review}
                onClick={() => tasks(async () => onStart((await api('run', p)).id))}
              >
                <Play size={15} /> Start benchmark
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Compact Sticky Preview Sidebar */}
      <aside inert={sending}>
        <div className="card pad">
          <div className="heading tight">
            <h3 className="inline-title">
              Workload preview
              <InfoTip text="Preview validates locally without sending inference requests. Only Start benchmark contacts your model." />
            </h3>
          </div>
          <p style={{ margin: '0 0 8px', color: 'var(--ink-2)', fontWeight: 560 }}>{p.name}</p>
          <div className="pair">
            <small>Model</small>
            <b>{p.model || 'Not set'}</b>
          </div>
          <div className="pair">
            <small>Input</small>
            <b>
              {quality ? 'Labeled questions' : p.dataset?.workflow
                ? 'Agent sessions'
                : p.dataset?.jsonl
                  ? 'JSONL replay'
                  : p.dataset?.mix?.length
                    ? 'Mixed sizes'
                    : p.mode === 'static'
                      ? 'Custom text'
                      : p.lengths.join(' / ')}
            </b>
          </div>
          <div className="pair">
            <small>Concurrency</small>
            <b>{automatic ? '1 to ' + p.levels.length : serial ? '1× (seq)' : p.levels.join(' / ')}</b>
          </div>
          <div className="pair">
            <small>Est. attempts</small>
            <b>{estimatedAttempts == null ? 'On review' : num(estimatedAttempts)}</b>
          </div>
          <div className="pair">
            <small>Est. input tok</small>
            <b>{estimatedInputTokens == null ? '—' : '≈ ' + num(Math.round(estimatedInputTokens))}</b>
          </div>
          <div className="pair">
            <small>Output cap</small>
            <b>{p.max_output == null ? 'Model default' : num(p.max_output)}</b>
          </div>
          <div className="pair">
            <small>Pricing</small>
            <b>{c.enabled ? c.name : 'Off'}</b>
          </div>
          {step !== 3 && (
            <button type="button" className="primary full" disabled={sending} onClick={() => open(3)}>
              Review &amp; Run <ChevronRight size={15} />
            </button>
          )}
          <small style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 10 }}>
            <ShieldCheck size={14} /> Manual run · no agent needed
          </small>
        </div>

        <div className="card pad">
          <h3 style={{ marginBottom: 6 }}>Saved presets</h3>
          {!boot.presets.length && <small>No presets saved yet.</small>}
          {boot.presets.map((b) => (
            <div key={b.name} className="preset">
              <button
                type="button"
                onClick={() => {
                  set({ ...b, hooks: undefined })
                  list([])
                  flag(null)
                  select(0)
                  show(null)
                  error('')
                }}
              >
                <Check size={14} />
                {b.name}
              </button>
              <button
                type="button"
                title="Delete preset"
                aria-label={'Delete ' + b.name}
                onClick={() =>
                  tasks(async () => {
                    if (confirm('Delete ' + b.name + '?')) {
                      await api('remove', { name: b.name })
                      await reload()
                    }
                  })
                }
              >
                <Trash2 size={14} />
              </button>
            </div>
          ))}
        </div>
      </aside>
    </div>
  )
}
