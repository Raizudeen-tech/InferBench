# InferBench

Benchmark an LLM you already serve. Check how long the first visible token takes, how many requests can run at once within your latency targets, and what a run costs when you supply prices. Studio runs locally in your browser. The same executable includes the CLI and MCP server.

**[Download InferBench](https://github.com/Raizudeen-tech/InferBench/releases/latest)** · [First benchmark](#run-your-first-benchmark) · [Auto capacity](#find-your-deployments-capacity) · [Docker](#run-with-docker) · [AI agents](#connect-an-ai-agent)

## Start the dashboard

Choose a compiled package from the [release assets](https://github.com/Raizudeen-tech/InferBench/releases/latest). No Rust, Node.js, pnpm or Python installation is needed. Studio starts empty. Results appear when you run a benchmark or open your own report.

| Computer | Download for v0.4.0 | How to start |
| --- | --- | --- |
| Windows x64 | [Windows installer](https://github.com/Raizudeen-tech/InferBench/releases/download/v0.4.0/inferbench-0.4.0-windows-x64-setup.exe) | Run setup and open **InferBench** from the Start menu. |
| Windows x64 portable | [Windows ZIP](https://github.com/Raizudeen-tech/InferBench/releases/download/v0.4.0/inferbench-0.4.0-windows-x64.zip) | Choose **Extract All**, then double-click **Start-InferBench.cmd** next to the executable. |
| Mac with Apple silicon | [macOS arm64](https://github.com/Raizudeen-tech/InferBench/releases/download/v0.4.0/inferbench-0.4.0-macos-arm64.tar.gz) | In the extracted folder run `./inferbench serve`. |
| Mac with Intel processor | [macOS x64](https://github.com/Raizudeen-tech/InferBench/releases/download/v0.4.0/inferbench-0.4.0-macos-x64.tar.gz) | In the extracted folder run `./inferbench serve`. |
| Ubuntu 24.04 or newer, Debian 13+ (x64) | [Debian package](https://github.com/Raizudeen-tech/InferBench/releases/download/v0.4.0/inferbench-0.4.0-linux-x64.deb) | Run `sudo apt install ./inferbench-0.4.0-linux-x64.deb` then `inferbench serve`. |
| Fedora x64 | [RPM package](https://github.com/Raizudeen-tech/InferBench/releases/download/v0.4.0/inferbench-0.4.0-linux-x64.rpm) | Run `sudo dnf install ./inferbench-0.4.0-linux-x64.rpm` then `inferbench serve`. |
| Linux x64 portable | [Linux x64](https://github.com/Raizudeen-tech/InferBench/releases/download/v0.4.0/inferbench-0.4.0-linux-x64.tar.gz) | In the extracted folder run `./inferbench serve`. |

**Homebrew** users on Apple silicon, Intel Macs and Linux x64 can use the project tap. The [formula](https://github.com/Raizudeen-tech/InferBench/releases/download/v0.4.0/inferbench.rb) installs the compiled binary.

```sh
brew tap raizudeen-tech/inferbench https://github.com/Raizudeen-tech/InferBench.git
brew install raizudeen-tech/inferbench/inferbench
inferbench serve
```

The Windows launcher picks a free port and opens Studio. If you downloaded the whole repository on Windows x64, extract it and double-click the same launcher in the root. It verifies the bundled ZIP and refreshes the cached executable automatically.

For a manual start, run `.\inferbench.exe serve` on Windows or `./inferbench serve` on macOS and Linux. Open the printed address, usually [http://127.0.0.1:8080/](http://127.0.0.1:8080/). If the port is busy, add `--port 0`. Keep the terminal open and press **Ctrl+C** to stop Studio.

For an optional local [application gateway](docs/gateway.md), open **Gateway → Enable gateway** in native Studio. Approve the system prompt once to install it and start it now and at system boot. It runs independently of Studio without a terminal. Existing standalone gateways can connect under **Advanced**.

## Run your first benchmark

1. Choose **Quick chat** on the empty dashboard or **New benchmark** in an existing workspace.
2. In **Model**, select the protocol and enter your deployed API base URL. Enter the key here if required. Click **List models** or type the exact model ID. **Find local servers** checks only common loopback ports when you click it.
3. In **Workload**, select **Quick chat** for a single request. Under **Limits**, check the output cap, context window and timeout. For paid endpoints, add rates under **Advanced → Pricing profile** before using a spend limit.
4. Choose **Preview & Review**. Check the destination, model, maximum attempts and potential token use. The preview runs locally. **Start benchmark** sends the requests to your endpoint.
5. Read **Performance** and **Requests**. One successful reply confirms the connection. Use a repeated test to measure latency. If you want to read the reply later, enable **Save visible replies locally** under **Model** before starting.

| Deployment | Protocol | Example base URL |
| --- | --- | --- |
| Hosted chat API | OpenAI compatible | `https://inference.example.com/v1` |
| vLLM | OpenAI compatible | `http://127.0.0.1:8000/v1` |
| Ollama | Ollama | `http://127.0.0.1:11434` |
| LM Studio | LM Studio | `http://127.0.0.1:1234/v1` |

Use HTTPS for remote APIs. Use a test deployment or an approved traffic window for load testing. **Stop** cancels requests locally. A provider may still complete or bill work already sent.

### Choose a recipe

| Question | Studio | Agent recipe | Default attempts including warm-ups |
| --- | --- | --- | ---: |
| Can I get a reply? | Quick chat | `smoke` | 1 |
| How fast is one request at a time? | Latency | `latency` | 21 |
| How does performance change at 1, 2 and 4 concurrent requests? | Capacity | `capacity` | 63 |
| What concurrency meets my targets? | Auto capacity | `automatic` | Up to 147 |
| Does the provider report cache reuse? | Cache reuse | `cache` | 5 |
| Can the model find a passcode in 100,000 input tokens? | Long context | `long_context` | 1 |

## Find your deployment’s capacity

Choose **Auto capacity** after checking connectivity. Set **Maximum concurrency** in Workload. In Limits, set your time to first visible token, time per output token, minimum passing percentage, maximum error percentage, and stop limits.

- The default test starts at one concurrent request, doubles up to eight, then tests intermediate levels after a miss. It assumes higher loads are harder to serve. Use a fixed grid to check irregular performance.
- Each level gets one warm-up and 20 measured requests. At least 95% must meet **both** the 2,000 ms first-token and 50 ms per-token limits. Errors must be at most 1%, so one error in 20 fails that level. These are editable example targets.
- The highest passing level must pass again in a separate trial. By default, dispatch stops after 600 seconds or three failures across the run. A stopped run or failed confirmation leaves capacity unconfirmed. A confirmed ceiling says nothing about higher loads.
- Auto capacity requests token logprobs on supported chat protocols by default. If your provider rejects them, turn off **Request token logprobs** in **Limits** and use per-chunk usage or upload the matching tokenizer under **Workload → Advanced**. Missing first-chunk counts and single-chunk replies can leave per-token timing unavailable.

Look for **Capacity** above the report tabs. Open **Experiment** to see the evidence. Concurrency counts in-flight requests. To estimate production capacity, repeat with representative input sizes, reply lengths and traffic from a machine near the deployment. Small samples give rough tail estimates.

## Check answer quality

Choose **Quality evaluation** on the dashboard or under **New benchmark → Workload**. Import or paste your own JSONL with one question per line. Supply a `prompt` or `messages` and an `expected` answer. Choose exact text, case-insensitive containment, JSON, MMLU or AIME grading. Review the request count and output cap before starting.

Studio scores the visible replies locally. **Answer accuracy** includes request errors and unparsed answers as misses. Check **Experiment** for the grading breakdown and **Requests** for individual results. See the [dataset and worker guide](docs/evaluation.md) for the file format, CLI accuracy checks and distributed runs.

## Open earlier reports

Use **History & Compare** to revisit runs. Studio stores history in `runs/studio.sqlite3` relative to its working directory. After upgrading, run `inferbench serve --data-dir PATH` with the folder containing the previous database. The Windows launcher starts in its own folder.

Use **Export → Offline HTML** to share an interactive report, **JSON** to reopen it with **Open JSON**, or **CSV** for a spreadsheet. Open saved HTML directly in a browser. Reports can contain endpoint names, model IDs and any text you chose to save. A dash means a metric was unavailable.

## Run with Docker

Download the [Linux x64 Docker image archive](https://github.com/Raizudeen-tech/InferBench/releases/download/v0.4.0/inferbench-0.4.0-docker-linux-x64.tar.gz). With Docker running, use these commands from the download directory.

```sh
docker load -i inferbench-0.4.0-docker-linux-x64.tar.gz
docker run --rm -p 127.0.0.1:8080:8080 -v inferbench-history:/history inferbench:0.4.0
```

Open [Studio](http://127.0.0.1:8080/) and sign in as `inferbench` with the random password printed at startup. Each restart creates a new password. Keep the logs private and publish only to loopback. The named volume keeps history between runs.

Inside Docker, localhost points to the container. Use a reachable service address for your model. On Docker Desktop, try `host.docker.internal` for a server on the host. For local discovery, agent setup or Gateway on your own machine, use the native package. Developers can build the image from the checkout with `docker build -t inferbench:0.4.0 .`.

## Install a package

Installation is optional. Verify the downloaded archive against its matching `.sha256` asset using `Get-FileHash` on Windows, `sha256sum -c` on Linux or `shasum -a 256 -c` on macOS. From the extracted folder run `.\install.ps1` on Windows or `sh install.sh` on Linux and macOS. The installer checks the executable, runs a local self-test and prints its installed path. You can also run `inferbench doctor` without contacting your model.

## Connect an AI agent

Open **Agents** in Studio for guided setup. To register an installed executable on PATH, use `codex mcp add inferbench -- inferbench mcp` or `claude mcp add --scope user --transport stdio inferbench -- inferbench mcp`. Remote deployments and larger workloads need an approved profile. Keep API keys in environment variables.

### JSON CLI and MCP

Run `inferbench agent list-recipes --json` to see the available workloads. The [agent guide](docs/agents.md) covers profiles, previews, approved limits, live dashboards and offline exports.

## Advanced usage

- [Run a benchmark across multiple machines](docs/evaluation.md#split-a-run-across-machines)
- [Experiment builder and capacity criteria](docs/experiments.md) · [Suites](docs/suite.md) · [Trace replay](docs/traces.md) · [Agent sessions](docs/sessions.md)
- [Troubleshooting](docs/reference.md#understanding-failed-requests) · [Metrics and token accounting](docs/reference.md#measurement-contract) · [Original TOML runner](docs/reference.md#command-line-benchmarks)
- [Gateway for application traffic](docs/gateway.md) · [Network diagnostics](docs/network.md) · [Media](docs/media.md) · [Plugins](docs/plugins.md)

## Build from source

Contributors need stable Rust, a C toolchain, Node.js and pnpm. Build the UI before Rust so the executable embeds the current dashboard. See the [developer guide](docs/build.md) for prerequisites, testing and packaging.

```sh
pnpm --dir ui install --frozen-lockfile
pnpm --dir ui run build
cargo build --release --locked
```

Run `.\target\release\inferbench.exe serve` on Windows or `./target/release/inferbench serve` on Linux and macOS.
