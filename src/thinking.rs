//! Collect bounded field names and timing evidence, never raw provider values.
use crate::metrics::Request;
use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeSet;

#[derive(Debug, Default, Serialize)]
pub struct StreamMetadata {
    pub delta_fields: BTreeSet<&'static str>,
    pub usage_fields: BTreeSet<&'static str>,
    pub empty_deltas_before_text: usize,
    pub other_fields: bool,
    #[serde(skip)]
    pub tools: bool,
    #[serde(skip)]
    pub tool_call: crate::sessions::ToolCall,
    #[serde(skip)]
    pub first_reasoning_ms: Option<f64>,
    #[serde(skip)]
    pub reasoning_after_text: bool,
}

impl StreamMetadata {
    pub fn populated(value: &Value) -> bool {
        match value {
            Value::Null => false,
            Value::String(s) => !s.is_empty(),
            Value::Array(a) => !a.is_empty(),
            Value::Object(o) => !o.is_empty(),
            _ => true,
        }
    }

    pub fn delta(&mut self, delta: &Value, before_text: bool) {
        self.tool_call.push(&delta["tool_calls"]);
        let Some(obj) = delta.as_object() else { return };
        // Some gateways serialize all optional fields as null instead of {}.
        if before_text && !obj.values().any(Self::populated) {
            self.empty_deltas_before_text += 1;
        }
        for key in obj.keys() {
            if let Some(field) = [
                "role",
                "content",
                "reasoning",
                "reasoning_content",
                "thinking",
                "reasoning_details",
                "tool_calls",
                "function_call",
                "refusal",
                "audio",
            ]
            .into_iter()
            .find(|&k| k == key)
            {
                self.delta_fields.insert(field);
            } else {
                self.other_fields = true;
            }
        }
    }

    pub fn usage(&mut self, usage: &Value) {
        let Some(obj) = usage.as_object() else { return };
        for key in obj.keys() {
            if let Some(field) = [
                "prompt_tokens",
                "input_tokens",
                "output_tokens",
                "completion_tokens",
                "total_tokens",
                "reasoning_tokens",
                "thinking_tokens",
                "completion_tokens_details",
                "output_tokens_details",
                "prompt_tokens_details",
                "input_tokens_details",
                "cached_tokens",
                "prompt_cache_hit_tokens",
                "cache_write_tokens",
                "eval_count",
                "prompt_eval_count",
                "prompt_eval_cached_count",
                "tool_use_prompt_tokens",
                "speculative_decoding",
            ]
            .into_iter()
            .find(|&k| k == key)
            {
                self.usage_fields.insert(field);
            } else {
                self.other_fields = true;
            }
        }
    }
}

impl Request {
    pub fn read_reasoning(&mut self, usage: &Value) {
        for (key, value) in [
            (
                "completion_tokens_details.reasoning_tokens",
                &usage["completion_tokens_details"]["reasoning_tokens"],
            ),
            (
                "output_tokens_details.reasoning_tokens",
                &usage["output_tokens_details"]["reasoning_tokens"],
            ),
            ("reasoning_tokens", &usage["reasoning_tokens"]),
            ("thinking_tokens", &usage["thinking_tokens"]),
        ] {
            if let Some(n) = value.as_u64().and_then(|n| u32::try_from(n).ok()) {
                self.stream_metadata.usage_fields.insert(key);
                self.reasoning_tokens = Some(n);
                break;
            }
        }
    }

    /// The interval from the first explicit reasoning event to visible text is
    /// observable. Dividing by it only approximates the provider's generation rate.
    pub fn finish_thinking(&mut self, exact_visible: Option<usize>) {
        self.finish_diagnostics(exact_visible);
        let meta = &self.stream_metadata;
        if !meta.reasoning_after_text && !meta.tools {
            self.reasoning_window_ms = meta
                .first_reasoning_ms
                .zip(self.first_ms)
                .map(|(start, end)| end - start)
                .filter(|ms| *ms >= 0.);
        }
        if self.status != "ok" || meta.tools || self.finish_reason == Some("tool_calls") {
            return;
        }
        if self.reasoning_tokens.is_none()
            && self.reasoning_events > 0
            && let Some(visible) = exact_visible
                .and_then(|n| u32::try_from(n).ok())
                .filter(|n| *n > 0)
        {
            self.estimated_reasoning_tokens = self
                .completion_tokens
                .and_then(|total| total.checked_sub(visible))
                .filter(|n| *n > 0);
        }
        let count = self.reasoning_tokens.or(self.estimated_reasoning_tokens);
        if self.reasoning_ms.is_some() {
            self.reasoning_tokens_per_second = Self::rate(self.reasoning_tokens, self.reasoning_ms);
            self.estimated_reasoning_tokens_per_second =
                Self::rate(self.estimated_reasoning_tokens, self.reasoning_ms);
        } else {
            self.estimated_reasoning_tokens_per_second =
                Self::rate(count, self.reasoning_window_ms);
        }
    }
}
