//! Standalone bounded upstream response adapter for InferBench's gateway.
//!
//! Accepts an already-sent `reqwest::Response` (with redirects disabled and timeouts
//! configured by the caller) for `"chat"`, `"embeddings"`, or `"responses"`, enforces
//! byte and framing limits, rewrites response `model` fields to the route `alias`,
//! tracks `first_byte_ms`, `ttft_ms`, and token usage, sanitizes errors and headers,
//! and guarantees the `finish` callback runs exactly once (including on client drop).

use axum::{
    body::{Body, Bytes},
    http::{HeaderValue, StatusCode, header},
    response::Response,
};
use futures_util::{Stream, StreamExt};
use serde_json::{Value, json};
use std::{
    convert::Infallible,
    pin::Pin,
    task::{Context, Poll},
    time::Instant,
};

const MAX_NONSTREAM_BYTES: usize = 16 * 1024 * 1024;
const MAX_SSE_EVENT_BYTES: usize = 4 * 1024 * 1024;
const MAX_SSE_STREAM_BYTES: usize = 64 * 1024 * 1024;
const MAX_SSE_FRAMES: usize = 200_000;
const MAX_EVENT_TYPE_BYTES: usize = 128;
const MAX_EVENT_ID_BYTES: usize = 128;
const MAX_RETRY_AFTER_SECS: u64 = 86_400;

type ByteStream = Pin<Box<dyn Stream<Item = reqwest::Result<Bytes>> + Send>>;

#[derive(Default, Debug, Clone)]
pub struct Outcome {
    pub status: u16,
    pub reason: String,
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
    pub first_byte_ms: Option<u64>,
    pub ttft_ms: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Protocol {
    Chat,
    Embeddings,
    Responses,
}

impl Protocol {
    fn parse(protocol: &str) -> Option<Self> {
        match protocol {
            "chat" => Some(Self::Chat),
            "embeddings" => Some(Self::Embeddings),
            "responses" => Some(Self::Responses),
            _ => None,
        }
    }
}

struct FinishGuard {
    finish: Option<Box<dyn FnOnce(Outcome) + Send + 'static>>,
    outcome: Outcome,
}

impl FinishGuard {
    fn new(finish: Box<dyn FnOnce(Outcome) + Send + 'static>) -> Self {
        Self {
            finish: Some(finish),
            outcome: Outcome {
                status: 499,
                reason: "cancelled".to_owned(),
                ..Outcome::default()
            },
        }
    }

    fn record_first_byte(&mut self, started: Instant) {
        if self.outcome.first_byte_ms.is_none() {
            self.outcome.first_byte_ms = Some(elapsed_ms(started));
        }
    }

    fn record_ttft(&mut self, started: Instant) {
        if self.outcome.ttft_ms.is_none() {
            self.outcome.ttft_ms = Some(elapsed_ms(started));
        }
    }

    fn complete(&mut self, status: u16, reason: &str) {
        self.outcome.status = status;
        self.outcome.reason = reason.to_owned();
        if let Some(cb) = self.finish.take() {
            cb(std::mem::take(&mut self.outcome));
        }
    }
}

impl Drop for FinishGuard {
    fn drop(&mut self) {
        if let Some(cb) = self.finish.take() {
            cb(std::mem::take(&mut self.outcome));
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct ErrorSpec {
    status: StatusCode,
    reason: &'static str,
    err_type: &'static str,
    code: &'static str,
    message: &'static str,
    forward_retry_after: bool,
}

const ERR_UNSUPPORTED_PROTOCOL: ErrorSpec = ErrorSpec {
    status: StatusCode::BAD_REQUEST,
    reason: "unsupported_protocol",
    err_type: "invalid_request_error",
    code: "unsupported_protocol",
    message: "Requested protocol or streaming mode is not supported.",
    forward_retry_after: false,
};

const ERR_UPSTREAM: ErrorSpec = ErrorSpec {
    status: StatusCode::BAD_GATEWAY,
    reason: "upstream_error",
    err_type: "server_error",
    code: "upstream_error",
    message: "Upstream request failed.",
    forward_retry_after: false,
};

const ERR_TIMEOUT: ErrorSpec = ErrorSpec {
    status: StatusCode::GATEWAY_TIMEOUT,
    reason: "timeout",
    err_type: "timeout_error",
    code: "upstream_timeout",
    message: "Upstream request timed out.",
    forward_retry_after: false,
};

const ERR_MALFORMED_RESPONSE: ErrorSpec = ErrorSpec {
    status: StatusCode::BAD_GATEWAY,
    reason: "malformed_response",
    err_type: "server_error",
    code: "malformed_response",
    message: "Upstream returned an invalid response.",
    forward_retry_after: false,
};

const ERR_MALFORMED_STREAM: ErrorSpec = ErrorSpec {
    status: StatusCode::BAD_GATEWAY,
    reason: "malformed_stream",
    err_type: "server_error",
    code: "malformed_stream",
    message: "Upstream returned an invalid stream.",
    forward_retry_after: false,
};

const ERR_TOO_LARGE: ErrorSpec = ErrorSpec {
    status: StatusCode::BAD_GATEWAY,
    reason: "response_too_large",
    err_type: "server_error",
    code: "response_too_large",
    message: "Upstream response exceeded the allowed limit.",
    forward_retry_after: false,
};

const ERR_SERIALIZE: ErrorSpec = ErrorSpec {
    status: StatusCode::INTERNAL_SERVER_ERROR,
    reason: "serialization_error",
    err_type: "server_error",
    code: "internal_error",
    message: "Failed to encode gateway response.",
    forward_retry_after: false,
};

fn map_upstream_status(status: u16) -> ErrorSpec {
    match status {
        400 => ErrorSpec {
            status: StatusCode::BAD_REQUEST,
            reason: "upstream_error",
            err_type: "invalid_request_error",
            code: "upstream_bad_request",
            message: "Request was rejected by the upstream model.",
            forward_retry_after: false,
        },
        404 => ErrorSpec {
            status: StatusCode::NOT_FOUND,
            reason: "upstream_error",
            err_type: "not_found_error",
            code: "not_found",
            message: "Requested model or resource was not found.",
            forward_retry_after: false,
        },
        408 | 504 => ERR_TIMEOUT,
        409 => ErrorSpec {
            status: StatusCode::CONFLICT,
            reason: "upstream_error",
            err_type: "conflict_error",
            code: "conflict",
            message: "Request conflicted with upstream state.",
            forward_retry_after: false,
        },
        413 => ErrorSpec {
            status: StatusCode::PAYLOAD_TOO_LARGE,
            reason: "upstream_error",
            err_type: "invalid_request_error",
            code: "payload_too_large",
            message: "Request exceeded the upstream size limit.",
            forward_retry_after: false,
        },
        415 => ErrorSpec {
            status: StatusCode::UNSUPPORTED_MEDIA_TYPE,
            reason: "upstream_error",
            err_type: "invalid_request_error",
            code: "unsupported_media_type",
            message: "Request media type was rejected upstream.",
            forward_retry_after: false,
        },
        422 => ErrorSpec {
            status: StatusCode::UNPROCESSABLE_ENTITY,
            reason: "upstream_error",
            err_type: "invalid_request_error",
            code: "unprocessable_entity",
            message: "Request could not be processed upstream.",
            forward_retry_after: false,
        },
        429 => ErrorSpec {
            status: StatusCode::TOO_MANY_REQUESTS,
            reason: "rate_limited",
            err_type: "rate_limit_error",
            code: "rate_limit_exceeded",
            message: "Upstream rate limit exceeded.",
            forward_retry_after: true,
        },
        503 => ErrorSpec {
            status: StatusCode::SERVICE_UNAVAILABLE,
            reason: "upstream_error",
            err_type: "server_error",
            code: "service_unavailable",
            message: "Upstream service is temporarily unavailable.",
            forward_retry_after: true,
        },
        // Never pass through 401/403 (upstream auth belongs to the gateway) or 3xx/5xx/other.
        _ => ERR_UPSTREAM,
    }
}

pub async fn response(
    upstream: reqwest::Response,
    protocol: &str,
    stream: bool,
    alias: &str,
    id: &str,
    started: Instant,
    finish: Box<dyn FnOnce(Outcome) + Send + 'static>,
) -> Response {
    let mut guard = FinishGuard::new(finish);

    let Some(proto) = Protocol::parse(protocol) else {
        drop(upstream);
        return finish_error(&mut guard, ERR_UNSUPPORTED_PROTOCOL, id, None);
    };
    if proto == Protocol::Embeddings && stream {
        drop(upstream);
        return finish_error(&mut guard, ERR_UNSUPPORTED_PROTOCOL, id, None);
    }

    let status = upstream.status().as_u16();
    if status != StatusCode::OK.as_u16() {
        let spec = map_upstream_status(status);
        let retry_after = spec
            .forward_retry_after
            .then(|| {
                upstream
                    .headers()
                    .get(reqwest::header::RETRY_AFTER)
                    .and_then(|v| sanitize_retry_after(v.to_str().ok()?))
            })
            .flatten();
        drop(upstream);
        return finish_error(&mut guard, spec, id, retry_after);
    }

    let content_type = upstream
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok());

    if stream {
        if let Some(ct) = content_type
            && !is_sse_content_type(ct)
        {
            drop(upstream);
            return finish_error(&mut guard, ERR_MALFORMED_STREAM, id, None);
        }
        let byte_stream: ByteStream = Box::pin(upstream.bytes_stream());
        let body_stream = SseBodyStream::new(
            byte_stream,
            proto,
            alias.to_owned(),
            id.to_owned(),
            started,
            guard,
        );
        return build_sse_response(body_stream, id);
    }

    if let Some(ct) = content_type
        && !is_json_content_type(ct)
    {
        drop(upstream);
        return finish_error(&mut guard, ERR_MALFORMED_RESPONSE, id, None);
    }
    if upstream
        .content_length()
        .is_some_and(|len| len > MAX_NONSTREAM_BYTES as u64)
    {
        drop(upstream);
        return finish_error(&mut guard, ERR_TOO_LARGE, id, None);
    }

    handle_nonstream(upstream, proto, alias, id, started, guard).await
}

async fn handle_nonstream(
    upstream: reqwest::Response,
    proto: Protocol,
    alias: &str,
    id: &str,
    started: Instant,
    mut guard: FinishGuard,
) -> Response {
    let mut byte_stream = upstream.bytes_stream();
    let mut buf = Vec::new();

    while let Some(item) = byte_stream.next().await {
        let chunk = match item {
            Ok(chunk) => chunk,
            Err(err) => {
                drop(byte_stream);
                let spec = if err.is_timeout() {
                    ERR_TIMEOUT
                } else {
                    ERR_UPSTREAM
                };
                return finish_error(&mut guard, spec, id, None);
            }
        };
        if chunk.is_empty() {
            continue;
        }
        guard.record_first_byte(started);
        let Some(next_len) = buf.len().checked_add(chunk.len()) else {
            drop(byte_stream);
            return finish_error(&mut guard, ERR_TOO_LARGE, id, None);
        };
        if next_len > MAX_NONSTREAM_BYTES {
            drop(byte_stream);
            return finish_error(&mut guard, ERR_TOO_LARGE, id, None);
        }
        buf.extend_from_slice(&chunk);
    }
    drop(byte_stream);

    let mut value: Value = match serde_json::from_slice::<Value>(&buf) {
        Ok(v) if v.is_object() => v,
        _ => return finish_error(&mut guard, ERR_MALFORMED_RESPONSE, id, None),
    };
    if has_error_field(&value) {
        return finish_error(&mut guard, ERR_UPSTREAM, id, None);
    }

    match proto {
        Protocol::Chat => {
            if !validate_chat_object(&value, false) || chat_finished(&value) != Ok(true) {
                return finish_error(&mut guard, ERR_MALFORMED_RESPONSE, id, None);
            }
            if has_chat_visible_text(&value, false) {
                guard.record_ttft(started);
            }
            extract_usage(&value["usage"], Protocol::Chat, &mut guard.outcome);
            replace_model(&mut value, alias);
        }
        Protocol::Embeddings => {
            if !validate_embeddings_object(&value) {
                return finish_error(&mut guard, ERR_MALFORMED_RESPONSE, id, None);
            }
            extract_embeddings_usage(&value["usage"], &mut guard.outcome);
            replace_model(&mut value, alias);
        }
        Protocol::Responses => {
            if !matches!(value["status"].as_str(), Some("completed" | "incomplete")) {
                return finish_error(&mut guard, ERR_UPSTREAM, id, None);
            }
            if !value.get("output").is_some_and(Value::is_array)
                || !value["output"]
                    .as_array()
                    .is_some_and(|items| items.iter().all(Value::is_object))
            {
                return finish_error(&mut guard, ERR_MALFORMED_RESPONSE, id, None);
            }
            if has_responses_output_text(&value) {
                guard.record_ttft(started);
            }
            extract_usage(&value["usage"], Protocol::Responses, &mut guard.outcome);
            replace_model(&mut value, alias);
        }
    }

    let encoded = match serde_json::to_vec(&value) {
        Ok(bytes) => bytes,
        Err(_) => return finish_error(&mut guard, ERR_SERIALIZE, id, None),
    };

    guard.complete(StatusCode::OK.as_u16(), "ok");
    build_json_response(StatusCode::OK, Bytes::from(encoded), id, None)
}

fn finish_error(
    guard: &mut FinishGuard,
    spec: ErrorSpec,
    id: &str,
    retry_after: Option<HeaderValue>,
) -> Response {
    let body = error_json_bytes(spec, id);
    guard.complete(spec.status.as_u16(), spec.reason);
    build_json_response(spec.status, body, id, retry_after)
}

fn error_json_bytes(spec: ErrorSpec, id: &str) -> Bytes {
    let payload = json!({
        "error": {
            "message": spec.message,
            "type": spec.err_type,
            "code": spec.code,
            "request_id": id,
        }
    });
    serde_json::to_vec(&payload)
        .map(Bytes::from)
        .unwrap_or_else(|_| {
            Bytes::from_static(
                br#"{"error":{"message":"Upstream request failed.","type":"server_error","code":"upstream_error"}}"#,
            )
        })
}

fn error_sse_frame(proto: Protocol, spec: ErrorSpec, id: &str) -> Bytes {
    let mut out = Vec::with_capacity(192);
    let payload = match proto {
        Protocol::Responses => {
            out.extend_from_slice(b"event: error\n");
            json!({
                "type": "error",
                "code": spec.code,
                "message": spec.message,
                "param": Value::Null,
                "request_id": id,
            })
        }
        Protocol::Chat | Protocol::Embeddings => json!({
            "error": {
                "message": spec.message,
                "type": spec.err_type,
                "code": spec.code,
                "request_id": id,
            }
        }),
    };
    out.extend_from_slice(b"data: ");
    if let Ok(encoded) = serde_json::to_vec(&payload) {
        out.extend_from_slice(&encoded);
    } else {
        out.extend_from_slice(
            br#"{"error":{"message":"Upstream request failed.","type":"server_error","code":"upstream_error"}}"#,
        );
    }
    out.extend_from_slice(b"\n\n");
    Bytes::from(out)
}

fn build_json_response(
    status: StatusCode,
    body: Bytes,
    id: &str,
    retry_after: Option<HeaderValue>,
) -> Response {
    let mut response = Response::new(Body::from(body));
    *response.status_mut() = status;
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    if let Some(val) = sanitize_request_id_header(id) {
        headers.insert("x-request-id", val);
    }
    if let Some(val) = retry_after {
        headers.insert(header::RETRY_AFTER, val);
    }
    response
}

fn build_sse_response(stream: SseBodyStream, id: &str) -> Response {
    let mut response = Response::new(Body::from_stream(stream));
    *response.status_mut() = StatusCode::OK;
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/event-stream; charset=utf-8"),
    );
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("no-store, no-transform"),
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert("x-accel-buffering", HeaderValue::from_static("no"));
    if let Some(val) = sanitize_request_id_header(id) {
        headers.insert("x-request-id", val);
    }
    response
}

fn elapsed_ms(started: Instant) -> u64 {
    u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX)
}

fn content_type_essence(value: &str) -> &str {
    value.split(';').next().unwrap_or_default().trim()
}

fn is_json_content_type(value: &str) -> bool {
    let essence = content_type_essence(value);
    essence.eq_ignore_ascii_case("application/json")
        || (essence.len() > 5
            && essence.contains('/')
            && essence[essence.len() - 5..].eq_ignore_ascii_case("+json")
            && essence.is_ascii())
}

fn is_sse_content_type(value: &str) -> bool {
    content_type_essence(value).eq_ignore_ascii_case("text/event-stream")
}

fn sanitize_request_id_header(id: &str) -> Option<HeaderValue> {
    if id.is_empty() || id.len() > 128 || !id.bytes().all(|b| b.is_ascii_graphic()) {
        return None;
    }
    HeaderValue::from_str(id).ok()
}

fn sanitize_retry_after(raw: &str) -> Option<HeaderValue> {
    let s = raw.trim_matches(|c| matches!(c, ' ' | '\t'));
    if s.is_empty() || s.len() > 35 {
        return None;
    }
    if s.bytes().all(|b| b.is_ascii_digit()) {
        let secs = s
            .parse::<u64>()
            .unwrap_or(MAX_RETRY_AFTER_SECS)
            .min(MAX_RETRY_AFTER_SECS);
        return HeaderValue::from_str(&secs.to_string()).ok();
    }
    if is_valid_imf_fixdate(s) {
        return HeaderValue::from_str(s).ok();
    }
    None
}

/// Strictly validates RFC 9110 IMF-fixdate: `Wed, 21 Oct 2015 07:28:00 GMT`.
fn is_valid_imf_fixdate(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() != 29 || !b.is_ascii() {
        return false;
    }
    let day_name = &b[0..3];
    if !matches!(
        day_name,
        b"Mon" | b"Tue" | b"Wed" | b"Thu" | b"Fri" | b"Sat" | b"Sun"
    ) {
        return false;
    }
    if &b[3..5] != b", " || b[7] != b' ' || b[11] != b' ' || b[16] != b' ' {
        return false;
    }
    if b[19] != b':' || b[22] != b':' || &b[25..29] != b" GMT" {
        return false;
    }
    let Some(day) = parse_ascii_u32(&b[5..7]) else {
        return false;
    };
    let month = &b[8..11];
    let Some(year) = parse_ascii_u32(&b[12..16]) else {
        return false;
    };
    let Some(hour) = parse_ascii_u32(&b[17..19]) else {
        return false;
    };
    let Some(minute) = parse_ascii_u32(&b[20..22]) else {
        return false;
    };
    let Some(second) = parse_ascii_u32(&b[23..25]) else {
        return false;
    };
    let max_day = match month {
        b"Jan" | b"Mar" | b"May" | b"Jul" | b"Aug" | b"Oct" | b"Dec" => 31,
        b"Apr" | b"Jun" | b"Sep" | b"Nov" => 30,
        b"Feb" => {
            if (year % 4 == 0 && year % 100 != 0) || year % 400 == 0 {
                29
            } else {
                28
            }
        }
        _ => return false,
    };
    (1..=max_day).contains(&day) && year >= 1970 && hour <= 23 && minute <= 59 && second <= 60
}

fn parse_ascii_u32(bytes: &[u8]) -> Option<u32> {
    let mut val = 0u32;
    for &byte in bytes {
        if !byte.is_ascii_digit() {
            return None;
        }
        val = val.checked_mul(10)?.checked_add(u32::from(byte - b'0'))?;
    }
    Some(val)
}

fn has_error_field(value: &Value) -> bool {
    value.get("error").is_some_and(|err| !err.is_null())
}

fn replace_model(value: &mut Value, alias: &str) {
    if alias.is_empty() {
        return;
    }
    if let Some(obj) = value.as_object_mut()
        && obj.get("model").is_some_and(Value::is_string)
    {
        obj.insert("model".to_owned(), Value::String(alias.to_owned()));
    }
}

fn extract_usage(usage: &Value, proto: Protocol, outcome: &mut Outcome) {
    if !usage.is_object() {
        return;
    }
    let (input, output) = match proto {
        Protocol::Responses => (
            usage["input_tokens"]
                .as_u64()
                .or_else(|| usage["prompt_tokens"].as_u64()),
            usage["output_tokens"]
                .as_u64()
                .or_else(|| usage["completion_tokens"].as_u64()),
        ),
        Protocol::Chat | Protocol::Embeddings => (
            usage["prompt_tokens"]
                .as_u64()
                .or_else(|| usage["input_tokens"].as_u64()),
            usage["completion_tokens"]
                .as_u64()
                .or_else(|| usage["output_tokens"].as_u64()),
        ),
    };
    if let Some(n) = input {
        outcome.input_tokens = Some(n);
    }
    if let Some(n) = output {
        outcome.output_tokens = Some(n);
    }
}

fn extract_embeddings_usage(usage: &Value, outcome: &mut Outcome) {
    if !usage.is_object() {
        return;
    }
    if let Some(n) = ["prompt_tokens", "input_tokens", "total_tokens"]
        .iter()
        .find_map(|&k| usage[k].as_u64())
    {
        outcome.input_tokens = Some(n);
    }
}

fn validate_embeddings_object(value: &Value) -> bool {
    value["data"].as_array().is_some_and(|items| {
        !items.is_empty()
            && items.iter().all(|item| {
                item.is_object()
                    && (item["embedding"]
                        .as_array()
                        .is_some_and(|a| !a.is_empty() && a.iter().all(Value::is_number))
                        || item["embedding"].as_str().is_some_and(|s| !s.is_empty()))
            })
    })
}

fn validate_chat_object(value: &Value, allow_usage_only: bool) -> bool {
    if let Some(choices) = value.get("choices") {
        return choices
            .as_array()
            .is_some_and(|items| items.iter().all(Value::is_object));
    }
    allow_usage_only && (value["usage"].is_object() || value["timings"].is_object())
}

// The gateway admits a single choice. Only a recognized terminal reason can
// authorize settlement, even when a provider attaches usage to a failed frame.
fn chat_finished(value: &Value) -> Result<bool, ()> {
    let Some(choices) = value["choices"].as_array().filter(|a| !a.is_empty()) else {
        return Ok(false);
    };
    let [choice] = choices.as_slice() else {
        return Err(());
    };
    if choice.get("index").is_some_and(|i| i.as_u64() != Some(0)) {
        return Err(());
    }
    match &choice["finish_reason"] {
        Value::Null => Ok(false),
        Value::String(s)
            if matches!(
                s.as_str(),
                "stop" | "length" | "tool_calls" | "function_call" | "content_filter"
            ) =>
        {
            Ok(true)
        }
        _ => Err(()),
    }
}

fn has_chat_visible_text(value: &Value, stream: bool) -> bool {
    let Some(choices) = value["choices"].as_array() else {
        return false;
    };
    for choice in choices {
        if choice["index"].as_u64().unwrap_or(0) != 0 {
            continue;
        }
        let target = if stream {
            if choice["message"].is_object() && choice["delta"]["content"].is_null() {
                &choice["message"]
            } else {
                &choice["delta"]
            }
        } else {
            &choice["message"]
        };
        if content_has_visible_text(&target["content"]) {
            return true;
        }
    }
    false
}

fn content_has_visible_text(content: &Value) -> bool {
    match content {
        Value::String(s) => !s.trim().is_empty(),
        Value::Array(parts) => parts.iter().any(|part| {
            matches!(part["type"].as_str(), Some("text" | "output_text"))
                && part["text"].as_str().is_some_and(|s| !s.trim().is_empty())
        }),
        _ => false,
    }
}

fn has_responses_output_text(response: &Value) -> bool {
    response["output"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|item| item["type"].as_str() == Some("message"))
        .flat_map(|item| item["content"].as_array().into_iter().flatten())
        .any(|part| {
            part["type"].as_str() == Some("output_text")
                && part["text"].as_str().is_some_and(|s| !s.trim().is_empty())
        })
}

enum Step {
    Frame(Bytes),
    Terminal(Bytes),
    NeedMore,
    Error(ErrorSpec),
}

struct SseDecoder {
    protocol: Protocol,
    line: Vec<u8>,
    data: Vec<u8>,
    event_type: Option<String>,
    event_id: Option<String>,
    event_bytes: usize,
    saw_comment: bool,
    after_cr: bool,
    first_line: bool,
    saw_terminal: bool,
    saw_finish_reason: bool,
    frames: usize,
}

impl SseDecoder {
    fn new(protocol: Protocol) -> Self {
        Self {
            protocol,
            line: Vec::new(),
            data: Vec::new(),
            event_type: None,
            event_id: None,
            event_bytes: 0,
            saw_comment: false,
            after_cr: false,
            first_line: true,
            saw_terminal: false,
            saw_finish_reason: false,
            frames: 0,
        }
    }

    fn reset_event(&mut self) {
        self.data.clear();
        self.event_type = None;
        self.event_id = None;
        self.event_bytes = 0;
        self.saw_comment = false;
    }

    fn consume(
        &mut self,
        chunk: &[u8],
        offset: &mut usize,
        alias: &str,
        started: Instant,
        guard: &mut FinishGuard,
        eof_flush: bool,
    ) -> Step {
        while *offset < chunk.len() {
            if self.after_cr && chunk[*offset] == b'\n' {
                self.after_cr = false;
                *offset += 1;
                continue;
            }
            self.after_cr = false;

            let rem = &chunk[*offset..];
            if let Some(pos) = rem.iter().position(|&b| matches!(b, b'\r' | b'\n')) {
                let slice = &rem[..pos];
                if !slice.is_empty() {
                    if self.event_bytes.saturating_add(slice.len()) > MAX_SSE_EVENT_BYTES {
                        return Step::Error(ERR_MALFORMED_STREAM);
                    }
                    self.event_bytes += slice.len();
                    self.line.extend_from_slice(slice);
                }
                let term = rem[pos];
                self.after_cr = term == b'\r';
                *offset += pos + 1;

                match self.finish_line(alias, started, guard, eof_flush) {
                    Step::NeedMore => continue,
                    other => return other,
                }
            } else {
                if self.event_bytes.saturating_add(rem.len()) > MAX_SSE_EVENT_BYTES {
                    return Step::Error(ERR_MALFORMED_STREAM);
                }
                self.event_bytes += rem.len();
                self.line.extend_from_slice(rem);
                *offset = chunk.len();
                return Step::NeedMore;
            }
        }
        Step::NeedMore
    }

    fn finish_line(
        &mut self,
        alias: &str,
        started: Instant,
        guard: &mut FinishGuard,
        eof_flush: bool,
    ) -> Step {
        if self.event_bytes >= MAX_SSE_EVENT_BYTES {
            return Step::Error(ERR_MALFORMED_STREAM);
        }
        self.event_bytes += 1;

        let is_first_line = self.first_line;
        self.first_line = false;

        if self.line.is_empty() {
            return self.dispatch_event(alias, started, guard, eof_flush);
        }

        let raw_line = if is_first_line {
            self.line
                .strip_prefix(b"\xef\xbb\xbf")
                .unwrap_or(&self.line)
        } else {
            &self.line
        };

        if raw_line.starts_with(b":") {
            self.saw_comment = true;
            self.line.clear();
            return Step::NeedMore;
        }

        let Some(colon) = raw_line.iter().position(|&b| b == b':') else {
            self.line.clear();
            return Step::Error(ERR_MALFORMED_STREAM);
        };

        let field = &raw_line[..colon];
        let mut value = &raw_line[colon + 1..];
        if let Some(stripped) = value.strip_prefix(b" ") {
            value = stripped;
        }

        match field {
            b"data" => {
                if self
                    .data
                    .len()
                    .saturating_add(value.len())
                    .saturating_add(1)
                    > MAX_SSE_EVENT_BYTES
                {
                    self.line.clear();
                    return Step::Error(ERR_MALFORMED_STREAM);
                }
                self.data.extend_from_slice(value);
                self.data.push(b'\n');
            }
            b"event" => {
                if !is_valid_event_type(value) {
                    self.line.clear();
                    return Step::Error(ERR_MALFORMED_STREAM);
                }
                match std::str::from_utf8(value) {
                    Ok(ev) => self.event_type = Some(ev.to_owned()),
                    Err(_) => {
                        self.line.clear();
                        return Step::Error(ERR_MALFORMED_STREAM);
                    }
                }
            }
            b"id" => {
                if is_valid_event_id(value)
                    && let Ok(ev_id) = std::str::from_utf8(value)
                {
                    self.event_id = Some(ev_id.to_owned());
                }
            }
            b"retry" => {
                // Intentionally drop upstream retry directives on POST responses.
            }
            _ => {
                // Ignore unknown SSE field names per spec if syntactically valid.
                if field.is_empty()
                    || !field
                        .iter()
                        .all(|&b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
                {
                    self.line.clear();
                    return Step::Error(ERR_MALFORMED_STREAM);
                }
            }
        }

        self.line.clear();
        Step::NeedMore
    }

    fn dispatch_event(
        &mut self,
        alias: &str,
        started: Instant,
        guard: &mut FinishGuard,
        eof_flush: bool,
    ) -> Step {
        if self.data.is_empty() {
            let emit_keepalive = self.saw_comment && self.event_type.is_none() && !eof_flush;
            self.reset_event();
            if emit_keepalive {
                if self.frames >= MAX_SSE_FRAMES {
                    return Step::Error(ERR_TOO_LARGE);
                }
                self.frames += 1;
                return Step::Frame(Bytes::from_static(b":\n\n"));
            }
            return Step::NeedMore;
        }

        let event_type = self.event_type.take();
        let event_id = self.event_id.take();
        let mut raw_data = std::mem::take(&mut self.data);
        if raw_data.ends_with(b"\n") {
            raw_data.pop();
        }
        self.event_bytes = 0;
        self.saw_comment = false;

        if self.frames >= MAX_SSE_FRAMES {
            return Step::Error(ERR_TOO_LARGE);
        }
        self.frames += 1;

        if event_type.as_deref() == Some("error") {
            return Step::Error(ERR_UPSTREAM);
        }

        if raw_data.trim_ascii() == b"[DONE]" {
            if self.protocol != Protocol::Chat {
                return Step::Error(ERR_MALFORMED_STREAM);
            }
            if event_type.as_deref().is_some_and(|ev| ev != "message") {
                return Step::Error(ERR_MALFORMED_STREAM);
            }
            self.saw_terminal = true;
            return Step::Terminal(format_sse(
                event_type.as_deref(),
                event_id.as_deref(),
                b"[DONE]",
            ));
        }

        let mut value: Value = match serde_json::from_slice::<Value>(&raw_data) {
            Ok(v) if v.is_object() => v,
            _ => return Step::Error(ERR_MALFORMED_STREAM),
        };
        if has_error_field(&value) {
            return Step::Error(ERR_UPSTREAM);
        }

        let is_terminal = match self.protocol {
            Protocol::Chat => {
                if !validate_chat_object(&value, true) {
                    return Step::Error(ERR_MALFORMED_STREAM);
                }
                if self.saw_finish_reason
                    && value["choices"].as_array().is_some_and(|a| !a.is_empty())
                {
                    return Step::Error(ERR_MALFORMED_STREAM);
                }
                let Ok(finished) = chat_finished(&value) else {
                    return Step::Error(ERR_UPSTREAM);
                };
                self.saw_finish_reason |= finished;
                if has_chat_visible_text(&value, true) {
                    guard.record_ttft(started);
                }
                // Partial streaming counters cannot settle a durable reservation.
                if self.saw_finish_reason && value["usage"].is_object() {
                    guard.outcome.input_tokens = None;
                    guard.outcome.output_tokens = None;
                    extract_usage(&value["usage"], Protocol::Chat, &mut guard.outcome);
                }
                replace_model(&mut value, alias);
                false
            }
            Protocol::Responses => {
                let kind = value.get("type").and_then(Value::as_str);
                let effective_kind = kind.or(event_type.as_deref());
                if matches!(
                    kind,
                    Some("error" | "response.failed" | "response.cancelled")
                ) || matches!(
                    event_type.as_deref(),
                    Some("error" | "response.failed" | "response.cancelled")
                ) {
                    return Step::Error(ERR_UPSTREAM);
                }
                let Some(effective_kind) = effective_kind else {
                    return Step::Error(ERR_MALFORMED_STREAM);
                };
                let is_text_delta = effective_kind == "response.output_text.delta";
                let terminal_status = match effective_kind {
                    "response.completed" => Some("completed"),
                    "response.incomplete" => Some("incomplete"),
                    _ => None,
                };
                let is_terminal = terminal_status.is_some();

                if let Some(resp) = value.get_mut("response") {
                    if !resp.is_object() {
                        return Step::Error(ERR_MALFORMED_STREAM);
                    }
                    if has_error_field(resp)
                        || matches!(
                            resp.get("status").and_then(Value::as_str),
                            Some("failed" | "cancelled")
                        )
                    {
                        return Step::Error(ERR_UPSTREAM);
                    }
                    if is_terminal {
                        if resp["status"].as_str() != terminal_status {
                            return Step::Error(ERR_MALFORMED_STREAM);
                        }
                        extract_usage(&resp["usage"], Protocol::Responses, &mut guard.outcome);
                    }
                    replace_model(resp, alias);
                }
                replace_model(&mut value, alias);

                if is_text_delta {
                    if value["delta"]
                        .as_str()
                        .is_some_and(|s| !s.trim().is_empty())
                    {
                        guard.record_ttft(started);
                    }
                    false
                } else if is_terminal {
                    if !value["response"].is_object() {
                        return Step::Error(ERR_MALFORMED_STREAM);
                    }
                    if guard.outcome.ttft_ms.is_none()
                        && has_responses_output_text(&value["response"])
                    {
                        guard.record_ttft(started);
                    }
                    self.saw_terminal = true;
                    true
                } else {
                    false
                }
            }
            Protocol::Embeddings => return Step::Error(ERR_UNSUPPORTED_PROTOCOL),
        };

        let encoded = match serde_json::to_vec(&value) {
            Ok(bytes) => bytes,
            Err(_) => return Step::Error(ERR_SERIALIZE),
        };
        let frame = format_sse(event_type.as_deref(), event_id.as_deref(), &encoded);
        if is_terminal {
            Step::Terminal(frame)
        } else {
            Step::Frame(frame)
        }
    }

    fn is_clean_eof(&self) -> bool {
        self.saw_terminal || (self.protocol == Protocol::Chat && self.saw_finish_reason)
    }
}

fn is_valid_event_type(bytes: &[u8]) -> bool {
    !bytes.is_empty()
        && bytes.len() <= MAX_EVENT_TYPE_BYTES
        && bytes
            .iter()
            .all(|&b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn is_valid_event_id(bytes: &[u8]) -> bool {
    !bytes.is_empty()
        && bytes.len() <= MAX_EVENT_ID_BYTES
        && bytes.iter().all(|&b| b.is_ascii_graphic())
}

fn format_sse(event_type: Option<&str>, event_id: Option<&str>, data: &[u8]) -> Bytes {
    let mut out = Vec::with_capacity(data.len() + 32);
    if let Some(ev) = event_type {
        out.extend_from_slice(b"event: ");
        out.extend_from_slice(ev.as_bytes());
        out.push(b'\n');
    }
    if let Some(ev_id) = event_id {
        out.extend_from_slice(b"id: ");
        out.extend_from_slice(ev_id.as_bytes());
        out.push(b'\n');
    }
    out.extend_from_slice(b"data: ");
    out.extend_from_slice(data);
    out.extend_from_slice(b"\n\n");
    Bytes::from(out)
}

enum StreamState {
    Streaming,
    DrainDone,
    Done,
}

struct SseBodyStream {
    upstream: Option<ByteStream>,
    current_chunk: Bytes,
    offset: usize,
    eof_reached: bool,
    total_bytes: usize,
    state: StreamState,
    decoder: SseDecoder,
    guard: FinishGuard,
    started: Instant,
    alias: String,
    id: String,
}

impl SseBodyStream {
    fn new(
        upstream: ByteStream,
        protocol: Protocol,
        alias: String,
        id: String,
        started: Instant,
        guard: FinishGuard,
    ) -> Self {
        Self {
            upstream: Some(upstream),
            current_chunk: Bytes::new(),
            offset: 0,
            eof_reached: false,
            total_bytes: 0,
            state: StreamState::Streaming,
            decoder: SseDecoder::new(protocol),
            guard,
            started,
            alias,
            id,
        }
    }

    fn fail(&mut self, spec: ErrorSpec) -> Poll<Option<Result<Bytes, Infallible>>> {
        self.upstream = None;
        self.current_chunk = Bytes::new();
        self.offset = 0;
        self.state = StreamState::Done;
        let frame = error_sse_frame(self.decoder.protocol, spec, &self.id);
        self.guard.complete(spec.status.as_u16(), spec.reason);
        Poll::Ready(Some(Ok(frame)))
    }
}

impl Stream for SseBodyStream {
    type Item = Result<Bytes, Infallible>;

    fn poll_next(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        let this = self.get_mut();

        match this.state {
            StreamState::Done => return Poll::Ready(None),
            StreamState::DrainDone => {
                this.state = StreamState::Done;
                this.guard.complete(StatusCode::OK.as_u16(), "ok");
                return Poll::Ready(None);
            }
            StreamState::Streaming => {}
        }

        loop {
            if this.offset < this.current_chunk.len() {
                match this.decoder.consume(
                    &this.current_chunk,
                    &mut this.offset,
                    &this.alias,
                    this.started,
                    &mut this.guard,
                    this.eof_reached,
                ) {
                    Step::Frame(frame) => return Poll::Ready(Some(Ok(frame))),
                    Step::Terminal(frame) => {
                        this.upstream = None;
                        this.current_chunk = Bytes::new();
                        this.offset = 0;
                        this.state = StreamState::DrainDone;
                        return Poll::Ready(Some(Ok(frame)));
                    }
                    Step::Error(spec) => return this.fail(spec),
                    Step::NeedMore => {
                        this.current_chunk = Bytes::new();
                        this.offset = 0;
                    }
                }
            }

            if this.eof_reached {
                if this.decoder.is_clean_eof() {
                    this.state = StreamState::Done;
                    this.guard.complete(StatusCode::OK.as_u16(), "ok");
                    return Poll::Ready(None);
                }
                return this.fail(ERR_MALFORMED_STREAM);
            }

            let Some(upstream) = this.upstream.as_mut() else {
                return this.fail(ERR_MALFORMED_STREAM);
            };

            match upstream.as_mut().poll_next(cx) {
                Poll::Pending => return Poll::Pending,
                Poll::Ready(None) => {
                    this.upstream = None;
                    this.eof_reached = true;
                    // Flush any final line/event lacking a trailing blank line.
                    this.current_chunk = Bytes::from_static(b"\n\n");
                    this.offset = 0;
                }
                Poll::Ready(Some(Err(err))) => {
                    let spec = if err.is_timeout() {
                        ERR_TIMEOUT
                    } else {
                        ERR_UPSTREAM
                    };
                    return this.fail(spec);
                }
                Poll::Ready(Some(Ok(chunk))) => {
                    if chunk.is_empty() {
                        continue;
                    }
                    this.guard.record_first_byte(this.started);
                    let Some(next_total) = this.total_bytes.checked_add(chunk.len()) else {
                        return this.fail(ERR_TOO_LARGE);
                    };
                    if next_total > MAX_SSE_STREAM_BYTES {
                        return this.fail(ERR_TOO_LARGE);
                    }
                    this.total_bytes = next_total;
                    this.current_chunk = chunk;
                    this.offset = 0;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        sync::{
            Arc, Mutex,
            atomic::{AtomicBool, AtomicUsize, Ordering},
        },
        time::Duration,
    };
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };

    #[derive(Default)]
    struct Capture {
        calls: AtomicUsize,
        outcome: Mutex<Option<Outcome>>,
    }

    impl Capture {
        fn new() -> Arc<Self> {
            Arc::new(Self::default())
        }

        fn callback(self: &Arc<Self>) -> Box<dyn FnOnce(Outcome) + Send + 'static> {
            let capture = Arc::clone(self);
            Box::new(move |outcome| {
                capture.calls.fetch_add(1, Ordering::SeqCst);
                *capture.outcome.lock().unwrap() = Some(outcome);
            })
        }

        fn calls(&self) -> usize {
            self.calls.load(Ordering::SeqCst)
        }

        fn take(&self) -> Outcome {
            self.outcome
                .lock()
                .unwrap()
                .clone()
                .expect("finish callback was not invoked")
        }
    }

    async fn start_raw_server<F, Fut>(handler: F) -> String
    where
        F: FnOnce(tokio::net::TcpStream) -> Fut + Send + 'static,
        Fut: std::future::Future<Output = ()> + Send + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut req_buf = [0u8; 4096];
            let _ = socket.read(&mut req_buf).await;
            handler(socket).await;
        });
        format!("http://{addr}/test")
    }

    async fn send_get(url: &str, timeout: Duration) -> reqwest::Response {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(timeout)
            .build()
            .unwrap()
            .get(url)
            .send()
            .await
            .unwrap()
    }

    fn write_http_response(status: &str, headers: &str, body: &[u8]) -> Vec<u8> {
        let mut out = format!(
            "HTTP/1.1 {status}\r\n{headers}Content-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        )
        .into_bytes();
        out.extend_from_slice(body);
        out
    }

    #[tokio::test]
    async fn nonstream_chat_rewrites_model_preserves_tools_and_records_metrics() {
        let payload = json!({
            "id": "chatcmpl-1",
            "object": "chat.completion",
            "model": "upstream-secret-model",
            "choices": [{
                "index": 0,
                "message": {
                    "role": "assistant",
                    "content": "hello",
                    "tool_calls": [{"id": "call_1", "type": "function", "function": {"name": "ping", "arguments": "{}"}}]
                },
                "finish_reason": "tool_calls"
            }],
            "usage": {"prompt_tokens": 11, "completion_tokens": 0}
        })
        .to_string();
        let url = start_raw_server(move |mut sock| async move {
            tokio::time::sleep(Duration::from_millis(10)).await;
            let raw = write_http_response(
                "200 OK",
                "Content-Type: application/json; charset=utf-8\r\nX-Upstream-Secret: nope\r\n",
                payload.as_bytes(),
            );
            let _ = sock.write_all(&raw).await;
        })
        .await;

        let started = Instant::now();
        let upstream = send_get(&url, Duration::from_secs(5)).await;
        let cap = Capture::new();
        let resp = response(
            upstream,
            "chat",
            false,
            "public-alias",
            "req_1",
            started,
            cap.callback(),
        )
        .await;

        assert_eq!(resp.status(), StatusCode::OK);
        assert!(resp.headers().get("x-upstream-secret").is_none());
        assert_eq!(resp.headers().get("x-request-id").unwrap(), "req_1");
        let body = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
            .await
            .unwrap();
        let val: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(val["model"], "public-alias");
        assert_eq!(
            val["choices"][0]["message"]["tool_calls"][0]["id"],
            "call_1"
        );
        assert_eq!(cap.calls(), 1);
        let outcome = cap.take();
        assert_eq!(outcome.status, 200);
        assert_eq!(outcome.reason, "ok");
        assert_eq!(outcome.input_tokens, Some(11));
        assert_eq!(outcome.output_tokens, Some(0));
        assert!(outcome.first_byte_ms.is_some());
        assert!(outcome.ttft_ms.is_some());
    }

    #[tokio::test]
    async fn nonstream_chat_reasoning_only_has_no_ttft() {
        let payload = json!({
            "model": "real",
            "choices": [{
                "index": 0,
                "message": {"role": "assistant", "reasoning_content": "hidden", "content": "   "},
                "finish_reason": "stop"
            }],
            "usage": {"prompt_tokens": 5, "completion_tokens": 7}
        })
        .to_string();
        let url = start_raw_server(move |mut sock| async move {
            let raw = write_http_response(
                "200 OK",
                "Content-Type: application/json\r\n",
                payload.as_bytes(),
            );
            let _ = sock.write_all(&raw).await;
        })
        .await;
        let cap = Capture::new();
        let resp = response(
            send_get(&url, Duration::from_secs(5)).await,
            "chat",
            false,
            "alias",
            "req_r",
            Instant::now(),
            cap.callback(),
        )
        .await;
        assert_eq!(resp.status(), StatusCode::OK);
        let outcome = cap.take();
        assert_eq!(outcome.status, 200);
        assert!(outcome.first_byte_ms.is_some());
        assert_eq!(outcome.ttft_ms, None);
    }

    #[tokio::test]
    async fn nonstream_embeddings_and_reject_streaming() {
        let payload = json!({
            "object": "list",
            "model": "emb-upstream",
            "data": [{"object": "embedding", "embedding": [0.1, -0.25], "index": 0}],
            "usage": {"prompt_tokens": 9, "total_tokens": 9}
        })
        .to_string();
        let url = start_raw_server(move |mut sock| async move {
            let raw = write_http_response(
                "200 OK",
                "Content-Type: application/json\r\n",
                payload.as_bytes(),
            );
            let _ = sock.write_all(&raw).await;
        })
        .await;
        let cap = Capture::new();
        let resp = response(
            send_get(&url, Duration::from_secs(5)).await,
            "embeddings",
            false,
            "emb-alias",
            "req_e",
            Instant::now(),
            cap.callback(),
        )
        .await;
        assert_eq!(resp.status(), StatusCode::OK);
        let val: Value = serde_json::from_slice(
            &axum::body::to_bytes(resp.into_body(), 1024 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(val["model"], "emb-alias");
        let outcome = cap.take();
        assert_eq!(outcome.input_tokens, Some(9));
        assert_eq!(outcome.output_tokens, None);
        assert_eq!(outcome.ttft_ms, None);

        let url2 = start_raw_server(|mut sock| async move {
            let raw = write_http_response("200 OK", "Content-Type: application/json\r\n", b"{}");
            let _ = sock.write_all(&raw).await;
        })
        .await;
        let cap2 = Capture::new();
        let resp2 = response(
            send_get(&url2, Duration::from_secs(5)).await,
            "embeddings",
            true,
            "emb-alias",
            "req_es",
            Instant::now(),
            cap2.callback(),
        )
        .await;
        assert_eq!(resp2.status(), StatusCode::BAD_REQUEST);
        assert_eq!(cap2.take().reason, "unsupported_protocol");
    }

    #[tokio::test]
    async fn nonstream_responses_extracts_text_usage_and_rejects_failed() {
        let payload = json!({
            "id": "resp_1",
            "model": "real-resp",
            "status": "completed",
            "output": [
                {"type": "function_call", "call_id": "c1", "name": "f", "arguments": "{}"},
                {"type": "message", "content": [{"type": "output_text", "text": "Done"}]}
            ],
            "usage": {"input_tokens": 12, "output_tokens": 4}
        })
        .to_string();
        let url = start_raw_server(move |mut sock| async move {
            let raw = write_http_response(
                "200 OK",
                "Content-Type: application/json\r\n",
                payload.as_bytes(),
            );
            let _ = sock.write_all(&raw).await;
        })
        .await;
        let cap = Capture::new();
        let resp = response(
            send_get(&url, Duration::from_secs(5)).await,
            "responses",
            false,
            "resp-alias",
            "req_rp",
            Instant::now(),
            cap.callback(),
        )
        .await;
        assert_eq!(resp.status(), StatusCode::OK);
        let val: Value = serde_json::from_slice(
            &axum::body::to_bytes(resp.into_body(), 1024 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(val["model"], "resp-alias");
        assert_eq!(val["output"][0]["type"], "function_call");
        let outcome = cap.take();
        assert_eq!(outcome.input_tokens, Some(12));
        assert_eq!(outcome.output_tokens, Some(4));
        assert!(outcome.ttft_ms.is_some());

        let failed = json!({
            "status": "failed",
            "error": {"message": "sk-super-secret-provider-error"},
            "output": []
        })
        .to_string();
        let url2 = start_raw_server(move |mut sock| async move {
            let raw = write_http_response(
                "200 OK",
                "Content-Type: application/json\r\n",
                failed.as_bytes(),
            );
            let _ = sock.write_all(&raw).await;
        })
        .await;
        let cap2 = Capture::new();
        let resp2 = response(
            send_get(&url2, Duration::from_secs(5)).await,
            "responses",
            false,
            "resp-alias",
            "req_rf",
            Instant::now(),
            cap2.callback(),
        )
        .await;
        assert_eq!(resp2.status(), StatusCode::BAD_GATEWAY);
        let body = String::from_utf8(
            axum::body::to_bytes(resp2.into_body(), 4096)
                .await
                .unwrap()
                .to_vec(),
        )
        .unwrap();
        assert!(!body.contains("sk-super-secret"));
        assert!(body.contains("req_rf"));
        assert_eq!(cap2.take().reason, "upstream_error");
    }

    #[tokio::test]
    async fn upstream_errors_sanitize_body_headers_and_retry_after() {
        let cases = [
            (
                "429 Too Many Requests",
                "Retry-After: 17\r\nWWW-Authenticate: Bearer secret\r\nX-Provider: leak\r\n",
                429,
                "rate_limited",
                Some("17"),
            ),
            (
                "401 Unauthorized",
                "WWW-Authenticate: Bearer secret\r\nSet-Cookie: s=1\r\n",
                502,
                "upstream_error",
                None,
            ),
            (
                "403 Forbidden",
                "X-Secret: abc\r\n",
                502,
                "upstream_error",
                None,
            ),
            (
                "302 Found",
                "Location: https://evil.example/steal\r\nRetry-After: 5\r\n",
                502,
                "upstream_error",
                None,
            ),
            ("408 Request Timeout", "", 504, "timeout", None),
            (
                "503 Service Unavailable",
                "Retry-After: Wed, 21 Oct 2015 07:28:00 GMT\r\n",
                503,
                "upstream_error",
                Some("Wed, 21 Oct 2015 07:28:00 GMT"),
            ),
            (
                "429 Too Many Requests",
                "Retry-After: secret-text\r\n",
                429,
                "rate_limited",
                None,
            ),
            ("204 No Content", "", 502, "upstream_error", None),
        ];

        for (i, (http_status, extra_headers, expected_status, expected_reason, expected_retry)) in
            cases.into_iter().enumerate()
        {
            let body = if http_status.starts_with("204") {
                Vec::new()
            } else {
                br#"{"error":{"message":"sk-raw-secret reasoning=private"}}"#.to_vec()
            };
            let hdrs = extra_headers.to_owned();
            let status_line = http_status.to_owned();
            let url = start_raw_server(move |mut sock| async move {
                let raw = write_http_response(&status_line, &hdrs, &body);
                let _ = sock.write_all(&raw).await;
            })
            .await;

            let cap = Capture::new();
            let req_id = format!("req_err_{i}");
            let resp = response(
                send_get(&url, Duration::from_secs(5)).await,
                "chat",
                true,
                "alias",
                &req_id,
                Instant::now(),
                cap.callback(),
            )
            .await;

            assert_eq!(resp.status().as_u16(), expected_status, "case {i}");
            assert_eq!(
                resp.headers()
                    .get(header::RETRY_AFTER)
                    .and_then(|v| v.to_str().ok()),
                expected_retry,
                "case {i}"
            );
            assert!(resp.headers().get("www-authenticate").is_none());
            assert!(resp.headers().get("set-cookie").is_none());
            assert!(resp.headers().get("location").is_none());
            assert!(resp.headers().get("x-provider").is_none());

            let bytes = axum::body::to_bytes(resp.into_body(), 4096).await.unwrap();
            let text = String::from_utf8(bytes.to_vec()).unwrap();
            assert!(!text.contains("sk-raw-secret"));
            assert!(!text.contains("reasoning=private"));
            let val: Value = serde_json::from_str(&text).unwrap();
            assert_eq!(val["error"]["request_id"], req_id);
            let outcome = cap.take();
            assert_eq!(outcome.status, expected_status);
            assert_eq!(outcome.reason, expected_reason);
            assert_eq!(cap.calls(), 1);
        }
    }

    #[tokio::test]
    async fn streaming_chat_fragmented_utf8_comments_tools_usage_and_exact_once_finish() {
        let mut wire = Vec::new();
        wire.extend_from_slice(b"\xef\xbb\xbf: internal-provider-secret\r\n\r\n");
        wire.extend_from_slice(
            b"data: {\"model\":\"real\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"\"}}]}\r\n\r\n",
        );
        wire.extend_from_slice(
            b"data: {\"model\":\"real\",\"choices\":[{\"index\":0,\"delta\":{\"reasoning_content\":\"hidden\"}}]}\r\n\r\n",
        );
        wire.extend_from_slice(
            b"data: {\"model\":\"real\",\"choices\":[{\"index\":0,\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"t1\",\"function\":{\"name\":\"f\",\"arguments\":\"{}\"}}]}}]}\r\n\r\n",
        );
        wire.extend_from_slice(
            b"data: {\"model\":\"real\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"  \"}}]}\r\n\r\n",
        );
        wire.extend_from_slice(
            "data: {\"model\":\"real\",\"choices\":\r\ndata: [{\"index\":0,\"delta\":{\"content\":\"नमस्ते\"}}]}\r\n\r\n"
                .as_bytes(),
        );
        wire.extend_from_slice(
            b"data: {\"model\":\"real\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":22}}\r\n\r\n",
        );
        wire.extend_from_slice(b"data: [DONE]\r\n\r\n");

        let url = start_raw_server(move |mut sock| async move {
            let head = b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
            let _ = sock.write_all(head).await;
            // Send 1 byte per chunk to split CRLF and multi-byte UTF-8 sequences.
            for byte in wire {
                let _ = sock.write_all(b"1\r\n").await;
                let _ = sock.write_all(&[byte]).await;
                let _ = sock.write_all(b"\r\n").await;
            }
            let _ = sock.write_all(b"0\r\n\r\n").await;
        })
        .await;

        let cap = Capture::new();
        let resp = response(
            send_get(&url, Duration::from_secs(5)).await,
            "chat",
            true,
            "route-alias",
            "req_stream",
            Instant::now(),
            cap.callback(),
        )
        .await;

        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(
            resp.headers().get(header::CONTENT_TYPE).unwrap(),
            "text/event-stream; charset=utf-8"
        );
        assert_eq!(cap.calls(), 0, "finish must stay alive until final byte");

        let mut body = resp.into_body().into_data_stream();
        let mut collected = Vec::new();
        let mut saw_done = false;
        while let Some(chunk) = body.next().await {
            let bytes = chunk.unwrap();
            if std::str::from_utf8(&bytes).unwrap().contains("[DONE]") {
                saw_done = true;
                assert_eq!(
                    cap.calls(),
                    0,
                    "callback stays alive through final frame poll"
                );
            }
            collected.extend_from_slice(&bytes);
        }
        assert!(saw_done);
        let text = String::from_utf8(collected).unwrap();
        assert!(!text.contains("internal-provider-secret"));
        assert!(!text.contains("\"model\":\"real\""));
        assert!(text.contains("\"model\":\"route-alias\""));
        assert!(text.contains("नमस्ते"));
        assert!(text.contains("\"tool_calls\""));
        assert!(text.contains("data: [DONE]\n\n"));

        assert_eq!(cap.calls(), 1);
        let outcome = cap.take();
        assert_eq!(outcome.status, 200);
        assert_eq!(outcome.reason, "ok");
        assert_eq!(outcome.input_tokens, Some(10));
        assert_eq!(outcome.output_tokens, Some(22));
        assert!(outcome.first_byte_ms.is_some());
        assert!(outcome.ttft_ms.is_some());
    }

    #[tokio::test]
    async fn streaming_chat_eof_after_finish_reason_succeeds_without_done() {
        let wire = concat!(
            "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}\n\n",
            "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":3,\"completion_tokens\":1}}"
        );
        let url = start_raw_server(move |mut sock| async move {
            let raw = write_http_response(
                "200 OK",
                "Content-Type: text/event-stream\r\n",
                wire.as_bytes(),
            );
            let _ = sock.write_all(&raw).await;
        })
        .await;
        let cap = Capture::new();
        let resp = response(
            send_get(&url, Duration::from_secs(5)).await,
            "chat",
            true,
            "alias",
            "req_eof",
            Instant::now(),
            cap.callback(),
        )
        .await;
        let bytes = axum::body::to_bytes(resp.into_body(), 64 * 1024)
            .await
            .unwrap();
        assert!(
            String::from_utf8(bytes.to_vec())
                .unwrap()
                .contains("\"ok\"")
        );
        let outcome = cap.take();
        assert_eq!(outcome.status, 200);
        assert_eq!(outcome.reason, "ok");
        assert_eq!(outcome.input_tokens, Some(3));
        assert_eq!(outcome.output_tokens, Some(1));
    }

    #[tokio::test]
    async fn streaming_chat_errors_and_incomplete_eof_emit_sanitized_sse_error() {
        // 1. Mid-stream provider error
        let wire1 = concat!(
            "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"partial\"}}]}\n\n",
            "data: {\"error\":{\"message\":\"sk-leak-here\"}}\n\n"
        );
        let url1 = start_raw_server(move |mut sock| async move {
            let raw = write_http_response(
                "200 OK",
                "Content-Type: text/event-stream\r\n",
                wire1.as_bytes(),
            );
            let _ = sock.write_all(&raw).await;
        })
        .await;
        let cap1 = Capture::new();
        let resp1 = response(
            send_get(&url1, Duration::from_secs(5)).await,
            "chat",
            true,
            "alias",
            "req_mid_err",
            Instant::now(),
            cap1.callback(),
        )
        .await;
        let text1 = String::from_utf8(
            axum::body::to_bytes(resp1.into_body(), 64 * 1024)
                .await
                .unwrap()
                .to_vec(),
        )
        .unwrap();
        assert!(text1.contains("partial"));
        assert!(text1.contains("req_mid_err"));
        assert!(!text1.contains("sk-leak-here"));
        assert!(!text1.contains("[DONE]"));
        let o1 = cap1.take();
        assert_eq!(o1.status, 502);
        assert_eq!(o1.reason, "upstream_error");

        // 2. Missing [DONE] and missing finish_reason
        let wire2 = "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"cut\"}}]}\n\n";
        let url2 = start_raw_server(move |mut sock| async move {
            let raw = write_http_response(
                "200 OK",
                "Content-Type: text/event-stream\r\n",
                wire2.as_bytes(),
            );
            let _ = sock.write_all(&raw).await;
        })
        .await;
        let cap2 = Capture::new();
        let resp2 = response(
            send_get(&url2, Duration::from_secs(5)).await,
            "chat",
            true,
            "alias",
            "req_cut",
            Instant::now(),
            cap2.callback(),
        )
        .await;
        let text2 = String::from_utf8(
            axum::body::to_bytes(resp2.into_body(), 64 * 1024)
                .await
                .unwrap()
                .to_vec(),
        )
        .unwrap();
        assert!(text2.contains("malformed_stream"));
        assert!(text2.contains("req_cut"));
        assert!(!text2.contains("[DONE]"));
        let o2 = cap2.take();
        assert_eq!(o2.status, 502);
        assert_eq!(o2.reason, "malformed_stream");

        // 3. Truncated JSON after finish_reason
        let wire3 = "data: {\"choices\":[{\"finish_reason\":\"stop\"}]}\n\ndata: {\"broken";
        let url3 = start_raw_server(move |mut sock| async move {
            let raw = write_http_response(
                "200 OK",
                "Content-Type: text/event-stream\r\n",
                wire3.as_bytes(),
            );
            let _ = sock.write_all(&raw).await;
        })
        .await;
        let cap3 = Capture::new();
        let resp3 = response(
            send_get(&url3, Duration::from_secs(5)).await,
            "chat",
            true,
            "alias",
            "req_trunc",
            Instant::now(),
            cap3.callback(),
        )
        .await;
        let _ = axum::body::to_bytes(resp3.into_body(), 64 * 1024)
            .await
            .unwrap();
        assert_eq!(cap3.take().reason, "malformed_stream");
    }

    #[tokio::test]
    async fn streaming_responses_preserves_event_names_tools_and_blocks_done_or_failed() {
        let wire = concat!(
            "event: response.created\nid: evt_1\ndata: {\"type\":\"response.created\",\"response\":{\"id\":\"r1\",\"model\":\"orig\",\"status\":\"in_progress\"}}\n\n",
            "event: response.reasoning_summary_text.delta\ndata: {\"type\":\"response.reasoning_summary_text.delta\",\"delta\":\"thinking\"}\n\n",
            "event: response.function_call_arguments.delta\ndata: {\"type\":\"response.function_call_arguments.delta\",\"delta\":\"{\\\"a\\\":1}\"}\n\n",
            "event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"Hi\"}\n\n",
            "event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"id\":\"r1\",\"model\":\"orig\",\"status\":\"completed\",\"usage\":{\"input_tokens\":4,\"output_tokens\":8}}}\n\n"
        );
        let url = start_raw_server(move |mut sock| async move {
            let raw = write_http_response(
                "200 OK",
                "Content-Type: text/event-stream\r\n",
                wire.as_bytes(),
            );
            let _ = sock.write_all(&raw).await;
        })
        .await;
        let cap = Capture::new();
        let resp = response(
            send_get(&url, Duration::from_secs(5)).await,
            "responses",
            true,
            "resp-public",
            "req_rs",
            Instant::now(),
            cap.callback(),
        )
        .await;
        let text = String::from_utf8(
            axum::body::to_bytes(resp.into_body(), 64 * 1024)
                .await
                .unwrap()
                .to_vec(),
        )
        .unwrap();
        assert!(text.contains("event: response.created\nid: evt_1\n"));
        assert!(text.contains("event: response.function_call_arguments.delta\n"));
        assert!(text.contains("\"model\":\"resp-public\""));
        assert!(!text.contains("\"model\":\"orig\""));
        let outcome = cap.take();
        assert_eq!(outcome.status, 200);
        assert_eq!(outcome.reason, "ok");
        assert_eq!(outcome.input_tokens, Some(4));
        assert_eq!(outcome.output_tokens, Some(8));
        assert!(outcome.ttft_ms.is_some());

        // [DONE] is invalid on responses protocol
        let url_done = start_raw_server(|mut sock| async move {
            let raw = write_http_response(
                "200 OK",
                "Content-Type: text/event-stream\r\n",
                b"data: [DONE]\n\n",
            );
            let _ = sock.write_all(&raw).await;
        })
        .await;
        let cap_done = Capture::new();
        let resp_done = response(
            send_get(&url_done, Duration::from_secs(5)).await,
            "responses",
            true,
            "resp-public",
            "req_rs_done",
            Instant::now(),
            cap_done.callback(),
        )
        .await;
        let text_done = String::from_utf8(
            axum::body::to_bytes(resp_done.into_body(), 64 * 1024)
                .await
                .unwrap()
                .to_vec(),
        )
        .unwrap();
        assert!(text_done.starts_with("event: error\ndata: "));
        assert!(text_done.contains("req_rs_done"));
        assert_eq!(cap_done.take().reason, "malformed_stream");

        // response.failed is sanitized
        let url_fail = start_raw_server(|mut sock| async move {
            let body = br#"event: response.failed
data: {"type":"response.failed","response":{"status":"failed","error":{"message":"top-secret-err"}}}

"#;
            let raw = write_http_response("200 OK", "Content-Type: text/event-stream\r\n", body);
            let _ = sock.write_all(&raw).await;
        })
        .await;
        let cap_fail = Capture::new();
        let resp_fail = response(
            send_get(&url_fail, Duration::from_secs(5)).await,
            "responses",
            true,
            "resp-public",
            "req_rs_fail",
            Instant::now(),
            cap_fail.callback(),
        )
        .await;
        let text_fail = String::from_utf8(
            axum::body::to_bytes(resp_fail.into_body(), 64 * 1024)
                .await
                .unwrap()
                .to_vec(),
        )
        .unwrap();
        assert!(!text_fail.contains("top-secret-err"));
        assert!(text_fail.contains("req_rs_fail"));
        assert_eq!(cap_fail.take().reason, "upstream_error");
    }

    #[tokio::test]
    async fn streaming_timeout_via_reqwest_timeout() {
        let url = start_raw_server(|mut sock| async move {
            let head = b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n";
            let _ = sock.write_all(head).await;
            let first = b"data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"hi\"}}]}\n\n";
            let hdr = format!("{:x}\r\n", first.len());
            let _ = sock.write_all(hdr.as_bytes()).await;
            let _ = sock.write_all(first).await;
            let _ = sock.write_all(b"\r\n").await;
            tokio::time::sleep(Duration::from_secs(2)).await;
        })
        .await;

        let cap = Capture::new();
        let resp = response(
            send_get(&url, Duration::from_millis(200)).await,
            "chat",
            true,
            "alias",
            "req_to",
            Instant::now(),
            cap.callback(),
        )
        .await;
        let text = String::from_utf8(
            axum::body::to_bytes(resp.into_body(), 64 * 1024)
                .await
                .unwrap()
                .to_vec(),
        )
        .unwrap();
        assert!(text.contains("hi"));
        assert!(text.contains("upstream_timeout"));
        assert!(text.contains("req_to"));
        assert!(!text.contains("[DONE]"));
        let outcome = cap.take();
        assert_eq!(outcome.status, 504);
        assert_eq!(outcome.reason, "timeout");
        assert!(outcome.ttft_ms.is_some());
    }

    #[tokio::test]
    async fn client_body_drop_cancels_upstream_and_calls_finish_once() {
        let (closed_tx, closed_rx) = tokio::sync::oneshot::channel();
        let url = start_raw_server(move |mut sock| async move {
            let head = b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n";
            let _ = sock.write_all(head).await;
            let first = b"data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"hello\"}}]}\n\n";
            let hdr = format!("{:x}\r\n", first.len());
            let _ = sock.write_all(hdr.as_bytes()).await;
            let _ = sock.write_all(first).await;
            let _ = sock.write_all(b"\r\n").await;
            let mut buf = [0u8; 64];
            let _ = tokio::time::timeout(Duration::from_secs(2), sock.read(&mut buf)).await;
            let _ = closed_tx.send(());
        })
        .await;

        let cap = Capture::new();
        let resp = response(
            send_get(&url, Duration::from_secs(5)).await,
            "chat",
            true,
            "alias",
            "req_cancel",
            Instant::now(),
            cap.callback(),
        )
        .await;
        let mut body = resp.into_body().into_data_stream();
        let first = body.next().await.unwrap().unwrap();
        assert!(String::from_utf8(first.to_vec()).unwrap().contains("hello"));
        assert_eq!(cap.calls(), 0);
        drop(body);

        tokio::time::timeout(Duration::from_secs(2), closed_rx)
            .await
            .expect("upstream socket was not closed after body drop")
            .unwrap();
        assert_eq!(cap.calls(), 1);
        let outcome = cap.take();
        assert_eq!(outcome.status, 499);
        assert_eq!(outcome.reason, "cancelled");
        assert!(outcome.first_byte_ms.is_some());
        assert!(outcome.ttft_ms.is_some());
    }

    #[tokio::test]
    async fn sse_backpressure_pulls_upstream_only_after_chunk_is_drained() {
        struct CountingStream {
            polls: Arc<AtomicUsize>,
            dropped: Arc<AtomicBool>,
            chunks: Vec<Bytes>,
        }

        impl Stream for CountingStream {
            type Item = reqwest::Result<Bytes>;

            fn poll_next(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
                let this = self.get_mut();
                this.polls.fetch_add(1, Ordering::SeqCst);
                if this.chunks.is_empty() {
                    Poll::Ready(None)
                } else {
                    Poll::Ready(Some(Ok(this.chunks.remove(0))))
                }
            }
        }

        impl Drop for CountingStream {
            fn drop(&mut self) {
                self.dropped.store(true, Ordering::SeqCst);
            }
        }

        let polls = Arc::new(AtomicUsize::new(0));
        let dropped = Arc::new(AtomicBool::new(false));
        let bundled = Bytes::from_static(
            concat!(
                "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"one\"}}]}\n\n",
                "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"two\"}}]}\n\n",
            )
            .as_bytes(),
        );
        let tail = Bytes::from_static(b"data: [DONE]\n\n");
        let mock = CountingStream {
            polls: Arc::clone(&polls),
            dropped: Arc::clone(&dropped),
            chunks: vec![bundled, tail],
        };
        let cap = Capture::new();
        let mut stream = SseBodyStream::new(
            Box::pin(mock),
            Protocol::Chat,
            "alias".to_owned(),
            "req_bp".to_owned(),
            Instant::now(),
            FinishGuard::new(cap.callback()),
        );

        let f1 = stream.next().await.unwrap().unwrap();
        assert!(String::from_utf8(f1.to_vec()).unwrap().contains("one"));
        assert_eq!(polls.load(Ordering::SeqCst), 1);

        let f2 = stream.next().await.unwrap().unwrap();
        assert!(String::from_utf8(f2.to_vec()).unwrap().contains("two"));
        assert_eq!(polls.load(Ordering::SeqCst), 1);

        let f3 = stream.next().await.unwrap().unwrap();
        assert!(String::from_utf8(f3.to_vec()).unwrap().contains("[DONE]"));
        assert_eq!(polls.load(Ordering::SeqCst), 2);
        assert!(dropped.load(Ordering::SeqCst));
        assert_eq!(cap.calls(), 0);

        assert!(stream.next().await.is_none());
        assert_eq!(cap.calls(), 1);
        assert_eq!(cap.take().reason, "ok");
    }

    #[test]
    fn decoder_rejects_oversized_event_bare_html_and_invalid_event_name() {
        let mut d = SseDecoder::new(Protocol::Chat);
        let cap = Capture::new();
        let mut guard = FinishGuard::new(cap.callback());
        let started = Instant::now();

        let big = vec![b'a'; MAX_SSE_EVENT_BYTES + 1];
        let mut off = 0;
        assert!(matches!(
            d.consume(&big, &mut off, "a", started, &mut guard, false),
            Step::Error(e) if e.reason == "malformed_stream"
        ));

        let mut d2 = SseDecoder::new(Protocol::Chat);
        let mut off2 = 0;
        assert!(matches!(
            d2.consume(b"<html>error</html>\n\n", &mut off2, "a", started, &mut guard, false),
            Step::Error(e) if e.reason == "malformed_stream"
        ));

        let mut d3 = SseDecoder::new(Protocol::Responses);
        let mut off3 = 0;
        assert!(matches!(
            d3.consume(b"event: bad name!\ndata: {}\n\n", &mut off3, "a", started, &mut guard, false),
            Step::Error(e) if e.reason == "malformed_stream"
        ));

        let mut d4 = SseDecoder::new(Protocol::Chat);
        let mut off4 = 0;
        let bad_utf8 = b"data: {\"choices\":[{\"delta\":{\"content\":\"\xff\"}}]}\n\n";
        assert!(matches!(
            d4.consume(bad_utf8, &mut off4, "a", started, &mut guard, false),
            Step::Error(e) if e.reason == "malformed_stream"
        ));

        // Frame count cap protects against keepalive storms.
        let mut d5 = SseDecoder::new(Protocol::Chat);
        d5.frames = MAX_SSE_FRAMES;
        let mut off5 = 0;
        assert!(matches!(
            d5.consume(b": keepalive\n\n", &mut off5, "a", started, &mut guard, false),
            Step::Error(e) if e.reason == "response_too_large"
        ));

        // Total stream byte cap protects against unbounded streams.
        let cap_sz = Capture::new();
        struct OneChunkStream {
            chunk: Option<Bytes>,
        }
        impl Stream for OneChunkStream {
            type Item = reqwest::Result<Bytes>;
            fn poll_next(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
                Poll::Ready(self.get_mut().chunk.take().map(Ok))
            }
        }
        let mut sz_stream = SseBodyStream::new(
            Box::pin(OneChunkStream {
                chunk: Some(Bytes::from_static(b":\n\n")),
            }),
            Protocol::Chat,
            "alias".to_owned(),
            "req_sz".to_owned(),
            started,
            FinishGuard::new(cap_sz.callback()),
        );
        sz_stream.total_bytes = MAX_SSE_STREAM_BYTES;
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        let err_frame = rt.block_on(sz_stream.next()).unwrap().unwrap();
        assert!(rt.block_on(sz_stream.next()).is_none());
        let err_text = String::from_utf8(err_frame.to_vec()).unwrap();
        assert!(err_text.contains("response_too_large"));
        assert!(err_text.contains("req_sz"));
        assert_eq!(cap_sz.calls(), 1);
        assert_eq!(cap_sz.take().reason, "response_too_large");
    }

    #[tokio::test]
    async fn nonstream_timeout_and_future_drop_and_chunked_overflow() {
        // 1. Non-stream timeout via reqwest timeout
        let url_to = start_raw_server(|mut sock| async move {
            let hdr = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n1\r\n{\r\n";
            let _ = sock.write_all(hdr.as_bytes()).await;
            tokio::time::sleep(Duration::from_secs(2)).await;
        })
        .await;
        let cap_to = Capture::new();
        let resp_to = response(
            send_get(&url_to, Duration::from_millis(200)).await,
            "chat",
            false,
            "alias",
            "req_nsto",
            Instant::now(),
            cap_to.callback(),
        )
        .await;
        assert_eq!(resp_to.status(), StatusCode::GATEWAY_TIMEOUT);
        assert_eq!(cap_to.take().reason, "timeout");

        // 2. Client future drop cancels non-stream read and calls finish once
        let (closed_tx, closed_rx) = tokio::sync::oneshot::channel();
        let url_drop = start_raw_server(move |mut sock| async move {
            let hdr = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n1\r\n{\r\n";
            let _ = sock.write_all(hdr.as_bytes()).await;
            let mut buf = [0u8; 32];
            let _ = tokio::time::timeout(Duration::from_secs(2), sock.read(&mut buf)).await;
            let _ = closed_tx.send(());
        })
        .await;
        let cap_drop = Capture::new();
        let fut = response(
            send_get(&url_drop, Duration::from_secs(5)).await,
            "chat",
            false,
            "alias",
            "req_nsdrop",
            Instant::now(),
            cap_drop.callback(),
        );
        let timed_out = tokio::time::timeout(Duration::from_millis(120), fut).await;
        assert!(timed_out.is_err());
        tokio::time::timeout(Duration::from_secs(2), closed_rx)
            .await
            .expect("upstream socket was not closed after future drop")
            .unwrap();
        assert_eq!(cap_drop.calls(), 1);
        let o_drop = cap_drop.take();
        assert_eq!(o_drop.status, 499);
        assert_eq!(o_drop.reason, "cancelled");
        assert!(o_drop.first_byte_ms.is_some());

        // 3. Chunked non-stream overflow without Content-Length
        let url_ov = start_raw_server(|mut sock| async move {
            let hdr = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n";
            let _ = sock.write_all(hdr.as_bytes()).await;
            let block = vec![b' '; 64 * 1024];
            let block_hdr = format!("{:x}\r\n", block.len());
            for _ in 0..((MAX_NONSTREAM_BYTES / block.len()) + 2) {
                if sock.write_all(block_hdr.as_bytes()).await.is_err() {
                    break;
                }
                if sock.write_all(&block).await.is_err() {
                    break;
                }
                if sock.write_all(b"\r\n").await.is_err() {
                    break;
                }
            }
        })
        .await;
        let cap_ov = Capture::new();
        let resp_ov = response(
            send_get(&url_ov, Duration::from_secs(5)).await,
            "embeddings",
            false,
            "alias",
            "req_ov",
            Instant::now(),
            cap_ov.callback(),
        )
        .await;
        assert_eq!(resp_ov.status(), StatusCode::BAD_GATEWAY);
        assert_eq!(cap_ov.take().reason, "response_too_large");
    }

    #[tokio::test]
    async fn first_byte_precedes_ttft_when_text_is_delayed() {
        let url = start_raw_server(|mut sock| async move {
            let head = b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
            let _ = sock.write_all(head).await;
            let c1 = b": keepalive\n\n";
            let _ = sock.write_all(format!("{:x}\r\n", c1.len()).as_bytes()).await;
            let _ = sock.write_all(c1).await;
            let _ = sock.write_all(b"\r\n").await;
            tokio::time::sleep(Duration::from_millis(60)).await;
            let c2 = b"data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"hi\"}}]}\n\ndata: [DONE]\n\n";
            let _ = sock.write_all(format!("{:x}\r\n", c2.len()).as_bytes()).await;
            let _ = sock.write_all(c2).await;
            let _ = sock.write_all(b"\r\n0\r\n\r\n").await;
        })
        .await;
        let cap = Capture::new();
        let resp = response(
            send_get(&url, Duration::from_secs(5)).await,
            "chat",
            true,
            "alias",
            "req_ttft",
            Instant::now(),
            cap.callback(),
        )
        .await;
        let _ = axum::body::to_bytes(resp.into_body(), 64 * 1024)
            .await
            .unwrap();
        let o = cap.take();
        assert_eq!(o.status, 200);
        let fb = o.first_byte_ms.unwrap();
        let ttft = o.ttft_ms.unwrap();
        assert!(ttft > fb, "expected ttft ({ttft}) > first_byte ({fb})");
    }

    #[tokio::test]
    async fn body_dropped_before_first_poll_calls_finish_once() {
        let (closed_tx, closed_rx) = tokio::sync::oneshot::channel();
        let url = start_raw_server(move |mut sock| async move {
            let head = b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n";
            let _ = sock.write_all(head).await;
            let mut buf = [0u8; 32];
            let _ = tokio::time::timeout(Duration::from_secs(2), sock.read(&mut buf)).await;
            let _ = closed_tx.send(());
        })
        .await;
        let cap = Capture::new();
        let resp = response(
            send_get(&url, Duration::from_secs(5)).await,
            "chat",
            true,
            "alias",
            "req_unpolled",
            Instant::now(),
            cap.callback(),
        )
        .await;
        assert_eq!(cap.calls(), 0);
        drop(resp);
        tokio::time::timeout(Duration::from_secs(2), closed_rx)
            .await
            .expect("upstream socket was not closed after response drop")
            .unwrap();
        assert_eq!(cap.calls(), 1);
        let o = cap.take();
        assert_eq!(o.status, 499);
        assert_eq!(o.reason, "cancelled");
        assert_eq!(o.first_byte_ms, None);
        assert_eq!(o.ttft_ms, None);
    }

    #[tokio::test]
    async fn nonstream_size_limit_and_content_type_checks() {
        let url_cl = start_raw_server(|mut sock| async move {
            let hdr = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n",
                MAX_NONSTREAM_BYTES + 1
            );
            let _ = sock.write_all(hdr.as_bytes()).await;
        })
        .await;
        let cap_cl = Capture::new();
        let resp_cl = response(
            send_get(&url_cl, Duration::from_secs(5)).await,
            "chat",
            false,
            "alias",
            "req_big",
            Instant::now(),
            cap_cl.callback(),
        )
        .await;
        assert_eq!(resp_cl.status(), StatusCode::BAD_GATEWAY);
        assert_eq!(cap_cl.take().reason, "response_too_large");

        let url_ct = start_raw_server(|mut sock| async move {
            let raw = write_http_response("200 OK", "Content-Type: text/html\r\n", b"<html>");
            let _ = sock.write_all(&raw).await;
        })
        .await;
        let cap_ct = Capture::new();
        let resp_ct = response(
            send_get(&url_ct, Duration::from_secs(5)).await,
            "chat",
            true,
            "alias",
            "req_ct",
            Instant::now(),
            cap_ct.callback(),
        )
        .await;
        assert_eq!(resp_ct.status(), StatusCode::BAD_GATEWAY);
        assert_eq!(cap_ct.take().reason, "malformed_stream");
    }

    #[test]
    fn retry_after_and_request_id_sanitizers() {
        assert_eq!(sanitize_retry_after("42").unwrap().to_str().unwrap(), "42");
        assert_eq!(
            sanitize_retry_after(" 999999999 ")
                .unwrap()
                .to_str()
                .unwrap(),
            "86400"
        );
        assert_eq!(
            sanitize_retry_after("Wed, 21 Oct 2015 07:28:00 GMT")
                .unwrap()
                .to_str()
                .unwrap(),
            "Wed, 21 Oct 2015 07:28:00 GMT"
        );
        assert!(sanitize_retry_after("Wed, 32 Oct 2015 07:28:00 GMT").is_none());
        assert!(sanitize_retry_after("Sun, 29 Feb 2015 07:28:00 GMT").is_none());
        assert!(sanitize_retry_after("Sat, 29 Feb 2020 07:28:00 GMT").is_some());
        assert!(sanitize_retry_after("-5").is_none());
        assert!(sanitize_retry_after("soon please").is_none());
        assert!(sanitize_retry_after("10\r\nX-Inject: 1").is_none());

        assert!(sanitize_request_id_header("req_abc-123").is_some());
        assert!(sanitize_request_id_header("").is_none());
        assert!(sanitize_request_id_header("bad id").is_none());
        assert!(sanitize_request_id_header("bad\nid").is_none());
    }
}
