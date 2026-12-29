# InferBench Gateway

Use Gateway to monitor and limit applications that call an OpenAI-compatible endpoint. Traffic sent directly to a provider is outside the gateway's control. Studio and the gateway run independently. Closing the Studio tab leaves the gateway running.

## Enable the background gateway

Open **Gateway → Enable gateway** in native Studio and approve the operating system prompt. This installs a separate copy of InferBench for this computer, starts it immediately and registers it for system boot before sign-in. Opening the Gateway tab alone only checks status. No browser, terminal or Studio process needs to stay open.

Studio reconnects automatically from the account that enabled the gateway. It checks the local browser's operating system account and uses a private credential that changes whenever the gateway starts. Client apps use their own keys. The managed gateway listens on `http://127.0.0.1:8090/v1`. If another process owns port 8090, Studio leaves it alone.

1. Choose **Add route** and point the alias at an existing model endpoint. A local endpoint without authentication can leave **API key env var** blank.
2. Under **Access & limits**, create a client key for the alias. Save it in the application's secret store when shown.
3. Give the application the inference base URL, client key and alias. [Call an alias](#call-an-alias) shows an example. Gateway does not start the model server.

Use **Manage gateway** for changes. The operating system may require administrator approval again. Stopping or restarting the gateway can interrupt active requests. Closing Studio has no effect on requests.

| Control | Effect |
| --- | --- |
| **Stop** | Stop now. The gateway starts at the next system boot or when you click **Start gateway**. |
| **Restart** | Restart now and reload the service environment. |
| **Disable gateway** | Stop and unregister the boot entry. Keep routes, keys, limits and history on this computer. |

Disable the gateway before removing InferBench. To refresh its installed copy after an upgrade, disable it and enable it again from the new version. This does not migrate independent CLI databases. To keep using an existing instance, [connect under Advanced](#connect-to-an-existing-gateway).

### Operating system requirements

| Platform | Boot entry | Managed data |
| --- | --- | --- |
| Windows x64 | **InferBench Gateway** startup task under Local Service | `%ProgramFiles%\InferBenchGateway\state` |
| macOS | System LaunchDaemon `org.inferbench.gateway` running as the installing user | `/Library/Application Support/InferBenchGateway/state` |
| Linux | System service `inferbench-gateway.service` running as the installing user | `/var/lib/inferbench-gateway/state` |

Use a regular desktop account for Studio. Linux needs systemd, pkexec and a graphical authorization agent. Managed controls require a local browser on the same computer. They are unavailable in Docker and agent dashboards. If startup fails, check port 8090 and the relevant task history or system service log.

**Provider keys** must be available to the background process at boot. Environment variables set in an interactive shell do not carry over. Use the service's environment for the required `INFERBENCH_UPSTREAM_*` variables. Studio flags routes with missing credentials. Keep secrets out of command arguments and application URLs. A provider or model server that starts only after sign-in will remain unavailable until it starts.

## Connect to an existing gateway

1. Start Studio with `inferbench serve`. Open its printed address, usually [http://127.0.0.1:8080/](http://127.0.0.1:8080/).
2. In a second terminal, make any required provider keys available to the gateway process as environment variables beginning with `INFERBENCH_UPSTREAM_`. For example, use the name `INFERBENCH_UPSTREAM_LOCAL`. Leave the credential field blank for an unauthenticated loopback fixture.
3. Run `inferbench gateway serve`. In a Windows checkout, replace `inferbench` in these commands with `.\target\release\inferbench.exe`. In a Linux or macOS checkout, use `./target/release/inferbench`.
4. Open **Gateway → Advanced → Connect to an existing gateway** in Studio. Enter the management port (default `8091`) and the private token printed once in the interactive terminal. Studio holds this manually entered token in memory. Disconnect or leave the page to discard it.
5. Under **Routes**, add an alias such as `chat-fast`. Choose the protocol, enter the API base including its version path (for example `http://127.0.0.1:8000/v1`), and enter the exact upstream model ID. Enter only the credential variable's name. **Validate** checks configuration without sending a prompt. Save the route.
6. Under **Access & limits**, create a client, give it an owner and allow it to use `chat-fast`. Copy the key when issued and store it in the application's secret store. Rotation replaces the key and revocation blocks subsequent admissions. Requests already sent to a provider can still finish.

Both listeners bind to `127.0.0.1`. Use `--port` and `--admin-port` to change their ports, or `0` to allocate a free port. Use a private local `--data-dir` (default `runs/gateway`) and reuse it across restarts. Only one coordinator may own a directory. Press **Ctrl+C** in each terminal to stop its process.

For noninteractive startup, set `INFERBENCH_GATEWAY_ADMIN` to a private random token. Optionally set `INFERBENCH_GATEWAY_VIEWER` to a different token for read-only monitoring. Each requires 32–512 printable non-space ASCII characters. Viewers can see traffic metadata, labels and policies. They cannot view target configuration or client key prefixes, issue credentials or change policies. Keep both tokens out of source files, URLs and application clients.

## Call an alias

Set the application's base URL to the printed inference URL, usually `http://127.0.0.1:8090/v1`. Use the client key for bearer authentication. `GET /v1/models` lists accessible aliases. Send requests to the matching `POST` endpoint.

| Protocol | Path | Request |
| --- | --- | --- |
| Chat | `/v1/chat/completions` | One choice, JSON or SSE. Use `max_tokens` or `max_completion_tokens`. |
| Responses | `/v1/responses` | Foreground JSON or SSE. Use `max_output_tokens`. |
| Embeddings | `/v1/embeddings` | JSON with `input`. Omit output limits and streaming. |

The following example sends one request. Run it only after configuring the example alias and setting `INFERBENCH_CLIENT_KEY` in the client environment.

```sh
curl http://127.0.0.1:8090/v1/chat/completions \
  -H "Authorization: Bearer $INFERBENCH_CLIENT_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"chat-fast","messages":[{"role":"user","content":"Say hello."}],"max_tokens":32}'
```

Look up the returned `x-request-id` in **Traffic**. A gateway limit rejection has status 429 and a policy reason. An upstream 429 appears separately with an upstream status. Use `Retry-After` when present. Other common errors include 401 for a bad client key, 403 for a denied route and 413 for a request above 2 MiB. A stream can fail after HTTP headers have been sent. Check its terminal event.

## Require a Critic before publication

Review is off by default. Create an independent chat route such as `reviewer` first. Edit the primary chat route, select it under **Critic route**, choose **Maximum reviews** and save. Grant the client access to both aliases. Clients can also call the independent reviewer directly. Only calls through the reviewed alias require approval.

**The reviewer receives the original messages and the draft.** Use an approved provider for both routes. Only plain text chat is supported for reviewed calls. Tools, images, audio and unsupported request options are rejected. A reviewer cannot have another reviewer.

1. The primary model drafts an answer privately.
2. The Critic checks the request, constraints, unsupported claims, reasoning and omissions. It must return a JSON object such as `{"approved":false,"feedback":"Check the units in the total."}`.
3. On rejection with feedback and reviews remaining, the primary model revises its draft. The Critic sees the revised draft before release.
4. Only approval releases text. Exhaustion returns HTTP 422 with `critic_not_approved`. A malformed verdict returns 502. Failed review calls return an error and withhold the draft. Approval is a model judgment and cannot guarantee correctness.

One review allows no revision. Two reviews allow one revision and up to four model calls. Three reviews allow up to six calls. Each step checks access and consumes its own rate and budget allowance. The outer request keeps its concurrency slot. A reviewed SSE client waits until approval and then receives the approved answer in a single content chunk. Usage is combined only when all counters are available.

Search **Traffic** for the original request ID to see the primary, Critic and revision events together. The outer event reports the final decision and the primary call's usage. Additional events account for their own usage. Overview counts individual calls, including review work.

## Configure limits and accounting

Limits apply together at gateway, route, owner and client level. Start with **Observe** to see warnings, then enforce selected rules. A preview simulates the proposed scope against up to 1,000 recent records with an empty ledger. It does not modify the live counters or predict new traffic.

| Control | Behavior |
| --- | --- |
| Requests per minute and burst | A continuously refilled bucket. A burst of five allows five immediate requests when full. |
| Concurrency | Limits requests in progress through completion or cancellation. Excess requests are rejected immediately. |
| Maximum output | Omitted limits use the smallest enforced ceiling, falling back to 1,024. Conflicting limit fields are rejected. |
| Token quotas | Fixed UTC minute and day windows. |
| Spend caps | UTC day and calendar month. Configure input and output prices in USD per million tokens. |

Zero disables a numeric limit. An omitted or zero burst defaults to the configured request rate. Quota warnings begin at 80% of the applicable window, including reservations.

**Strict limits require conservative bounds.** Configure the maximum input tokens the provider enforces for each input, large enough for every target. InferBench reserves that entire amount per input plus bounded output before dispatch. An embedding batch reserves multiple input bounds. This can reject a short prompt when remaining capacity is below a full reservation. Spend limits also require flat token prices that cover every selected target. Only supported text requests qualify. Unknown bounds and unsupported billing categories block strict requests. Check upstream guarantees and update prices before changing targets. Incorrect bounds or pricing can cause actual charges to exceed a configured cap.

The coordinator commits reservations in SQLite before dispatch. Verified terminal usage adjusts them. Missing final counters, interruptions and crashes can leave a hold under **Access & limits → Unresolved usage reservations**. Verify totals against the provider before entering final tokens and cost in millionths of a US dollar. Never infer zero from missing usage. Closing Studio or restarting the gateway does not clear a hold.

## Routing, benchmarking and replicas

A route accepts up to eight weighted targets. Enable failover explicitly to try another target on a connection failure or upstream 429, 502, 503 or 504 before output starts. No replay occurs after output. Hard token or spend limits disable failover. Set timeouts per route, including the separate reviewer route.

**Benchmark route** opens Studio's local preview for an enabled direct route. The grant lasts one hour, selects the first target and disables failover. Global and route restrictions still apply. Check the destination and workload before selecting **Start benchmark**. Reviewed aliases are excluded so review work does not change model measurements. Filter Gateway traffic by application or benchmark source.

To add a local forwarding listener backed by the same coordinator, run the following in another terminal.

```sh
inferbench gateway replica --port 8092 --coordinator http://127.0.0.1:8090/v1
```

Replicas forward inference to one coordinator. They have no management API or local quota ledger. All admissions share the same counters. The coordinator must remain reachable. This arrangement has a single point of failure. A remote coordinator requires a trusted HTTPS front end that forwards to the coordinator's loopback inference socket with the expected local Host header. Keep management private. Do not expose either local service directly to the internet.

## Storage and monitoring

Gateway stores configuration revisions, audit records, key verifiers, accounting and request metadata separately from Studio benchmark history. Gateway telemetry excludes raw keys, prompts, generated text, tool arguments and provider error bodies. Route names, model IDs, owners, target URLs and timing data can still be sensitive. Store no secrets in labels or URL paths. Providers and benchmark reports have their own data handling rules.

The default retention is seven days for request details and 90 days for hourly aggregates. Adjust these independently of audit and accounting records. Percentiles require individual records. Check sample counts and usage coverage before comparing costs. The telemetry queue is bounded and can drop records under load. The dropped count indicates gaps. Reservation enforcement uses its own durable ledger.
