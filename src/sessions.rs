//! Bounded, reply-dependent sessions. Tool definitions and simulated outputs
//! come only from the reviewed plan. A model can never choose a transport.
use crate::{
    plan::Plan,
    workload::{Counter, Prompt, message},
};
use anyhow::{Context, Result, ensure};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Flow {
    pub steps: Vec<Step>,
    #[serde(default)]
    pub session_interval_ms: u64,
    #[serde(skip)]
    pub depth: usize,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Step {
    pub prompt: String,
    #[serde(default)]
    pub think_ms: u64,
    pub next: Option<usize>,
    #[serde(default)]
    branches: Vec<Branch>,
    pub tool: Option<Tool>,
}
#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct Branch {
    contains: String,
    next: usize,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Tool {
    name: String,
    description: String,
    pub result: String,
    pub next: usize,
    #[serde(default)]
    pub delay_ms: u64,
}
impl Tool {
    pub fn schema_tokens(&self, c: &Counter) -> usize {
        c.count(&self.schema().to_string())
    }
    fn call(&self, id: &str) -> Value {
        json!({"id":id,"type":"function","function":{"name":self.name,"arguments":"{}"}})
    }
    pub fn schema(&self) -> Value {
        json!([{"type":"function","function":{"name":self.name,"description":self.description,
            "parameters":{"type":"object","properties":{},"additionalProperties":false}}}])
    }
}
impl Step {
    pub fn after(&self, text: &str) -> Option<usize> {
        self.branches
            .iter()
            .find(|b| text.contains(&b.contains))
            .map(|b| b.next)
            .or(self.next)
    }
}

impl Flow {
    pub fn parse(p: &Plan, c: &Counter) -> Result<(Self, usize)> {
        let d = &p.dataset;
        ensure!(
            d.workflow.len() <= 1_000_000
                && d.jsonl.is_empty()
                && d.mix.is_empty()
                && !d.shuffle
                && !d.wrap
                && p.extra.is_empty()
                && p.provider == "OpenAI compatible"
                && matches!(p.load.as_str(), "concurrency" | "stress")
                && p.traffic.arrival.is_empty()
                && matches!(p.experiment.search.as_str(), "paired" | "grid")
                && p.experiment.confidence_pct == 0.,
            "Use a single workflow, OpenAI compatible chat, fixed concurrency and fixed trials without other dataset or provider options"
        );
        let cap = p
            .max_output
            .context("Set a maximum output for workflow turns")?;
        ensure!(
            (1..=2_000_000).contains(&cap),
            "Invalid workflow output limit"
        );
        let mut flow: Self = serde_json::from_str(&d.workflow).map_err(|e| {
            anyhow::anyhow!(
                "Invalid workflow near line {}, column {}",
                e.line(),
                e.column()
            )
        })?;
        let n = flow.steps.len();
        ensure!(
            (1..=100).contains(&n)
                && flow
                    .session_interval_ms
                    .saturating_mul(p.requests.saturating_sub(1) as u64)
                    <= 86400000,
            "Use 1–100 steps and schedule sessions within one day"
        );
        let mut depth = vec![0; n];
        let mut sizes = vec![0; n];
        depth[0] = 1;
        let mut largest = 0;
        for (i, step) in flow.steps.iter().enumerate() {
            ensure!(
                depth[i] > 0
                    && !step.prompt.trim().is_empty()
                    && step.think_ms <= 3600000
                    && step.branches.len() <= 32
                    && step.branches.iter().all(|b| !b.contains.is_empty()),
                "Check workflow step {} for reachability, prompt, think time and branch conditions",
                i + 1
            );
            let input = sizes[i] + c.count(&step.prompt) + 4;
            let mut schema = 0;
            if let Some(t) = &step.tool {
                ensure!(
                    (1..=64).contains(&t.name.len())
                        && t.name
                            .bytes()
                            .all(|v| v.is_ascii_alphanumeric() || matches!(v, b'-' | b'_'))
                        && !t.description.is_empty()
                        && !t.result.is_empty()
                        && t.delay_ms <= 3600000,
                    "Invalid simulated tool at step {}",
                    i + 1
                );
                schema = t.schema_tokens(c);
            }
            largest = largest.max(input + schema + 3);
            let plain = step
                .next
                .into_iter()
                .chain(step.branches.iter().map(|b| b.next))
                .map(|next| (next, 0));
            let tools = step.tool.iter().map(|t| {
                // IDs are bounded, unescaped ASCII. Reserve the serialized call
                // including its array, plus the extra tool message's template.
                let bytes = json!([t.call(&"x".repeat(256))]).to_string().len();
                let call_tokens = if c.0.is_some() {
                    bytes
                } else {
                    bytes.div_ceil(4)
                };
                (t.next, c.count(&t.result) + call_tokens + 4)
            });
            for (next, extra) in plain.chain(tools) {
                ensure!(
                    next > i + 1 && next <= n,
                    "Workflow links must point to a later step (numbered from 1)"
                );
                sizes[next - 1] = sizes[next - 1].max(input + cap + 4 + extra);
                depth[next - 1] = depth[next - 1].max(depth[i] + 1);
            }
        }
        flow.depth = *depth.iter().max().unwrap();
        Ok((flow, largest))
    }
    pub fn first(&self) -> Prompt {
        Prompt {
            variant: "Agent session".into(),
            messages: vec![message("user", &self.steps[0].prompt)],
            needle: None,
        }
    }
}

/// Collect one bounded, zero-argument function call from JSON or SSE deltas.
/// Never serialize fragment content or dispatch it to an external tool.
#[derive(Default, Debug)]
pub struct ToolCall {
    name: String,
    id: String,
    args: String,
    invalid: bool,
}
impl ToolCall {
    pub fn push(&mut self, v: &Value) {
        let Some(calls) = v.as_array() else {
            self.invalid |= !v.is_null();
            return;
        };
        for call in calls {
            self.invalid |= call.get("index").is_some_and(|n| n.as_u64() != Some(0))
                || call.get("type").is_some_and(|kind| kind != "function")
                || !call["function"].is_object()
                || calls.len() != 1;
            for (dest, value) in [
                (&mut self.name, &call["function"]["name"]),
                (&mut self.id, &call["id"]),
                (&mut self.args, &call["function"]["arguments"]),
            ] {
                self.invalid |= !value.is_null() && !value.is_string();
                if let Some(fragment) = value.as_str() {
                    if dest.len() + fragment.len() > 256 {
                        self.invalid = true;
                    } else {
                        dest.push_str(fragment)
                    }
                }
            }
        }
    }
    pub fn validated(&self, step: &Step) -> Option<Value> {
        let tool = step.tool.as_ref()?;
        let args: Value = serde_json::from_str(&self.args).ok()?;
        if self.invalid
            || self.name != tool.name
            || self.id.is_empty()
            || !self
                .id
                .bytes()
                .all(|b| b.is_ascii_graphic() && !matches!(b, b'"' | b'\\'))
            || args != json!({})
        {
            return None;
        }
        Some(tool.call(&self.id))
    }
}

pub fn outcomes(rows: &[Value]) -> Value {
    let mut last = std::collections::BTreeMap::new();
    let mut simulated = 0;
    for r in rows
        .iter()
        .filter(|r| r["phase"] == "measure" && r["session"].is_number())
    {
        let key = (
            r["group"].as_u64(),
            r["trial"].as_u64(),
            r["session"].as_u64(),
        );
        last.insert(key, r);
        simulated += usize::from(r["simulated_tool"] == true);
    }
    let completed = last
        .values()
        .filter(|r| r["status"] == "ok" && r["next_step"].is_null())
        .count();
    let failed = last.values().filter(|r| r["status"] != "ok").count();
    json!({"started":last.len(),"completed":completed,"failed":failed,"unfinished":last.len()-completed-failed,"simulated_calls":simulated})
}
