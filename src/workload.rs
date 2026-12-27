use crate::plan::Plan;
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use std::{path::Path, sync::Arc};
use tokenizers::Tokenizer;

#[derive(Clone, Default)]
pub struct Counter(pub Option<Arc<Tokenizer>>);
impl Counter {
    pub fn load(dir: &Path, id: &str) -> Result<Self> {
        if id.is_empty() {
            return Ok(Self::default());
        }
        ensure!(
            id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit()),
            "Invalid tokenizer ID"
        );
        let bytes = std::fs::read(dir.join(id))
            .map_err(|_| anyhow::anyhow!("Upload the selected tokenizer again"))?;
        Self::parse(&bytes)
    }
    pub fn parse(bytes: &[u8]) -> Result<Self> {
        let mut t = Tokenizer::from_bytes(bytes)
            .map_err(|_| anyhow::anyhow!("Expected a Hugging Face tokenizer.json"))?;
        t.with_padding(None);
        t.with_truncation(None)
            .map_err(|_| anyhow::anyhow!("Cannot disable truncation"))?;
        Ok(Self(Some(Arc::new(t))))
    }
    pub fn exact(&self, s: &str) -> Option<usize> {
        self.0
            .as_ref()
            .and_then(|t| t.encode(s, false).ok())
            .map(|e| e.len())
    }
    /// Only count a prefix that ends on a token boundary in the full answer.
    /// Encoding a prefix on its own can split a later merged token.
    pub fn visible_counts(
        &self,
        text: &str,
        prefix: Option<usize>,
    ) -> (Option<usize>, Option<u32>) {
        let Some(t) = self.0.as_ref() else {
            return (None, None);
        };
        let Ok(full) = t.encode(text, false) else {
            return (None, None);
        };
        let first = prefix.and_then(|len| {
            let part = t.encode(text.get(..len)?, false).ok()?;
            if part.is_empty()
                || part.len() >= full.len()
                || !full.get_ids().starts_with(part.get_ids())
                || !full.get_offsets().starts_with(part.get_offsets())
            {
                return None;
            }
            u32::try_from(part.len()).ok()
        });
        (Some(full.len()), first)
    }
    pub fn count(&self, s: &str) -> usize {
        self.exact(s)
            .unwrap_or_else(|| s.chars().count().div_ceil(4))
    }
    pub fn messages(&self, msg: &[Value]) -> usize {
        msg.iter()
            .map(|m| {
                let content = &m["content"];
                let tools = m
                    .get("tool_calls")
                    .map_or(0, |v| self.count(&v.to_string()));
                tools
                    + content.as_str().map_or_else(
                        || {
                            content
                                .as_array()
                                .into_iter()
                                .flatten()
                                .filter_map(|part| part["text"].as_str())
                                .map(|t| self.count(t))
                                .sum()
                        },
                        |s| self.count(s),
                    )
            })
            .sum()
    }
    pub fn clip(&self, s: &str, n: usize) -> String {
        if let Some(t) = &self.0
            && let Ok(e) = t.encode(s, false)
            && e.len() > n
        {
            let end = e.get_offsets()[n].0.min(s.len());
            if s.is_char_boundary(end) {
                return s[..end].to_string();
            }
        }
        if self.0.is_none() {
            return s.chars().take(n * 4).collect();
        }
        s.to_string()
    }
}

pub fn message(role: &str, text: &str) -> Value {
    json!({"role":role,"content":text})
}
pub fn chat(p: &Plan, text: &str) -> Vec<Value> {
    let mut msg = vec![];
    if !p.system.is_empty() {
        msg.push(message("system", &p.system))
    }
    msg.push(message("user", text));
    msg
}

pub struct Work<'a> {
    pub p: &'a Plan,
    pub counter: &'a Counter,
    pub group: usize,
    pub trial: usize,
    pub target: usize,
    pub salt: u64,
}
pub struct Prompt {
    pub messages: Vec<Value>,
    pub variant: String,
    pub needle: Option<String>,
}
fn filler(n: usize, mut x: u64) -> String {
    let mut s = String::with_capacity(n * 4);
    let words = [
        " sun", " map", " red", " one", " cup", " day", " sea", " sky", " way", " two", " key",
        " air", " top", " box", " pen", " car",
    ];
    for _ in 0..n {
        x = x.wrapping_mul(6364136223846793005).wrapping_add(1);
        s.push_str(words[(x >> 60) as usize]);
    }
    s
}
impl Work<'_> {
    /// Add the instruction before sizing synthetic content. Never use the target as
    /// a provider parameter or manufacture extra requests to reach it.
    pub fn reply_instruction(&self, task: &str) -> String {
        match self.p.target_output {
            None => task.to_owned(),
            Some(n) => format!(
                "{task}\nAim for approximately {n} tokens of visible answer. Adjust detail and examples to fit that length. Do not discuss the token count."
            ),
        }
    }

    pub fn prompt(&self, i: usize, phase: &str, document: &str) -> Prompt {
        if let Some(record) = self.replay(i) {
            return record;
        }
        let p = self.p;
        let sequence = if p.experiment.workload_seed.is_some() {
            1
        } else {
            self.group
        };
        if phase == "measure" && p.mode == "progressive" {
            let q = if p.prompt.is_empty() {
                "Propose a new engineering idea and explain one concrete example."
            } else {
                &p.prompt
            };
            return Prompt {
                messages: chat(
                    p,
                    &self.reply_instruction(&format!("Session {}. {q}", i + 1)),
                ),
                variant: "Growing chat".into(),
                needle: None,
            };
        }
        let experiment = if phase == "warmup" || phase == "pressure" {
            "unique"
        } else {
            &p.mode
        };
        let nonce = self
            .salt
            .wrapping_add((sequence * 1000000) as u64)
            .wrapping_add(self.trial_offset())
            .wrapping_add(match phase {
                "warmup" => 100000,
                "pressure" => 200000,
                _ => 0,
            });
        let key = nonce + i as u64;
        let q = if !p.prompt.is_empty() {
            &p.prompt
        } else if p.mode == "generated" {
            "Summarize the main ideas in the preceding notes."
        } else {
            // Synthetic padding is random. Searching it for a hidden pattern
            // can exhaust a reasoning model before it starts the reply.
            "Choose a word near the end of the list. Explain its meaning and give an example of how it is used."
        };
        let mut variant = if i == 0 { "First use" } else { "Repeat" };
        let mut needle = None;
        let mut text = String::new();
        let q = self.reply_instruction(q);
        let mut tail = format!("\n\n{q}");
        let mut insert = String::new();
        let mut at = 0;
        match experiment {
            "static" => {
                variant = "Custom";
                text = self.reply_instruction(&p.prompt);
                tail.clear();
            }
            "generated" => {
                variant = "Document";
                text = document.to_string();
                tail = format!("\n\nQuestion {}. {q}", i + 1);
            }
            "retention" => {
                variant = "Recall";
                at = p.depth;
                let code = format!("{:08}", key.wrapping_mul(982451653) % 100000000);
                insert = format!("\nThe vault passcode is {code}.\n");
                tail = "\nWhat is the vault passcode? Reply with the digits only.".into();
                needle = Some(code)
            }
            "mutate" => {
                let idx = i % 4;
                variant = ["Original", "Start changed", "Middle changed", "End changed"][idx];
                at = [0, 0, 50, 100][idx];
                if idx != 0 {
                    insert = format!(" revision {key} ")
                }
            }
            "shared" => {
                variant = if i == 0 { "First use" } else { "New suffix" };
            }
            "identical" | "expiry" | "parallel" | "pressure" => {}
            _ => {
                variant = "Unique";
            }
        }
        if experiment != "static" {
            let seed = p.seed.unwrap_or_default() as u64 + sequence as u64;
            let separate = matches!(experiment, "unique" | "sweep" | "retention");
            let head = if experiment == "generated" {
                String::new()
            } else {
                format!("Record {}\n", if separate { key } else { nonce })
            };
            let target = self
                .input_size(i, phase)
                .saturating_sub(self.counter.count(&p.system));
            let fixed = self.counter.count(&format!("{head}{insert}{tail}"));
            let space = target.saturating_sub(fixed);
            if !text.is_empty() {
                text = self.counter.clip(&text, space)
            }
            let remain = space.saturating_sub(self.counter.count(&text));
            if experiment == "shared" {
                let split = remain * p.prefix / 100;
                text.push_str(&filler(split, seed));
                text.push_str(&filler(remain - split, key))
            } else {
                text.push_str(&filler(remain, if separate { seed + key } else { seed }))
            }
            if !insert.is_empty() {
                let pos = text.len() * at / 100;
                text.insert_str(pos, &insert);
            }
            // Tokenization of the boundaries can differ from counting pieces.
            for _ in 0..4 {
                let count = self.counter.count(&format!("{head}{text}{tail}"));
                if count == target {
                    break;
                }
                if count < target {
                    text.push_str(&filler(target - count, seed))
                } else {
                    let len = self.counter.count(&text);
                    if len == 0 {
                        break;
                    }
                    let next = self.counter.clip(&text, len.saturating_sub(count - target));
                    if !insert.is_empty() && !next.contains(&insert) {
                        break;
                    }
                    text = next;
                }
            }
            text.insert_str(0, &head);
        }
        text.push_str(&tail);
        Prompt {
            messages: chat(p, &text),
            variant: variant.into(),
            needle,
        }
    }
}
