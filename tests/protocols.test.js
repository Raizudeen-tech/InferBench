// All fixtures and data directories are private to this test process.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { spawn, execFile } = require('node:child_process')
const { once } = require('node:events')
const { createServer } = require('node:http')
const { promisify } = require('node:util')
const { setTimeout: delay } = require('node:timers/promises')
const fs = require('node:fs')
const path = require('node:path')
const bin =
  process.env.INFERBENCH_BIN ||
  path.resolve('target/debug/inferbench' + (process.platform === 'win32' ? '.exe' : ''))
const runCLI = (...args) => promisify(execFile)(bin, args, { windowsHide: true, timeout: 20000 })

async function fixture(t) {
  const calls = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    calls.push({ body, url: req.url, headers: req.headers })
    const event = (value) => res.write('data: ' + JSON.stringify(value) + '\n\n')
    switch (req.url) {
      case '/v1/completions':
        event({
          choices: [{ text: 'reply', finish_reason: 'stop' }],
          usage: { completion_tokens: 1 },
        })
        return res.end('data: [DONE]\n\n')
      case '/v1/responses': {
        const response = {
          status: 'completed',
          output: [{ type: 'message', content: [{ type: 'output_text', text: 'reply' }] }],
          usage: {
            input_tokens: 8,
            output_tokens: 3,
            output_tokens_details: { reasoning_tokens: 2 },
          },
        }
        if (!body.stream) return res.end(JSON.stringify(response))
        event({ type: 'response.output_text.delta', delta: 'reply' })
        if (body.model === 'truncated') return res.end()
        event({ type: 'response.completed', response })
        return res.end()
      }
      case '/v1/messages':
        event({
          type: 'message_start',
          message: { usage: { input_tokens: 7, cache_read_input_tokens: 2 } },
        })
        event({
          type: 'content_block_delta',
          delta: { type: 'thinking_delta', thinking: 'sensitive-thought' },
        })
        event({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'reply' } })
        event({
          type: 'message_delta',
          usage: { output_tokens: 4 },
          delta: { stop_reason: 'end_turn' },
        })
        event({ type: 'message_stop' })
        return res.end()
      case '/v1/generate_stream':
        event({
          token: { id: 1, text: 'reply', special: false },
          generated_text: 'reply',
          details: { generated_tokens: 1, finish_reason: 'length' },
        })
        return res.end()
      case '/v1/embeddings':
        return res.end(
          JSON.stringify({ data: [{ embedding: [0.12, 0.14] }], usage: { prompt_tokens: 5 } }),
        )
      case '/v1/rerank':
        return res.end(JSON.stringify({ results: [{ index: 0, relevance_score: 0.95 }] }))
      case '/v1/chat/completions':
        event({ choices: [{ delta: { content: 'ok' } }] })
        return res.end('data: [DONE]\n\n')
      default:
        res.writeHead(404)
        res.end()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  return { calls, base_url: 'http://127.0.0.1:' + server.address().port + '/v1' }
}

test(
  'Studio translates provider requests and validates terminal events',
  { timeout: 60000 },
  async (t) => {
    const { calls, base_url } = await fixture(t)
    const work = fs.mkdtempSync(path.resolve('target', 'protocols-'))
    const child = spawn(bin, ['serve', '--port', '0', '--data-dir', work], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'inherit'],
    })
    t.after(() => child.kill())
    const [msg] = await once(child.stdout, 'data')
    const url = String(msg).match(/http:\/\/\S+/)[0] + 'api/'
    async function api(route, body) {
      const response = await fetch(
        url + route,
        body
          ? {
              method: 'POST',
              headers: { 'X-InferBench': '1', 'Content-Type': 'application/json' },
              body: JSON.stringify(body),
            }
          : {},
      )
      if (!response.ok) throw Error(await response.text())
      return response.json()
    }
    async function measure(provider, options = {}) {
      const plan = {
        provider,
        base_url,
        model: 'fixture',
        requests: 1,
        monitor: false,
        key: 'dummy-key',
        mode: 'static',
        prompt: 'fixture',
        max_output: 17,
        save_responses: true,
        ...options,
      }
      const before = calls.length
      const preview = await api('preview', plan)
      assert.equal(calls.length, before)
      const { id } = await api('run', plan)
      for (let tries = 0; tries < 400; tries++) {
        const report = await api('active')
        if (['completed', 'failed', 'limited'].includes(report.state)) {
          assert.equal(report.id, id)
          assert.equal(calls.length, before + 1)
          assert.equal(report.rows.length, 1)
          assert.doesNotMatch(
            JSON.stringify(report),
            /dummy-key|sensitive-thought|private-document/,
          )
          const row = report.rows[0]
          const call = calls.at(-1)
          assert.equal(preview.url, new URL(call.url, base_url).toString())
          if (plan.model !== 'truncated') {
            assert.equal(row.status, 'ok', JSON.stringify(row))
            if (plan.stream !== false) {
              assert.equal(row.response, 'reply')
              assert.ok(row.ttft >= 0)
            }
          }
          return { ...call, row, preview }
        }
        await delay(25)
      }
      assert.fail('Provider test timed out')
    }
    const legacy = await measure('Completions')
    assert.equal(legacy.body.prompt, 'fixture')
    assert.equal(legacy.body.max_tokens, 17)
    assert.equal(legacy.headers.authorization, 'Bearer dummy-key')
    for (const stream of [false, true]) {
      const { body, row } = await measure('Responses', { stream })
      assert.equal(body.store, false)
      assert.equal(body.input[0].content, 'fixture')
      assert.equal(body.max_output_tokens, 17)
      assert.equal(row.response, 'reply')
      assert.equal(row.reasoning_tokens, 2)
      assert.equal(row.output_tokens, 1)
      if (!stream) assert.equal(row.ttft, null)
    }
    const broken = await measure('Responses', { model: 'truncated' })
    assert.equal(broken.row.status, 'stream_error')
    assert.equal(broken.row.error, 'missing_done')
    const claude = await measure('Anthropic', { system: 'rules' })
    assert.equal(claude.body.system, 'rules')
    assert.equal(claude.body.messages[0].role, 'user')
    assert.equal(claude.headers['x-api-key'], 'dummy-key')
    assert.equal(claude.headers.authorization, undefined)
    assert.equal(claude.row.input_tokens, 9)
    assert.equal(claude.row.output_tokens, null)
    const tgi = await measure('TGI')
    assert.equal(tgi.body.parameters.max_new_tokens, 17)
    assert.equal(tgi.row.finish_reason, 'length')
    const vector = await measure('Embeddings', { stream: false })
    assert.equal(vector.body.input, 'fixture')
    assert.equal(vector.row.response, undefined)
    assert.equal(vector.row.input_tokens, 5)
    assert.equal(vector.row.ttft, null)
    const rank = await measure('Rerank', {
      stream: false,
      extra: '{"documents":["private-document"]}',
    })
    assert.equal(rank.body.query, 'fixture')
    assert.equal(rank.body.documents[0], 'private-document')
    assert.equal(rank.row.input_estimate, rank.preview.first_reservation - 17)
    assert.ok(rank.preview.document_tokens > 0)
    assert.equal(rank.row.output_tokens, null)
  },
)

test(
  'Offline trace conversion feeds only the configured loopback target',
  { timeout: 60000 },
  async (t) => {
    const { calls, base_url } = await fixture(t)
    const work = fs.mkdtempSync(path.resolve('target', 'traces-'))
    const input = path.join(work, 'input.jsonl')
    const out = path.join(work, 'plan.json')
    const report = path.join(work, 'report.json')
    fs.writeFileSync(
      input,
      [
        {
          id: 'first',
          timestamp_ms: 20,
          duration_ms: 20,
          prompt: 'original',
          answer: 'recorded',
          max_tokens: 5,
        },
        { parent_id: 'first', think_ms: 180, prompt: 'follow up', max_tokens: 7 },
      ]
        .map((v) => JSON.stringify(v))
        .join('\n'),
    )
    await runCLI('trace', '--input', input, '--out', out, '--speed', '2')
    await assert.rejects(runCLI('trace', '--input', input, '--out', out))
    const plan = JSON.parse(fs.readFileSync(out, 'utf8'))
    assert.equal(plan.base_url, '')
    assert.equal(plan.model, '')
    assert.deepEqual(plan.traffic.schedule_ms, [0, 100])
    plan.traffic.queue_limit = 2
    fs.writeFileSync(out, JSON.stringify({ ...plan, base_url, model: 'fixture' }))
    const args = ['experiment', '--config', out, '--data-dir', work]
    await runCLI(...args, '--dry-run')
    assert.equal(calls.length, 0)
    await runCLI(...args, '--out', report)
    assert.deepEqual(
      calls.map((c) => c.body.max_tokens),
      [5, 7],
    )
    assert.deepEqual(
      calls[1].body.messages.map((m) => m.content),
      ['original', 'recorded', 'follow up'],
    )
    const data = JSON.parse(fs.readFileSync(report, 'utf8'))
    assert.equal(data.schema_version, 3)
    assert.equal(data.rows[1].scheduled_ms - data.rows[0].scheduled_ms > 99, true)
    assert.equal(data.plan.dataset.jsonl, '')
    assert.ok(data.plan.dataset.hash)
  },
)
