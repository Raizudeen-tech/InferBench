use crate::{
    metrics::Request,
    plan::Plan,
    runner,
    workload::{Counter, Prompt, Work, chat, message},
};
use futures_util::{StreamExt, stream};
use reqwest::{Client, Url};
use serde_json::{Value, json};
use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::time::sleep;

pub struct Live {
    pub state: &'static str,
    pub detail: String,
    pub active: usize,
    pub rows: Vec<Value>,
    pub samples: Vec<Value>,
    pub tokens: u64,
    pub spend: f64,
    pub elapsed: f64,
    next: f64,
    slot: usize,
}
pub struct Job {
    pub id: u64,
    pub p: Plan,
    pub preview: Value,
    pub live: Mutex<Live>,
    pub origin: Instant,
    pub counter: Counter,
    client: Client,
    url: Url,
}
impl Job {
    pub fn new(id: u64, p: Plan, preview: Value, counter: Counter) -> anyhow::Result<Self> {
        Ok(Self {
            id,
            client: p.client()?,
            url: p.url()?,
            p,
            preview,
            counter,
            origin: Instant::now(),
            live: Mutex::new(Live {
                state: "running",
                detail: "Starting".into(),
                active: 0,
                rows: vec![],
                samples: vec![],
                tokens: 0,
                spend: 0.,
                elapsed: 0.,
                next: 0.,
                slot: 0,
            }),
        })
    }
    pub fn time(&self) -> f64 {
        self.origin.elapsed().as_secs_f64()
    }
    pub fn snapshot(&self, offset: usize, sample: usize, full: bool) -> Value {
        let l = self.live.lock().unwrap();
        let elapsed = if l.elapsed > 0. {
            l.elapsed
        } else {
            self.time()
        };
        let mut j = json!({"id":self.id,"schema_version":2,"state":l.state,"detail":l.detail,"active":l.active,"elapsed":elapsed,
            "tokens":l.tokens,"spend":l.spend,"hourly":if self.p.prices.enabled{self.p.prices.hourly*elapsed/3600.}else{0.},
            "offset":offset,"sample":sample,"rows":l.rows.get(offset..).unwrap_or_default(),"samples":l.samples.get(sample..).unwrap_or_default()});
        if full {
            j["plan"] = json!(self.p.public());
            j["preview"] = self.preview.clone()
        }
        j
    }
    pub fn halted(&self) -> bool {
        !matches!(self.live.lock().unwrap().state, "running" | "paused")
    }
    fn halt(&self, why: String) {
        let mut l = self.live.lock().unwrap();
        if matches!(l.state, "running" | "paused") {
            l.state = "ending";
            l.detail = why;
        }
    }
    async fn cancelled(&self) {
        while self.live.lock().unwrap().state != "stopping" {
            sleep(Duration::from_millis(50)).await
        }
    }
    async fn wait(&self, seconds: f64) -> bool {
        let start = self.time();
        loop {
            if self.p.duration > 0 && self.time() >= self.p.duration as f64 {
                self.halt("Duration reached".into());
                return false;
            }
            match self.live.lock().unwrap().state {
                "paused" => {}
                "running" => {
                    if self.time() - start >= seconds {
                        return true;
                    }
                }
                _ => return false,
            }
            sleep(Duration::from_millis(40)).await
        }
    }
    async fn reserve(
        &self,
        tokens: u64,
        cost: f64,
        phase: &str,
        start: f64,
        index: usize,
        level: usize,
    ) -> bool {
        let p = &self.p;
        loop {
            let now = self.time();
            {
                let mut l = self.live.lock().unwrap();
                if l.state == "running" {
                    let ramp = if p.load == "ramp" && phase == "measure" {
                        (index % level) as f64 * p.ramp as f64 / level as f64
                    } else {
                        0.
                    };
                    if now >= l.next && now >= start + ramp {
                        let over_tokens = p.budget > 0 && l.tokens + tokens > p.budget;
                        let over_cost = p.spend > 0.
                            && l.spend + cost + p.prices.hourly * now / 3600. > p.spend;
                        if !over_tokens && !over_cost {
                            l.active += 1;
                            l.tokens += tokens;
                            l.spend += cost;
                            l.slot += 1;
                            l.next = now
                                + match p.load.as_str() {
                                    "rate" => 1. / p.rps,
                                    "burst" if l.slot % p.burst == 0 => p.interval,
                                    _ => 0.,
                                };
                            return true;
                        }
                        if l.active == 0 {
                            l.state = "ending";
                            l.detail = if over_tokens {
                                "Token budget reached"
                            } else {
                                "Spend budget reached"
                            }
                            .into();
                            return false;
                        }
                    }
                } else if l.state != "paused" {
                    return false;
                }
            }
            if !self.wait(0.).await {
                return false;
            }
            sleep(Duration::from_millis(1)).await
        }
    }
    async fn send(&self, work: &Work<'_>, call: Call<'_>) -> Option<String> {
        let Call {
            phase,
            index,
            level,
            start,
            out,
            prompt,
            turn,
        } = call;
        let p = &self.p;
        if !self.wait(0.).await {
            return None;
        }
        let local = self.counter.messages(&prompt.messages);
        // The provider adds a chat template that is independent of content tokenization.
        let estimated = local + 4 * prompt.messages.len() + 3;
        let space = out.unwrap_or_else(|| p.output_space());
        if estimated + space > p.window {
            self.halt(format!(
                "Context window reached (about {estimated} input + {space} output)"
            ));
            return None;
        }
        // With provider defaults there is no known reservation. Only account
        // for reported usage when the response arrives.
        let tokens = out.map_or(0, |cap| (estimated + cap) as u64);
        let cost = out.map_or(0., |cap| p.prices.reserve(estimated, cap));
        let body = serde_json::to_vec(&p.body(&prompt.messages, out)).ok()?;
        for attempt in 0..=p.retries {
            if !self.reserve(tokens, cost, phase, start, index, level).await {
                return None;
            }
            let sent = self.time() * 1000.;
            let mut r = tokio::select! {
                r=runner::measure_mode(&self.client,&self.url,body.clone(),self.origin,p.ollama(),p.stream,true)=>r,
                _=self.cancelled()=>Request{status:"cancelled",error:Some("stopped"),start_ms:sent,end_ms:self.time()*1000.,..Default::default()}
            };
            let ok = r.status == "ok";
            let retry = attempt < p.retries
                && (matches!(r.status, "timeout" | "rate_limit" | "stream_error")
                    || r.http_status.is_some_and(|n| n >= 500)
                    || r.error == Some("connect"))
                && !self.halted();
            let exact = self.counter.exact(&r.text);
            r.finish_thinking(exact);
            let visible = exact.unwrap_or_else(|| r.text.chars().count().div_ceil(4));
            let output_source = if r.output_tokens.is_some() {
                "provider"
            } else if ok && exact.is_some() && visible > 0 {
                r.output_tokens = Some(visible as u32);
                "tokenizer"
            } else {
                "unknown"
            };
            let local_first = if r.first_chunk_tokens.is_none()
                && exact.is_some()
                && r.content_events > 1
                && Some(visible as u32) == r.output_tokens
            {
                let n = self
                    .counter
                    .exact(&r.text[..r.first_text_len])
                    .unwrap_or_default();
                if n > 0 && n < visible {
                    r.first_chunk_tokens = Some(n as u32);
                    true
                } else {
                    false
                }
            } else {
                false
            };
            let bill = p.prices.bill(&r);
            let charged = bill
                .as_ref()
                .and_then(|b| b["total"].as_f64())
                .unwrap_or(cost);
            let used = r
                .input_tokens
                .zip(r.completion_tokens)
                .map(|(a, b)| u64::from(a) + u64::from(b));
            if p.save_responses || p.save_text {
                r.save_response(self.preview["attempts"].as_u64().unwrap() as usize);
            }
            let mut row = json!(r);
            if phase == "measure"
                && let Some(goal) = p.target_output
            {
                row["target_output"] = json!(goal);
                let delta = r
                    .output_tokens
                    .filter(|_| ok)
                    .map(|actual| i64::from(actual) - goal as i64);
                row["target_delta"] = json!(delta);
                row["target_met"] = json!(delta.map(|d| d >= 0));
            }
            let other = json!({"phase":if retry{"retry"}else{phase},"purpose":phase,"group":work.group,"concurrency":level,"index":index+1,"attempt":attempt+1,"turn":turn,
                "variant":prompt.variant,"target":work.target,"cap":out,"local_input":local,"local_visible":visible,"output_source":output_source,
                "input_estimate":estimated,"usage_known":used.is_some(),"reserved":out.map(|_| tokens),"budget_cost":(out.is_some() || bill.is_some()).then_some(charged),"cost":bill,
                "ttft":r.ttft(),"tpot":r.tpot(),"first_local":local_first,"latency":r.latency(),"ttfb":r.ttfb(),"byte_to_text_ms":r.byte_to_text(),
                "accuracy":prompt.needle.as_ref().map(|s|ok&&r.text.contains(s))});
            row.as_object_mut()
                .unwrap()
                .extend(other.as_object().unwrap().clone());
            {
                let mut l = self.live.lock().unwrap();
                l.tokens = l.tokens - tokens + used.unwrap_or(tokens);
                l.spend = (l.spend - cost + charged).max(0.);
                l.active -= 1;
                l.rows.push(row);
            }
            if ok {
                return Some(r.text);
            }
            if !retry || !self.wait(0.25 * (1 << attempt) as f64).await {
                return None;
            }
        }
        None
    }
    async fn batch(
        &self,
        w: &Work<'_>,
        level: usize,
        phase: &str,
        range: std::ops::Range<usize>,
        doc: &str,
    ) {
        let p = &self.p;
        let start = self.time();
        stream::iter(range)
            .take_while(|_| std::future::ready(!self.halted()))
            .for_each_concurrent(level, |index| async move {
                if !self.wait(0.).await {
                    return;
                }
                let mut prompt = w.prompt(index, phase, doc);
                let growing = p.mode == "progressive" && phase == "measure";
                for turn in 1..=if growing { p.turns } else { 1 } {
                    let Some(reply) = self
                        .send(
                            w,
                            Call {
                                phase,
                                index,
                                level,
                                start,
                                out: p.max_output,
                                prompt: &prompt,
                                turn,
                            },
                        )
                        .await
                    else {
                        break;
                    };
                    if !growing || self.counter.messages(&prompt.messages) >= w.target {
                        break;
                    }
                    prompt.messages.push(message("assistant", &reply));
                    prompt.messages.push(message(
                        "user",
                        &w.reply_instruction(
                            "Build on the previous answer. Add new evidence and an example.",
                        ),
                    ));
                }
            })
            .await;
    }
    pub async fn run(self: Arc<Self>) {
        let p = &self.p;
        let mut group = 0;
        'groups: for &target in &p.lengths {
            for &level in &p.levels {
                group += 1;
                if self.halted() {
                    break 'groups;
                }
                let w = Work {
                    p,
                    counter: &self.counter,
                    group,
                    target,
                    salt: self.id,
                };
                {
                    let mut l = self.live.lock().unwrap();
                    l.detail = format!("Group {group} · {target} tokens · concurrency {level}");
                    l.slot = 0;
                    l.next = 0.;
                }
                self.batch(&w, level, "warmup", 0..p.warmup, "").await;
                let mut document = String::new();
                match p.mode.as_str() {
                    "generated" => {
                        let this = &self;
                        let work = &w;
                        let topic = if p.prompt.is_empty() {
                            "Distributed systems"
                        } else {
                            &p.prompt
                        };
                        let parts = stream::iter(0..p.parts)
                            .map(|index| async move {
                                let instruction=format!("Write a self-contained technical note number {} on a distinct aspect of this subject. {topic}",index+1);
                                let prompt=Prompt{messages:chat(p,&instruction),variant:"Source note".into(),needle:None};
                                let call=Call{phase:"prepare",index,level,start:this.time(),out:Some(p.part_output),prompt:&prompt,turn:1};
                                this.send(work,call).await
                            })
                            .buffered(level)
                            .collect::<Vec<_>>().await;
                        if parts.iter().any(Option::is_none) {
                            self.halt("A source note failed. Document test skipped".into());
                            break 'groups;
                        }
                        document = parts.into_iter().flatten().collect::<Vec<_>>().join("\n\n");
                    }
                    "pressure" | "expiry" | "mutate" | "shared" | "identical" => {
                        self.batch(&w, 1, "measure", 0..1, "").await;
                        if p.mode == "pressure" {
                            self.batch(&w, level, "pressure", 0..p.documents, "").await
                        }
                        for index in 1..p.requests {
                            if p.mode == "expiry" && !self.wait(p.delay).await {
                                break 'groups;
                            }
                            if self.halted() {
                                break 'groups;
                            }
                            self.batch(&w, 1, "measure", index..index + 1, "").await;
                        }
                        continue;
                    }
                    _ => {}
                }
                self.batch(&w, level, "measure", 0..p.requests, &document)
                    .await;
            }
        }
        let mut l = self.live.lock().unwrap();
        l.elapsed = self.time();
        match l.state {
            "stopping" => {
                l.state = "stopped";
                l.detail = "Stopped by user".into()
            }
            "ending" => l.state = "limited",
            _ => {
                let ok = l
                    .rows
                    .iter()
                    .any(|r| r["phase"] == "measure" && r["status"] == "ok");
                l.state = if ok { "completed" } else { "failed" };
                l.detail = if ok {
                    "Run complete"
                } else {
                    "No successful measured requests"
                }
                .into();
            }
        }
    }
}
struct Call<'a> {
    phase: &'a str,
    index: usize,
    level: usize,
    start: f64,
    out: Option<usize>,
    prompt: &'a Prompt,
    turn: usize,
}
