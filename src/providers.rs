//! Wire format adapters. All text paths feed the same timestamped stream
//! decoder. A retrieval response can succeed without a single text token.
use crate::{metrics::Request, plan::Plan, workload::Counter};
use anyhow::{Result, ensure};
use serde_json::{Value, json};

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum Protocol {
    #[default]
    Chat,
    Ollama,
    Completions,
    Responses,
    Anthropic,
    Tgi,
    Embeddings,
    Rerank,
}

impl Protocol {
    pub fn of(p: &Plan) -> Self {
        match p.provider.as_str() {
            "Ollama" => Self::Ollama,
            "Completions" => Self::Completions,
            "Responses" => Self::Responses,
            "Anthropic" => Self::Anthropic,
            "TGI" => Self::Tgi,
            "Embeddings" => Self::Embeddings,
            "Rerank" => Self::Rerank,
            _ => Self::Chat,
        }
    }
    pub fn retrieval(self) -> bool {
        matches!(self, Self::Embeddings | Self::Rerank)
    }
}

pub fn suffix(p: &Plan) -> Option<&'static str> {
    Some(match Protocol::of(p) {
        Protocol::Completions => "/completions",
        Protocol::Responses => "/responses",
        Protocol::Anthropic => "/messages",
        Protocol::Tgi if p.stream => "/generate_stream",
        Protocol::Tgi => "/generate",
        Protocol::Embeddings => "/embeddings",
        Protocol::Rerank => "/rerank",
        _ => return None,
    })
}

pub fn validate(p: &Plan) -> Result<()> {
    let protocol = Protocol::of(p);
    if matches!(protocol, Protocol::Chat | Protocol::Ollama) {
        return Ok(());
    }
    ensure!(
        p.enable_thinking.is_none() && (p.reasoning.is_empty() || protocol == Protocol::Responses),
        "Use provider options for this protocol's reasoning settings"
    );
    let opts = p.extra_fields()?;
    ensure!(
        [
            "input",
            "inputs",
            "query",
            "system",
            "parameters",
            "max_new_tokens",
            "store",
            "background"
        ]
        .iter()
        .all(|k| opts.get(*k).is_none()),
        "Reserved adapter field in provider options"
    );
    if protocol.retrieval() {
        ensure!(
            !p.stream
                && p.target_output.is_none()
                && !matches!(p.mode.as_str(), "progressive" | "retention" | "generated"),
            "Embeddings and reranking need non-streaming inputs without visible length, recall or generated context"
        );
        if protocol == Protocol::Rerank {
            ensure!(
                opts["documents"].as_array().is_some_and(|ds| !ds.is_empty()
                    && ds
                        .iter()
                        .all(|v| v.as_str().is_some_and(|s| !s.trim().is_empty()))),
                "Rerank needs an array of nonempty document strings in provider options under documents"
            );
        }
    }
    if protocol == Protocol::Anthropic {
        ensure!(
            p.max_output.is_some() && p.temperature <= 1.,
            "Anthropic requires a completion cap and temperature up to 1"
        );
    }
    Ok(())
}

pub fn document_tokens(p: &Plan, counter: &Counter) -> usize {
    if Protocol::of(p) != Protocol::Rerank {
        return 0;
    }
    p.extra_fields()
        .ok()
        .map(|opts| {
            opts["documents"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(|s| counter.count(s))
                .sum()
        })
        .unwrap_or_default()
}

fn flatten(messages: &[Value]) -> String {
    if let [one] = messages {
        return one["content"].as_str().unwrap_or_default().to_owned();
    }
    messages
        .iter()
        .map(|m| {
            format!(
                "{}: {}",
                m["role"].as_str().unwrap_or("user"),
                m["content"].as_str().unwrap_or("")
            )
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// Start with the already validated plan body, including any per-record cap.
pub fn adapt(p: &Plan, mut body: Value) -> Value {
    let protocol = Protocol::of(p);
    if matches!(protocol, Protocol::Chat | Protocol::Ollama) {
        return body;
    }
    let obj = body.as_object_mut().expect("plan creates an object");
    let messages = obj.remove("messages").unwrap();
    let history = messages.as_array().unwrap();
    let cap = obj.remove(&p.output_field);
    if protocol != Protocol::Completions {
        obj.remove("stream_options");
    }
    match protocol {
        Protocol::Completions => {
            body["prompt"] = json!(flatten(history));
            if let Some(n) = cap {
                body["max_tokens"] = n;
            }
            if p.logprobs {
                body["logprobs"] = json!(1);
            }
        }
        Protocol::Responses => {
            if let Some(effort) = obj.remove("reasoning_effort") {
                obj.insert("reasoning".into(), json!({"effort":effort}));
            }
            for k in [
                "seed",
                "logprobs",
                "stop",
                "presence_penalty",
                "frequency_penalty",
                "top_k",
            ] {
                obj.remove(k);
            }
            body["store"] = json!(false);
            body["input"] = messages;
            if let Some(n) = cap {
                body["max_output_tokens"] = n;
            }
        }
        Protocol::Anthropic => {
            for k in ["seed", "logprobs", "presence_penalty", "frequency_penalty"] {
                obj.remove(k);
            }
            if let Some(stop) = obj.remove("stop") {
                obj.insert("stop_sequences".into(), stop);
            }
            let (system, turns): (Vec<_>, Vec<_>) = history
                .iter()
                .partition(|m| matches!(m["role"].as_str(), Some("system" | "developer")));
            if !system.is_empty() {
                body["system"] = json!(
                    system
                        .iter()
                        .filter_map(|m| m["content"].as_str())
                        .collect::<Vec<_>>()
                        .join("\n\n")
                );
            }
            body["messages"] = json!(turns);
            if let Some(n) = cap {
                body["max_tokens"] = n;
            }
        }
        Protocol::Tgi => {
            for k in [
                "model",
                "stream",
                "logprobs",
                "presence_penalty",
                "frequency_penalty",
            ] {
                obj.remove(k);
            }
            if obj.get("temperature").and_then(Value::as_f64) == Some(0.) {
                for k in ["temperature", "top_p", "top_k", "seed"] {
                    obj.remove(k);
                }
                obj.insert("do_sample".into(), json!(false));
            } else {
                obj.insert("do_sample".into(), json!(true));
            }
            if let Some(n) = cap {
                obj.insert("max_new_tokens".into(), n);
            }
            obj.insert("details".into(), json!(true));
            obj.insert("return_full_text".into(), json!(false));
            body = json!({"inputs":flatten(history),"parameters":body});
        }
        Protocol::Embeddings | Protocol::Rerank => {
            body = p.extra_fields().expect("validated provider options");
            body["model"] = json!(p.model);
            body[if protocol == Protocol::Embeddings {
                "input"
            } else {
                "query"
            }] = json!(flatten(history));
        }
        _ => unreachable!(),
    }
    body
}

/// Do not retain embeddings or ranked documents. Input-only usage can still be billed.
pub fn retrieval(protocol: Protocol, v: &Value, r: &mut Request) -> Result<(), &'static str> {
    if !v["error"].is_null() {
        return Err("provider_error");
    }
    let valid = match protocol {
        Protocol::Embeddings => v["data"].as_array().is_some_and(|items| {
            !items.is_empty()
                && items.iter().all(|x| {
                    x["embedding"]
                        .as_array()
                        .is_some_and(|a| !a.is_empty() && a.iter().all(Value::is_number))
                        || x["embedding"].as_str().is_some_and(|s| !s.is_empty())
                })
        }),
        Protocol::Rerank => v["results"].as_array().is_some_and(|items| {
            !items.is_empty()
                && items.iter().all(|x| {
                    x["index"].is_u64()
                        && (x["relevance_score"].is_number() || x["score"].is_number())
                })
        }),
        _ => false,
    };
    if !valid {
        return Err("invalid_retrieval_response");
    }
    let usage = &v["usage"];
    r.stream_metadata.usage(usage);
    r.input_tokens = ["prompt_tokens", "input_tokens", "total_tokens"]
        .iter()
        .find_map(|&k| usage[k].as_u64()?.try_into().ok());
    r.completion_tokens = Some(0);
    r.termination = Some("json");
    Ok(())
}

/// An event may contain no generated content. Only native terminal events
/// authorize success for streaming Responses, Anthropic and TGI.
pub struct Event {
    pub payload: Option<Value>,
    pub terminal: Option<&'static str>,
}
fn delta(text: &Value) -> Value {
    json!({"choices":[{"delta":{"content":text}}]})
}
fn reason(reason: &str) -> &'static str {
    match reason {
        "max_tokens" | "max_output_tokens" | "length" => "length",
        "tool_use" => "tool_calls",
        "content_filter" => "content_filter",
        _ => "stop",
    }
}
fn anthropic_usage(v: &Value, previous: Option<&Value>) -> Value {
    // Anthropic input_tokens excludes cache reads and writes.
    let mut usage = previous.cloned().unwrap_or_else(|| json!({}));
    let read = v["cache_read_input_tokens"].as_u64();
    let write = v["cache_creation_input_tokens"].as_u64();
    if let Some(n) = v["input_tokens"].as_u64() {
        let total = n
            .checked_add(read.unwrap_or_default())
            .and_then(|m| m.checked_add(write.unwrap_or_default()));
        usage["input_tokens"] = json!(total);
    }
    if let Some(n) = read {
        usage["cached_tokens"] = json!(n);
    }
    if let Some(n) = write {
        usage["cache_write_tokens"] = json!(n);
    }
    if let Some(n) = v["output_tokens"].as_u64() {
        usage["output_tokens"] = json!(n);
    }
    usage
}

pub fn event(
    protocol: Protocol,
    mut m: Value,
    previous: Option<&Value>,
    stream: bool,
    has_text: bool,
) -> Result<Event, &'static str> {
    if !m["error"].is_null() || m["type"] == "error" {
        return Err("provider_error");
    }
    let mut terminal = None;
    let payload = match protocol {
        Protocol::Chat | Protocol::Ollama => Some(m),
        Protocol::Completions => {
            if let Some(choices) = m.get_mut("choices").and_then(Value::as_array_mut) {
                for c in choices {
                    if !c.is_object() {
                        return Err("invalid_choice");
                    }
                    c["delta"] = json!({"content":c["text"]});
                    if let Some(tokens) = c["logprobs"]["tokens"].as_array() {
                        c["logprobs"] = json!({"content":tokens});
                    }
                }
            }
            Some(m)
        }
        Protocol::Anthropic => match m["type"].as_str() {
            Some("message_start") => {
                Some(json!({"usage":anthropic_usage(&m["message"]["usage"],None)}))
            }
            Some("message_delta") => Some(json!({"usage":anthropic_usage(&m["usage"],previous),
                "choices":[{"finish_reason":reason(m["delta"]["stop_reason"].as_str().unwrap_or_default())}]})),
            Some("message_stop") => {
                terminal = Some("message_stop");
                None
            }
            Some("content_block_delta" | "content_block_start") => {
                let d = if m["type"] == "content_block_delta" {
                    &m["delta"]
                } else {
                    &m["content_block"]
                };
                match d["type"].as_str() {
                    Some("text" | "text_delta") => Some(delta(&d["text"])),
                    Some("thinking" | "thinking_delta")
                        if d["thinking"].as_str().is_some_and(|s| !s.is_empty()) =>
                    {
                        Some(json!({"choices":[{"delta":{"thinking":"present"}}]}))
                    }
                    Some("tool_use" | "input_json_delta") => {
                        Some(json!({"choices":[{"delta":{"tool_calls":[{}]}}]}))
                    }
                    _ => None,
                }
            }
            _ if !stream => {
                let tools = m["content"]
                    .as_array()
                    .is_some_and(|a| a.iter().any(|part| part["type"] == "tool_use"));
                let mut msg = json!({"content":m["content"]});
                if tools {
                    msg["tool_calls"] = json!([{}]);
                }
                Some(
                    json!({"usage":anthropic_usage(&m["usage"],None),"choices":[{"message":msg,
                    "finish_reason":reason(m["stop_reason"].as_str().unwrap_or_default())}]}),
                )
            }
            _ => None,
        },
        Protocol::Responses => match m["type"].as_str() {
            Some("response.output_text.delta") => Some(delta(&m["delta"])),
            Some("response.reasoning_text.delta" | "response.reasoning_summary_text.delta")
                if m["delta"].as_str().is_some_and(|s| !s.is_empty()) =>
            {
                Some(json!({"choices":[{"delta":{"reasoning":"present"}}]}))
            }
            Some("response.function_call_arguments.delta") => {
                Some(json!({"choices":[{"delta":{"tool_calls":[{}]}}]}))
            }
            Some("response.failed" | "response.cancelled") => return Err("provider_error"),
            Some("response.completed" | "response.incomplete") | None
                if !stream || (m["type"].is_string() && m["response"].is_object()) =>
            {
                let response = if stream { &m["response"] } else { &m };
                if !response["error"].is_null()
                    || matches!(response["status"].as_str(), Some("failed" | "cancelled"))
                {
                    return Err("provider_error");
                }
                let mut msg = json!({});
                let mut text = String::new();
                for item in response["output"].as_array().into_iter().flatten() {
                    if item["type"] == "function_call" {
                        msg["tool_calls"] = json!([{}]);
                    }
                    if !has_text && item["type"] == "message" {
                        for part in item["content"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .filter(|p| p["type"] == "output_text")
                        {
                            text.push_str(part["text"].as_str().unwrap_or_default());
                        }
                    }
                }
                if !text.is_empty() {
                    msg["content"] = json!(text);
                }
                let finish = response["incomplete_details"]["reason"]
                    .as_str()
                    .map(reason)
                    .unwrap_or(
                        if response["status"] == "incomplete" || m["type"] == "response.incomplete"
                        {
                            "other"
                        } else {
                            "stop"
                        },
                    );
                terminal = Some(if m["type"] == "response.completed" {
                    "response_completed"
                } else {
                    "response_incomplete"
                });
                Some(
                    json!({"usage":response["usage"],"choices":[{"delta":msg,"finish_reason":finish}]}),
                )
            }
            _ => None,
        },
        Protocol::Tgi => {
            let v = if m.is_array() { &m[0] } else { &m };
            let mut event = if stream {
                if v["token"]["special"] == true {
                    delta(&Value::Null)
                } else {
                    delta(&v["token"]["text"])
                }
            } else {
                delta(&v["generated_text"])
            };
            if stream && v["token"]["special"] == false && v["token"]["id"].is_u64() {
                event["choices"][0]["logprobs"] = json!({"content":[{}]});
            }
            if v["generated_text"].is_string() {
                terminal = Some("generated_text");
                event["choices"][0]["finish_reason"] = json!(reason(
                    v["details"]["finish_reason"].as_str().unwrap_or_default()
                ));
                event["usage"] = json!({"completion_tokens":v["details"]["generated_tokens"]});
            }
            Some(event)
        }
        Protocol::Embeddings | Protocol::Rerank => return Err("invalid_protocol"),
    };
    Ok(Event { payload, terminal })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::stream::Decoder;

    fn plan(provider: &str) -> Plan {
        Plan {
            model: "fixture".into(),
            provider: provider.into(),
            max_output: Some(50),
            ..Default::default()
        }
    }
    fn stream(protocol: Protocol, events: &[Value]) -> Request {
        let mut parser = Decoder::default();
        parser.protocol = protocol;
        parser.capture = true;
        let mut r = Request::default();
        for (i, event) in events.iter().enumerate() {
            let data = format!("event: test\ndata: {event}\n\n");
            let at = 10. * (1 + i) as f64;
            let (first, second) = data.as_bytes().split_at(data.len() / 2);
            assert!(!parser.push(first, at, &mut r).unwrap());
            assert_eq!(
                parser.push(second, at, &mut r).unwrap(),
                i + 1 == events.len()
            );
        }
        r
    }
    #[test]
    fn adapted_bodies_use_the_effective_cap() {
        let history = [
            json!({"role":"system","content":"rules"}),
            json!({"role":"user","content":"hi"}),
        ];
        for provider in ["Completions", "Responses", "Anthropic", "TGI"] {
            let p = plan(provider);
            validate(&p).unwrap();
            let v = adapt(&p, p.body(&history, Some(7)));
            match provider {
                "Completions" => {
                    assert_eq!(v["prompt"], "system: rules\nuser: hi");
                    assert_eq!(v["max_tokens"], 7);
                }
                "Responses" => {
                    assert_eq!(v["input"][1]["content"], "hi");
                    assert_eq!(v["max_output_tokens"], 7);
                    assert_eq!(v["store"], false);
                }
                "Anthropic" => {
                    assert_eq!(v["system"], "rules");
                    assert_eq!(v["messages"][0]["content"], "hi");
                    assert_eq!(v["max_tokens"], 7);
                }
                "TGI" => {
                    assert_eq!(v["inputs"], "system: rules\nuser: hi");
                    assert_eq!(v["parameters"]["max_new_tokens"], 7);
                    assert_eq!(v["parameters"]["do_sample"], false);
                }
                _ => unreachable!(),
            }
        }
    }
    #[test]
    fn anthropic_preserves_cache_usage_and_excludes_private_thinking() {
        let r = stream(
            Protocol::Anthropic,
            &[
                json!({"type":"message_start","message":{"usage":{"input_tokens":7,"cache_read_input_tokens":6,"cache_creation_input_tokens":2,"output_tokens":1}}}),
                json!({"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"redacted"}}),
                json!({"type":"content_block_delta","delta":{"type":"text_delta","text":"yes"}}),
                json!({"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":20}}),
                json!({"type":"message_stop"}),
            ],
        );
        assert_eq!(r.text, "yes");
        assert_eq!(r.first_ms, Some(30.));
        assert_eq!(r.reasoning_events, 1);
        assert_eq!(r.input_tokens, Some(15));
        assert_eq!(r.cached_tokens, Some(6));
        assert_eq!(r.cache_write_tokens, Some(2));
        assert_eq!(r.completion_tokens, Some(20));
        assert!(r.output_tokens.is_none());
        assert!(!serde_json::to_string(&r).unwrap().contains("redacted"));
    }
    #[test]
    fn responses_terminal_does_not_repeat_text() {
        let r = stream(
            Protocol::Responses,
            &[
                json!({"type":"response.created"}),
                json!({"type":"response.output_text.delta","delta":"Hello"}),
                json!({"type":"response.completed","response":{"usage":{"output_tokens":4,"output_tokens_details":{"reasoning_tokens":3}},"output":[{"type":"message","content":[{"type":"output_text","text":"Hello"}]}]}}),
            ],
        );
        assert_eq!(r.text, "Hello");
        assert_eq!(r.last_ms, Some(20.));
        assert_eq!(r.output_tokens, Some(1));
        assert_eq!(r.termination, Some("response_completed"));
    }
    #[test]
    fn tgi_stream_and_completions_json() {
        let r = stream(
            Protocol::Tgi,
            &[
                json!({"token":{"id":20,"special":false,"text":"a"}}),
                json!({"token":{"id":21,"special":false,"text":"b"},"generated_text":"ab","details":{"generated_tokens":2,"finish_reason":"length"}}),
            ],
        );
        assert_eq!(r.text, "ab");
        assert_eq!(r.tpot(), Some(10.));
        assert_eq!(r.finish_reason, Some("length"));
        let mut r = Request::default();
        let mut d = Decoder::default();
        d.protocol = Protocol::Completions;
        d.capture = true;
        d.json_response(
            br#"{"choices":[{"text":"test"}],"usage":{"completion_tokens":1}}"#,
            22.,
            &mut r,
        )
        .unwrap();
        assert_eq!(r.text, "test");
        assert_eq!(r.output_tokens, Some(1));
    }
    #[test]
    fn provider_disconnect_is_not_a_completion() {
        let mut d = Decoder::default();
        d.protocol = Protocol::Anthropic;
        let mut r = Request::default();
        assert!(
            !d.push(
                b"data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"}}\n\n",
                1.,
                &mut r
            )
            .unwrap()
        );
        assert_eq!(d.eof(2., &mut r), Err("missing_done"));
    }
    #[test]
    fn retrieval_is_not_a_text_generation() {
        for provider in ["Embeddings", "Rerank"] {
            let mut p = plan(provider);
            assert!(validate(&p).is_err());
            p.stream = false;
            if provider == "Rerank" {
                assert!(validate(&p).is_err());
                p.extra = r#"{"documents":["abc","xyz"]}"#.into();
                assert_eq!(document_tokens(&p, &Counter::default()), 2);
            }
            validate(&p).unwrap();
            let mut d = Decoder::default();
            d.protocol = Protocol::of(&p);
            let mut r = Request::default();
            let response = if provider == "Rerank" {
                json!({"results":[{"index":0,"relevance_score":0.8}]})
            } else {
                json!({"data":[{"embedding":[3.14159,0.1]}],"usage":{"prompt_tokens":8}})
            };
            d.json_response(&serde_json::to_vec(&response).unwrap(), 1., &mut r)
                .unwrap();
            assert!(r.first_ms.is_none() && r.output_tokens.is_none() && r.text.is_empty());
            assert_eq!(r.completion_tokens, Some(0));
            assert!(!serde_json::to_string(&r).unwrap().contains("3.14159"));
            assert!(d.json_response(b"{}", 1., &mut r).is_err());
        }
    }
}
