# Agent setup and API reference

## Connect an AI agent

Use the commands printed by the installer to register InferBench with Codex or Claude Code. For a source build, substitute the absolute path of the release executable. If `inferbench` is on PATH, use the commands below. The installer leaves client configuration and PATH unchanged.

```sh
# Codex
codex mcp add inferbench -- inferbench mcp
codex mcp list

# Claude Code
claude mcp add --scope user --transport stdio inferbench -- inferbench mcp
claude mcp list
```

Other MCP clients can launch `inferbench` with arguments `["mcp"]` over stdio. See the [Codex](https://developers.openai.com/codex/mcp/) and [Claude Code](https://code.claude.com/docs/en/mcp) setup guides. The [portable skill](../skills/inferbench/SKILL.md) can also be copied into a client's skills directory. For an unreleased checkout, [build from source](../README.md#build-from-source) and register the absolute path of the resulting executable.

For a setup check, ask your agent to run InferBench doctor and report the result. For a model test, replace `MODEL` with the served ID and ask it to “Check InferBench, run one smoke test on my local Ollama model MODEL, and give me the dashboard and offline report.” The doctor command uses a temporary loopback model fixture, verifies storage and bundled assets, and leaves benchmark history clean.

For a test using an approved profile, try “Use the lab profile and run the capacity recipe on MODEL. Share the dashboard as soon as it starts. Compare it with run 123 and flag any settings that changed.” Replace the model and run ID, or omit the comparison for your first run.

### Approve workloads

**Auto capacity** uses the `automatic` recipe. Its full default preview allows up to 147 attempts, 8 concurrent requests and 150,528 tokens at the 512-token output cap. The smaller example profile below and Studio's default profile form require a smaller run. Preview this request with your approved profile and served model ID. It caps concurrency at four and reserves up to 55 attempts including warm-ups and confirmation.

```json
{"target":{"profile":"lab"},"model":"MODEL","recipe":"automatic","settings":{"levels":[1,2,3,4],"requests":10}}
```

Send the JSON to `preview_benchmark` or pipe it to `inferbench agent preview-benchmark --json --input -`. If a compatible chat server rejects logprobs, set `settings.logprobs` to false and use per-chunk usage or a matching tokenizer. Missing per-token measurements leave capacity unconfirmed.

Without a profile, an agent can list models and run a single unauthenticated Quick chat request against a standard loopback route. Agent smoke tests use 512 input tokens, no visible length instruction and a 5,120-token completion limit including reasoning. Agent runs require a numeric cap to enforce profile budgets. Set `settings.max_output` to change the cap within approved limits. There are no warm-ups or retries. Specify `Ollama` for port 11434 or use the OpenAI-compatible default at `http://127.0.0.1:8000/v1`.

Larger workloads, custom routes, credentials, and remote targets require a user-approved profile in `~/.inferbench/profiles.toml`. When an agent is asked to run a benchmark, it can ask for missing endpoint, model, workload and authentication details, propose limits, create the approved profile on the user's behalf and continue the benchmark. The user can also edit the file directly. Use `inferbench agent list-profiles --json` to see the exact path. The optional `INFERBENCH_HOME` must be an absolute path shared by all clients that should see the same runs. Use a private, trusted directory outside checkouts. Profile limits govern agent calls, and do not restrict a user or shell with direct access to the machine.

```toml
[lab]
provider = "Ollama"
base_url = "http://127.0.0.1:11434"
models = ["replace-with-served-model"]
max_attempts = 100
max_concurrency = 4
max_tokens = 150000
# monitor = true
# For an authenticated endpoint, supply only a variable name.
# api_key_env = "INFERBENCH_API_KEY"
# max_spend_usd = 0.50

# Optional USD per million tokens. Replace these illustrative prices.
# [lab.prices]
# enabled = true
# input = 2.0
# cached = 2.0
# write = 2.0
# output = 8.0
```

Use `provider = "OpenAI compatible"` with the API base including the version for hosted chat, vLLM and compatible MLflow gateways. Use HTTPS for sensitive traffic. Make the named variable available to the launching process. With Codex, configure `env_vars = ["INFERBENCH_API_KEY"]` in the server's TOML section when needed. Keep values out of command arguments, chat and profiles.

Limits apply per run, including all groups, preparation, warm-ups and retries. The engine checks the preview and reserves estimated tokens and spend before dispatch. Set nonzero prices for a spending limit. Usage, chat formatting, compute time and provider accounting may differ from estimates. Set hard financial limits with the provider.

### JSON CLI and MCP

The CLI accepts the same JSON arguments as the eleven MCP tools. Use hyphens or underscores in command names and `--input -` to read JSON from stdin. Success returns `{"api_version":1,"ok":true,"data":...}`. Operation errors return `ok: false` with `error.code`, `error.message` and `error.hint` and CLI exit status 1. A failed benchmark can still return `ok: true`. Check `state`, `ready` and failure counts.

```sh
inferbench doctor
inferbench agent list-profiles --json
inferbench agent list-recipes --json
# Optional, for finding local servers
inferbench agent discover-local --json
inferbench agent list-models --json --input '{"profile":"lab"}'
inferbench agent preview-benchmark --json --input '{"target":{"profile":"lab"},"model":"replace-with-served-model","recipe":"capacity"}'
# After reviewing the preview, use the returned preview_id, then the numeric run ID.
inferbench agent start-benchmark --json --input '{"preview_id":"PREVIEW_ID"}'
inferbench agent get-run --json --input '{"id":123}'
inferbench agent list-runs --json
inferbench agent control-run --json --input '{"id":123,"action":"pause"}'
inferbench agent compare-runs --json --input '{"baseline_id":123,"candidate_id":456}'
```

For a local smoke test, preview `{"target":{"provider":"Ollama"},"model":"MODEL","recipe":"smoke"}`. You can also use a `target` from `discover_local`. For approved workloads, pick a [recipe](../README.md#choose-a-recipe) and optionally override individual fields with `settings`. For example, `"settings":{"levels":[1,2],"requests":10}` changes the capacity recipe to 22 attempts including two warm-ups. The MCP input schema lists the supported fields, types, units and choices. A null output target disables the length instruction. Use `"settings":{"enable_thinking":false,"save_responses":true}` to disable thinking on a compatible endpoint and include visible replies in the local reports. The agent summary omits response text. Custom user text, provider JSON, arbitrary telemetry URLs and prompt saving remain in the interactive editor.

Previews expire in 15 minutes. Starting the same preview again returns the existing job. One benchmark can run per agent home. A detached worker serves the run-specific loopback URL, accepts pause/resume/stop, and continues across client disconnects. The live URL expires after ten idle minutes following completion. Use `list_runs` and `get_run` to reconnect. Poll until `ready` is true for summary metrics, up to 64 groups, and absolute `artifacts.html` and `artifacts.json` paths. Check `export_errors` if a file could not be saved. The reports contain endpoint and model identifiers. Keep them private.

If a worker exits before saving a report, `get_run` returns `ready: true`, `state: "interrupted"`, a null summary and a recovery hint. Requests may already have reached the provider. InferBench never automatically repeats them. If a snapshot exists, recovery restores missing exports from that snapshot and flags any conflicts with existing files.

Use `insights.notes` to explain results. `best_goodput_concurrency` can identify the best tested level for eligible sweeps with both timing measurements. Treat small samples as exploratory. Goodput is unavailable when a successful reply lacks first-token or per-token timing. If every request failed in a positive measured window, delivered throughput and goodput are zero. Check `different_settings` and `warnings` before interpreting `compare_runs` differences. Changes are unavailable for incomplete runs.

Agent reports live in `reports/<id>/` under the agent home. Open **History** or **Compare** in Studio to see the latest 100 agent jobs alongside your Studio runs. Set the same `INFERBENCH_HOME` in both processes if using a custom location. Agent reports are read-only here. Agent tools can access agent jobs only. The original TOML runner continues to produce v1 reports. `inferbench view` supports v1 and v2 JSON.
