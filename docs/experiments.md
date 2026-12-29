# Repeatable experiments

Studio and the native `experiment` command use the same validator and runner. Advanced plans produce v3 JSON. The original TOML runner continues to produce v1. Studio still opens v1 and v2 files. Existing reports cannot provide timings that were never observed.

## Preview a capacity search without a model

Save this JSON as `local/capacity.json`. This example uses a placeholder model and loopback address. Preview reads local inputs and sends no requests.

```json
{
  "name": "Capacity example",
  "base_url": "http://127.0.0.1:8000/v1",
  "model": "replace-with-model-id",
  "monitor": false,
  "lengths": [512],
  "levels": [1, 2, 4, 8],
  "requests": 20,
  "warmup": 1,
  "max_output": 128,
  "stream": true,
  "logprobs": true,
  "ttft": 1000,
  "tpot": 100,
  "experiment": {
    "search": "adaptive",
    "trials": 5,
    "workload_seed": 42,
    "cooldown_seconds": 2,
    "confidence_pct": 5,
    "min_trials": 3,
    "min_pass_pct": 95,
    "max_error_pct": 1,
    "latency_ms": 10000
  }
}
```

```sh
inferbench experiment --config local/capacity.json --dry-run
```

The preview reserves up to 400 measured requests and 20 warm-ups across four levels and five trials. This is an upper bound even if early stopping skips work. At 20 requests a single failure is 5%, above the example's 1% limit. Use larger samples for tail latency and low error thresholds. Check whether the model supports log probabilities. A matching local tokenizer can help measure visible tokens if the server lacks counts.

In Studio, enter concurrency levels in **Workload**, then choose trials, seed and search under **Limits → Advanced → Experiment builder & datasets**. Review the destination, attempts, token estimate and optional controls before starting. The **Experiment** tab shows measured levels, pass criteria, trial counts, intervals and trade-offs.

For a user-operated CLI run, replace the placeholder values, preview again, and run only after approving the workload and destinations. The following command sends traffic.

```sh
inferbench experiment --config local/capacity.json --out local/report.json --html local/report.html
```

Use `--api-key-env NAME` for authentication. Never place credentials in a plan. Choose fresh output paths. The CLI also keeps local history under `--data-dir` (default `runs`). An agent should use profile-backed preview and start operations with the nested `settings.experiment` and `settings.traffic` fields. The native command accepts a direct Studio plan and does not enforce agent profiles.

## How to interpret search results

- **Grid** crosses input lengths and concurrency levels. **Paired** zips equal-length lists.
- **Auto capacity** uses consecutive levels from 1 to a ceiling of up to 64. It doubles the concurrency after each pass, then bisects the remaining range on a miss. It requires a positive duration, output cap, warm-up and independent confirmation. Preview includes the longest possible search path.
- **Adaptive** starts at the lowest level and uses binary search. It assumes higher concurrency is harder to sustain. Use a grid when performance is nonmonotonic.
- **Confirmation trials** apply to adaptive and Bayesian searches. Set `experiment.hold_trials` from 1 to 100 to reserve a separate group at the highest passing level for each input length. Every confirmation trial runs in full, including its own warm-up. When confirmation is enabled, an incomplete or failed confirmation leaves capacity unconfirmed. The search results remain available. Zero disables confirmation.
- **Bayesian** uses a Gaussian process on log concurrency to select the next approved level by upper confidence bound. It scores qualifying levels by mean goodput and other levels at zero. Set `search_budget` to cap distinct levels per input length. Zero tries all levels. The budget affects the preview, including tokens, warm-ups and retries.
- **Capacity** is the highest tested qualifying concurrency for each input length. Every trial must meet the configured success and error criteria. The same successful request must satisfy first-visible latency, time per output token and any end-to-end limit. Missing required timing prevents qualification. A run needs a complete fixed-concurrency or stress group, at least two measured requests and at least one per slot. Scheduled loads, incomplete runs and untested levels cannot establish capacity.
- **Pareto frontier** identifies qualifying groups for which no other qualifying group at the same input length improves mean goodput or pooled P95 latency without worsening the other. These comparisons describe samples. Confidence intervals can overlap.
- **Trials** restart the workload and warm-up for each level. An explicit workload seed controls synthetic input generation independently of the generation seed. Enable `vary_seed` to change inputs between trials. Cooldown applies between trials. A 95% Student t interval uses sample variance of available independent trial rates. Fewer than two rates give no interval. When `confidence_pct` is positive, stopping requires at least `min_trials` fully successful trials and a relative half-width within the target for requests/s. Repeated looks and shared server state can affect coverage. Treat the interval as descriptive.
- **Timing windows** span the first measured start through the last measured end in a trial. They include overlapping requests and failures. Trial rates exclude cooldowns. Whole-run rates can include gaps between groups. Time slices group measured requests by start time. Percentiles come from observations, never averages of percentiles.

## Replay traffic and local data

For several named scenarios or paired and Cartesian sweeps over multiple settings, preview a [scenario suite](suite.md). To branch on an actual reply or simulate a tool call with a fixed result, select [live agent sessions](sessions.md).

The **Connections and streamed usage** controls are opt-in. `no_reuse` requests a fresh HTTP/1.1 connection per dispatch. `session_header` sends a generated identifier for related turns and retries. `continuous_usage` asks supporting chat servers for `continuous_usage_stats` so cumulative first-chunk counts can be observed. It requires streaming and usage. Servers that reject this extension should use standard usage reporting.

For open-loop load, set `load` to `rate`, set `rps`, and select `traffic.arrival` from `fixed`, `poisson`, `gamma` or `schedule`. Scheduled replay takes one nondecreasing `schedule_ms` offset per measured request. A full queue drops an arrival without dispatching it. A queue limit of zero permits no waiting. Inspect drops, dispatch lag and actual requests before attributing a slowdown to the server. The [trace converter](traces.md) prepares local recordings for replay.

Use `--dataset PATH` with JSONL or import records in Studio. Use Unique mode, one input length and no custom prompt, system text or visible length target. Provide enough rows for the larger of warm-up and measurement, or enable `dataset.wrap`. A seeded shuffle is optional. The following lines are separate records.

```jsonl
{"messages":[{"role":"user","content":"Reply with just 7."}],"expected":"7","max_tokens":8}
{"question":"Which number is even?","choices":["1","2","3","5"],"answer":1}
{"problem":"Compute 3 squared.","answer":"009","grading":"aime"}
```

The importer accepts a bounded set of request options. Records cannot choose a different model, stream mode or destination. For a weighted synthetic mix, use `"dataset":{"mix":[{"input":128,"output":16,"weight":3},{"input":512,"output":64,"weight":1}]}` in place of JSONL. Output sizes are caps. Token and cost projections use the largest input and plan cap. Local data and expected answers are omitted from the exported plan. The SHA-256 digest identifies the input. Response capture can retain sensitive content, including echoed questions. Keep source files, converted plans and reports private.

## Offline regression checks

```sh
inferbench analyze local/report.json --min-successes 100 --max-p95-ms 10000 --max-error-pct 1 --min-capacity 2
inferbench analyze local/report.json --baseline local/baseline.json --max-throughput-loss-pct 5
```

Analysis accepts Studio v2 or v3. It prints JSON and returns a nonzero exit status for an unmet gate or missing required metric. The error gate includes dropped arrivals. Capacity must pass at every reported input length. The throughput gate needs completed, comparable, unredacted reports with positive baseline throughput. Review sample sizes and actual trial counts before interpreting differences.

## Feature coverage

The numbers below refer to the 34 capabilities in the AIPerf comparison. Optional tools are documented in [integrations](../integrations/README.md).

| # | Implementation and boundaries |
|---|---|
| 1 | Repeated trials, workload seeds, cooldown, convergence and trial-rate intervals. |
| 2 | Local JSONL, histories, bounded request fields, shuffle and wrap. |
| 3 | Timestamp replay with monotonic scheduling, lag, queue counts and drops. |
| 4 | Fixed, Poisson and gamma arrivals, rate phases and separate rate and concurrency ramps. |
| 5 | Weighted input and output size pairs and [seeded media fixtures](media.md#generate-synthetic-workloads-offline) with mixed sizes and batch counts. |
| 6 | Adaptive capacity search with pass, error and latency limits. Optional confirmation trials recheck the highest passing level. |
| 7 | [Named suites](suite.md), Cartesian and paired parameter combinations, budgeted Bayesian concurrency search and a latency versus goodput frontier. |
| 8 | Warm-up count, concurrency, pacing and duration limits, settling, phases and drain grace. |
| 9 | Studio can wait for GET /health, POST /reset_prefix_cache and bracket a run with POST /start_profile and /stop_profile. Controls are same-origin and opt-in. Cache resets can affect other users. |
| 10 | SHA-256 pinned tokenizer files. Optional local snapshot discovery and text chat template conversion. |
| 11 | First generated and visible events, second chunk, gap distributions and stalls of at least 250 ms. Up to 4,096 sampled gaps per stream. Token gaps require independent evidence of one token per visible event. |
| 12 | Visible and full decode windows, end-to-end output rates and token throughput. Availability depends on usage and stream evidence. |
| 13 | Fixed time slices, variance, standard deviation and confidence bounds. |
| 14 | [Connection reuse, DNS, setup-adjusted timings, headers and body reads](network.md). A separate direct HEAD probe isolates TCP, TLS, header write and response wait. Normal requests combine upload and header wait. |
| 15 | Provider and local token comparisons, optional audio, tool and prediction usage. |
| 16 | Reported speculative draft and acceptance counts, steps and histograms. Billing predictions remain separate. |
| 17 | Selected Prometheus and DCGM metrics with separate optional JSONL or Parquet sample export. |
| 18 | GPU temperature, utilization, power and energy efficiency when sampling covers enough of the measured window. |
| 19 | Delayed cancellation of a fraction of requests, failure stops and prefill limits. |
| 20 | Local ShareGPT conversations, instruction records and question or problem datasets. No automatic downloads. |
| 21 | [Offline trace conversion](traces.md), validation, time scaling and session filtering for supported Mooncake, BurstGPT, Bailian and Baseten formats. |
| 22 | Recorded or live session histories, turn limits, think times and session start pacing. |
| 23 | [Live reply-dependent branches and simulated function calls](sessions.md). Tools are local fixtures. The model never runs code. |
| 24 | Recorded prefix blocks, synthetic user prefix trees and pools, controlled breaks and theoretical prefix reuse estimates. |
| 25 | Per-record exact, MMLU and AIME grading alongside timing. |
| 26 | OpenAI-compatible chat, Completions, Responses, Ollama, Anthropic and TGI adapters. Optional [typed JSON templates](plugins.md#compose-a-request-template-and-transport) for custom SDK and SageMaker mappings. |
| 27 | Text embeddings and reranking plus optional [batched image retrieval](media.md#image-retrieval-contract) with recall at K. |
| 28 | Inline PNG, JPEG, WebP, WAV or MP3 in compatible chat records. Token estimates cover text. The optional [media CLI](media.md) supports vision, transcription, image generation and editing, and video generation with bounded polling. |
| 29 | Synthetic round-robin routing without keys, custom options, pricing or server controls. Connection and session controls. Optional signed non-streaming SageMaker bridge. |
| 30 | Optional fixed-concurrency workers, [Kubernetes launch, monitoring and result collection](../integrations/README.md#generate-launch-and-collect-kubernetes-jobs). Independent clocks preclude pooled throughput. |
| 31 | Optional [numeric tracker CLI](plugins.md) for MLflow, Weights & Biases and OpenTelemetry. Publishing requires an explicit destination and opt-in. |
| 32 | Offline HTML, CSV and JSON, PNG charts and optional JSONL and Parquet exports. |
| 33 | Python client, YAML scenarios, [installed plugin entry points](plugins.md), custom SDK transports and SageMaker mappings. Extension code stays outside the native app. |
| 34 | Native chat with turn feedback, offline trace analysis, experiment and suite preview, network probe and regression checks. |
