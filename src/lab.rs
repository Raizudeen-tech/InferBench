use crate::{
    metrics::Request,
    plan::Plan,
    providers::{self, Protocol},
    runner,
    traffic::Arrival,
    workload::{Counter, Prompt, Work, chat, message},
};
use futures_util::{StreamExt, stream};
use reqwest::{Client, Url};
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::{sync::Semaphore, time::sleep};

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
    failures: usize,
}
pub struct Job {
    pub id: u64,
    pub p: Plan,
    pub preview: Value,
    pub live: Mutex<Live>,
    pub origin: Instant,
    pub counter: Counter,
    pub(crate) client: Client,
    urls: Vec<Url>,
    prefill: Option<Arc<Semaphore>>,
}
impl Job {
    pub fn new(id: u64, p: Plan, preview: Value, counter: Counter) -> anyhow::Result<Self> {
        Ok(Self {
            id,
            client: p.client()?,
            urls: std::iter::once(p.url())
                .chain(p.routes.iter().map(|route| p.route_url(&route.base_url)))
                .collect::<anyhow::Result<_>>()?,
            prefill: (p.traffic.prefill_limit > 0)
                .then(|| Arc::new(Semaphore::new(p.traffic.prefill_limit))),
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
                failures: 0,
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
        let mut j = json!({"id":self.id,"schema_version":self.p.schema_version(),"state":l.state,"detail":l.detail,"active":l.active,"elapsed":elapsed,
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
    pub(crate) fn halt(&self, why: String) {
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
    pub(crate) async fn wait(&self, seconds: f64) -> bool {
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
    async fn reserve(&self, tokens: u64, cost: f64, call: &Call<'_>) -> bool {
        let p = &self.p;
        let Call {
            phase,
            start,
            index,
            level,
            ..
        } = *call;
        loop {
            let now = self.time();
            if p.duration > 0 && now >= p.duration as f64 {
                self.halt("Duration reached".into());
                return false;
            }
            if call.timing.is_some_and(|t| now >= t.drain_at)
                || (phase == "warmup"
                    && p.traffic.warmup_duration_ms > 0
                    && (now - start) * 1000. >= p.traffic.warmup_duration_ms as f64)
            {
                return false;
            }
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
                                + if call.timing.is_some() {
                                    0.
                                } else if phase == "warmup" && p.traffic.warmup_rps > 0. {
                                    1. / p.traffic.warmup_rps
                                } else {
                                    match p.load.as_str() {
                                        "rate" => 1. / p.rps,
                                        "burst" if l.slot % p.burst == 0 => p.interval,
                                        _ => 0.,
                                    }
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
        self.exchange(work, call, None).await.map(|(text, _)| text)
    }
    async fn exchange(
        &self,
        work: &Work<'_>,
        call: Call<'_>,
        step: Option<usize>,
    ) -> Option<(String, Option<Value>)> {
        let Call {
            phase,
            index,
            level,
            timing,
            out,
            prompt,
            turn,
            ..
        } = call;
        let p = &self.p;
        if !self.wait(0.).await {
            return None;
        }
        let current = step.and_then(|i| p.dataset.flow.as_ref()?.steps.get(i - 1));
        let tool = current.and_then(|s| s.tool.as_ref());
        let local = self.counter.messages(&prompt.messages)
            + p.document_tokens
            + tool.map_or(0, |t| t.schema_tokens(&self.counter));
        let protocol = Protocol::of(p);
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
        let route = index % self.urls.len();
        let mut payload = work.body(index, phase, &prompt.messages, out);
        if let Some(tool) = tool {
            payload["tools"] = tool.schema();
            payload["parallel_tool_calls"] = json!(false);
        }
        if route > 0 {
            payload["model"] = json!(p.routes[route - 1].model);
        }
        let body = serde_json::to_vec(&providers::adapt(p, payload)).ok()?;
        let session = p
            .session_header
            .then(|| format!("{}-{}-{}-{phase}-{index}", self.id, work.group, work.trial));
        for attempt in 0..=p.retries {
            let permit = match &self.prefill {
                Some(gate) => Some(gate.clone().acquire_owned().await.ok()?),
                None => None,
            };
            if !self.reserve(tokens, cost, &call).await {
                if attempt == 0
                    && let Some(t) = timing
                {
                    self.drop_arrival(work, level, t, "dispatch_stopped");
                }
                return None;
            }
            let sent = self.time() * 1000.;
            let cancel = phase == "measure" && p.traffic.cancel(p.seed.unwrap_or_default(), index);
            let drain_at = timing.map_or(f64::INFINITY, |t| t.drain_at);
            let cancel_at = if cancel {
                sent / 1000. + p.traffic.cancel_after_ms as f64 / 1000.
            } else {
                f64::INFINITY
            };
            let deadline = cancel_at.min(drain_at);
            let mut r = tokio::select! {
                r=runner::measure_prefill(&self.client,&self.urls[route],body.clone(),self.origin,protocol,p.stream,true,permit,session.as_deref())=>r,
                _=self.cancelled()=>Request{status:"cancelled",error:Some("stopped"),start_ms:sent,end_ms:self.time()*1000.,..Default::default()},
                _=async { sleep(Duration::from_secs_f64((deadline-self.time()).max(0.))).await }, if deadline.is_finite() =>
                    Request{status:"cancelled",error:Some(if drain_at <= cancel_at {"drain_timeout"} else {"simulated_cancel"}),start_ms:sent,end_ms:self.time()*1000.,..Default::default()},
            };
            let mut invoked = None;
            if let Some(s) = current
                && matches!(r.status, "ok" | "empty")
                && (r.stream_metadata.tools || r.finish_reason == Some("tool_calls"))
            {
                invoked = r.stream_metadata.tool_call.validated(s);
                if invoked.is_some()
                    && !matches!(r.finish_reason, Some("length" | "content_filter"))
                {
                    r.status = "ok";
                    r.error = None;
                } else {
                    r.status = "stream_error";
                    r.error = Some("invalid_workflow_tool");
                }
            }
            let ok = r.status == "ok";
            let retry = attempt < p.retries
                && (matches!(r.status, "timeout" | "rate_limit" | "stream_error")
                    || r.http_status.is_some_and(|n| n >= 500)
                    || r.error == Some("connect"))
                && !self.halted();
            let provider_count = r.output_tokens.is_some();
            let (exact, local_first) = r.finish_metrics(&self.counter);
            let visible = exact.unwrap_or_else(|| r.text.chars().count().div_ceil(4));
            let output_source = if provider_count {
                "provider"
            } else if r.output_tokens.is_some() {
                "tokenizer"
            } else {
                "unknown"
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
            if !protocol.retrieval() && (p.save_responses || p.save_text) {
                r.save_response(self.preview["attempts"].as_u64().unwrap() as usize);
            }
            let mut row = json!(r);
            row["trial"] = json!(work.trial);
            if let Some(s) = current {
                row["workflow_step"] = json!(step);
                row["session"] = json!(index + 1);
                row["simulated_tool"] = json!(ok && invoked.is_some());
                if ok && phase == "measure" {
                    row["next_step"] = json!(if invoked.is_some() {
                        s.tool.as_ref().map(|t| t.next)
                    } else {
                        s.after(&r.text)
                    });
                }
            }
            if self.urls.len() > 1 {
                row["route"] = json!(route + 1);
            }
            if let Some(t) = timing {
                row["scheduled_ms"] = json!(1000. * t.due);
                row["dispatch_lag_ms"] = json!((r.start_ms - 1000. * t.due).max(0.));
                row["queue_depth"] = json!(t.depth);
                row["traffic_phase"] = json!(t.phase);
            }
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
            // Includes chat-template overhead. This is not a billing error.
            if self.counter.0.is_some()
                && let Some(total) = r.input_tokens
            {
                row["input_content_delta"] = json!(i64::from(total) - local as i64);
            }
            if !protocol.retrieval() {
                work.grade(index, phase, &r.text, ok, &mut row);
            }
            {
                let mut l = self.live.lock().unwrap();
                l.tokens = l.tokens - tokens + used.unwrap_or(tokens);
                l.spend = (l.spend - cost + charged).max(0.);
                l.active -= 1;
                if !ok && !retry && r.status != "cancelled" && p.traffic.failure_limit > 0 {
                    l.failures += 1;
                    if l.failures >= p.traffic.failure_limit
                        && matches!(l.state, "running" | "paused")
                    {
                        l.state = "ending";
                        l.detail = "Failure limit reached".into();
                    }
                }
                l.rows.push(row);
            }
            if ok {
                return Some((r.text, invoked));
            }
            if !retry || !self.wait(0.25 * (1 << attempt) as f64).await {
                return None;
            }
        }
        None
    }
    async fn session(
        &self,
        w: &Work<'_>,
        index: usize,
        level: usize,
        start: f64,
        phase: &str,
        flow: &crate::sessions::Flow,
    ) {
        let due = start + index as f64 * flow.session_interval_ms as f64 / 1000.;
        if phase == "measure" && !self.wait((due - self.time()).max(0.)).await {
            return;
        }
        let mut prompt = flow.first();
        let mut step = 1;
        for turn in 1..=flow.depth {
            let node = &flow.steps[step - 1];
            if phase == "measure" && !self.wait(node.think_ms as f64 / 1000.).await {
                return;
            }
            let Some((reply, invoked)) = self
                .exchange(
                    w,
                    Call {
                        phase,
                        index,
                        level,
                        start,
                        out: w.p.max_output,
                        prompt: &prompt,
                        turn,
                        timing: None,
                    },
                    Some(step),
                )
                .await
            else {
                return;
            };
            if phase != "measure" {
                return;
            }
            if let Some(call) = invoked {
                let tool = node.tool.as_ref().expect("validated simulated tool");
                if !self.wait(tool.delay_ms as f64 / 1000.).await {
                    return;
                }
                prompt
                    .messages
                    .push(json!({"role":"assistant","content":reply,"tool_calls":[call]}));
                prompt
                    .messages
                    .push(json!({"role":"tool","tool_call_id":call["id"],"content":tool.result}));
                step = tool.next;
            } else {
                let Some(next) = node.after(&reply) else {
                    return;
                };
                prompt.messages.push(message("assistant", &reply));
                step = next;
            }
            prompt
                .messages
                .push(message("user", &flow.steps[step - 1].prompt));
        }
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
        if phase == "measure" && !p.traffic.arrival.is_empty() {
            self.open_loop(w, level, doc).await;
            return;
        }
        let level = if phase == "warmup" && p.traffic.warmup_concurrency != 0 {
            p.traffic.warmup_concurrency.min(level)
        } else {
            level
        };
        let start = self.time();
        stream::iter(range)
            .take_while(|_| {
                std::future::ready(
                    !self.halted()
                        && (phase != "warmup"
                            || p.traffic.warmup_duration_ms == 0
                            || (self.time() - start) * 1000. < p.traffic.warmup_duration_ms as f64),
                )
            })
            .for_each_concurrent(level, |index| async move {
                if !self.wait(0.).await {
                    return;
                }
                if let Some(flow) = &p.dataset.flow {
                    self.session(w, index, level, start, phase, flow).await;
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
                                out: w.cap(index, phase),
                                prompt: &prompt,
                                turn,
                                timing: None,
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

    fn drop_arrival(&self, w: &Work<'_>, level: usize, timing: Dispatch, reason: &str) {
        let now = self.time() * 1000.;
        let row = json!({
            "trial":w.trial, "group":w.group,"concurrency":level,"index":timing.index+1,
            "phase":"drop","purpose":"measure","status":"dropped","error":reason,
            "target":w.target,"cap":w.cap(timing.index,"measure"),"attempt":0,"turn":1,
            "scheduled_ms":timing.due*1000.,"drop_ms":now,"queue_depth":timing.depth,
            "traffic_phase":timing.phase,"reserved":0,"budget_cost":0
        });
        self.live.lock().unwrap().rows.push(row);
    }

    async fn dispatch(&self, w: &Work<'_>, level: usize, doc: &str, start: f64, timing: Dispatch) {
        let index = timing.index;
        let prompt = w.prompt(index, "measure", doc);
        self.send(
            w,
            Call {
                phase: "measure",
                index,
                level,
                start,
                out: w.cap(index, "measure"),
                prompt: &prompt,
                turn: 1,
                timing: Some(timing),
            },
        )
        .await;
    }

    /// Limit outstanding calls independently of scheduled offers. The queue
    /// holds only offsets and indices, never an unbounded set of request bodies.
    async fn open_loop(&self, w: &Work<'_>, level: usize, doc: &str) {
        let t = &self.p.traffic;
        let arrivals = t.arrivals(&self.p);
        let last = arrivals.last().map_or(0., |r| r.offset);
        let mut upcoming = arrivals.into_iter().peekable();
        let mut queue = VecDeque::<Dispatch>::new();
        let mut active = stream::FuturesUnordered::new();
        let mut start = self.time();
        let mut paused = None;
        loop {
            let now = self.time();
            if self.p.duration > 0 && now >= self.p.duration as f64 {
                self.halt("Duration reached".into());
            }
            let state = self.live.lock().unwrap().state;
            if !matches!(state, "paused" | "running") {
                for item in queue.drain(..) {
                    self.drop_arrival(w, level, item, "dispatch_stopped");
                }
                break;
            }
            let mut wait = 0.025_f64;
            if state == "paused" {
                paused.get_or_insert(now);
            } else {
                // Suspend future offers during a user pause. Keep the original
                // due time for requests that were already in the queue.
                if let Some(at) = paused.take() {
                    start += now - at;
                }
                let elapsed = now - start;
                let limit = t.concurrency(level, elapsed);
                let drain_at = if t.drain_ms > 0 {
                    start + last + t.drain_ms as f64 / 1000.
                } else {
                    f64::INFINITY
                };
                while active.len() < limit && !queue.is_empty() {
                    let mut item = queue.pop_front().unwrap();
                    item.drain_at = drain_at;
                    active.push(self.dispatch(w, level, doc, start, item));
                }
                while let Some(Arrival {
                    index,
                    offset,
                    phase,
                }) = upcoming.next_if(|r| r.offset <= elapsed)
                {
                    let mut item = Dispatch {
                        index,
                        due: start + offset,
                        phase,
                        depth: queue.len(),
                        drain_at,
                    };
                    if active.len() < limit {
                        active.push(self.dispatch(w, level, doc, start, item));
                    } else if queue.len() < t.queue_limit {
                        item.depth += 1;
                        queue.push_back(item);
                    } else {
                        self.drop_arrival(w, level, item, "queue_full");
                    }
                }
                if let Some(next) = upcoming.peek() {
                    wait = wait.min(next.offset - elapsed);
                } else if queue.is_empty() {
                    break;
                }
                if limit < level && !queue.is_empty() {
                    wait = wait.min(
                        t.concurrency_ramp_seconds * limit as f64 / (level - 1) as f64 - elapsed,
                    );
                }
                if now >= drain_at {
                    for item in queue.drain(..) {
                        self.drop_arrival(w, level, item, "drain_timeout");
                    }
                    break;
                }
            }
            tokio::select! {
                biased;
                _=active.next(), if !active.is_empty()=>{},
                _=sleep(Duration::from_secs_f64(wait.max(0.)))=>{},
            }
        }
        // The last admission may have happened in this iteration. Drive all
        // futures to a terminal outcome before beginning another group.
        while active.next().await.is_some() {}
    }

    pub(crate) async fn run_group(&self, group: usize, target: usize, level: usize, trial: usize) {
        let p = &self.p;
        if self.halted() {
            return;
        }
        let w = Work {
            p,
            counter: &self.counter,
            group,
            trial,
            target,
            salt: p.experiment.workload_seed.unwrap_or(self.id),
        };
        {
            let mut l = self.live.lock().unwrap();
            l.detail = format!("Group {group} · {target} tokens · concurrency {level}");
            l.slot = 0;
            l.next = 0.;
        }
        self.batch(&w, level, "warmup", 0..p.warmup, "").await;
        if p.traffic.warmup_rps > 0. || !p.traffic.arrival.is_empty() {
            self.live.lock().unwrap().next = 0.;
        }
        if p.traffic.settle_ms > 0 && !self.wait(p.traffic.settle_ms as f64 / 1000.).await {
            return;
        }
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
                                let call=Call{phase:"prepare",index,level,start:this.time(),out:Some(p.part_output),prompt:&prompt,turn:1,timing:None};
                                this.send(work,call).await
                            })
                            .buffered(level)
                            .collect::<Vec<_>>().await;
                if parts.iter().any(Option::is_none) {
                    self.halt("A source note failed. Document test skipped".into());
                    return;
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
                        return;
                    }
                    if self.halted() {
                        return;
                    }
                    self.batch(&w, 1, "measure", index..index + 1, "").await;
                }
                return;
            }
            _ => {}
        }
        self.batch(&w, level, "measure", 0..p.requests, &document)
            .await;
    }
    pub async fn run(self: Arc<Self>) {
        self.experiment().await;
        let mut l = self.live.lock().unwrap();
        l.elapsed = self.time();
        match l.state {
            "stopping" => {
                l.state = "stopped";
                l.detail = "Stopped by user".into()
            }
            "ending" => l.state = "limited",
            _ => {
                let ok = l.rows.iter().any(|r| {
                    r["phase"] == "measure"
                        && r["status"] == "ok"
                        && (self.p.dataset.flow.is_none() || r["next_step"].is_null())
                });
                l.state = if ok { "completed" } else { "failed" };
                l.detail = if ok {
                    "Run complete"
                } else if self.p.dataset.flow.is_some() {
                    "No sessions reached a successful final turn"
                } else {
                    "No successful measured requests"
                }
                .into();
            }
        }
    }
}
#[derive(Clone, Copy)]
struct Dispatch {
    index: usize,
    due: f64,
    phase: usize,
    depth: usize,
    drain_at: f64,
}
struct Call<'a> {
    phase: &'a str,
    index: usize,
    level: usize,
    start: f64,
    out: Option<usize>,
    prompt: &'a Prompt,
    turn: usize,
    timing: Option<Dispatch>,
}
