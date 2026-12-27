use crate::{
    config::{Config, Load, Targets, Workload},
    metrics::{Request, Summary},
    providers::Protocol,
    stream::Decoder,
};
use anyhow::{Context, Result, ensure};
use futures_util::{StreamExt, stream};
use reqwest::{Client, Url, header};
use serde::Serialize;
use std::{
    env,
    time::{Duration, Instant},
};

#[derive(Serialize)]
pub struct Step {
    pub concurrency: usize,
    pub requests: Vec<Request>,
    pub summary: Summary,
}

#[derive(Serialize)]
pub struct Report<'a> {
    pub schema_version: u8,
    pub source: &'static str,
    pub token_source: &'static str,
    pub model: &'a str,
    pub workload: &'a str,
    pub seed: u64,
    pub generation: &'a Workload,
    pub load: &'a Load,
    pub targets: Targets,
    pub steps: Vec<Step>,
}

fn client(cfg: &Config) -> Result<Client> {
    let mut headers = header::HeaderMap::new();
    headers.insert(
        header::CONTENT_TYPE,
        header::HeaderValue::from_static("application/json"),
    );
    headers.insert(
        header::ACCEPT,
        header::HeaderValue::from_static("text/event-stream"),
    );
    if let Some(var) = &cfg.target.api_key_env {
        let secret = env::var(var).with_context(|| format!("missing API key in {var}"))?;
        ensure!(!secret.trim().is_empty(), "empty API key in {var}");
        let mut value = header::HeaderValue::from_str(&format!("Bearer {secret}"))?;
        value.set_sensitive(true);
        headers.insert(header::AUTHORIZATION, value);
    }
    Ok(crate::network::instrument(Client::builder())
        .default_headers(headers)
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(cfg.load.timeout_seconds))
        .build()?)
}

pub async fn list_models(cfg: &Config, chat: &Url) -> Result<()> {
    let url = chat.join("../models")?;
    eprintln!("GET {url}");
    let response = client(cfg)?
        .get(url)
        .header(header::ACCEPT, "application/json")
        .send()
        .await?;
    let status = response.status();
    ensure!(
        status.as_u16() != 404,
        "HTTP 404 on the models route. This gateway may support chat without model listing. Check the API base and the configured endpoint name."
    );
    ensure!(
        status.is_success(),
        "model listing failed with HTTP {status}"
    );
    #[derive(serde::Deserialize)]
    struct Model {
        id: String,
    }
    #[derive(serde::Deserialize)]
    struct Models {
        data: Vec<Model>,
    }
    let models = response
        .json::<Models>()
        .await
        .context("expected an OpenAI-compatible model list")?;
    ensure!(!models.data.is_empty(), "server returned no model IDs");
    for model in models.data {
        println!("{}", model.id.escape_debug());
    }
    Ok(())
}

// Classify a bounded error body, never copy server text or prompts into logs/reports.
async fn not_found(
    response: &mut reqwest::Response,
    r: &mut Request,
    origin: Instant,
) -> &'static str {
    let mut bytes = Vec::new();
    while let Ok(chunk) = response.chunk().await {
        observe_body_read(r, now(origin), chunk.as_ref().map(|bytes| bytes.len()));
        let Some(chunk) = chunk else { break };
        if bytes.len() + chunk.len() > 8192 {
            return "http_404";
        }
        bytes.extend_from_slice(&chunk);
    }
    let Ok(body) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
        return "http_404";
    };
    let code = body["error"]["code"]
        .as_str()
        .or(body["error_code"].as_str());
    let message = body["error"]["message"]
        .as_str()
        .or(body["message"].as_str())
        .or(body["error"].as_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if code == Some("model_not_found")
        || (matches!(code, Some("RESOURCE_DOES_NOT_EXIST")) && message.contains("endpoint"))
        || (message.contains("model")
            && (message.contains("not found") || message.contains("does not exist")))
    {
        "model_not_found"
    } else {
        "http_404"
    }
}

fn explain_failure(r: &Request, cfg: &Config) {
    if r.error == Some("length_before_text") {
        eprintln!(
            "The server hit the output limit before returning visible text. Try increasing workload.max_output_tokens."
        );
    }
    let Some(404) = r.http_status else { return };
    if r.error == Some("model_not_found") {
        eprintln!(
            "HTTP 404. The server could not find model or endpoint {:?}. Check the exact model ID.",
            cfg.target.model
        );
    } else {
        eprintln!(
            "HTTP 404. Check the POST URL above and model ID {:?}. For MLflow, use the gateway endpoint name.",
            cfg.target.model
        );
    }
    eprintln!("If supported, run with --list-models instead of --smoke to see available IDs.");
}

fn now(origin: Instant) -> f64 {
    origin.elapsed().as_secs_f64() * 1000.
}

fn observe_body_read(r: &mut Request, at: f64, bytes: Option<usize>) {
    if let Some(bytes) = bytes.filter(|n| *n > 0) {
        r.received_bytes += bytes;
        r.first_byte_ms.get_or_insert(at);
    }
    r.receive_ms = r.first_byte_ms.map(|first| at - first);
}

pub async fn measure_mode(
    client: &Client,
    url: &Url,
    body: Vec<u8>,
    origin: Instant,
    ollama: bool,
    streaming: bool,
    capture: bool,
) -> Request {
    measure_prefill(
        client,
        url,
        body,
        origin,
        if ollama {
            Protocol::Ollama
        } else {
            Protocol::Chat
        },
        streaming,
        capture,
        None,
        None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn measure_prefill(
    client: &Client,
    url: &Url,
    body: Vec<u8>,
    origin: Instant,
    protocol: Protocol,
    streaming: bool,
    capture: bool,
    mut permit: Option<tokio::sync::OwnedSemaphorePermit>,
    session: Option<&str>,
) -> Request {
    let sent_bytes = body.len();
    let mut builder = client.post(url.clone()).body(body);
    if let Some(id) = session {
        builder = builder.header("X-InferBench-Session", id);
    }
    let ollama = protocol == Protocol::Ollama;
    let mut r = Request {
        start_ms: now(origin),
        sent_bytes,
        ..Request::default()
    };
    let outcome = async {
        let (result, setup) = crate::network::observe(builder.send()).await;
        r.dns_ms = setup.dns;
        r.connect_ms = setup.connect;
        r.tcp_connect_ms = setup.tcp_connect;
        r.connection_reused = setup.connection_reused;
        let mut response = result.map_err(|e| {
            if e.is_timeout() {
                ("timeout", "send_timeout")
            } else if e.is_connect() {
                ("http_error", "connect")
            } else {
                ("http_error", "send")
            }
        })?;
        let status = response.status();
        let elapsed = now(origin) - r.start_ms;
        r.headers_ms = Some(elapsed);
        r.send_wait_ms = r.without_connect(elapsed);
        r.server_wait_ms = r.send_wait_ms;
        r.http_status = Some(status.as_u16());
        if status.as_u16() == 404 {
            return Err(("http_error", not_found(&mut response, &mut r, origin).await));
        }
        if status.as_u16() == 429 {
            return Err(("rate_limit", "http_429"));
        }
        if !status.is_success() {
            return Err(("http_error", "http_status"));
        }
        let mut parser = Decoder::default();
        parser.protocol = protocol;
        parser.capture = capture;
        let mut data = Vec::new();
        loop {
            let bytes = response.chunk().await.map_err(|e| {
                if e.is_timeout() {
                    ("timeout", "read_timeout")
                } else {
                    ("stream_error", "read")
                }
            })?;
            let at = now(origin);
            observe_body_read(&mut r, at, bytes.as_ref().map(|bytes| bytes.len()));
            match bytes {
                Some(bytes) => {
                    if ollama {
                        if parser
                            .ollama(&bytes, at, &mut r)
                            .map_err(|e| ("stream_error", e))?
                        {
                            break;
                        }
                        if r.first_ms.is_some() {
                            permit.take();
                        }
                        continue;
                    }
                    if !streaming {
                        if data.len() + bytes.len() > 16 * 1024 * 1024 {
                            return Err(("stream_error", "response_too_large"));
                        }
                        data.extend_from_slice(&bytes);
                        continue;
                    }
                    if parser
                        .push(&bytes, at, &mut r)
                        .map_err(|reason| ("stream_error", reason))?
                    {
                        break;
                    }
                    if r.first_ms.is_some() {
                        permit.take();
                    }
                }
                None => {
                    if ollama {
                        if !parser
                            .ollama(b"\n", at, &mut r)
                            .map_err(|e| ("stream_error", e))?
                        {
                            return Err(("stream_error", "missing_done"));
                        }
                        break;
                    }
                    if !streaming {
                        parser
                            .json_response(&data, at, &mut r)
                            .map_err(|e| ("stream_error", e))?;
                        break;
                    }
                    parser
                        .eof(at, &mut r)
                        .map_err(|reason| ("stream_error", reason))?;
                    break;
                }
            }
        }
        if r.first_ms.is_none() && !protocol.retrieval() {
            return Err((
                "empty",
                if r.finish_reason == Some("length") {
                    "length_before_text"
                } else if r.reasoning_events > 0 || r.reasoning_tokens.is_some_and(|n| n > 0) {
                    "reasoning_without_text"
                } else {
                    "no_text"
                },
            ));
        }
        Ok(())
    }
    .await;
    r.end_ms = now(origin);
    r.headers_to_body_ms = r
        .ttfb()
        .zip(r.headers_ms)
        .map(|(first, headers)| first - headers);
    r.ttfb_after_connect_ms = r.ttfb().and_then(|ms| r.without_connect(ms));
    r.latency_after_connect_ms = r.without_connect(r.latency());
    if !streaming {
        r.first_ms = None;
        r.last_ms = None;
        r.first_chunk_tokens = None;
        r.content_events = 0;
    }
    r.ttft_after_connect_ms = r.ttft().and_then(|ms| r.without_connect(ms));
    match outcome {
        Ok(()) => {
            r.status = "ok";
            r.input_tokens_per_ttft_second = Request::rate(r.input_tokens, r.ttft());
        }
        Err((status, reason)) => {
            r.status = status;
            r.error = Some(reason);
        }
    }
    r
}

/// The two phases use separate clocks. Jobs are only polled when a slot is free.
async fn phase(
    client: &Client,
    url: &Url,
    bodies: Vec<Vec<u8>>,
    level: usize,
    save_for: Option<usize>,
    counter: &crate::workload::Counter,
) -> Vec<Request> {
    let origin = Instant::now();
    let mut requests = stream::iter(bodies)
        .map(|body| async move {
            let mut r = measure_mode(
                client,
                url,
                body,
                origin,
                false,
                true,
                save_for.is_some() || counter.0.is_some(),
            )
            .await;
            r.finish_metrics(counter);
            if let Some(attempts) = save_for {
                r.save_response(attempts);
            }
            r.text = String::new();
            r
        })
        .buffer_unordered(level)
        .collect::<Vec<_>>()
        .await;
    requests.sort_by(|a, b| a.start_ms.total_cmp(&b.start_ms));
    requests
}

pub async fn run<'a>(
    cfg: &'a Config,
    url: Url,
    prompts: &[String],
    counter: &crate::workload::Counter,
) -> Result<Report<'a>> {
    let client = client(cfg)?;
    let load = &cfg.load;
    let mut steps = Vec::new();
    let mut counts = false;
    let mut index = 0;
    for &level in &load.levels {
        let mut bytes = 0usize;
        let mut prepare = |n| {
            (0..n)
                .map(|_| {
                    let body = cfg.payload(prompts, index);
                    bytes += body.len();
                    ensure!(bytes <= 256 * 1024 * 1024,
                        "prepared prompts exceed 256 MiB per level, lower the request count or prompt length");
                    index += 1;
                    Ok(body)
                })
                .collect::<Result<Vec<_>>>()
        };
        let warm = prepare(load.warmup_per_level)?;
        let jobs = prepare(load.requests_per_level)?;
        eprintln!(
            "c={level}: warming up ({}), then measuring {} requests",
            warm.len(),
            jobs.len()
        );
        let warmup = phase(&client, &url, warm, level, None, &Default::default()).await;
        if let Some(r) = warmup.iter().find(|r| r.status != "ok") {
            explain_failure(r, cfg);
            eprintln!(
                "Warm-up failure: {} {:?} {:?}",
                r.status, r.http_status, r.error
            );
            ensure!(
                warmup.iter().any(|r| r.status == "ok"),
                "all warm-ups failed, stopping before the measured load"
            );
        }
        let save_for = cfg
            .workload
            .save_responses
            .then_some(load.levels.len() * load.requests_per_level);
        let requests = phase(&client, &url, jobs, level, save_for, counter).await;
        counts |= requests
            .iter()
            .any(|r| r.input_tokens.is_some() || r.output_tokens.is_some());
        let summary = Summary::new(&requests, cfg.targets);
        summary.print(level, requests.len());
        let failed = summary.successful == 0;
        if let Some(r) = requests.iter().find(|r| r.status != "ok") {
            explain_failure(r, cfg);
            eprintln!(
                "  first failure: {} {:?} {:?}",
                r.status, r.http_status, r.error
            );
        }
        steps.push(Step {
            concurrency: level,
            requests,
            summary,
        });
        if failed {
            break;
        }
    }
    Ok(Report {
        schema_version: 1,
        source: "measured",
        token_source: if counter.0.is_some() {
            "tokenizer"
        } else if counts {
            "provider"
        } else {
            "unknown"
        },
        model: &cfg.target.model,
        workload: &cfg.name,
        seed: cfg.seed,
        generation: &cfg.workload,
        load,
        targets: cfg.targets,
        steps,
    })
}
