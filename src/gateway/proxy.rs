use super::{
    admin::{Identity, Route},
    limits::{Estimate, Limits},
    metrics::Event,
    *,
};
use axum::extract::Request;
use std::time::Instant;
use tokio::sync::OwnedSemaphorePermit;

pub(super) fn error(code: u16, reason: &str, id: &str) -> Response {
    let mut res=(StatusCode::from_u16(code).unwrap_or(StatusCode::BAD_GATEWAY),
        Json(json!({"error":{"message":reason,"type":"gateway_error","code":reason},"request_id":id}))).into_response();
    if let Ok(v) = id.parse() {
        res.headers_mut().insert("x-request-id", v);
    }
    res
}

fn available(db: &Connection, who: &Identity, alias: &str) -> Result<Option<Route>> {
    if !who.client.routes.iter().any(|v| v == alias) {
        return Ok(None);
    }
    let Some(route) = admin::read::<Route>(db, "route", alias)?.filter(|r| r.enabled) else {
        return Ok(None);
    };
    if let Some(c) = &route.critic
        && (who.benchmark
            || !who.client.routes.contains(&c.alias)
            || !admin::read::<Route>(db, "route", &c.alias)?
                .is_some_and(|v| v.enabled && v.protocol == "chat" && v.critic.is_none()))
    {
        return Ok(None);
    }
    Ok(Some(route))
}

pub(super) async fn models(State(g): State<Shared>, headers: HeaderMap) -> Response {
    let Ok(id) = random() else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    let list = || -> Result<Response> {
        let db = g.db.lock().map_err(|_| anyhow::anyhow!("db"))?;
        let Some(who) = admin::identify(&db, bearer(&headers).unwrap_or(""))? else {
            return Ok(error(401, "invalid_key", &id));
        };
        let mut models = vec![];
        for alias in &who.client.routes {
            if let Some(r) = available(&db, &who, alias)? {
                models.push(json!({"id":alias,"object":"model","created":0,"owned_by":"inferbench","protocol":r.protocol}));
            }
        }
        Ok(Json(json!({"object":"list","data":models})).into_response())
    };
    tokio::task::block_in_place(list).unwrap_or_else(|_| error(503, "storage_unavailable", &id))
}

// Never store arbitrary untrusted strings from a request in metadata.
fn initial(protocol: &str, id: String) -> Event {
    Event {
        id,
        ts: now(),
        arrival_ms: now(),
        protocol: protocol.to_owned(),
        stage: "primary".into(),
        source: "application".into(),
        ..Default::default()
    }
}
fn ledger_time_us() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_micros() as i64
}

fn settle(g: &Gateway, e: &mut Event) -> Result<()> {
    let mut db = g.db.lock().map_err(|_| anyhow::anyhow!("db"))?;
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    limits::finish(
        &tx,
        &e.id,
        e.tokens(),
        e.cost_usd.map(|cost| (cost * 1e6).ceil() as u64),
    )?;
    tx.commit()?;
    e.released_us = Some(ledger_time_us());
    Ok(())
}
fn reject(g: &Gateway, mut event: Event, code: u16, reason: &str, retry: Option<u64>) -> Response {
    event.rejected = true;
    event.status = code;
    event.reason = reason.to_owned();
    let mut r = error(code, reason, &event.id);
    g.telemetry.push(event);
    if let Some(seconds) = retry {
        r.headers_mut().insert(header::RETRY_AFTER, seconds.into());
    }
    r
}

fn price(route: &Route, input: u64, output: u64) -> Option<f64> {
    let out = if output == 0 { 0. } else { route.output_price? };
    Some((route.input_price? * input as f64 + out * output as f64) / 1_000_000.)
}

// A route's context bound is a provider-enforced upper bound per sequence, not
// a character-based estimate. A batch of inputs can consume multiple contexts.
fn estimate(
    r: &Route,
    body: &mut Value,
    scopes: &[(String, Limits)],
    event: &mut Event,
) -> Result<Estimate, &'static str> {
    let output_fields = ["max_tokens", "max_completion_tokens", "max_output_tokens"];
    let mut supplied = output_fields
        .iter()
        .copied()
        .filter(|f| body.get(*f).is_some());
    let cap = supplied.next();
    if supplied.next().is_some()
        || body.get("n").is_some_and(|n| n.as_u64() != Some(1))
        || [
            "best_of",
            "max_new_tokens",
            "extra_body",
            "num_predict",
            "max_length",
            "max_tokens_to_sample",
        ]
        .iter()
        .any(|s| body.get(*s).is_some())
    {
        return Err("invalid_output_limits");
    }
    let mut count = 1;
    let output = match r.protocol.as_str() {
        "embeddings" => {
            if cap.is_some() || body["stream"] == true {
                return Err("invalid_embedding_request");
            }
            match &body["input"] {
                Value::Array(v) if !v.is_empty() => {
                    if !v.iter().all(Value::is_u64) {
                        count = v.len() as u64
                    }
                }
                Value::String(_) => (),
                _ => return Err("invalid_input"),
            }
            0
        }
        protocol => {
            let field = if protocol == "chat" {
                if !body["messages"].as_array().is_some_and(|v| !v.is_empty())
                    || cap == Some("max_output_tokens")
                {
                    return Err("invalid_chat_request");
                }
                cap.unwrap_or("max_tokens")
            } else {
                if body["input"].is_null()
                    || cap.is_some_and(|s| s != "max_output_tokens")
                    || body["background"] == true
                {
                    return Err("invalid_responses_request");
                }
                "max_output_tokens"
            };
            if cap.is_none() {
                let output = scopes
                    .iter()
                    .map(|(_, l)| l)
                    .filter(|l| l.max_output > 0 && !l.observe.iter().any(|s| s == "max_output"))
                    .map(|l| l.max_output)
                    .min()
                    .unwrap_or(1024);
                body[field] = json!(output);
            }
            body[field]
                .as_u64()
                .filter(|n| *n > 0 && *n <= 100_000_000)
                .ok_or("invalid_output_cap")?
        }
    };
    // Only flat, text-token pricing has a safe upper bound. Reject unknown
    // billing categories under strict policies, even when a model accepts them.
    event.text_pricing = match r.protocol.as_str() {
        "chat" => critic::supported(body),
        "embeddings" => {
            body.as_object().is_some_and(|fields| {
                fields.keys().all(|k| {
                    matches!(
                        k.as_str(),
                        "model" | "input" | "encoding_format" | "dimensions" | "user"
                    )
                })
            }) && (body["input"].is_string()
                || body["input"]
                    .as_array()
                    .is_some_and(|v| v.iter().all(Value::is_string)))
        }
        "responses" => {
            body["input"].is_string()
                && body.get("instructions").is_none_or(Value::is_string)
                && body.as_object().is_some_and(|fields| {
                    fields.keys().all(|k| {
                        matches!(
                            k.as_str(),
                            "model"
                                | "input"
                                | "instructions"
                                | "max_output_tokens"
                                | "temperature"
                                | "stream"
                                | "top_p"
                                | "store"
                        )
                    })
                })
        }
        _ => false,
    };
    let input = (event.text_pricing && r.context_tokens > 0)
        .then(|| r.context_tokens.checked_mul(count))
        .flatten();
    let tokens = input
        .and_then(|v| v.checked_add(output))
        .filter(|n| *n < i64::MAX as u64);
    let micros = input
        .and_then(|v| price(r, v, output))
        .map(|n| (n * 1e6).ceil())
        .filter(|n| *n < i64::MAX as f64)
        .map(|n| n as u64);
    Ok(Estimate {
        tokens,
        micros,
        output,
    })
}

struct Job {
    deferred: Option<tokio::sync::oneshot::Sender<Job>>,
    gateway: Shared,
    event: Event,
    route: Route,
    started: Instant,
    _permit: Option<OwnedSemaphorePermit>,
    fixed: bool,
}
impl Job {
    fn complete(mut self, o: forward::Outcome) {
        let e = &mut self.event;
        e.status = o.status;
        e.reason = o.reason;
        if o.status != 200 {
            return;
        }
        e.input_tokens = o.input_tokens.filter(|v| *v <= 1_000_000_000);
        e.output_tokens = if e.protocol == "embeddings" && e.input_tokens.is_some() {
            Some(0)
        } else {
            o.output_tokens.filter(|v| *v <= 1_000_000_000)
        };
        e.first_byte_ms = o.first_byte_ms;
        e.ttft_ms = o.ttft_ms;
        if let (Some(i), Some(o)) = (e.input_tokens, e.output_tokens) {
            if e.text_pricing {
                e.cost_usd = price(&self.route, i, o);
            }
            if i > self.route.context_tokens
                && self.route.context_tokens != 0
                && self.route.protocol != "embeddings"
                || o > e.output_cap
            {
                e.warnings.push(
                    "Reported usage exceeded the provider bound. Review the route configuration."
                        .into(),
                );
            }
        }
        if let Some(send) = self.deferred.take() {
            // Retain the original permit, caller ID and charge until publication.
            e.status = 0;
            let _ = send.send(self);
        }
    }
}
impl Drop for Job {
    fn drop(&mut self) {
        let e = &mut self.event;
        if e.status == 0 {
            e.status = 499;
            e.reason = "cancelled".into()
        }
        e.latency_ms = self.started.elapsed().as_millis() as u64;
        if tokio::task::block_in_place(|| settle(&self.gateway, e)).is_err() {
            self.gateway.slots.close();
            eprintln!(
                "Gateway failed to commit accounting. Check storage before accepting more traffic."
            );
        }
        if e.parent_id.is_none() {
            self.gateway.inflight.fetch_sub(1, Ordering::Relaxed);
        }
        self.gateway.telemetry.push(std::mem::take(e));
    }
}

type Denied = (u16, &'static str, Option<u64>);
fn admit(
    g: &Shared,
    key: &str,
    body: &mut Value,
    event: &mut Event,
    internal: bool,
) -> Result<Result<(Route, bool), Denied>> {
    let mut db = g.db.lock().map_err(|_| anyhow::anyhow!("db"))?;
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let Some(who) = admin::identify(&tx, key)? else {
        return Ok(Err((401, "invalid_key", None)));
    };
    event.client = who.client.name.clone();
    event.user = who.client.user.clone();
    if who.benchmark {
        event.source = "benchmark".into()
    }
    let Some(alias) = body["model"].as_str() else {
        return Ok(Err((400, "missing_alias", None)));
    };
    if admin::read::<Route>(&tx, "route", alias)?.is_some() {
        event.route = alias.to_owned()
    }
    let Some(route) = available(&tx, &who, alias)? else {
        return Ok(Err((403, "route_denied", None)));
    };
    if route.protocol != event.protocol
        || (internal && event.stage == "critic" && route.critic.is_some())
    {
        return Ok(Err((400, "incompatible_route", None)));
    }
    event.revision = tx.query_row(
        "SELECT revision FROM gw_objects WHERE kind='route' AND name=?",
        [alias],
        |row| row.get(0),
    )?;
    if body.get("stream").is_some_and(|s| !s.is_boolean()) {
        return Ok(Err((400, "invalid_stream", None)));
    }
    if route.critic.is_some() && !critic::supported(body) {
        return Ok(Err((400, "review_requires_text_chat", None)));
    }
    let mut scopes = vec![
        ("global".to_owned(), admin::settings(&tx)?.limits),
        (format!("route:{alias}"), route.limits.clone()),
        (format!("client:{}", who.client.name), who.client.limits),
    ];
    if !who.client.user.is_empty() {
        scopes.push((
            format!("user:{}", who.client.user),
            admin::read(&tx, "user", &who.client.user)?.unwrap_or_default(),
        ));
    }
    let estimate = match estimate(&route, body, &scopes, event) {
        Ok(v) => v,
        Err(reason) => return Ok(Err((400, reason, None))),
    };
    event.output_cap = estimate.output;
    event.reserved_tokens = estimate.tokens;
    event.reserved_micros = estimate.micros;
    let strict = scopes.iter().any(|(_, l)| {
        [
            ("daily_usd", l.daily_usd > 0.),
            ("monthly_usd", l.monthly_usd > 0.),
            ("tpm", l.tpm > 0),
            ("daily_tokens", l.daily_tokens > 0),
        ]
        .iter()
        .any(|(k, on)| *on && !l.observe.iter().any(|f| f == k))
    });
    let admitted = ledger_time_us();
    event.ts = admitted / 1000;
    event.admitted_us = Some(admitted);
    match limits::admit_step(
        &tx,
        &event.id,
        event.ts,
        &scopes,
        &estimate,
        event.parent_id.as_deref(),
    )? {
        Err(d) => {
            let reason = [
                "rpm",
                "concurrency",
                "max_output",
                "tpm",
                "daily_tokens",
                "daily_usd",
                "monthly_usd",
            ]
            .into_iter()
            .find(|k| d.reason.contains(&format!("field={k}")))
            .unwrap_or("quota_limit");
            event.warnings.push(d.reason);
            Ok(Err((429, reason, d.retry_after)))
        }
        Ok(a) => {
            event.warnings = a.warnings;
            tx.commit()?;
            Ok(Ok((route, who.benchmark || strict)))
        }
    }
}

pub(super) async fn infer(State(g): State<Shared>, req: Request) -> Response {
    let Ok(id) = random() else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    let protocol = match req.uri().path() {
        "/v1/chat/completions" => "chat",
        "/v1/embeddings" => "embeddings",
        _ => "responses",
    };
    let event = initial(protocol, id);
    let Some(key) = bearer(req.headers()).map(str::to_owned) else {
        return reject(&g, event, 401, "invalid_key", None);
    };
    let Ok(permit) = g.slots.clone().try_acquire_owned() else {
        return reject(&g, event, 429, "gateway_busy", Some(1));
    };
    let bytes = match tokio::time::timeout(
        Duration::from_secs(20),
        axum::body::to_bytes(req.into_body(), MAX_BODY),
    )
    .await
    {
        Ok(Ok(bytes)) => bytes,
        Ok(Err(_)) => return reject(&g, event, 413, "body_too_large", None),
        Err(_) => return reject(&g, event, 408, "request_timeout", None),
    };
    let Ok(body) = serde_json::from_slice::<Value>(&bytes) else {
        return reject(&g, event, 400, "invalid_json", None);
    };
    execute(g, &key, body, event, Some(permit)).await
}

pub(super) async fn step(g: Shared, key: &str, body: Value, parent: &str, stage: &str) -> Response {
    let Ok(id) = random() else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    let mut event = initial("chat", id);
    event.parent_id = Some(parent.into());
    event.stage = stage.into();
    execute(g, key, body, event, None).await
}

async fn execute(
    g: Shared,
    key: &str,
    mut body: Value,
    mut event: Event,
    permit: Option<OwnedSemaphorePermit>,
) -> Response {
    let started = Instant::now();
    let internal = event.parent_id.is_some();
    let (route, fixed) =
        match tokio::task::block_in_place(|| admit(&g, key, &mut body, &mut event, internal)) {
            Ok(Ok(pair)) => pair,
            Ok(Err((code, reason, retry))) => return reject(&g, event, code, reason, retry),
            Err(_) => return error(503, "accounting_unavailable", &event.id),
        };
    if !internal {
        g.inflight.fetch_add(1, Ordering::Relaxed);
    }
    let mut job = Job {
        deferred: None,
        gateway: g.clone(),
        event,
        route,
        started,
        _permit: permit,
        fixed,
    };
    if !internal && let Some(policy) = job.route.critic.clone() {
        let (send, receive) = tokio::sync::oneshot::channel();
        job.deferred = Some(send);
        let parent = job.event.id.clone();
        let mut draft = body.clone();
        draft["stream"] = json!(false);
        draft.as_object_mut().unwrap().remove("stream_options");
        let res = dispatch(job, draft).await;
        let Ok(mut outer) = receive.await else {
            return res;
        };
        let answer = Box::pin(critic::review(g, key, body, policy, parent, res)).await;
        outer.event.status = answer.status().as_u16();
        outer.event.reason = if answer.status().is_success() {
            "critic_approved"
        } else if answer.extensions().get::<critic::NotApproved>().is_some() {
            "critic_not_approved"
        } else {
            "review_failed"
        }
        .into();
        outer.event.ttft_ms = answer
            .status()
            .is_success()
            .then(|| started.elapsed().as_millis() as u64);
        outer.event.first_byte_ms = outer.event.ttft_ms;
        return deliver(outer, answer);
    }
    if !internal && body["stream"] != true {
        let (send, receive) = tokio::sync::oneshot::channel();
        job.deferred = Some(send);
        let res = dispatch(job, body).await;
        if let Ok(mut guard) = receive.await {
            guard.event.status = res.status().as_u16();
            return deliver(guard, res);
        }
        return res;
    }
    dispatch(job, body).await
}

// Keep the permit until Axum has polled the final frame. Dropping this stream
// early leaves the cancellation marker and still settles known upstream usage.
fn deliver(mut job: Job, response: Response) -> Response {
    use futures_util::StreamExt;
    let (mut parts, body) = response.into_parts();
    parts.headers.remove(header::CONTENT_LENGTH);
    let status = std::mem::take(&mut job.event.status);
    let stream = futures_util::stream::unfold(
        (body.into_data_stream(), job),
        move |(mut chunks, mut job)| async move {
            match chunks.next().await {
                Some(chunk) => Some((chunk, (chunks, job))),
                None => {
                    job.event.status = status;
                    drop(job);
                    None
                }
            }
        },
    );
    Response::from_parts(parts, Body::from_stream(stream))
}

async fn dispatch(mut job: Job, mut body: Value) -> Response {
    let stream = body["stream"] == true;
    let suffix = match job.route.protocol.as_str() {
        "chat" => "chat/completions",
        "embeddings" => "embeddings",
        _ => "responses",
    };
    let id = job.event.id.clone();
    let weights: u32 = job.route.targets.iter().map(|t| t.weight).sum();
    let mut ticket = if job.event.source == "benchmark" {
        0
    } else {
        u32::from_str_radix(&id[..8], 16).unwrap_or(0) % weights
    };
    let first = job
        .route
        .targets
        .iter()
        .position(|t| {
            if ticket < t.weight {
                return true;
            }
            ticket -= t.weight;
            false
        })
        .unwrap_or(0);
    let attempts = if job.route.failover && !job.fixed {
        job.route.targets.len()
    } else {
        1
    };
    for offset in 0..attempts {
        let target = &job.route.targets[(first + offset) % job.route.targets.len()];
        job.event.target = target.model.clone();
        job.event.attempts += 1;
        job.event.upstream_status = None;
        body["model"] = json!(target.model);
        let Some(remaining) =
            Duration::from_millis(job.route.timeout_ms).checked_sub(job.started.elapsed())
        else {
            break;
        };
        let mut call = job
            .gateway
            .http
            .post(format!("{}/{suffix}", target.base_url))
            .timeout(remaining)
            .json(&body);
        if !target.key_env.is_empty() {
            let Ok(secret) = std::env::var(&target.key_env) else {
                job.event.status = 503;
                job.event.reason = "credential_unavailable".into();
                return error(503, "credential_unavailable", &id);
            };
            call = call.bearer_auth(secret);
        }
        let res = match call.send().await {
            Ok(res) => res,
            Err(err) if err.is_connect() && offset + 1 < attempts => continue,
            Err(err) => {
                job.event.status = if err.is_timeout() { 504 } else { 502 };
                job.event.reason = if err.is_timeout() {
                    "timeout"
                } else {
                    "upstream_unavailable"
                }
                .into();
                return error(job.event.status, &job.event.reason, &id);
            }
        };
        job.event.upstream_status = Some(res.status().as_u16());
        if offset + 1 < attempts && matches!(res.status().as_u16(), 429 | 502 | 503 | 504) {
            continue;
        }
        let alias = job.route.alias.clone();
        let protocol = job.route.protocol.clone();
        let started = job.started;
        return forward::response(
            res,
            &protocol,
            stream,
            &alias,
            &id,
            started,
            Box::new(move |o| job.complete(o)),
        )
        .await;
    }
    job.event.status = 504;
    job.event.reason = "timeout".into();
    error(504, "timeout", &id)
}
