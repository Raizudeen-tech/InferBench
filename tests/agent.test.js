const { test } = require('node:test')
const assert = require('node:assert/strict')
const { execFile, spawn } = require('node:child_process')
const { promisify } = require('node:util')
const { once } = require('node:events')
const { createServer } = require('node:http')
const { createInterface } = require('node:readline')
const { setTimeout: delay } = require('node:timers/promises')
const fs = require('node:fs')
const path = require('node:path')
const bin =
  process.env.INFERBENCH_BIN ||
  path.resolve('target/debug/inferbench' + (process.platform === 'win32' ? '.exe' : ''))

function workspace() {
  return {
    ...process.env,
    INFERBENCH_HOME: fs.mkdtempSync(path.resolve('target', 'agent space-')),
    INFERBENCH_IDLE_SECONDS: '3',
    TEST_BENCH_KEY: 'fixture-only-key',
  }
}
async function cli(env, name, args = {}, success = true) {
  const { stdout } = await promisify(execFile)(
    bin,
    ['agent', name, '--json', '--input', JSON.stringify(args)],
    { env, timeout: 15000 },
  ).catch((err) => {
    if (success || !err.stdout) throw err
    return err
  })
  const result = JSON.parse(stdout)
  assert.equal(result.api_version, 1)
  assert.equal(result.ok, success, stdout)
  return result.ok ? result.data : result.error.message
}
async function client(t, env) {
  const proc = spawn(bin, ['mcp'], { env, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] })
  t.after(() => proc.kill())
  const stream = createInterface({ input: proc.stdout })[Symbol.asyncIterator]()
  let id = 0
  function send(data) {
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...data }) + '\n')
  }
  async function rpc(method, params) {
    send({ method, id: ++id, params })
    const msg = JSON.parse((await stream.next()).value)
    assert.equal(msg.id, id)
    assert.equal(msg.error, undefined, JSON.stringify(msg.error))
    return msg.result
  }
  const init = await rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test', version: '1' },
  })
  assert.ok(init.capabilities.tools)
  assert.equal(init.serverInfo.name, 'inferbench')
  send({ method: 'notifications/initialized' })
  const { tools } = await rpc('tools/list', {})
  assert.deepEqual(tools.map((v) => v.name).sort(), [
    'compare_runs',
    'control_run',
    'discover_local',
    'doctor',
    'get_run',
    'list_models',
    'list_profiles',
    'list_recipes',
    'list_runs',
    'preview_benchmark',
    'start_benchmark',
  ])
  return {
    tools,
    async error(name, args) {
      const res = await rpc('tools/call', { name, arguments: args })
      assert.equal(res.isError, true)
      const result = res.structuredContent
      assert.equal(result.ok, false)
      assert.ok(result.error.code && result.error.hint && result.error.message)
      return result.error
    },
    async call(name, args = {}, success = true) {
      const res = await rpc('tools/call', { name, arguments: args })
      assert.equal(!!res.isError, !success, JSON.stringify(res.content))
      const result = JSON.parse(res.content[0].text)
      assert.deepEqual(result, res.structuredContent)
      return success ? result.data : result.error.message
    },
    async close() {
      const exit = once(proc, 'exit')
      proc.stdin.end()
      await exit
    },
  }
}
async function fixture(t) {
  const calls = []
  const server = createServer(async (req, res) => {
    if (req.url === '/v1/models') return res.end('{"data":[{"id":"fixture"},{"id":"other"}]}')
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    calls.push({ body, auth: req.headers.authorization })
    if (body.model === 'slow') await delay(800)
    if (body.model === 'failed') {
      res.writeHead(429)
      return res.end('sensitive error body')
    }
    const usage =
      body.model === 'unknown' ? undefined : { prompt_tokens: 512, completion_tokens: 4 }
    if (body.model === 'one-chunk') {
      await delay(20)
      return res.end(
        'data: {"choices":[{"delta":{"content":"yes"},"finish_reason":"stop"}],"usage":{"prompt_tokens":512,"completion_tokens":1}}\n\ndata: [DONE]\n\n',
      )
    }
    res.write('data: {"choices":[{"delta":{"content":"private"},"logprobs":{"content":[{}]}}]}\n\n')
    await delay(20)
    res.end(
      'data: ' +
        JSON.stringify({
          choices: [{ delta: { content: ' text' }, finish_reason: 'stop' }],
          timings: body.model === 'slow' ? { prompt_n: 256, prompt_ms: 125 } : undefined,
          usage,
        }) +
        '\n\ndata: [DONE]\n\n',
    )
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  return { base_url: 'http://127.0.0.1:' + server.address().port + '/v1', calls }
}
function approve(env, url, attempts = 8, tokens = 40000, spend = 0.2) {
  fs.writeFileSync(
    path.join(env.INFERBENCH_HOME, 'profiles.toml'),
    [
      '[test]',
      'base_url = "' + url + '"',
      'provider = "OpenAI compatible"',
      'models = ["fixture","slow","unknown","failed","one-chunk"]',
      'api_key_env = "TEST_BENCH_KEY"',
      'max_attempts = ' + attempts,
      'max_concurrency = 2',
      'max_tokens = ' + tokens,
      'max_spend_usd = ' + spend,
      '[test.prices]',
      'enabled = true',
      'input = 2',
      'output = 5',
    ].join('\n'),
  )
}
async function finish(call, id) {
  for (let i = 0; i < 120; i++) {
    const run = await call('get_run', { id })
    if (run.ready) return run
    await delay(100)
  }
  assert.fail('Agent job never finished')
}

test(
  'single-use previews enforce approved targets, limits and profile changes',
  { timeout: 90000 },
  async (t) => {
    const env = workspace()
    const { base_url, calls } = await fixture(t)
    approve(env, base_url)
    const { call } = await client(t, env)
    assert.equal((await call('doctor')).fixture, true)
    assert.equal((await call('list_profiles')).profiles.test.max_attempts, 8)
    assert.deepEqual((await call('list_models', { profile: 'test' })).models, ['fixture'])
    const spec = { model: 'fixture', target: { profile: 'test' } }
    for (const bad of [
      { target: { base_url: 'https://example.invalid' } },
      { target: { profile: 'test', base_url } },
      { model: 'other' },
      { settings: { key: 'secret' } },
      { settings: { max_output: null } },
      { settings: { extra: '{}' } },
      { settings: { levels: [3] } },
      { settings: { requests: 4, warmup: 1, retries: 1 } },
      { settings: { mode: 'generated', parts: 8 } },
      { settings: { lengths: [40000] } },
      { settings: { prom_url: base_url } },
      { settings: { save_text: true } },
    ])
      assert.ok(await call('preview_benchmark', { ...spec, ...bad }, false))
    assert.match(
      await cli(
        env,
        'preview-benchmark',
        { model: 'fixture', target: { base_url }, settings: { requests: 2 } },
        false,
      ),
      /limit/,
    )
    const { preview_id } = await call('preview_benchmark', spec)
    approve(env, base_url, 4)
    assert.match(await call('start_benchmark', { preview_id }, false), /changed/)
    assert.equal(calls.length, 0)
    assert.deepEqual((await call('list_runs')).runs, [])
  },
)

test(
  'MCP disconnect, reattach via CLI, dashboard, control, exports, parity and comparisons',
  { timeout: 90000 },
  async (t) => {
    const env = workspace()
    const { base_url, calls } = await fixture(t)
    approve(env, base_url)
    const first = await client(t, env)
    const spec = {
      model: 'slow',
      target: { profile: 'test' },
      settings: { requests: 2, levels: [1, 2], warmup: 1 },
    }
    const { preview_id, attempts } = await first.call('preview_benchmark', spec)
    assert.equal(attempts, 6)
    const start = await first.call('start_benchmark', { preview_id })
    const { id, dashboard_url } = start
    const url = new URL(dashboard_url)
    assert.equal(url.searchParams.get('run'), String(id))
    assert.equal((await fetch(url)).status, 200)
    assert.equal((await fetch(url.origin + '/?run=1')).status, 404)
    assert.equal((await fetch(url.origin + '/api/bootstrap')).status, 404)
    assert.equal(
      (await fetch(url.origin + '/api/run', { method: 'POST', headers: { 'X-InferBench': '1' } }))
        .status,
      404,
    )
    await first.call('control_run', { id, action: 'pause' })
    const paused = (await first.call('list_runs')).runs[0]
    assert.equal(paused.state, 'paused')
    assert.equal(paused.dashboard_url, dashboard_url)
    await first.close()
    assert.equal((await cli(env, 'get-run', { id })).state, 'paused')
    const { call } = await client(t, env)
    assert.equal((await call('start_benchmark', { preview_id })).id, id)
    const next = await call('preview_benchmark', spec)
    assert.match(
      await call('start_benchmark', { preview_id: next.preview_id }, false),
      /already running/,
    )
    await call('control_run', { id, action: 'resume' })
    const run = await finish(call, id)
    assert.equal(run.state, 'completed')
    assert.equal(run.summary.successful, 4)
    assert.equal(run.groups.length, 2)
    assert.match(run.insights.notes.join(' '), /exploratory/)
    assert.equal(calls.length, 6)
    assert.ok(calls.every((c) => c.auth === 'Bearer fixture-only-key'))
    const data = JSON.parse(fs.readFileSync(run.artifacts.json, 'utf8'))
    const html = fs.readFileSync(run.artifacts.html, 'utf8')
    assert.match(html, /window\.__REPORT__/)
    assert.doesNotMatch(html, /<script[^>]+src=|fixture-only-key|private text/)
    assert.deepEqual(JSON.parse(html.match(/id="report">([\s\S]+?)<\/script>/)[1]), data)
    const { stats } = await import('../ui/src/data.ts')
    const view = stats(data.rows, data.plan)
    for (const [metric, expected] of [
      ['output_tokens_per_second', view.rate],
      ['requests_per_second', view.rps],
      ['goodput', view.good],
      ['token_cost_usd', view.cost],
    ])
      assert.ok(Math.abs(run.summary[metric] - expected) < 1e-8)
    // The MCP response and the report take separate JSON round trips.
    // Allow a few floating-point rounding steps for measured times and rates.
    function assertSameMeasurement(actual, expected) {
      assert.ok(Number.isFinite(actual) && Number.isFinite(expected))
      assert.ok(
        Math.abs(actual - expected) <= 4 * Number.EPSILON * Math.max(1, Math.abs(expected)),
        actual + ' differs from ' + expected,
      )
    }
    assertSameMeasurement(run.summary.ttft_ms.p95, view.ttft.p95)
    assert.equal(run.summary.prompt_tokens_per_second.count, 4)
    assert.equal(run.summary.prompt_tokens_per_second.p50, 2048)
    assert.equal(view.prompt.p50, 2048)
    assert.equal(run.groups[1].p50_prompt_tokens_per_second, 2048)
    assertSameMeasurement(run.summary.input_tokens_per_ttft_second.p50, view.inputRate.p50)
    const second = await call('start_benchmark', { preview_id: next.preview_id })
    await call('control_run', { id: second.id, action: 'stop' })
    assert.equal((await finish(call, second.id)).state, 'stopped')
    const compare = await call('compare_runs', { baseline_id: id, candidate_id: second.id })
    assert.match(compare.warnings.join(' '), /incomplete/)
    assert.equal(compare.candidate_minus_baseline.goodput, null)
    assert.ok(Object.values(compare.candidate_minus_baseline).every((change) => change === null))
    assert.equal((await call('list_runs')).runs.length, 2)
    await delay(3200)
    const saved = await call('get_run', { id })
    assert.equal(saved.dashboard_url, undefined)
    assert.deepEqual(saved.artifacts, run.artifacts)
  },
)

test(
  'unconfigured loopback smoke, unavailable counts, failed runs and safe HTML',
  { timeout: 90000 },
  async (t) => {
    const env = workspace()
    const { base_url, calls } = await fixture(t)
    const { call } = await client(t, env)
    for (const model of ['unknown', 'failed', '</script><script>bad()</script>']) {
      const { preview_id } = await cli(env, 'preview-benchmark', { model, target: { base_url } })
      const { id, dashboard_url } = await cli(env, 'start-benchmark', { preview_id })
      // CLI consumers wait for EOF. They must get the link before the worker exits.
      assert.equal((await fetch(dashboard_url)).status, 200)
      const run = await finish(call, id)
      assert.equal(run.attempts, 1)
      assert.equal(run.max_output, 5120)
      assert.equal(calls.at(-1).body.max_tokens, 5120)
      assert.equal(run.target_output, null)
      assert.equal(run.state, model === 'failed' ? 'failed' : 'completed')
      if (model !== 'unknown' && model !== 'failed') assert.equal(run.summary.successful, 1)
      else assert.equal(run.summary.output_tokens_per_second, model === 'failed' ? 0 : null)
      const report = JSON.parse(fs.readFileSync(run.artifacts.json))
      const { stats } = await import('../ui/src/data.ts')
      const view = stats(report.rows, report.plan)
      if (model === 'failed') {
        assert.equal(run.summary.goodput, 0)
        assert.equal(run.summary.goodput, view.good)
        assert.equal(run.summary.output_tokens_per_second, view.rate)
      } else assert.match(run.insights.notes.join(' '), /One reply/)
      assert.doesNotMatch(
        fs.readFileSync(run.artifacts.html, 'utf8'),
        /<script>bad|sensitive error body/,
      )
      assert.ok(fs.existsSync(run.artifacts.json))
    }
    assert.equal(calls.length, 3)
    assert.ok(calls.every((c) => !c.auth))
  },
)

test(
  'profile spending and runtime reservations protect runs with missing usage',
  { timeout: 60000 },
  async (t) => {
    const env = workspace()
    const { base_url, calls } = await fixture(t)
    approve(env, base_url)
    const file = path.join(env.INFERBENCH_HOME, 'profiles.toml')
    const profile = fs.readFileSync(file, 'utf8')
    const spec = { target: { profile: 'test' }, model: 'unknown', settings: { requests: 2 } }
    const { call } = await client(t, env)
    approve(env, base_url, 8, 40000, 0.000001)
    assert.match(await call('preview_benchmark', spec, false), /spending limit/)
    fs.writeFileSync(file, profile.replace('TEST_BENCH_KEY', 'INFERBENCH_MISSING_FIXTURE_KEY'))
    const missing = await call('preview_benchmark', spec)
    assert.match(
      await call('start_benchmark', { preview_id: missing.preview_id }, false),
      /missing or empty/,
    )
    assert.equal(calls.length, 0)
    // Two target lengths fit the estimate. With no usage, the engine retains the
    // first reservation including chat formatting and cannot reserve the second.
    approve(env, base_url, 8, 2 * (512 + 5120))
    const preview = await call('preview_benchmark', spec)
    const { id } = await call('start_benchmark', { preview_id: preview.preview_id })
    const result = await finish(call, id)
    assert.equal(result.state, 'limited')
    assert.equal(calls.length, 1)
    assert.equal(result.summary.total_cost_usd, null)
    assert.ok(fs.existsSync(result.artifacts.html))
    assert.ok(fs.existsSync(result.artifacts.json))
    assert.doesNotMatch(JSON.stringify(result), /fixture-only-key/)
  },
)

test(
  'typed MCP recipes respect approvals and return actionable errors',
  { timeout: 60000 },
  async (t) => {
    const env = workspace()
    const { base_url, calls } = await fixture(t)
    approve(env, base_url)
    const { tools, call, error } = await client(t, env)
    const schema = tools.find((v) => v.name === 'preview_benchmark').inputSchema.properties
    assert.equal(schema.settings.additionalProperties, false)
    assert.equal(schema.settings.properties.levels.items.maximum, 256)
    assert.ok(schema.settings.properties.mode.enum.includes('identical'))
    assert.equal(schema.settings.properties.max_output.type, 'integer')
    assert.deepEqual(
      tools.find((v) => v.name === 'control_run').inputSchema.properties.action.enum,
      ['pause', 'resume', 'stop'],
    )
    const catalog = await call('list_recipes')
    assert.deepEqual(Object.keys(catalog.recipes).sort(), schema.recipe.enum.slice().sort())
    assert.deepEqual(catalog, await cli(env, 'list-recipes'))
    const local = { model: 'fixture', target: { base_url } }
    const smoke = await call('preview_benchmark', { ...local, recipe: 'smoke' })
    assert.equal(smoke.attempts, 1)
    assert.equal(smoke.max_output, 5120)
    assert.equal(smoke.plan.window, 262144)
    assert.equal(catalog.defaults.max_output, smoke.max_output)
    assert.equal(catalog.defaults.window, smoke.plan.window)
    assert.equal((await call('preview_benchmark', { ...local, settings: { target_output: 32 } })).max_output, 5120)
    assert.equal((await call('preview_benchmark', { ...local, settings: { max_output: 128 } })).max_output, 128)
    for (const change of [{ recipe: 'long_context' }, { settings: { max_output: 5121 } }])
      assert.equal((await error('preview_benchmark', { ...local, ...change })).code, 'profile_required')
    assert.equal(
      (await error('preview_benchmark', { ...local, recipe: 'capacity' })).code,
      'profile_required',
    )
    const invalid = await error('preview_benchmark', { ...local, settings: { levels: 2 } })
    assert.equal(invalid.code, 'invalid_settings')
    assert.match(invalid.message, /settings.levels/)
    const profile = { model: 'fixture', target: { profile: 'test' } }
    assert.equal(
      (await error('preview_benchmark', { ...profile, recipe: 'long_context' })).code,
      'limit_exceeded',
    )
    assert.equal(
      (await error('preview_benchmark', { ...profile, recipe: 'latency' })).code,
      'limit_exceeded',
    )
    assert.equal((await call('preview_benchmark', { ...profile, recipe: 'cache' })).attempts, 5)
    const proposal = await call('preview_benchmark', {
      ...profile,
      recipe: 'capacity',
      settings: { levels: [1, 2], requests: 2 },
    })
    assert.equal(proposal.attempts, 6)
    assert.equal(proposal.plan.warmup, 1)
    assert.equal((await error('preview_benchmark', {
      ...profile, recipe: 'automatic', settings: { levels: [1, 2], requests: 2 },
    })).code, 'limit_exceeded')
    approve(env, base_url, 9)
    const auto = await call('preview_benchmark', {
      ...profile, recipe: 'automatic', settings: { levels: [1, 2], requests: 2 },
    })
    assert.equal(auto.attempts, 9)
    assert.equal(auto.max_output, 512)
    assert.equal(auto.plan.logprobs, true)
    assert.equal(calls.length, 0)
    const invalidStart = await error('start_benchmark', { preview_id: '0'.repeat(32) })
    assert.equal(invalidStart.code, 'preview_invalid')
  },
)

test('thinking and response capture reach the provider and local report separately', async (t) => {
  const env = workspace()
  const { base_url, calls } = await fixture(t)
  const { call } = await client(t, env)
  const { stats } = await import('../ui/src/data.ts')
  const preview = await call('preview_benchmark', {
    model: 'fixture', target: { base_url },
    settings: { enable_thinking: false, save_responses: true },
  })
  assert.equal(preview.plan.enable_thinking, false)
  const { id } = await call('start_benchmark', { preview_id: preview.preview_id })
  const job = await finish(call, id)
  assert.deepEqual(calls[0].body.chat_template_kwargs, { enable_thinking: false })
  assert.doesNotMatch(JSON.stringify(job), /private text/)
  const report = JSON.parse(fs.readFileSync(job.artifacts.json))
  assert.equal(report.rows[0].response, 'private text')
  const view = stats(report.rows, report.plan)
  assert.equal(job.summary.ttfb_ms.p50, view.ttfb.p50)
  assert.equal(job.groups[0].p95_ttfb_ms, view.ttfb.p95)
  assert.equal(job.summary.byte_to_text_ms.p50, view.byteToText.p50)
  assert.equal(job.summary.estimated_reasoning_tokens, null)
  assert.equal(job.summary.reasoning_window_ms, null)
  assert.equal(job.summary.ttft_ms.p50, view.ttft.p50)
})

test('long context reserves one recall request and reports a missed passcode', async (t) => {
  const env = workspace()
  const { base_url, calls } = await fixture(t)
  approve(env, base_url, 1, 300000, 1)
  const { call } = await client(t, env)
  const spec = { model: 'fixture', target: { profile: 'test' }, recipe: 'long_context' }
  const preview = await call('preview_benchmark', spec)
  assert.equal(preview.attempts, 1)
  assert.equal(preview.content_tokens, 100000)
  assert.equal(preview.first_reservation, 105127)
  assert.equal(preview.plan.depth, 50)
  assert.equal(preview.plan.mode, 'retention')
  const large = await call('preview_benchmark', { ...spec, settings: { lengths: [220000] } })
  assert.equal(large.first_reservation, 225127)
  const { id } = await call('start_benchmark', { preview_id: preview.preview_id })
  const job = await finish(call, id)
  assert.equal(calls.length, 1)
  const prompt = calls[0].body.messages.at(-1).content
  assert.match(prompt, /passcode is \d{8}/)
  assert.ok(Math.abs(prompt.indexOf('passcode is') - prompt.length / 2) < 100)
  assert.equal(job.summary.recall_pct, 0)
  assert.match(job.insights.notes.join(' '), /missed the passcode/)
  const report = JSON.parse(fs.readFileSync(job.artifacts.json))
  const { explainResults, stats, groups } = await import('../ui/src/data.ts')
  assert.match(explainResults(report, stats(report.rows, report.plan), groups(report.rows, report.plan)), /missed the passcode/)
})

test(
  'capacity insights use complete groups and match the Studio recommendation',
  { timeout: 60000 },
  async (t) => {
    const env = workspace()
    const { base_url, calls } = await fixture(t)
    approve(env, base_url)
    const { call } = await client(t, env)
    const { preview_id } = await call('preview_benchmark', {
      model: 'fixture',
      target: { profile: 'test' },
      recipe: 'capacity',
      settings: { requests: 2, levels: [1, 2], ttft: 10000, tpot: 10000 },
    })
    const { id } = await call('start_benchmark', { preview_id })
    const job = await finish(call, id)
    assert.equal(calls.length, 6)
    assert.equal(job.summary.measured, 4)
    assert.equal(job.summary.successful, 4)
    const run = JSON.parse(fs.readFileSync(job.artifacts.json))
    const { stats, groups, bestGroup, explainResults } = await import('../ui/src/data.ts')
    const all = groups(run.rows, run.plan)
    const view = stats(run.rows, run.plan)
    const level = bestGroup(all).level
    assert.equal(job.insights.best_goodput_concurrency, level)
    const recommendation = 'Concurrency ' + level + ' delivered'
    assert.ok(job.insights.notes.join(' ').includes(recommendation))
    assert.ok(explainResults(run, view, all).includes(recommendation))
    assert.ok(!explainResults({ ...run, state: 'stopped' }, view, all).includes(recommendation))
  },
)

test(
  'agent and Studio agree on incomplete timings, differences and shared history',
  { timeout: 60000 },
  async (t) => {
    const env = workspace()
    const { base_url } = await fixture(t)
    approve(env, base_url)
    const { call } = await client(t, env)
    const { comparisonWarnings, stats } = await import('../ui/src/data.ts')
    const runs = []
    for (const rps of [2, 20]) {
      const { preview_id } = await call('preview_benchmark', {
        target: { profile: 'test' },
        model: 'one-chunk',
        settings: { ttft: 1, load: 'rate', rps, requests: 2 },
      })
      const { id } = await call('start_benchmark', { preview_id })
      const job = await finish(call, id)
      const report = JSON.parse(fs.readFileSync(job.artifacts.json))
      const view = stats(report.rows, report.plan)
      assert.ok(view.ttft.p50 > 1)
      assert.equal(view.good, null)
      assert.equal(job.summary.goodput, view.good)
      runs.push(report)
    }
    const cmp = await call('compare_runs', { baseline_id: runs[0].id, candidate_id: runs[1].id })
    assert.deepEqual(cmp.different_settings, ['rps'])
    assert.match(cmp.warnings.join(' '), /Settings differ/)
    assert.match(comparisonWarnings(...runs).join(' '), /rps/)
    for (const name of [
      'seed',
      'timeout',
      'retries',
      'temperature',
      'duration',
      'prefix',
      'delay',
      'reasoning',
      'logprobs',
    ]) {
      const variant = { ...runs[0], plan: { ...runs[0].plan, [name]: 'changed' } }
      assert.match(comparisonWarnings(runs[0], variant).join(' '), new RegExp(name))
    }
    const dir = fs.mkdtempSync(path.resolve('target', 'studio shared-'))
    const child = spawn(bin, ['serve', '--port', '0', '--data-dir', dir], {
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'inherit'],
    })
    t.after(() => child.kill())
    const url = String((await once(child.stdout, 'data'))[0]).match(/http:\/\/\S+/)[0] + 'api/'
    assert.deepEqual((await (await fetch(url + 'bootstrap')).json()).history, [])
    const listed = await (
      await fetch(url + 'agent-history', { method: 'POST', headers: { 'x-inferbench': '1' } })
    ).json()
    assert.deepEqual(
      listed.runs.map((r) => r.id),
      [runs[1].id, runs[0].id],
    )
    assert.doesNotMatch(JSON.stringify(listed), /fixture-only-key|profiles.toml|artifacts/)
    const saved = await (await fetch(url + 'agent-report/' + runs[0].id)).json()
    assert.equal(saved.rows.length, 2)
    assert.equal((await fetch(url + 'report/' + runs[0].id)).status, 400)
    // Older instructions pointed Studio at the agent database directly.
    const same = spawn(bin, ['serve', '--port', '0', '--data-dir', env.INFERBENCH_HOME], {
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'inherit'],
    })
    t.after(() => same.kill())
    const base = String((await once(same.stdout, 'data'))[0]).match(/http:\/\/\S+/)[0] + 'api/'
    const shared = await (await fetch(base + 'bootstrap')).json()
    assert.equal(shared.history.length, 2)
    assert.ok(shared.history.every((r) => r.agent))
    const remove = await fetch(base + 'remove', {
      method: 'POST',
      headers: { 'x-inferbench': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ id: runs[0].id }),
    })
    assert.equal(remove.status, 400)
    assert.match(await remove.text(), /read-only/)
    assert.equal((await fetch(base + 'report/' + runs[0].id)).status, 200)
  },
)

test(
  'an interrupted worker reaches a terminal state without duplicate dispatch',
  { timeout: 60000 },
  async (t) => {
    const env = workspace()
    const { base_url, calls } = await fixture(t)
    const { call } = await client(t, env)
    const { preview_id } = await call('preview_benchmark', { model: 'slow', target: { base_url } })
    const proc = spawn(bin, ['__worker', preview_id], {
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'inherit'],
    })
    t.after(() => proc.kill())
    const { id } = JSON.parse((await once(createInterface({ input: proc.stdout }), 'line'))[0])
    const exit = once(proc, 'exit')
    proc.kill()
    await exit
    const count = calls.length
    const [saved] = (await call('list_runs')).runs
    assert.equal(saved.state, 'interrupted')
    assert.equal(saved.ready, true)
    const status = await call('get_run', { id })
    assert.equal(status.recovery.code, 'worker_interrupted')
    assert.equal(status.summary, null)
    assert.deepEqual(await call('start_benchmark', { preview_id }), status)
    assert.equal(calls.length, count)
    const next = await call('preview_benchmark', { model: 'fixture', target: { base_url } })
    const started = await call('start_benchmark', { preview_id: next.preview_id })
    assert.equal((await finish(call, started.id)).state, 'completed')
  },
)

test(
  'recovery restores missing exports from a saved run without resending requests',
  { timeout: 60000 },
  async (t) => {
    const { DatabaseSync } = require('node:sqlite')
    const env = workspace()
    const { base_url, calls } = await fixture(t)
    const { call } = await client(t, env)
    const { preview_id } = await call('preview_benchmark', {
      model: 'fixture',
      target: { base_url },
    })
    const { id } = await call('start_benchmark', { preview_id })
    const job = await finish(call, id)
    const db = new DatabaseSync(path.join(env.INFERBENCH_HOME, 'studio.sqlite3'))
    t.after(() => db.close())
    const raw = fs.readFileSync(job.artifacts.json, 'utf8')
    const html = fs.readFileSync(job.artifacts.html, 'utf8')
    // Simulate a crash after only the JSON export has been written.
    fs.renameSync(job.artifacts.html, job.artifacts.html + '.original')
    db.prepare('update agent_jobs set result=null,port=0 where id=?').run(id)
    const restored = await call('get_run', { id })
    assert.equal(restored.recovered, true)
    assert.equal(restored.export_errors, undefined)
    assert.equal(fs.readFileSync(restored.artifacts.json, 'utf8'), raw)
    assert.equal(fs.readFileSync(restored.artifacts.html, 'utf8'), html)
    assert.deepEqual(await call('start_benchmark', { preview_id }), restored)
    assert.equal(calls.length, 1)
    // A pre-upgrade summary should reflect the current definitions as well.
    const old = { ...restored, insights: undefined, summary: { goodput: -5 } }
    db.prepare('update agent_jobs set result=? where id=?').run(JSON.stringify(old), id)
    const refreshed = await call('get_run', { id })
    assert.deepEqual(refreshed.summary, restored.summary)
    assert.deepEqual(refreshed.artifacts, restored.artifacts)
  },
)

test(
  'Studio agent setup APIs manage profiles, run doctor, and control active agent runs',
  { timeout: 60000 },
  async (t) => {
    const env = workspace()
    const { base_url } = await fixture(t)
    const dir = fs.mkdtempSync(path.resolve('target', 'studio-agent-ui-'))
    const child = spawn(bin, ['serve', '--port', '0', '--data-dir', dir], {
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'inherit'],
    })
    t.after(() => child.kill())
    const url = String((await once(child.stdout, 'data'))[0]).match(/http:\/\/\S+/)[0] + 'api/'
    const post = (route, body = {}) =>
      fetch(url + route, {
        method: 'POST',
        headers: { 'x-inferbench': '1', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })

    // Setup info returns paths and empty profiles without creating studio.sqlite3.
    const initial = await (await fetch(url + 'agent-setup')).json()
    assert.equal(initial.home, env.INFERBENCH_HOME)
    assert.ok(initial.exe)
    assert.deepEqual(initial.profiles, {})
    assert.equal(fs.existsSync(path.join(env.INFERBENCH_HOME, 'studio.sqlite3')), false)

    // CSRF guard rejects POST without x-inferbench header.
    assert.equal((await fetch(url + 'agent-doctor', { method: 'POST' })).status, 403)

    // Reject secret-looking env names and invalid profile names.
    const badEnv = await post('agent-profile', {
      name: 'bad',
      profile: {
        base_url,
        provider: 'OpenAI compatible',
        models: ['slow'],
        api_key_env: 'sk-12345',
        max_attempts: 4,
        max_concurrency: 1,
        max_tokens: 16000,
      },
    })
    assert.equal(badEnv.status, 400)

    // Save a profile and ensure env_status reveals only presence, never the value.
    const savedRes = await post('agent-profile', {
      name: 'lab',
      profile: {
        base_url,
        provider: 'OpenAI compatible',
        models: ['slow'],
        api_key_env: 'TEST_BENCH_KEY',
        max_attempts: 4,
        max_concurrency: 2,
        max_tokens: 32000,
      },
    })
    assert.equal(savedRes.status, 200)
    const saved = await savedRes.json()
    assert.equal(saved.env_status.lab.present, true)
    assert.doesNotMatch(JSON.stringify(saved), /fixture-only-key/)

    const profile = saved.profiles.lab
    const changed = { ...profile, max_concurrency: 1 }
    const duplicate = await post('agent-profile', { name: 'lab', profile: changed })
    assert.equal(duplicate.status, 400)
    assert.match(await duplicate.text(), /already exists/)
    const setup = async () => (await fetch(url + 'agent-setup')).json()
    assert.equal((await setup()).profiles.lab.max_concurrency, 2)
    const replacement = await post('agent-profile', { name: 'lab', profile: changed, replace: true })
    assert.equal(replacement.status, 200)
    assert.equal((await replacement.json()).profiles.lab.max_concurrency, 1)

    for (const enabled of [false, true]) {
      const invalid = await post('agent-profile', {
        name: 'lab',
        replace: true,
        profile: { ...changed, max_spend_usd: 1, prices: { enabled } },
      })
      assert.equal(invalid.status, 400)
      assert.match(await invalid.text(), /nonzero prices/)
    }
    assert.equal((await setup()).profiles.lab.max_spend_usd, 0)

    // Independent writers must preserve every unrelated approval and removal.
    const names = Array.from({ length: 8 }, (_, i) => 'concurrent-' + i)
    const writes = await Promise.all(names.map((name) =>
      post('agent-profile', {
        name,
        profile: { ...profile, max_spend_usd: 1, prices: { enabled: true, input: 1 } },
      }),
    ))
    for (const response of writes) assert.equal(response.status, 200)
    assert.deepEqual(Object.keys((await setup()).profiles).sort(), [...names, 'lab'].sort())
    const removals = await Promise.all(names.map((name) => post('agent-profile-remove', { name })))
    for (const response of removals) assert.equal(response.status, 200)
    assert.deepEqual(Object.keys((await setup()).profiles), ['lab'])

    // The wizard's suggested workload fits even this smaller profile.
    const smoke = await cli(env, 'preview-benchmark', {
      target: { profile: 'lab' },
      model: 'slow',
      recipe: 'smoke',
      settings: { max_output: 512 },
    })
    assert.equal(smoke.attempts, 1)

    // Doctor verifies isolated loopback fixture and reports 1 profile.
    const doctorRes = await post('agent-doctor', {})
    assert.equal(doctorRes.status, 200)
    const doctor = await doctorRes.json()
    assert.equal(doctor.fixture, true)
    assert.equal(doctor.profiles, 1)

    // Launch a slow agent run and control it from Studio's agent-control API.
    const { preview_id } = await cli(env, 'preview-benchmark', {
      target: { profile: 'lab' },
      model: 'slow',
      settings: { requests: 2, levels: [1] },
    })
    const started = await cli(env, 'start-benchmark', { preview_id })
    const workerOrigin = new URL(started.dashboard_url).origin
    assert.equal((await fetch(workerOrigin + '/api/agent-setup')).status, 404)
    assert.equal(
      (
        await fetch(workerOrigin + '/api/agent-profile', {
          method: 'POST',
          headers: { 'x-inferbench': '1', 'content-type': 'application/json' },
          body: '{}',
        })
      ).status,
      404,
    )
    const pauseRes = await post('agent-control', { id: started.id, action: 'pause' })
    assert.equal(pauseRes.status, 200)
    assert.equal((await cli(env, 'get-run', { id: started.id })).state, 'paused')
    const stopRes = await post('agent-control', { id: started.id, action: 'stop' })
    assert.equal(stopRes.status, 200)
    const { call } = await client(t, env)
    assert.equal((await finish(call, started.id)).state, 'stopped')

    // Remove profile cleanly.
    const removed = await (await post('agent-profile-remove', { name: 'lab' })).json()
    assert.deepEqual(removed.profiles, {})
  },
)
