//! Independent hosts share a reviewed plan, not credentials or a listening coordinator.
use crate::{engine, metrics, output, plan::Plan};
use anyhow::{Context, Result, ensure};
use clap::Args;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, path::PathBuf, time::Duration};

#[derive(Args)]
pub struct Distribution {
    /// Total worker count. The plan's requests and concurrency are global.
    #[arg(long, requires_all = ["worker", "run_id"])]
    workers: Option<usize>,
    /// One-based index for this host.
    #[arg(long, requires = "workers")]
    worker: Option<usize>,
    /// Shared, unique label for this batch of worker reports.
    #[arg(long, requires = "workers")]
    run_id: Option<String>,
    /// Optional shared start time in Unix milliseconds, up to 24 hours ahead.
    #[arg(long, requires = "workers")]
    start_at_ms: Option<u64>,
}

#[derive(Serialize, Deserialize, PartialEq)]
struct Batch {
    id: String,
    version: String,
    plan_sha256: String,
    workers: usize,
    requests: usize,
    concurrency: usize,
    start_at_ms: Option<u64>,
}

#[derive(Serialize, Deserialize)]
pub struct Shard {
    batch: Batch,
    worker: usize,
}

fn share(total: usize, n: usize, index: usize) -> usize {
    total / n + usize::from(index <= total % n)
}

impl Distribution {
    pub fn partition(&self, p: &mut Plan) -> Result<Option<Shard>> {
        let Some(n) = self.workers else {
            return Ok(None);
        };
        let worker = self.worker.context("Missing --worker")?;
        let id = self.run_id.clone().context("Missing --run-id")?;
        ensure!(
            (2..=64).contains(&n)
                && (1..=n).contains(&worker)
                && !id.trim().is_empty()
                && id.len() <= 128,
            "Choose 2–64 workers, a valid worker number and a shared run ID"
        );
        ensure!(
            p.mode == "unique"
                && p.load == "concurrency"
                && p.levels.len() == 1
                && p.lengths.len() == 1
                && p.warmup == 0
                && p.retries == 0
                && p.routes.is_empty()
                && p.experiment.trials == 1
                && p.experiment.hold_trials == 0
                && p.experiment.search == "grid"
                && p.dataset.workflow.is_empty()
                && p.dataset.mix.is_empty()
                && !p.dataset.shuffle
                && !p.dataset.wrap
                && p.traffic.cancel_fraction == 0.
                && p.max_output.is_some(),
            "Workers need one fixed concurrency level, unique inputs or ordered JSONL, an output cap, no retries, warm-up, routes, simulated cancellations or extra trials"
        );
        ensure!(
            n <= p.levels[0] && p.levels[0] <= p.requests && p.requests <= 10_000,
            "Use workers <= concurrency <= requests <= 10000"
        );
        p.validate()?;
        let batch = Batch {
            id,
            version: env!("CARGO_PKG_VERSION").into(),
            plan_sha256: format!("{:x}", Sha256::digest(serde_json::to_vec(&p)?)),
            workers: n,
            requests: p.requests,
            concurrency: p.levels[0],
            start_at_ms: self.start_at_ms,
        };
        if !p.dataset.jsonl.is_empty() {
            let records: Vec<_> = p
                .dataset
                .jsonl
                .lines()
                .filter(|s| !s.trim().is_empty())
                .collect();
            ensure!(
                records.len() == p.requests,
                "Supply exactly one record per global request"
            );
            p.dataset.jsonl = records
                .into_iter()
                .skip(worker - 1)
                .step_by(n)
                .collect::<Vec<_>>()
                .join("\n");
        } else {
            let seed = p.experiment.workload_seed.unwrap_or(42);
            p.experiment.workload_seed =
                Some(seed.wrapping_add(((worker - 1) * p.requests) as u64));
        }
        p.requests = share(p.requests, n, worker);
        p.levels[0] = share(p.levels[0], n, worker);
        if p.budget > 0 {
            ensure!(p.budget >= n as u64, "Token budget must cover all workers");
            p.budget = p.budget / n as u64 + u64::from(worker as u64 <= p.budget % n as u64);
        }
        if p.spend > 0. {
            p.spend /= n as f64;
            ensure!(p.spend > 0., "Spend limit is too small to divide");
        }
        Ok(Some(Shard { batch, worker }))
    }

    pub async fn wait(&self) -> Result<()> {
        if let Some(start) = self.start_at_ms {
            let delay = start.saturating_sub(engine::now());
            ensure!(
                (1..=86_400_000).contains(&delay),
                "Choose a future start within 24 hours"
            );
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_millis(delay)) => {},
                _ = tokio::signal::ctrl_c() => anyhow::bail!("Cancelled before dispatch"),
            }
        }
        Ok(())
    }
}

#[derive(Args)]
pub struct Collect {
    /// One Studio report per worker in the same batch, in any order.
    #[arg(required = true, num_args = 2..=64)]
    reports: Vec<PathBuf>,
    /// Write the pooled JSON summary to a new file.
    #[arg(long)]
    out: Option<PathBuf>,
}

pub fn collect(args: Collect) -> Result<()> {
    let mut batch = None;
    let mut workers = BTreeMap::new();
    let (mut latency, mut ttft) = (vec![], vec![]);
    let (mut successful, mut graded, mut correct) = (0, 0, 0);
    for path in &args.reports {
        let run = crate::commands::report(path)?;
        let Shard { batch: b, worker } = serde_json::from_value(run["distributed"].clone())
            .context("Expected a distributed worker report")?;
        ensure!(
            b.workers == args.reports.len()
                && (1..=b.workers).contains(&worker)
                && batch.as_ref().is_none_or(|first| first == &b),
            "Missing workers or mismatched distributed batches"
        );
        ensure!(!workers.contains_key(&worker), "Duplicate worker {worker}");
        let rows = run["rows"].as_array().unwrap();
        ensure!(
            run["state"] == "completed"
                && rows.len() == share(b.requests, b.workers, worker)
                && run["plan"]["requests"] == rows.len()
                && run["plan"]["levels"] == json!([share(b.concurrency, b.workers, worker)])
                && rows
                    .iter()
                    .all(|r| r["phase"] == "measure" && r["status"].is_string()),
            "Worker {worker} did not complete its assigned requests"
        );
        let mut ok = 0;
        for row in rows {
            if row["grade"].is_string() {
                graded += 1;
                correct += usize::from(row["grade"] == "correct");
            }
            if row["status"] == "ok" {
                ok += 1;
                latency.extend(row["latency"].as_f64());
                ttft.extend(row["ttft"].as_f64());
            }
        }
        successful += ok;
        workers.insert(worker,json!({"measured":rows.len(),"successful":ok,"started_ms":run["id"],"elapsed_seconds":run["elapsed"]}));
        batch = Some(b);
    }
    let batch = batch.context("No reports")?;
    let result = json!({"batch":batch,"workers":workers,"measured":batch.requests,"successful":successful,
        "failed":batch.requests-successful,"latency_ms":metrics::dist(latency.into_iter()),"ttft_ms":metrics::dist(ttft.into_iter()),
        "graded":graded,"correct":correct,"graded_accuracy_pct":(graded>0).then(||100.*correct as f64/graded as f64),
        "requests_per_second":null,"note":"Independent worker clocks. Pooled latencies use successful requests. See each report for local rates."});
    if let Some(path) = args.out {
        output::prepare(&path)?;
        output::save_quiet(&path, &serde_json::to_vec_pretty(&result)?)?;
    }
    println!("{result}");
    Ok(())
}
