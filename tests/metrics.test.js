const test = require("node:test");
const assert = require("node:assert/strict");
const studio = import("../ui/src/data.ts");

const request = {
  status: "ok", start_ms: 100, first_byte_ms: 150, first_ms: 200, last_ms: 600, end_ms: 650,
  input_tokens: 100, output_tokens: 12, first_chunk_tokens: 2
};
const timeout = { ...request, status: "timeout", start_ms: 300, end_ms: 1100,
  first_byte_ms: null, first_ms: null, last_ms: null, first_chunk_tokens: null, output_tokens: null };
const step = (...requests) => ({ concurrency: 2, requests });
const report = (...steps) => ({ schema_version: 1, model: "Example", source: "measured",
  token_source: "provider", workload: "Fixture", targets: { ttft_ms: 100, tpot_ms: 40 }, steps });

async function summarize(...requests) {
  const { imported, stats, latencyResult } = await studio;
  const { rows, plan } = imported(report(step(...requests)), {});
  return { ...stats(rows, plan), outcomes: rows.map(row => latencyResult(row, plan)) };
}

test("Studio keeps provider prefill separate from input over TTFT in v1 reports", async () => {
  const data = await summarize({ ...request, prompt_tokens_per_second: 420 }, request);
  assert.equal(data.prompt.count, 1);
  assert.equal(data.prompt.p50, 420);
  assert.equal(data.inputRate.p50, 1000);
});

test("excludes bundled first tokens and the final protocol tail from decode time", async () => {
  const result = await summarize(request);
  assert.equal(result.ok[0].ttfb, 50);
  assert.equal(result.ttfb.p50, 50);
  assert.equal(result.byteToText.p50, 50);
  assert.equal(result.ttft.p50, 100);
  assert.equal(result.latency.p50, 550);
  assert.equal(result.contentLatency.p50, 500);
  assert.equal(result.streamTail.p50, 50);
  assert.equal(result.contentRate.p50, 24);
  assert.equal(result.estimatedTpot.p50, null);
  assert.equal(result.tpot.p50, 40);
  assert.equal(1000 / result.tpot.p50, 25);
  assert.deepEqual(result.outcomes, ["pass"]);
});

test("old streams without first-chunk counts get a separate estimate and no target credit", async () => {
  const row = { ...request, first_chunk_tokens: null };
  const result = await summarize(row);
  assert.equal(result.tpot.p50, null);
  assert.equal(result.estimatedTpot.p50, 400 / 11);
  assert.equal(result.good, null);
  assert.deepEqual(result.outcomes, ["unknown"]);
  const { deliveryMetrics } = await studio;
  for (const change of [
    { status: "timeout" }, { stream_metadata: { tools: true } }, { first_ms: null },
    { output_tokens: 1 }, { output_tokens: null }, { last_ms: 200 }, { end_ms: 599 },
  ]) assert.equal(deliveryMetrics({ ...row, ...change }).estimated_tpot_ms, null);
  assert.equal(deliveryMetrics({ ...row, last_ms: row.end_ms }).stream_tail_ms, 0);
});

test("byte to text is a paired duration, including zero gaps and excluding missing times", async () => {
  const stats = await summarize(request, { ...request, first_byte_ms: 200 },
    { ...request, first_byte_ms: null }, timeout);
  assert.equal(stats.ttfb.count, 2);
  assert.equal(stats.byteToText.count, 2);
  assert.equal(stats.byteToText.p50, 0);
  assert.equal(stats.byteToText.p95, 50);
  assert.equal(stats.ttft.count, 3);
});

test("includes failed and overlapping time in one wall-clock window", async () => {
  const result = await summarize(request, timeout);
  assert.equal(result.seconds, 1);
  assert.equal(result.rate, 12);
  assert.equal(result.rps, 1);
  assert.equal(result.good, 1);
  assert.equal(result.latency.count, 1);
  assert.deepEqual(result.outcomes, ["pass", "failed"]);
  const failed = await summarize(timeout);
  assert.equal(failed.rate, 0);
  assert.equal(failed.good, 0);
});

test("requires both targets on the same successful request", async () => {
  const { bestGroup } = await studio;
  const result = await summarize({ ...request, first_ms: 201 }, { ...request, last_ms: 601 });
  assert.deepEqual(result.outcomes, ["miss", "miss"]);
  assert.equal(result.good, 0);
  assert.equal(bestGroup([result]), undefined);
});

test("unobserved decode and missing usage stay unavailable", async () => {
  for (const variant of [
    { first_ms: null, last_ms: null, first_chunk_tokens: null },
    { output_tokens: 1, first_chunk_tokens: 1, last_ms: 200 },
    { output_tokens: null, first_chunk_tokens: null }
  ]) {
    const result = await summarize({ ...request, ...variant });
    assert.deepEqual(result.outcomes, ["unknown"]);
    assert.equal(result.good, null);
    assert.equal(result.tpot.p50, null);
    if (variant.output_tokens === null) assert.equal(result.rate, null);
    if (variant.first_ms === null) assert.equal(result.ttft.p95, null);
  }
});

test("nearest-rank percentiles retain zero values and omit missing samples", async () => {
  const { dist } = await studio;
  assert.deepEqual(dist([null, 20, 10, 30, 0].map(ms => ({ ms })), "ms"),
    { count: 4, min: 0, mean: 15, p50: 10, p90: 30, p95: 30, p99: 30, max: 30 });
  assert.equal(dist([], "ms").p99, null);
});

test("rejects disordered timestamps, bad counts and unsupported outcomes", async () => {
  const { validateV1 } = await studio;
  for (const change of [{first_ms: 99}, {last_ms: 700}, {output_tokens: -1}, {status: "bogus"}, {first_chunk_tokens: 13}]) {
    assert.throws(() => validateV1(report(step({ ...request, ...change }))));
  }
  assert.throws(() => validateV1(report(step(request), step(request))));
});

test("independent v1 clocks add their measured windows without changing request offsets", async () => {
  const { imported, stats, groups, bestGroup } = await studio;
  const run = imported(report({ ...step(request), concurrency: 1 }, step(request)), {});
  assert.equal(run.elapsed, 1.1);
  assert.deepEqual(run.rows.map(row => row.start_ms), [100, 100]);
  assert.equal(stats(run.rows, run.plan).rate, 24 / 1.1);
  const levels = groups(run.rows, run.plan);
  assert.deepEqual(levels.map(g => g.rate), [12 / 0.55, 12 / 0.55]);
  assert.equal(bestGroup(levels).level, 1);
});

test("old v1 files without targets keep their original JSON after display edits", async () => {
  const { imported, reportJson, stats } = await studio;
  const data = report(step(request));
  delete data.targets;
  const raw = JSON.stringify(data).replace('{"schema_version"', '{"seed":18446744073709551615,"schema_version"');
  const run = imported(JSON.parse(raw), {}, raw);
  assert.equal(run.plan.ttft, 500);
  assert.equal(run.plan.tpot, 40);
  run.plan.ttft = 90;
  assert.equal(stats(run.rows, run.plan).good, 0);
  assert.equal(reportJson(run), raw);
});

test("Studio sample round-trips as v2 and all attempts are accounted for", async () => {
  const { imported, reportJson, demo, groups, bestGroup } = await studio;
  const sample = demo({ prices: {}, ttft: 500, tpot: 40 });
  const run = imported(JSON.parse(reportJson(sample)), {});
  assert.deepEqual(run.rows, sample.rows);
  const levels = groups(run.rows, run.plan);
  assert.deepEqual(levels.map(g => g.level), sample.plan.levels);
  assert.equal(levels.reduce((n, g) => n + g.r.length, 0), sample.rows.length);
  assert.ok(levels.every(g => g.good <= g.rps));
  assert.ok(bestGroup(levels).good > 0);
});
