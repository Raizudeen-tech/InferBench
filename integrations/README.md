# Optional Python tools

Use Python 3.10+ from the project root. Local JSON scenarios, JSONL exports and the client need only the standard library. The standalone Rust executable works independently. Importing `integrations` never starts a run or contacts a tracker.

## Preview a scenario

Create an ignored file such as `local/experiment.yaml`. This example needs a preconfigured profile covering 63 attempts. Install PyYAML for YAML support, or provide the same object as JSON. Keep credentials in the environment of the InferBench executable.

```yaml
target:
  profile: lab
model: your-served-model
recipe: latency
settings:
  max_output: 128
  experiment:
    trials: 3
    workload_seed: 42
    cooldown_seconds: 2
```

Run `python -m integrations preview local/experiment.yaml`. Use the global option `--binary PATH` before the command to select a specific executable. Preview uses the agent's existing schema and local preview store. It makes no model calls. Review the target, expanded attempt count, token estimate and cost. After approval, `python -m integrations start PREVIEW_ID` starts that preview and prints the live dashboard. Resume polling with `python -m integrations wait RUN_ID`. Interrupted jobs are terminal. Review failures, recovery hints and export errors before drawing conclusions.

The equivalent SDK calls are below. The last three lines send traffic only when uncommented.

```python
from integrations import Client, scenario

client = Client("inferbench")
plan = client.preview(scenario("local/experiment.yaml"))
print(plan["attempts"], plan["tokens"], plan["cost"])
# job = client.start(plan["preview_id"])
# print(job["dashboard_url"])
# print(client.wait(job["id"]))
```

`Client.control(id, action)` accepts pause, resume or stop. `Client.compare(baseline, candidate)` returns differences and comparison warnings. `Client.call(operation, **data)` covers the rest of the JSON interface. Use the same preview ID to recover an uncertain start. A polling timeout leaves the worker running.

## Analyze saved reports

```sh
python -m integrations export runs/a.json runs/b.json --out runs/measurements.jsonl
python -m integrations export runs/a.json runs/b.json --out runs/timings.png
python -m integrations export runs/a.json --out runs/observations.parquet
```

PNG requires Matplotlib. Parquet requires PyArrow. Each export uses a fresh path. Versions 1–3 are supported. Reports are numbered in argument order. Numeric request observations include measured failures and distinguish dropped arrivals. Charts skip missing times. Text, endpoint addresses, identifiers and unrecognized fields are excluded. Export files preserve separate worker clocks.

Use ordinary trusted Python callables to extend dataset preparation and metrics. Scenario files cannot import executable code. Converted JSONL contains the supplied text. Keep it local and load it through Studio.

```python
from integrations import convert_dataset, summarize

def adapt(record):
    return {"prompt": record["query"], "expected": record["reference"]}

def long_replies(observations):
    return {"long_replies": sum(r["success"] and (r["output_tokens"] or 0) >= 128
                                for r in observations)}

# convert_dataset(records, "local/evaluation.jsonl", adapt)
# print(summarize(report, metrics=[long_replies]))
```

### Server and hardware telemetry

Run `python -m integrations export local/report.json --telemetry --out local/samples.parquet` or select a fresh `.jsonl` path. This produces one row per available numeric reading, with report index, seconds, source, optional device index, metric and value. Server series retain the aggregation performed by InferBench. Unknown keys and device labels are omitted. Parquet requires PyArrow.

### Explicit experiment tracking

`publish(report)` returns an allowlist of numeric counts and nearest-rank latency percentiles. Missing values are omitted. Preview the same payload with `python -m integrations track local/report.json`. Publish explicitly to MLflow, Weights & Biases or OpenTelemetry from the CLI, pass a configured SDK client to `publish`, or use an installed tracker plugin. See [Configure trackers and Python plugins](../docs/plugins.md) for setup and examples.

## Distributed fixed-concurrency experiments

Each worker uses an independent, previously configured agent home. Keep all homes outside the repository. A separate controller profile must approve the full scenario before partitioning. The example below uses two worker homes, each with its own `lab` profile. The endpoint, provider, model and prices must agree. Allocate token limits whose sum fits the controller's allowance. If the controller has a spending limit, divide that limit among workers as well. Use server-side limits for hard financial controls.

Save a scenario like this in `local/shards.json`.

```json
{
  "target": {"profile": "lab"},
  "model": "your-served-model",
  "settings": {
    "requests": 20,
    "levels": [4],
    "lengths": [512],
    "max_output": 128,
    "experiment": {"workload_seed": 42}
  }
}
```

Preview the split with `python -m integrations shard local/shards.json --home PATH_A --home PATH_B`. Add `--execute` only for an approved run. This checks the full plan and worker previews again, then launches separate agent subprocesses and prints local dashboard URLs. If a worker fails, check the individual histories before retrying. The client never relaunches failed shards.

The current implementation supports a single fixed-concurrency synthetic group, one trial, no warm-ups, retries or recipes. The example gives each worker 10 consecutive records at concurrency 2. Offsetting the workload seed preserves the unsplit record sequence. Workers start independently. Combined results pool request latency samples and counts. Throughput remains unavailable across unsynchronized clocks. Worker histories retain their individual rates. Use `python -m integrations aggregate PATH_A/report.json PATH_B/report.json` with all completed shards from one run. Aggregation rejects mismatched settings and overlapping or nonadjacent ranges. It cannot detect a missing first or last file without a full worker inventory.

### Generate, launch and collect Kubernetes Jobs

Add `--manifest local/jobs.json --image IMAGE --claim CLAIM --secret-prefix PREFIX` to the shard preview command. This writes a Kubernetes List with one Job per worker and the complete shard inventory. Manifest generation is offline.

- Use a trusted Linux image with Python, this package on the Python path and the matching `inferbench` executable on PATH. Run workers under a numeric unprivileged UID with write access to the claim. The collector needs read access to their private directories.
- Provide a private, writable ReadWriteMany claim in the destination namespace. Each Job creates its own directory exclusively before dispatch. Keep these directories while the Jobs exist. Replacement pods cannot reuse a claimed directory. Jobs use a backoff limit of zero and the pod restart policy `Never`.
- Pre-provision Secrets named `PREFIX-0`, `PREFIX-1`, and so on. Include `profiles.toml` matching the corresponding worker profile and `scenario.json` containing the original, unsplit scenario. For each credential environment variable required by those profiles, add `--auth-env NAME` when generating the manifest and include key `NAME` in each worker Secret. Keep credentials out of the scenario.
- Each worker checks its resolved plan against the reviewed preview fingerprint. Review the cluster context, namespace, image, network policy, endpoint, secrets and workload limits before launch. Use a routable, approved model endpoint for the controller and workers.

The following command creates Jobs and starts the approved workload. It uses `kubectl` with an explicit context and namespace. Keep the manifest for status and collection.

```sh
python -m integrations cluster launch local/jobs.json --context benchmark --namespace lab
```

Use `cluster status` to see each Job state. Add `--results` with a locally mounted or copied results claim to include measured requests and successes observed by the workers. Omit the context and namespace for an offline progress snapshot. Unavailable counters are `null`. Observed totals describe only workers with snapshots.

```sh
python -m integrations cluster status local/jobs.json --context benchmark --namespace lab --results local/claim
python -m integrations cluster collect local/jobs.json --results local/claim --out local/cluster-summary.json
```

Collection is offline. It checks that every reviewed shard has completed, verifies the saved report's plan and run ID and links to the original HTML and JSON. It pools request samples and leaves aggregate throughput unavailable across independent clocks. The command returns a nonzero exit status for failed or dropped requests, while still saving the completed aggregate.

Job creation can succeed for a subset of workers before returning an error or timing out. Inspect status and the histories on the claim before deciding how to proceed. Progress marked `unknown` means dispatch could have occurred. Interrupted or failed shards require an operator review of the observed usage before any newly approved run. The commands leave existing Jobs and reports in place and never replay a shard. Keep the claim and reports private.

## Local tokenizer discovery and templates

Use a trusted local snapshot with a fast tokenizer and a single template in `chat_template.jinja` or `tokenizer_config.json`. Discovery and fingerprinting use the standard library. Formatting additionally uses Transformers, Tokenizers and Jinja2. No model weights, remote model code or network lookup are needed.

```python
from integrations.tokenizers import discover, fingerprint, format_dataset

snapshots = discover("local/models")
print(snapshots)
# Select and review the exact local directory before pinning its files.
directory = "local/models/my-revision"
pin = fingerprint(directory)
records = [{"messages": [{"role": "user", "content": "What is two plus three?"}]}]
manifest = format_dataset(directory, pin, records, "local/formatted.jsonl")
```

Save the returned manifest locally. Reuse its `files` field as the second argument on subsequent conversions to reject changed files. Supply the generated JSONL to a raw Completions or TGI endpoint that accepts preformatted text. Chat servers typically apply their own template and can double-format this input. Compare the reported dataset digest with `dataset_sha256` and use the same local `tokenizer.json` with `--tokenizer`. The counts describe the converted text. A server can still add its own special tokens.

## Optional SageMaker bridge

`integrations.providers.experiment` requires boto3 and a separately configured AWS credential chain. Calling it starts a temporary authenticated loopback bridge and sends non-streaming requests to the selected SageMaker endpoint. Keep the endpoint, model mapping, transformations and region in trusted application code. A route can select a target model or variant. Its optional `encode` and `decode` callbacks map JSON requests and responses to the deployed format and back to a chat completion. The default mapping passes JSON through.

```python
from integrations.providers import Route, experiment

routes = {"alias": Route(endpoint="my-endpoint", variant="blue")}
plan = {"model": "alias", "stream": False, "requests": 1, "max_output": 32}
# After reviewing the destination and approving one billable invocation:
# experiment(plan, region="us-east-1", routes=routes, attempts=1, out="local/aws.json")
```

The bridge limits attempts including failures, disables SDK retries and uses SDK signing. Reported latency includes the local transformation and bridge. Streaming measurements are unavailable. No endpoint is created or deployed.

## Media and retrieval with a Python SDK

For a ready-to-use HTTP client, see the [media CLI](../docs/media.md). It includes an offline fixture generator, manifest validation, request budgets and bounded video polling. The Python API below also supports custom transports.

`integrations.media.Workload` times a trusted, synchronous Python function at fixed concurrency. The caller supplies the provider SDK, destination, payloads, timeouts and any job polling. Disable SDK retries to keep one invocation per operation. The preview limits function invocations, which can involve multiple network calls. These optional workloads are independent of Studio profiles, token budgets and report imports. Do not use them to bypass profile limits.

The following example uses an offline function. It exercises the data format only.

```python
from integrations.media import Case, Result, Workload

job = Workload("transcription", (Case(b"example", audio_seconds=2, transcript="one two"),))
print(job.preview())
observations = job.run(lambda payload: Result(text="one three"), operations=1)
assert observations["summary"]["word_error_rate"] == 0.5
```

Replace the function only with an approved transport that returns a completed `Result`. Exceptions and responses without the required measurements count as failures. The report excludes payloads, output content, IDs and exception text. Time covers the SDK call including any polling. Throughput counts successful work over the measured window including failures.

| Workload | Case and result fields | Metrics |
|---|---|---|
| `transcription` | Supply audio seconds and optional reference transcript. Return `text`. | Real-time factor, audio seconds/s and word error rate across graded replies using case-sensitive whitespace tokenization |
| `image_generation`, `image_edit` | Return `images` as a tuple of actual width and height pairs. | Images/s and pixels/s |
| `video_generation` | Return the final frame count in `frames`. | Generated frames/s |
| `image_retrieval` | One batch per case. Set `relevant` to a tuple of frozen ID sets and return ordered ID lists in `rankings`, one per query. | Queries/s and mean recall at `top_k` across successful queries |

## Offline tests

Run `python -B -m unittest discover -s integrations -t . -v`. Optional dependency tests are skipped when the relevant packages are absent. Set `INFERBENCH_BIN` to the absolute path of the current build to check real agent previews in temporary worker homes. The tests use temporary data and mock clients. They do not launch a benchmark or publish measurements.
