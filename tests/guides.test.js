// Exercise the shipped documentation against the embedded Studio, without model traffic.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { once } = require('node:events')
const { spawn, execFile } = require('node:child_process')
const exec = require('node:util').promisify(execFile)
const bin =
  process.env.INFERBENCH_BIN ||
  path.resolve('target/debug/inferbench' + (process.platform === 'win32' ? '.exe' : ''))

test('offline guide examples and the standalone Studio bundle', { timeout: 60000 }, async (t) => {
  const cwd = fs.mkdtempSync(path.resolve('target', 'guide-'))
  const env = { ...process.env, INFERBENCH_HOME: path.join(cwd, 'agent') }
  const opts = { cwd, env, windowsHide: true }
  const read = (name) => {
    const md = fs.readFileSync(path.resolve('docs', name + '.md'), 'utf8')
    return [...md.matchAll(/```json\s+([\s\S]*?)```/g)].map((m) => JSON.parse(m[1]))
  }
  const [flow, plan] = read('sessions')
  const guides = { flow, plan, capacity: read('experiments')[0], suite: read('suite')[0] }
  for (const [name, obj] of Object.entries(guides)) {
    fs.writeFileSync(path.join(cwd, name + '.json'), JSON.stringify(obj))
  }
  async function preview(...args) {
    const result = await exec(bin, args, opts)
    return JSON.parse(result.stdout)
  }
  const capacity = await preview('experiment', '--config', 'capacity.json', '--dry-run')
  assert.equal(capacity.attempts, 420)
  const sessions = await preview(
    'experiment',
    '--config',
    'plan.json',
    '--workflow',
    'flow.json',
    '--dry-run',
  )
  assert.equal(sessions.attempts, 24)
  assert.equal(sessions.simulated_tools, 1)
  const suite = await preview('suite', '--config', 'suite.json')
  assert.equal(suite.state, 'preview')
  assert.equal(suite.cases.length, 4)
  assert.equal(suite.total.attempts, 24)
  assert.equal(suite.total.tokens, 19200)
  assert.equal(fs.existsSync(path.join(cwd, 'runs')), false)
  const child = spawn(bin, ['serve', '--port', '0', '--data-dir', 'studio'], opts)
  t.after(() => child.kill())
  const [msg] = await once(child.stdout, 'data')
  const url = String(msg).match(/http:\/\/127\.0\.0\.1:\d+\//)?.[0]
  assert.ok(url)
  const response = await fetch(url)
  assert.equal(response.status, 200)
  assert.match(await response.text(), /app\.js/)
  const script = await fetch(url + 'app.js')
  assert.equal(script.status, 200)
  assert.ok((await script.text()).includes('Live agent sessions'))
  const bootstrap = await (await fetch(url + 'api/bootstrap')).json()
  assert.ok(bootstrap.version)
  assert.equal(bootstrap.defaults.experiment.hold_trials, 0)
  assert.equal(bootstrap.defaults.no_reuse, false)
  assert.equal(bootstrap.defaults.session_header, false)
  assert.equal(bootstrap.defaults.continuous_usage, false)
  assert.equal(bootstrap.history.length, 0)
})
