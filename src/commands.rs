//! Native entry points for the same plans and summaries used by Studio.
use crate::{
    agent::summary,
    engine, output,
    plan::Plan,
    workload::{Counter, message},
};
use anyhow::{Context, Result, ensure};
use clap::Args;
use serde_json::{Value, json};
use std::{
    env, fs,
    io::{self, Write},
    path::{Path, PathBuf},
    time::Instant,
};

#[derive(Args)]
pub struct Experiment {
    #[command(flatten)]
    distribution: crate::distributed::Distribution,
    /// JSON object using Studio plan fields. No credentials or server hooks.
    #[arg(long)]
    config: PathBuf,
    /// Replace inline records with a local JSONL file.
    #[arg(long, conflicts_with = "workflow")]
    dataset: Option<PathBuf>,
    /// Grade each labeled dataset record once, with no wrapping or warm-up.
    #[arg(long, requires = "dataset")]
    quality: bool,
    /// Local reply-dependent session graph with optional simulated tools.
    #[arg(long)]
    workflow: Option<PathBuf>,
    /// Use a local tokenizer.json, pinned in the report by SHA-256.
    #[arg(long)]
    tokenizer: Option<PathBuf>,
    #[arg(long)]
    api_key_env: Option<String>,
    #[arg(long)]
    dry_run: bool,
    #[arg(long, required_unless_present = "dry_run")]
    out: Option<PathBuf>,
    #[arg(long)]
    html: Option<PathBuf>,
    #[arg(long, default_value = "runs")]
    data_dir: PathBuf,
}
fn key(name: Option<String>) -> Result<String> {
    match name {
        None => Ok(String::new()),
        Some(name) => env::var(name)
            .ok()
            .filter(|s| !s.trim().is_empty())
            .context("Missing API key environment variable"),
    }
}
fn read(path: &Path, limit: u64) -> Result<String> {
    ensure!(
        fs::metadata(path)?.len() <= limit,
        "Input file exceeds {limit} bytes"
    );
    Ok(fs::read_to_string(path)?)
}
pub async fn experiment(args: Experiment) -> Result<()> {
    use sha2::{Digest, Sha256};
    let mut p: Plan =
        serde_json::from_str(&read(&args.config, 10_000_000)?).context("Invalid experiment")?;
    ensure!(
        p.key.is_empty(),
        "Use --api-key-env instead of inline credentials"
    );
    ensure!(
        p.routes.is_empty() || args.api_key_env.is_none(),
        "Multiple routes cannot use an API key"
    );
    ensure!(
        p.hooks.ready_seconds == 0 && !p.hooks.reset_cache && !p.hooks.profiler,
        "Enable server controls explicitly in Studio"
    );
    if let Some(path) = args.dataset {
        p.dataset.jsonl = read(&path, 8_000_000)?;
    }
    if args.quality {
        p.dataset.quality = true;
        p.requests = p
            .dataset
            .jsonl
            .lines()
            .filter(|line| !line.trim().is_empty())
            .count();
    }
    if let Some(path) = args.workflow {
        p.dataset.workflow = read(&path, 1_000_000)?;
    }
    let dir = args.data_dir.join("tokenizers");
    let local = if let Some(path) = args.tokenizer {
        let raw = read(&path, 64 * 1024 * 1024)?;
        let counter = Counter::parse(raw.as_bytes())?;
        p.tokenizer = format!("{:x}", Sha256::digest(raw.as_bytes()));
        Some((raw, counter))
    } else {
        None
    };
    let shard = args.distribution.partition(&mut p)?;
    let (mut preview, _) =
        engine::prepare_with_counter(&dir, &mut p, local.as_ref().map(|(_, c)| c.clone()))?;
    if let Some(meta) = &shard {
        preview["distributed"] = json!(meta);
    }
    println!("{preview}");
    if args.dry_run {
        return Ok(());
    }
    let out = args.out.context("Choose --out")?;
    output::prepare(&out)?;
    if let Some(html) = &args.html {
        ensure!(html != &out, "Choose distinct output paths");
        output::prepare(html)?;
    }
    p.key = key(args.api_key_env)?;
    let s = engine::open(&args.data_dir, false)?;
    if let Some((raw, _)) = local {
        let path = dir.join(&p.tokenizer);
        if !path.exists() {
            output::save(&path, raw.as_bytes())?;
        }
        ensure!(
            fs::read(path)? == raw.as_bytes(),
            "Stored tokenizer differs from the pinned file"
        );
    }
    args.distribution.wait().await?;
    let job = engine::begin(&s, engine::now(), p)?;
    let run = engine::execute(s.clone(), job.clone());
    tokio::pin!(run);
    let mut data = tokio::select! {
        data=&mut run=>data,
        _=tokio::signal::ctrl_c()=>{
            let _=engine::control(&s,&json!({"id":job.id,"action":"stop"}));
            run.await
        }
    };
    if let Some(meta) = shard {
        data["distributed"] = json!(meta);
    }
    let raw = serde_json::to_string(&data)?;
    output::save(&out, raw.as_bytes())?;
    if let Some(html) = args.html {
        output::save(&html, output::studio_dashboard(&raw).as_bytes())?;
    }
    println!("{}", summary::summarize(&data));
    ensure!(
        data["state"] == "completed",
        "Experiment did not complete. Inspect the saved report"
    );
    Ok(())
}

#[derive(Args)]
pub struct Analyze {
    report: PathBuf,
    #[arg(long)]
    baseline: Option<PathBuf>,
    #[arg(long)]
    min_successes: Option<u64>,
    /// Require a complete, fully graded run with at least this percentage correct.
    #[arg(long)]
    min_accuracy_pct: Option<f64>,
    #[arg(long)]
    max_p95_ms: Option<f64>,
    #[arg(long)]
    max_error_pct: Option<f64>,
    #[arg(long, requires = "baseline")]
    max_throughput_loss_pct: Option<f64>,
    #[arg(long)]
    min_capacity: Option<u64>,
}
pub(crate) fn report(path: &Path) -> Result<Value> {
    let data: Value = serde_json::from_str(&fs::read_to_string(path)?)?;
    ensure!(
        matches!(data["schema_version"].as_u64(), Some(2 | 3))
            && data["rows"].is_array()
            && data["plan"].is_object(),
        "Expected a Studio v2 or v3 report"
    );
    Ok(data)
}
pub fn analyze(args: Analyze) -> Result<()> {
    let run = report(&args.report)?;
    let result = summary::summarize(&run);
    let s = &result["summary"];
    let baseline = args.baseline.map(|b| report(&b)).transpose()?;
    let comparison = baseline.as_ref().map(|old| summary::compare(old, &run));
    println!("{}", json!({"result":result,"comparison":comparison}));
    let thresholds = [
        args.min_accuracy_pct,
        args.max_p95_ms,
        args.max_error_pct,
        args.max_throughput_loss_pct,
    ];
    if thresholds.iter().all(Option::is_none)
        && args.min_successes.is_none()
        && args.min_capacity.is_none()
    {
        return Ok(());
    }
    ensure!(
        thresholds
            .iter()
            .flatten()
            .all(|n| n.is_finite() && *n >= 0.)
            && args.min_accuracy_pct.is_none_or(|n| n <= 100.)
            && args.max_error_pct.is_none_or(|n| n <= 100.)
            && args.max_throughput_loss_pct.is_none_or(|n| n <= 100.),
        "Use nonnegative thresholds and percentages up to 100"
    );
    ensure!(run["state"] == "completed", "Incomplete report");
    let ok = s["successful"]
        .as_u64()
        .context("Missing successful count")?;
    let n = s["measured"].as_u64().unwrap_or(0) + s["dropped"].as_u64().unwrap_or(0);
    ensure!(
        n > 0 && ok >= args.min_successes.unwrap_or_default(),
        "Insufficient samples"
    );
    if let Some(limit) = args.min_accuracy_pct {
        let graded = s["grades"]
            .as_object()
            .context("Missing grades")?
            .values()
            .filter_map(Value::as_u64)
            .sum::<u64>();
        ensure!(
            graded == n && run["preview"]["measured"] == n,
            "Expected every planned request to be graded"
        );
        ensure!(
            s["graded_accuracy_pct"]
                .as_f64()
                .is_some_and(|pct| pct >= limit),
            "Accuracy below required minimum"
        );
    }
    if let Some(limit) = args.max_error_pct {
        ensure!(
            100. * (n - ok) as f64 / n as f64 <= limit,
            "Error budget exceeded"
        );
    }
    if let Some(limit) = args.max_p95_ms {
        ensure!(
            s["latency_ms"]["p95"]
                .as_f64()
                .context("Missing P95 latency")?
                <= limit,
            "P95 latency limit exceeded"
        );
    }
    if let Some(min) = args.min_capacity {
        let levels = run["experiment"]["capacity"]
            .as_array()
            .context("No capacity observations")?;
        ensure!(
            !levels.is_empty()
                && levels
                    .iter()
                    .all(|level| level["concurrency"].as_u64().is_some_and(|v| v >= min)),
            "Insufficient confirmed capacity"
        );
    }
    if let Some(loss) = args.max_throughput_loss_pct {
        let cmp = comparison.context("Missing baseline")?;
        ensure!(
            cmp["baseline_state"] == "completed"
                && cmp["different_settings"]
                    .as_array()
                    .is_some_and(Vec::is_empty)
                && run["plan"]["redacted"] != true
                && baseline
                    .as_ref()
                    .is_some_and(|r| r["plan"]["redacted"] != true),
            "Baseline incomplete, redacted or workload settings differ"
        );
        let prev = cmp["baseline"]["output_tokens_per_second"]
            .as_f64()
            .filter(|v| *v > 0.)
            .context("Missing positive baseline throughput")?;
        let rate = s["output_tokens_per_second"]
            .as_f64()
            .context("Missing output throughput")?;
        ensure!(
            rate >= prev * (1. - loss / 100.),
            "Output throughput regression"
        );
    }
    Ok(())
}

#[derive(Args)]
pub struct Chat {
    #[arg(long)]
    base_url: String,
    #[arg(long)]
    model: String,
    #[arg(long)]
    api_key_env: Option<String>,
    #[arg(long, default_value_t = 512)]
    max_output: usize,
    #[arg(long, default_value_t = 16)]
    max_turns: usize,
}
pub async fn chat(args: Chat) -> Result<()> {
    ensure!((1..=100).contains(&args.max_turns), "Use 1–100 turns");
    let mut p = Plan {
        base_url: args.base_url,
        model: args.model,
        max_output: Some(args.max_output),
        key: key(args.api_key_env)?,
        ..Default::default()
    };
    p.validate()?;
    let client = p.client()?;
    let url = p.url()?;
    let counter = Counter::default();
    let mut history = Vec::new();
    for _ in 0..args.max_turns {
        print!("You (/quit to exit)> ");
        io::stdout().flush()?;
        let mut line = String::new();
        if io::stdin().read_line(&mut line)? == 0 || line.trim() == "/quit" {
            break;
        }
        if line.trim().is_empty() {
            continue;
        }
        history.push(message("user", line.trim()));
        ensure!(
            counter.messages(&history) + 4 * history.len() + 3 + args.max_output <= p.window,
            "Estimated context window reached"
        );
        let bytes = serde_json::to_vec(&p.body(&history, p.max_output))?;
        let mut r =
            crate::runner::measure_mode(&client, &url, bytes, Instant::now(), false, true, true)
                .await;
        ensure!(
            r.status == "ok",
            "Request failed ({}, {:?})",
            r.status,
            r.error
        );
        r.finish_metrics(&counter);
        println!(
            "{}",
            r.text
                .chars()
                .filter(|c| !c.is_control() || matches!(c, '\n' | '\t'))
                .collect::<String>()
        );
        println!(
            "{}",
            json!({"first_visible_ms":r.ttft(),"latency_ms":r.latency(),"tpot_ms":r.tpot(),
                "visible_tokens":r.output_tokens,"delivery":r.diagnostics.delivery})
        );
        history.push(message("assistant", &r.text));
    }
    Ok(())
}
