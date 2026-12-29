# Evaluate answers and distribute work

## Prepare your questions

In Studio, choose **Quality evaluation** and set the endpoint and model. In **Workload**, load a UTF-8 JSONL file or paste one object per line. Use up to 10,000 questions and 8 MB. Blank lines are ignored. This example illustrates the format. Studio never loads it automatically.

```json
{"prompt":"Return the capital of Peru, just the name.","expected":"Lima"}
{"prompt":"Return a JSON object with count equal to two.","expected":"{\"count\":2}","grading":"json"}
```

| Grading | How a reply passes |
| --- | --- |
| `exact` (default) | The trimmed reply matches the trimmed reference, including case. |
| `contains` | The reply contains the reference, ignoring case. Negated answers can also match. |
| `json` | The whole reply parses as JSON and equals the JSON encoded in the reference string. Object key order is ignored. |
| `mmlu` | The reply selects the expected A–D letter. A question with four `choices` also accepts a zero-based integer `answer`. |
| `aime` | The reply is the expected integer from 0 to 999. Leading zeroes and boxed integers are accepted. |

Only the prompt or message history and request settings go to the model. Reference answers are evaluated locally and omitted from reports. Keep the original dataset to repeat a run. Avoid putting secrets in prompts, saved replies or run labels.

For the CLI, save a plan as `plan.json`, replacing the endpoint and model. This example sets a global concurrency of two and a 128-token output cap per request.

```json
{"model":"your-model-id","base_url":"https://inference.example.com/v1","levels":[2],"max_output":128,"monitor":false}
```

```sh
inferbench experiment --config plan.json --dataset questions.jsonl --quality --dry-run
inferbench experiment --config plan.json --dataset questions.jsonl --quality --out scored.json --html scored.html
inferbench analyze scored.json --min-accuracy-pct 90
```

Preview sends no inference traffic. Review it before running the second command. For an authenticated deployment add `--api-key-env MODEL_API_KEY` to the execution command and set that environment variable locally. The quality flag derives the request count from the file. The accuracy check exits unsuccessfully if the report is incomplete, any planned measurement lacks a grade, or the score falls below the specified percentage. Transport errors and unparseable answers count as misses.

## Split a run across machines

Use the same InferBench version, plan, dataset bytes and new run ID on each trusted host. Each machine needs direct access to the same model endpoint. Keep credentials local. Workers run independently, so assign each index to exactly one host. Starting a worker twice sends its requests twice. The collector can detect duplicate reports only after the run.

Use 2–64 machines and one fixed concurrency level at least as large as the worker count. Use at least as many requests as concurrent slots. Choose unique generated inputs or ordered JSONL, with no warm-up, retries, repeats or cycling. For generated prompts omit both dataset flags and set `requests` in the plan. For ungraded JSONL omit `--quality` and set `requests` to the number of records.

Preview on each host, substituting its own index. Verify the common plan digest, destination, per-host limits and total attempt count. In the example, both hosts share two concurrent slots and split the questions by alternating lines.

```sh
inferbench experiment --config plan.json --dataset questions.jsonl --quality --workers 2 --worker 1 --run-id eval-01 --dry-run
inferbench experiment --config plan.json --dataset questions.jsonl --quality --workers 2 --worker 2 --run-id eval-01 --dry-run
```

Run the first command below on host one and the second on host two. To coordinate dispatch, synchronize system clocks and add the same `--start-at-ms` Unix timestamp in milliseconds to every command, up to 24 hours ahead. There is no readiness barrier. Stop each running worker with Ctrl+C if necessary.

```sh
inferbench experiment --config plan.json --dataset questions.jsonl --quality --workers 2 --worker 1 --run-id eval-01 --out one.json
inferbench experiment --config plan.json --dataset questions.jsonl --quality --workers 2 --worker 2 --run-id eval-01 --out two.json
```

Copy the reports back to one machine. Open either worker report in Studio or pool them offline.

```sh
inferbench collect one.json two.json --out summary.json
```

Workers split the global requests, concurrency, token and spend limits. Unused allowances stay on the assigned host. Duration and failure stops apply locally. Collection requires a complete set of matching reports with every assigned request accounted for. The pooled summary counts failures, computes accuracy from individual grades and calculates latency percentiles from successful requests. Throughput stays unavailable across independent clocks. Use the original worker reports for local rates.
