const { test } = require('node:test')
const assert = require('node:assert/strict')
const issues = import('../ui/src/issues.ts')

test('reports stop, timeout and reasoning evidence independently of a configured cap', async () => {
  const { cause, summarizeIssues } = await issues
  const old = { phase: 'measure', status: 'empty', error: 'no_text', finish_reason: 'stop',
    cap: 10000, completion_tokens: 4764, stream_events: 1205, content_events: 0 }
  assert.match(cause(old)[0], /stopped without visible text/)
  assert.doesNotMatch(cause(old).join(' '), /limit|reasoning/)
  const reasoning = { ...old, reasoning_events: 200 }
  assert.match(cause(reasoning)[0], /Reasoning/)
  assert.equal(summarizeIssues([old, reasoning]).groups.length, 2)
  assert.match(cause({ ...old, status: 'timeout', error: 'read_timeout' })[0], /Timed out before visible text/)
  assert.doesNotMatch(cause({ ...old, error: 'length_before_text', cap: null })[1], /4764-token/)
})

test('prompt speed separates prefill timing, time to first token and unknown cache usage', async () => {
  const { promptMetrics, stats } = await import('../ui/src/data.ts')
  const row = { phase: 'measure', status: 'ok', termination: 'ollama_done',
    input_tokens: 300, cached_tokens: 100, prefill_ms: 250, ttft: 500 }
  assert.equal(promptMetrics(row).prompt, 800)
  assert.equal(promptMetrics(row).inputRate, 600)
  assert.equal(promptMetrics({ ...row, cached_tokens: 300 }).prompt, null)
  assert.equal(promptMetrics({ ...row, cached_tokens: null }).unknownCache, true)
  assert.equal(promptMetrics({ ...row, prefill_ms: 0 }).prompt, null)
  const view = stats([row, { ...row, phase: 'warmup' }, { ...row, status: 'timeout' },
    { ...row, prefill_ms: null }], {})
  assert.equal(view.prompt.count, 1)
  assert.equal(view.inputRate.count, 2)
})

test('output comparisons use successful measured replies with known visible counts', async () => {
  const { stats } = await import('../ui/src/data.ts')
  const plan = { target_output: 100 }
  const row = { phase: 'measure', status: 'ok', start_ms: 0, end_ms: 100, completion_tokens: 150 }
  const unknown = { ...row, output_tokens: null, local_visible: 900 }
  const rows = [
    ...[50, 100, 120].map((output_tokens) => ({ ...row, output_tokens })),
    unknown,
    { ...row, phase: 'warmup', output_tokens: 400 },
    { ...row, phase: 'prepare', output_tokens: 500 },
    { ...row, status: 'error', output_tokens: 600 },
  ]
  const result = stats(rows, plan)
  assert.equal(result.actual.mean, 90)
  assert.equal(result.actual.count, 3)
  assert.equal(result.reached, 2)
  assert.equal(stats([unknown], plan).reached, null)
  assert.equal(stats(rows, {}).reached, null)
})

test('visible text limits and cancellations have different explanations and request lists', async () => {
  const { cause, issueKey, summarizeIssues } = await issues
  const limit = {
    phase: 'measure',
    status: 'empty',
    http_status: 200,
    error: 'length_before_text',
    finish_reason: 'length',
    cap: 256,
    completion_tokens: 256,
    reasoning_tokens: null,
    content_events: 0,
  }
  const stop = { phase: 'measure', status: 'cancelled', error: 'stopped' }
  const rows = [stop, ...Array(8).fill(limit), { phase: 'measure', status: 'ok' }]
  const { headline, groups } = summarizeIssues(rows)
  assert.equal(headline, '8 measured requests failed · 1 cancelled')
  assert.deepEqual(
    groups.map((g) => g.count),
    [8, 1],
  )
  assert.equal(rows.filter((r) => issueKey(r) === groups[0].key).length, 8)
  assert.match(cause(limit)[1], /256-token/)
  assert.doesNotMatch(cause(limit).join(' '), /reasoning/)
  assert.match(cause(stop)[0], /cancelled/)
})

test('HTTP status, stage, and output caps stay distinct, and successes stay quiet', async () => {
  const { cause, summarizeIssues } = await issues
  const failed = { phase: 'measure', status: 'http_error', error: 'http_status', http_status: 401 }
  const rows = [failed, { ...failed, http_status: 500 }, { ...failed, phase: 'retry' }]
  assert.equal(summarizeIssues(rows).groups.length, 3)
  assert.match(summarizeIssues(rows).headline, /^2 measured requests failed/)
  assert.match(cause(failed)[1], /bearer key/)
  assert.match(cause(rows[1])[0], /Server error/)
  assert.equal(summarizeIssues([{ status: 'ok' }]).groups.length, 0)
  const empty = { phase: 'measure', status: 'empty', error: 'length_before_text' }
  assert.equal(
    summarizeIssues([
      { ...empty, cap: 128 },
      { ...empty, cap: 256 },
    ]).groups.length,
    2,
  )
})
