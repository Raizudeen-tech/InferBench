use crate::metrics::Request;
use anyhow::{Result, ensure};
use reqwest::{Client, Url, header};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::time::Duration;

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Route {
    pub base_url: String,
    pub model: String,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Plan {
    pub routes: Vec<Route>,
    pub hooks: crate::hooks::Hooks,
    #[serde(skip)]
    pub document_tokens: usize,
    pub experiment: crate::experiment::ExperimentPlan,
    pub traffic: crate::traffic::TrafficSpec,
    pub dataset: crate::dataset::WorkloadSpec,
    pub name: String,
    pub provider: String,
    pub base_url: String,
    pub model: String,
    #[serde(skip_serializing)]
    pub key: String,
    pub mode: String,
    pub levels: Vec<usize>,
    pub requests: usize,
    pub warmup: usize,
    pub timeout: u64,
    pub retries: usize,
    pub duration: u64,
    pub load: String,
    pub rps: f64,
    pub ramp: u64,
    pub burst: usize,
    pub interval: f64,
    pub lengths: Vec<usize>,
    /// Desired visible reply length. Absent for legacy plans and unconstrained prompts.
    pub target_output: Option<usize>,
    /// None leaves the completion limit to the model server.
    pub max_output: Option<usize>,
    pub window: usize,
    pub tokenizer: String,
    pub prompt: String,
    pub system: String,
    pub stream: bool,
    pub usage: bool,
    pub continuous_usage: bool,
    pub no_reuse: bool,
    pub session_header: bool,
    pub logprobs: bool,
    pub seed: Option<u32>,
    pub temperature: f64,
    pub top_p: Option<f64>,
    pub top_k: Option<u32>,
    pub presence: Option<f64>,
    pub frequency: Option<f64>,
    pub stop: Vec<String>,
    pub reasoning: String,
    pub enable_thinking: Option<bool>,
    pub extra: String,
    pub output_field: String,
    pub turns: usize,
    pub parts: usize,
    pub part_output: usize,
    pub depth: usize,
    pub prefix: usize,
    pub delay: f64,
    pub documents: usize,
    pub ttft: f64,
    pub tpot: f64,
    pub budget: u64,
    pub spend: f64,
    pub prices: Price,
    pub prom_url: String,
    pub monitor: bool,
    pub save_text: bool,
    pub save_responses: bool,
    pub redacted: bool,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Price {
    pub name: String,
    pub enabled: bool,
    pub input: f64,
    pub cached: f64,
    pub write: f64,
    pub output: f64,
    pub reasoning: Option<f64>,
    pub hourly: f64,
    pub threshold: usize,
    pub multiplier: f64,
    pub currency: String,
    pub inr: f64,
}
impl Default for Price {
    fn default() -> Self {
        Self {
            name: "Custom rates".into(),
            enabled: false,
            input: 0.,
            cached: 0.,
            write: 0.,
            output: 0.,
            reasoning: None,
            hourly: 0.,
            threshold: 0,
            multiplier: 1.,
            currency: "USD".into(),
            inr: 0.,
        }
    }
}
impl Default for Plan {
    fn default() -> Self {
        Self {
            experiment: Default::default(),
            routes: Vec::new(),
            traffic: Default::default(),
            dataset: Default::default(),
            name: "Short chat".into(),
            hooks: Default::default(),
            document_tokens: 0,
            provider: "OpenAI compatible".into(),
            base_url: "http://127.0.0.1:8000/v1".into(),
            model: String::new(),
            key: String::new(),
            mode: "unique".into(),
            levels: vec![1],
            requests: 4,
            warmup: 0,
            timeout: 60,
            retries: 0,
            duration: 0,
            load: "concurrency".into(),
            rps: 1.,
            ramp: 10,
            burst: 4,
            interval: 2.,
            lengths: vec![512],
            target_output: None,
            max_output: None,
            window: 32768,
            tokenizer: String::new(),
            prompt: String::new(),
            system: String::new(),
            stream: true,
            usage: true,
            continuous_usage: false,
            no_reuse: false,
            session_header: false,
            logprobs: false,
            seed: Some(42),
            temperature: 0.,
            top_p: None,
            top_k: None,
            presence: None,
            frequency: None,
            stop: vec![],
            reasoning: String::new(),
            enable_thinking: None,
            extra: String::new(),
            output_field: "max_tokens".into(),
            turns: 8,
            parts: 4,
            part_output: 256,
            depth: 50,
            prefix: 90,
            delay: 5.,
            documents: 3,
            ttft: 500.,
            tpot: 40.,
            budget: 0,
            spend: 0.,
            prices: Price::default(),
            prom_url: String::new(),
            monitor: true,
            save_text: false,
            save_responses: false,
            redacted: false,
        }
    }
}
pub fn url_for(raw: &str) -> Result<Url> {
    let u = Url::parse(raw.trim())
        .map_err(|_| anyhow::anyhow!("Enter a valid HTTP or HTTPS address"))?;
    ensure!(
        matches!(u.scheme(), "http" | "https")
            && u.host().is_some()
            && u.username().is_empty()
            && u.password().is_none()
            && u.query().is_none()
            && u.fragment().is_none(),
        "Use HTTP(S) without credentials, query or fragment"
    );
    Ok(u)
}
impl Price {
    pub(crate) fn validate_spend(&self, spend: f64) -> Result<()> {
        let c = self;
        ensure!(
            [
                c.input,
                c.cached,
                c.write,
                c.output,
                c.hourly,
                c.reasoning.unwrap_or_default(),
                c.inr,
                spend
            ]
            .iter()
            .all(|v| (0.0..=1e10).contains(v))
                && (0.01..=1000.).contains(&c.multiplier),
            "Invalid pricing"
        );
        ensure!(
            c.currency == "USD" || (c.currency == "INR" && c.inr > 0.),
            "Enter INR per USD"
        );
        ensure!(
            spend == 0.
                || (c.enabled
                    && (c.input
                        + c.output
                        + c.hourly
                        + c.cached
                        + c.write
                        + c.reasoning.unwrap_or_default()
                        > 0.)),
            "Set nonzero prices before enabling a spend limit"
        );
        Ok(())
    }

    fn scale(&self, n: usize) -> f64 {
        if self.threshold > 0 && n > self.threshold {
            self.multiplier
        } else {
            1.
        }
    }
    pub fn reserve(&self, n: usize, out: usize) -> f64 {
        if !self.enabled {
            return 0.;
        }
        (n as f64 * self.input.max(self.cached).max(self.write)
            + out as f64 * self.output.max(self.reasoning.unwrap_or_default()))
            * self.scale(n)
            / 1e6
    }
    pub fn bill(&self, r: &Request) -> Option<Value> {
        if !self.enabled {
            return None;
        }
        let n = r.input_tokens?;
        let o = r.completion_tokens?;
        let hit = r.cached_tokens.unwrap_or_default();
        let write = r.cache_write_tokens.unwrap_or_default();
        let reason = r.reasoning_tokens.unwrap_or_default();
        let f = self.scale(n as usize) / 1e6;
        let input = (n.checked_sub(hit)?.checked_sub(write)?) as f64 * self.input * f;
        let cached = hit as f64 * self.cached * f;
        let writes = write as f64 * self.write * f;
        let output = (o.checked_sub(reason)?) as f64 * self.output * f;
        let reasoning = reason as f64 * self.reasoning.unwrap_or(self.output) * f;
        Some(
            json!({"input":input,"cached":cached,"write":writes,"output":output,"reasoning":reasoning,
            "total":input+cached+writes+output+reasoning,"saved":r.cached_tokens.map(|_|hit as f64*(self.input-self.cached)*f),
            "assumed":(r.cached_tokens.is_none() && self.cached!=self.input)||(r.cache_write_tokens.is_none() && self.write!=self.input)||(r.reasoning_tokens.is_none()&&self.reasoning.is_some_and(|v|v!=self.output))}),
        )
    }
}
impl Plan {
    pub fn schema_version(&self) -> u8 {
        if self.experiment != Default::default()
            || self.no_reuse
            || self.session_header
            || self.continuous_usage
            || self.dataset.active()
            || !self.routes.is_empty()
            || self.traffic != Default::default()
        {
            3
        } else {
            2
        }
    }
    pub fn public(&self) -> Self {
        let mut p = self.clone();
        p.key.clear();
        // Dataset records can contain private messages and reference answers.
        if !p.dataset.jsonl.is_empty() || !p.dataset.workflow.is_empty() {
            p.redacted = true;
            p.dataset.jsonl.clear();
            p.dataset.workflow.clear();
            p.dataset.flow = None;
        }
        if !p.save_text {
            p.redacted |= !p.prompt.is_empty()
                || !p.system.is_empty()
                || !p.extra.is_empty()
                || !p.stop.is_empty();
            p.prompt.clear();
            p.system.clear();
            p.extra.clear();
            p.stop.clear();
        }
        p
    }
    pub fn ollama(&self) -> bool {
        self.provider == "Ollama"
    }
    pub fn url(&self) -> Result<Url> {
        self.route_url(&self.base_url)
    }
    pub fn route_url(&self, base_url: &str) -> Result<Url> {
        let mut u = url_for(base_url)?;
        let path = u.path().trim_end_matches('/').to_owned();
        let suffix = if let Some(path) = crate::providers::suffix(self) {
            path
        } else if self.ollama() {
            if path.ends_with("/api") {
                "/chat"
            } else {
                "/api/chat"
            }
        } else {
            "/chat/completions"
        };
        if !path.ends_with(suffix) {
            u.set_path(&format!("{path}{suffix}"))
        } else {
            u.set_path(&path)
        }
        Ok(u)
    }
    pub fn client(&self) -> Result<Client> {
        let mut headers = header::HeaderMap::new();
        headers.insert(
            header::CONTENT_TYPE,
            header::HeaderValue::from_static("application/json"),
        );
        if self.provider == "Anthropic" {
            headers.insert(
                "anthropic-version",
                header::HeaderValue::from_static("2023-06-01"),
            );
            if !self.key.trim().is_empty() {
                let mut auth = header::HeaderValue::from_str(self.key.trim())?;
                auth.set_sensitive(true);
                headers.insert("x-api-key", auth);
            }
        } else if !self.key.trim().is_empty() {
            let mut auth = header::HeaderValue::from_str(&format!("Bearer {}", self.key.trim()))?;
            auth.set_sensitive(true);
            headers.insert(header::AUTHORIZATION, auth);
        }
        let mut builder = crate::network::instrument(Client::builder());
        if self.no_reuse {
            builder = builder.http1_only().pool_max_idle_per_host(0);
        }
        if matches!(
            self.url()?.host_str(),
            Some("localhost" | "127.0.0.1" | "[::1]")
        ) {
            builder = builder.no_proxy();
        }
        Ok(builder
            .default_headers(headers)
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(self.timeout.clamp(1, 3600)))
            .build()?)
    }
    pub fn extra_fields(&self) -> Result<Value> {
        let mut x: Value = if self.extra.trim().is_empty() {
            json!({})
        } else {
            serde_json::from_str(&self.extra)
                .map_err(|_| anyhow::anyhow!("Provider options must be valid JSON"))?
        };
        ensure!(x.is_object(), "Provider options must be a JSON object");
        if let Some(enabled) = self.enable_thinking {
            ensure!(
                self.reasoning.is_empty()
                    && x.get("reasoning_effort").is_none()
                    && x.get("think").is_none(),
                "Use either the thinking switch or reasoning effort. Clear the other setting."
            );
            if !self.ollama() {
                let options = x
                    .as_object_mut()
                    .unwrap()
                    .entry("chat_template_kwargs")
                    .or_insert_with(|| json!({}));
                ensure!(
                    options.is_object() && options.get("enable_thinking").is_none(),
                    "Use the thinking switch or chat_template_kwargs.enable_thinking, not both. Template options must be an object."
                );
                options["enable_thinking"] = json!(enabled);
            }
        }
        for k in x.as_object().unwrap().keys() {
            ensure!(
                !matches!(
                    k.as_str(),
                    "model"
                        | "messages"
                        | "options"
                        | "stream"
                        | "max_tokens"
                        | "max_completion_tokens"
                        | "max_output_tokens"
                        | "n"
                        | "best_of"
                        | "stream_options"
                        | "num_predict"
                        | "prompt"
                        | "api_key"
                        | "authorization"
                ),
                "Reserved provider field. Use the dedicated controls"
            );
        }
        Ok(x)
    }
    pub fn body(&self, msg: &[Value], out: Option<usize>) -> Value {
        let mut extra = self.extra_fields().expect("validated");
        let mut opts = json!({"temperature":self.temperature,"seed":self.seed,"top_p":self.top_p,"top_k":self.top_k,
            "frequency_penalty":self.frequency,"presence_penalty":self.presence});
        opts.as_object_mut().unwrap().retain(|_, v| !v.is_null());
        if !self.stop.is_empty() {
            opts["stop"] = json!(self.stop)
        }
        let mut b = json!({"model":self.model.trim(),"messages":msg,"stream":self.stream});
        if self.ollama() {
            if let Some(limit) = out {
                opts["num_predict"] = json!(limit);
            }
            opts["num_ctx"] = json!(self.window);
            opts.as_object_mut()
                .unwrap()
                .append(extra.as_object_mut().unwrap());
            b["options"] = opts;
            if let Some(enabled) = self.enable_thinking {
                b["think"] = json!(enabled);
            } else if !self.reasoning.is_empty() {
                b["think"] = match self.reasoning.as_str() {
                    "off" => json!(false),
                    "on" => json!(true),
                    _ => json!(self.reasoning),
                };
            }
        } else {
            b.as_object_mut()
                .unwrap()
                .append(opts.as_object_mut().unwrap());
            if self.stream && self.usage {
                b["stream_options"] = json!({"include_usage":true});
                if self.continuous_usage {
                    b["stream_options"]["continuous_usage_stats"] = json!(true);
                }
            }
            if self.logprobs {
                b["logprobs"] = json!(true)
            }
            if !self.reasoning.is_empty() {
                b["reasoning_effort"] = json!(self.reasoning)
            }
            if let Some(limit) = out {
                b[&self.output_field] = json!(limit);
            }
            b.as_object_mut()
                .unwrap()
                .append(extra.as_object_mut().unwrap());
        }
        b
    }
    pub fn validate(&mut self) -> Result<Value> {
        if let Some(n) = self.target_output {
            ensure!(
                n > 0 && n <= self.max_output.unwrap_or(self.window),
                "Target output must be positive and fit within the output limit or context window."
            );
            ensure!(
                self.mode != "retention",
                "Passcode recall requires a digits-only reply. Clear the output target."
            );
        }
        self.model = self.model.trim().to_string();
        self.base_url = self.base_url.trim().to_string();
        self.name = self.name.trim().to_string();
        ensure!(
            !self.redacted,
            "Restore omitted prompt fields or confirm the new settings"
        );
        ensure!(
            !self.model.is_empty()
                && self.model.len() <= 256
                && !self.model.contains(char::is_control),
            "Enter the served model or endpoint name"
        );
        ensure!(
            !self.name.is_empty() && self.name.len() <= 150,
            "Enter a name up to 150 bytes"
        );
        let url = self.url()?;
        if !self.routes.is_empty() {
            ensure!(
                self.routes.len() <= 15
                    && self.key.is_empty()
                    && self.hooks.ready_seconds == 0
                    && !self.hooks.reset_cache
                    && !self.hooks.profiler
                    && self.extra.is_empty(),
                "Use up to 15 additional routes without API keys, custom provider options or server controls"
            );
            ensure!(
                self.mode == "unique"
                    && !self.dataset.active()
                    && self.prompt.is_empty()
                    && self.system.is_empty()
                    && self.stop.is_empty()
                    && !self.prices.enabled
                    && self.spend == 0.,
                "Routing uses unique synthetic inputs only. Remove custom text, datasets, stop strings and per-provider pricing"
            );
            for r in &self.routes {
                self.route_url(&r.base_url)?;
                ensure!(
                    !r.model.is_empty()
                        && r.model.trim() == r.model
                        && r.model.len() <= 256
                        && !r.model.chars().any(char::is_control),
                    "Enter a model ID for every route"
                );
            }
        }
        if !self.prom_url.is_empty() {
            url_for(&self.prom_url)?;
        }
        ensure!(
            matches!(
                self.mode.as_str(),
                "unique"
                    | "static"
                    | "sweep"
                    | "progressive"
                    | "generated"
                    | "retention"
                    | "identical"
                    | "shared"
                    | "mutate"
                    | "expiry"
                    | "pressure"
                    | "parallel"
            ),
            "Unknown scenario"
        );
        ensure!(
            matches!(
                self.load.as_str(),
                "concurrency" | "rate" | "ramp" | "burst" | "soak" | "stress"
            ),
            "Unknown load"
        );
        ensure!(
            matches!(
                self.output_field.as_str(),
                "max_tokens" | "max_completion_tokens"
            ),
            "Invalid output field"
        );
        ensure!(
            (1..=64).contains(&self.levels.len())
                && self.levels.iter().all(|v| (1..=256).contains(v)),
            "Use 1–64 levels with concurrency 1–256"
        );
        ensure!(
            (1..=10000).contains(&self.requests)
                && self.warmup <= 1000
                && self.retries <= 5
                && (1..=3600).contains(&self.timeout),
            "Check requests (1–10000), warm-up (0–1000), retries (0–5) or timeout (1–3600 s)"
        );
        ensure!(
            (0.01..=10000.).contains(&self.rps)
                && (1..=10000).contains(&self.burst)
                && (0.01..=3600.).contains(&self.interval)
                && self.ramp <= 86400
                && self.duration <= 86400
                && (0.0..=86400.).contains(&self.delay),
            "Check rate, burst, interval, ramp or duration"
        );
        ensure!(
            self.load != "soak" || self.duration > 0,
            "Choose a duration for a soak test"
        );
        ensure!(
            (1..=100).contains(&self.turns)
                && (1..=128).contains(&self.parts)
                && (1..=100).contains(&self.documents)
                && self.depth <= 100
                && self.prefix <= 100,
            "Check turns, parts, documents and percentage settings"
        );
        ensure!(
            self.max_output.is_some() || (self.budget == 0 && self.spend == 0.),
            "Set Max output tokens under Advanced settings to reserve a token or spend budget."
        );
        let output_space = self.output_space();
        ensure!(
            (1..=64).contains(&self.lengths.len())
                && self.window <= 2_000_000
                && output_space > 0
                && output_space < self.window
                && self
                    .lengths
                    .iter()
                    .all(|v| *v > 0 && *v <= self.window - output_space),
            "Choose positive lengths and leave room for output within the context window (up to 2M)"
        );
        ensure!(
            self.mode != "generated"
                || (self.part_output > 0
                    && self.part_output <= self.window.saturating_sub(128)
                    && self.parts <= 2_000_000 / self.part_output),
            "Check preparation output size and context window"
        );
        ensure!(
            self.mode != "static" || !self.prompt.trim().is_empty(),
            "Enter a prompt or paste a document"
        );
        ensure!(
            self.mode != "mutate" || self.requests >= 4,
            "Use at least four requests for mutation tests"
        );
        ensure!(
            !matches!(
                self.mode.as_str(),
                "expiry" | "pressure" | "shared" | "identical" | "parallel"
            ) || self.requests >= 2,
            "Use at least two requests for reuse"
        );
        ensure!(
            self.prompt.len()
                + self.extra.len()
                + self.system.len()
                + self.stop.iter().map(String::len).sum::<usize>()
                <= 8_000_000,
            "Prompt or provider options too large"
        );
        ensure!(
            (0.0..=2.0).contains(&self.temperature)
                && self.top_p.is_none_or(|v| (0.0..=1.0).contains(&v))
                && [self.presence, self.frequency]
                    .into_iter()
                    .flatten()
                    .all(|v| (-2.0..=2.0).contains(&v))
                && self.ttft > 0.
                && self.tpot > 0.,
            "Check sampling values and latency targets"
        );
        self.extra_fields()?;
        ensure!(
            !self.continuous_usage
                || (self.usage && self.stream && self.provider == "OpenAI compatible"),
            "Continuous usage requires OpenAI compatible streaming chat with usage enabled"
        );
        crate::providers::validate(self)?;
        ensure!(
            self.hooks.ready_seconds <= 300,
            "Readiness timeout must be 0–300 seconds"
        );
        let c = &self.prices;
        c.validate_spend(self.spend)?;
        let prep = match self.mode.as_str() {
            "generated" => self.parts,
            "pressure" => self.documents,
            _ => 0,
        };
        let measured = self.requests
            * if self.mode == "progressive" {
                self.turns
            } else {
                self.dataset.flow.as_ref().map_or(1, |flow| flow.depth)
            };
        self.experiment.validate(self)?;
        self.traffic.validate(self)?;
        let groups = self.lengths.len() * self.experiment.trial_budget(self);
        let attempts = (measured + prep + self.warmup) * groups * (1 + self.retries);
        ensure!(
            attempts <= 50000,
            "Limit this run to 50,000 attempts including retries"
        );
        ensure!(
            !(self.save_text || self.save_responses) || attempts <= 4000,
            "Use up to 4,000 attempts with response saving enabled"
        );
        ensure!(
            self.lengths
                .iter()
                .max()
                .copied()
                .unwrap_or_default()
                .max(self.prompt.len() / 4)
                * self
                    .levels
                    .iter()
                    .max()
                    .copied()
                    .unwrap_or(1)
                    .min(self.requests.max(prep).max(self.warmup))
                <= 16_000_000,
            "Reduce concurrency or input length to stay below 16M simultaneous input tokens"
        );
        let estimate = self.max_output.map(|cap| {
            let mut tokens = 0u64;
            let mut cost = 0.;
            for &n in &self.lengths {
                let n = n + self.document_tokens;
                let (m, o) = if self.mode == "generated" {
                    (128, self.part_output)
                } else {
                    (n, cap)
                };
                let factor = (self.retries + 1) * self.experiment.trial_budget(self);
                tokens += (((measured + self.warmup) * (n + cap) + prep * (m + o)) * factor) as u64;
                cost += (c.reserve(n, cap) * (measured + self.warmup) as f64
                    + c.reserve(m, o) * prep as f64)
                    * factor as f64;
            }
            (tokens, cost)
        });
        let (tokens, cost) = estimate.unzip();
        Ok(
            json!({"url":url.as_str(),"routes": self.routes.iter().map(|r|json!({"url":self.route_url(&r.base_url).expect("validated").as_str(),"model":r.model})).collect::<Vec<_>>(),"measured":measured*groups,"warmup":self.warmup*groups,"prep":prep*groups,"attempts":attempts,"tokens":tokens,
            "cost":cost.filter(|_| c.enabled),"groups":groups,"target_output":self.target_output,"max_output":self.max_output}),
        )
    }

    /// Context validation only. Never send a target or the remaining window as a cap.
    pub fn output_space(&self) -> usize {
        self.max_output.or(self.target_output).unwrap_or(1)
    }
}
