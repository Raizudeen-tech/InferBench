# Workloads, reports and measurement reference

## Workload settings

- In **Quick setup**, enter multiple input sizes such as `512, 2048, 8192` to compare prompt lengths with the same generation settings. Each pairing of input length and concurrency forms a group. Requests and warm-ups apply to each group.
- Set concurrency and requests under **Workload**. In **Limits**, configure warm-up, timeout, duration, retries, latency targets and budgets. A rate target paces dispatch subject to the concurrency cap. Soak tests stop at the first request or duration limit. Stress sweeps run levels in order.
- In **Pricing**, enter provider rates in USD per million tokens. Add an hourly compute price if applicable. Choose INR and supply an exchange rate to change the display currency. Save a preset to reuse these settings.
- **Review & Run** validates the plan locally. Check the preparation count and potential spend. During a run, **Pause** prevents new dispatch while active calls finish. **Stop** cancels requests locally. An upstream server can continue processing a cancelled request.
- Use **Compare** to inspect two saved runs. Keep the workload, model and token targets consistent when comparing server settings.

### Thinking, responses and timing

In **Quick setup** or **Model**, leave **Thinking** at **Provider default** to omit the switch. **On** and **Off** send a boolean in `chat_template_kwargs.enable_thinking` for compatible chat APIs. Ollama uses the native `think` flag. Select the provider default to configure **Reasoning effort** separately. The switch records what was requested. A server may ignore or reject it.

Enable **Save visible replies locally** to keep visible replies without opting into prompt saving. The Performance tab shows a single measured reply. For a larger run, open **Requests → View reply**. Choose **Show escapes** to see leading newlines, or **Text** to download the reply. Replies can repeat private input. History, JSON and offline HTML include saved responses. CSV and agent summaries omit them. The report divides 64 MiB of text storage across planned attempts and marks shortened replies. Standalone reports count only measured requests. Older reports without saved text cannot reconstruct replies.

**First byte** measures time from dispatch to the first HTTP body data. **First visible token** measures time from dispatch to the first streamed answer fragment with non-whitespace text. Role, metadata and separate reasoning fields do not start that clock. **Byte to text** is the difference for each request with both observations. A gap can include generation, buffering or transport. It cannot identify reasoning time on its own. Non-streaming requests have no first-token time. Summary percentiles use successful measured requests with available values.

### Thinking tokens and stream diagnostics

Open **Performance → Thinking** for a smoke test or select a row in **Requests**. For multiple successful replies the panel shows P50 values separately for measured and estimated samples. A missing count stays unavailable. A provider-reported zero is displayed as zero.

- **Measured thinking tokens** come from the provider's usage breakdown. InferBench reads `completion_tokens_details.reasoning_tokens`, `output_tokens_details.reasoning_tokens`, `reasoning_tokens` and `thinking_tokens`. Completion usage can include hidden work.
- **Estimated thinking tokens** require explicit reasoning events, a successful text response, a reported completion total and a matching tokenizer. Select a tokenizer in Studio or pass `--tokenizer PATH` to `run` with a local Hugging Face tokenizer.json for the deployed model. InferBench subtracts the tokenized visible answer from the completion total before any report truncation. Formatting and special tokens can affect the difference. Tool calls, missing counts and nonpositive differences suppress estimation. Estimates never set provider usage or billing. No reply saving is required.
- **Thinking time** comes from `timings.reasoning_ms` when available. **Reasoning to answer** is the observed interval from the first explicit reasoning event to the first visible text. Interleaved reasoning after visible text invalidates the interval. The separate byte-to-text delay may include other work and buffering.
- **Thinking tok/s** uses the reported count and provider duration. Rates using an estimated count or a stream interval are labeled estimated. Zero-length intervals have no rate.
- **Stream diagnostics** show recognized reply and usage field names, counts of empty deltas before visible text and whether additional fields were omitted. Raw payloads, unrecognized field names and structured reasoning text are excluded. Empty deltas alone establish neither thinking time nor a token count.

### Understanding failed requests

The issue summary groups errors by cause and separates cancellations from failures. Select **View requests** on a cause to filter the log. Select a status or request number for HTTP status, finish reason, completion counts, timings and guidance.

An HTTP 200 response can still contain no visible answer. In **Requests**, open the status to inspect the finish reason, visible events, reasoning events and reported token usage. Reasoning events indicate that the model sent reasoning. They cannot tell you how many tokens it used.

| Outcome | What to check |
| --- | --- |
| `length_before_text` | The server reported a length limit. Clear or raise **Max output tokens** and check the remaining model context. |
| `reasoning_without_text` | The response included reasoning without a visible answer. Try lower **Model → Advanced generation → Reasoning effort** if supported. Verify that the gateway forwards the answer. |
| `no_text` with finish reason `stop` | The server stopped without returning visible content. Check stop sequences and gateway formatting. Compare with one request using **Stream responses** off. |
| `read_timeout` | The deadline expired while reading the response. Fresh Studio sessions allow 180 seconds per request. Adjust **Limits → Request timeout** as needed. |

### Token targets, cache evidence and cost

Use **Target input tokens** to change input size alone. Enter one target such as `1024` or a comma-separated list for a sweep. New Studio and agent plans allow up to 5,120 completion tokens including reasoning. The model can finish earlier. Choose **Use model defaults** in Studio to clear both reply length settings.

**Long context** sends one estimated 100,000-token prompt and checks whether the reply contains the embedded passcode. Change the input target to `200000` or `250000` for larger probes. The initial context window is 262,144 tokens. Match it to the deployment under **Limits** or with agent `settings.window` (up to 2,000,000). This is a local validation limit. It cannot enlarge the server's window. Allow space for input, chat formatting and the completion. A single recall result applies only to the tested length and depth.

Agent long-context tests need an approved profile. The default probe reserves approximately 105,127 tokens. Check token and spend limits in the preview. Larger completion caps also increase reservations for multi-request recipes. For example, the default capacity recipe estimates 354,816 tokens, above the sample profile's 150,000-token budget.

The default synthetic task asks for the meaning and usage of a word near the end of the input. Earlier versions asked for patterns in randomly generated text. Use the same prompt and generation settings for comparisons across versions.

Under **Quick setup → Limits** you can set two independent options.

- **Target output tokens** adds an approximate visible length instruction to the prompt. Leave it blank to omit the instruction. Passcode recall always requests digits only.
- **Max output tokens** limits the completion, including reasoning. Leave it blank to omit `max_tokens`, `max_completion_tokens` or Ollama's `num_predict` on measured calls. Provider limits and the model context window still apply. Generated source notes retain their separate preparation cap.

Without a completion limit, Studio cannot preview a total token count or maximum cost. It still records provider usage and calculates costs when available. Set an explicit limit before enabling a token or spend budget.

**Visible output** compares the requested length with the mean of successful measured replies that have counts. **Reached target** counts replies at or above the goal. **Requests** shows each actual count and the difference (actual minus target). InferBench uses provider usage minus reported reasoning, or an uploaded tokenizer when visible usage is unavailable. Missing counts and rough character estimates do not contribute to this comparison. A short answer can still be a successful request.

- **Input size.** Upload the matching Hugging Face `tokenizer.json` to count message content locally. Without one, synthetic prompts target approximately four characters per token. Template overhead is estimated separately. A fixed instruction may itself exceed a small target. Custom text is sent intact. Provider totals are the best evidence for the actual chat input. The output cap cannot force a model to keep generating.
- **Context lab.** Length sweeps vary the prompt size. Growing conversations send the visible assistant answer back with a follow-up until the target or turn cap is reached. Generated documents use short independent replies from the same model, join them in order, and trim or pad the result for each target. Failed preparation stops that experiment. Passcode recall checks whether the reply contains the digits hidden at the requested depth.
- **Cache lab.** Compare a fresh record with exact repeats, varied suffixes, edits at three positions, delayed repeats, intervening documents or parallel reuse. Sequential probes run one at a time. Use concurrent reuse for simultaneous calls. A faster repeat alone cannot establish a cache hit. Provider-reported positive cached tokens indicate reuse. Zero means the provider reported none. Missing evidence stays unavailable. A service can already have a warm cache before a run.
- **Accounting.** Completion includes reported reasoning. Cached input and write tokens replace the corresponding standard input charge. Reasoning replaces the corresponding output charge. Configure the same rate for categories with no price difference. Missing breakdowns use standard rates and are flagged when they affect the estimate. Missing usage totals leave billed token cost unavailable. Compute time includes preparation, pauses and drain. The long-context multiplier applies to all token rates above the input threshold.
- **Limits.** When a completion cap is set, new calls reserve estimated input plus the full output cap and the highest configured applicable token rates. Actual usage replaces reservations when known. Missing usage retains the reservation. Limits constrain new dispatch and cannot guarantee a final bill. Preview figures use targets, with preparation and retries. A provider may count more tokens. Use provider-side spending controls for hard financial limits.
- **Reporting.** Performance uses measured requests. The ledger includes warm-up, generation, cache pressure and retries. The aggregate timing window spans the first measured dispatch through the last measured completion, including intervening delays. Streaming TTFT uses the first visible text. TPOT uses a first chunk count from logprobs, cumulative usage on the first text event or a matching local tokenizer. Native Ollama can also supply load, prefill and decode durations.
- **Telemetry.** Local CPU, RAM, NVIDIA utilization, VRAM and power describe the machine running InferBench. A separate optional Prometheus URL samples selected vLLM queue, prefix-cache and KV-cache metrics. These can include unrelated traffic. Missing sensors and short runs may yield no samples.
- **Privacy.** SQLite data lives in `runs/studio.sqlite3` and uploaded tokenizers in `runs/tokenizers`. Base URLs and model IDs are included in local reports. Bearer key fields stay in memory. Prompt text, stop strings, provider options and responses are excluded by default. Advanced text saving includes them in JSON and HTML exports. Avoid secrets in URLs, prompts and custom JSON. HTTP transmits data unencrypted. Use a trusted HTTPS endpoint for sensitive requests.

### Keeping local data private

In a source checkout, keep the tracked `examples/chat.toml` generic. Copy it into the ignored `local/` directory for personal endpoints and model IDs. For authenticated CLI requests, uncomment `api_key_env` in the copy and set the named environment variable in your shell. The CLI reads the process environment. It does not automatically load `.env` files.

```powershell
New-Item -ItemType Directory -Force local
Copy-Item examples/chat.toml local/chat.toml
```

Use `runs/` for benchmark data, including exported reports, tokenizers and the SQLite database. Keep custom data directories inside ignored paths. Git ignore rules work by filename and path. They cannot protect secrets pasted into tracked source, examples or documentation. Review `git diff --cached` before committing.

## Command-line benchmarks

The following PowerShell examples use the release binary and example configuration from a source checkout. The compiled executable runs without Cargo.

```powershell
.\target\release\inferbench.exe run --config examples/chat.toml --dry-run
```

Start with one request. Substitute the actual model ID and server base URL. The runner appends `/chat/completions` and the base URL normally ends with `/v1`.

```powershell
.\target\release\inferbench.exe run --config examples/chat.toml --model YOUR_MODEL --base-url http://127.0.0.1:8000/v1 --smoke --out runs/smoke.json --html runs/smoke.html
```

The example sets `workload.smoke_max_output_tokens = 5120` for a single smoke test. If omitted, the runner keeps the configured `max_output_tokens`. Use `--max-output-tokens` to override either value. For synthetic prompts, `--input-tokens` overrides the approximate size. Preview a large request offline before sending it.

```powershell
.\target\release\inferbench.exe run --config examples/chat.toml --smoke --input-tokens 100000 --dry-run
```

The standalone runner uses the configured workload. Choose Long context in Studio or the agent API for automatic passcode scoring.

For servers that support the thinking switch, add `--thinking off`, `--thinking on` or `--thinking default` to override `workload.enable_thinking`. Add `--save-responses` or set `workload.save_responses = true` to inspect visible replies in the report.

```powershell
.\target\release\inferbench.exe run --config examples/chat.toml --model YOUR_MODEL --smoke --thinking off --save-responses --out runs/reply.json --html runs/reply.html
```

### Troubleshooting HTTP 404

- Check the exact POST URL with `--dry-run`. InferBench trims surrounding whitespace from model IDs and accepts a base URL with or without the final `/chat/completions` path. Internal control characters are rejected.
- Use `run --config examples/chat.toml --base-url YOUR_API_BASE --list-models` to query the model list without generating text. Some gateways serve chat even when the model-list route returns 404.
- For an API gateway, use the versioned base URL supplied by the administrator and pass the configured endpoint name as `--model`. A generic 404 cannot distinguish an unknown endpoint name from an incorrect route. InferBench records `model_not_found` when the server explicitly identifies a missing model.
- Use fresh output filenames for a retry. A failed request can still produce a report. Its elapsed time measures the error response and provides no inference latency.

### Running a sweep

Open `runs/smoke.html` directly. For a full sweep, review `examples/chat.toml` in the source checkout first. Its five levels send **525 requests including warm-ups**, with a maximum of 67,200 output tokens. Hosted endpoints may charge for these requests. For authentication, use the private configuration described above and pass `--config local/chat.toml`. Only use trusted endpoints. Existing output files are never overwritten.

```powershell
.\target\release\inferbench.exe run --config examples/chat.toml --model YOUR_MODEL --out runs/chat.json --csv runs/chat.csv --html runs/chat.html
.\target\release\inferbench.exe view runs/chat.json --out runs/replay.html
```

### Current behavior

- **Workloads.** Synthetic input length is approximate. Reported token counts come from the provider. For replay, change `source` to `"jsonl"`, remove `prefix` and `input_tokens`, and set `path = "prompts.jsonl"` relative to the TOML file. Use one object such as `{"prompt":"Explain how a compiler works."}` per line. Prompts cycle in file order through warm-ups and measured steps. Prepared payloads are limited to 256 MiB per step.
- **Streaming.** The runner sends `stream = true`, `max_tokens` and `temperature`. Set `include_usage = false` for servers that reject streaming usage. Without counts, timing and requests/s are still available. Reports omit the prompt, base URL and credentials. Visible replies require explicit opt-in.
- **Decode timing.** Enable `logprobs = true` when the server supports it to identify tokens in the first text event. This adds response overhead. Without that count, or when text arrives all at once, TPOT, per-request decode speed and goodput are unavailable. Aggregate output tok/s only needs reported usage. The runner subtracts reported reasoning tokens and withholds visible output counts when reasoning is streamed without a breakdown.
- **Stream completion.** Success requires visible text plus either `[DONE]` or an explicit nonempty `finish_reason` followed by clean HTTP EOF. The report records `termination` as `done` or `finish_reason_eof`. Truncated JSON or a broken connection remains a failure. If the server reports `length` before any text, consider increasing the output cap.
- **Failures.** The runner records 429s, HTTP failures, timeouts, empty output and broken streams separately. A fully failed measured step stops the sweep, saves the report and returns a nonzero exit. A fully failed warm-up aborts before measurement. Ctrl+C cancels without saving. Partial failures remain visible in the report.
- **Dashboard.** Saved reports load their configured latency targets. Changing the controls recalculates the view from the raw requests. The JSON retains the original targets and CLI summary.

## Open earlier reports

Studio renders original CLI v1 reports, Studio v2 reports and v3 experiments. Double-click a standalone HTML export, open saved JSON from **History → Open JSON**, or convert JSON with `inferbench view report.json --out report.html`. Existing self-contained HTML reports continue to work independently.

For v1 files, each concurrency step retains its own timing window. Overall throughput uses the sum of the measured windows. Reports without latency targets start at 500 ms for first token and 40 ms per output token. Changing these values recalculates goodput for display. JSON export preserves the original data and CLI summaries.

## Measurement contract

Use one monotonic origin per measured step. Record send, first nonempty visible content, last visible content and protocol completion or failure. Count reasoning, tool calls and usage separately if exposed. A role event, heartbeat, empty string or usage report does not start visible TTFT. Report human-readable time separately from the monotonic clock.

| Metric | Definition |
| --- | --- |
| TTFT, ms | First visible content arrival minus request send. Includes transport and any server queueing. Non-streaming TTFT is unavailable. |
| Prompt processing, tok/s | Per-request prefill speed from provider timings. [Ollama](https://docs.ollama.com/api/chat) uses prompt tokens less reported cache reads, divided by prompt evaluation seconds. Missing cache counts make the rate approximate. [llama.cpp](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md) uses `timings.prompt_n` and `prompt_ms` or a reported `prompt_per_second`. No new tokens or zero duration leaves the rate unavailable. |
| Input / TTFT, tok/s | Full reported input count divided by client-observed TTFT in seconds. Cache reuse, network latency, queueing and initial generation affect this ratio. It stays separate from provider prefill speed. |
| End-to-end latency, ms | Completion minus send, including trailing protocol events. Keep last-text latency separately so a delayed usage report does not inflate decode time. |
| Time to last text, ms | `content_latency_ms` spans dispatch to the last visible text event. For plain streamed text, compare this with AIPerf request latency. |
| Stream tail, ms | `stream_tail_ms` spans the last visible text to completion, including any remaining usage events and the terminal marker or clean EOF. |
| Tok/s to last text per request | `content_output_tok_per_sec` divides visible tokens by seconds to last text, including first-token latency. Compare with AIPerf end-to-end output token throughput for a plain text request. Aggregate throughput uses a separate observation window. |
| TPOT, ms/token | Time from first to last text divided by visible output tokens **after the first chunk**. With one token in the first chunk the denominator is output tokens minus one. Require a positive interval and a known, positive denominator. |
| Estimated TPOT, ms/token | When first chunk size is missing, `estimated_tpot_ms` divides the positive first-to-last text interval by visible output tokens minus one. This matches AIPerf's fallback for ordinary text streams. A bundled first chunk can make the estimate too low. Goodput, target checks and capacity exclude this estimate. |
| Decode speed, tok/s per request | 1,000 divided by TPOT in milliseconds. Compute each request's rate before taking percentiles. |
| Output throughput, tok/s | Sum of successful visible output tokens divided by seconds from the earliest measured send to the last terminal outcome. Include drain time and failed attempts in elapsed time. Never sum overlapping request durations. |
| Request throughput, req/s | Successful completions divided by that same elapsed time. Also report attempts, successes, error rates and failures by cause. |
| Goodput, req/s | Successful requests individually meeting **both** latency targets divided by elapsed seconds. Confirmed pass share uses all attempts as the denominator. Show missing timing coverage separately. |
| Inter-token latency, ms | For true token events, record each consecutive token gap. For bundled text, report inter-chunk gaps and stalls under their own labels. One network read can contain several events. |
| Additional diagnostics | Time to first byte, time to second token when observable, longest pause, input and output lengths, input tok/s, cold start, finish reasons and truncation rate. Separate server prefill, queue and decode timings from client timings. |

Report sample count, mean, min, max, P50, P90, P95 and P99 where meaningful. Use nearest rank, sorting observations and selecting rank `ceil(p × N)` for a fraction p. Avoid averaging percentiles across runs. Report failure counts alongside successful-request timing distributions so timeouts cannot quietly improve the result.

**Token accounting.** Prefer provider usage when it describes the measured text. Keep billable, reasoning and cached tokens separate. If unavailable, tokenize the fully assembled visible text using the matching tokenizer, record the source and align tokens to chunk boundaries when possible. Never count chunks or words as tokens. Missing counts stay null. Studio withholds aggregate tok/s when a successful output count is missing and withholds goodput when a success cannot be evaluated against both targets.

**Fixture for the Rust tests.** A request starts at 100 ms, receives two tokens at 200 ms, reaches 12 tokens at 600 ms and finishes at 650 ms. A concurrent request times out at 1,100 ms. Expect TTFT of 100 ms, total latency of 550 ms, TPOT of 40 ms/token, decode speed of 25 tok/s and aggregate throughput of 12 tok/s. At the sample targets the goodput is 1 req/s. The repository tests cover this in `tests/metrics.test.js`.

## Benchmark procedure

- **Baseline and sweep.** Start at concurrency 1. Double in-flight requests until throughput flattens, latency exceeds budgets, or a resource limit is reached. Refine near the boundary. Fixed concurrency replaces each completed request immediately. Use a separate open-loop test for a specified arrival rate. Record scheduled time, actual dispatch lag, drops and outstanding work so an overloaded client cannot silently lower offered load.
- **Workload matrix.** Try short chat (512 input tokens, 128 output cap), summarization (4,096 and 256), and long answer (1,024 and 512). Capture actual lengths and early stops. Replay identical prompt distributions across comparisons. Run cache-cold, warm and shared-prefix scenarios separately and disclose cache state when unknown.
- **Confidence.** Use 100 attempts per step for exploration. For capacity decisions repeat at least three times and gather thousands of requests near the limit. Show per-run variation, flag sparse tails, and report the largest tested load meeting an explicit pass-rate and error budget alongside maximum goodput.
- **Context.** Record model and server revisions, quantization, hardware, parallelism, context length, client location, network path, connection reuse and load-generator utilization. Keep raw prompts, responses, authentication headers and sensitive endpoint parameters out of reports by default.
- **Optional instrumentation.** Collect GPU utilization, VRAM, power, temperature, KV cache occupancy, queue depth, prefix hits and batch size only from available server telemetry. Integrate watts over the measurement window for joules per output token. Calculate cost per million tokens from supplied rates and billable usage, or GPU-hours from the same window. Show coverage, units and assumptions.

## CLI report v1

The current importer accepts a single workload, up to 64 strictly increasing concurrency steps. More detailed server, per-event and scheduling data can be stored separately for long runs. Additional top-level metadata can carry the reproducibility settings above.

```json
{
  "schema_version": 1,
  "source": "simulated",
  "token_source": "simulated",
  "model": "Fixture",
  "workload": "Bundled first chunk",
  "steps": [{
    "concurrency": 2,
    "requests": [
      {"status":"ok","start_ms":100,"first_ms":200,"last_ms":600,"end_ms":650,"input_tokens":100,"output_tokens":12,"first_chunk_tokens":2},
      {"status":"timeout","start_ms":300,"first_ms":null,"last_ms":null,"end_ms":1100,"input_tokens":100,"output_tokens":null,"first_chunk_tokens":null}
    ]
  }]
}
```

All four timestamps are **offsets from the same step origin** in milliseconds. For actual runs use `measured` and a token source of `provider`, `tokenizer` or `unknown`. Use null for both text times if unobserved, and for token counts that cannot be verified. Status values are `ok`, `timeout`, `rate_limit`, `http_error`, `stream_error`, `empty` and `cancelled`. A successful stream needs content and the expected protocol terminator. Disable automatic retries by default.

Run the calculation tests with `node --test tests/metrics.test.js` using a recent Node.js installation. The dashboard itself has no Node dependency.

## Reference points

- [vLLM benchmark CLI](https://docs.vllm.ai/en/stable/benchmarking/cli/) distinguishes per-request TPOT from individual streaming intervals and discusses prefix cache effects. [Serving load options](https://docs.vllm.ai/en/stable/cli/bench/serve/) cover concurrency, arrival rate and goodput.
- [NVIDIA AIPerf metric definitions](https://docs.nvidia.com/aiperf/reference/ai-perf-metrics-reference) explain bundled first chunks and timing boundaries. InferBench explicitly ends client decode timing at the last visible text. Check these boundaries before comparing tools.
- [Chat Completions streaming usage](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create) documents the optional final usage event and interrupted streams. [Ollama chat](https://docs.ollama.com/api/chat) exposes model loading, prompt evaluation and generation measurements.
