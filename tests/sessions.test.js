const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createServer } = require('node:http')
const { once } = require('node:events')
const fs = require('node:fs')
const path = require('node:path')
const exec = require('node:util').promisify(require('node:child_process').execFile)
const bin =
  process.env.INFERBENCH_BIN ||
  path.resolve('target/debug/inferbench' + (process.platform === 'win32' ? '.exe' : ''))

function workspace() {
  const cwd = fs.mkdtempSync(path.resolve('target', 'sessions-'))
  return {
    write: (name, value) =>
      fs.writeFileSync(
        path.join(cwd, name),
        typeof value === 'string' ? value : JSON.stringify(value),
      ),
    read: (name) => JSON.parse(fs.readFileSync(path.join(cwd, name), 'utf8')),
    run: (...args) => exec(bin, args, { cwd, windowsHide: true }),
  }
}

test('trace validation, session selection and prefix reuse bounds stay offline', async () => {
  const { run, write, read } = workspace()
  write(
    'trace.jsonl',
    Array.from({ length: 7 }, (_, i) =>
      JSON.stringify({
        timestamp: i,
        session_id: i === 0 ? 'skip' : 'chosen',
        input_length: 64,
        output_length: 12,
      }),
    ).join('\n'),
  )
  const args = [
    'trace',
    '--input',
    'trace.jsonl',
    '--prefix-pool',
    '2',
    '--prefix-block',
    '16',
    '--session',
    'chosen',
  ]
  const first = JSON.parse((await run(...args, '--check-only')).stdout)
  assert.equal(first.requests, 6)
  assert.equal(first.synthetic_words, 384)
  assert.ok(first.reusable_prefix_words >= 144)
  const altered = JSON.parse(
    (await run(...args, '--break-every', '2', '--out', 'plan.json')).stdout,
  )
  assert.ok(altered.reusable_prefix_words < first.reusable_prefix_words)
  const plan = read('plan.json')
  assert.equal(plan.base_url, '')
  assert.deepEqual(plan.traffic.schedule_ms, [0, 1, 2, 3, 4, 5])
  await assert.rejects(run(...args, '--check-only', '--break-every', '0'), /break intervals/)
})

test(
  'bounded live sessions use isolated histories and only reviewed simulated tools',
  { timeout: 60000 },
  async (t) => {
    const { run, write, read } = workspace()
    const calls = []
    const ids = []
    const sockets = new Set()
    const server = createServer(async (req, res) => {
      let raw = ''
      for await (const chunk of req) raw += chunk
      const body = JSON.parse(raw)
      ids.push(req.headers['x-inferbench-session'])
      sockets.add(req.socket)
      calls.push(body)
      const step = body.messages.at(-1).content
      const emit = (delta, finish_reason = null) =>
        res.write('data: ' + JSON.stringify({ choices: [{ delta, finish_reason }] }) + '\n\n')
      if (step === 'private-start') {
        const tool = {
          id: 'private-call',
          type: body.model === 'bad-type' ? 'other' : 'function',
          function: { name: body.model === 'invalid' ? 'unlisted' : 'lookup', arguments: '{}' },
        }
        if (!body.stream)
          return res.end(
            JSON.stringify({
              choices: [{ message: { tool_calls: [tool] }, finish_reason: 'tool_calls' }],
            }),
          )
        emit({
          tool_calls: [
            {
              ...tool,
              index: body.model === 'bad-index' ? -1 : 0,
              function: { name: tool.function.name, arguments: '{' },
            },
          ],
        })
        emit({ tool_calls: [{ index: 0, function: { arguments: '}' } }] }, 'tool_calls')
      } else {
        if (body.model === 'followup-failure') {
          res.writeHead(500)
          res.end()
          return
        }
        const content = step === 'private-check' ? 'go left' : 'done'
        if (!body.stream)
          return res.end(
            JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }] }),
          )
        emit({ content }, 'stop')
      }
      res.end('data: [DONE]\n\n')
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => {
      server.closeAllConnections()
      server.close()
    })
    const cfg = {
      model: 'fixture',
      base_url: 'http://127.0.0.1:' + server.address().port + '/v1',
      monitor: false,
      levels: [2],
      requests: 2,
      max_output: 32,
      session_header: true,
      no_reuse: true,
    }
    const flow = {
      session_interval_ms: 5,
      steps: [
        {
          prompt: 'private-start',
          tool: {
            name: 'lookup',
            description: 'private-description',
            result: 'private-result',
            next: 2,
            delay_ms: 5,
          },
        },
        {
          prompt: 'private-check',
          branches: [{ contains: 'left', next: 3 }],
          next: 4,
          think_ms: 5,
        },
        { prompt: 'private-match' },
        { prompt: 'private-default' },
      ],
    }
    const args = ['experiment', '--config', 'cfg.json', '--workflow', 'flow.json']
    write('cfg.json', cfg)
    write('flow.json', flow)
    const preview = JSON.parse((await run(...args, '--dry-run')).stdout)
    assert.equal(preview.attempts, 6)
    assert.equal(preview.max_steps_per_session, 3)
    assert.equal(preview.simulated_tools, 1)
    assert.equal(calls.length, 0)
    for (const stream of [true, false]) {
      calls.length = 0
      ids.length = 0
      sockets.clear()
      write('cfg.json', { ...cfg, stream, continuous_usage: stream })
      await run(...args, '--out', 'run-' + stream + '.json')
      const report = read('run-' + stream + '.json')
      assert.equal(calls.length, 6)
      assert.equal(sockets.size, 6)
      assert.equal(new Set(ids).size, 2)
      for (const id of new Set(ids)) {
        assert.ok(id)
        assert.equal(ids.filter((entry) => entry === id).length, 3)
      }
      assert.ok(
        calls.every((b) =>
          stream ? b.stream_options.continuous_usage_stats === true : !b.stream_options,
        ),
      )
      assert.equal(report.rows.length, 6)
      assert.equal(preview.first_reservation, report.rows[0].reserved)
      assert.equal(report.experiment.sessions.completed, 2)
      assert.equal(report.experiment.sessions.simulated_calls, 2)
      assert.equal(report.experiment.capacity[0].concurrency, null)
      assert.equal(report.plan.redacted, true)
      assert.ok(!JSON.stringify(report).includes('private-'))
      for (const session of [1, 2]) {
        const rows = report.rows.filter((row) => row.session === session)
        assert.deepEqual(
          rows.map((r) => r.workflow_step),
          [1, 2, 3],
        )
        assert.deepEqual(
          rows.map((r) => r.simulated_tool),
          [true, false, false],
        )
      }
      for (const call of calls.filter((b) => b.messages.at(-1).content === 'private-match')) {
        assert.deepEqual(
          call.messages.map((m) => m.role),
          ['user', 'assistant', 'tool', 'user', 'assistant', 'user'],
        )
        assert.equal(call.messages[2].tool_call_id, 'private-call')
        assert.equal(call.messages[2].content, 'private-result')
        assert.equal(call.messages[4].content, 'go left')
      }
      assert.equal(calls.filter((b) => b.tools).length, 2)
    }
    for (const model of ['invalid', 'bad-index', 'bad-type', 'followup-failure']) {
      calls.length = 0
      write('cfg.json', { ...cfg, model })
      await assert.rejects(run(...args, '--out', model + '.json'), /did not complete/)
      assert.equal(calls.length, model === 'followup-failure' ? 4 : 2)
      const report = read(model + '.json')
      assert.equal(report.experiment.sessions.failed, 2)
      if (model !== 'followup-failure') assert.equal(report.rows[0].error, 'invalid_workflow_tool')
    }
    calls.length = 0
    write('flow.json', { steps: [{ prompt: 'cycle', next: 1 }] })
    await assert.rejects(run(...args, '--dry-run'), /later step/)
    assert.equal(calls.length, 0)
  },
)
