const { test } = require('node:test')
const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const { once } = require('node:events')
const { createServer } = require('node:http')
const fs = require('node:fs'),
  path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const bin =
  process.env.INFERBENCH_BIN ||
  path.resolve('target/debug/inferbench' + (process.platform === 'win32' ? '.exe' : ''))
test('Studio runner, accounting and persistence', { timeout: 60000 }, async (t) => {
  const work = fs.mkdtempSync(path.resolve('target', 'studio-'))
  const calls = []
  const fixture = createServer(async (req, res) => {
    if (req.url.endsWith('/models')) {
      assert.equal(req.url, '/v1/models')
      return res.end('{"data":[{"id":"fixture"}]}')
    }
    let raw = ''
    for await (const s of req) raw += s
    const b = JSON.parse(raw)
    calls.push({ b, url: req.url, auth: req.headers.authorization })
    if (b.model === 'limited' && calls.filter((x) => x.b.model === 'limited').length === 1) {
      res.writeHead(429)
      return res.end()
    }
    if (b.model === 'slow') await delay(140)
    if (b.model === 'reasoning-only') {
      res.write('data: {"choices":[{"delta":{"reasoning_content":"private reasoning"}}]}\n\n')
      return res.end(
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"completion_tokens":4764}}\n\n',
      )
    }
    if (b.model === 'estimate') {
      res.write('data: {"choices":[{"delta":{"thinking":"private reasoning"}}]}\n\n')
      await delay(30)
      return res.end('data: {"choices":[{"delta":{"content":"two words"},"finish_reason":"stop"}],"usage":{"completion_tokens":10}}\n\n')
    }
    if (b.model === 'gateway') {
      res.write('data: {"choices":[{"delta":{"reasoning":"private reasoning"}}]}\n\n')
      return res.end(
        'data: {"choices":[{"message":{"content":[{"type":"text","text":"Answer"}]},"finish_reason":"stop"}],"usage":{"completion_tokens":1500,"completion_tokens_details":{"reasoning_tokens":1499}}}\n\n',
      )
    }
    const code = b.messages.at(-1).content.match(/passcode is (\d+)/)
    const word = code ? code[1] : 'Answer'
    const usage = {
      prompt_tokens: 100,
      completion_tokens: 7,
      completion_tokens_details: { reasoning_tokens: 3 },
    }
    if (b.model !== 'unknown')
      usage.prompt_tokens_details = { cached_tokens: 60, cache_write_tokens: 10 }
    if (req.url === '/api/chat') {
      res.write(JSON.stringify({ message: { content: word }, done: false }) + '\n')
      return res.end(
        JSON.stringify({
          done: true,
          prompt_eval_count: 300,
          prompt_eval_cached_count: 100,
          prompt_eval_duration: 250000000,
          eval_count: 2,
          eval_duration: 5000000,
        }),
      )
    }
    if (!b.stream)
      return res.end(
        JSON.stringify({ choices: [{ message: { content: word }, finish_reason: 'stop' }], usage }),
      )
    res.write(
      'data: ' +
        JSON.stringify({ choices: [{ delta: { content: word }, logprobs: { content: [{}] } }] }) +
        '\n\n',
    )
    await delay(10)
    res.end(
      'data: ' +
        JSON.stringify({
          choices: [{ delta: { content: ' fragment' }, finish_reason: 'stop' }],
          usage: b.model === 'no-usage' ? undefined : usage,
        }) +
        '\n\n',
    )
  })
  fixture.listen(0, '127.0.0.1')
  await once(fixture, 'listening')
  t.after(() => {
    fixture.closeAllConnections()
    fixture.close()
  })
  async function spawnStudio() {
    const child = spawn(bin, ['serve', '--port', '0', '--data-dir', work], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'inherit'],
    })
    t.after(() => child.kill())
    const [msg] = await once(child.stdout, 'data')
    return String(msg).match(/http:\/\/\S+/)[0] + 'api/'
  }
  let url = await spawnStudio()
  async function api(route, body) {
    const r = await fetch(
      url + route,
      body
        ? {
            method: 'POST',
            headers: { 'X-InferBench': '1', 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          }
        : {},
    )
    if (!r.ok) throw Error(await r.text())
    return r.json()
  }
  const base_url = 'http://127.0.0.1:' + fixture.address().port + '/v1/'
  const plan = {
    model: 'fixture\n',
    base_url,
    key: 'private-key',
    requests: 2,
    prompt: 'private-text',
    monitor: false,
    prices: { enabled: true, input: 2, cached: 1, write: 4, output: 10, reasoning: 20 },
  }
  async function finish() {
    for (let i = 0; i < 400; i++) {
      const r = await api('active')
      if (!['running', 'paused', 'ending', 'stopping'].includes(r.state)) return r
      await delay(20)
    }
    throw Error('stuck')
  }
  async function run(extra) {
    await api('run', { ...plan, ...extra })
    return finish()
  }
  assert.equal((await fetch(url + 'run', { method: 'POST' })).status, 403)
  assert.deepEqual(await api('models', plan), ['fixture'])
  for (const provider of ['Responses', 'Completions', 'Embeddings', 'Rerank', 'Anthropic'])
    assert.deepEqual(await api('models', {...plan, provider}), ['fixture'])
  assert.equal((await api('preview', plan)).measured, 2)
  const { defaults, recipes } = await api('bootstrap')
  const { applyRecipe, recipeMatches, draftIssue } = await import('../ui/src/data.ts')
  const stress = {
    ...defaults,
    ...plan,
    prices: { ...defaults.prices, ...plan.prices },
    levels: [1, 2, 4, 8, 16],
    requests: 32,
    warmup: 2,
    retries: 2,
    load: 'stress',
    rps: 0,
    burst: 0,
    duration: 60,
    max_output: 128,
    budget: 800,
  }
  assert.equal(recipeMatches(stress, recipes.smoke), false)
  const smoke = applyRecipe(stress, recipes.smoke)
  assert.equal(recipeMatches(smoke, recipes.smoke), true)
  assert.equal(smoke.load, 'concurrency')
  assert.equal(smoke.duration, 0)
  assert.equal(smoke.key, plan.key)
  assert.equal(smoke.max_output, 128)
  assert.equal(smoke.budget, 800)
  assert.equal(smoke.prompt, '')
  assert.equal((await api('preview', smoke)).attempts, 1)
  assert.equal(draftIssue(smoke), null)
  for (const [field, value] of [
    ['model', ' '],
    ['base_url', 'missing'],
    ['requests', 0],
    ['levels', [0]],
    ['lengths', [NaN]],
    ['max_output', null],
    ['target_output', 150],
    ['retries', 8],
    ['top_p', 2],
    ['seed', -1],
    ['presence', -3],
  ]) {
    assert.equal(draftIssue({ ...smoke, [field]: value }).field, field)
  }
  assert.equal(draftIssue({ ...smoke, load: 'burst', interval: 0 }).field, 'interval')
  assert.equal(
    draftIssue({ ...smoke, prices: { ...defaults.prices, enabled: true, output: -1 } }).field,
    'output',
  )
  for (const [name, count] of [
    ['latency', 21],
    ['capacity', 63],
    ['cache', 5],
  ]) {
    const v = applyRecipe({ ...defaults, ...plan }, recipes[name])
    assert.equal((await api('preview', v)).attempts, count)
  }
  assert.equal(defaults.max_output, 5120)
  assert.equal(defaults.window, 262144)
  const long = applyRecipe({ ...defaults, ...plan, prices: stress.prices }, recipes.long_context)
  assert.equal(long.mode, 'retention')
  assert.deepEqual(long.lengths, [100000])
  assert.equal((await api('preview', long)).first_reservation, 105127)
  for (const lengths of [[200000], [250000]]) {
    assert.equal(draftIssue({ ...long, lengths }), null)
    assert.equal((await api('preview', { ...long, lengths })).content_tokens, lengths[0])
  }
  const overflow = { ...long, window: 105126 }
  assert.ok(draftIssue(overflow))
  await assert.rejects(api('preview', overflow), /chat formatting/)
  assert.equal((await api('preview', { ...long, lengths: [512], max_output: 210000 })).max_output, 210000)
  assert.equal(defaults.target_output, null)
  assert.equal(defaults.timeout, 180)
  const uncapped = await api('preview', { ...plan, lengths: [512, 8192] })
  assert.equal(uncapped.tokens, null)
  assert.equal(uncapped.cost, null)
  assert.equal(uncapped.first_reservation, null)
  for (const limits of [{ budget: 800 }, { spend: 0.1 }])
    await assert.rejects(api('preview', { ...plan, ...limits }), /Max output tokens/)
  await assert.rejects(api('preview', { ...plan, max_output: 0 }), /context window/)
  await assert.rejects(api('preview', { ...plan, window: 519 }), /chat formatting/)
  const sized = { ...plan, requests: 1, target_output: 6, max_output: 512 }
  const preview = await api('preview', sized)
  assert.equal(preview.target_output, 6)
  assert.equal(preview.tokens, 1024)
  assert.equal(preview.content_tokens, 512)
  await assert.rejects(api('run', { ...sized, target_output: 513 }), /Target output/)
  await assert.rejects(api('preview', { ...sized, target_output: 0 }), /Target output/)
  await assert.rejects(api('preview', { ...sized, mode: 'retention' }), /digits-only/)
  assert.equal(calls.length, 0)
  await assert.rejects(api('run', { ...plan, extra: '{"n":20}' }))
  const first = await run({ mode: 'identical', warmup: 1 })
  assert.equal(first.rows.length, 3)
  assert.equal(first.rows[0].phase, 'warmup')
  assert.equal(calls[0].url, '/v1/chat/completions')
  assert.equal(calls[0].b.model, 'fixture')
  assert.ok(!('max_tokens' in calls[0].b) && !('max_completion_tokens' in calls[0].b))
  assert.doesNotMatch(calls[0].b.messages.at(-1).content, /approximately .* tokens/)
  assert.equal(calls[0].auth, 'Bearer private-key')
  assert.deepEqual(calls[1].b.messages, calls[2].b.messages)
  const r = first.rows[1]
  assert.equal(r.status, 'ok')
  assert.equal(r.cached_tokens, 60)
  assert.equal(r.output_tokens, 4)
  assert.equal(r.reasoning_tokens, 3)
  assert.ok(Math.abs(r.cost.total - 0.00026) < 1e-9)
  assert.ok(r.ttft >= 0 && r.tpot > 0)
  assert.doesNotMatch(JSON.stringify(first), /private-key|private-text|fragment/)
  assert.equal(first.rows[1].target_output, undefined)
  const short = await run(sized)
  assert.equal(calls.at(-1).b.max_tokens, 512)
  assert.match(calls.at(-1).b.messages.at(-1).content, /approximately 6 tokens/)
  assert.equal(short.rows[0].output_tokens, 4)
  assert.equal(short.rows[0].completion_tokens, 7)
  assert.equal(short.rows[0].target_output, 6)
  assert.equal(short.rows[0].target_delta, -2)
  assert.equal(short.rows[0].target_met, false)
  assert.equal(short.rows[0].status, 'ok')
  const longer = await run({ ...sized, mode: 'static', stream: false, target_output: 3 })
  assert.equal(longer.rows[0].target_delta, 1)
  assert.equal(longer.rows[0].target_met, true)
  assert.equal(longer.preview.content_tokens, longer.rows[0].local_input)
  const missing = await run({ ...sized, model: 'no-usage' })
  assert.equal(missing.rows[0].target_met, null)
  assert.equal(missing.rows[0].target_delta, null)
  const grow = await run({ mode: 'progressive', requests: 1, turns: 3, target_output: 4 })
  assert.equal(grow.rows.length, 3)
  assert.equal(calls.at(-1).b.messages[1].content, 'Answer fragment')
  assert.match(calls.at(-1).b.messages.at(-1).content, /approximately 4 tokens/)
  assert.ok(grow.rows.every((r) => r.target_met && r.target_delta === 0))
  const generated = await run({ mode: 'generated', parts: 3, levels: [2] })
  assert.equal(generated.rows.filter((r) => r.phase === 'prepare').length, 3)
  assert.equal(calls.at(-3).b.max_tokens, defaults.part_output)
  assert.ok(!('max_tokens' in calls.at(-1).b))
  assert.match(calls.at(-1).b.messages[0].content, /Answer fragment/)
  const recall = await run({ mode: 'retention', depth: 100 })
  assert.ok(recall.rows.every((r) => r.accuracy))
  const probe = await run(long)
  assert.equal(calls.at(-1).b.max_tokens, 5120)
  assert.equal(probe.rows.length, 1)
  assert.equal(probe.rows[0].accuracy, true)
  const { explainResults, stats, groups } = await import('../ui/src/data.ts')
  assert.match(explainResults(probe, stats(probe.rows, probe.plan), groups(probe.rows, probe.plan)), /contained the passcode/)
  const capped = await run({ budget: 800, max_output: 256, levels: [3], requests: 8 })
  assert.equal(capped.state, 'limited')
  assert.equal(capped.rows.length, 1)
  const unknown = await run({ model: 'unknown', stream: false })
  assert.equal(unknown.rows[0].ttft, null)
  assert.equal(unknown.rows[0].cached_tokens, null)
  assert.equal(unknown.rows[0].cost.assumed, true)
  const ollama = await run({ base_url: base_url.slice(0, -4), provider: 'Ollama' })
  assert.ok(!('num_predict' in calls.at(-1).b.options))
  assert.equal(ollama.rows[0].decode_ms, 5)
  assert.equal(ollama.rows[0].prefill_tokens, 200)
  assert.equal(ollama.rows[0].prompt_tokens_per_second, 800)
  assert.equal(ollama.rows[0].prompt_rate_source, 'ollama')
  const retry = await run({ model: 'limited', retries: 1 })
  assert.equal(retry.rows[0].phase, 'retry')
  assert.equal(retry.rows.length, 3)
  const pressure = await run({ mode: 'pressure', documents: 2 })
  assert.equal(pressure.rows.filter((r) => r.phase === 'pressure').length, 2)
  assert.deepEqual(calls.at(-1).b.messages, calls.at(-4).b.messages)
  assert.notDeepEqual(calls.at(-1).b.messages, calls.at(-2).b.messages)
  const sweep = await run({ mode: 'sweep', lengths: [256, 1024], levels: [1, 2] })
  assert.equal(sweep.rows.length, 8)
  assert.ok(sweep.rows.every((r) => r.local_input === r.target))
  const custom = await run({
    mode: 'static',
    max_output: 256,
    prompt: 'word'.repeat(250),
    base_url: base_url + 'chat/completions/',
  })
  assert.equal(calls.at(-1).url, '/v1/chat/completions')
  assert.equal(custom.preview.content_tokens, 250)
  assert.equal(custom.preview.tokens, 1012)
  const expiry = await run({ mode: 'expiry', delay: 30, duration: 1 })
  assert.equal(expiry.rows.length, 1)
  assert.equal(expiry.detail, 'Duration reached')
  const money = await run({ requests: 4, spend: 0.0073, max_output: 256, levels: [4] })
  assert.equal(money.detail, 'Spend budget reached')
  assert.equal(money.rows.length, 1)
  const { id: tokenizer } = await api('tokenizer', {
    version: '1.0',
    pre_tokenizer: { type: 'Whitespace' },
    model: { type: 'WordLevel', vocab: { '[UNK]': 0 }, unk_token: '[UNK]' },
  })
  const estimate = await run({ model: 'estimate', tokenizer, requests: 1, save_responses: true })
  const sample = estimate.rows[0]
  assert.equal(sample.reasoning_tokens, null)
  assert.equal(sample.estimated_reasoning_tokens, 8)
  assert.equal(sample.output_tokens, 2)
  assert.equal(sample.response, 'two words')
  assert.doesNotMatch(JSON.stringify(sample), /private reasoning/)
  assert.equal(sample.cost?.reasoning ?? 0, 0)
  const local = await run({ model: 'no-usage', tokenizer, target_output: 2 })
  assert.equal(local.rows[0].output_source, 'tokenizer')
  assert.equal(local.rows[0].output_tokens, 2)
  assert.equal(local.rows[0].target_met, true)
  assert.equal(local.rows[0].local_input, 512)
  assert.equal(local.rows[0].cost, null)
  assert.equal(local.rows[0].cached_tokens, null)
  const { id } = await api('run', { ...plan, requests: 20, model: 'slow' })
  await api('control', { id, action: 'pause' })
  await delay(250)
  const paused = await api('active')
  assert.equal(paused.state, 'paused')
  assert.equal(paused.active, 0)
  await api('control', { id, action: 'resume' })
  await delay(40)
  await api('control', { id, action: 'stop' })
  assert.equal((await finish()).state, 'stopped')
  await api('preset', sized)
  url = await spawnStudio()
  const info = await api('bootstrap')
  assert.equal(info.history.length, 20)
  assert.equal((await api('report/' + estimate.id)).rows[0].estimated_reasoning_tokens, 8)
  assert.equal(info.presets[0].target_output, 6)
  assert.equal((await api('report/' + short.id)).rows[0].target_met, false)
  assert.equal(info.presets[0].redacted, true)
  assert.doesNotMatch(JSON.stringify(info), /private-text|private-key/)
  assert.equal((await api('report/' + first.id)).rows.length, 3)

  const gateway = await run({
    provider: 'MLflow',
    model: 'gateway',
    requests: 1,
    lengths: [512, 8192],
    output_field: 'max_completion_tokens',
    prompt: '',
  })
  for (const { b } of calls.slice(-2)) {
    assert.ok(!('max_tokens' in b) && !('max_completion_tokens' in b))
    assert.doesNotMatch(b.messages.at(-1).content, /approximately .* tokens/)
    assert.match(b.messages.at(-1).content, /Choose a word/)
  }
  assert.equal(gateway.rows.length, 2)
  for (const row of gateway.rows) {
    assert.equal(row.status, 'ok')
    assert.equal(row.cap, null)
    assert.equal(row.reasoning_events, 1)
    assert.equal(row.reasoning_tokens, 1499)
    assert.equal(row.estimated_reasoning_tokens, null)
    assert.ok(row.stream_metadata.usage_fields.includes('completion_tokens_details.reasoning_tokens'))
    assert.equal(row.output_tokens, 1)
    assert.equal(row.content_events, 1)
  }
  const empty = await run({ model: 'reasoning-only', requests: 1, save_text: true })
  assert.equal(empty.rows[0].error, 'reasoning_without_text')
  assert.equal(empty.rows[0].output_tokens, null)
  assert.equal(empty.rows[0].reasoning_tokens, null)
  assert.equal(empty.rows[0].ttft, null)
  assert.equal(empty.rows[0].completion_tokens, 4764)
  assert.doesNotMatch(JSON.stringify(empty), /private reasoning/)
  assert.equal(defaults.enable_thinking, null)
  assert.equal(defaults.save_responses, false)
  assert.equal(first.rows[1].response, undefined)
  assert.equal(unknown.rows[0].byte_to_text_ms, null)
  assert.ok(unknown.rows[0].ttfb >= 0)
  assert.equal(empty.rows[0].byte_to_text_ms, null)
  assert.equal(empty.rows[0].response, '')
  const capture = {
    model: 'gateway', requests: 1, enable_thinking: false, save_responses: true,
    extra: '{"chat_template_kwargs":{"another_option":42}}',
  }
  const visible = await run(capture)
  assert.deepEqual(calls.at(-1).b.chat_template_kwargs, { another_option: 42, enable_thinking: false })
  assert.equal(calls.at(-1).b.reasoning_effort, undefined)
  const saved = await api('report/' + visible.id)
  assert.equal(saved.rows[0].response, 'Answer')
  assert.equal(saved.rows[0].events_before_text, 1)
  assert.equal(saved.rows[0].byte_to_text_ms, saved.rows[0].first_ms - saved.rows[0].first_byte_ms)
  assert.doesNotMatch(JSON.stringify(saved), /private reasoning|private-text|private-key|another_option/)
  await assert.rejects(api('preview', { ...plan, ...capture, reasoning: 'low' }), /thinking switch/)
  await assert.rejects(api('preview', { ...plan, ...capture,
    extra: '{"chat_template_kwargs":{"enable_thinking":true}}' }), /thinking switch/)
  await run({ provider: 'Ollama', base_url: base_url.slice(0, -4), requests: 1, enable_thinking: true })
  assert.equal(calls.at(-1).b.think, true)
  assert.equal(calls.at(-1).b.chat_template_kwargs, undefined)
})
