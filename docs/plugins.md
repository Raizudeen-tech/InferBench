# Configure trackers and Python plugins

The optional Python tools can inspect saved InferBench reports and pass selected data to trusted Python callables. The native executable and Studio run independently of these integrations.

## Review and publish report metrics

```sh
python -m integrations track local/report.json
```

This prints counts and nearest-rank request latency percentiles from a saved report. Missing values are omitted. The payload excludes endpoint addresses, model names, prompts, responses, identifiers and other report fields. Percentiles include successful requests with an observed metric. Review the payload before enabling a tracker.

### Publish from the CLI

Install the SDK for the selected tracker in your Python environment. Each command below makes an explicit publication using `--publish` and `--destination`. Keep credentials in the SDK's usual environment or local configuration. Replace the example destinations and run details with ones you have approved.

**MLflow** needs `mlflow` and an existing run ID. It logs metrics synchronously. `--step` defaults to zero. A local MLflow file store accepts an absolute file URI. [MLflow client documentation](https://www.mlflow.org/docs/latest/api_reference/python_api/mlflow.client.html)

```sh
python -m integrations track local/report.json --tracker mlflow --destination https://mlflow.example.invalid --run-id EXISTING_RUN --step 1 --publish
```

**Weights & Biases** needs `wandb` and an existing run within the given entity and project. It resumes that run and appends a metric record. The wrapper turns off code saving, Git capture, console capture and system statistics and metadata collection. The SDK manages its own run and transport metadata. [W&B initialization](https://github.com/wandb/wandb/blob/main/wandb/sdk/wandb_init.py) and [SDK settings](https://github.com/wandb/wandb/blob/main/wandb/sdk/wandb_settings.py)

```sh
python -m integrations track local/report.json --tracker wandb --destination https://api.wandb.ai --entity TEAM --project BENCHMARKS --run-id EXISTING_RUN --publish
```

**OpenTelemetry** needs `opentelemetry-sdk` and `opentelemetry-exporter-otlp-proto-http`. Supply the full OTLP HTTP metrics endpoint, including the receiver path. The wrapper exports one snapshot of `inferbench.*` histograms. Configure receiver headers or TLS through the exporter environment. [OpenTelemetry OTLP exporter documentation](https://opentelemetry-python.readthedocs.io/en/latest/exporter/otlp/otlp.html)

```sh
python -m integrations track local/report.json --tracker otel --destination https://collector.example.invalid/v1/metrics --publish
```

The CLI prints the same numeric payload after publication. A publication error can occur after the tracker accepts data. Check the destination before retrying.

### Publish from Python

The `publish` helper accepts clients owned and configured by the caller. Keep service endpoints and credentials in your tracker environment or local client configuration. Third-party SDKs can send additional metadata through their own mechanisms. Review their settings before connecting.

```python
import json
from pathlib import Path

from integrations import publish

report = json.loads(Path("local/report.json").read_text(encoding="utf-8"))
print(publish(report))
```

- For **MLflow**, configure the tracking URI and set an active run in your application, then call `publish(report, mlflow=mlflow)`. The helper uses the module's `log_metrics` method.
- For **Weights & Biases**, initialize a run in the intended entity and project with your chosen online or offline settings, then call `publish(report, wandb=run)`. The helper logs to that run. Finish or sync it through the SDK at the appropriate time.
- For **OpenTelemetry**, configure a meter provider with your chosen reader and exporter, obtain a meter and call `publish(report, otel_meter=meter)`. Each summary value records one histogram observation under `inferbench.<metric>`. Latency observations use `ms`. The caller controls export and shutdown.

## Register an optional plugin

A trusted installed Python package can declare entry points in its `pyproject.toml`.

```toml
[project.entry-points."inferbench.datasets"]
evaluation = "my_package.inferbench:convert_record"

[project.entry-points."inferbench.metrics"]
long_replies = "my_package.inferbench:long_replies"

[project.entry-points."inferbench.trackers"]
lab_tracker = "my_package.inferbench:send_metrics"

[project.entry-points."inferbench.endpoints"]
speech = "my_package.inferbench:speech_mapping"

[project.entry-points."inferbench.transports"]
internal = "my_package.inferbench:client_for_destination"
```

- A dataset plugin takes one local JSONL record and returns a mapping with `prompt` or `messages` and any supported dataset fields. The resulting local file can contain private text. Studio validates the records when it loads them.
- A metric plugin takes a list of allowlisted numeric observations with `success` and `dropped` flags. It returns new metric names with finite numeric values. These appear in the local summary.
- A tracker plugin takes the same numeric dictionary printed by `track`. Set up the tracker in that callable or in its package configuration. The callable controls its own destination and side effects.
- An endpoint plugin receives the workload kind and returns two functions. The first converts a case payload into a provider request. The second converts a completed response into an `integrations.media.Result`.
- A transport plugin receives an explicit destination and returns a synchronous function that submits one request. The function controls authentication, timeout, polling and retries. Use trusted installed packages. They run with the Python process's permissions.

```sh
python -m integrations plugins
python -m integrations convert-dataset local/in.jsonl --plugin evaluation --out local/evaluation.jsonl
python -m integrations summarize local/report.json --metric long_replies
python -m integrations track local/report.json --tracker lab_tracker --publish
```

`plugins` reads installation metadata. A command imports the explicitly selected plugin. The names `mlflow`, `wandb` and `otel` select the built-in trackers. `track` without `--publish` previews the payload without loading a tracker. Scenarios are data files and cannot select Python code. The SDK also supports directly passing trusted callables to `convert_dataset`, `summarize` and `publish`.

### Compose a request template and transport

`json_template` preserves the types of the selected top-level fields. It copies literal values and never evaluates code. The same helper can supply a SageMaker route's `encode` or `decode` function.

```python
from integrations.media import Result
from integrations.providers import json_template
from integrations.plugins import run_workload

def speech_mapping(kind):
    if kind != "transcription":
        raise ValueError("Choose transcription")
    encode = json_template({"audio": {"$field": "clip"}, "language": "en"})
    return encode, lambda response: Result(text=response["transcript"])

# After previewing a Workload with one approved transcription case:
# run_workload(job, operations=1, endpoint="speech", transport="internal",
#              destination="approved-speech-service")
```
