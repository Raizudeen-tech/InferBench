# Convert a local trace for replay

Run the converter from the repository root with an installed InferBench binary. Use an excerpt with up to 10,000 rows and no more than 16 MB of source data. Keep traces, generated plans and reports in an ignored directory. A generated plan can contain every recorded message and tool argument in plain text.

```sh
inferbench trace --input local/excerpt.jsonl --out local/replay.json --speed 2
```

Conversion is offline. It leaves the model and API base URL blank. Fill in `model` and `base_url` in the generated plan, check the `window` against the deployed context length, then inspect the workload locally.

```sh
inferbench experiment --config local/replay.json --dry-run
```

Review the generated requests, limits and destination before running a benchmark. To collect results with an approved target, run the following command.

```sh
inferbench experiment --config local/replay.json --out runs/replay.json --html runs/replay.html
```

The first arrival is at zero. Speed 2 halves the interval between arrivals. The default speed of 1 preserves recorded spacing. The last arrival must fall within 24 hours. Records must already be in arrival order. The converter fails on invalid rows, zero output lengths, a dataset exceeding 8 MB after expansion, or an existing output file.

The plan starts with one concurrent request, no warm-up, and a queue limit of zero. If a request is due while all slots are busy, the scheduler records a drop. Increase `levels` and `traffic.queue_limit` only within approved limits. Inspect drops and dispatch lag before interpreting throughput. Recorded response lengths set maximum output caps. Generated replies may end earlier.

## Supported formats

Check timing and potential prefix reuse without writing a plan or contacting a server.

```sh
inferbench trace --input local/excerpt.jsonl --session 7 --check-only
inferbench trace --input local/lengths.jsonl --prefix-pool 8 --prefix-block 64 --break-every 5 --check-only
```

`--session` selects rows with a matching numeric or string `session_id`. Include all parents in the same session. For length-only records, `--prefix-pool` replaces recorded hash IDs with a deterministic binary tree. Each request cycles to the next user. The first block is shared, followed by branch blocks and a user-specific leaf where the input length permits. `--prefix-block` sets words per block. `--break-every N` gives every Nth request a separately seeded input.

Both conversion and validation print a JSON summary. For synthetic inputs, `reusable_prefix_words` counts each request's longest common prefix with any preceding synthetic request. `potential_prefix_pct` divides the sum by the number of synthetic words. This is an optimistic prefix estimate with no eviction, request overlap or tokenizer effects. A recorded text trace has no synthetic percentage.

| Source | Import rules |
|---|---|
| [Mooncake FAST’25](https://github.com/kvcache-ai/Mooncake/blob/main/FAST25-release/README.md) | JSONL with `timestamp` in milliseconds, `input_length`, `output_length` and optional `hash_ids`. Equal block IDs generate equal synthetic blocks. The default block size is 512 words and can be overridden with `block_size`. |
| [BurstGPT](https://github.com/HPMLL/BurstGPT/blob/main/README.md) | CSV with a header containing `Timestamp` in seconds, `Request tokens` and `Response tokens`. Use the files with failed requests removed. The reader expects scalar columns, without embedded commas or line breaks. Session and model columns are ignored. |
| [Bailian](https://docs.nvidia.com/aiperf/v0.13.0/tutorials/datasets-inputs/profile-with-bailian-traces) | Text JSONL with `chat_id`, `timestamp` in seconds, input and output lengths. Parent IDs must occur earlier in the excerpt, with -1 identifying a root. Set `block_size` if the hash IDs represent blocks other than 16 words. |
| [Baseten](https://docs.nvidia.com/aiperf/latest/benchmark-modes/baseten-trace-replay) | Export Parquet rows locally to JSONL first. Provide `timestamp_start_unix_ms`, `prompt` and `output_tokens`. This path uses the recorded prompt. |

For length-only traces each synthetic word occupies four bytes. The actual deployed tokenizer and chat template determine input token counts. A repeated prefix shows potential reuse. Verify cache hits using provider-reported usage.

## Branching sessions and tools

Use [live agent sessions](sessions.md) when follow-up requests should depend on actual replies. The converter below preserves a recorded conversation.

In a JSONL session, supply a unique `id` per turn, `max_tokens` and either `prompt` or a `messages` array containing just that turn's additions. Record the parent's `answer` or assistant `tool_calls` to enable child turns. Include tool results as messages with role `tool` and the matching `tool_call_id`. An optional array of `tools` supplies definitions for the current request.

```jsonl
{"id":"root","timestamp_ms":0,"duration_ms":200,"prompt":"Name one color.","answer":"Blue","max_tokens":8}
{"id":"left","parent_id":"root","think_ms":100,"prompt":"Spell it.","max_tokens":10}
{"id":"right","parent_id":"root","think_ms":250,"prompt":"Translate it.","max_tokens":10}
```

The two children arrive at 300 and 450 milliseconds at normal speed, each inheriting only the root history. The converter validates parent order and rejects explicit child timestamps earlier than the parent's recorded completion plus think time. Unspecified duration and think time default to zero. Replay uses the recorded history and a fixed schedule. It does not wait for live replies or execute tools.
