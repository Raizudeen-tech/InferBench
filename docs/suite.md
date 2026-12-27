# Run a scenario suite

A suite runs several Studio workloads against one endpoint and model. Preview validates all cases and prints the estimated request and token totals without contacting the target. The command accepts up to 32 cases.

Save a JSON file such as `suite.json`.

```json
{
  "base": {
    "name": "Latency check",
    "base_url": "http://127.0.0.1:8000/v1",
    "model": "replace-with-your-model",
    "requests": 5,
    "warmup": 1,
    "lengths": [512],
    "levels": [1],
    "max_output": 32,
    "experiment": { "workload_seed": 42 }
  },
  "scenarios": [
    { "name": "Streaming", "settings": { "stream": true } },
    { "name": "Full response", "settings": { "stream": false } }
  ],
  "sweep": {
    "mode": "paired",
    "axes": {
      "lengths": [[512], [1024]],
      "levels": [[1], [2]]
    }
  }
}
```

Named scenarios share the base plan and run in file order. Omit `scenarios` to sweep the base plan alone, or omit `sweep` to run just the named scenarios. Each sweep runs within each scenario and applies its axis values after the named settings. `paired` picks values at the same index from equal-length axes. `cartesian` tries every combination, ordering axis names alphabetically. Each axis value is a complete Studio field value, so a single `lengths` value is an array such as `[512]`. A scenario's `traffic` or `experiment` replaces the full object when supplied.

Use `settings` or axes for workload controls such as input lengths, concurrency, request counts, output caps, sampling, streaming, traffic and experiment controls. The base plan supplies the destination, provider, model and common inputs. Suite plans omit credentials, multiple routes, server hooks, sensor scraping, local monitoring and custom provider options.

```sh
inferbench suite --config suite.json
```

The example expands to four cases and estimates 24 attempts and 19,200 input and output tokens. After verifying the destination and approving the workload, pass both ceilings and a new output directory.

```sh
inferbench suite --config suite.json --run --max-attempts 24 --max-tokens 19200 --out-dir suite-results
```

The attempt ceiling includes warm-ups, preparation work and retries. Each case needs an output cap for the token estimate. Token estimates use Studio's workload calculation. The server may report different token counts because of prompt formatting, actual response lengths and cache use.

The command runs cases sequentially and saves them in Studio history under `runs` or `--data-dir`. The output directory contains `suite.json` with side-by-side summaries and relative paths to the individual Studio reports. The command also prints the manifest to stdout. Open a report in Studio or render it offline using `inferbench view suite-results/case-01.json --out case-01.html`. Ctrl+C stops the active case, saves the available results and skips the remaining cases. The suite also stops on the first incomplete case.
