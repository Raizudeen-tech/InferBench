# InferBench Gateway proposal

**Status** — original design and acceptance criteria. See the [Gateway guide](gateway.md) for the implemented behavior, including conservative input reservations, coordinator-backed replicas and optional Critic review.

## First release

Let a local application call an OpenAI-compatible model through InferBench. An operator can see how fast each model responds, identify the caller consuming capacity, and limit one application without changing the others. Only traffic sent through the gateway is observable or enforceable. Clients with direct provider access can bypass it.

Keep **Dashboard** focused on the current benchmark and its results. Add **Gateway** for continuous application traffic. Keep the gateway off by default. Existing Studio, CLI, agent and offline-report workflows continue to work independently.

### Example workflow

1. Start a proposed `inferbench gateway serve` process bound to loopback. Point Studio at its local management interface. Closing Studio leaves applications running.
2. Create a route named `chat-fast` pointing at an approved upstream base URL and model. Supply a provider credential through a named environment variable. An upstream can be an existing compatible MLflow endpoint.
3. Issue a revocable client key named `support-dev` with access only to `chat-fast`. Give it 60 requests per minute, a burst capacity of 5, 4 simultaneous requests and a maximum of 1,024 output tokens per request. These numbers illustrate one policy.
4. Set the application's OpenAI client base URL to the gateway's printed URL plus `/v1`, use the client key and request model `chat-fast`. No provider credential goes into the app.
5. Open **Gateway → Traffic**. Inspect a rejection by request ID, identify which limit fired, and test a proposed policy against recent metadata before enforcing it.

## Screens

| View | What the operator sees and can do |
| --- | --- |
| Overview | Requests per minute, in-flight count, P50/P95 latency, time to first visible token, failures, policy rejections, token usage and estimated cost. Filter by time, route, client or source. |
| Traffic | Searchable request records with route, key label, timestamps, status, gateway decision, upstream status, usage source and timing breakdown. Open a row for details. |
| Routes | Configure aliases, provider model mappings, credential references, timeouts and enabled state. Validate configuration without generating text. |
| Access & limits | Issue, rotate and revoke client keys. Assign allowed routes. Preview, enable or disable limits and inspect the change history. |

The overview distinguishes policy rejections from upstream 429s and application failures. Preserve missing usage as unknown. Display sample counts and coverage for cost and percentile charts. Offer a **Benchmark route** action that opens the existing review flow with the alias selected. It never dispatches requests automatically.

## Architecture

- Implement a separate Rust command and Axum listener using the existing Tokio, reqwest and SQLite stack. Start with a single process, one instance per gateway data directory and loopback binding. Keep Studio's host, origin and write protections intact. The inference listener exposes only model routes. Studio uses a separate authenticated local management channel with credentials restricted to the same OS user. Inference keys grant no management access.
- Support `GET /v1/models` filtered by the caller's allowlist and `POST /v1/chat/completions` for JSON and streaming responses. Map aliases server-side. Reject arbitrary destinations, unknown aliases, unapproved headers, redirects and unbounded inputs. Never forward the caller's authorization header. Inject the configured upstream credential only after policy checks.
- Stream bytes as they arrive with bounded buffers, backpressure, deadlines and cancellation on disconnect. Parse a copy of stream events incrementally for timings and usage. Track first byte separately from first visible token. Do not retry automatically. Keep status codes and safe provider error details while stripping sensitive headers.
- Store route configuration, key verifiers, policy versions, usage events, rollups and administrative audit events in a separate gateway database. Return a new random key once, store a verifier and short display prefix, and support revocation before the next admission. Persist no raw keys, prompts, responses, tool arguments, authorization headers or provider error bodies. Start with seven days of request metadata and 90 days of hourly aggregates, configurable by the operator.
- Publish filtered aggregates and recent events to Studio over the local management channel. Reuse Studio chart components and timing definitions where they match. Keep gateway events out of benchmark history. Associate benchmark traffic with a dedicated authenticated key or run grant so an arbitrary header cannot exempt a request from limits.

## Admission and accounting

1. Bound the request body, authenticate the key, resolve the route, and check access and output caps. Supply a configured safe output cap when omitted. Reject conflicting or unsupported cap fields.
2. Apply global, route and client limits together. Use token buckets with explicit burst sizes for requests per minute and permits for concurrent requests. Check and reserve all scopes atomically. Reject immediately when exhausted. A rejected request must never call the provider or consume capacity in a different scope.
3. Return a structured error with a request ID and reason. Use 401 for invalid credentials, 403 for denied routes, 413 for oversized bodies and 429 for rate, concurrency or quota limits. Include `Retry-After` when a retry time is calculable. Record gateway and upstream outcomes separately.
4. Hold the concurrency permit through the final byte. Release it on success, provider failure, timeout, client cancellation and stream errors. Bound the telemetry queue and expose dropped-event counts. Keep enforcement independent of chart availability.
5. Add token and spend control after request-level controls work. Start with alerts and estimated cost. Hard limits require a supported tokenizer, bounded output, versioned prices and durable reservations for all billable categories before dispatch. Reconcile against trusted final usage. If metering is incomplete, retain the conservative reservation, mark it unresolved and require review. Deny hard-budget traffic when a safe bound or durable accounting is unavailable. Define reset times in UTC and test restarts and concurrent requests.

## Delivery order and acceptance tests

| Milestone | Deliverable | Exit check |
| --- | --- | --- |
| 1. Forwarding | One configured alias, one client key, streaming and JSON, request IDs and metadata. | A loopback fixture verifies first-chunk delivery before completion, cancellation, malformed streams, timeouts and no secret or body leakage. |
| 2. Restrictions | Multiple keys, route access, output caps, rate and concurrency limits, per-rule observe or enforce modes. | With a frozen clock the sixth request to a full five-token bucket is blocked, the fifth simultaneous request under a four-permit cap is blocked, and an independent client still succeeds. Confirm upstream call counts and permit recovery. |
| 3. Studio and release | Four Gateway views, local administration, policy preview, retention and explicit benchmark integration. | An operator can distinguish a gateway rejection from an upstream failure, rotate a key and benchmark a route. Compare direct and proxied latency and stream delivery under the same local workload. Verify existing reports and clients are unchanged. |
| 4. Quotas | Token windows, budget alerts, durable reservations and opt-in strict caps for supported models. | Concurrent calls, restart, missing usage and interrupted streams cannot silently reset or overspend a reserved budget. |
| 5. Optional expansion | Embeddings and additional protocols, weighted routing, provider failover, multi-user access and distributed limits. | Require explicit failover policy, no replay after streamed output, and shared atomic counters before multiple replicas. Keep routing fixed for reproducible benchmarks. |

The first useful release ends at milestone 3. Defer internet-facing deployment, distributed state, prompt inspection and automatic failover until their operational and privacy requirements are defined.

## Design references

MLflow's [AI Gateway](https://mlflow.org/docs/latest/genai/governance/ai-gateway/) and [usage tracking](https://mlflow.org/docs/latest/genai/governance/ai-gateway/usage-tracking/) inform the endpoint and monitoring experience. Its [budget policies](https://mlflow.org/docs/latest/genai/governance/ai-gateway/budget-alerts-limits) and [traffic routing](https://mlflow.org/docs/latest/genai/governance/ai-gateway/traffic-routing-fallbacks/) are useful references for later milestones. The specific limits, retention periods, reservation rules and deployment model here are InferBench proposals.
