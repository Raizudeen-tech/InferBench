// All fixtures and data directories are private to this test process.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const { randomBytes } = require('node:crypto')
const { once } = require('node:events')
const { createServer } = require('node:http')
const { createInterface } = require('node:readline')
const { setTimeout: delay } = require('node:timers/promises')
const fs = require('node:fs')
const path = require('node:path')

const bin =
  process.env.INFERBENCH_BIN ||
  path.resolve('target/debug/inferbench' + (process.platform === 'win32' ? '.exe' : ''))

function deferred() {
  let resolve
  const promise = new Promise((res) => {
    resolve = res
  })
  return { promise, resolve }
}

function walkFiles(dir) {
  const files = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) files.push(...walkFiles(full))
    else if (entry.isFile()) files.push(full)
  }
  return files
}

function closeCloseable(close) {
  return new Promise((resolve) => close(() => resolve()))
}

test(
  'InferBench gateway enforces policy, streams, fails over and isolates secrets',
  { timeout: 30000 },
  async (t) => {
    const adminToken = randomBytes(24).toString('hex')
    const viewerToken = randomBytes(24).toString('hex')
    const upstreamKey1 = 'UPSTREAM_SECRET_ALPHA_9f3a71c2'
    const upstreamKey2 = 'UPSTREAM_SECRET_BETA_4e8b20d6'
    const promptSentinel = 'PRIVATE_PROMPT_SENTINEL_82c1'
    const responseSentinel = 'PRIVATE_RESPONSE_SENTINEL_47d9'
    const embedSentinel = 'PRIVATE_EMBED_SENTINEL_55e2'
    const errorSentinel = 'PRIVATE_ERROR_SENTINEL_61a4'
    const headerSentinel = 'PRIVATE_HEADER_SENTINEL_33b8'
    const issuedKeys = []

    fs.mkdirSync(path.resolve('target'), { recursive: true })
    const work = fs.mkdtempSync(path.resolve('target', 'gateway-'))

    const calls = []
    const failoverState = { count: 0, models: [], auths: [] }
    const noFailoverState = { count: 0, models: [] }
    let fragGate = deferred()
    let fragGateReleased = false
    let holdStream = { release: deferred(), closed: deferred(), wasClosed: false }
    let child = null
    let rl = null

    function sendJson(res, status, body, headers = {}) {
      res.writeHead(status, { 'Content-Type': 'application/json', ...headers })
      res.end(JSON.stringify(body))
    }

    function makeChatJson(model, content, usage) {
      return {
        id: 'chatcmpl-fixture-' + model,
        object: 'chat.completion',
        created: 1700000000,
        model,
        system_fingerprint: 'fp_fixture_123',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content },
            finish_reason: 'stop',
          },
        ],
        usage,
      }
    }

    function makeHandler(fixtureName) {
      return async (req, res) => {
        let raw = ''
        for await (const chunk of req) raw += chunk
        const body = raw ? JSON.parse(raw) : {}
        const entry = {
          fixture: fixtureName,
          url: req.url,
          method: req.method,
          headers: req.headers,
          body,
        }
        calls.push(entry)

        if (req.url === '/v1/responses') {
          return sendJson(res, 200, {
            object: 'response',
            id: 'resp_test',
            model: body.model,
            status: body.input === 'pending' ? 'in_progress' : 'completed',
            output: [
              {
                type: 'message',
                role: 'assistant',
                content: [{ type: 'output_text', text: responseSentinel }],
              },
            ],
            usage: { input_tokens: 10, output_tokens: 2 },
          })
        }
        if (body.model === 'draft' || body.model === 'reviewer') {
          const text = body.messages.at(-1).content
          const usage = { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 }
          if (body.model === 'draft') {
            const answer =
              body.messages.length > 1 ? 'Approved revision' : 'Unreviewed private draft'
            return sendJson(res, 200, makeChatJson(body.model, answer, usage))
          }
          const { draft, transcript } = JSON.parse(text)
          const mode = transcript[0].content
          if (mode === 'unavailable') {
            return sendJson(res, 422, { error: { message: errorSentinel } })
          }
          const approved = mode !== 'deny' && draft === 'Approved revision'
          const verdict =
            mode === 'malformed'
              ? '[true,""]'
              : JSON.stringify({
                  approved,
                  feedback: approved ? '' : 'Correct the unsupported claim.',
                })
          return sendJson(res, 200, makeChatJson(body.model, verdict, usage))
        }
        if (body.model === 'cut-short') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' })
          if (body.messages[0].content === 'cancelled') {
            return res.end(
              'data: {"choices":[{"finish_reason":"cancelled"}],"usage":{"prompt_tokens":1,"completion_tokens":1}}\n\n',
            )
          }
          if (body.messages[0].content === 'early') {
            return res.end(
              'data: {"choices":[],"usage":{"prompt_tokens":1,"completion_tokens":1}}\n\ndata: {"choices":[{"delta":{"content":"more output"}}]}\n\ndata: [DONE]\n\n',
            )
          }
          return res.end(
            'data: {"choices":[{"delta":{"content":"partial"}}],"usage":{"prompt_tokens":1,"completion_tokens":2}}\n\n',
          )
        }
        if (req.url === '/v1/embeddings') {
          return sendJson(res, 200, {
            object: 'list',
            data: [{ object: 'embedding', index: 0, embedding: [0.1, 0.2, 0.3] }],
            model: body.model,
            usage: { prompt_tokens: 2000, total_tokens: 2000 },
          })
        }

        if (req.url !== '/v1/chat/completions') {
          return sendJson(res, 404, { error: { message: errorSentinel } })
        }

        if (body.model === 'rate-limited') {
          return sendJson(
            res,
            429,
            { error: { message: errorSentinel, type: 'rate_limit_error' } },
            { 'Retry-After': '7' },
          )
        }

        if (body.model === 'failover-a' || body.model === 'failover-b') {
          const attempt = ++failoverState.count
          failoverState.models.push(body.model)
          failoverState.auths.push({ model: body.model, auth: req.headers.authorization })
          if (attempt === 1) {
            return sendJson(res, 503, { error: { message: errorSentinel } })
          }
          return sendJson(
            res,
            200,
            makeChatJson(body.model, responseSentinel, {
              prompt_tokens: 100,
              completion_tokens: 10,
              total_tokens: 110,
            }),
          )
        }

        if (body.model === 'no-failover-a' || body.model === 'no-failover-b') {
          const attempt = ++noFailoverState.count
          noFailoverState.models.push(body.model)
          if (attempt === 1) {
            return sendJson(res, 503, { error: { message: errorSentinel } })
          }
          return sendJson(
            res,
            200,
            makeChatJson(body.model, responseSentinel, {
              prompt_tokens: 100,
              completion_tokens: 10,
              total_tokens: 110,
            }),
          )
        }

        if (body.model === 'bench-primary' || body.model === 'bench-secondary') {
          return sendJson(
            res,
            200,
            makeChatJson(body.model, responseSentinel, {
              prompt_tokens: 100,
              completion_tokens: 10,
              total_tokens: 110,
            }),
          )
        }

        if (body.model === 'route-cap-model') {
          return sendJson(
            res,
            200,
            makeChatJson(body.model, responseSentinel, {
              prompt_tokens: 900,
              completion_tokens: 120,
              total_tokens: 1020,
            }),
          )
        }

        const content = String(body.messages?.[body.messages.length - 1]?.content ?? '')

        if (body.stream && content.includes('HOLD_STREAM')) {
          const currentHold = holdStream
          res.once('close', () => {
            if (!res.writableEnded) {
              currentHold.wasClosed = true
              currentHold.closed.resolve()
            }
          })
          res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
          res.flushHeaders()
          res.write(
            'data: {"id":"hold-1","choices":[{"index":0,"delta":{"content":"holding"}}]}\n\n',
          )
          await currentHold.release.promise
          if (!currentHold.wasClosed && !res.writableEnded) {
            res.end('data: [DONE]\n\n')
          }
          return
        }

        if (body.stream && content.includes('FRAG_STREAM')) {
          const gate = fragGate
          await delay(25)
          res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
          res.flushHeaders()
          const firstEvent = Buffer.from(
            'data: ' +
              JSON.stringify({
                id: 'frag-1',
                choices: [{ index: 0, delta: { content: 'first-frag 😀' } }],
              }) +
              '\n\n',
          )
          const emojiStart = firstEvent.indexOf(Buffer.from('😀'))
          res.write(firstEvent.subarray(0, emojiStart + 1))
          await delay(10)
          res.write(firstEvent.subarray(emojiStart + 1))
          await gate.promise
          res.write(
            'data: ' +
              JSON.stringify({
                id: 'frag-1',
                choices: [
                  {
                    index: 0,
                    delta: { content: ' second-frag ' + responseSentinel },
                    finish_reason: 'stop',
                  },
                ],
              }) +
              '\n\n',
          )
          res.write(
            'data: ' +
              JSON.stringify({
                id: 'frag-1',
                choices: [],
                usage: { prompt_tokens: 400, completion_tokens: 100, total_tokens: 500 },
              }) +
              '\n\n',
          )
          return res.end('data: [DONE]\n\n')
        }

        if (content.includes('QUOTA_HEAVY')) {
          return sendJson(
            res,
            200,
            makeChatJson(body.model, responseSentinel, {
              prompt_tokens: 900,
              completion_tokens: 120,
              total_tokens: 1020,
            }),
          )
        }

        return sendJson(
          res,
          200,
          makeChatJson(body.model, responseSentinel, {
            prompt_tokens: 1000,
            completion_tokens: 20,
            total_tokens: 1020,
          }),
        )
      }
    }

    const fixture1 = createServer(makeHandler('f1'))
    const fixture2 = createServer(makeHandler('f2'))
    fixture1.listen(0, '127.0.0.1')
    fixture2.listen(0, '127.0.0.1')
    await Promise.all([once(fixture1, 'listening'), once(fixture2, 'listening')])
    const fixture1Url = 'http://127.0.0.1:' + fixture1.address().port + '/v1'
    const fixture2Url = 'http://127.0.0.1:' + fixture2.address().port + '/v1'

    t.after(async () => {
      fragGate.resolve()
      holdStream.release.resolve()
      if (rl) rl.close()
      if (child && child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit')
        child.kill()
        await Promise.race([exited, delay(3000)])
      }
      fixture1.closeAllConnections()
      fixture2.closeAllConnections()
      await Promise.all([
        closeCloseable((cb) => fixture1.close(cb)),
        closeCloseable((cb) => fixture2.close(cb)),
      ])
      fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    })

    child = spawn(
      bin,
      ['gateway', 'serve', '--port', '0', '--admin-port', '0', '--data-dir', work],
      {
        env: {
          ...process.env,
          INFERBENCH_GATEWAY_ADMIN: adminToken,
          INFERBENCH_GATEWAY_VIEWER: viewerToken,
          INFERBENCH_UPSTREAM_KEY: upstreamKey1,
          INFERBENCH_UPSTREAM_KEY_2: upstreamKey2,
        },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'inherit'],
      },
    )

    rl = createInterface({ input: child.stdout })
    const banner = await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('gateway did not print startup banner')),
        10000,
      )
      const onExit = (code, signal) => {
        clearTimeout(timer)
        reject(new Error(`gateway exited early (code=${code}, signal=${signal})`))
      }
      child.once('exit', onExit)
      rl.once('line', (line) => {
        clearTimeout(timer)
        child.off('exit', onExit)
        resolve(line)
      })
    })
    rl.close()
    rl = null
    child.stdout.resume()

    const bannerMatch = banner.match(
      /^InferBench gateway (http:\/\/127\.0\.0\.1:\d+\/v1) admin (http:\/\/127\.0\.0\.1:\d+\/)$/,
    )
    assert.ok(bannerMatch, 'unexpected gateway banner: ' + banner)
    const [, baseUrl, adminUrl] = bannerMatch
    const inferOrigin = new URL(baseUrl).origin
    assert.notEqual(new URL(baseUrl).port, new URL(adminUrl).port)

    async function adminRaw(body, token = adminToken) {
      const headers = { 'Content-Type': 'application/json' }
      if (token !== null) headers.Authorization = 'Bearer ' + token
      return fetch(adminUrl + 'admin', { method: 'POST', headers, body: JSON.stringify(body) })
    }

    async function admin(body) {
      const res = await adminRaw(body)
      const text = await res.text()
      assert.ok(res.ok, `admin ${body.op} failed (${res.status}): ${text}`)
      return text ? JSON.parse(text) : {}
    }

    async function status() {
      const data = await admin({ op: 'status' })
      assert.ok(Array.isArray(data.events), 'status.events must be an array')
      assert.equal(typeof data.summary?.requests, 'number')
      assert.equal(typeof data.summary?.rejected, 'number')
      assert.ok(data.clients && typeof data.clients === 'object')
      assert.ok(data.routes && typeof data.routes === 'object')
      return data
    }

    async function waitForNewEvents(seenIds, count, predicate = () => true) {
      const deadline = Date.now() + 2000
      while (true) {
        const snap = await status()
        const fresh = snap.events.filter((e) => !seenIds.has(e.id) && predicate(e))
        if (fresh.length >= count || Date.now() >= deadline) return { snap, fresh }
        await delay(25)
      }
    }

    async function createRoute(route) {
      await admin({
        op: 'route',
        route: {
          enabled: true,
          protocol: 'chat',
          failover: false,
          timeout_ms: 5000,
          input_price: 1,
          output_price: 2,
          context_tokens: 4096,
          limits: {},
          ...route,
        },
      })
    }

    async function createClient(client) {
      const res = await admin({
        op: 'client',
        client: {
          user: 'dev',
          limits: { rpm: 60, burst: 5, concurrency: 4, max_output: 128 },
          ...client,
        },
      })
      assert.equal(typeof res.key, 'string')
      assert.ok(res.key.length > 0)
      issuedKeys.push(res.key)
      return res.key
    }

    async function infer(routePath, key, body, extraHeaders = {}, signal) {
      const headers = { ...extraHeaders }
      if (key !== null) headers.Authorization = 'Bearer ' + key
      if (body !== undefined) headers['Content-Type'] = 'application/json'
      return fetch(baseUrl + routePath, {
        method: body === undefined ? 'GET' : 'POST',
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
      })
    }

    function callsFor(model) {
      return calls.filter((c) => c.body?.model === model)
    }

    await createRoute({
      alias: 'chat-fast',
      targets: [
        { base_url: fixture1Url, model: 'foo', key_env: 'INFERBENCH_UPSTREAM_KEY', weight: 1 },
      ],
    })
    await createRoute({
      alias: 'chat-private',
      targets: [
        {
          base_url: fixture1Url,
          model: 'private-model',
          key_env: 'INFERBENCH_UPSTREAM_KEY',
          weight: 1,
        },
      ],
    })
    await createRoute({
      alias: 'chat-disabled',
      enabled: false,
      targets: [
        {
          base_url: fixture1Url,
          model: 'disabled-model',
          key_env: 'INFERBENCH_UPSTREAM_KEY',
          weight: 1,
        },
      ],
    })
    await createRoute({
      alias: 'chat-429',
      targets: [
        {
          base_url: fixture1Url,
          model: 'rate-limited',
          key_env: 'INFERBENCH_UPSTREAM_KEY',
          weight: 1,
        },
      ],
    })
    await createRoute({
      alias: 'chat-failover',
      failover: true,
      targets: [
        {
          base_url: fixture1Url,
          model: 'failover-a',
          key_env: 'INFERBENCH_UPSTREAM_KEY',
          weight: 1,
        },
        {
          base_url: fixture2Url,
          model: 'failover-b',
          key_env: 'INFERBENCH_UPSTREAM_KEY_2',
          weight: 1,
        },
      ],
    })
    await createRoute({
      alias: 'chat-no-failover',
      failover: false,
      targets: [
        {
          base_url: fixture1Url,
          model: 'no-failover-a',
          key_env: 'INFERBENCH_UPSTREAM_KEY',
          weight: 1,
        },
        {
          base_url: fixture2Url,
          model: 'no-failover-b',
          key_env: 'INFERBENCH_UPSTREAM_KEY_2',
          weight: 1,
        },
      ],
    })
    await createRoute({
      alias: 'chat-bench',
      failover: true,
      targets: [
        {
          base_url: fixture1Url,
          model: 'bench-primary',
          key_env: 'INFERBENCH_UPSTREAM_KEY',
          weight: 1,
        },
        {
          base_url: fixture2Url,
          model: 'bench-secondary',
          key_env: 'INFERBENCH_UPSTREAM_KEY_2',
          weight: 1,
        },
      ],
    })
    await createRoute({
      alias: 'embed-small',
      protocol: 'embeddings',
      input_price: 0.5,
      output_price: 0,
      context_tokens: 8192,
      targets: [
        {
          base_url: fixture1Url,
          model: 'embed-model',
          key_env: 'INFERBENCH_UPSTREAM_KEY',
          weight: 1,
        },
      ],
    })
    await createRoute({
      alias: 'chat-route-cap',
      limits: { daily_tokens: 4224 },
      targets: [
        {
          base_url: fixture1Url,
          model: 'route-cap-model',
          key_env: 'INFERBENCH_UPSTREAM_KEY',
          weight: 1,
        },
      ],
    })

    const appKey = await createClient({ name: 'app', routes: ['chat-fast'] })
    const disabledKey = await createClient({ name: 'disabled-client', routes: ['chat-disabled'] })
    const capKey = await createClient({
      name: 'cap-client',
      routes: ['chat-fast'],
      limits: { rpm: 60, burst: 10, concurrency: 4, max_output: 128 },
    })
    const streamKey = await createClient({ name: 'stream-client', routes: ['chat-fast'] })
    const cancelKey = await createClient({
      name: 'cancel-client',
      routes: ['chat-fast'],
      limits: { rpm: 600, burst: 30, concurrency: 1, max_output: 128 },
    })
    const throttleKey = await createClient({
      name: 'throttle-client',
      routes: ['chat-fast'],
      limits: { rpm: 60, burst: 2, concurrency: 4, max_output: 128 },
    })
    const upstreamErrKey = await createClient({
      name: 'upstream-err-client',
      routes: ['chat-429', 'chat-failover', 'chat-no-failover'],
      limits: { rpm: 120, burst: 20, concurrency: 4, max_output: 128 },
    })
    const embedKey = await createClient({
      name: 'embed-client',
      routes: ['embed-small', 'chat-fast'],
      limits: { rpm: 60, burst: 10, concurrency: 4, max_output: 128 },
    })
    const quotaKey = await createClient({
      name: 'quota-client',
      routes: ['chat-fast'],
      limits: { rpm: 60, burst: 10, concurrency: 4, max_output: 128, daily_tokens: 4224 },
    })
    const routeCapKeyA = await createClient({
      name: 'route-cap-a',
      routes: ['chat-route-cap'],
      limits: { rpm: 60, burst: 10, concurrency: 4, max_output: 128 },
    })
    const routeCapKeyB = await createClient({
      name: 'route-cap-b',
      routes: ['chat-route-cap'],
      limits: { rpm: 60, burst: 10, concurrency: 4, max_output: 128 },
    })

    await t.test(
      'Studio protects the management bridge and respects viewer permissions',
      async (t) => {
        const studio = spawn(
          bin,
          ['serve', '--port', '0', '--data-dir', path.join(work, 'studio')],
          {
            env: { ...process.env, INFERBENCH_HOME: path.join(work, 'home') },
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'inherit'],
          },
        )
        t.after(async () => {
          if (studio.exitCode === null && studio.signalCode === null) {
            const closed = once(studio, 'exit')
            studio.kill()
            await closed
          }
        })
        const lines = createInterface({ input: studio.stdout })
        const [line] = await once(lines, 'line')
        lines.close()
        const url = line.match(/http:\/\/127\.0\.0\.1:\d+/)[0]
        const port = Number(new URL(adminUrl).port)
        const relay = (token, payload, write = true) =>
          fetch(url + '/api/gateway', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(write ? { 'X-InferBench': '1' } : {}),
            },
            body: JSON.stringify({ port, admin: token, op: 'status', ...payload }),
          })
        assert.equal((await relay(adminToken, {}, false)).status, 403)
        assert.equal((await relay(adminToken, { port: 0 })).status, 400)
        assert.equal((await relay(appKey)).status, 401)
        const readOnly = await (await relay(viewerToken)).json()
        assert.equal(readOnly.readonly, true)
        assert.ok(readOnly.routes.every((r) => r.targets.length === 0))
        assert.equal((await relay(viewerToken, { op: 'rotate', name: 'app' })).status, 403)
        const authorized = await (await relay(adminToken)).json()
        assert.equal(authorized.base_url, baseUrl)
        assert.equal(authorized.readonly, false)
        assert.ok(authorized.routes.some((r) => r.alias === 'chat-fast' && r.targets.length > 0))
      },
    )

    await t.test('invalid auth and no management on inference port', async () => {
      const callsBefore = calls.length
      const missingAuth = await infer('/models', null)
      assert.equal(missingAuth.status, 401)
      await missingAuth.text()

      const wrongKey = await infer('/models', 'invalid-client-key')
      assert.equal(wrongKey.status, 401)
      await wrongKey.text()

      const wrongScheme = await infer(
        '/chat/completions',
        null,
        { model: 'chat-fast', messages: [{ role: 'user', content: 'hi' }] },
        {
          Authorization: 'Basic Zm9vOmJhcg==',
        },
      )
      assert.equal(wrongScheme.status, 401)
      await wrongScheme.text()

      const inferAdminPost = await fetch(inferOrigin + '/admin', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + adminToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ op: 'status' }),
      })
      assert.equal(inferAdminPost.status, 404)
      await inferAdminPost.text()

      const inferAdminGet = await fetch(inferOrigin + '/admin', {
        headers: { Authorization: 'Bearer ' + adminToken },
      })
      assert.equal(inferAdminGet.status, 404)
      await inferAdminGet.text()

      for (const badToken of [null, appKey, 'wrong-admin-token']) {
        const adminRes = await adminRaw({ op: 'status' }, badToken)
        assert.equal(adminRes.status, 401)
        await adminRes.text()
      }

      assert.equal(calls.length, callsBefore)
    })

    await t.test(
      'route allowlist filters models and rejects disallowed or disabled routes',
      async () => {
        const modelsRes = await infer('/models', appKey)
        assert.equal(modelsRes.status, 200)
        const models = (await modelsRes.json()).data.map((m) => m.id)
        assert.deepEqual(models, ['chat-fast'])

        const before = await status()
        const seen = new Set(before.events.map((e) => e.id))

        const deniedRes = await infer('/chat/completions', appKey, {
          model: 'chat-private',
          messages: [{ role: 'user', content: promptSentinel }],
        })
        assert.equal(deniedRes.status, 403)
        await deniedRes.text()
        assert.equal(callsFor('private-model').length, 0)

        const { snap, fresh } = await waitForNewEvents(
          seen,
          1,
          (e) => e.client === 'app' && e.route === 'chat-private',
        )
        assert.equal(snap.summary.rejected, before.summary.rejected + 1)
        assert.equal(fresh.length, 1)
        assert.equal(fresh[0].client, 'app')
        assert.equal(fresh[0].route, 'chat-private')
        assert.equal(fresh[0].status, 403)
        assert.equal(fresh[0].upstream_status ?? null, null)
        assert.ok(fresh[0].reason)

        const disabledModelsRes = await infer('/models', disabledKey)
        assert.equal(disabledModelsRes.status, 200)
        assert.deepEqual((await disabledModelsRes.json()).data, [])

        const disabledRes = await infer('/chat/completions', disabledKey, {
          model: 'chat-disabled',
          messages: [{ role: 'user', content: promptSentinel }],
        })
        assert.ok(disabledRes.status >= 400 && disabledRes.status < 500)
        await disabledRes.text()
        assert.equal(callsFor('disabled-model').length, 0)
      },
    )

    await t.test('header isolation replaces credentials and strips client headers', async () => {
      const beforeCalls = callsFor('foo').length
      const res = await infer(
        '/chat/completions',
        appKey,
        {
          model: 'chat-fast',
          messages: [{ role: 'user', content: promptSentinel }],
          stream: false,
        },
        {
          'X-Client-Secret': headerSentinel,
          'X-Api-Key': headerSentinel,
          Cookie: 'session=' + headerSentinel,
          'Proxy-Authorization': 'Basic ' + headerSentinel,
          'X-Forwarded-For': '203.0.113.9',
        },
      )
      assert.equal(res.status, 200)
      await res.json()

      assert.equal(callsFor('foo').length, beforeCalls + 1)
      const call = callsFor('foo').at(-1)
      assert.equal(call.url, '/v1/chat/completions')
      assert.equal(call.body.model, 'foo')
      assert.equal(call.headers.authorization, 'Bearer ' + upstreamKey1)
      assert.equal(call.headers['x-client-secret'], undefined)
      assert.equal(call.headers['x-api-key'], undefined)
      assert.equal(call.headers.cookie, undefined)
      assert.equal(call.headers['proxy-authorization'], undefined)
      assert.equal(call.headers['x-forwarded-for'], undefined)
    })

    await t.test('provider response JSON and actual usage metrics', async () => {
      const before = await status()
      const seen = new Set(before.events.map((e) => e.id))

      const res = await infer('/chat/completions', appKey, {
        model: 'chat-fast',
        max_tokens: 100,
        messages: [{ role: 'user', content: promptSentinel }],
        stream: false,
      })
      assert.equal(res.status, 200)
      assert.match(res.headers.get('content-type') || '', /application\/json/)
      const body = await res.json()
      assert.equal(body.id, 'chatcmpl-fixture-foo')
      assert.equal(body.object, 'chat.completion')
      assert.equal(body.system_fingerprint, 'fp_fixture_123')
      assert.equal(body.choices[0].message.content, responseSentinel)
      assert.deepEqual(body.usage, {
        prompt_tokens: 1000,
        completion_tokens: 20,
        total_tokens: 1020,
      })

      const { snap, fresh } = await waitForNewEvents(
        seen,
        1,
        (e) => e.client === 'app' && e.route === 'chat-fast',
      )
      assert.equal(snap.summary.requests, before.summary.requests + 1)
      assert.equal(fresh.length, 1)
      const ev = fresh[0]
      assert.equal(ev.client, 'app')
      assert.equal(ev.route, 'chat-fast')
      assert.equal(ev.status, 200)
      assert.equal(ev.input_tokens, 1000)
      assert.equal(ev.output_tokens, 20)
      assert.ok(Math.abs(ev.cost_usd - 0.00104) < 1e-9, `unexpected cost_usd: ${ev.cost_usd}`)
      assert.notEqual(ev.source, 'benchmark')
    })

    await t.test('output cap is enforced when omitted and explicit', async () => {
      const omittedRes = await infer('/chat/completions', capKey, {
        model: 'chat-fast',
        messages: [{ role: 'user', content: 'cap omitted' }],
        stream: false,
      })
      assert.equal(omittedRes.status, 200)
      await omittedRes.json()
      const omittedBody = callsFor('foo').at(-1).body
      assert.ok(omittedBody.max_tokens === 128 || omittedBody.max_completion_tokens === 128)
      assert.ok(omittedBody.max_tokens === undefined || omittedBody.max_tokens <= 128)
      assert.ok(
        omittedBody.max_completion_tokens === undefined || omittedBody.max_completion_tokens <= 128,
      )

      const underRes = await infer('/chat/completions', capKey, {
        model: 'chat-fast',
        max_tokens: 32,
        messages: [{ role: 'user', content: 'cap under' }],
        stream: false,
      })
      assert.equal(underRes.status, 200)
      await underRes.json()
      assert.equal(callsFor('foo').at(-1).body.max_tokens, 32)

      for (const field of ['max_tokens', 'max_completion_tokens']) {
        const beforeCount = callsFor('foo').length
        const overRes = await infer('/chat/completions', capKey, {
          model: 'chat-fast',
          [field]: 512,
          messages: [{ role: 'user', content: 'cap over ' + field }],
          stream: false,
        })
        await overRes.text()
        if (overRes.status >= 400 && overRes.status < 500) {
          assert.equal(callsFor('foo').length, beforeCount)
        } else {
          assert.equal(overRes.status, 200)
          assert.equal(callsFor('foo').length, beforeCount + 1)
          const overBody = callsFor('foo').at(-1).body
          assert.ok(overBody.max_tokens === 128 || overBody.max_completion_tokens === 128)
          assert.ok(overBody.max_tokens === undefined || overBody.max_tokens <= 128)
          assert.ok(
            overBody.max_completion_tokens === undefined || overBody.max_completion_tokens <= 128,
          )
        }
      }
    })

    await t.test(
      'fragmented streaming is delivered before upstream release and records usage',
      async () => {
        fragGate = deferred()
        fragGateReleased = false
        const before = await status()
        const seen = new Set(before.events.map((e) => e.id))

        const res = await infer(
          '/chat/completions',
          streamKey,
          {
            model: 'chat-fast',
            stream: true,
            stream_options: { include_usage: true },
            messages: [{ role: 'user', content: 'FRAG_STREAM ' + promptSentinel }],
          },
          {},
          AbortSignal.timeout(5000),
        )
        assert.equal(res.status, 200)
        assert.match(res.headers.get('content-type') || '', /text\/event-stream/)

        const reader = res.body.getReader()
        const decoder = new TextDecoder('utf-8')
        let text = ''
        while (!text.includes('first-frag 😀')) {
          const { value, done } = await reader.read()
          assert.equal(done, false, 'stream closed before first fragmented chunk arrived: ' + text)
          text += decoder.decode(value, { stream: true })
        }
        assert.equal(fragGateReleased, false)

        fragGateReleased = true
        fragGate.resolve()

        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          text += decoder.decode(value, { stream: true })
        }
        text += decoder.decode()
        assert.ok(text.includes('second-frag'))
        assert.ok(text.includes(responseSentinel))
        assert.ok(text.includes('[DONE]'))

        const { fresh } = await waitForNewEvents(seen, 1, (e) => e.client === 'stream-client')
        assert.equal(fresh.length, 1)
        const ev = fresh[0]
        assert.equal(ev.client, 'stream-client')
        assert.equal(ev.route, 'chat-fast')
        assert.equal(ev.status, 200)
        assert.ok(
          typeof ev.ttft_ms === 'number' && ev.ttft_ms >= 0,
          `unexpected ttft_ms: ${ev.ttft_ms}`,
        )
        assert.equal(ev.input_tokens, 400)
        assert.equal(ev.output_tokens, 100)
        assert.ok(Math.abs(ev.cost_usd - 0.0006) < 1e-9, `unexpected cost_usd: ${ev.cost_usd}`)
      },
    )

    await t.test('client cancel releases concurrency slot', async () => {
      holdStream = { release: deferred(), closed: deferred(), wasClosed: false }
      const controller = new AbortController()
      let reader = null

      try {
        const res1 = await infer(
          '/chat/completions',
          cancelKey,
          {
            model: 'chat-fast',
            stream: true,
            messages: [{ role: 'user', content: 'HOLD_STREAM' }],
          },
          {},
          controller.signal,
        )
        assert.equal(res1.status, 200)
        reader = res1.body.getReader()
        const decoder = new TextDecoder('utf-8')
        let chunkText = ''
        while (!chunkText.includes('holding')) {
          const { value, done } = await reader.read()
          assert.equal(done, false)
          chunkText += decoder.decode(value, { stream: true })
        }

        const beforeRes2 = await status()
        const seenRes2 = new Set(beforeRes2.events.map((e) => e.id))
        const beforeCount = callsFor('foo').length
        const res2 = await infer('/chat/completions', cancelKey, {
          model: 'chat-fast',
          stream: false,
          messages: [{ role: 'user', content: 'blocked by concurrency' }],
        })
        assert.equal(res2.status, 429)
        await res2.text()
        assert.equal(callsFor('foo').length, beforeCount)
        const { snap: afterRes2, fresh: freshRes2 } = await waitForNewEvents(
          seenRes2,
          1,
          (e) => e.client === 'cancel-client' && e.status === 429,
        )
        assert.equal(afterRes2.summary.rejected, beforeRes2.summary.rejected + 1)
        const concEvent = freshRes2.find((e) => e.status === 429)
        assert.ok(concEvent, 'expected 429 event for concurrency rejection')
        assert.equal(concEvent.upstream_status ?? null, null)

        controller.abort()
        await reader.cancel().catch(() => {})
        await Promise.race([holdStream.closed.promise, delay(1500)])

        let released = false
        for (let i = 0; i < 20; i++) {
          const res3 = await infer('/chat/completions', cancelKey, {
            model: 'chat-fast',
            stream: false,
            messages: [{ role: 'user', content: 'after cancel' }],
          })
          await res3.text()
          if (res3.status === 200) {
            released = true
            break
          }
          assert.equal(res3.status, 429)
          await delay(50)
        }
        assert.equal(released, true, 'concurrency slot was not released after client cancel')
      } finally {
        holdStream.release.resolve()
        if (reader) await reader.cancel().catch(() => {})
      }
    })

    let localThrottleReason = null
    await t.test('rate throttling rejects bursts and refills', async () => {
      const before = await status()
      const seen = new Set(before.events.map((e) => e.id))
      const callsBefore = callsFor('foo').length

      for (let i = 0; i < 2; i++) {
        const okRes = await infer('/chat/completions', throttleKey, {
          model: 'chat-fast',
          stream: false,
          messages: [{ role: 'user', content: 'burst ' + i }],
        })
        assert.equal(okRes.status, 200)
        await okRes.json()
      }

      const limitedRes = await infer('/chat/completions', throttleKey, {
        model: 'chat-fast',
        stream: false,
        messages: [{ role: 'user', content: 'burst limited' }],
      })
      assert.equal(limitedRes.status, 429)
      await limitedRes.text()
      assert.equal(callsFor('foo').length, callsBefore + 2)

      const { snap, fresh } = await waitForNewEvents(seen, 3, (e) => e.client === 'throttle-client')
      assert.equal(snap.summary.rejected, before.summary.rejected + 1)
      const throttled = fresh.find((e) => e.status === 429)
      assert.ok(throttled, 'expected 429 event for throttled request')
      assert.equal(throttled.client, 'throttle-client')
      assert.equal(throttled.upstream_status ?? null, null)
      assert.ok(throttled.reason)
      localThrottleReason = throttled.reason

      await delay(1100)
      const refillRes = await infer('/chat/completions', throttleKey, {
        model: 'chat-fast',
        stream: false,
        messages: [{ role: 'user', content: 'after refill' }],
      })
      assert.equal(refillRes.status, 200)
      await refillRes.json()
    })

    await t.test('rotate and revoke invalidate previous keys', async () => {
      const key1 = await createClient({
        name: 'lifecycle',
        routes: ['chat-fast'],
        limits: { rpm: 60, burst: 10, concurrency: 4, max_output: 128 },
      })

      const initial = await infer('/models', key1)
      assert.equal(initial.status, 200)
      await initial.json()

      const rotated = await admin({ op: 'rotate', name: 'lifecycle' })
      assert.equal(typeof rotated.key, 'string')
      assert.ok(rotated.key.length > 0)
      assert.notEqual(rotated.key, key1)
      issuedKeys.push(rotated.key)

      const oldModels = await infer('/models', key1)
      assert.equal(oldModels.status, 401)
      await oldModels.text()

      const newModels = await infer('/models', rotated.key)
      assert.equal(newModels.status, 200)
      await newModels.json()

      await admin({ op: 'revoke', name: 'lifecycle' })

      const revokedModels = await infer('/models', rotated.key)
      assert.equal(revokedModels.status, 401)
      await revokedModels.text()

      const revokedChat = await infer('/chat/completions', rotated.key, {
        model: 'chat-fast',
        stream: false,
        messages: [{ role: 'user', content: 'after revoke' }],
      })
      assert.equal(revokedChat.status, 401)
      await revokedChat.text()
    })

    await t.test('upstream 429 is distinct from gateway throttling', async () => {
      const before = await status()
      const seen = new Set(before.events.map((e) => e.id))

      const res = await infer('/chat/completions', upstreamErrKey, {
        model: 'chat-429',
        stream: false,
        messages: [{ role: 'user', content: promptSentinel }],
      })
      assert.equal(res.status, 429)
      await res.text()

      const { fresh } = await waitForNewEvents(seen, 1, (e) => e.route === 'chat-429')
      assert.equal(fresh.length, 1)
      const ev = fresh[0]
      assert.equal(ev.route, 'chat-429')
      assert.equal(ev.status, 429)
      assert.equal(ev.upstream_status, 429)
      assert.ok(ev.reason)
      if (localThrottleReason !== null) {
        assert.notEqual(ev.reason, localThrottleReason)
      }
    })

    await t.test('failover retries alternate target on 503 only when enabled', async () => {
      failoverState.count = 0
      failoverState.models = []
      failoverState.auths = []
      const before = await status()
      const seen = new Set(before.events.map((e) => e.id))

      const okRes = await infer('/chat/completions', upstreamErrKey, {
        model: 'chat-failover',
        stream: false,
        messages: [{ role: 'user', content: promptSentinel }],
      })
      assert.equal(okRes.status, 200)
      assert.equal((await okRes.json()).choices[0].message.content, responseSentinel)
      assert.equal(failoverState.count, 2)
      assert.equal(failoverState.models.length, 2)
      assert.notEqual(failoverState.models[0], failoverState.models[1])
      for (const item of failoverState.auths) {
        const expected = item.model === 'failover-a' ? upstreamKey1 : upstreamKey2
        assert.equal(item.auth, 'Bearer ' + expected)
      }

      const { fresh: okFresh } = await waitForNewEvents(seen, 1, (e) => e.route === 'chat-failover')
      assert.equal(okFresh.length, 1)
      assert.equal(okFresh[0].route, 'chat-failover')
      assert.equal(okFresh[0].status, 200)

      noFailoverState.count = 0
      noFailoverState.models = []
      const beforeNoFailover = await status()
      const seenNoFailover = new Set(beforeNoFailover.events.map((e) => e.id))

      const failRes = await infer('/chat/completions', upstreamErrKey, {
        model: 'chat-no-failover',
        stream: false,
        messages: [{ role: 'user', content: promptSentinel }],
      })
      assert.equal(failRes.status, 503)
      await failRes.text()
      assert.equal(noFailoverState.count, 1)

      const { fresh: failFresh } = await waitForNewEvents(
        seenNoFailover,
        1,
        (e) => e.route === 'chat-no-failover',
      )
      assert.equal(failFresh.length, 1)
      assert.equal(failFresh[0].route, 'chat-no-failover')
      assert.equal(failFresh[0].status, 503)
      assert.equal(failFresh[0].upstream_status, 503)
    })

    await t.test('benchmark keys record source benchmark and stay on first target', async () => {
      const bench = await admin({ op: 'benchmark', alias: 'chat-bench' })
      assert.equal(typeof bench.key, 'string')
      assert.ok(bench.key.length > 0)
      assert.equal(typeof bench.base_url, 'string')
      assert.equal(bench.base_url.replace(/\/$/, ''), baseUrl)
      issuedKeys.push(bench.key)

      const modelsRes = await fetch(bench.base_url.replace(/\/$/, '') + '/models', {
        headers: { Authorization: 'Bearer ' + bench.key },
      })
      assert.equal(modelsRes.status, 200)
      assert.deepEqual(
        (await modelsRes.json()).data.map((m) => m.id),
        ['chat-bench'],
      )

      const otherBefore = callsFor('foo').length
      const denied = await fetch(bench.base_url.replace(/\/$/, '') + '/chat/completions', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + bench.key, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'chat-fast', messages: [{ role: 'user', content: 'nope' }] }),
      })
      assert.equal(denied.status, 403)
      await denied.text()
      assert.equal(callsFor('foo').length, otherBefore)

      const before = await status()
      const seen = new Set(before.events.map((e) => e.id))
      const primaryBefore = callsFor('bench-primary').length
      const secondaryBefore = callsFor('bench-secondary').length

      for (let i = 0; i < 3; i++) {
        const res = await fetch(bench.base_url.replace(/\/$/, '') + '/chat/completions', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + bench.key, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: 'chat-bench',
            stream: false,
            messages: [{ role: 'user', content: promptSentinel }],
          }),
        })
        assert.equal(res.status, 200)
        await res.json()
      }

      assert.equal(callsFor('bench-primary').length, primaryBefore + 3)
      assert.equal(callsFor('bench-secondary').length, secondaryBefore)

      const { fresh } = await waitForNewEvents(seen, 3, (e) => e.route === 'chat-bench')
      assert.equal(fresh.length, 3)
      for (const ev of fresh) {
        assert.equal(ev.route, 'chat-bench')
        assert.equal(ev.status, 200)
        assert.equal(ev.source, 'benchmark')
      }
    })

    await t.test('embeddings route and reject protocol mismatches', async () => {
      const before = await status()
      const seen = new Set(before.events.map((e) => e.id))

      const res = await infer('/embeddings', embedKey, {
        model: 'embed-small',
        input: embedSentinel,
      })
      assert.equal(res.status, 200)
      const body = await res.json()
      assert.deepEqual(body.data[0].embedding, [0.1, 0.2, 0.3])
      assert.equal(body.usage.prompt_tokens, 2000)

      const embedCall = callsFor('embed-model').at(-1)
      assert.equal(embedCall.url, '/v1/embeddings')
      assert.equal(embedCall.headers.authorization, 'Bearer ' + upstreamKey1)

      const { fresh } = await waitForNewEvents(seen, 1, (e) => e.route === 'embed-small')
      assert.equal(fresh.length, 1)
      const ev = fresh[0]
      assert.equal(ev.route, 'embed-small')
      assert.equal(ev.status, 200)
      assert.equal(ev.input_tokens, 2000)
      assert.ok(ev.output_tokens === 0 || ev.output_tokens == null)
      assert.ok(Math.abs(ev.cost_usd - 0.001) < 1e-9, `unexpected cost_usd: ${ev.cost_usd}`)

      const wrongChatBefore = callsFor('embed-model').length
      const wrongChat = await infer('/chat/completions', embedKey, {
        model: 'embed-small',
        messages: [{ role: 'user', content: 'wrong protocol' }],
      })
      assert.ok(wrongChat.status >= 400 && wrongChat.status < 500)
      await wrongChat.text()
      assert.equal(callsFor('embed-model').length, wrongChatBefore)

      const wrongEmbedBefore = callsFor('foo').length
      const wrongEmbed = await infer('/embeddings', embedKey, {
        model: 'chat-fast',
        input: 'wrong protocol',
      })
      assert.ok(wrongEmbed.status >= 400 && wrongEmbed.status < 500)
      await wrongEmbed.text()
      assert.equal(callsFor('foo').length, wrongEmbedBefore)
    })

    // Reserve the full 4096-token input bound plus 128 output tokens before dispatch.
    await t.test('daily_tokens hard cap blocks subsequent requests on client', async () => {
      const before = await status()
      const seen = new Set(before.events.map((e) => e.id))
      const callsBefore = callsFor('foo').length

      const first = await infer('/chat/completions', quotaKey, {
        model: 'chat-fast',
        max_tokens: 128,
        stream: false,
        messages: [{ role: 'user', content: 'QUOTA_HEAVY' }],
      })
      assert.equal(first.status, 200)
      await first.json()

      const blocked = await infer('/chat/completions', quotaKey, {
        model: 'chat-fast',
        max_tokens: 10,
        stream: false,
        messages: [{ role: 'user', content: 'hi' }],
      })
      assert.ok(blocked.status >= 400 && blocked.status < 500)
      await blocked.text()
      assert.equal(callsFor('foo').length, callsBefore + 1)
      const { snap, fresh } = await waitForNewEvents(seen, 2, (e) => e.client === 'quota-client')
      assert.equal(snap.summary.rejected, before.summary.rejected + 1)
      const denied = fresh.find(
        (e) => e.client === 'quota-client' && e.status >= 400 && e.status < 500,
      )
      assert.ok(denied, 'expected rejection event for client daily_tokens cap')
      assert.equal(denied.upstream_status ?? null, null)
    })

    await t.test(
      'daily_tokens hard cap blocks subsequent requests on route across clients',
      async () => {
        const before = await status()
        const seen = new Set(before.events.map((e) => e.id))
        const callsBefore = callsFor('route-cap-model').length

        const first = await infer('/chat/completions', routeCapKeyA, {
          model: 'chat-route-cap',
          max_tokens: 128,
          stream: false,
          messages: [{ role: 'user', content: 'use route quota' }],
        })
        assert.equal(first.status, 200)
        await first.json()

        const blocked = await infer('/chat/completions', routeCapKeyB, {
          model: 'chat-route-cap',
          max_tokens: 10,
          stream: false,
          messages: [{ role: 'user', content: 'hi' }],
        })
        assert.ok(blocked.status >= 400 && blocked.status < 500)
        await blocked.text()
        assert.equal(callsFor('route-cap-model').length, callsBefore + 1)
        const { snap, fresh } = await waitForNewEvents(seen, 2, (e) => e.route === 'chat-route-cap')
        assert.equal(snap.summary.rejected, before.summary.rejected + 1)
        const denied = fresh.find(
          (e) => e.client === 'route-cap-b' && e.status >= 400 && e.status < 500,
        )
        assert.ok(denied, 'expected rejection event for route daily_tokens cap')
        assert.equal(denied.upstream_status ?? null, null)
      },
    )

    await t.test('critic challenges a draft, validates a revision and fails closed', async () => {
      const target = (model) => [{ base_url: fixture1Url, model, weight: 1 }]
      await createRoute({ alias: 'critic', targets: target('reviewer') })
      await createRoute({
        alias: 'reviewed',
        targets: target('draft'),
        critic: { alias: 'critic', rounds: 2 },
      })
      const key = await createClient({
        name: 'reflection',
        routes: ['critic', 'reviewed'],
        limits: { concurrency: 1 },
      })
      const ask = (content, stream = false) =>
        infer('/chat/completions', key, {
          model: 'reviewed',
          messages: [{ role: 'user', content }],
          stream,
        })
      const pass = await ask('revise')
      assert.equal(pass.status, 200)
      assert.equal(pass.headers.get('x-inferbench-review-rounds'), '2')
      const approved = await pass.json()
      assert.equal(approved.choices[0].message.content, 'Approved revision')
      assert.equal(approved.usage.total_tokens, 120)
      const streaming = await ask('revise', true)
      const text = await streaming.text()
      assert.match(text, /Approved revision/)
      assert.doesNotMatch(text, /Unreviewed|unsupported claim/)
      const denied = await ask('deny')
      assert.equal(denied.status, 422)
      const id = denied.headers.get('x-request-id')
      assert.doesNotMatch(await denied.text(), /Unreviewed|revision/)
      const malformed = await ask('malformed')
      assert.equal(malformed.status, 502)
      const unavailable = await ask('unavailable')
      assert.equal(unavailable.status, 422)
      assert.equal((await unavailable.json()).error.code, 'review_call_failed')
      const snap = await status()
      const deniedEvent = snap.events.find((e) => e.id === id)
      assert.equal(deniedEvent.status, 422)
      assert.equal(deniedEvent.reason, 'critic_not_approved')
      const unavailableId = unavailable.headers.get('x-request-id')
      assert.equal(snap.events.find((e) => e.id === unavailableId).reason, 'review_failed')
      assert.equal(snap.events.filter((e) => e.parent_id === id).length, 3)
      const trace = await admin({ op: 'status', search: id })
      assert.deepEqual(trace.events.map((e) => e.stage).sort(), [
        'critic',
        'critic',
        'primary',
        'revision',
      ])
      assert.equal(snap.summary.in_flight, 0)
      assert.doesNotMatch(
        JSON.stringify(snap),
        /Unreviewed private draft|Correct the unsupported claim/,
      )
      const preview = await admin({
        op: 'preview',
        scope: 'client',
        name: 'reflection',
        limits: { concurrency: 1 },
      })
      assert.equal(preview.rejected, 0)
    })

    await t.test(
      'strict spend reservations survive invalid streams until explicit review',
      async () => {
        await createRoute({
          alias: 'partial',
          targets: [{ base_url: fixture1Url, model: 'cut-short' }],
        })
        const key = await createClient({
          name: 'budget',
          routes: ['partial'],
          limits: { daily_usd: 0.007 },
        })
        const body = {
          model: 'partial',
          stream: true,
          messages: [{ role: 'user', content: 'hello' }],
        }
        for (const extra of [
          { service_tier: 'priority' },
          { messages: [{ role: 'assistant', content: 'speech', audio: { id: 'audio-1' } }] },
          { messages: [{ role: 'user', content: [{ type: 'image_url' }] }] },
        ]) {
          const rejected = await infer('/chat/completions', key, { ...body, ...extra })
          assert.equal(rejected.status, 429)
        }
        assert.equal(callsFor('cut-short').length, 0)
        const resp = await infer('/chat/completions', key, body)
        assert.equal(resp.status, 200)
        await resp.text()
        const pending = (await status()).unresolved.find(
          (r) => r.id === resp.headers.get('x-request-id'),
        )
        assert.ok(pending && pending.micros >= 6144)
        assert.equal((await infer('/chat/completions', key, body)).status, 429)
        await admin({ op: 'resolve', id: pending.id, tokens: 3, micros: 5 })
        assert.equal(
          (await status()).unresolved.some((r) => r.id === pending.id),
          false,
        )
        const early = await infer('/chat/completions', key, {
          ...body,
          messages: [{ role: 'user', content: 'early' }],
        })
        assert.equal(early.status, 200)
        await early.text()
        const held = (await status()).unresolved.find(
          (r) => r.id === early.headers.get('x-request-id'),
        )
        assert.ok(held && held.micros >= 6144)
        await admin({ op: 'resolve', id: held.id, tokens: 8, micros: 12 })
        const cancelled = await infer('/chat/completions', key, {
          ...body,
          messages: [{ role: 'user', content: 'cancelled' }],
        })
        await cancelled.text()
        const cancelledId = cancelled.headers.get('x-request-id')
        const snapshot = await status()
        assert.equal(snapshot.events.find((e) => e.id === cancelledId).status, 502)
        assert.ok(snapshot.unresolved.some((r) => r.id === cancelledId && r.micros >= 6144))
        const preview = await admin({
          op: 'preview',
          scope: 'client',
          name: 'budget',
          limits: { max_output: 3 },
        })
        assert.ok(preview.rejected > 0)
      },
    )

    await t.test('Responses protocol maps models, usage and output caps', async () => {
      await createRoute({
        alias: 'responses-test',
        protocol: 'responses',
        targets: [{ base_url: fixture1Url, model: 'response-engine' }],
      })
      const key = await createClient({ name: 'responses-user', routes: ['responses-test'] })
      const response = await infer('/responses', key, {
        model: 'responses-test',
        input: promptSentinel,
      })
      assert.equal(response.status, 200)
      assert.equal((await response.json()).model, 'responses-test')
      assert.equal(callsFor('response-engine')[0].body.max_output_tokens, 128)
      assert.equal(
        (await status()).events.find((e) => e.route === 'responses-test').output_tokens,
        2,
      )
      const strict = await createClient({
        name: 'responses-strict',
        routes: ['responses-test'],
        limits: { daily_usd: 0.007 },
      })
      const pending = await infer('/responses', strict, {
        model: 'responses-test',
        input: 'pending',
      })
      assert.equal(pending.status, 502)
      const requestId = pending.headers.get('x-request-id')
      assert.ok((await status()).unresolved.some((r) => r.id === requestId && r.micros >= 6144))
    })

    await t.test(
      'replica and coordinator share one user limit across distinct client keys',
      async (t) => {
        const viewer = await adminRaw({ op: 'status' }, viewerToken)
        assert.equal((await viewer.json()).readonly, true)
        assert.equal((await adminRaw({ op: 'rotate', name: 'app' }, viewerToken)).status, 403)
        const replica = spawn(
          bin,
          ['gateway', 'replica', '--coordinator', baseUrl, '--port', '0'],
          { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] },
        )
        t.after(() => replica.kill())
        const [buf] = await once(replica.stdout, 'data')
        const replicaUrl = buf.toString().match(/http:\/\/127\.0\.0\.1:\d+\/v1/)[0]
        const alice = await createClient({ name: 'alice-1', user: 'alice', routes: ['chat-fast'] })
        const alice2 = await createClient({ name: 'alice-2', user: 'alice', routes: ['chat-fast'] })
        await admin({ op: 'user', name: 'alice', limits: { rpm: 1, burst: 1 } })
        const body = { model: 'chat-fast', messages: [{ role: 'user', content: promptSentinel }] }
        const proxied = await fetch(replicaUrl + '/chat/completions', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + alice },
          body: JSON.stringify(body),
        })
        assert.equal(proxied.status, 200)
        assert.equal((await proxied.json()).model, 'chat-fast')
        assert.equal((await infer('/chat/completions', alice2, body)).status, 429)
        const adminOnReplica = await fetch(new URL('/admin', replicaUrl), { method: 'POST' })
        assert.equal(adminOnReplica.status, 404)
      },
    )

    await t.test('no keys or content leak into admin status or storage', async () => {
      const snap = await status()
      const serialized = JSON.stringify(snap)
      const secrets = [
        adminToken,
        viewerToken,
        upstreamKey1,
        upstreamKey2,
        promptSentinel,
        responseSentinel,
        embedSentinel,
        errorSentinel,
        headerSentinel,
        ...issuedKeys,
      ]
      for (const secret of secrets) {
        assert.equal(serialized.includes(secret), false, 'secret leaked into admin status')
      }

      // Release SQLite and file locks before inspecting every persisted byte on Windows.
      const stopped = once(child, 'exit')
      child.kill()
      await stopped
      const files = walkFiles(work)
      assert.ok(files.length > 0, 'expected gateway to persist state under data-dir')
      for (const file of files) {
        const buf = fs.readFileSync(file)
        for (const secret of secrets) {
          assert.equal(
            buf.includes(Buffer.from(secret)),
            false,
            `secret leaked into ${path.basename(file)}`,
          )
        }
      }
    })
  },
)
