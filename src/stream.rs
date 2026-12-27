use crate::metrics::{Request, diagnostics::Gaps};
use crate::providers::{self, Protocol};
use serde_json::Value;
use std::borrow::Cow;

const MAX_EVENT: usize = 4 * 1024 * 1024;

/// Incremental SSE framing. HTTP reads can split any UTF-8 sequence or carry
/// multiple events. Give every event completed in a read the same arrival time.
#[derive(Default)]
pub struct Decoder {
    pub protocol: Protocol,
    line: Vec<u8>,
    data: Vec<u8>,
    after_cr: bool,
    hidden_text: bool,
    usage: Option<Value>,
    first_tokens: Option<u32>,
    gaps: Gaps,
    pub capture: bool,
}

impl Decoder {
    pub fn push(&mut self, bytes: &[u8], at: f64, r: &mut Request) -> Result<bool, &'static str> {
        for &byte in bytes {
            let skip = self.after_cr && byte == b'\n';
            self.after_cr = byte == b'\r';
            if skip {
                continue;
            }
            if !matches!(byte, b'\r' | b'\n') {
                if self.line.len() + self.data.len() >= MAX_EVENT {
                    return Err("event_too_large");
                }
                self.line.push(byte);
                continue;
            }
            if self.line.is_empty() {
                if self.data.is_empty() {
                    continue;
                }
                if self.data.trim_ascii() == b"[DONE]" {
                    self.data.clear();
                    if !matches!(self.protocol, Protocol::Chat | Protocol::Completions) {
                        return Err("missing_done");
                    }
                    r.termination = Some("done");
                    self.finish(r);
                    return Ok(true);
                }
                let message: Value =
                    serde_json::from_slice(&self.data).map_err(|_| "invalid_json")?;
                self.data.clear();
                r.stream_events += 1;
                let event = providers::event(
                    self.protocol,
                    message,
                    self.usage.as_ref(),
                    true,
                    r.first_ms.is_some(),
                )?;
                if let Some(payload) = event.payload {
                    self.message(payload, at, r)?;
                }
                if let Some(terminal) = event.terminal {
                    r.termination = Some(terminal);
                    self.finish(r);
                    return Ok(true);
                }
            } else {
                let line = self
                    .line
                    .strip_prefix(b"\xef\xbb\xbf")
                    .unwrap_or(&self.line);
                if let Some(chunk) = line.strip_prefix(b"data:") {
                    self.data
                        .extend_from_slice(chunk.strip_prefix(b" ").unwrap_or(chunk));
                    self.data.push(b'\n');
                }
                self.line.clear();
            }
        }
        Ok(false)
    }

    /// Some gateways close the HTTP body after the finish event, with no [DONE].
    /// Only call this on clean EOF. Do not accept a dropped stream or partial JSON.
    pub fn eof(&mut self, at: f64, r: &mut Request) -> Result<(), &'static str> {
        if self.push(b"\n\n", at, r)? {
            return Ok(());
        }
        if r.finish_reason.is_none()
            || !matches!(self.protocol, Protocol::Chat | Protocol::Completions)
        {
            return Err("missing_done");
        }
        r.termination = Some("finish_reason_eof");
        self.finish(r);
        Ok(())
    }

    fn message(
        &mut self,
        mut message: Value,
        at: f64,
        r: &mut Request,
    ) -> Result<(), &'static str> {
        if !message["error"].is_null() {
            return Err("provider_error");
        }
        // llama.cpp reports newly evaluated tokens separately from the full
        // prompt in usage. Never divide the full cached context by prompt_ms.
        let timing = &message["timings"];
        if timing.is_object() {
            if let Some(ms) = timing["reasoning_ms"].as_f64().filter(|v| *v >= 0.) {
                r.reasoning_ms = Some(ms);
            }
            let n = timing["prompt_n"]
                .as_u64()
                .and_then(|v| u32::try_from(v).ok());
            let ms = timing["prompt_ms"].as_f64();
            r.prefill_ms = ms.filter(|d| *d >= 0.);
            r.prefill_tokens = n;
            r.prompt_tokens_per_second = match (n, ms) {
                (Some(0), _) => None,
                (_, Some(d)) if d <= 0. => None,
                _ => Request::rate(n, ms).or_else(|| {
                    timing["prompt_per_second"]
                        .as_f64()
                        .filter(|v| v.is_finite() && *v > 0.)
                }),
            };
            r.prompt_rate_source = r.prompt_tokens_per_second.map(|_| "provider_timings");
        }
        let has_usage = message["usage"].is_object();
        let has_spec = r.diagnostics.speculative(&message);
        if has_usage {
            r.stream_metadata.usage(&message["usage"]);
            r.read_reasoning(&message["usage"]);
            self.usage = Some(message["usage"].take());
        }
        let Some(choices) = message["choices"].as_array() else {
            return if !has_usage && !has_spec {
                Err("missing_choices")
            } else {
                Ok(())
            };
        };
        for choice in choices {
            if choice["index"].as_u64().unwrap_or(0) != 0 {
                continue;
            }
            if let Some(reason) = choice["finish_reason"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
            {
                r.finish_reason = Some(match reason {
                    "stop" => "stop",
                    "length" => "length",
                    "content_filter" => "content_filter",
                    "tool_calls" => "tool_calls",
                    _ => "other",
                });
            }
            // Gateways can return a final message instead of streaming text
            // deltas. Do not count a repeated final message twice.
            let delta = if r.first_ms.is_none()
                && choice["message"].is_object()
                && choice["delta"]["content"].is_null()
            {
                &choice["message"]
            } else {
                &choice["delta"]
            };
            r.stream_metadata.delta(delta, r.first_ms.is_none());
            let parts = delta["content"].as_array();
            let reasoning = [
                "reasoning",
                "reasoning_content",
                "thinking",
                "reasoning_details",
            ]
            .iter()
            .any(|&field| match &delta[field] {
                Value::String(s) => !s.is_empty(),
                Value::Array(a) => !a.is_empty(),
                Value::Object(o) => !o.is_empty(),
                _ => false,
            }) || parts.is_some_and(|a| {
                a.iter()
                    .any(|v| matches!(v["type"].as_str(), Some("reasoning" | "thinking")))
            });
            r.reasoning_events += usize::from(reasoning);
            if reasoning {
                r.stream_metadata.first_reasoning_ms.get_or_insert(at);
                r.stream_metadata.reasoning_after_text |= r.first_ms.is_some();
            }
            r.stream_metadata.tools |= ["tool_calls", "function_call"]
                .iter()
                .any(|&field| crate::thinking::StreamMetadata::populated(&delta[field]));
            self.hidden_text |= reasoning || r.stream_metadata.tools;
            let text: Cow<'_, str> = if let Some(parts) = parts {
                // Only explicitly visible text parts belong in TTFT, tokenization or exports.
                Cow::Owned(
                    parts
                        .iter()
                        .filter(|v| matches!(v["type"].as_str(), Some("text" | "output_text")))
                        .filter_map(|v| v["text"].as_str())
                        .collect(),
                )
            } else {
                Cow::Borrowed(delta["content"].as_str().unwrap_or_default())
            };
            if r.stream_events > 0
                && (reasoning
                    || (!text.is_empty() && (r.first_ms.is_some() || !text.trim().is_empty())))
            {
                r.diagnostics.generated(at - r.start_ms);
            }
            if text.is_empty() {
                continue;
            }
            if self.capture {
                if r.text.len() + text.len() > 16 * 1024 * 1024 {
                    return Err("response_too_large");
                }
                r.text.push_str(&text);
            }
            let chunk_tokens = choice["logprobs"]["content"]
                .as_array()
                .filter(|tokens| !tokens.is_empty())
                .map(|tokens| tokens.len() as u32);
            if r.first_ms.is_none() {
                // Preserve leading whitespace in the answer, but do not start
                // the visible-token clock on an otherwise blank delta.
                r.first_text_len += text.len();
                if text.trim().is_empty() {
                    continue;
                }
                r.first_ms = Some(at);
                r.events_before_text = r.stream_events.checked_sub(1);
                self.first_tokens = chunk_tokens.filter(|_| r.first_text_len == text.len());
                // Some providers attach cumulative usage to every text event.
                // Use the count on this event only, never an earlier cached usage.
                if self.first_tokens.is_none() && has_usage && !self.hidden_text {
                    self.first_tokens = self
                        .usage
                        .as_ref()
                        .and_then(|usage| {
                            usage["completion_tokens"]
                                .as_u64()
                                .or_else(|| usage["output_tokens"].as_u64())
                        })
                        .and_then(|n| u32::try_from(n).ok())
                        .filter(|&n| n > 0);
                }
            }
            self.gaps.observe(
                r.last_ms.map(|last| at - last),
                chunk_tokens == Some(1) && (r.content_events > 0 || r.first_text_len == text.len()),
            );
            if let Some(last) = r.last_ms {
                r.longest_gap_ms = Some(r.longest_gap_ms.unwrap_or(0.0).max(at - last));
            }
            r.last_ms = Some(at);
            r.content_events += 1;
        }
        Ok(())
    }

    fn finish(&mut self, r: &mut Request) {
        self.finish_usage(r);
        self.gaps.finish(r);
    }

    fn finish_usage(&self, r: &mut Request) {
        let Some(usage) = &self.usage else {
            return;
        };
        let count = |v: &Value| v.as_u64().and_then(|n| u32::try_from(n).ok());
        r.diagnostics.usage(usage);
        r.input_tokens = count(&usage["prompt_tokens"]).or_else(|| count(&usage["input_tokens"]));
        r.cached_tokens = count(&usage["prompt_tokens_details"]["cached_tokens"])
            .or_else(|| count(&usage["input_tokens_details"]["cached_tokens"]))
            .or_else(|| count(&usage["cached_tokens"]))
            .or_else(|| count(&usage["prompt_cache_hit_tokens"]))
            .filter(|&c| r.input_tokens.is_some_and(|n| c <= n));
        r.cache_write_tokens = count(&usage["prompt_tokens_details"]["cache_write_tokens"])
            .or_else(|| count(&usage["input_tokens_details"]["cache_write_tokens"]))
            .or_else(|| count(&usage["cache_write_tokens"]))
            .filter(|&c| {
                r.input_tokens
                    .is_some_and(|n| c <= n - r.cached_tokens.unwrap_or(0))
            });
        r.completion_tokens =
            count(&usage["completion_tokens"]).or_else(|| count(&usage["output_tokens"]));
        if r.stream_metadata.tools {
            return;
        }
        if r.first_ms.is_none() || (self.hidden_text && r.reasoning_tokens.is_none()) {
            return;
        }
        if r.finish_reason == Some("tool_calls") {
            return;
        }
        r.output_tokens = r
            .completion_tokens
            .and_then(|total| total.checked_sub(r.reasoning_tokens.unwrap_or(0)))
            .filter(|&n| n > 0);
        if let Some(total) = r.output_tokens {
            r.first_chunk_tokens = self.first_tokens.filter(|&n| n <= total);
            if r.content_events == 1 {
                r.first_chunk_tokens = Some(total);
            }
        }
    }

    pub fn json_response(
        &mut self,
        data: &[u8],
        at: f64,
        r: &mut Request,
    ) -> Result<(), &'static str> {
        let val: Value = serde_json::from_slice(data).map_err(|_| "invalid_json")?;
        if self.protocol.retrieval() {
            return providers::retrieval(self.protocol, &val, r);
        }
        let val = providers::event(self.protocol, val, None, false, false)?
            .payload
            .ok_or("invalid_response")?;
        if val["choices"]
            .as_array()
            .is_some_and(|a| a.iter().any(|c| !c.is_object()))
        {
            return Err("invalid_choice");
        }
        self.message(val, at, r)?;
        self.finish(r);
        r.termination = Some("json");
        Ok(())
    }

    pub fn ollama(&mut self, bytes: &[u8], at: f64, r: &mut Request) -> Result<bool, &'static str> {
        for part in bytes.split_inclusive(|&b| b == b'\n') {
            if self.line.len() + part.len() > MAX_EVENT {
                return Err("event_too_large");
            }
            self.line.extend_from_slice(part);
            if !part.ends_with(b"\n") {
                continue;
            }
            if self.line.trim_ascii().is_empty() {
                self.line.clear();
                continue;
            }
            let m: Value = serde_json::from_slice(&self.line).map_err(|_| "invalid_json")?;
            self.line.clear();
            if !m["error"].is_null() {
                return Err("provider_error");
            }
            r.stream_events += 1;
            self.message(serde_json::json!({"choices":[{"delta":m["message"],"finish_reason":m["done_reason"]}]}),at,r)?;
            if m["done"] == true {
                let num = |k: &str| m[k].as_u64().and_then(|x| u32::try_from(x).ok());
                let ms = |k: &str| m[k].as_f64().map(|x| x / 1e6);
                r.input_tokens = num("prompt_eval_count");
                r.completion_tokens = num("eval_count");
                for key in [
                    "prompt_eval_count",
                    "eval_count",
                    "prompt_eval_cached_count",
                ] {
                    if m.get(key).is_some() {
                        r.stream_metadata.usage_fields.insert(key);
                    }
                }
                r.read_reasoning(&m);
                if (!self.hidden_text || r.reasoning_tokens.is_some())
                    && !r.stream_metadata.tools
                    && r.first_ms.is_some()
                {
                    r.output_tokens = r
                        .completion_tokens
                        .and_then(|n| n.checked_sub(r.reasoning_tokens.unwrap_or(0)))
                        .filter(|&n| n > 0);
                }
                r.cached_tokens = num("prompt_eval_cached_count")
                    .filter(|&c| r.input_tokens.is_some_and(|n| c <= n));
                r.prefill_ms = ms("prompt_eval_duration");
                let cached = num("prompt_eval_cached_count");
                r.prefill_tokens = r
                    .input_tokens
                    .and_then(|n| n.checked_sub(cached.unwrap_or(0)));
                r.prompt_tokens_per_second = Request::rate(r.prefill_tokens, r.prefill_ms);
                r.prompt_rate_source = r.prompt_tokens_per_second.map(|_| {
                    if cached.is_some() {
                        "ollama"
                    } else {
                        "ollama_cache_unknown"
                    }
                });
                r.decode_ms = ms("eval_duration");
                r.load_ms = ms("load_duration");
                r.termination = Some("ollama_done");
                self.gaps.finish(r);
                return Ok(true);
            }
        }
        Ok(false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn measures_provider_reasoning_separately_from_stream_window() {
        let mut d = Decoder::default();
        let mut r = Request {
            status: "ok",
            ..Default::default()
        };
        d.push(
            b"data: {\"choices\":[{\"delta\":{\"thinking\":\"private\"}}]}\n\n",
            100.,
            &mut r,
        )
        .unwrap();
        d.push(b"data: {\"choices\":[{\"delta\":{\"content\":\"answer\"}}],\"usage\":{\"reasoning_tokens\":12,\"completion_tokens\":15},\"timings\":{\"reasoning_ms\":200}}\n\ndata: [DONE]\n\n",400.,&mut r).unwrap();
        r.finish_thinking(Some(1));
        assert_eq!(r.reasoning_tokens, Some(12));
        assert_eq!(r.output_tokens, Some(3));
        assert_eq!(r.reasoning_window_ms, Some(300.));
        assert_eq!(r.reasoning_tokens_per_second, Some(60.));
        assert!(r.estimated_reasoning_tokens.is_none());
        assert!(r.estimated_reasoning_tokens_per_second.is_none());
    }

    #[test]
    fn empty_events_do_not_establish_thinking_and_zero_is_reported() {
        for count in [serde_json::Value::Null, serde_json::json!(0)] {
            let mut d = Decoder::default();
            let mut r = Request {
                status: "ok",
                ..Default::default()
            };
            d.push(b"data: {\"choices\":[{\"delta\":{}}]}\n\n", 10., &mut r)
                .unwrap();
            let blank = serde_json::json!({"choices":[{"delta":{"role":null,"content":"","tool_calls":[]}}]});
            d.push(format!("data: {blank}\n\n").as_bytes(), 25., &mut r)
                .unwrap();
            let data = serde_json::json!({"choices":[{"delta":{"content":"answer"}}],
                "usage":{"completion_tokens":10,"thinking_tokens":count}});
            d.push(
                format!("data: {data}\n\ndata: [DONE]\n\n").as_bytes(),
                500.,
                &mut r,
            )
            .unwrap();
            r.finish_thinking(Some(2));
            assert_eq!(r.stream_metadata.empty_deltas_before_text, 2);
            assert!(!r.stream_metadata.tools);
            assert_eq!(r.reasoning_tokens, count.as_u64().map(|n| n as u32));
            assert!(r.estimated_reasoning_tokens.is_none());
            assert!(r.reasoning_window_ms.is_none());
            assert!(r.estimated_reasoning_tokens_per_second.is_none());
        }
    }

    #[test]
    fn estimates_require_consistent_counts_and_unambiguous_content() {
        for (usage, visible, tools, after) in [
            (Some(5), None, false, false),
            (None, Some(1), false, false),
            (Some(1), Some(3), false, false),
            (Some(7), Some(1), true, false),
            (Some(7), Some(1), false, true),
        ] {
            let mut r = Request {
                status: "ok",
                reasoning_events: 1,
                completion_tokens: usage,
                first_ms: Some(101.),
                ..Default::default()
            };
            r.stream_metadata.first_reasoning_ms = Some(10.);
            r.stream_metadata.tools = tools;
            r.stream_metadata.reasoning_after_text = after;
            r.finish_thinking(visible);
            if !after {
                assert_eq!(r.estimated_reasoning_tokens, None);
            }
            assert_eq!(r.estimated_reasoning_tokens_per_second, None);
        }
    }

    #[test]
    fn visible_clock_skips_roles_reasoning_and_leading_whitespace() {
        let mut d = Decoder {
            capture: true,
            ..Default::default()
        };
        let mut r = Request {
            start_ms: 100.,
            first_byte_ms: Some(102.),
            ..Default::default()
        };
        for (at, delta) in [
            (102., serde_json::json!({"role":"assistant"})),
            (103., serde_json::json!({"reasoning_content":"secret"})),
            (104., serde_json::json!({"content":"\n\n"})),
            (110., serde_json::json!({"content":"55"})),
        ] {
            let event = format!(
                "data: {}\n\n",
                serde_json::json!({"choices":[{"delta":delta}]})
            );
            d.push(event.as_bytes(), at, &mut r).unwrap();
        }
        assert_eq!(r.ttfb(), Some(2.));
        assert_eq!(r.ttft(), Some(10.));
        assert_eq!(r.byte_to_text(), Some(8.));
        assert_eq!(r.events_before_text, Some(3));
        assert_eq!(r.text, "\n\n55");
        assert!(serde_json::to_value(&r).unwrap().get("response").is_none());
        r.save_response(1);
        assert_eq!(r.response.as_deref(), Some("\n\n55"));
        assert_eq!(r.response_truncated, Some(false));
    }

    #[test]
    fn gateway_counts_only_visible_parts_and_never_replays_a_final_message() {
        let mut d = Decoder {
            capture: true,
            ..Default::default()
        };
        let mut r = Request::default();
        d.push(b"data: {\"choices\":[{\"delta\":{\"content\":[{\"type\":\"reasoning\",\"text\":\"hidden\"}]}}]}\n\n", 2., &mut r).unwrap();
        assert_eq!(r.first_ms, None);
        assert_eq!(r.reasoning_events, 1);
        d.push(b"data: {\"choices\":[{\"delta\":{\"content\":[{\"type\":\"text\",\"text\":\"Hello\"},{\"type\":\"output_text\",\"text\":\"!\"}]}}]}\n\n", 7., &mut r).unwrap();
        d.push(b"data: {\"choices\":[{\"message\":{\"content\":\"Hello!\"},\"finish_reason\":\"stop\"}],\"usage\":{\"completion_tokens\":50}}\n\ndata: [DONE]\n\n", 9., &mut r).unwrap();
        assert_eq!(r.text, "Hello!");
        assert_eq!(r.first_ms, Some(7.));
        assert_eq!(r.content_events, 1);
        assert_eq!(r.output_tokens, None);
    }

    #[test]
    fn nonstreaming_reasoning_only_message_has_no_visible_answer() {
        let mut d = Decoder::default();
        let mut r = Request::default();
        d.json_response(br#"{"choices":[{"message":{"reasoning_content":"hidden","content":null},"finish_reason":"stop"}]}"#, 10., &mut r).unwrap();
        assert_eq!(r.reasoning_events, 1);
        assert_eq!(r.first_ms, None);
    }

    #[test]
    fn gateway_eof_accepts_finish_with_usage_but_not_incomplete_data() {
        let mut d = Decoder::default();
        let mut r = Request::default();
        d.push(b"data: {\"choices\":[{\"delta\":{\"content\":\"answer\"},\"finish_reason\":\"stop\"}]}\n\n", 10., &mut r).unwrap();
        d.push(
            b"data: {\"choices\":[],\"usage\":{\"completion_tokens\":2}}",
            18.,
            &mut r,
        )
        .unwrap();
        d.eof(18., &mut r).unwrap();
        assert_eq!(r.termination, Some("finish_reason_eof"));
        assert_eq!(r.output_tokens, Some(2));
        assert_eq!(r.last_ms, Some(10.));

        let mut d = Decoder::default();
        let mut r = Request::default();
        d.push(
            b"data: {\"choices\":[{\"delta\":{\"content\":\"partial\"}}]}\n\n",
            5.,
            &mut r,
        )
        .unwrap();
        assert_eq!(d.eof(6., &mut r), Err("missing_done"));
        d.push(
            b"data: {\"choices\":[{\"finish_reason\":\"stop\"}]}\n\ndata: {",
            7.,
            &mut r,
        )
        .unwrap();
        assert_eq!(d.eof(8., &mut r), Err("invalid_json"));
    }

    #[test]
    fn split_unicode_and_bundled_events() {
        let mut d = Decoder::default();
        let mut r = Request::default();
        let role = ": hello\r\ndata: {\"choices\":[{\"delta\":{\"role\":\"assistant\",\"content\":\"\"}}]}\r\n\r\n";
        assert!(!d.push(role.as_bytes(), 2., &mut r).unwrap());
        assert!(r.first_ms.is_none());
        let input = "data: {\"choices\":\r\ndata: [{\"delta\":{\"content\":\"नमस्ते\"},\"logprobs\":{\"content\":[{},{}]}}]}\r\n\r\n";
        for b in input.as_bytes() {
            d.push(&[*b], 10., &mut r).unwrap();
        }
        let chunk = "data: {\"choices\":[{\"delta\":{\"content\":\"!\"}}]}\n\n";
        d.push(chunk.repeat(2).as_bytes(), 50., &mut r).unwrap();
        let usage = "data: {\"choices\":[],\"usage\":{\"completion_tokens\":7,\"completion_tokens_details\":{\"reasoning_tokens\":3}}}\n\ndata: [DONE]\n\n";
        assert!(d.push(usage.as_bytes(), 100., &mut r).unwrap());
        assert_eq!(
            (r.first_ms, r.last_ms, r.content_events),
            (Some(10.), Some(50.), 3)
        );
        assert_eq!(r.output_tokens, Some(4));
        assert_eq!(r.tpot(), Some(20.));
    }

    #[test]
    fn missing_usage_does_not_turn_chunks_into_tokens() {
        let mut d = Decoder::default();
        let mut r = Request::default();
        let text = b"data: {\"choices\":[{\"delta\":{\"content\":\"several words\"}}]}\n\n";
        d.push(text, 3., &mut r).unwrap();
        d.push(text, 7., &mut r).unwrap();
        assert!(d.push(b"data: [DONE]\n\n", 10., &mut r).unwrap());
        assert_eq!(r.output_tokens, None);
        assert_eq!(r.tpot(), None);
    }

    #[test]
    fn provider_failure_mid_stream() {
        let mut d = Decoder::default();
        let mut r = Request::default();
        d.push(
            b"data: {\"choices\":[{\"delta\":{\"content\":\"partial\"}}]}\n\n",
            3.,
            &mut r,
        )
        .unwrap();
        assert_eq!(
            d.push(b"data: {\"error\":{}}\n\n", 11., &mut r),
            Err("provider_error")
        );
    }

    #[test]
    fn final_usage_supports_only_estimated_tpot_and_late_eof_keeps_its_own_clock() {
        let mut d = Decoder::default();
        let mut r = Request {
            status: "ok",
            start_ms: 1.,
            end_ms: 12.,
            ..Default::default()
        };
        let text = b"data: {\"choices\":[{\"delta\":{\"content\":\"several words\"}}]}\n\n";
        d.push(text, 3., &mut r).unwrap();
        d.push(text, 7., &mut r).unwrap();
        assert!(
            !d.push(
                b"data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\ndata: {\"choices\":[],\"usage\":{\"completion_tokens\":6}}\n\n",
                9.,
                &mut r
            )
            .unwrap()
        );
        d.eof(12., &mut r).unwrap();
        assert_eq!(r.termination, Some("finish_reason_eof"));
        assert_eq!(r.output_tokens, Some(6));
        assert_eq!(r.first_chunk_tokens, None);
        assert_eq!(r.tpot(), None);
        r.finish_metrics(&Default::default());
        let d = &r.diagnostics.delivery;
        assert_eq!(d.estimated_tpot_ms, Some(4. / 5.));
        assert_eq!(d.content_latency_ms, Some(6.));
        assert_eq!(d.stream_tail_ms, Some(5.));
        assert_eq!(d.content_output_tok_per_sec, Some(1000.));
        assert_eq!(r.latency(), 11.);
        assert_eq!(r.tpot(), None);
    }

    #[test]
    fn separate_generation_visibility_stalls_and_protocol_completion() {
        let mut d = Decoder::default();
        let mut r = Request {
            status: "ok",
            start_ms: 100.,
            end_ms: 700.,
            ..Default::default()
        };
        for (time, event) in [
            (110., r#"{"choices":[{"delta":{"role":"assistant"}}]}"#),
            (115., r#"{"choices":[{"delta":{"content":" "}}]}"#),
            (120., r#"{"choices":[{"delta":{"thinking":"secret"}}]}"#),
            (
                130.,
                r#"{"choices":[{"delta":{"thinking":"secret","content":"X"}}]}"#,
            ),
            (130., r#"{"choices":[{"delta":{"content":"Y"}}]}"#),
            (380., r#"{"choices":[{"delta":{"content":"Z"}}]}"#),
            (
                450.,
                r#"{"choices":[],"usage":{"prompt_tokens":9,"completion_tokens":7,"reasoning_tokens":3}}"#,
            ),
        ] {
            d.push(format!("data: {event}\n\n").as_bytes(), time, &mut r)
                .unwrap();
        }
        d.push(b"data: [DONE]\n\n", 700., &mut r).unwrap();
        r.finish_thinking(Some(3));
        assert_eq!(r.ttft(), Some(30.));
        let j = serde_json::to_value(&r).unwrap();
        assert!(!j.to_string().contains("secret"));
        assert_eq!(j["first_generated_ms"], 20.);
        assert_eq!(j["second_chunk_ms"], 30.);
        assert_eq!(j["first_gap_ms"], 10.);
        assert_eq!(j["gap_count"], 2);
        assert_eq!(j["stall_count"], 1);
        assert_eq!(j["inter_chunk_ms"]["p50"], 0.);
        assert_eq!(j["inter_chunk_ms"]["p95"], 250.);
        assert_eq!(j["inter_chunk_ms"]["stddev"], 125.);
        assert!(j["token_gap_ms"].is_null());
        assert_eq!(j["visible_decode_ms"], 250.);
        assert_eq!(j["full_decode_ms"], 580.);
        assert_eq!(j["visible_tokens_delta"], 1);
        assert_eq!(j["e2e_output_tok_per_sec"], 4000. / 600.);
    }

    #[test]
    fn only_unbundled_single_token_events_prove_token_gaps() {
        let mut d = Decoder::default();
        let mut r = Request::default();
        for time in [10., 31., 67.] {
            d.push(b"data: {\"choices\":[{\"delta\":{\"content\":\"a\"},\"logprobs\":{\"content\":[{}]}}]}\n\n",time,&mut r).unwrap();
        }
        d.push(b"data: [DONE]\n\n", 70., &mut r).unwrap();
        let distrib = r.diagnostics.token_gap_ms.unwrap();
        assert_eq!(distrib.count, 2);
        assert_eq!(distrib.min, 21.);
        assert_eq!(distrib.max, 36.);
    }

    #[test]
    fn cumulative_usage_can_identify_a_bundled_first_chunk() {
        for field in ["completion_tokens", "output_tokens"] {
            let mut d = Decoder::default();
            let mut r = Request::default();
            for (time, count) in [(10., 2), (50., 4)] {
                let event = serde_json::json!({"choices":[{"delta":{"content":"a b"}}],"usage":{(field):count}});
                d.push(format!("data: {event}\n\n").as_bytes(), time, &mut r)
                    .unwrap();
            }
            d.push(b"data: [DONE]\n\n", 70., &mut r).unwrap();
            assert_eq!(r.first_chunk_tokens, Some(2));
            assert_eq!(r.tpot(), Some(20.));
            assert!(r.diagnostics.token_gap_ms.is_none());
        }
    }

    #[test]
    fn optional_speculation_and_prediction_usage_are_independent() {
        let mut d = Decoder::default();
        let mut r = Request::default();
        let event = serde_json::json!({
            "choices":[{"message":{"content":"answer"}}],
            "metrics":{"speculative_decoding":{"num_draft_tokens":10,"num_accepted_draft_tokens":3,"num_spec_steps":2,"acceptance_histogram":[0,1,1],"sensitive":"private"}},
            "usage":{"completion_tokens":5,"completion_tokens_details":{"accepted_prediction_tokens":0,"rejected_prediction_tokens":9}}
        });
        d.json_response(event.to_string().as_bytes(), 20., &mut r)
            .unwrap();
        assert!(r.diagnostics.first_generated_ms.is_none());
        assert_eq!(r.diagnostics.draft_acceptance_pct, Some(30.));
        assert_eq!(r.diagnostics.accepted_prediction_tokens, Some(0));
        assert_eq!(r.diagnostics.rejected_prediction_tokens, Some(9));
        assert_eq!(r.diagnostics.acceptance_histogram, Some(vec![0, 1, 1]));
        assert!(!serde_json::to_string(&r).unwrap().contains("private"));
    }
}
