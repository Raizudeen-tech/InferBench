export type Prices = {
  name: string
  enabled: boolean
  input: number
  cached: number
  write: number
  output: number
  reasoning: number | null
  hourly: number
  threshold: number
  multiplier: number
  currency: string
  inr: number
}
export type Experiment = {
  trials: number
  cooldown_seconds: number
  workload_seed: number | null
  vary_seed: boolean
  confidence_pct: number
  min_trials: number
  min_pass_pct: number
  max_error_pct: number
  latency_ms: number | null
  search: string
  search_budget: number
  hold_trials: number
  slice_seconds: number
}
export type Dataset = {
  jsonl: string
  workflow: string
  shuffle: boolean
  wrap: boolean
  hash: string
  mix: { input: number; output: number; weight: number }[]
}
// An empty editor draft has no mix property. Rust defaults include an empty
// mix array, and exported replay records have a digest without the input text.
export function datasetSource(d?: Partial<Dataset>) {
  if (d?.workflow || (d?.workflow === '' && d.mix === undefined && d.jsonl === undefined))
    return 'workflow'
  if (d?.mix?.length) return 'mix'
  if (d?.jsonl || d?.hash || (d?.jsonl === '' && d.mix === undefined)) return 'jsonl'
  return 'generated'
}
export type Traffic = {
  arrival: string
  gamma_shape: number
  queue_limit: number
  schedule_ms: number[]
  warmup_rps: number
  warmup_concurrency: number
  ramp_seconds: number
  concurrency_ramp_seconds: number
  cancel_fraction: number
  cancel_after_ms: number
  failure_limit: number
  prefill_limit: number
  settle_ms: number
  warmup_duration_ms: number
  drain_ms: number
  phases: { requests: number; rps: number; pause_seconds?: number; ramp_seconds?: number }[]
}
export type Plan = {
  routes?: { base_url: string; model: string }[]
  hooks?: { ready_seconds?: number; reset_cache?: boolean; profiler?: boolean }
  experiment?: Partial<Experiment>
  dataset?: Partial<Dataset>
  traffic?: Partial<Traffic>
  name: string
  provider: string
  base_url: string
  model: string
  key?: string
  mode: string
  levels: number[]
  requests: number
  warmup: number
  timeout: number
  retries: number
  duration: number
  load: string
  rps: number
  ramp: number
  burst: number
  interval: number
  lengths: number[]
  target_output?: number | null
  max_output: number | null
  window: number
  tokenizer: string
  prompt: string
  system: string
  stream: boolean
  usage: boolean
  logprobs: boolean
  continuous_usage?: boolean
  no_reuse?: boolean
  session_header?: boolean
  seed: number | null
  temperature: number
  top_p: number | null
  top_k: number | null
  presence: number | null
  frequency: number | null
  stop: string[]
  reasoning: string
  enable_thinking?: boolean | null
  save_responses?: boolean
  extra: string
  output_field: string
  turns: number
  parts: number
  part_output: number
  depth: number
  prefix: number
  delay: number
  documents: number
  ttft: number
  tpot: number
  budget: number
  spend: number
  prices: Prices
  prom_url: string
  monitor: boolean
  save_text: boolean
  redacted: boolean
}
export type Row = Record<string, any>
export type Run = {
  schema_version?: number
  experiment?: { groups: Row[]; capacity: Row[]; slices: Row[]; sessions?: Row | null }
  energy?: Row
  legacy?: { raw: string; config: Row }
  id: number
  state: string
  detail: string
  active: number
  elapsed: number
  tokens: number
  spend: number
  hourly: number
  plan: Plan
  preview: Row
  rows: Row[]
  samples: Row[]
}
export type Meta = {
  id: number
  state: string
  name: string
  model: string
  mode: string
  ok: number
  total: number
  elapsed: number
  agent?: boolean
  shared?: boolean
  report_available?: boolean
  dashboard_url?: string
  detail?: string
}
export type Recipe = { name: string; description: string; settings: Partial<Plan> }
export type LocalServer = {
  label: string
  target: Pick<Plan, 'base_url' | 'provider'>
  models: string[]
  total: number
}
export type Bootstrap = {
  defaults: Plan
  recipes: Record<string, Recipe>
  presets: Plan[]
  history: Meta[]
  tokenizers: string[]
  version: string
}
export type Opts = Record<string, string>
export const modes: Opts = {
  unique: 'Unique prompts',
  static: 'Custom text',
  sweep: 'Length sweep',
  progressive: 'Growing conversation',
  generated: 'Generated document',
  retention: 'Passcode recall',
  identical: 'Identical prompts',
  shared: 'Shared prefix',
  mutate: 'Prefix mutations',
  expiry: 'Cache expiry',
  pressure: 'Cache pressure',
  parallel: 'Concurrent reuse',
}
export const descriptions: Opts = {
  unique: 'Each request begins with a different record ID and a fresh synthetic context.',
  static:
    'Send the supplied text on every request. Leave the output target blank for an unchanged prompt.',
  sweep: 'Compare latency and throughput across multiple input lengths using independent prompts.',
  progressive:
    'Start short, append each visible answer, and ask a follow-up until a target or turn limit is reached.',
  generated:
    'Generate independent short notes, join the answers and trim or pad the document to each target. Preparation is billed separately.',
  retention: 'Hide a unique passcode at the selected depth and check whether the model returns it.',
  identical: 'Send a first request, then replay its exact messages sequentially.',
  shared:
    'Keep a fixed share of the synthetic document. Vary the suffix on each sequential request.',
  mutate:
    'Cycle through the original and three variants with an edit near the start, middle or end.',
  expiry: 'Repeat the same request sequentially with a fixed delay after each response.',
  pressure:
    'Prime one document, send unrelated documents, then repeat the first one to probe eviction.',
  parallel: 'Send the same input concurrently to test simultaneous prefix reuse.',
}
export const loads: Opts = {
  concurrency: 'Fixed concurrency',
  rate: 'Requests per second',
  ramp: 'Ramp up',
  burst: 'Bursts',
  soak: 'Soak test',
  stress: 'Stress sweep',
}
export const active = (r?: Pick<Run, 'state'> | null) =>
  !!r && ['running', 'paused', 'stopping', 'ending'].includes(r.state)

// An explicitly opened report stays read-only even if its JSON says "running".
// Wait for the first event of a newly accepted run instead of flashing the previous result.
export function dashboardView(current: Run | null, selected: Run | null, startingId: number | null) {
  const starting = startingId !== null && current?.id !== startingId
  const run = selected ?? (starting ? null : current)
  const monitoring = !selected && active(run)
  return { run, starting, monitoring }
}

// Recipes replace the traffic pattern, independent of the previous draft.
// Keep the user's endpoint, generation cap, pricing and dispatch budgets.
export function applyRecipe(p: Plan, recipe: Recipe): Plan {
  return {
    ...p,
    experiment: undefined,
    dataset: undefined,
    traffic: undefined,
    continuous_usage: false,
    no_reuse: false,
    session_header: false,
    hooks: undefined,
    routes: undefined,
    name: recipe.name,
    load: 'concurrency',
    warmup: 0,
    retries: 0,
    rps: 1,
    ramp: 10,
    burst: 4,
    interval: 2,
    turns: 8,
    parts: 4,
    part_output: 256,
    depth: 50,
    prefix: 90,
    delay: 5,
    documents: 3,
    target_output: null,
    prompt: '',
    system: '',
    stop: [],
    extra: '',
    redacted: false,
    ...recipe.settings,
    duration: recipe.settings.experiment?.search === 'automatic'
      ? (p.duration > 0 ? Math.min(p.duration, 600) : 600)
      : recipe.settings.duration ?? 0,
    ...(recipe.settings.experiment?.search === 'automatic'
      ? {
          max_output: Math.min(p.max_output ?? 512, 512),
          logprobs: !p.tokenizer && ['OpenAI compatible', 'LM Studio', 'vLLM', 'Completions'].includes(p.provider),
        }
      : p.experiment?.search === 'automatic' ? {logprobs: false} : {}),
  }
}

export function recipeMatches(p: Plan, recipe: Recipe) {
  const expected = applyRecipe(p, recipe)
  return (Object.keys(expected) as (keyof Plan)[]).every(
    (k) => k === 'name' || JSON.stringify(expected[k]) === JSON.stringify(p[k]),
  )
}

export type DraftIssue = { field: string; tab: number; message: string }
export function draftIssue(p: Plan): DraftIssue | null {
  const issue = (field: string, message: string, tab = 0) => ({ field, tab, message })
  try {
    const url = new URL(p.base_url.trim())
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      return issue(
        'base_url',
        'Use an HTTP or HTTPS base URL without credentials, query or fragment.',
      )
  } catch {
    return issue('base_url', 'Enter your model server’s full HTTP or HTTPS address.')
  }
  if (
    !p.model.trim() ||
    new TextEncoder().encode(p.model.trim()).length > 256 ||
    /[\x00-\x1f\x7f]/.test(p.model.trim())
  )
    return issue('model', 'Choose List models or enter the exact served model ID.')
  if (!p.name.trim() || new TextEncoder().encode(p.name.trim()).length > 150)
    return issue('name', 'Enter a run name up to 150 bytes.')
  if (p.mode === 'static' && !p.prompt.trim())
    return issue('prompt', 'Enter the full prompt for this scenario.')
  const integer = (v: number, min: number, max: number) =>
    Number.isSafeInteger(v) && v >= min && v <= max
  if (
    p.mode !== 'static' &&
    (!integer(p.lengths.length, 1, 64) || p.lengths.some((n) => !integer(n, 1, 2000000)))
  )
    return issue('lengths', 'Enter 1–64 positive whole token counts, separated by commas.')
  if (!integer(p.levels.length, 1, 64) || p.levels.some((n) => !integer(n, 1, 256)))
    return issue('levels', 'Use 1–64 concurrency levels between 1 and 256.', 2)
  const min =
    p.mode === 'mutate'
      ? 4
      : ['shared', 'identical', 'parallel', 'expiry', 'pressure'].includes(p.mode)
        ? 2
        : 1
  if (!integer(p.requests, min, 10000))
    return issue('requests', `Enter a whole number from ${min} to 10,000 for this scenario.`)
  if (!integer(p.window, 2, 2000000))
    return issue('window', 'Use a context window from 2 to 2,000,000 tokens.')
  if (p.max_output != null && !integer(p.max_output, 1, p.window - 1))
    return issue('max_output', 'Use a positive whole token limit below the context window.')
  if (p.target_output != null && !integer(p.target_output, 1, p.max_output ?? p.window))
    return issue('target_output', 'Use a positive whole number within the output limit.')
  if (p.provider === 'Anthropic') {
    if (p.max_output == null) return issue('max_output', 'Set a completion limit for Anthropic.')
    if (p.temperature > 1)
      return issue('temperature', 'Anthropic accepts temperatures from 0 to 1.', 1)
  }
  if (['Embeddings', 'Rerank'].includes(p.provider)) {
    if (
      p.stream ||
      p.target_output != null ||
      ['generated', 'progressive', 'retention'].includes(p.mode)
    )
      return issue(
        'provider',
        'Choose single-turn inputs, clear the output target and turn off streaming for retrieval.',
        0,
      )
    if (p.provider === 'Rerank') {
      try {
        const docs = JSON.parse(p.extra).documents
        if (
          !Array.isArray(docs) ||
          !docs.length ||
          docs.some((d) => typeof d !== 'string' || !d.trim())
        )
          throw Error()
      } catch {
        return issue(
          'extra',
          'Reranking needs a documents array, e.g. {"documents":["First passage","Second passage"]}.',
          1,
        )
      }
    }
  }
  const x = p.experiment
  if (x?.search === 'automatic') {
    if (p.lengths.length !== 1) return issue('lengths', 'Use one input size for Auto capacity.')
    if (p.levels.some((v, i) => v !== i + 1))
      return issue('levels', 'Auto capacity tests consecutive levels from 1 to the maximum.')
    if (!p.max_output) return issue('max_output', 'Set a completion cap for Auto capacity.')
    if (!p.duration || !p.warmup || !x.hold_trials || (x.min_pass_pct ?? 95) <= 0)
      return issue('experiment', 'Set a positive duration, warm-up count, passing percentage and confirmation count.')
  }
  if (p.continuous_usage && (!p.usage || !p.stream || p.provider !== 'OpenAI compatible'))
    return issue(
      'experiment',
      'Continuous usage needs streamed OpenAI compatible chat with usage enabled.',
      4,
    )
  if (
    x?.hold_trials &&
    (!integer(x.hold_trials, 1, 100) || !['adaptive', 'bayesian', 'automatic'].includes(x.search ?? ''))
  )
    return issue(
      'experiment',
      'Use up to 100 confirmation trials with automatic, adaptive or Bayesian search.',
      4,
    )
  const trials = x?.trials ?? 1
  if (!integer(trials, 1, 100))
    return issue('experiment', 'Choose 1–100 whole trials per group.', 4)
  if (x?.workload_seed != null && !integer(x.workload_seed, 0, Number.MAX_SAFE_INTEGER))
    return issue('experiment', 'The workload seed must be a nonnegative safe integer.', 4)
  if (x?.confidence_pct && !integer(x.min_trials ?? 3, 3, trials))
    return issue(
      'experiment',
      'Early stopping needs at least three trials. Raise Trials per group or set the margin to zero.',
      4,
    )
  if (x?.search === 'paired' && p.levels.length !== (p.mode === 'static' ? 1 : p.lengths.length))
    return issue(
      'experiment',
      'Paired sweeps need the same number of input lengths and concurrency levels.',
      4,
    )
  if (x?.search === 'adaptive' || x?.search === 'bayesian' || x?.search === 'automatic') {
    if (
      !p.stream ||
      !['unique', 'sweep', 'static'].includes(p.mode) ||
      !['stress', 'concurrency'].includes(p.load)
    )
      return issue(
        'experiment',
        'Search requires streaming, fixed concurrency or stress, and unique, sweep or custom inputs.',
        4,
      )
    if (
      p.levels.length < 2 ||
      p.levels.some((n, i) => i > 0 && p.levels[i - 1] >= n) ||
      p.requests < Math.max(...p.levels)
    )
      return issue(
        'levels',
        'Enter two or more increasing concurrency levels. Set requests per group at least as high as the last level.',
        2,
      )
  }
  const d = p.dataset
  if (d && datasetSource(d) !== 'generated') {
    if (
      p.lengths.length !== 1 ||
      p.mode !== 'unique' ||
      p.system ||
      p.prompt ||
      p.target_output != null
    )
      return issue(
        'dataset',
        'Choose Unique with one length and clear custom instructions, system text and the visible target.',
        4,
      )
    if (
      d.mix?.some(
        (pair) =>
          !integer(pair.input, 1, 2000000) ||
          !integer(pair.output, 1, p.max_output ?? p.window) ||
          pair.weight <= 0,
      )
    )
      return issue(
        'dataset',
        'Use positive whole token sizes, output caps within the run limit and positive weights.',
        4,
      )
    if (
      datasetSource(d) === 'workflow' &&
      (p.provider !== 'OpenAI compatible' ||
        p.max_output == null ||
        !['concurrency', 'stress'].includes(p.load))
    )
      return issue(
        'dataset',
        'Agent sessions need OpenAI compatible chat, a maximum output and fixed concurrency.',
        4,
      )
    if (!d.mix?.length && !d.jsonl?.trim() && !d.workflow?.trim())
      return issue('dataset', 'Import the missing records or choose another input source.', 4)
    if (
      d.jsonl &&
      !d.wrap &&
      d.jsonl.split(/\r?\n/).filter((line) => line.trim()).length < Math.max(p.requests, p.warmup)
    )
      return issue(
        'dataset',
        'Add enough records for each phase, reduce request counts, or enable cycling.',
        4,
      )
  }
  const traffic = p.traffic
  if (
    traffic?.arrival === 'schedule' &&
    (traffic.schedule_ms?.length !== p.requests ||
      traffic.schedule_ms.some(
        (n, i, arr) => !(n >= 0 && n <= 86400000) || (i > 0 && arr[i - 1] > n),
      ))
  )
    return issue(
      'traffic',
      'Enter one ordered offset per request in milliseconds, from 0 to 86,400,000.',
      2,
    )
  if (traffic?.phases?.length && traffic.phases.reduce((n, v) => n + v.requests, 0) !== p.requests)
    return issue('traffic', 'The phase request counts must add up to the requests per group.', 2)
  if (!integer(p.hooks?.ready_seconds ?? 0, 0, 300))
    return issue('hooks', 'Use a readiness limit of 0–300 whole seconds.', 2)
  if (p.mode === 'generated') {
    if (!integer(p.parts, 1, 128)) return issue('parts', 'Enter 1–128 source notes.')
    if (!integer(p.part_output, 1, Math.min(p.window - 128, Math.floor(2000000 / p.parts))))
      return issue(
        'part_output',
        'Use a positive whole token count. Leave 128 tokens in the window and keep all notes within 2,000,000 tokens.',
      )
  }
  if (p.mode === 'progressive' && !integer(p.turns, 1, 100))
    return issue('turns', 'Enter 1–100 turns.')
  if (p.mode === 'retention' && !integer(p.depth, 0, 100))
    return issue('depth', 'Enter a whole percentage from 0 to 100.')
  if (p.mode === 'shared' && !integer(p.prefix, 0, 100))
    return issue('prefix', 'Enter a whole percentage from 0 to 100.')
  if (p.mode === 'pressure' && !integer(p.documents, 1, 100))
    return issue('documents', 'Enter 1–100 documents.')
  if (p.mode === 'expiry' && !(p.delay >= 0 && p.delay <= 86400))
    return issue('delay', 'Use a delay from 0 to 86,400 seconds.')
  if (
    p.mode !== 'progressive' &&
    p.mode !== 'static' &&
    !d?.mix?.length &&
    !d?.jsonl &&
    p.lengths.some((n) => n + 7 + (p.max_output ?? p.target_output ?? 1) > p.window)
  )
    return issue(
      'lengths',
      'Reduce the input size or leave more context for the reply and chat formatting.',
    )
  if (!integer(p.warmup, 0, 1000)) return issue('warmup', 'Use 0–1,000 warm-ups.', 2)
  if (!integer(p.retries, 0, 5)) return issue('retries', 'Use 0–5 retries.', 2)
  if (!integer(p.timeout, 1, 3600)) return issue('timeout', 'Use 1–3,600 seconds.', 2)
  if (!integer(p.duration, p.load === 'soak' ? 1 : 0, 86400))
    return issue(
      'duration',
      'Enter a whole duration up to 86,400 seconds. A soak test needs at least one second.',
      2,
    )
  if (!integer(p.budget, 0, Number.MAX_SAFE_INTEGER))
    return issue('budget', 'Use a nonnegative whole token count.', 2)
  if (p.spend < 0) return issue('spend', 'Enter zero or a positive spending limit.', 2)
  if ((p.spend > 0 || p.budget > 0) && p.max_output == null)
    return issue('max_output', 'Set a completion limit to enforce your token or spend budget.')
  if (p.load === 'rate' && !(p.rps >= 0.01 && p.rps <= 10000))
    return issue('rps', 'Use a rate from 0.01 to 10,000 requests per second.', 2)
  if (p.load === 'ramp' && !integer(p.ramp, 0, 86400))
    return issue('ramp', 'Use 0–86,400 whole seconds.', 2)
  if (p.load === 'burst') {
    if (!integer(p.burst, 1, 10000)) return issue('burst', 'Enter 1–10,000 requests per burst.', 2)
    if (!(p.interval >= 0.01 && p.interval <= 3600))
      return issue('interval', 'Use 0.01–3,600 seconds between bursts.', 2)
  }
  if (p.ttft <= 0 || p.tpot <= 0)
    return issue(p.ttft <= 0 ? 'ttft' : 'tpot', 'Use a positive latency target.', 2)
  if (p.temperature < 0 || p.temperature > 2)
    return issue('temperature', 'Use a temperature between 0 and 2.', 1)
  if (p.top_p != null && !(p.top_p >= 0 && p.top_p <= 1))
    return issue('top_p', 'Use a value from 0 to 1.', 1)
  for (const field of ['seed', 'top_k'] as const)
    if (p[field] != null && !integer(p[field], 0, 4294967295))
      return issue(field, 'Enter a whole number from 0 to 4,294,967,295.', 1)
  for (const field of ['presence', 'frequency'] as const)
    if (p[field] != null && !(p[field] >= -2 && p[field] <= 2))
      return issue(field, 'Use a penalty from −2 to 2.', 1)
  const c = p.prices
  const categories = ['input', 'cached', 'write', 'output', 'reasoning', 'hourly'] as const
  if (c.enabled) {
    for (const field of categories)
      if (c[field] != null && !(c[field] >= 0 && c[field] <= 1e10))
        return issue(field, 'Use a nonnegative price up to 10 billion.', 3)
    if (!integer(c.threshold, 0, Number.MAX_SAFE_INTEGER))
      return issue('threshold', 'Enter a nonnegative whole token count.', 3)
    if (!(c.multiplier >= 0.01 && c.multiplier <= 1000))
      return issue('multiplier', 'Enter a multiplier from 0.01 to 1,000.', 3)
    if (c.currency === 'INR' && !(c.inr > 0 && c.inr <= 1e10))
      return issue('inr', 'Enter a positive exchange rate.', 3)
  }
  if (p.spend > 0 && (!c.enabled || !categories.some((k) => (c[k] ?? 0) > 0)))
    return issue('spend', 'Enable Pricing and set a nonzero rate, or clear the spend limit.', 2)
  if (p.extra.trim()) {
    try {
      const obj = JSON.parse(p.extra)
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw Error()
    } catch {
      return issue('extra', 'Enter a valid JSON object.', 1)
    }
  }
  return null
}

export function comparisonWarnings(a: Run, b: Run): string[] {
  const warnings: string[] = []
  const keys = [...new Set([...Object.keys(a.plan), ...Object.keys(b.plan)])].sort()
  const changes = keys.filter(
    (k) =>
      !['name', 'key', 'save_text', 'save_responses', 'redacted'].includes(k) &&
      JSON.stringify((a.plan as Row)[k] ?? null) !== JSON.stringify((b.plan as Row)[k] ?? null),
  )
  if (changes.length)
    warnings.push(
      'Settings differ in ' +
        changes.map((k) => k.replaceAll('_', ' ')).join(', ') +
        '. Check these before interpreting a change in performance.',
    )
  if (a.plan.redacted || b.plan.redacted)
    warnings.push('Private fields were omitted. Prompt equivalence cannot be verified.')
  if ([a, b].some((r) => !['completed', 'imported'].includes(r.state)))
    warnings.push(
      'At least one run was incomplete. Changes are hidden until both runs are complete.',
    )
  else if ([a, b].some((r) => r.rows.some((x) => x.phase === 'measure' && x.status !== 'ok')))
    warnings.push('Review failed requests before comparing timings.')
  if ([a, b].some((r) => groups(r.rows, r.plan).some((g) => g.ok.length < 100)))
    warnings.push('Small samples make tail latency estimates uncertain.')
  if ([a, b].some((r) => r.rows.some((row) => row.phase === 'drop')))
    warnings.push(
      'Scheduled arrivals were dropped. Compare offered and dispatched counts before interpreting throughput.',
    )
  return warnings
}

export function capacityAdvice(r: Run) {
  if (r.plan.experiment?.search !== 'automatic' || active(r)) return null
  const groups = r.experiment?.groups ?? []
  const hold = groups.find(g => g.hold)
  const level = r.experiment?.capacity?.[0]?.concurrency
  const missed = groups.filter(g => !g.qualified && !g.hold).map(g => g.concurrency)
  const trials = groups.flatMap(g => g.trials ?? [])
  if (r.state !== 'completed')
    return 'No confirmed capacity. ' + (r.detail || r.state) + '. Review stop limits and failed requests before retrying.'
  if (level && hold?.qualified && hold.concurrency === level) {
    const boundary = missed.length
      ? ' The lowest unsuccessful level was ' + Math.min(...missed) + '.'
      : ' This was the configured ceiling. Higher levels were not tested.'
    return 'Confirmed ' + level + ' concurrent ' + (level === 1 ? 'request' : 'requests') +
      ' for this workload.' + boundary + ' Validate with representative traffic before sizing production.'
  }
  if (hold) {
    const next = hold.trials?.some((t: Row) => t.unknown > 0)
      ? 'Check per-chunk token counts and allow multi-token replies.'
      : 'Repeat at a lower maximum and inspect the confirmation trial in Experiment.'
    return 'Confirmation failed at concurrency ' + hold.concurrency + '. ' + next
  }
  if (trials.some(t => t.unknown > 0))
    return 'No confirmed capacity. Missing token timings. Use streaming with per-chunk counts, logprobs or a matching tokenizer and allow multi-token replies.'
  if (trials.some(t => t.error_pct > 0))
    return 'No confirmed capacity. Inspect failed requests and verify one Quick chat before increasing load.'
  return 'No confirmed capacity. Inspect first-token and per-token latency at concurrency 1 against your targets.'
}

export function explainResults(
  r: Run,
  s: ReturnType<typeof stats>,
  all: ReturnType<typeof groups>,
) {
  const ok = s.ok.length,
    total = s.r.length
  const notes: string[] = []
  if (r.plan.experiment?.search === 'automatic') {
    return active(r) ? 'Testing within your limits. Confirmation runs only after a passing level.' :
      'Open Experiment for each level’s pass rate, errors and confirmation. Small trials give exploratory tail latency.'
  }
  if (r.rows.some((row) => row.phase === 'drop'))
    notes.push(
      'Some scheduled arrivals were dropped. Success rate covers dispatched measurements. Open Experiment for offered traffic and dropped counts.',
    )
  if (!total || ok !== total || !['completed', 'imported'].includes(r.state))
    notes.push(
      'Check the run status and request issues before retrying or drawing conclusions about capacity.',
    )
  else if (['Embeddings', 'Rerank'].includes(r.plan.provider))
    notes.push(
      'Use request throughput and end-to-end latency for retrieval. Output generation and first-token metrics do not apply.',
    )
  else if (total === 1 && r.plan.mode === 'retention' && s.accuracy != null)
    notes.push(
      (s.accuracy === 100
        ? 'The reply contained the passcode.'
        : 'The reply missed the passcode.') + ' One probe checks only this input length and depth.',
    )
  else if (total === 1)
    notes.push(
      'The endpoint returned visible text. One reply confirms connectivity only. Use the latency recipe for repeated measurements.',
    )
  else {
    if (s.ttft.p50 != null)
      notes.push(`Half of the timed replies started within ${num(s.ttft.p50)} ms.`)
    if (all.some((g) => g.ok.length < 100))
      notes.push(
        'At least one group has fewer than 100 replies. Treat tail latency as exploratory.',
      )
    if (s.good == null)
      notes.push(
        'Goodput needs both first-token and per-token timing. Check streaming and first-chunk counts.',
      )
    else if (
      all.length > 1 &&
      all.length === r.plan.levels.length &&
      r.plan.lengths.length === 1 &&
      ['stress', 'concurrency'].includes(r.plan.load) &&
      new Set(all.map((g) => g.level)).size > 1 &&
      all.every((g) => g.r.length === r.plan.requests && g.r.length >= g.level && g.good != null)
    ) {
      const best = bestGroup(all)
      notes.push(
        best
          ? `Concurrency ${best.level} delivered the most replies per second within the latency targets. Repeat near this level to confirm.`
          : 'No measured reply met all targets. Review latency before increasing load.',
      )
    }
  }
  if (ok && s.rate == null && !['Embeddings', 'Rerank'].includes(r.plan.provider))
    notes.push('Output speed needs usage counts or a matching tokenizer.')
  if (r.plan.mode === 'identical')
    notes.push(
      s.hit == null
        ? 'Cache reads are unknown. Latency alone cannot establish reuse.'
        : `The provider reported cache reads for ${num(s.hit)}% of input tokens.`,
    )
  return notes.join(' ')
}
export async function api(path: string, data?: unknown) {
  const res = await fetch(
    '/api/' + path,
    data !== undefined
      ? {
          method: 'POST',
          headers: {
            'x-inferbench': '1',
            'content-type': data instanceof File ? 'application/octet-stream' : 'application/json',
          },
          body: data instanceof File ? data : JSON.stringify(data),
        }
      : {},
  )
  if (!res.ok) throw new Error((await res.text()).slice(0, 300) || 'Request failed')
  return res.json()
}
export const num = (n?: number | null, d = 1) =>
  n == null || !Number.isFinite(n) ? '—' : n.toLocaleString('en-US', { maximumFractionDigits: d })
export const money = (n: number | null | undefined, p: Prices) =>
  n == null
    ? '—'
    : (p.currency === 'INR' ? '₹' : '$') +
      num(n * (p.currency === 'INR' ? p.inr : 1), n < 0.01 ? 7 : 4)
export const date = (id: number) =>
  new Date(id).toLocaleString(undefined, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
export const sum = (r: Row[], f: (a: Row) => number | null | undefined) =>
  r.reduce((n, a) => n + (f(a) ?? 0), 0)
export function known(r: Row[], f: (a: Row) => number | undefined | null) {
  return r.length && r.every((x) => f(x) != null) ? sum(r, f) : null
}
export function dist(rows: Row[], key: string) {
  const arr = rows
    .map((r) => r[key])
    .filter(Number.isFinite)
    .sort((a, b) => a - b)
  const q = (p: number) => arr[Math.ceil((arr.length * p) / 100) - 1] ?? null
  return {
    count: arr.length,
    min: arr[0],
    p50: q(50),
    p90: q(90),
    p95: q(95),
    p99: q(99),
    max: arr.at(-1),
    mean: arr.length ? arr.reduce((a, b) => a + b) / arr.length : null,
  }
}
// Also recover rates from older reports that stored only the original timing fields.
export function promptMetrics(r: Row) {
  const ollama = r.termination === 'ollama_done'
  const processed = r.prefill_tokens ?? (ollama ? r.input_tokens - (r.cached_tokens ?? 0) : null)
  const speed =
    r.prompt_tokens_per_second ??
    (processed > 0 && r.prefill_ms > 0 ? (1000 * processed) / r.prefill_ms : null)
  const effective =
    r.input_tokens_per_ttft_second ??
    (r.input_tokens > 0 && r.ttft > 0 ? (1000 * r.input_tokens) / r.ttft : null)
  return {
    prompt: r.status === 'ok' && Number.isFinite(speed) && speed > 0 ? speed : null,
    inputRate: r.status === 'ok' && Number.isFinite(effective) && effective > 0 ? effective : null,
    unknownCache: ollama && r.cached_tokens == null && speed > 0,
  }
}
export function latencyResult(row: Row, plan: Plan) {
  if (row.status !== 'ok') return 'failed'
  const limit = plan.experiment?.latency_ms
  if (row.ttft == null || row.tpot == null || (limit != null && row.latency == null))
    return 'unknown'
  return row.ttft <= plan.ttft && row.tpot <= plan.tpot && (limit == null || row.latency <= limit)
    ? 'pass'
    : 'miss'
}

function windowMs(rows: Row[]) {
  let start = Infinity,
    end = -Infinity
  for (const row of rows) {
    start = Math.min(start, row.start_ms + (row.clockOffset ?? 0))
    end = Math.max(end, row.end_ms + (row.clockOffset ?? 0))
  }
  return rows.length ? end - start : 0
}

export const thinkingLabel = (p: Plan) =>
  p.enable_thinking == null ? 'Provider default' : p.enable_thinking ? 'On' : 'Off'

export const byteToText = (r: Row) =>
  Number.isFinite(r.ttfb) && Number.isFinite(r.ttft) && r.ttft >= r.ttfb ? r.ttft - r.ttfb : null

// Derive from the original clocks for older reports as well as live streams.
export function deliveryMetrics(r: Row) {
  const { start_ms: start, first_ms: first, last_ms: last, end_ms: end, output_tokens: n } = r
  const timed =
    r.status === 'ok' &&
    [start, first, last, end].every(Number.isFinite) &&
    start >= 0 &&
    start <= first &&
    first <= last &&
    last <= end
  const counted =
    timed &&
    Number.isInteger(n) &&
    n > 0 &&
    n <= 0xffffffff &&
    !r.stream_metadata?.tools &&
    r.finish_reason !== 'tool_calls'
  const rate = counted && last > start ? (1000 * n) / (last - start) : null
  return {
    content_latency_ms: timed ? last - start : null,
    stream_tail_ms: timed ? end - last : null,
    content_output_tok_per_sec: Number.isFinite(rate) ? rate : null,
    estimated_tpot_ms:
      counted && n > 1 && last > first && r.first_chunk_tokens == null && r.tpot == null
        ? (last - first) / (n - 1)
        : null,
  }
}

export function stats(rows: Row[], p: Plan) {
  const r = rows.filter((a) => a.phase === 'measure'),
    ok = r.filter((a) => a.status === 'ok')
  const seconds = windowMs(r) / 1000
  const ttft = dist(ok, 'ttft'),
    latency = dist(ok, 'latency'),
    tpot = dist(ok, 'tpot')
  // A completed window with only failures delivered zero successful tokens.
  const out = r.length && !ok.length ? 0 : known(ok, (r) => r.output_tokens),
    input = known(r, (r) => r.input_tokens),
    cached = known(r, (r) => r.cached_tokens)
  const pass = known(ok, (row) => {
    const result = latencyResult(row, p)
    return result === 'unknown' ? null : Number(result === 'pass')
  })
  const recall = ok.filter((r) => r.accuracy != null && !r.grade)
  const graded = r.filter((r) => r.grade)
  const actual = dist(ok, 'output_tokens')
  const promptRates = ok.map(promptMetrics)
  const delivery = ok.map(deliveryMetrics)
  const reached =
    p.target_output && actual.count
      ? ok.filter((r) => Number.isFinite(r.output_tokens) && r.output_tokens >= p.target_output!)
          .length
      : null
  return {
    prompt: dist(promptRates, 'prompt'),
    inputRate: dist(promptRates, 'inputRate'),
    unknownCache: promptRates.some((v) => v.unknownCache),
    actual,
    reached,
    r,
    ok,
    seconds,
    ttfb: dist(ok, 'ttfb'),
    byteToText: dist(
      ok.map((r) => ({ gap: byteToText(r) })),
      'gap',
    ),
    ttft,
    tpot,
    estimatedTpot: dist(delivery, 'estimated_tpot_ms'),
    contentLatency: dist(delivery, 'content_latency_ms'),
    streamTail: dist(delivery, 'stream_tail_ms'),
    contentRate: dist(delivery, 'content_output_tok_per_sec'),
    latency,
    out,
    input,
    cached,
    completion: known(r, (r) => r.completion_tokens),
    cost: known(
      rows.filter((row) => row.phase !== 'drop'),
      (r) => r.cost?.total,
    ),
    rate: seconds && out != null ? out / seconds : null,
    rps: seconds ? ok.length / seconds : null,
    good: seconds && !ok.length ? 0 : seconds && pass != null ? pass / seconds : null,
    hit: input && cached != null ? (cached / input) * 100 : null,
    accuracy: recall.length ? (100 * sum(recall, (r) => +r.accuracy)) / recall.length : null,
    gradedAccuracy: graded.length
      ? (100 * graded.filter((r) => r.grade === 'correct').length) / graded.length
      : null,
  }
}
export function groups(rows: Row[], p: Plan) {
  const groups = new Map<number, Row[]>()
  for (const r of rows) {
    if (!groups.has(r.group)) groups.set(r.group, [])
    groups.get(r.group)!.push(r)
  }
  return [...groups]
    .sort(([a], [b]) => a - b)
    .map(([n, records]) => ({
      n,
      level: records[0].concurrency,
      target: records[0].target,
      records,
      ...stats(records, p),
    }))
}
// A sweep can interleave other levels between two groups at the same concurrency.
export function scalingRate(matching: ReturnType<typeof groups>) {
  const measured = matching.filter((g) => g.r.length)
  const seconds = sum(measured, (g) => g.seconds)
  const tokens = known(measured, (g) => g.out)
  return seconds > 0 && tokens != null ? tokens / seconds : null
}

export function cumulativeCost(rows: Row[]) {
  let total: number | null = 0
  return rows.map((row): number | null => {
    const cost = row.cost?.total
    total = total != null && Number.isFinite(cost) ? total + cost : null
    return total
  })
}

export function bestGroup(all: ReturnType<typeof groups>) {
  return all.reduce<(typeof all)[number] | undefined>(
    (best, group) => ((group.good ?? 0) > (best?.good ?? 0) ? group : best),
    undefined,
  )
}
export function download(name: string, text: string, type: string) {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob([text], { type }))
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 5000)
}
export function reportJson(r: Run) {
  return r.legacy?.raw ?? JSON.stringify({ ...r, schema_version: r.schema_version ?? 2 })
}
export async function save(r: Run, format: string) {
  const name = 'inferbench-' + r.id + '.' + format
  const data = reportJson(r)
  if (format === 'json') return download(name, data, 'application/json')
  if (format === 'jsonl')
    return download(
      name,
      r.rows.map(({ response, ...row }) => JSON.stringify(row)).join('\n') + '\n',
      'application/x-ndjson',
    )
  if (format === 'csv') {
    const flat = r.rows.map(({ cost, clockOffset, response, stream_metadata, ...a }) => ({
      ...a,
      ...deliveryMetrics({ ...a, stream_metadata }),
      byte_to_text_ms: byteToText(a),
      empty_deltas_before_text: stream_metadata?.empty_deltas_before_text,
      ...Object.fromEntries(Object.entries(cost || {}).map(([k, v]) => ['cost_' + k, v])),
    })) as Row[]
    const fields = [...new Set(flat.flatMap(Object.keys))]
    const cell = (v: unknown) =>
      '"' +
      (v != null && typeof v === 'object' ? JSON.stringify(v) : String(v ?? ''))
        .replace(/^[\s]*[=+\-@]/, "'$&")
        .replaceAll('"', '""') +
      '"'
    return download(
      name,
      [fields.join(','), ...flat.map((row) => fields.map((f) => cell(row[f])).join(','))].join(
        '\r\n',
      ),
      'text/csv',
    )
  }
  const [css, js] = await Promise.all(
    ['/app.css', '/app.js'].map((path) => fetch(path).then((res) => res.text())),
  )
  download(
    name,
    '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>InferBench report</title><style>' +
      css +
      '</style><div id="root"></div><script type="application/json" id="report">' +
      data.replaceAll('<', '\\u003c') +
      '</script><script>window.__DEFAULTS__=' +
      JSON.stringify(r.legacy ? r.plan : null).replaceAll('<', '\\u003c') +
      ';window.__REPORT__=JSON.parse(document.getElementById("report").textContent)</script><script type="module">' +
      js.replace(/<\/script/gi, '<\\/script') +
      '</script>',
    'text/html',
  )
}
export function demo(defaults: Plan): Run {
  const plan = {
    ...defaults,
    provider: 'Example',
    name: 'Concurrency sweep',
    base_url: '',
    model: 'Sample model',
    requests: 24,
    mode: 'parallel',
    target_output: 120,
    monitor: false,
    max_output: 128,
    levels: [1, 2, 4, 8, 16, 32],
    lengths: [2048],
    prices: { ...defaults.prices, enabled: true, input: 1.2, cached: 0.3, write: 1.2, output: 4 },
  }
  const rows: Row[] = []
  let offset = 0
  plan.levels.forEach((c, i) => {
    const tt = [126, 151, 174, 233, 312, 548][i],
      t = [16, 17, 18, 21, 25, 37][i]
    for (let j = 0; j < 24; j++) {
      const ttft = tt * (1 + Math.sin(j * 3.1 + i) / 5),
        tpot = t * (1 + Math.cos(j / 3) / 12),
        output = 112 + (j % 12)
      const start_ms = offset + Math.floor(j / c) * (tt * 1.25 + 134 * t),
        latency = ttft + tpot * (output - 1) + 10
      const cached = j === 0 ? 0 : 1536,
        input = (2048 - cached) * 1.2e-6,
        read = cached * 0.3e-6,
        gen = output * 4e-6
      rows.push({
        status: 'ok',
        phase: 'measure',
        group: i + 1,
        target: 2048,
        target_output: plan.target_output,
        target_met: output >= plan.target_output!,
        target_delta: output - plan.target_output!,
        finish_reason: 'stop',
        output_source: 'provider',
        cap: 128,
        index: j + 1,
        variant: j ? 'Repeat' : 'First use',
        turn: 1,
        concurrency: c,
        start_ms,
        end_ms: start_ms + latency,
        ttft,
        latency,
        tpot,
        ttfb: ttft - 12,
        output_tokens: output,
        input_tokens: 2048,
        completion_tokens: output,
        reasoning_tokens: 0,
        cached_tokens: cached,
        cache_write_tokens: 0,
        longest_gap_ms: tpot * 1.6,
        cost: {
          total: input + read + gen,
          input,
          cached: read,
          write: 0,
          output: gen,
          reasoning: 0,
          saved: cached * 0.9e-6,
        },
      })
    }
    offset = Math.max(...rows.map((r) => r.end_ms))
  })
  return {
    id: 0,
    plan,
    state: 'sample',
    detail: 'Illustrative data',
    active: 0,
    elapsed: offset / 1000,
    rows,
    samples: [],
    preview: { measured: rows.length },
    tokens: 0,
    spend: 0,
    hourly: 0,
  }
}

// Short simulated run for first launch. Timings are offsets in milliseconds.
export function dashboardSample(defaults: Plan): Run {
  const sample = demo(defaults)
  const starts = [0, 94, 206, 301, 426, 518, 624, 785, 882, 1040, 1115, 1220]
  const rows: Row[] = starts.map((start_ms, i) => {
    const source = sample.rows[i]
    const ttfb = [96, 71, 83, 65, 127, 51, 78, 94, 115, 86, 65, 90][i]
    const ttft = ttfb + [26, 15, 49, 20, 33, 27, 47, 34, 21, 19, 32, 17][i]
    const generation = [244, 314, 187, 255, 453, 312, 221, 295, 319, 233, 375, 280][i]
    const latency = ttft + generation + 18 + (i % 4) * 5
    return {
      ...source,
      start_ms,
      ttfb,
      ttft,
      latency,
      concurrency: 6,
      first_byte_ms: start_ms + ttfb,
      first_ms: start_ms + ttft,
      last_ms: start_ms + ttft + generation,
      end_ms: start_ms + latency,
      tpot: generation / (source.output_tokens - 1),
      first_chunk_tokens: 1,
      longest_gap_ms: (generation * 1.6) / (source.output_tokens - 1),
    }
  })
  return {
    ...sample,
    rows,
    plan: { ...sample.plan, name: 'Benchmark overview', levels: [6], requests: rows.length },
    elapsed: Math.max(...rows.map((row) => row.end_ms)) / 1000,
    preview: { measured: rows.length },
    tokens: rows.reduce((sum, row) => sum + row.output_tokens, 0),
    spend: rows.reduce((sum, row) => sum + row.cost.total, 0),
  }
}

const statuses = ['ok', 'timeout', 'rate_limit', 'http_error', 'stream_error', 'empty', 'cancelled']
const positive = (v: number) => Number.isSafeInteger(v) && v > 0
const time = (v: number) => Number.isFinite(v) && v >= 0
const count = (v: number | null) => v === null || v === 0 || positive(v)

export function validateV1(v: Row) {
  if (
    v?.schema_version !== 1 ||
    !Array.isArray(v.steps) ||
    !v.steps.length ||
    v.steps.length > 64 ||
    ![v.model, v.workload].every((s) => typeof s === 'string' && s.trim() && s.length <= 128) ||
    !['simulated', 'measured'].includes(v.source) ||
    !['simulated', 'provider', 'tokenizer', 'unknown'].includes(v.token_source) ||
    (v.source === 'simulated') !== (v.token_source === 'simulated')
  )
    throw new Error('Expected an InferBench v1 report with a model, workload and 1–64 steps.')
  let previous = 0
  for (const step of v.steps) {
    if (
      !positive(step?.concurrency) ||
      step.concurrency <= previous ||
      !Array.isArray(step.requests) ||
      !step.requests.length
    )
      throw new Error('Each step needs requests and increasing concurrency.')
    previous = step.concurrency
    for (const [i, r] of step.requests.entries()) {
      if (
        !r ||
        !statuses.includes(r.status) ||
        !time(r.start_ms) ||
        !time(r.end_ms) ||
        r.start_ms >= r.end_ms ||
        !count(r.input_tokens) ||
        !count(r.output_tokens) ||
        (r.status === 'ok' && r.output_tokens === 0) ||
        (r.longest_gap_ms != null && !time(r.longest_gap_ms)) ||
        (r.http_status != null && (!positive(r.http_status) || r.http_status > 599)) ||
        (v.token_source === 'unknown' && (r.input_tokens !== null || r.output_tokens !== null)) ||
        !(
          (r.first_ms === null && r.last_ms === null) ||
          (time(r.first_ms) &&
            time(r.last_ms) &&
            r.start_ms <= r.first_ms &&
            r.first_ms <= r.last_ms &&
            r.last_ms <= r.end_ms)
        ) ||
        (r.first_chunk_tokens !== null &&
          (!positive(r.first_chunk_tokens) ||
            r.first_ms === null ||
            r.output_tokens === null ||
            r.first_chunk_tokens > r.output_tokens))
      )
        throw new Error('Invalid request ' + (i + 1) + ' at concurrency ' + step.concurrency)
    }
  }
  return v
}

export function imported(v: Row, defaults: Plan, raw?: string): Run {
  if (
    (v?.schema_version === 2 || v?.schema_version === 3) &&
    Array.isArray(v.rows) &&
    v.plan?.prices &&
    Array.isArray(v.samples)
  )
    return v as Run
  validateV1(v)
  const { steps, ...config } = v
  const plan: Plan = {
    ...defaults,
    base_url: '',
    model: v.model,
    target_output: null,
    name: v.workload,
    mode: 'unique',
    monitor: false,
    max_output: v.generation?.max_output_tokens ?? null,
    enable_thinking: v.generation?.enable_thinking ?? null,
    save_responses: v.generation?.save_responses ?? false,
    lengths: v.generation?.input_tokens ? [v.generation.input_tokens] : [],
    ttft: positive(v.targets?.ttft_ms) ? v.targets.ttft_ms : 500,
    tpot: positive(v.targets?.tpot_ms) ? v.targets.tpot_ms : 40,
    levels: steps.map((s: Row) => s.concurrency),
  }
  // A v1 clock starts over for each step. Keep raw timestamps in request details
  // and concatenate the measured windows only for whole-run throughput.
  let elapsedMs = 0
  const rows: Row[] = steps.flatMap((s: Row, i: number) => {
    const offset =
      elapsedMs - s.requests.reduce((n: number, r: Row) => Math.min(n, r.start_ms), Infinity)
    elapsedMs += windowMs(s.requests)
    return s.requests.map((r: Row, j: number) => ({
      ...r,
      phase: 'measure',
      group: i + 1,
      index: j + 1,
      target: v.generation?.input_tokens ?? null,
      concurrency: s.concurrency,
      cap: v.generation?.max_output_tokens ?? null,
      variant: v.generation?.source ?? 'Imported',
      latency: r.end_ms - r.start_ms,
      clockOffset: offset,
      ttfb: r.first_byte_ms != null ? r.first_byte_ms - r.start_ms : null,
      byte_to_text_ms:
        r.first_byte_ms != null && r.first_ms != null ? r.first_ms - r.first_byte_ms : null,
      ttft: r.first_ms != null ? r.first_ms - r.start_ms : null,
      tpot:
        r.first_chunk_tokens != null &&
        r.output_tokens > r.first_chunk_tokens &&
        r.last_ms > r.first_ms
          ? (r.last_ms - r.first_ms) / (r.output_tokens - r.first_chunk_tokens)
          : null,
    }))
  })
  return {
    legacy: { raw: raw ?? JSON.stringify(v), config },
    id: Date.now(),
    state: 'imported',
    detail: v.source === 'simulated' ? 'Simulated v1 report' : 'CLI report v1',
    plan,
    active: 0,
    elapsed: elapsedMs / 1000,
    rows,
    samples: [],
    preview: { measured: rows.length },
    tokens: 0,
    spend: 0,
    hourly: 0,
  }
}
