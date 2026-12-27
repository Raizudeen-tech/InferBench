# Live agent sessions

Each session starts with a fresh history. InferBench sends the first prompt to the selected OpenAI-compatible chat endpoint, waits for the actual reply and chooses the next step. All follow-up requests go to the same endpoint. A simulated tool returns a fixed, local result from the reviewed workflow. The model cannot launch commands, open files, choose an address or invoke an external tool.

## Try a preview offline

Save this example as `local/flow.json`.

```json
{
  "session_interval_ms": 100,
  "steps": [
    {
      "prompt": "Use the lookup function to get the build status.",
      "tool": {
        "name": "lookup",
        "description": "Return the current build status.",
        "result": "All checks passed.",
        "delay_ms": 50,
        "next": 2
      },
      "next": 4
    },
    {
      "prompt": "Reply with PASS or FAIL.",
      "think_ms": 100,
      "branches": [{ "contains": "PASS", "next": 3 }],
      "next": 4
    },
    { "prompt": "Write a one-line release note." },
    { "prompt": "Explain what evidence is missing." }
  ]
}
```

Save this plan as `local/session-plan.json`.

```json
{
  "name": "Build review",
  "base_url": "http://127.0.0.1:8000/v1",
  "model": "replace-with-model-id",
  "monitor": false,
  "lengths": [512],
  "requests": 4,
  "levels": [2],
  "max_output": 128,
  "session_header": true,
  "experiment": { "trials": 2 }
}
```

```sh
inferbench experiment --config local/session-plan.json --workflow local/flow.json --dry-run
```

The preview allows up to 24 attempts. Four sessions in each of two trials can each take at most three steps. A warm-up executes only the first step. Retries also count toward the preview. Each actual request goes through the normal context-window, time, cost and token controls. An early exit, a short branch or a failed turn can reduce the actual number of requests.

In Studio, open **Experiment builder → Dataset → Input source → Live agent sessions**. Paste the workflow JSON. Select OpenAI compatible chat, an output cap, one input length, fixed concurrency or stress, and fixed trial counts. The runner sizes inputs from the workflow. For a direct Studio plan, put the workflow text in `dataset.workflow` as a JSON string. A saved report shows its digest, session and step numbers, tool use and timing. Reimport the workflow to repeat it. Response capture can expose echoed content.

## Turn selection

- Steps are numbered from 1. Every link must point to a later step. All steps must be reachable. A workflow contains up to 100 steps.
- `session_interval_ms` sets the minimum offset between scheduled session starts within a trial. A session waits for a free slot. `think_ms` delays a turn. A waiting session continues to occupy its slot.
- For a text reply, InferBench checks `branches` in order using case-sensitive substring matches. It uses the first match, then falls back to `next`. Without a match or fallback the session ends.
- A tool-enabled step offers a single named function with no arguments. A matching tool call with an empty JSON object adds the assistant call and the fixed result to that session's history, waits for `delay_ms`, then follows the tool's `next`. Unexpected calls fail the turn. Tool-only replies can succeed without any visible text timing.
- `session_header` adds a generated `X-InferBench-Session` value. It stays stable across that session's turns and retries. The client adds no user or model text to the identifier.
- **Agent sessions** in the experiment report shows the path taken. Variable-length conversations and simulated tool delays are excluded from capacity qualification. For a fixed arrival schedule with recorded answers, use [trace replay](traces.md).

The report counts sessions that reached a successful final turn, sessions whose last measured request failed, and unfinished sessions that selected a next step without completing it. A session counts as started once it has a measured row. If no session reaches a successful final turn, a normally finished workflow returns a failed run. A budget stop or manual interruption keeps its own status. Check individual outcomes even for a completed run.
