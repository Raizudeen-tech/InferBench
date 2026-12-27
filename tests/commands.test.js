const { test } = require('node:test')
const { createServer } = require('node:http')
const { once } = require('node:events')
const fs = require('node:fs')
const path = require('node:path')
const { promisify } = require('node:util')
const exec = promisify(require('node:child_process').execFile)
const assert = require('node:assert/strict')
const bin =
  process.env.INFERBENCH_BIN ||
  path.resolve('target', 'debug', process.platform === 'win32' ? 'inferbench.exe' : 'inferbench')
test(
  'native experiment CLI, offline analysis, budgets and compatibility',
  { timeout: 60000 },
  async (t) => {
    const work = fs.mkdtempSync(path.resolve('target', 'native-'))
    const run = (...args) => exec(bin, args, { cwd: work, windowsHide: true })
    const calls = []
    const server = createServer(async (req, res) => {
      let s = ''
      for await (const chunk of req) s += chunk
      const body = JSON.parse(s)
      calls.push(body)
      res.write('data: {"choices":[{"delta":{"content":"A"},"logprobs":{"content":[{}]}}]}\n\n')
      setTimeout(
        () =>
          res.end(
            'data: {"choices":[{"delta":{"content":"."},"finish_reason":"stop"}],"usage":{"completion_tokens":2,"prompt_tokens":25}}\n\ndata: [DONE]\n\n',
          ),
        10,
      )
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => {
      server.closeAllConnections()
      server.close()
    })
    const plan = {
      name: 'Test',
      model: 'test',
      base_url: 'http://127.0.0.1:' + server.address().port + '/v1',
      monitor: false,
      requests: 1,
      max_output: 12,
      experiment: { trials: 2, workload_seed: 3, latency_ms: 1 },
    }
    const config = (p) => fs.writeFileSync(path.join(work, 'input.json'), JSON.stringify(p))
    config(plan)
    const args = ['experiment', '--config', 'input.json', '--dataset', 'data.jsonl']
    const record = (data) => fs.writeFileSync(path.join(work, 'data.jsonl'), JSON.stringify(data))
    record({ prompt: 'private question', expected: 'A', grading: 'mmlu', max_tokens: 10 })
    const result = await run(...args, '--dry-run')
    assert.equal(JSON.parse(result.stdout).attempts, 2)
    assert.equal(calls.length, 0)
    assert.equal(fs.existsSync(path.join(work, 'runs')), false)
    await run(...args, '--out', 'results.json', '--html', 'offline.html')
    assert.equal(calls.length, 2)
    assert.equal(calls[0].max_tokens, 10)
    assert.deepEqual(calls[0], calls[1])
    const raw = fs.readFileSync(path.join(work, 'results.json'), 'utf8')
    assert.ok(!raw.includes('private question'))
    const report = JSON.parse(raw)
    assert.equal(report.schema_version, 3)
    assert.ok(report.rows[0].connect_ms > 0)
    assert.ok(report.rows[0].sent_bytes > 0)
    assert.ok(report.rows[0].receive_ms >= 0)
    assert.ok(report.rows[0].headers_ms >= report.rows[0].connect_ms)
    assert.equal(report.rows[1].grade, 'correct')
    assert.equal(report.experiment.groups[0].request_rate.count, 2)
    const analysis = JSON.parse(
      (await run('analyze', 'results.json', '--min-successes', '2', '--max-error-pct', '0')).stdout,
    )
    assert.equal(analysis.result.summary.grades.correct, 2)
    // Re-analyze a legacy stream without per-chunk usage or derived fields.
    const old = JSON.parse(raw)
    for (const row of old.rows) {
      Object.assign(row, { first_chunk_tokens: null, tpot: null, start_ms: 10, first_ms: 60,
        last_ms: 260, end_ms: 360, output_tokens: 5, latency: 350, ttft: 50 })
      for (const key of ['content_latency_ms', 'stream_tail_ms', 'estimated_tpot_ms', 'content_output_tok_per_sec'])
        delete row[key]
    }
    fs.writeFileSync(path.join(work, 'old.json'), JSON.stringify(old))
    const replay = JSON.parse((await run('analyze', 'old.json')).stdout).result.summary
    assert.equal(replay.content_latency_ms.p50, 250)
    assert.equal(replay.stream_tail_ms.p50, 100)
    assert.equal(replay.content_output_tok_per_sec.p50, 20)
    assert.equal(replay.estimated_tpot_ms.p50, 50)
    assert.equal(replay.tpot_ms, null)
    assert.equal(replay.goodput, null)
    assert.equal(analysis.result.summary.goodput, 0)
    assert.equal(analysis.result.summary.recall_pct, null)
    await assert.rejects(
      run('analyze', 'results.json', '--min-successes', '3'),
      /Insufficient samples/,
    )
    await assert.rejects(run(...args, '--out', 'results.json'), /already exists/)
    assert.equal(fs.readFileSync(path.join(work, 'results.json'), 'utf8'), raw)
    await run('view', 'results.json', '--out', 'second.html')
    assert.ok(fs.readFileSync(path.join(work, 'second.html'), 'utf8').includes('request_rate'))
    record({
      messages: [
        {
          role: 'user',
          content: [{ type: 'image_url', image_url: { url: 'https://example.invalid/' } }],
        },
      ],
    })
    await assert.rejects(run(...args, '--dry-run'), /Invalid message history/)
    record({
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'image question' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,YWJj' } },
          ],
        },
      ],
    })
    await run(...args, '--dry-run')
    config({ ...plan, hooks: { reset_cache: true } })
    await assert.rejects(run(...args, '--dry-run'), /server controls/)
    assert.equal(calls.length, 2)
  },
)
