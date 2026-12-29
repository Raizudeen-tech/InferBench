use crate::{lab::Job, plan::Plan, sensors, workload::Counter};
use anyhow::{Result, anyhow};
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

// New runs only. Keep deserialization defaults for older Studio plans unchanged.
pub const DEFAULT_MAX_OUTPUT: usize = 5_120;
pub const DEFAULT_WINDOW: usize = 262_144;

pub struct Studio {
    pub db: Mutex<Connection>,
    pub current: Mutex<Option<Arc<Job>>>,
    pub dir: PathBuf,
    pub agent: bool,
    pub last_view: Mutex<Instant>,
    pub defaults: Plan,
}
pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
pub fn open(data_dir: &Path, agent: bool) -> Result<Arc<Studio>> {
    let dir = data_dir.join("tokenizers");
    fs::create_dir_all(&dir)?;
    let db = Connection::open(data_dir.join("studio.sqlite3"))?;
    db.execute_batch(
        "create table if not exists runs(id integer primary key,meta text,data text);
        create table if not exists presets(name text primary key,data text);",
    )?;
    Ok(Arc::new(Studio {
        db: Mutex::new(db),
        current: Mutex::new(None),
        dir,
        agent,
        last_view: Mutex::new(Instant::now()),
        defaults: Plan {
            name: "Quick chat".into(),
            requests: 1,
            max_output: Some(DEFAULT_MAX_OUTPUT),
            window: DEFAULT_WINDOW,
            timeout: if agent { 60 } else { 180 },
            ..Plan::default()
        },
    }))
}
/// Presets are also published by Studio and the agent tools. Execution always
/// validates the expanded plan, including any explicit overrides.
pub fn recipes() -> Value {
    json!({
        "smoke": {"name":"Quick chat","description":"Check connectivity and visible output.","settings":{"levels":[1],"requests":1,"lengths":[512],"mode":"unique"}},
        "long_context": {"name":"Long context","description":"Retrieve a passcode from the middle of a 100,000-token input.","settings":{"levels":[1],"requests":1,"lengths":[100000],"mode":"retention","depth":50}},
        "latency": {"name":"Latency","description":"Measure sequential replies after one warm-up.","settings":{"levels":[1],"requests":20,"warmup":1,"lengths":[512],"mode":"unique"}},
        "capacity": {"name":"Capacity","description":"Compare concurrency 1, 2 and 4 with a warm-up at each level.","settings":{"levels":[1,2,4],"requests":20,"warmup":1,"lengths":[512],"mode":"unique"}},
        "automatic": {"name":"Auto capacity","description":"Raise concurrency gradually, refine the boundary and confirm the highest passing level.","settings":{
            "levels":[1,2,3,4,5,6,7,8],"requests":20,"warmup":1,"lengths":[512],"mode":"unique",
            "stream":true,"usage":true,"duration":600,"ttft":2000,"tpot":50,
            "traffic":{"failure_limit":3},
            "experiment":{"search":"automatic","hold_trials":1,"vary_seed":true,"min_pass_pct":95,"max_error_pct":1}
        }},
        "cache": {"name":"Cache reuse","description":"Replay one prompt and check reported cache reads.","settings":{"levels":[1],"requests":5,"lengths":[2048],"mode":"identical"}}
    })
}

// Only the three known local model-list routes. Never reuse credentials,
// follow redirects, or send inference requests during discovery.
pub async fn discover() -> Value {
    let services = [
        ("Ollama", "Ollama", "http://127.0.0.1:11434"),
        ("LM Studio", "OpenAI compatible", "http://127.0.0.1:1234/v1"),
        ("vLLM", "OpenAI compatible", "http://127.0.0.1:8000/v1"),
    ];
    let results = futures_util::future::join_all(services.map(probe)).await;
    json!({"servers":results.into_iter().flatten().collect::<Vec<_>>()})
}

async fn probe((label, provider, base_url): (&str, &str, &str)) -> Option<Value> {
    let p = Plan {
        provider: provider.into(),
        base_url: base_url.into(),
        ..Plan::default()
    };
    let mut ids = model_list(&p, Duration::from_secs(2)).await.ok()?;
    let models = ids.as_array_mut()?;
    let total = models.len();
    models.truncate(100);
    Some(
        json!({"label":label,"target":{"provider":provider,"base_url":base_url},"models":ids,"total":total}),
    )
}

pub async fn models(p: &Plan) -> Result<Value> {
    model_list(p, Duration::from_secs(10)).await
}
async fn model_list(p: &Plan, timeout: Duration) -> Result<Value> {
    let url = p.url()?.join(if p.ollama() {
        "tags"
    } else if crate::providers::suffix(p).is_some() {
        "models"
    } else {
        "../models"
    })?;
    let mut response = p
        .client()?
        .get(url)
        .timeout(timeout)
        .send()
        .await
        .map_err(|_| anyhow!("Cannot connect to the model list"))?;
    if !response.status().is_success() {
        return Err(anyhow!(
            "Model list returned {}. You can still enter the model ID manually.",
            response.status()
        ));
    }
    let mut bytes = vec![];
    while let Some(b) = response
        .chunk()
        .await
        .map_err(|_| anyhow!("Model list read failed"))?
    {
        if b.len() + bytes.len() > 4 * 1024 * 1024 {
            return Err(anyhow!("Model list too large"));
        }
        bytes.extend_from_slice(&b)
    }
    let v: Value =
        serde_json::from_slice(&bytes).map_err(|_| anyhow!("Expected model list JSON"))?;
    let (key, field) = if p.ollama() {
        ("models", "name")
    } else {
        ("data", "id")
    };
    let ids: Vec<_> = v[key]
        .as_array()
        .ok_or_else(|| anyhow!("Invalid model list"))?
        .iter()
        .filter_map(|m| m[field].as_str())
        .filter(|m| !m.trim().is_empty() && m.len() <= 256 && !m.contains(char::is_control))
        .collect();
    Ok(json!(ids))
}
pub fn prepare(dir: &Path, p: &mut Plan) -> Result<(Value, Counter)> {
    prepare_with_counter(dir, p, None)
}
pub fn prepare_with_counter(
    dir: &Path,
    p: &mut Plan,
    supplied: Option<Counter>,
) -> Result<(Value, Counter)> {
    if p.mode == "static" {
        p.lengths = vec![1]
    }
    let c = match supplied {
        Some(c) => c,
        None => Counter::load(dir, &p.tokenizer)?,
    };
    p.model = p.model.trim().to_string();
    p.document_tokens = crate::providers::document_tokens(p, &c);
    crate::dataset::prepare(p, &c)?;
    let mut v = p.validate()?;
    let w = crate::workload::Work {
        p,
        counter: &c,
        group: 1,
        trial: 1,
        target: p.lengths[0],
        salt: p.experiment.workload_seed.unwrap_or_else(now),
    };
    let sample = w.prompt(0, "measure", "");
    let local = c.messages(&sample.messages)
        + p.dataset
            .flow
            .as_ref()
            .and_then(|flow| flow.steps[0].tool.as_ref())
            .map_or(0, |t| t.schema_tokens(&c));
    if p.mode == "static" {
        p.lengths = vec![local.max(1)];
        v = p.validate()?;
    }
    let overhead = 4 * sample.messages.len() + 3 + p.document_tokens;
    if local + overhead + p.output_space() > p.window
        || (p.mode != "progressive"
            && p.dataset.flow.is_none()
            && p.lengths
                .iter()
                .any(|n| n + overhead + p.output_space() > p.window))
    {
        return Err(anyhow!(
            "Leave space in the context window for chat formatting and the reply",
        ));
    }
    v["content_tokens"] = json!(local);
    v["document_tokens"] = json!(p.document_tokens);
    v["hooks"] = json!(p.hooks);
    v["dataset_hash"] = json!(p.dataset.hash);
    if let Some(flow) = &p.dataset.flow {
        v["sessions_per_trial"] = json!(p.requests);
        v["max_steps_per_session"] = json!(flow.depth);
        v["simulated_tools"] = json!(flow.steps.iter().filter(|s| s.tool.is_some()).count());
    }
    v["trials"] = json!(p.experiment.trials);
    v["first_reservation"] = json!(p.max_output.map(|cap| local + overhead + cap));
    Ok((v, c))
}
pub fn begin(s: &Studio, id: u64, mut p: Plan) -> Result<Arc<Job>> {
    let (preview, counter) = prepare(&s.dir, &mut p)?;
    let job = Arc::new(Job::new(id, p, preview, counter)?);
    {
        let mut curr = s.current.lock().unwrap();
        if let Some(active) = curr.as_ref()
            && active.live.lock().unwrap().elapsed == 0.
        {
            return Err(anyhow!("A benchmark is already running"));
        }
        *curr = Some(job.clone())
    }
    Ok(job)
}
pub async fn execute(s: Arc<Studio>, job: Arc<Job>) -> Value {
    let id = job.id;
    let sampling = if job.p.monitor || !job.p.prom_url.is_empty() {
        Some(tokio::spawn(sensors::monitor(job.clone())))
    } else {
        None
    };
    if tokio::spawn(job.clone().run()).await.is_err() {
        let mut l = job.live.lock().unwrap();
        l.state = "failed";
        l.detail = "Worker failed".into();
        l.elapsed = job.time();
    }
    if let Some(handle) = sampling {
        handle.abort()
    }
    let mut data = job.snapshot(0, 0, true);
    crate::experiment::annotate(&mut data, &job.p);
    data["energy"] = sensors::energy(&data);
    let rows = data["rows"].as_array().unwrap();
    let meta = json!({"id":id,"name":job.p.name,"model":job.p.model,"mode":job.p.mode,"state":data["state"],
            "elapsed":data["elapsed"],"ok":rows.iter().filter(|r|r["phase"]=="measure" && r["status"]=="ok").count(),"total":rows.iter().filter(|r|r["phase"]=="measure").count()});
    let db = s.db.lock().unwrap();
    if db
        .execute(
            "insert into runs values (?1,?2,?3)",
            params![
                id,
                serde_json::to_string(&meta).unwrap(),
                serde_json::to_string(&data).unwrap()
            ],
        )
        .is_err()
    {
        let mut live = job.live.lock().unwrap();
        live.detail
            .push_str(" · History save failed. Export this run now.");
        data["detail"] = json!(live.detail);
        data["history_saved"] = json!(false);
    }
    data
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{Json, Router, http::HeaderMap, response::Redirect, routing::get};

    #[tokio::test]
    async fn probe_uses_only_anonymous_model_lists_and_ignores_redirects() {
        let server = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let base = format!("http://{}", server.local_addr().unwrap());
        let router = Router::new()
            .route("/api/tags",get(|h:HeaderMap| async move {
                assert!(!h.contains_key("authorization"));
                Json(json!({"models":[{"name":"local"},{"name":" "},{"name":"invalid\ntext"}]}))
            }))
            .route("/v1/models",get(|h:HeaderMap| async move {
                assert!(!h.contains_key("authorization"));
                Json(json!({"data":(0..102).map(|n|json!({"id":format!("model-{n}")})).collect::<Vec<_>>()}))
            }))
            .route("/redirect/models",get(|| async { Redirect::temporary("/v1/models") }));
        let handle = tokio::spawn(async move { axum::serve(server, router).await });
        let tags = probe(("test", "Ollama", &base)).await.unwrap();
        assert_eq!(tags["models"], json!(["local"]));
        let models = probe(("test", "OpenAI compatible", &format!("{base}/v1")))
            .await
            .unwrap();
        assert_eq!(models["total"], 102);
        assert_eq!(models["models"].as_array().unwrap().len(), 100);
        assert!(
            probe(("test", "OpenAI compatible", &format!("{base}/redirect")))
                .await
                .is_none()
        );
        handle.abort();
    }
}
pub fn control(s: &Studio, v: &Value) -> Result<Value> {
    let lock = s.current.lock().unwrap();
    let job = lock
        .as_ref()
        .filter(|j| v["id"] == j.id)
        .ok_or_else(|| anyhow!("Run changed"))?;
    let mut l = job.live.lock().unwrap();
    l.state = match (l.state, v["action"].as_str()) {
        ("running", Some("pause")) => "paused",
        ("paused", Some("resume")) => "running",
        ("paused" | "running" | "ending", Some("stop")) => "stopping",
        _ => return Err(anyhow!("This run has already changed state")),
    };
    Ok(json!({"state":l.state}))
}
