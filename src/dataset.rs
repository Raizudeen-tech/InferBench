//! Local records are parsed before dispatch. Only their digest and settings survive export.
use crate::{
    plan::Plan,
    workload::{Counter, Prompt, Work, message},
};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
pub struct WorkloadSpec {
    pub jsonl: String,
    pub quality: bool,
    pub workflow: String,
    #[serde(skip)]
    pub flow: Option<crate::sessions::Flow>,
    pub hash: String,
    pub shuffle: bool,
    pub wrap: bool,
    pub mix: Vec<SizePair>,
    #[serde(skip)]
    records: Vec<Record>,
}
impl WorkloadSpec {
    pub fn active(&self) -> bool {
        !self.jsonl.is_empty() || !self.mix.is_empty() || !self.workflow.is_empty()
    }
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SizePair {
    input: usize,
    output: usize,
    weight: f64,
}
#[derive(Clone)]
struct Record {
    messages: Vec<Value>,
    expected: Option<String>,
    grading: String,
    cap: Option<usize>,
    extra: Value,
}
fn splitmix(mut x: u64) -> u64 {
    x = x.wrapping_add(0x9e3779b97f4a7c15);
    x = (x ^ (x >> 30)).wrapping_mul(0xbf58476d1ce4e5b9);
    x = (x ^ (x >> 27)).wrapping_mul(0x94d049bb133111eb);
    x ^ (x >> 31)
}
fn answer(v: &Value) -> Option<String> {
    v.as_str()
        .map(str::to_owned)
        .or_else(|| v.as_i64().map(|i| i.to_string()))
}
// Keep imported media local to the supplied request. Never introduce remote
// references or paths for the server to retrieve.
fn valid_content(m: &Value, p: &Plan) -> bool {
    if m["content"].is_string() || (m["content"].is_null() && m["tool_calls"].is_array()) {
        return true;
    }
    if p.provider != "OpenAI compatible" {
        return false;
    }
    let encoded = |data: &str| {
        !data.is_empty()
            && data.len().is_multiple_of(4)
            && data
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'='))
    };
    m["content"].as_array().is_some_and(|parts| {
        !parts.is_empty()
            && parts.iter().all(|part| match part["type"].as_str() {
                Some("text") => part["text"].is_string(),
                Some("image_url") => part["image_url"]["url"]
                    .as_str()
                    .and_then(|v| v.split_once(','))
                    .is_some_and(|(kind, data)| {
                        matches!(
                            kind,
                            "data:image/png;base64"
                                | "data:image/jpeg;base64"
                                | "data:image/webp;base64"
                        ) && encoded(data)
                    }),
                Some("input_audio") => {
                    matches!(part["input_audio"]["format"].as_str(), Some("wav" | "mp3"))
                        && part["input_audio"]["data"].as_str().is_some_and(encoded)
                }
                _ => false,
            })
    })
}
fn parse(mut v: Value, p: &Plan) -> Result<Record> {
    let obj = v.as_object_mut().context("Expected an object")?;
    if p.dataset.quality {
        ensure!(
            obj.get("grading").is_none_or(Value::is_string),
            "Expected a grading method name"
        );
        ensure!(
            !(obj.contains_key("expected") && obj.contains_key("answer")),
            "Choose one reference field"
        );
    }
    let mut expected = answer(&obj.remove("expected").unwrap_or_default());
    let mut grading = obj
        .remove("grading")
        .and_then(|v| answer(&v))
        .unwrap_or_else(|| "exact".into());
    let mut messages = Vec::new();
    if let Some(m) = obj.remove("messages") {
        messages = m.as_array().context("Expected a messages array")?.clone();
    } else if let Some(conv) = obj.remove("conversations") {
        for turn in conv.as_array().context("Expected ShareGPT conversations")? {
            let role = match turn["from"].as_str() {
                Some("human") => "user",
                Some("gpt") => "assistant",
                Some("system") => "system",
                _ => anyhow::bail!("Unknown conversation role"),
            };
            messages.push(message(
                role,
                turn["value"].as_str().context("Missing turn text")?,
            ));
        }
        if messages.last().is_some_and(|m| m["role"] == "assistant") {
            messages.pop();
        }
    } else {
        let mut prompt = ["prompt", "question", "problem", "instruction"]
            .iter()
            .find_map(|&k| obj.remove(k).and_then(|v| v.as_str().map(str::to_string)))
            .context("Expected prompt, messages, problem or question")?;
        if let Some(input) = obj.remove("input").and_then(|v| answer(&v)) {
            prompt.push_str(&format!("\n{input}"));
        }
        if let Some(choices) = obj.remove("choices") {
            let choices = choices
                .as_array()
                .filter(|c| c.len() == 4)
                .context("MMLU requires four choices")?;
            for (label, c) in "ABCD".chars().zip(choices) {
                prompt.push_str(&format!(
                    "\n{label}. {}",
                    c.as_str().context("Expected a text choice")?
                ));
            }
            prompt.push_str("\nAnswer with the letter only.");
            grading = "mmlu".into();
        }
        if let Some(a) = obj.remove("answer") {
            expected = if grading == "mmlu" && a.is_u64() {
                Some(
                    "ABCD"
                        .chars()
                        .nth(a.as_u64().unwrap() as usize)
                        .context("Invalid answer index")?
                        .to_string(),
                )
            } else {
                answer(&a)
            };
        }
        messages.push(message("user", &prompt));
    }
    ensure!(
        !messages.is_empty()
            && messages.len() <= 256
            && messages.iter().all(|m| matches!(
                m["role"].as_str(),
                Some("system" | "developer" | "assistant" | "tool" | "user")
            ) && valid_content(m, p)),
        "Invalid message history"
    );
    ensure!(
        matches!(
            grading.as_str(),
            "exact" | "contains" | "json" | "mmlu" | "aime"
        ) && expected.as_ref().is_none_or(|v| !v.trim().is_empty()),
        "Invalid grading or expected answer"
    );
    if p.dataset.quality {
        let reference = expected
            .as_deref()
            .context("Missing expected answer")?
            .trim();
        ensure!(
            match grading.as_str() {
                "mmlu" => matches!(
                    reference.to_ascii_uppercase().as_str(),
                    "A" | "B" | "C" | "D"
                ),
                "aime" => reference.parse::<u16>().is_ok_and(|n| n <= 999),
                "json" => serde_json::from_str::<Value>(reference).is_ok(),
                _ => true,
            },
            "Invalid reference for {grading} grading"
        );
    }
    if let Some(model) = obj.remove("model") {
        ensure!(
            model == p.model,
            "Replay model differs from the selected model"
        );
    }
    if let Some(stream) = obj.remove("stream") {
        ensure!(
            stream == p.stream,
            "Replay stream setting differs from plan"
        );
    }
    let mut cap = None;
    for field in ["max_tokens", "max_completion_tokens"] {
        if let Some(v) = obj.remove(field) {
            let n = v.as_u64().context("Invalid output cap")? as usize;
            ensure!(
                cap.is_none() && n > 0 && n <= p.max_output.unwrap_or(p.window),
                "Check replay cap against the plan limit"
            );
            cap = Some(n);
        }
    }
    let mut extra = json!({});
    for (k, v) in obj.iter() {
        match k.as_str() {
            "temperature"
            | "top_p"
            | "stop"
            | "seed"
            | "presence_penalty"
            | "frequency_penalty"
            | "tools"
            | "tool_choice"
            | "response_format"
            | "reasoning_effort"
            | "chat_template_kwargs"
            | "logprobs"
            | "top_logprobs" => {
                ensure!(!p.ollama(), "OpenAI-only replay options");
                extra[k] = v.clone();
            }
            "stream_options" => ensure!(
                *v == json!({"include_usage":p.usage}),
                "Check replay stream options"
            ),
            "id" | "output" | "solution" | "subject" | "metadata" | "category" | "source" => {}
            _ => anyhow::bail!(
                "Unsupported record field. Only chat payloads and dataset records are accepted"
            ),
        }
    }
    Ok(Record {
        messages,
        expected,
        grading,
        cap,
        extra,
    })
}
pub fn prepare(p: &mut Plan, c: &Counter) -> Result<()> {
    p.dataset.flow = None;
    p.dataset.records.clear();
    p.dataset.hash.clear();
    if p.dataset.quality {
        ensure!(
            !p.dataset.jsonl.trim().is_empty()
                && p.dataset.workflow.is_empty()
                && p.dataset.mix.is_empty()
                && !p.dataset.wrap
                && !p.dataset.shuffle
                && p.levels.len() == 1
                && p.load == "concurrency"
                && p.warmup == 0
                && p.retries == 0
                && p.experiment.trials == 1
                && p.experiment.hold_trials == 0
                && p.experiment.search == "grid"
                && p.traffic.cancel_fraction == 0.
                && !matches!(p.provider.as_str(), "Embeddings" | "Rerank"),
            "Quality evaluation needs ordered labeled JSONL, one fixed concurrency level, no retries, warm-up or simulated cancellations"
        );
    }
    if !p.dataset.active() {
        return Ok(());
    }
    ensure!(
        p.mode == "unique"
            && p.lengths.len() == 1
            && p.prompt.is_empty()
            && p.system.is_empty()
            && p.target_output.is_none(),
        "Replay and mixed sizes require Unique, one input length, no custom text or visible length target"
    );
    ensure!(p.dataset.jsonl.len() <= 8_000_000, "Dataset exceeds 8 MB");
    if !p.dataset.workflow.is_empty() {
        let (flow, largest) = crate::sessions::Flow::parse(p, c)?;
        p.dataset.hash = format!("{:x}", Sha256::digest(p.dataset.workflow.as_bytes()));
        p.dataset.flow = Some(flow);
        p.lengths = vec![largest];
        return Ok(());
    }
    let mut largest = 0;
    if !p.dataset.mix.is_empty() {
        ensure!(
            p.dataset.jsonl.is_empty() && p.dataset.mix.len() <= 256,
            "Choose either JSONL or up to 256 size pairs"
        );
        for pair in &p.dataset.mix {
            ensure!(
                pair.input > 0
                    && pair.input <= 2_000_000
                    && pair.output > 0
                    && pair.output <= p.max_output.unwrap_or(p.window)
                    && pair.weight > 0.
                    && pair.weight <= 1e9,
                "Check input size, weight and output cap"
            );
            largest = largest.max(pair.input);
        }
        p.dataset.hash = format!("{:x}", Sha256::digest(serde_json::to_vec(&p.dataset.mix)?));
    } else {
        p.dataset.hash = format!("{:x}", Sha256::digest(p.dataset.jsonl.as_bytes()));
        let mut records = vec![];
        for (i, line) in p.dataset.jsonl.lines().enumerate() {
            if line.trim().is_empty() {
                continue;
            }
            ensure!(records.len() < 50_000, "Use up to 50,000 dataset records");
            let record = parse(
                serde_json::from_str(line)
                    .map_err(|_| anyhow::anyhow!("Invalid JSON on line {}", i + 1))?,
                p,
            )
            .map_err(|e| anyhow::anyhow!("Dataset line {}: {e}", i + 1))?;
            let size = c.messages(&record.messages);
            ensure!(
                size > 0
                    && size
                        + 4 * record.messages.len()
                        + 3
                        + record.cap.unwrap_or_else(|| p.output_space())
                        <= p.window,
                "Dataset line {} is empty or exceeds the context window",
                i + 1
            );
            largest = largest.max(size);
            records.push(record);
        }
        ensure!(
            !records.is_empty() && (p.dataset.wrap || records.len() >= p.requests.max(p.warmup)),
            "Supply enough records for each phase or allow wrapping"
        );
        if p.dataset.quality {
            ensure!(
                records.len() == p.requests,
                "Quality evaluation needs one request per record"
            );
        }
        if p.dataset.shuffle {
            let seed = p.experiment.workload_seed.unwrap_or(42);
            for i in (1..records.len()).rev() {
                records.swap(i, splitmix(seed.wrapping_add(i as u64)) as usize % (i + 1));
            }
        }
        p.dataset.records = records;
    }
    p.lengths = vec![largest];
    Ok(())
}
impl Work<'_> {
    pub fn trial_offset(&self) -> u64 {
        if self.p.experiment.vary_seed {
            (self.trial - 1) as u64 * 100_000_000
        } else {
            0
        }
    }
    fn record(&self, i: usize) -> Option<&Record> {
        let records = &self.p.dataset.records;
        if records.is_empty() {
            return None;
        }
        records.get((i + self.trial_offset() as usize) % records.len())
    }
    fn pair(&self, i: usize, phase: &str) -> Option<&SizePair> {
        let mix = &self.p.dataset.mix;
        if mix.is_empty() {
            return None;
        }
        let sum = mix.iter().map(|v| v.weight).sum::<f64>();
        let key = self.p.experiment.workload_seed.unwrap_or(42).wrapping_add(
            self.trial_offset() + i as u64 + if phase == "warmup" { 100000 } else { 0 },
        );
        let mut draw = (splitmix(key) as f64 / u64::MAX as f64) * sum;
        for pair in mix {
            draw -= pair.weight;
            if draw <= 0. {
                return Some(pair);
            }
        }
        mix.last()
    }
    pub fn replay(&self, i: usize) -> Option<Prompt> {
        if let Some(flow) = &self.p.dataset.flow {
            return Some(flow.first());
        }
        self.record(i).map(|r| Prompt {
            messages: r.messages.clone(),
            variant: "Replay".into(),
            needle: None,
        })
    }
    pub fn input_size(&self, i: usize, phase: &str) -> usize {
        self.pair(i, phase).map(|v| v.input).unwrap_or(self.target)
    }
    pub fn cap(&self, i: usize, phase: &str) -> Option<usize> {
        self.record(i)
            .and_then(|r| r.cap)
            .or_else(|| self.pair(i, phase).map(|v| v.output))
            .or(self.p.max_output)
    }
    pub fn body(&self, i: usize, _phase: &str, messages: &[Value], out: Option<usize>) -> Value {
        let mut body = self.p.body(messages, out);
        if let Some(r) = self.record(i) {
            body.as_object_mut()
                .unwrap()
                .extend(r.extra.as_object().unwrap().clone());
        }
        body
    }
    pub fn grade(&self, i: usize, phase: &str, text: &str, ok: bool, row: &mut Value) {
        if let Some(pair) = self.pair(i, phase) {
            row["sampled_input"] = json!(pair.input);
        }
        if phase != "measure" {
            return;
        }
        if let Some(r) = self.record(i)
            && let Some(answer) = &r.expected
        {
            let value = grade(&r.grading, text, answer);
            row["grader"] = json!(r.grading);
            row["grade"] = json!(if !ok {
                "error"
            } else {
                match value {
                    Some(true) => "correct",
                    Some(false) => "incorrect",
                    None => "unparsed",
                }
            });
            row["accuracy"] = json!(ok && value == Some(true));
        }
    }
}
fn grade(kind: &str, text: &str, answer: &str) -> Option<bool> {
    if kind == "exact" {
        return Some(text.trim() == answer.trim());
    }
    if kind == "contains" {
        return Some(text.to_lowercase().contains(&answer.trim().to_lowercase()));
    }
    if kind == "json" {
        return Some(
            serde_json::from_str::<Value>(text).ok()?
                == serde_json::from_str::<Value>(answer).ok()?,
        );
    }
    let text = text.trim().trim_end_matches('.');
    match kind {
        "mmlu" => {
            let letter = text.trim_matches(['(', ')']).to_uppercase();
            if matches!(letter.as_str(), "A" | "B" | "C" | "D") {
                Some(letter == answer.trim().to_uppercase())
            } else {
                None
            }
        }
        "aime" => {
            let n = text
                .strip_prefix("\\boxed{")
                .and_then(|s| s.strip_suffix('}'))
                .unwrap_or(text);
            Some(n.parse::<u16>().ok()? == answer.trim().parse::<u16>().ok()?)
        }
        _ => None,
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn records_are_private_and_capped() {
        let mut p = Plan::default();
        p.max_output = Some(32);
        p.requests = 1;
        p.dataset.jsonl = r#"{"prompt":"private exam","expected":"secret","max_tokens":17}"#.into();
        prepare(&mut p, &Counter::default()).unwrap();
        assert_eq!(p.dataset.records[0].cap, Some(17));
        assert!(
            !serde_json::to_string(&p.public())
                .unwrap()
                .contains("private exam")
        );
        assert_eq!(p.dataset.hash.len(), 64);
        p.dataset.jsonl = r#"{"prompt":"x","max_tokens":33}"#.into();
        assert!(prepare(&mut p, &Counter::default()).is_err());
        assert_eq!(grade("mmlu", "(A)", "a"), Some(true));
        assert_eq!(grade("aime", "\\boxed{005}", "5"), Some(true));
        assert_eq!(grade("mmlu", "maybe", "A"), None);
    }
}
