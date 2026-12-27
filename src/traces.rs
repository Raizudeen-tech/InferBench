//! Offline trace import. A trace supplies workload data, never a destination.
use crate::output;
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    collections::{BTreeSet, HashMap},
    fs,
    path::PathBuf,
};

const MAX_DATASET: usize = 8_000_000;

#[derive(clap::Args)]
pub struct Args {
    #[arg(long)]
    input: PathBuf,
    #[arg(
        long,
        required_unless_present = "check_only",
        conflicts_with = "check_only"
    )]
    out: Option<PathBuf>,
    /// Validate and summarize locally without writing a plan.
    #[arg(long)]
    check_only: bool,
    #[arg(long, default_value_t = 1.)]
    speed: f64,
    #[command(flatten)]
    options: Options,
}
#[derive(clap::Args, Default)]
struct Options {
    /// Select records carrying this session_id.
    #[arg(long)]
    session: Option<String>,
    /// Generate a binary tree with this many rotating user prefixes for length-only traces.
    #[arg(long)]
    prefix_pool: Option<usize>,
    /// Words per generated prefix block.
    #[arg(long, default_value_t = 64)]
    prefix_block: usize,
    /// Make every Nth synthetic input unique.
    #[arg(long)]
    break_every: Option<usize>,
}

pub fn convert(args: Args) -> Result<()> {
    ensure!(
        fs::metadata(&args.input)?.len() <= 16_000_000,
        "Select a trace excerpt of at most 16 MB"
    );
    let (plan, summary) = prepare(&fs::read_to_string(&args.input)?, args.speed, &args.options)?;
    if let Some(out) = args.out {
        output::prepare(&out)?;
        output::save_quiet(&out, serde_json::to_string_pretty(&plan)?.as_bytes())?;
    }
    println!("{summary}");
    Ok(())
}

struct Turn {
    end: f64,
    history: Vec<Value>,
}
#[derive(Default)]
struct Trace {
    arrivals: Vec<f64>,
    records: String,
    cap: usize,
    context: usize,
    turns: HashMap<String, Turn>,
    seen: BTreeSet<String>,
    synthetic_words: usize,
    reusable: usize,
}

#[cfg(test)]
fn build(source: &str, speed: f64) -> Result<Value> {
    Ok(prepare(source, speed, &Options::default())?.0)
}
fn prepare(source: &str, speed: f64, opt: &Options) -> Result<(Value, Value)> {
    ensure!(
        opt.prefix_pool
            .is_none_or(|n| (1..=10000).contains(&n) && (1..=2_000_000).contains(&opt.prefix_block))
            && opt.break_every != Some(0),
        "Use 1–10000 prefixes, positive block sizes up to 2M and positive break intervals"
    );
    ensure!(
        speed.is_finite() && speed > 0.,
        "Replay speed must be positive and finite"
    );
    let mut lines = source
        .trim_start_matches('\u{feff}')
        .lines()
        .enumerate()
        .filter(|(_, line)| !line.trim().is_empty())
        .peekable();
    let mut t = Trace::default();
    let header = if lines
        .peek()
        .is_some_and(|(_, l)| !l.trim_start().starts_with('{'))
    {
        Some(Burst::header(lines.next().unwrap().1)?)
    } else {
        None
    };
    for (i, line) in lines {
        ensure!(t.arrivals.len() < 10000, "Select up to 10,000 requests");
        let mut v: Value = if let Some(csv) = &header {
            csv.row(line)?
        } else {
            serde_json::from_str(line)
                .map_err(|_| anyhow::anyhow!("Invalid JSON on line {}", i + 1))?
        };
        if let Some(id) = &opt.session
            && !v.get("session_id").is_some_and(|s| {
                s.as_str() == Some(id.as_str()) || (s.is_number() && s.to_string() == *id)
            })
        {
            continue;
        }
        if opt.prefix_pool.is_some() || opt.break_every.is_some() {
            ensure!(
                v.get("input_length").is_some(),
                "Prefix generation requires length-only input"
            );
            let index = t.arrivals.len();
            if opt.break_every.is_some_and(|n| (index + 1) % n == 0) {
                v["hash_ids"] = json!([]);
            } else if let Some(pool) = opt.prefix_pool {
                let user = index % pool;
                let levels = pool.next_power_of_two().trailing_zeros() as usize;
                // A common root, then one block per branch including the user leaf.
                v["hash_ids"] = json!(
                    (0..=levels)
                        .map(|d| (1usize << d) + (user >> (levels - d)))
                        .collect::<Vec<_>>()
                );
                v["block_size"] = json!(opt.prefix_block);
            }
        }
        t.append(v)
            .with_context(|| format!("Trace line {}", i + 1))?;
    }
    let origin = *t.arrivals.first().context("No requests")?;
    for at in &mut t.arrivals {
        *at = (*at - origin) / speed;
        ensure!(
            *at <= 86_400_000.,
            "Arrival beyond 24 hours. Increase speed or shorten the excerpt"
        );
    }
    let window = (t.context + t.cap + 128).max(32768);
    ensure!(window <= 2_000_000, "Trace exceeds maximum context window");
    let summary = json!({"requests":t.arrivals.len(),"span_ms":t.arrivals.last(),"max_output":t.cap,
        "synthetic_words":t.synthetic_words,"reusable_prefix_words":t.reusable,
        "potential_prefix_pct":(t.synthetic_words>0).then(||100.*t.reusable as f64/t.synthetic_words as f64)});
    Ok((
        json!({"name":"Trace replay","provider":"OpenAI compatible","model":"","base_url":"",
        "mode":"unique","load":"rate","levels":[1],"requests":t.arrivals.len(),"warmup":0,
        "max_output":t.cap,"target_output":null,"window":window,"stream":true,"monitor":false,
        "dataset":{"jsonl":t.records},"traffic":{"arrival":"schedule","schedule_ms":t.arrivals}}),
        summary,
    ))
}

fn number(v: &Value) -> Result<f64> {
    v.as_f64()
        .filter(|n| n.is_finite() && *n >= 0.)
        .context("Expected a nonnegative time")
}
fn count(v: &Value) -> Result<usize> {
    let n = v.as_u64().context("Expected an integer token count")?;
    ensure!(
        (1..=2_000_000).contains(&n),
        "Use successful records with positive token counts up to 2M"
    );
    Ok(n as usize)
}
fn ident(v: &Value) -> Result<String> {
    ensure!(
        v.is_u64() || v.as_str().is_some_and(|s| !s.is_empty() && s.len() <= 256),
        "Invalid turn ID"
    );
    Ok(v.to_string())
}

impl Trace {
    fn append(&mut self, v: Value) -> Result<()> {
        let cap = count(
            v.get("max_tokens")
                .or_else(|| v.get("output_length"))
                .unwrap_or(&v["output_tokens"]),
        )?;
        let base = if let Some(ts) = v
            .get("timestamp_ms")
            .or_else(|| v.get("timestamp_start_unix_ms"))
        {
            Some(number(ts)?)
        } else if let Some(ts) = v.get("timestamp") {
            Some(
                number(ts)?
                    * if v.get("chat_id").is_some() {
                        1000.
                    } else {
                        1.
                    },
            )
        } else {
            None
        };
        let mut at = base.unwrap_or_default();
        let mut messages = vec![];
        let synthetic = v.get("input_length").is_some();
        let parent = v
            .get("parent_id")
            .or_else(|| v.get("parent_chat_id"))
            .filter(|id| !id.is_null() && **id != -1);
        if let Some(id) = parent {
            let turn = self
                .turns
                .get(&ident(id)?)
                .context("Parent must precede child")?;
            let earliest = turn.end
                + v.get("think_ms")
                    .map(number)
                    .transpose()?
                    .unwrap_or_default();
            at = base.unwrap_or(earliest);
            ensure!(
                at >= earliest,
                "Child scheduled before recorded parent completion and think time"
            );
            if !synthetic {
                ensure!(
                    turn.history
                        .last()
                        .is_some_and(|m| m["role"] == "assistant"),
                    "Parent needs a recorded answer or tool_calls"
                );
                messages = turn.history.clone();
            }
        } else {
            ensure!(
                base.is_some() && v.get("think_ms").is_none(),
                "Root turns need an arrival timestamp and no think_ms"
            );
        }
        ensure!(
            at.is_finite() && self.arrivals.last().is_none_or(|last| at >= *last),
            "Put requests in nondecreasing arrival order"
        );
        let fields = if synthetic {
            ensure!(
                v.get("prompt").is_none() && v.get("messages").is_none(),
                "Choose token lengths or recorded messages"
            );
            let n = count(&v["input_length"])?;
            ensure!(
                self.records.len() + n * 4 <= MAX_DATASET,
                "Expanded records exceed 8 MB. Select a smaller excerpt"
            );
            let input = synthesize(n, &v, self.arrivals.len())?;
            // A longest previously seen prefix must occur in a lexical neighbor.
            let prefix = self
                .seen
                .range::<String, _>(..&input)
                .next_back()
                .into_iter()
                .chain(self.seen.range::<String, _>(&input..).next())
                .map(|s| {
                    s.bytes()
                        .zip(input.bytes())
                        .take_while(|(a, b)| a == b)
                        .count()
                        / 4
                })
                .max()
                .unwrap_or(0);
            self.synthetic_words += n;
            self.reusable += prefix;
            self.seen.insert(input.clone());
            vec![json!({"role":"user","content":input})]
        } else if let Some(items) = v.get("messages") {
            ensure!(v.get("prompt").is_none(), "Choose prompt or messages");
            items
                .as_array()
                .filter(|items| !items.is_empty())
                .context("Expected a nonempty messages array")?
                .clone()
        } else {
            let text = v["prompt"]
                .as_str()
                .filter(|s| !s.is_empty())
                .context("Missing prompt, messages or input_length")?;
            vec![json!({"role":"user","content":text})]
        };
        for m in fields {
            ensure!(
                matches!(
                    m["role"].as_str(),
                    Some("user" | "assistant" | "system" | "developer" | "tool")
                ) && (m["content"].is_string() || m["tool_calls"].is_array()),
                "Invalid recorded message"
            );
            messages.push(m);
        }
        ensure!(
            messages.len() <= 256,
            "Too many messages in session history"
        );
        let size = messages
            .iter()
            .map(|m| {
                m["content"]
                    .as_str()
                    .unwrap_or_default()
                    .chars()
                    .count()
                    .div_ceil(4)
                    + 4
            })
            .sum::<usize>();
        self.context = self.context.max(size + 3);
        self.cap = self.cap.max(cap);
        let mut row = json!({"messages":messages,"max_tokens":cap});
        if let Some(tools) = v.get("tools") {
            ensure!(tools.is_array(), "Expected an array of tools");
            row["tools"] = tools.clone();
        }
        let line = serde_json::to_string(&row)?;
        ensure!(
            self.records.len() + line.len() + 1 <= MAX_DATASET,
            "Expanded records exceed 8 MB. Select a smaller excerpt"
        );
        if let Some(id) = v.get("id").or_else(|| v.get("chat_id")) {
            let id = ident(id)?;
            ensure!(!self.turns.contains_key(&id), "Duplicate turn ID");
            let end = at
                + v.get("duration_ms")
                    .map(number)
                    .transpose()?
                    .unwrap_or_default();
            if let Some(calls) = v.get("tool_calls") {
                ensure!(
                    calls.as_array().is_some_and(|a| !a.is_empty()),
                    "Expected recorded tool calls"
                );
                messages.push(
                    json!({"role":"assistant","content":v["answer"].as_str(),"tool_calls":calls}),
                );
            } else if let Some(answer) = v.get("answer") {
                messages.push(json!({"role":"assistant","content":answer.as_str().context("Invalid answer")?}));
            }
            self.turns.insert(
                id,
                Turn {
                    history: messages,
                    end,
                },
            );
        }
        self.records.push_str(&line);
        self.records.push('\n');
        self.arrivals.push(at);
        Ok(())
    }
}

/// Each synthetic word occupies four bytes. Shared prefix IDs select the same
/// word blocks independently of request order. No external tokenizer is loaded.
fn synthesize(n: usize, v: &Value, index: usize) -> Result<String> {
    const WORDS: [&str; 16] = [
        " sun", " map", " red", " one", " cup", " day", " sea", " sky", " way", " two", " key",
        " air", " top", " box", " pen", " car",
    ];
    let hashes = v
        .get("hash_ids")
        .map(|a| a.as_array().context("Invalid hash_ids"))
        .transpose()?;
    let block = match v.get("block_size") {
        Some(b) => count(b)?,
        None if v.get("chat_id").is_some() => 16,
        None => 512,
    };
    let mut s = String::with_capacity(n * 4);
    for b in 0..n.div_ceil(block) {
        let mut seed = if let Some(hash) = hashes.and_then(|ids| ids.get(b)) {
            hash.as_u64()
                .context("Expected an unsigned prefix block ID")?
        } else {
            (1_u64 << 63) ^ ((index as u64) << 32) ^ b as u64
        };
        for _ in 0..block.min(n - b * block) {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
            s.push_str(WORDS[(seed >> 60) as usize]);
        }
    }
    Ok(s)
}

// BurstGPT's public CSV columns are simple scalars. Reject malformed quoted
// and multiline rows rather than silently shifting token/time columns.
struct Burst {
    ts: usize,
    input: usize,
    output: usize,
    width: usize,
}
fn columns(line: &str) -> Result<Vec<&str>> {
    line.split(',')
        .map(|field| {
            let s = field.trim();
            let s = s
                .strip_prefix('"')
                .and_then(|v| v.strip_suffix('"'))
                .unwrap_or(s);
            ensure!(!s.contains('"'), "Unsupported quoted CSV field");
            Ok(s)
        })
        .collect()
}
impl Burst {
    fn header(line: &str) -> Result<Self> {
        let fields = columns(line)?;
        let idx = |k: &str| {
            fields
                .iter()
                .position(|key| key.eq_ignore_ascii_case(k))
                .context("Expected BurstGPT columns Timestamp, Request tokens and Response tokens")
        };
        Ok(Self {
            ts: idx("Timestamp")?,
            input: idx("Request tokens")?,
            output: idx("Response tokens")?,
            width: fields.len(),
        })
    }
    fn row(&self, line: &str) -> Result<Value> {
        let fields = columns(line)?;
        ensure!(fields.len() == self.width, "Unexpected column count");
        Ok(json!({"timestamp_ms":fields[self.ts].parse::<f64>()?*1000.,
            "input_length":fields[self.input].parse::<u64>()?,"output_length":fields[self.output].parse::<u64>()?}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn mooncake_prefixes_and_offsets() {
        let s = r#"{"timestamp":10,"input_length":1024,"output_length":31,"hash_ids":[9,1]}
{"timestamp":30,"input_length":1024,"output_length":44,"hash_ids":[9,2]}"#;
        let p = build(s, 2.).unwrap();
        assert_eq!(p["traffic"]["schedule_ms"], json!([0., 10.]));
        let rows: Vec<Value> = p["dataset"]["jsonl"]
            .as_str()
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        let a = rows[0]["messages"][0]["content"].as_str().unwrap();
        let b = rows[1]["messages"][0]["content"].as_str().unwrap();
        assert_eq!(&a[..2048], &b[..2048]);
        assert_ne!(a, b);
        assert_eq!(p["max_output"], 44);
        let mut plan: crate::plan::Plan = serde_json::from_value(p).unwrap();
        plan.base_url = "http://127.0.0.1:8000/v1".into();
        plan.model = "fixture".into();
        assert_eq!(
            crate::engine::prepare(std::path::Path::new("."), &mut plan)
                .unwrap()
                .0["attempts"],
            2
        );
    }
    #[test]
    fn session_branches_and_order() {
        let trace = r#"{"id":"a","timestamp_ms":3,"duration_ms":10,"prompt":"fixture","answer":"response","max_tokens":10}
{"id":"b","parent_id":"a","think_ms":5,"prompt":"followup","max_tokens":10}
{"id":"c","parent_id":"a","think_ms":8,"prompt":"another","max_tokens":10}"#;
        let p = build(trace, 1.).unwrap();
        assert_eq!(p["traffic"]["schedule_ms"], json!([0., 15., 18.]));
        let row: Value = serde_json::from_str(
            p["dataset"]["jsonl"]
                .as_str()
                .unwrap()
                .lines()
                .last()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(row["messages"].as_array().unwrap().len(), 3);
        assert_eq!(row["messages"][1]["content"], "response");
        assert!(build(&trace.replace("parent_id\":\"a", "parent_id\":\"z"), 1.).is_err());
        assert!(build(&trace.replace("\"think_ms\":5", "\"timestamp_ms\":4"), 1.).is_err());
    }
    #[test]
    fn burst_timestamps_and_caps() {
        let s = "Timestamp,Model,Request tokens,Response tokens\n8,ignored,10,5\n8.5,ignored,20,3";
        let plan = build(s, 1.).unwrap();
        assert_eq!(plan["traffic"]["schedule_ms"], json!([0., 500.]));
        assert_eq!(plan["max_output"], 5);
        assert!(build(s, 0.).is_err());
        assert!(build(&s.replace("10,5", "10,0"), 1.).is_err());
    }
}
