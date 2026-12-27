# Network timings

InferBench records network timing on the requests a benchmark already makes. Reports contain elapsed milliseconds, except `first_byte_ms`, which is an offset on the run clock. A JSON `null` means the timing was unavailable.

| Field | Observation |
| --- | --- |
| `connection_reused` | `false` when this request opened the selected TCP connection. `true` when the client pool supplied it, which can include a socket shared with another request or opened speculatively. |
| `dns_ms` | Time spent resolving addresses with the OS for a newly opened, selected connection. IP literals skip DNS. DNS may resolve a proxy rather than the origin, depending on the client route. |
| `connect_ms` | Time to establish the selected connection, including any DNS, TCP, proxy negotiation and TLS done by the connector. |
| `tcp_connect_ms` | TCP setup for a newly opened, direct HTTP connection. With DNS, this spans the last resolver result through connector completion. It can include fallback between addresses. |
| `headers_ms` | From request start until response headers become available to the client. |
| `send_wait_ms` | Time to response headers with the selected connector duration deducted when available. This includes client overhead, upload and time waiting for headers. Older consumers can read the same value via `server_wait_ms`. |
| `headers_to_body_ms` | From response headers to the first observed nonempty body chunk. |
| `receive_ms` | From the first body chunk to the last observed read or EOF. A decoded completion marker can end reading before EOF. |
| `sent_bytes`, `received_bytes` | Prepared request body size and response body bytes actually read. These counts exclude HTTP headers and TLS overhead. |

The setup-adjusted metrics `ttfb_after_connect_ms`, `ttft_after_connect_ms` and `latency_after_connect_ms` deduct the observed connection setup from the corresponding first body byte, first visible output and end-to-end duration. When the pool supplies the socket, they use the unadjusted value. Without a connection observation they are unavailable. These durations still include effects such as proxying, upload, transit, queueing, server processing and client scheduling. The benchmark uses ordinary end-to-end timings for SLOs.

## Probe a URL

```sh
inferbench network-probe --url http://127.0.0.1:8080/api/bootstrap --timeout 5
```

The command opens one direct connection and sends an unauthenticated HTTP/1.1 HEAD. It accepts HTTP and HTTPS, verifies HTTPS peers with the platform trust store and uses no proxy. The probe stops after complete response headers. Its JSON includes the HTTP status, OS resolver time when applicable, TCP connect time and TLS handshake time when applicable. It also measures writing and flushing the request headers to the local transport, waiting for the first response bytes, and receiving the headers. HEAD has no request body.

The probe measures a fresh connection to the supplied URL under the probe's network route and HTTP version. Benchmark requests can use pooling, proxies and different protocols. Use the probe to inspect the destination and use benchmark rows to compare actual request timing.
