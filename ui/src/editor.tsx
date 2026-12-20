import { useState, useEffect, useRef, type ReactNode } from 'react'
import {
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
} from 'lucide-react'
import {
  api,
  applyRecipe,
  recipeMatches,
  thinkingLabel,
  draftIssue,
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

export function Field({
  label,
  children,
  wide = false,
  hint,
  issue,
}: {
  label: string
  children: ReactNode
  wide?: boolean
  hint?: string
  issue?: string
}) {
  return (
    <label className={wide ? 'field wide' : 'field'}>
      <span>{label}</span>
      {children}
      {issue && (
        <small role="alert" className="field-error">
          {issue}
        </small>
      )}
      {hint && <small>{hint}</small>}
    </label>
  )
}
export function Select({
  value,
  options,
  set,
}: {
  value: string
  options: Opts
  set: (s: string) => void
}) {
  return (
    <select value={value} onChange={(e) => set(e.target.value)}>
      {Object.entries(options).map(([k, v]) => (
        <option key={k} value={k}>
          {v}
        </option>
      ))}
    </select>
  )
}
function NumberBox({
  value,
  set,
  optional = false,
  placeholder,
}: {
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
function NumberList({
  values,
  set,
  list,
}: {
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
const choices = (a: string[]) => Object.fromEntries(a.map((v) => [v, v]))
export const cacheModes = ['identical', 'shared', 'mutate', 'expiry', 'pressure', 'parallel']
export const contexts = ['sweep', 'progressive', 'generated', 'retention', 'static']
export function recipe(p: Plan, mode: string): Plan {
  const cache = cacheModes.includes(mode)
  return {
    ...p,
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
const tabs = ['Quick setup', 'Model', 'Load & limits', 'Pricing', 'Review']
export function Editor({ p, set, boot, reload, notify, busy, initial, onStart }: Props) {
  const [tab, select] = useState(initial),
    [err, error] = useState(''),
    [review, show] = useState<Row | null>(null),
    [models, list] = useState<string[]>([]),
    [servers, discovered] = useState<LocalServer[] | null>(null),
    [issue, flag] = useState<DraftIssue | null>(null),
    [looking, searching] = useState(''),
    [sending, pending] = useState(false)
  const form = useRef<HTMLDivElement>(null)
  const problem = (key: string) => (issue?.field === key ? issue.message : undefined)
  useEffect(() => {
    if (!issue && !err) return
    const target = form.current?.querySelector<HTMLElement>('.field-error, .form-error')
    const details = target?.closest('details')
    if (details) details.open = true
    const field = target?.closest('label')?.querySelector<HTMLElement>('input,textarea,select')
    ;(field ?? target)?.focus({ preventScroll: true })
    target?.scrollIntoView({ block: 'center' })
  }, [issue, err, tab])
  const autoName = Object.values(boot.recipes).some((r) => r.name === p.name)
  const change = (patch: Partial<Plan>) => {
    const next = { ...p, ...patch }
    if (
      !patch.name &&
      autoName &&
      !Object.values(boot.recipes).some((r) => r.name === p.name && recipeMatches(next, r))
    )
      next.name = 'Custom benchmark'
    if (next.provider !== p.provider || next.base_url !== p.base_url) list([])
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
    } catch (e: any) {
      error(e.message)
    } finally {
      pending(false)
      searching('')
    }
  }
  function validate() {
    const bad = draftIssue(p)
    if (!bad) return true
    if (
      !(tab === 1 && ['base_url', 'model'].includes(bad.field)) &&
      !(tab === 2 && bad.field === 'requests')
    )
      select(bad.tab)
    flag(bad)
    error('')
    show(null)
    return false
  }
  const open = (i: number) => {
    if (i === 4) {
      if (!validate()) return
      tasks(async () => {
        const v = await api('preview', { ...p, key: undefined })
        show(v)
        select(4)
        form.current?.scrollIntoView({ block: 'start' })
      })
    } else {
      select(i)
      error('')
      flag(null)
    }
  }
  const text = (name: keyof Plan, label: string, wide = false, placeholder = '') => (
    <Field label={label} wide={wide} issue={problem(name)}>
      <input
        autoComplete="off"
        type={name === 'key' ? 'password' : 'text'}
        value={String(p[name] ?? '')}
        placeholder={placeholder}
        onChange={(e) =>
          change({ [name]: e.target.value, ...(name === 'base_url' ? { key: '', model: '' } : {}) })
        }
      />
    </Field>
  )
  const number = (name: keyof Plan, label: string, optional = false, hint?: string) => (
    <Field label={label} hint={hint} issue={problem(name)}>
      <NumberBox optional={optional} value={p[name] as number} set={(n) => change({ [name]: n })} />
    </Field>
  )
  const pick = (name: keyof Plan, label: string, options: Opts) => (
    <Field label={label}>
      <Select value={String(p[name])} options={options} set={(v) => change({ [name]: v })} />
    </Field>
  )
  const array = (name: 'lengths' | 'levels', label: string) => (
    <Field label={label} hint="Separate values with commas" issue={problem(name)}>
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
  const check = (name: keyof Plan, label: string) => (
    <label className="check">
      <input
        type="checkbox"
        checked={!!p[name]}
        onChange={(e) => change({ [name]: e.target.checked })}
      />
      {label}
    </label>
  )
  const area = (name: 'prompt' | 'system' | 'extra', label: string, placeholder = '') => (
    <Field label={label} wide issue={problem(name)}>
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
  const hasKey = !!p.key
  const customReply = p.max_output != null || p.target_output != null
  const modelField = (
    <div>
      <Field label="Model or endpoint ID" issue={problem('model')}>
        <input
          list="models"
          value={p.model}
          placeholder="Enter the served model name"
          onChange={(e) => change({ model: e.target.value })}
        />
        <datalist id="models">
          {models.map((m) => (
            <option key={m}>{m}</option>
          ))}
        </datalist>
      </Field>
      {models.length > 1 && (
        <Field label="Discovered models">
          <Select
            value={models.includes(p.model) ? p.model : ''}
            options={{ '': 'Select a discovered model', ...choices(models) }}
            set={(model) => change({ model })}
          />
        </Field>
      )}
    </div>
  )
  const connection = (
    <>
      <div className="setup-heading">
        <h2>Model connection</h2>
        <button
          className="link"
          disabled={sending}
          onClick={() =>
            tasks(async () => {
              searching('Checking three local model lists…')
              const found: LocalServer[] = (await api('discover', {})).servers
              discovered(found)
            })
          }
        >
          <Radar /> Find local servers
        </button>
      </div>
      {servers && (
        <div className="discovery note">
          <div>
            {servers.length
              ? 'Choose a local endpoint. Names are based on the usual ports.'
              : 'No model lists found on ports 11434, 1234 or 8000. Start a server or enter the connection manually.'}
          </div>
          {servers.map(({ label, target, models: ids, total }) => (
            <button
              key={target.base_url}
              onClick={() => {
                change({ ...target, key: '', reasoning: '', enable_thinking: null, model: ids.length === 1 ? ids[0] : '' })
                list(ids)
                discovered(null)
              }}
            >
              {label} · {target.base_url} · {total} {total === 1 ? 'model' : 'models'}
            </button>
          ))}
        </div>
      )}
      <div className="grid connection">
        <Field label="Protocol / gateway">
          <Select
            value={p.provider}
            options={choices(['OpenAI compatible', 'Ollama', 'LM Studio', 'vLLM', 'MLflow'])}
            set={(provider) =>
              change({
                provider,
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
        {text('base_url', 'API base URL')}
        {modelField}
        <div className="lookup">
          <button
            disabled={sending}
            onClick={() =>
              tasks(async () => {
                searching('Looking up models…')
                const m: string[] = await api('models', {
                  provider: p.provider,
                  base_url: p.base_url,
                  key: p.key,
                })
                list(m)
                if (m.length === 1) change({ model: m[0] })
                notify(m.length === 1 ? '1 model found and selected' : m.length + ' models found')
              })
            }
          >
            <RefreshCw /> List models
          </button>
          {tab === 0 && (
            <button className="link" onClick={() => open(1)}>
              {hasKey ? 'Key set' : 'Provider & key'} <ChevronRight />
            </button>
          )}
        </div>
        {tab === 1 && text('key', 'Bearer key · memory only', false, 'Optional')}
      </div>
      {looking && (
        <div role="status" className="note">
          {looking}
        </div>
      )}
      {p.base_url.startsWith('http://') && hasKey && (
        <div className="warn">HTTP sends the key in clear text. Use HTTPS for remote services.</div>
      )}
    </>
  )
  return (
    <div className="editor" ref={form} aria-busy={sending}>
      <div className="card">
        <div className="tabs">
          {tabs.map((t, i) => (
            <button
              key={t}
              className={tab === i ? 'chosen' : ''}
              disabled={sending}
              onClick={() => open(i)}
            >
              {t}
            </button>
          ))}
        </div>
        <div className="pad" inert={sending}>
          {err && (
            <div tabIndex={-1} role="alert" className="warn form-error">
              {err}
            </div>
          )}
          {p.redacted && (
            <div className="warn">
              Private fields were omitted. Re-enter them or continue with the current text.{' '}
              <button onClick={() => change({ redacted: false })}>Use current fields</button>
            </div>
          )}
          {(tab === 0 || tab === 1) && (
            <>
              {connection}
              <div className="grid reply-controls">
                <Field
                  label="Thinking"
                  hint={p.provider === 'Ollama' ? 'Controls the Ollama think parameter.' : 'On and Off require chat template support.'}
                >
                  <Select
                    value={thinkingLabel(p)}
                    options={choices(['Provider default', 'On', 'Off'])}
                    set={(v) => change({
                      enable_thinking: v === 'Provider default' ? null : v === 'On',
                      reasoning: v === 'Provider default' ? p.reasoning : '',
                    })}
                  />
                </Field>
                <div>
                  <label className="check">
                    <input type="checkbox" checked={!!(p.save_text || p.save_responses)}
                      disabled={p.save_text}
                      onChange={(e) => change({ save_responses: e.target.checked })} />
                    Save model responses
                  </label>
                  <small>{p.save_text ? 'Included with advanced text saving.' : 'Visible replies go into local history and HTML/JSON exports. They may contain private data.'}</small>
                </div>
              </div>
            </>
          )}
          {tab === 0 && (
            <>
              <div className="setup-heading">
                <h2>Benchmark recipe</h2>
                <small>Resets traffic and prompts. Keeps budgets and output cap.</small>
              </div>
              <div className="size-presets">
                {['smoke', 'latency', 'capacity', 'cache', 'long_context'].map((id) => {
                  const r = boot.recipes[id]
                  const template = applyRecipe(p, r)
                  const attempts =
                    (template.requests + template.warmup) *
                    template.levels.length *
                    template.lengths.length
                  return (
                    <button
                      key={id}
                      aria-pressed={recipeMatches(p, r)}
                      title={r.description}
                      onClick={() => change(template)}
                    >
                      <strong>{r.name}</strong>
                      <span>
                        {attempts} {attempts === 1 ? 'request' : 'requests'}
                        {id === 'long_context' && ' · 100K input'}
                      </span>
                    </button>
                  )
                })}
              </div>
              <div className="grid setup-size">
                {p.mode !== 'static' &&
                  array(
                    'lengths',
                    p.mode === 'progressive' ? 'Stop at input tokens' : 'Target input tokens',
                  )}
                {number(
                  'requests',
                  p.mode === 'progressive' ? 'Conversations per group' : 'Requests per group',
                )}
                {serial ? (
                  <Field label="Concurrency">
                    <input readOnly value="Sequential probes" />
                  </Field>
                ) : (
                  array('levels', 'Concurrency')
                )}
              </div>
              <div className="grid">
                <Field label="Scenario">
                  <Select
                    value={p.mode}
                    options={modes}
                    set={(mode) => {
                      const defaults = recipe(p, mode)
                      const cache = cacheModes.includes(mode)
                      change({
                        mode,
                        name:
                          autoName || Object.values(modes).includes(p.name)
                            ? defaults.name
                            : p.name,
                        target_output: defaults.target_output,
                        requests: cache ? Math.max(p.requests, defaults.requests) : p.requests,
                        levels:
                          cache && (mode !== 'parallel' || Math.max(...p.levels) <= 1)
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
                {text('name', 'Run name')}
                {p.mode !== 'unique' && <div className="note wide">{descriptions[p.mode]}</div>}
                {p.mode === 'static' &&
                  area('prompt', 'Full prompt', 'Paste or upload the full prompt')}
                {p.mode === 'generated' && (
                  <>
                    {number('parts', 'Source notes')}
                    {number('part_output', 'Output cap per note')}
                  </>
                )}
                {p.mode === 'progressive' && number('turns', 'Max turns per conversation')}
                {p.mode === 'retention' && number('depth', 'Passcode depth (%)')}
                {p.mode === 'shared' && number('prefix', 'Shared document (%)')}
                {p.mode === 'expiry' && number('delay', 'Delay between repeats (s)')}
                {p.mode === 'pressure' && number('documents', 'Intervening documents')}
              </div>
              <div className="target-note">
                {customReply ? (
                  <>
                    {p.target_output != null && (
                      <span>Target of {num(p.target_output)} visible tokens. </span>
                    )}
                    {p.max_output != null && (
                      <span>Limit of {num(p.max_output)} tokens including reasoning. </span>
                    )}
                    <button
                      className="link"
                      onClick={() => change({ target_output: null, max_output: null })}
                    >
                      Use model defaults
                    </button>
                  </>
                ) : (
                  'The model chooses the reply length. Set an optional output limit in Advanced settings.'
                )}
              </div>
              <details className="advanced-box">
                <summary>
                  Advanced settings{' '}
                  <small>Reply length, context window, tokenizer &amp; prompts</small>
                </summary>
                <div className="grid">
                  {p.mode !== 'retention' && (
                    <Field
                      label="Target output tokens"
                      issue={problem('target_output')}
                      hint="Optional length instruction for visible text"
                    >
                      <NumberBox
                        optional
                        value={p.target_output ?? null}
                        placeholder="No length instruction"
                        set={(n) => change({ target_output: n })}
                      />
                    </Field>
                  )}
                  {number(
                    'max_output',
                    'Max output tokens',
                    true,
                    'Optional limit including reasoning',
                  )}
                  {number(
                    'window',
                    'Context window',
                    false,
                    'Match the server limit. Include input, formatting, reasoning and answer.',
                  )}
                  <Field
                    label="Content token counter"
                    hint="Use a matching tokenizer to estimate missing thinking counts when reasoning events are present."
                  >
                    <Select
                      value={p.tokenizer}
                      options={{
                        '': 'Estimate · 4 characters/token',
                        ...Object.fromEntries(
                          boot.tokenizers.map((id) => [id, 'Tokenizer · ' + id.slice(0, 10)]),
                        ),
                      }}
                      set={(v) => change({ tokenizer: v })}
                    />
                  </Field>
                  <div className="wide flex">
                    <label className="button">
                      <Upload /> Upload tokenizer.json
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
                    <label className="button">
                      <Upload /> Load text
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
                  </div>
                  {area('system', 'System message', 'Optional instructions for every request')}
                  {p.mode !== 'retention' &&
                    p.mode !== 'static' &&
                    area(
                      'prompt',
                      p.mode === 'generated' ? 'Subject and final question' : 'User instruction',
                      'Leave empty for the built-in workload',
                    )}
                  {check(
                    'save_text',
                    'Save prompts, provider options and responses in reports, and prompt settings in presets',
                  )}
                </div>
              </details>
            </>
          )}
          {tab === 1 && (
            <>
              <small>Manual IDs work even when model discovery is disabled.</small>
              <div className="grid">{check('stream', 'Stream responses')}</div>
              <details className="advanced-box">
                <summary>
                  Advanced generation <small>Sampling, reasoning &amp; provider options</small>
                </summary>
                <div className="grid">
                  {p.provider !== 'Ollama' && (
                    <>
                      {check('usage', 'Request streamed usage')}
                      {check('logprobs', 'Request token logprobs')}
                      {pick(
                        'output_field',
                        'Output cap parameter',
                        choices(['max_tokens', 'max_completion_tokens']),
                      )}
                    </>
                  )}
                </div>
                <h2>Generation</h2>
                <div className="grid">
                  {number('temperature', 'Temperature')}
                  {number('seed', 'Seed', true)}
                  {number('top_p', 'Top P', true)}
                  {number('top_k', 'Top K', true)}
                  {number('presence', 'Presence penalty', true)}
                  {number('frequency', 'Frequency penalty', true)}
                  {p.enable_thinking != null ? (
                    <small>Choose Provider default for thinking to set reasoning effort separately.</small>
                  ) : pick('reasoning', 'Reasoning effort', {
                    '': 'Provider default',
                    ...choices(
                      p.provider === 'Ollama'
                        ? ['on', 'off', 'low', 'medium', 'high']
                        : ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'],
                    ),
                  })}
                  <Field label="Stop sequences · one per line">
                    <textarea
                      rows={2}
                      value={p.stop.join('\n')}
                      onChange={(e) =>
                        change({ stop: e.target.value ? e.target.value.split('\n') : [] })
                      }
                    />
                  </Field>
                  {area('extra', 'Additional provider options · JSON object', '{}')}
                </div>
              </details>
            </>
          )}
          {tab === 2 && (
            <>
              <h2>Traffic</h2>
              <div className="grid">
                <Field label="Load pattern">
                  <Select
                    value={p.load}
                    options={loads}
                    set={(v) =>
                      change({
                        load: v,
                        ...(v === 'stress'
                          ? { levels: [1, 2, 4, 8, 16], requests: 32 }
                          : v === 'soak'
                            ? { duration: 60, requests: 1000 }
                            : {}),
                      })
                    }
                  />
                </Field>
                {array('levels', 'Concurrency levels')}
                {serial && (
                  <div className="wide note">
                    Reuse probes run in order. Choose concurrent reuse to send simultaneous repeats.
                  </div>
                )}
                {number(
                  'requests',
                  p.mode === 'progressive' ? 'Conversations per group' : 'Requests per group',
                )}
                {number('warmup', 'Warm-up per group')}
                {p.load === 'rate' && number('rps', 'Target requests/s')}
                {p.load === 'ramp' && number('ramp', 'Ramp duration (s)')}
                {p.load === 'burst' && (
                  <>
                    {number('burst', 'Burst size')}
                    {number('interval', 'Interval (s)')}
                  </>
                )}
                {number('duration', 'Run duration limit (s)', false, '0 disables the time limit')}
                {number('timeout', 'Request timeout (s)')}
                {number('retries', 'Retries per request')}
                {number('budget', 'Total token budget', false, '0 disables the dispatch limit')}
                {number('spend', 'Spend limit (USD)', false, '0 disables the dispatch limit')}
              </div>
              <h2>Performance targets</h2>
              <div className="grid">
                {number('ttft', 'Time to first token (ms)')}
                {number('tpot', 'Time per output token (ms)')}
                {check('monitor', 'Sample local CPU, RAM and NVIDIA GPU')}
                {text(
                  'prom_url',
                  'Optional vLLM metrics URL',
                  false,
                  'http://127.0.0.1:8000/metrics',
                )}
              </div>
            </>
          )}
          {tab === 3 && (
            <>
              <h2>Pricing profile</h2>
              <div className="grid">
                <label className="check">
                  <input
                    type="checkbox"
                    checked={c.enabled}
                    onChange={(e) => price({ enabled: e.target.checked })}
                  />{' '}
                  Calculate costs
                </label>
                <Field label="Load saved profile">
                  <Select
                    value=""
                    options={{
                      '': 'Choose a preset',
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
                    <div className="wide note">
                      Enter USD per million tokens. Cache reads and writes replace the standard
                      input charge on those tokens. Set undiscounted rates equal to the standard
                      rate.
                    </div>
                    <Field label="Profile name">
                      <input value={c.name} onChange={(e) => price({ name: e.target.value })} />
                    </Field>
                    {rate('input', 'Standard input')}
                    {rate('cached', 'Cache read')}
                    {rate('write', 'Cache write')}
                    {rate('output', 'Output')}
                    {rate('reasoning', 'Reasoning · defaults to output', true)}
                    {rate('hourly', 'Compute per hour (USD)')}
                    {rate('threshold', 'Long-context threshold · 0 disables')}
                    {rate('multiplier', 'Token price multiplier above threshold')}
                    <Field label="Display currency">
                      <Select
                        value={c.currency}
                        options={choices(['USD', 'INR'])}
                        set={(currency) => price({ currency })}
                      />
                    </Field>
                    {c.currency === 'INR' && rate('inr', 'INR per USD')}
                  </>
                )}
              </div>
            </>
          )}
          {tab === 4 && review && (
            <>
              <h2>Review before sending</h2>
              <div className="note wrap">
                <b>{p.model}</b> · POST {review.url}
              </div>
              <div className="review">
                {Object.entries({
                  'Measured requests · up to': num(review.measured),
                  'Warm-up': num(review.warmup),
                  'Preparation / pressure': num(review.prep),
                  'Attempts with retries': num(review.attempts),
                  Thinking: thinkingLabel(p),
                  'Save responses': p.save_text || p.save_responses ? 'Yes' : 'No',
                  ...(review.target_output
                    ? { 'Visible output target / reply': num(review.target_output) }
                    : {}),
                  'Completion limit':
                    review.max_output == null ? 'Model default' : num(review.max_output),
                  ...(review.max_output == null
                    ? {}
                    : {
                        'Total tokens at caps': num(review.tokens),
                        'Token cost at caps': money(review.cost, c),
                      }),
                  'Token budget': p.budget ? num(p.budget) : 'Off',
                  'Spend limit': p.spend ? '$' + p.spend : 'Off',
                }).map(([k, v]) => (
                  <div key={k}>
                    <small>{k}</small>
                    <strong>{v}</strong>
                  </div>
                ))}
              </div>
              <p>
                First measured prompt ≈ {num(review.content_tokens)} content tokens.{' '}
                {review.max_output == null
                  ? 'The server controls the completion limit. Total tokens and cost depend on the reply, including reasoning.'
                  : 'Initial reservation ≈ ' +
                    num(review.first_reservation) +
                    ' tokens including formatting and output.'}
              </p>
              {p.budget > 0 && p.budget < review.first_reservation && (
                <div className="warn">
                  The token budget is too small for the first planned measurement. Increase it or
                  reduce the lengths.
                </div>
              )}
              {review.max_output != null && (
                <p>
                  Estimates use configured lengths and the highest configured rate per category.
                  Chat formatting, hardware time, custom text and provider accounting may change
                  totals. Limits stop new dispatches and cannot guarantee an invoice cap.
                </p>
              )}
              {p.base_url.startsWith('http://') && (
                <div className="warn">
                  <AlertTriangle /> This connection uses HTTP. Prompts and any key travel
                  unencrypted.
                </div>
              )}
              {busy && <div className="warn">Finish or stop the active run first.</div>}
            </>
          )}
          <div className="foot">
            <button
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
              <Save /> Save preset
            </button>
            {tab < 4 ? (
              <button disabled={sending} className="primary" onClick={() => open(4)}>
                Review run <ArrowRight />
              </button>
            ) : (
              <button
                className="primary"
                disabled={sending || busy || !review}
                onClick={() => tasks(async () => onStart((await api('run', p)).id))}
              >
                <Play /> Start benchmark
              </button>
            )}
          </div>
        </div>
      </div>
      <aside inert={sending}>
        <div className="card pad">
          <div className="eyebrow">Run summary</div>
          <h2>{p.name}</h2>
          {Object.entries({
            Model: p.model || 'Choose model',
            Input: p.mode === 'static' ? 'Custom text' : p.lengths.join(' / '),
            ...(p.target_output ? { 'Output target': num(p.target_output) } : {}),
            'Output limit': p.max_output == null ? 'Model default' : num(p.max_output),
            Concurrency: p.levels.join(' / '),
            'Requests / group': num(p.requests),
            'Max attempts': num(
              p.levels.length *
                (p.mode === 'static' ? 1 : p.lengths.length) *
                (p.requests * (p.mode === 'progressive' ? p.turns : 1) +
                  p.warmup +
                  (p.mode === 'generated' ? p.parts : p.mode === 'pressure' ? p.documents : 0)) *
                (p.retries + 1),
            ),
            Stream: p.stream ? 'On' : 'Off',
            Thinking: thinkingLabel(p),
            'Save responses': p.save_text || p.save_responses ? 'Yes' : 'No',
            Pricing: c.enabled ? c.name : 'Off',
          }).map(([k, v]) => (
            <div key={k} className="pair">
              <small>{k}</small>
              <b>{v}</b>
            </div>
          ))}
          {tab !== 4 && (
            <button className="primary full" disabled={sending} onClick={() => open(4)}>
              Review run <ChevronRight />
            </button>
          )}
          <p>
            <ShieldCheck size={15} /> Preview runs locally. Only Start sends prompts.
          </p>
        </div>
        <div className="card pad">
          <h3>Saved presets</h3>
          {!boot.presets.length && (
            <p>Save this configuration to reuse its model, workload and rates.</p>
          )}
          {boot.presets.map((b) => (
            <div key={b.name} className="preset">
              <button
                onClick={() => {
                  set(b)
                  list([])
                  flag(null)
                  select(0)
                  show(null)
                  error('')
                }}
              >
                <Check />
                {b.name}
              </button>
              <button
                title="Delete preset"
                onClick={() =>
                  tasks(async () => {
                    if (confirm('Delete ' + b.name + '?')) {
                      await api('remove', { name: b.name })
                      await reload()
                    }
                  })
                }
              >
                <Trash2 />
              </button>
            </div>
          ))}
        </div>
      </aside>
    </div>
  )
}
