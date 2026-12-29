const { test } = require('node:test')
const { createServer } = require('node:http')
const { once } = require('node:events')
const fs = require('node:fs')
const path = require('node:path')
const exec = require('node:util').promisify(require('node:child_process').execFile)
const assert = require('node:assert/strict')
const bin = process.env.INFERBENCH_BIN ||
  path.resolve('target', 'debug', process.platform === 'win32' ? 'inferbench.exe' : 'inferbench')

test('workers split labeled data, grade locally and reject incomplete or mixed reports', async t => {
  const cwd = fs.mkdtempSync(path.resolve('target', 'workers-'))
  const run = (...args) => exec(bin, args, { cwd, windowsHide: true })
  const save = (name, data) => fs.writeFileSync(path.join(cwd, name), data)
  const read = name => JSON.parse(fs.readFileSync(path.join(cwd, name), 'utf8'))
  const prompts = []
  const replies = { alpha: 'YES, correct', beta: '{"b":1,"a":2}', gamma: 'invalid', delta: 'wrong' }
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const question = JSON.parse(raw).messages[0].content
    prompts.push(question)
    assert.doesNotMatch(raw, /expected|grading|private reference/)
    if (question === 'epsilon') return res.writeHead(429).end()
    res.end(JSON.stringify({ choices: [{ message: { content: replies[question] ?? 'ok' }, finish_reason: 'stop' }] }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const plan = { model: 'exam', base_url: 'http://127.0.0.1:' + server.address().port + '/v1',
    stream: false, levels: [3], requests: 5, max_output: 64, monitor: false }
  save('plan.json', JSON.stringify(plan))
  const common = ['experiment', '--config', 'plan.json', '--dataset', 'questions.jsonl', '--quality']
  save('questions.jsonl', '{"prompt":"no label"}')
  await assert.rejects(run(...common, '--dry-run'), /Missing expected/)
  save('questions.jsonl', '{"prompt":"bad label","expected":"E","grading":"mmlu"}')
  await assert.rejects(run(...common, '--dry-run'), /Invalid reference/)
  const rows = [
    ['alpha','yes','contains'], ['beta','{"a":2,"b":1}','json'], ['gamma','A','mmlu'],
    ['delta','private reference','exact'], ['epsilon','42','aime'],
  ]
  save('questions.jsonl', rows.map(([prompt,expected,grading]) => JSON.stringify({prompt,expected,grading})).join('\n'))
  const args = i => [...common, '--workers', '2', '--worker', String(i), '--run-id', 'batch', '--data-dir', 'local'+i]
  await assert.rejects(run(...args(3), '--dry-run'), /valid worker/)
  const preview = await Promise.all([1,2].map(async i => JSON.parse((await run(...args(i), '--dry-run')).stdout)))
  assert.deepEqual(preview.map(p => p.attempts), [3,2])
  assert.equal(preview[0].distributed.batch.plan_sha256, preview[1].distributed.batch.plan_sha256)
  assert.deepEqual(prompts, [])
  await Promise.all([1,2].map(i => run(...args(i), '--out', i+'.json')))
  assert.deepEqual(prompts.sort(), rows.map(r => r[0]).sort())
  assert.deepEqual([1,2].map(i => read(i+'.json').plan.levels), [[2],[1]])
  assert.doesNotMatch(JSON.stringify(read('2.json')), /private reference|"delta"/)
  const result = JSON.parse((await run('collect','2.json','1.json','--out','summary.json')).stdout)
  assert.deepEqual(result, read('summary.json'))
  assert.equal(result.graded,5)
  assert.equal(result.graded_accuracy_pct,40)
  assert.equal(result.failed,1)
  assert.equal(result.latency_ms.count,4)
  assert.equal(result.requests_per_second,null)
  assert.equal(JSON.parse((await run('analyze','2.json')).stdout).result.summary.graded_accuracy_pct,50)
  await run('analyze', '2.json', '--min-accuracy-pct', '50')
  await assert.rejects(run('analyze', '2.json', '--min-accuracy-pct', '51'), /Accuracy below/)
  await assert.rejects(run('collect','1.json','1.json'), /Duplicate worker/)
  const second = read('2.json')
  second.distributed.batch.id = 'different'
  save('mixed.json', JSON.stringify(second))
  await assert.rejects(run('collect','1.json','mixed.json'), /mismatched/)
  second.distributed.batch.id = 'batch'
  second.rows.pop()
  save('partial.json', JSON.stringify(second))
  await assert.rejects(run('collect','1.json','partial.json'), /did not complete/)
  prompts.length = 0
  await Promise.all([1,2].map(i => run(...args(i).filter(x => !['--dataset','questions.jsonl','--quality'].includes(x)), '--out', 'generated'+i+'.json')))
  assert.equal(new Set(prompts).size, 5)
})
