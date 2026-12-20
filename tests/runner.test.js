const { test } = require("node:test");
const assert = require("node:assert/strict");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { createServer } = require("node:http");
const { setTimeout: pause } = require("node:timers/promises");
const { once } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");

const binary = process.env.INFERBENCH_BIN || path.resolve("target/debug/inferbench" + (process.platform === "win32" ? ".exe" : ""));
const run = (...args) => promisify(execFile)(binary, args, {
  env: { ...process.env, FIXTURE_TOKEN: "test-only-key" },
  timeout: 20000
});

test("CLI to dashboard against a local streaming fixture", async t => {
  const work = fs.mkdtempSync(path.resolve("target", "fixture-"));
  const filename = name => path.join(work, name);
  const read = name => fs.readFileSync(filename(name), "utf8");
  let active = 0;
  let peak = 0;
  const calls = [];
  const server = createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/custom/proxy/v1/models") {
      return res.writeHead(200, {"Content-Type":"application/json"}).end('{"data":[{"id":"fixture-model"}]}');
    }
    let body = "";
    for await (const part of req) body += part;
    const payload = JSON.parse(body);
    calls.push({ path: req.url, auth: req.headers.authorization, payload });
    if (payload.model === "missing-model") {
      return res.writeHead(404).end('{"error":{"code":"model_not_found","message":"private prompt"}}');
    }
    if (payload.model === "missing-route") return res.writeHead(404).end("Not found");
    if (payload.model === "429") return res.writeHead(429).end("rejected");
    if (payload.model === "500") return res.writeHead(500).end("failed");
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    if (payload.model === "fixture-model") {
      return res.end('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n' +
        'data: {"choices":[],"usage":{"completion_tokens":1,"prompt_tokens":2}}\n\n');
    }
    if (payload.model === "empty-limit") return res.end('data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\n');
    if (payload.model === "empty") return res.end("data: [DONE]\n\n");
    if (payload.model === "malformed") return res.end("data: {broken}\r\n\r\n");
    if (payload.model === "timeout") { res.flushHeaders(); return; }
    if (payload.model === "truncated") return res.end('data: {"choices":[{"delta":{"content":"z"}}]}\n\n');
    peak = Math.max(peak, ++active);
    const event = data => "data: " + JSON.stringify(data) + "\r\n\r\n";
    res.write(": heartbeat\r\n\r\n" + event({ choices: [{ delta: { role: "assistant", content: "" } }] }));
    await pause(40);
    const text = Buffer.from(event({ choices: [{ delta: { content: "😀 hello" }, logprobs: { content: [{}, {}] } }] }));
    const splice = text.indexOf("😀") + 1;
    res.write(text.subarray(0, splice));
    await pause(5);
    res.write(text.subarray(splice));
    await pause(40);
    res.write(event({ choices: [{ delta: { content: "more" }, finish_reason: "stop" }] }));
    await pause(30);
    if (payload.model !== "missing") res.write(event({ choices: [], usage: { prompt_tokens: 22, completion_tokens: 12 } }));
    active--;
    res.end("data: [DONE]\r\n\r\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = "http://127.0.0.1:" + server.address().port + "/v1";
  fs.writeFileSync(filename("sample.jsonl"), '{"prompt":"private prompt"}\n');
  fs.writeFileSync(filename("fixture.toml"), [
    'name = "Fixture"', 'seed = 17',
    '[target]', 'protocol = "openai-chat"', 'base_url = "' + base + '"',
    'model = "fixture"', 'api_key_env = "FIXTURE_TOKEN"', 'logprobs = true',
    '[workload]', 'source = "jsonl"', 'path = "sample.jsonl"', 'stream = true',
    'max_output_tokens = 20', 'temperature = 0.0',
    '[load]', 'mode = "concurrency"', 'levels = [1, 3]', 'warmup_per_level = 1',
    'requests_per_level = 6', 'timeout_seconds = 1', 'retries = 0',
    '[targets]', 'ttft_ms = 900', 'tpot_ms = 120'
  ].join("\n"));
  const args = ["run", "--config", filename("fixture.toml")];
  const dry = await run(...args, "--dry-run");
  assert.match(dry.stdout, /12 measured \+ 2 warm-up/);
  assert.equal(calls.length, 0);
  const files = ["--out", filename("run.json"), "--csv", filename("run.csv"), "--html", filename("run.html")];
  await run(...args, ...files);
  assert.equal(calls.length, 14);
  assert.equal(peak, 3);
  for (const call of calls) {
    assert.equal(call.path, "/v1/chat/completions");
    assert.equal(call.auth, "Bearer test-only-key");
    assert.equal(call.payload.messages[0].content, "private prompt");
    assert.equal(call.payload.stream_options.include_usage, true);
    assert.equal(call.payload.logprobs, true);
  }
  const data = read("run.json");
  assert.doesNotMatch(data, /private prompt|test-only-key|hello/);
  const { imported, groups, validateV1 } = await import("../ui/src/data.ts");
  const report = JSON.parse(data);
  const studio = imported(report, {}, data);
  const results = groups(studio.rows, studio.plan);
  assert.equal(studio.plan.ttft, 900);
  assert.equal(studio.plan.tpot, 120);
  assert.deepEqual(report.steps.map(s => s.concurrency), [1, 3]);
  for (const step of report.steps) {
    assert.equal(step.requests.length, 6);
    const js = results.find(group => group.level === step.concurrency);
    for (const r of step.requests) {
      assert.equal(r.status, "ok");
      assert.equal(r.first_chunk_tokens, 2);
      assert.ok(r.first_ms - r.start_ms >= 30);
      assert.ok(r.last_ms - r.first_ms >= 25);
      assert.ok(r.end_ms - r.last_ms >= 15);
      assert.equal(r.content_events, 2);
    }
    const close = (a,b) => assert.ok(Math.abs(a - b) < 1e-7, a + " differs from " + b);
    close(step.summary.output_tok_per_sec, js.rate);
    close(step.summary.ttft_ms.p95, js.ttft.p95);
    close(step.summary.tpot_ms.p50, js.tpot.p50);
    close(step.summary.latency_ms.p99, js.latency.p99);
    close(step.summary.goodput, js.good);
  }
  assert.equal(read("run.csv").trim().split("\n").length, 13);
  assert.ok(read("run.html").includes(data));
  assert.match(read("run.html"), /window\.__REPORT__/);
  assert.doesNotMatch(read("run.html"), /<script[^>]* src=|<link[^>]*stylesheet/);
  await run("view", filename("run.json"), "--out", filename("replay.html"));
  assert.equal(read("run.html"), read("replay.html"));
  await assert.rejects(run(...args, ...files), /already exists/);
  assert.equal(calls.length, 14);

  for (const [model, status] of Object.entries({
    "429": "rate_limit", "500": "http_error", malformed: "stream_error",
    truncated: "stream_error", empty: "empty", missing: "ok", timeout: "timeout"
  })) {
    const cli = run(...args, "--smoke", "--model", model, "--out", filename(model + ".json"));
    if (status !== "ok") await assert.rejects(cli, /no successful requests/);
    else await cli;
    const result = validateV1(JSON.parse(read(model + ".json")));
    assert.equal(result.steps.length, 1);
    assert.equal(result.steps[0].requests.length, 1);
    assert.equal(result.steps[0].requests[0].status, status);
    if (model === "missing") assert.equal(result.steps[0].summary.output_tok_per_sec, null);
  }
  assert.equal(calls.length,21);

  const gateway = base.replace("/v1", "/custom/proxy/v1/");
  const common = [...args, "--base-url", gateway];
  const models = await run(...common, "--list-models");
  assert.equal(models.stdout.trim(), "fixture-model");
  assert.equal(calls.length,21);
  await run(...common, "--smoke", "--model", "fixture-model\n", "--out", filename("gateway.json"));
  const gatewayReport = validateV1(JSON.parse(read("gateway.json")));
  assert.equal(calls.at(-1).path, "/custom/proxy/v1/chat/completions");
  assert.equal(calls.at(-1).payload.model, "fixture-model");
  assert.equal(gatewayReport.model, "fixture-model");
  const record = gatewayReport.steps[0].requests[0];
  assert.equal(record.status, "ok");
  assert.equal(record.output_tokens, 1);
  assert.equal(record.termination, "finish_reason_eof");
  for (const [model, code] of Object.entries({
    "missing-model": "model_not_found", "missing-route": "http_404", "empty-limit": "length_before_text"
  })) {
    await assert.rejects(run(...common, "--smoke", "--model", model, "--out", filename(model + ".json")), err => {
      assert.doesNotMatch(err.stderr, /private prompt/);
      assert.match(err.stderr, model === "empty-limit" ? /output limit/ : /HTTP 404/);
      return true;
    });
    const data = read(model + ".json");
    assert.doesNotMatch(data, /private prompt/);
    assert.equal(JSON.parse(data).steps[0].requests[0].error, code);
  }
  assert.equal(calls.length,25);
  assert.equal(calls.at(-1).payload.max_tokens, 20);
  const example = ["run", "--config", "examples/chat.toml", "--base-url", base, "--model", "fixture-model"];
  const sweep = await run(...example, "--dry-run");
  assert.match(sweep.stdout, /500 measured \+ 25 warm-up requests \| up to 67200 output tokens/);
  await run(...example, "--smoke", "--out", filename("smoke.json"));
  assert.equal(calls.at(-1).payload.max_tokens, 5120);
  assert.equal(JSON.parse(read("smoke.json")).generation.max_output_tokens, 5120);
  await run(...example, "--smoke", "--input-tokens", "220000", "--max-output-tokens", "6000", "--out", filename("long.json"));
  assert.equal(calls.at(-1).payload.max_tokens, 6000);
  assert.ok(calls.at(-1).payload.messages[0].content.length > 800000);
  assert.equal(JSON.parse(read("long.json")).generation.input_tokens, 220000);
  await assert.rejects(run(...args, "--smoke", "--input-tokens", "100000"), /synthetic workload/);
  assert.equal(calls.length, 27);
  const saved = ["--out", filename("answer.json"), "--html", filename("answer.html"), "--csv", filename("answer.csv")];
  await run(...args, "--smoke", "--thinking", "off", "--save-responses", ...saved);
  assert.deepEqual(calls.at(-1).payload.chat_template_kwargs, { enable_thinking: false });
  assert.equal(calls[0].payload.chat_template_kwargs, undefined);
  const answer = JSON.parse(read("answer.json"));
  const stepWithText = answer.steps[0];
  const row = stepWithText.requests[0];
  assert.equal(row.response, "😀 hellomore");
  assert.equal(row.events_before_text, 1);
  assert.equal(stepWithText.summary.ttfb_ms.p50, row.first_byte_ms - row.start_ms);
  assert.equal(stepWithText.summary.byte_to_text_ms.p50, row.first_ms - row.first_byte_ms);
  assert.ok(read("answer.html").includes("😀 hellomore"));
  assert.doesNotMatch(read("answer.html"), /private prompt|test-only-key/);
  assert.match(read("answer.csv"), /ttfb_ms,byte_to_text_ms,events_before_text/);
  assert.doesNotMatch(read("answer.csv"), /hellomore/);
  const display = imported(answer, {});
  assert.equal(display.plan.enable_thinking, false);
  assert.equal(display.rows[0].response, row.response);
  assert.equal(display.rows[0].byte_to_text_ms, stepWithText.summary.byte_to_text_ms.p50);
  assert.equal(report.steps[0].requests[0].response, undefined);
});
