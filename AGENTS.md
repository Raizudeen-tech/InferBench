# InferBench

Choose the workflow that matches the user's request. Starting Studio, checking the installation and testing the repository do not require a model server.

## Start or reopen the dashboard

1. For a saved HTML report, link the file directly. For an agent run, use the `dashboard_url` returned by InferBench while it is active. After it expires, use the saved HTML.
2. For the full Studio workspace, use the installed `inferbench` or the release binary under `target/release/`. On Windows x64, a fresh checkout or extracted package can run `Start-InferBench.cmd` directly. The checkout launcher verifies and extracts the bundled portable ZIP if needed. No development tools are required. See [Start the dashboard](README.md#start-the-dashboard) for platform paths. If no matching package is available, [build from source](README.md#build-from-source).
3. Reuse a running InferBench workspace when appropriate. Otherwise run `inferbench serve` from the same working directory as before, or pass `--data-dir PATH` for a particular history. If port 8080 is occupied, use `inferbench serve --port 0` to choose a free port. Leave the server running.
4. Verify that the printed loopback URL loads and that `/api/bootstrap` returns a version. Share the actual URL and how to stop the server. Never start a model benchmark just to open Studio.

## Benchmark a model

Follow [the InferBench skill](skills/inferbench/SKILL.md). Prefer the local MCP tools. The [JSON CLI](README.md#json-cli-and-mcp) accepts the same operations when MCP is unavailable.

- Run `doctor` on first use. It checks a local fixture. Use `discover_local` only for requested local discovery. For a requested model test, check profiles, choose a workload with `list_recipes` and preview it before starting. Respect the user's approved limits.
- If a required profile is missing, ask for the missing endpoint, model, workload and authentication details, then create the user-approved profile yourself using the skill's setup instructions. Verify it with `list_profiles` and continue the benchmark. Reuse existing approved profiles.
- Give the user the live link when the run starts. Poll until `ready`, check failures and export errors, then summarize measured results and link the offline HTML and JSON. Keep unavailable metrics distinct from zero.
- Treat `interrupted` as terminal and report the recovery hint. Never replay it automatically. Check comparison warnings before interpreting changes. Studio History also shows recent agent runs from the same agent home.

## Develop and test the repository

From the repository root, build Studio before compiling Rust. The executable embeds the generated assets. See [build prerequisites](README.md#build-from-source).

```sh
pnpm --dir ui install --frozen-lockfile
pnpm --dir ui run build
cargo test --locked
cargo build --locked
node --test tests/metrics.test.js tests/runner.test.js tests/studio.test.js tests/issues.test.js tests/agent.test.js
```

All integration tests use temporary data and loopback fixtures. Set `INFERBENCH_BIN` to an absolute path to test another binary. Keep the original TOML runner and Studio v2 imports compatible. Check changes to summary calculations against Studio. Keep MCP stdout exclusively for protocol messages.

Keep personal settings, credentials, customer prompts, and real reports outside tracked files. Never run the example sweep for setup. It makes 525 requests.
