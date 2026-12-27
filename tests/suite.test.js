const { test } = require('node:test')
const assert = require('node:assert/strict')
const { execFile } = require('node:child_process')
const { once } = require('node:events')
const fs = require('node:fs')
const { createServer } = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { promisify } = require('node:util')

const bin =
  process.env.INFERBENCH_BIN ||
  path.resolve('target/debug/inferbench' + (process.platform === 'win32' ? '.exe' : ''))
const exec = promisify(execFile)

test('named suites preview, expand and retain reports from one approved target', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inferbench-suite-'))
  const calls = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    assert.equal(req.method, 'POST')
    assert.equal(req.url, '/v1/chat/completions')
    assert.equal(req.headers.authorization, undefined)
    const payload = JSON.parse(raw)
    calls.push(payload)
    if (payload.max_tokens === 9) {
      res.statusCode = 429
      return res.end()
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end(
      'data: {"choices":[{"delta":{"content":"one"}}]}\n\n' +
      'data: {"choices":[{"delta":{"content":" two"}}],"usage":{"prompt_tokens":48,"completion_tokens":2}}\n\n' +
      'data: [DONE]\n\n',
    )
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const base = {
    base_url: `http://127.0.0.1:${server.address().port}/v1`,
    model: 'suite-fixture',
    lengths: [48],
    levels: [1],
    requests: 1,
    max_output: 4,
  }
  const config = {
    base,
    scenarios: [
      { name: 'Single', settings: { requests: 1 } },
      { name: 'Pair', settings: { requests: 2 } },
    ],
    sweep: { mode: 'paired', axes: { lengths: [[48], [64]], max_output: [4, 8] } },
  }
  const write = (value) => fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(value))
  const run = (...args) =>
    exec(bin, ['suite', '--config', 'config.json', ...args], {
      cwd: dir,
      windowsHide: true,
      timeout: 20000,
    })
  const read = (file) => JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'))
  write(config)
  const preview = JSON.parse((await run()).stdout)
  assert.equal(preview.state, 'preview')
  assert.equal(preview.target.url, base.base_url + '/chat/completions')
  assert.deepEqual(preview.cases.map((row) => row.name), ['Single [1/2]', 'Single [2/2]', 'Pair [1/2]', 'Pair [2/2]'])
  assert.equal(preview.total.attempts, 6)
  assert.equal(preview.total.tokens, 372)
  assert.equal(calls.length, 0)
  assert.equal(fs.existsSync(path.join(dir, 'runs')), false)

  await assert.rejects(
    run('--run', '--max-attempts', '5', '--max-tokens', '372', '--out-dir', 'out'),
    /6 attempts, above the approved 5/,
  )
  await assert.rejects(
    run('--run', '--max-attempts', '6', '--max-tokens', '371', '--out-dir', 'out'),
    /372 tokens, above the approved 371/,
  )
  assert.equal(calls.length, 0)
  assert.equal(fs.existsSync(path.join(dir, 'out')), false)

  const opts = ['--run', '--max-attempts', '6', '--max-tokens', '372', '--out-dir', 'out']
  const complete = JSON.parse((await run(...opts)).stdout)
  assert.deepEqual(complete, read('out/suite.json'))
  assert.equal(complete.state, 'completed')
  assert.equal(complete.remaining, 0)
  assert.deepEqual(calls.map((body) => body.max_tokens), [4, 8, 4, 4, 8, 8])
  assert.ok(calls.every((body) => body.model === base.model))
  assert.equal(new Set(complete.results.map((result) => result.id)).size, 4)
  for (const result of complete.results) {
    assert.equal(result.history_saved, true)
    assert.ok(result.summary.successful > 0)
    const report = read(path.join('out', result.report))
    assert.equal(report.id, result.id)
    assert.equal(report.plan.name, result.name)
  }
  assert.equal(fs.existsSync(path.join(dir, 'runs', 'studio.sqlite3')), true)
  await assert.rejects(run(...opts), /Create a new output directory/)
  assert.equal(calls.length, 6)

  write({ base, sweep: { ...config.sweep, mode: 'cartesian' } })
  const cartesian = JSON.parse((await run()).stdout)
  assert.deepEqual(
    cartesian.cases.map((row) => [row.settings.lengths[0], row.settings.max_output]),
    [[48, 4], [48, 8], [64, 4], [64, 8]],
  )
  for (const [partial, error] of [
    [{ base: { ...base, key: 'fixture-secret' } }, /omit credentials/],
    [{ base: { ...base, monitor: true } }, /disable sensors/],
    [{ base: { ...base, hooks: { reset_cache: true } } }, /disable server controls/],
    [{ base: { ...base, routes: [{ base_url: base.base_url, model: 'other' }] } }, /one target/],
    [{ scenarios: [{ name: 'Other', settings: { model: 'other' } }] }, /Unsupported scenario setting/],
    [{ sweep: { mode: 'paired', axes: { levels: [[1]], max_output: [4, 8] } } }, /equal lengths/],
  ]) {
    write({ base, ...partial })
    await assert.rejects(run(), error)
  }
  assert.equal(calls.length, 6)

  write({
    base,
    scenarios: [
      { name: 'Rate limited', settings: { max_output: 9 } },
      { name: 'Skipped', settings: { max_output: 10 } },
    ],
  })
  await assert.rejects(
    run('--run', '--max-attempts', '2', '--max-tokens', '115', '--out-dir', 'stopped'),
    /Suite incomplete/,
  )
  const stopped = read('stopped/suite.json')
  assert.equal(stopped.state, 'incomplete')
  assert.equal(stopped.remaining, 1)
  assert.equal(stopped.results[0].state, 'failed')
  assert.equal(calls.length, 7)
})
