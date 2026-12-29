const { test } = require('node:test')
const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const { once } = require('node:events')
const { createServer } = require('node:http')
const { mkdtempSync } = require('node:fs')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const bin =
  process.env.INFERBENCH_BIN ||
  path.resolve('target/debug/inferbench' + (process.platform === 'win32' ? '.exe' : ''))

const near = (actual, expected) => {
  if (expected === null) return assert.equal(actual, null)
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) < 1e-7 * Math.max(1, Math.abs(expected)),
    String(actual) + ' differs from ' + expected,
  )
}

test('Studio experiments and v3 reports', { timeout: 90000 }, async (t) => {
  const { stats, imported, explainResults, groups } = await import('../ui/src/data.ts')
  const work = mkdtempSync(path.resolve('target', 'experiments-'))
  const calls = []
  const controls = []
  let scrapes = 0
  let capacityIndex = 0
  let autoIndex = 0
  const fixture = createServer(async (req, res) => {
    if (['/health', '/start_profile', '/stop_profile', '/reset_prefix_cache'].includes(req.url)) {
      controls.push(req.method + ' ' + req.url)
      return res.end()
    }
    if (req.url === '/metrics') {
      scrapes++
      // Keep the first reading inside the measured window.
      await delay(30)
      return res.end('DCGM_FI_DEV_POWER_USAGE{gpu="0"} 100\n')
    }
    assert.equal(req.url, '/v1/chat/completions')
    let bytes = ''
    for await (const chunk of req) bytes += chunk
    const b = JSON.parse(bytes)
    calls.push(b)
    if (b.model === 'auto-boundary' && Math.floor(autoIndex++ / 5) === 2) {
      res.writeHead(429)
      return res.end()
    }
    // In the bounded search the first group passes, the second fails
    // and the third passes. The outcome never depends on host speed.
    if (b.model === 'boundary' && Math.floor(capacityIndex++ / 4) === 1) {
      res.writeHead(429)
      return res.end()
    }
    const write = (choice, usage) => {
      res.write('data: ' + JSON.stringify({ choices: [choice], usage }) + '\n\n')
    }
    if (b.model === 'exam') {
      const content = b.messages.at(-1).content
      const reply = content.startsWith('private question')
        ? 'A'
        : content.startsWith('private math')
          ? '\\boxed{005}'
          : 'unknown'
      write({ delta: { content: reply }, finish_reason: 'stop' })
      return res.end('data: [DONE]\n\n')
    }
    if (b.model === 'energy') {
      for (let i = 0; i < 300 && scrapes < 2; i++) await delay(20)
      await delay(100)
    }
    write({
      delta: { content: 'first' },
      logprobs: b.model === 'opaque' ? undefined : { content: [{}] },
    })
    await delay(b.model === 'stable' ? 90 : 20)
    write(
      { delta: { content: ' second' }, finish_reason: 'stop' },
      { prompt_tokens: 64, completion_tokens: 3 },
    )
    res.end('data: [DONE]\n\n')
  })
  fixture.listen(0, '127.0.0.1')
  await once(fixture, 'listening')
  t.after(() => {
    fixture.closeAllConnections()
    fixture.close()
  })
  const child = spawn(bin, ['serve', '--port', '0', '--data-dir', work], {
    env: { ...process.env, INFERBENCH_HOME: path.join(work, 'agent') },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  t.after(() => child.kill())
  const [msg] = await once(child.stdout, 'data')
  const url = String(msg).match(/http:\/\/\S+/)[0] + 'api/'
  async function api(route, body) {
    const r = await fetch(
      url + route,
      body == null
        ? {}
        : {
            method: 'POST',
            headers: { 'X-InferBench': '1', 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          },
    )
    if (!r.ok) throw Error(await r.text())
    return r.json()
  }
  const { defaults } = await api('bootstrap')
  const origin = 'http://127.0.0.1:' + fixture.address().port
  const plan = {
    model: 'fixture',
    base_url: origin + '/v1',
    monitor: false,
    requests: 2,
    lengths: [64],
    levels: [1],
    max_output: 8,
    ttft: 10000,
    tpot: 10000,
  }
  async function run(fields) {
    const { id } = await api('run', { ...plan, ...fields })
    for (let attempt = 0; attempt < 500; attempt++) {
      await delay(25)
      const active = await api('active')
      if (!['completed', 'limited', 'failed'].includes(active?.state)) continue
      assert.equal(active.id, id)
      // Persistence finishes shortly after the live state changes.
      let saved
      try {
        saved = await api('report/' + id)
      } catch (e) {
        if (/Report not found/.test(e.message)) continue
        throw e
      }
      assert.deepEqual(saved.experiment, active.experiment)
      assert.deepEqual(saved.energy, active.energy)
      const roundTrip = imported(saved, defaults)
      for (const group of roundTrip.experiment.groups) {
        for (const trial of group.trials) {
          const subset = roundTrip.rows.filter(
            (row) => row.group === group.group && row.trial === trial.trial,
          )
          const view = stats(subset, roundTrip.plan)
          assert.equal(trial.measured, view.r.length)
          assert.equal(trial.successful, view.ok.length)
          near(trial.requests_per_second, view.rps)
          near(trial.output_tokens_per_second, view.rate)
          near(trial.goodput, view.good)
        }
      }
      return roundTrip
    }
    throw Error('Studio did not finish and persist the experiment')
  }

  await t.test('quality preset requires labeled questions and makes no calls on preview', async () => {
    const { applyRecipe, draftIssue } = await import('../ui/src/data.ts')
    const { recipes } = await api('bootstrap')
    const draft = applyRecipe({ ...defaults, ...plan }, recipes.quality)
    assert.equal(draftIssue(draft).field, 'dataset')
    await assert.rejects(api('preview', draft), /ordered labeled/)
    draft.dataset.jsonl = JSON.stringify({ prompt: 'private question', expected: 'A' })
    assert.equal(draftIssue(draft), null)
    assert.equal((await api('preview', draft)).attempts, 1)
    assert.equal(calls.length, 0)
  })

  await t.test(
    'preview covers repeats, retries, warm-ups and paired sweeps before dispatch',
    async () => {
      const spec = {
        ...plan,
        lengths: [64, 128],
        levels: [1, 2],
        warmup: 1,
        retries: 1,
        experiment: { trials: 3, search: 'paired' },
      }
      const p = await api('preview', spec)
      assert.equal(p.measured, 12)
      assert.equal(p.warmup, 6)
      assert.equal(p.attempts, 36)
      assert.equal(p.tokens, 18 * (64 + 8 + 128 + 8))
      await assert.rejects(api('preview', { ...spec, levels: [1] }), /Pair/)
      await assert.rejects(api('preview', { ...spec, requests: 10000 }), /attempts/)
      await assert.rejects(
        api('preview', {
          ...plan,
          load: 'rate',
          traffic: { arrival: 'schedule', schedule_ms: [1, 0] },
        }),
        /nondecreasing/,
      )
      await assert.rejects(
        api('preview', { ...plan, experiment: { trials: 2, confidence_pct: 10 } }),
        /three trials/,
      )
      assert.equal(calls.length, 0)
    },
  )

  await t.test(
    'seeded trials, per-trial rates, confidence bounds and timing diagnostics',
    async () => {
      const config = { warmup: 1, experiment: { trials: 3, workload_seed: 31, slice_seconds: 0.1 } }
      const r = await run(config)
      assert.equal(r.schema_version, 3)
      const group = r.experiment.groups[0]
      assert.equal(group.trials.length, 3)
      assert.equal(group.request_rate.count, 3)
      const rates = group.trials.map((t) => t.requests_per_second)
      const mean = rates.reduce((a, b) => a + b, 0) / rates.length
      const variance = rates.reduce((a, b) => a + (b - mean) ** 2, 0) / 2
      near(group.request_rate.mean, mean)
      near(group.request_rate.variance, variance)
      near(group.request_rate.low, mean - 4.3027 * Math.sqrt(variance / 3))
      assert.equal(
        r.experiment.slices.reduce((n, s) => n + s.measured, 0),
        6,
      )
      assert.equal(calls.length, 9)
      assert.deepEqual(calls.slice(0, 3), calls.slice(6))
      assert.notDeepEqual(calls[0].messages, calls[1].messages)
      const row = r.rows[1]
      assert.equal(row.inter_chunk_ms.count, 1)
      assert.ok(row.first_generated_ms <= row.second_chunk_ms)
      near(row.first_gap_ms, row.visible_decode_ms)
      assert.equal(row.token_gap_ms, null)
      assert.equal(r.energy.joules, null)
      assert.equal(r.energy.tokens_per_joule, null)
      await run({ experiment: { trials: 2, workload_seed: 31, vary_seed: true } })
      assert.deepEqual(calls[1], calls[9])
      assert.notDeepEqual(calls[9], calls[11])
    },
  )

  await t.test('automatic search ramps, refines, confirms and rejects missing evidence', async () => {
    const { applyRecipe, draftIssue, capacityAdvice } = await import('../ui/src/data.ts')
    const { recipes } = await api('bootstrap')
    const draft = applyRecipe({...defaults, ...plan}, recipes.automatic)
    assert.equal(draftIssue(draft), null)
    assert.equal((await api('preview', draft)).attempts, 147)
    const spec = {...draft, model: 'auto-boundary', levels: [1,2,3,4], requests: 4,
      traffic: {failure_limit: 0}, ttft: 10000, tpot: 10000}
    assert.equal((await api('preview', spec)).attempts, 25)
    const result = await run(spec)
    assert.deepEqual(result.experiment.groups.map(g => g.concurrency), [1,2,4,3,3])
    assert.equal(result.experiment.capacity[0].concurrency, 3)
    assert.match(capacityAdvice(result), /Confirmed 3 concurrent/)
    const rejected = structuredClone(result)
    rejected.experiment.capacity[0].concurrency = null
    rejected.experiment.groups.at(-1).qualified = false
    rejected.experiment.groups[2].trials[0].unknown = 1
    assert.match(capacityAdvice(rejected), /Confirmation failed at concurrency 3/)
    const opaque = await run({...spec, model:'opaque'})
    assert.equal(opaque.experiment.groups.length, 1)
    assert.match(capacityAdvice(opaque), /Missing token timings/)
    autoIndex = 0
    const stopped = await run({...spec, traffic:{failure_limit: 1}})
    assert.equal(stopped.state, 'limited')
    assert.equal(stopped.experiment.capacity[0].concurrency, null)
    assert.match(capacityAdvice(stopped), /No confirmed capacity/)
    await assert.rejects(api('preview', {...spec, duration:0}), /Automatic search/)
    await assert.rejects(api('preview', {...spec, levels:[1,4]}), /consecutive/)
  })

  await t.test('convergence terminates at the first qualifying trial boundary', async () => {
    const r = await run({
      model: 'stable',
      experiment: { trials: 8, confidence_pct: 100, min_trials: 4 },
    })
    const g = r.experiment.groups[0]
    assert.ok(g.trials.length >= 4 && g.trials.length < 8)
    assert.ok(g.request_rate.high - g.request_rate.mean <= g.request_rate.mean)
  })

  await t.test('capacity rejects unavailable timing and missed end-to-end limits', async () => {
    const missing = await run({ model: 'opaque', experiment: { workload_seed: 1 } })
    const observed = stats(missing.rows, missing.plan)
    assert.equal(observed.estimatedTpot.count, 2)
    assert.equal(observed.good, null)
    for (const row of observed.ok) {
      assert.equal(row.tpot, null)
      assert.equal(row.estimated_tpot_ms, (row.last_ms - row.first_ms) / 2)
      assert.equal(row.content_latency_ms, row.last_ms - row.start_ms)
      assert.equal(row.stream_tail_ms, row.end_ms - row.last_ms)
    }
    const trial = missing.experiment.groups[0].trials[0]
    assert.equal(trial.unknown, 2)
    assert.equal(trial.goodput, null)
    assert.equal(trial.pass_pct, null)
    assert.equal(missing.experiment.capacity[0].concurrency, null)
    const slow = await run({ experiment: { latency_ms: 1 } })
    assert.equal(slow.experiment.groups[0].trials[0].pass_pct, 0)
    assert.equal(slow.experiment.capacity[0].concurrency, null)
    const adaptive = await run({
      model: 'boundary',
      requests: 4,
      levels: [1, 2, 4],
      experiment: { search: 'adaptive' },
    })
    assert.deepEqual(
      adaptive.experiment.groups.map((g) => g.concurrency),
      [1, 4, 2],
    )
    assert.deepEqual(
      adaptive.experiment.groups.map((g) => g.qualified),
      [true, false, true],
    )
    assert.equal(adaptive.experiment.capacity[0].concurrency, 2)
    assert.equal(adaptive.experiment.groups[1].pareto, null)
  })

  await t.test(
    'capacity confirmation is budgeted separately and can invalidate a search',
    async () => {
      const spec = {
        requests: 2,
        levels: [1, 2],
        experiment: { search: 'adaptive', hold_trials: 2 },
      }
      const before = calls.length
      const preview = await api('preview', { ...plan, ...spec })
      assert.equal(preview.attempts, 8)
      assert.equal(preview.tokens, 8 * (64 + 8))
      const held = await run(spec)
      assert.equal(calls.length - before, 8)
      assert.equal(held.experiment.groups.at(-1).hold, true)
      assert.equal(held.experiment.groups.at(-1).trials.length, 2)
      assert.equal(held.experiment.capacity[0].concurrency, 2)
      capacityIndex = 0
      const invalid = await run({ ...spec, model: 'boundary' })
      assert.equal(invalid.experiment.groups.at(-1).qualified, false)
      assert.equal(invalid.experiment.capacity[0].concurrency, null)
    },
  )

  await t.test('Bayesian search honors its approved budget for each input length', async () => {
    const spec = {
      requests: 4,
      levels: [1, 2, 4],
      lengths: [64, 128],
      experiment: { search: 'bayesian', search_budget: 2 },
    }
    const preview = await api('preview', { ...plan, ...spec })
    assert.equal(preview.attempts, 16)
    assert.equal(preview.tokens, 8 * (64 + 8 + 128 + 8))
    await assert.rejects(
      api('preview', { ...plan, ...spec, experiment: { search: 'bayesian', search_budget: 4 } }),
      /budget/,
    )
    const before = calls.length
    const r = await run(spec)
    assert.equal(calls.length - before, preview.attempts)
    for (const target of spec.lengths) {
      const gs = r.experiment.groups.filter((g) => g.target === target)
      assert.equal(new Set(gs.map((g) => g.concurrency)).size, 2)
      assert.ok(gs.some((g) => g.pareto))
      for (const g of gs) {
        const better = gs.some(
          (h) =>
            h.goodput.mean >= g.goodput.mean &&
            h.p95_latency_ms <= g.p95_latency_ms &&
            (h.goodput.mean > g.goodput.mean || h.p95_latency_ms < g.p95_latency_ms),
        )
        assert.equal(g.pareto, !better)
      }
    }
  })

  await t.test('saturated timestamp replay counts queued, sent and dropped arrivals', async () => {
    const before = calls.length
    const r = await run({
      load: 'rate',
      requests: 5,
      traffic: { arrival: 'schedule', schedule_ms: [0, 0, 0, 0, 0], queue_limit: 1 },
    })
    const trial = r.experiment.groups[0].trials[0]
    assert.equal(calls.length - before, 2)
    assert.equal(trial.measured, 2)
    assert.equal(trial.dropped, 3)
    assert.equal(trial.error_pct, 60)
    assert.equal(r.rows.filter((row) => row.phase === 'drop' && row.reserved === 0).length, 3)
    assert.equal(new Set(r.rows.map((row) => row.scheduled_ms)).size, 1)
    assert.ok(
      r.rows.find((row) => row.queue_depth === 1 && row.phase === 'measure').dispatch_lag_ms > 0,
    )
    assert.match(explainResults(r, stats(r.rows, r.plan), groups(r.rows, r.plan)), /dropped/)
    assert.equal(r.experiment.capacity[0].concurrency, null)
  })

  await t.test(
    'budget is shared across trials and never resets at the group boundary',
    async () => {
      const before = calls.length
      const r = await run({ budget: 100, requests: 1, experiment: { trials: 3 } })
      assert.equal(calls.length - before, 1)
      assert.equal(r.state, 'limited')
      assert.equal(r.tokens, 67)
      assert.equal(r.experiment.capacity[0].concurrency, null)
    },
  )

  await t.test('dataset replay, grading and export redaction', async () => {
    const records = [
      { question: 'private question', choices: ['w', 'x', 'y', 'z'], answer: 0 },
      { problem: 'private math', expected: 5, grading: 'aime', max_tokens: 6 },
      { prompt: 'private exact', expected: 'private reference' },
      { prompt: 'private choice', expected: 'D', grading: 'mmlu' },
    ]
    const dataset = { jsonl: records.map((row) => JSON.stringify(row)).join('\n') }
    const r = await run({ dataset, requests: 4, model: 'exam' })
    assert.deepEqual(
      r.rows.map((row) => row.grade),
      ['correct', 'correct', 'incorrect', 'unparsed'],
    )
    assert.equal(stats(r.rows, r.plan).gradedAccuracy, 50)
    assert.equal(calls.at(-3).max_tokens, 6)
    assert.match(r.plan.dataset.hash, /^[0-9a-f]{64}$/)
    assert.equal(r.plan.dataset.jsonl, '')
    assert.doesNotMatch(JSON.stringify(r), /private (question|reference|math|exact|choice)/)
    await assert.rejects(api('preview', { ...plan, dataset, requests: 5 }), /records/)
  })

  await t.test('DCGM energy uses the measured window and includes no device labels', async () => {
    const r = await run({ model: 'energy', requests: 1, prom_url: origin + '/metrics' })
    assert.equal(r.energy.source, 'dcgm')
    assert.ok(r.energy.coverage_pct >= 80)
    near(r.energy.joules, r.rows[0].latency / 10)
    near(r.energy.joules_per_token, r.energy.joules / 3)
    assert.doesNotMatch(JSON.stringify(r.samples), /gpu=/)
  })
  await t.test('explicit server controls and round-robin routing stay separate', async () => {
    const hooks = { ready_seconds: 3, reset_cache: true, profiler: true }
    const routes = [{ base_url: plan.base_url, model: 'second' }]
    assert.deepEqual(controls, [])
    await assert.rejects(api('preview', { ...plan, hooks, routes }), /server controls/)
    await assert.rejects(api('preview', { ...plan, key: 'fixture', routes }), /API keys/)
    const checked = await api('preview', { ...plan, hooks })
    assert.equal(checked.hooks.profiler, true)
    assert.deepEqual(controls, [])
    await run({ hooks })
    assert.deepEqual(controls, [
      'GET /health',
      'POST /reset_prefix_cache',
      'POST /start_profile',
      'POST /stop_profile',
    ])
    const routed = await run({ requests: 3, routes })
    assert.deepEqual(
      calls.slice(-3).map((c) => c.model),
      ['fixture', 'second', 'fixture'],
    )
    assert.deepEqual(
      routed.rows.map((r) => r.route),
      [1, 2, 1],
    )
    assert.equal(controls.length, 4)
  })
})
