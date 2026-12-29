//! Repeated observations are independent trial rates, never averages of percentiles.
use crate::{lab::Job, plan::Plan};
use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(default, deny_unknown_fields)]
pub struct ExperimentPlan {
    pub trials: usize,
    pub cooldown_seconds: f64,
    pub workload_seed: Option<u64>,
    pub vary_seed: bool,
    pub confidence_pct: f64,
    pub min_trials: usize,
    pub min_pass_pct: f64,
    pub max_error_pct: f64,
    pub latency_ms: Option<f64>,
    pub search: String,
    pub search_budget: usize,
    pub hold_trials: usize,
    pub slice_seconds: f64,
}
impl Default for ExperimentPlan {
    fn default() -> Self {
        Self {
            trials: 1,
            cooldown_seconds: 0.,
            workload_seed: None,
            vary_seed: false,
            confidence_pct: 0.,
            min_trials: 3,
            min_pass_pct: 95.,
            max_error_pct: 1.,
            latency_ms: None,
            search: "grid".into(),
            search_budget: 0,
            hold_trials: 0,
            slice_seconds: 5.,
        }
    }
}
// Before the first miss, double the load. After a miss, bisect the
// remaining untested interval. Index hi is exclusive.
fn automatic_index(lo: usize, hi: usize, count: usize) -> usize {
    if hi < count {
        (lo + hi) / 2
    } else if lo == 0 {
        0
    } else {
        (2 * lo - 1).min(count - 1)
    }
}

// Follow both possible branches for the preview. Each candidate is visited
// once in this decision tree, even though execution takes only one path.
fn automatic_budget(lo: usize, hi: usize, count: usize) -> usize {
    if lo >= hi {
        return 0;
    }
    let i = automatic_index(lo, hi, count);
    1 + automatic_budget(lo, i, count).max(automatic_budget(i + 1, hi, count))
}

impl ExperimentPlan {
    pub fn trial_budget(&self, p: &Plan) -> usize {
        self.levels_per_target(p) * self.trials + self.hold_trials
    }
    pub fn levels_per_target(&self, p: &Plan) -> usize {
        if self.search == "paired" {
            1
        } else if self.search == "automatic" {
            automatic_budget(0, p.levels.len(), p.levels.len())
        } else if self.search == "bayesian" && self.search_budget > 0 {
            self.search_budget
        } else {
            p.levels.len()
        }
    }
    pub fn validate(&self, p: &Plan) -> Result<()> {
        ensure!(
            (1..=100).contains(&self.trials)
                && (0.0..=3600.).contains(&self.cooldown_seconds)
                && (0.1..=86400.).contains(&self.slice_seconds),
            "Use 1–100 trials, cooldown 0–3600 s and slices 0.1–86400 s"
        );
        ensure!(
            self.workload_seed
                .is_none_or(|n| n <= 9_007_199_254_740_991),
            "Choose a safe nonnegative integer workload seed"
        );
        ensure!(
            (0.0..=100.).contains(&self.confidence_pct)
                && (0.0..=100.).contains(&self.max_error_pct)
                && (0.0..=100.).contains(&self.min_pass_pct)
                && self.latency_ms.is_none_or(|n| n > 0.),
            "Check percentages and the end-to-end limit"
        );
        ensure!(
            self.confidence_pct == 0. || (3..=self.trials).contains(&self.min_trials),
            "Convergence needs at least three trials within the trial limit"
        );
        ensure!(
            matches!(
                self.search.as_str(),
                "grid" | "paired" | "adaptive" | "bayesian" | "automatic"
            ),
            "Unknown search strategy"
        );
        ensure!(
            self.search_budget == 0
                || (self.search == "bayesian" && self.search_budget <= p.levels.len()),
            "Set a Bayesian search budget up to the number of levels or use zero for all levels"
        );
        ensure!(
            self.search != "paired" || p.levels.len() == p.lengths.len(),
            "Pair one input length with each concurrency"
        );
        ensure!(
            self.hold_trials == 0
                || (self.hold_trials <= 100
                    && matches!(self.search.as_str(), "adaptive" | "bayesian" | "automatic")),
            "Use up to 100 confirmation trials with automatic, adaptive or Bayesian search"
        );
        if self.search == "automatic" {
            ensure!(
                self.hold_trials > 0
                    && self.min_pass_pct > 0.
                    && p.levels.iter().copied().eq(1..=p.levels.len())
                    && p.lengths.len() == 1
                    && p.duration > 0
                    && p.max_output.is_some()
                    && p.warmup > 0
                    && p.requests >= 2
                    && p.routes.is_empty(),
                "Automatic search needs consecutive levels from 1, a single endpoint and input length, a warm-up, positive pass target, confirmation, duration and completion cap"
            );
        }
        if matches!(self.search.as_str(), "adaptive" | "bayesian" | "automatic") {
            ensure!(
                p.levels.windows(2).all(|w| w[0] < w[1])
                    && p.levels.len() > 1
                    && p.stream
                    && p.requests >= *p.levels.last().unwrap()
                    && matches!(p.load.as_str(), "concurrency" | "stress")
                    && matches!(p.mode.as_str(), "unique" | "sweep" | "static"),
                "Capacity search needs increasing concurrency levels, streaming, and at least one request per slot in a fixed-concurrency workload"
            );
        }
        Ok(())
    }
}

// Two-sided 95% Student t critical values. Round degrees of freedom down for larger samples.
fn critical(df: usize) -> f64 {
    const T: [f64; 31] = [
        0., 12.7062, 4.3027, 3.1825, 2.7765, 2.5706, 2.4469, 2.3647, 2.3060, 2.2622, 2.2282,
        2.2010, 2.1789, 2.1604, 2.1448, 2.1315, 2.1199, 2.1099, 2.1010, 2.0931, 2.0860, 2.0796,
        2.0739, 2.0687, 2.0639, 2.0596, 2.0556, 2.0519, 2.0485, 2.0453, 2.0423,
    ];
    match df {
        0..=30 => T[df],
        31..=39 => T[30],
        40..=59 => 2.0211,
        60..=79 => 2.0003,
        _ => 1.9901,
    }
}
fn estimate(values: &[f64]) -> Value {
    let n = values.len();
    let mean = (n > 0).then(|| values.iter().sum::<f64>() / n as f64);
    let variance = (n > 1).then(|| {
        values
            .iter()
            .map(|v| (v - mean.unwrap()).powi(2))
            .sum::<f64>()
            / (n - 1) as f64
    });
    let half = variance.map(|v| critical(n - 1) * (v / n as f64).sqrt());
    json!({"count":n,"mean":mean,"variance":variance,"stddev":variance.map(f64::sqrt),
        "low":half.map(|h|mean.unwrap()-h),"high":half.map(|h|mean.unwrap()+h)})
}
fn meets_limits(row: &Value, ttft: f64, tpot: f64, latency: Option<f64>) -> Option<bool> {
    let first = row["ttft"].as_f64()?;
    let per_token = row["tpot"].as_f64()?;
    let end_to_end = match latency {
        Some(limit) => row["latency"].as_f64()? <= limit,
        None => true,
    };
    Some(first <= ttft && per_token <= tpot && end_to_end)
}

pub fn meets_report_limits(row: &Value, plan: &Value) -> Option<bool> {
    meets_limits(
        row,
        plan["ttft"].as_f64()?,
        plan["tpot"].as_f64()?,
        plan["experiment"]["latency_ms"].as_f64(),
    )
}

fn trial_result(rows: &[&Value], p: &Plan, trial: usize) -> Value {
    let mut first = f64::INFINITY;
    let mut last = 0.0_f64;
    let (mut measured, mut successful, mut pass, mut unknown, mut dropped) =
        (0usize, 0usize, 0usize, 0usize, 0usize);
    let mut output = Some(0u64);
    for r in rows {
        if r["phase"] == "drop" && r["purpose"] == "measure" {
            dropped += 1;
            continue;
        }
        if r["phase"] != "measure" {
            continue;
        }
        measured += 1;
        first = first.min(r["start_ms"].as_f64().unwrap_or(first));
        last = last.max(r["end_ms"].as_f64().unwrap_or(last));
        if r["status"] != "ok" {
            continue;
        }
        successful += 1;
        output = output.zip(r["output_tokens"].as_u64()).map(|(a, b)| a + b);
        match meets_limits(r, p.ttft, p.tpot, p.experiment.latency_ms) {
            Some(true) => pass += 1,
            Some(false) => (),
            None => unknown += 1,
        }
    }
    let seconds = ((last - first) / 1000.).max(0.);
    let rate = |n: usize| (seconds > 0.).then(|| n as f64 / seconds);
    let offered = measured + dropped;
    let share = |n: usize| (offered > 0).then(|| 100. * n as f64 / offered as f64);
    let errors = share(offered - successful);
    let fraction = share(pass).filter(|_| unknown == 0);
    let qualified = successful > 0
        && p.dataset.flow.is_none()
        && seconds > 0.
        && offered == p.requests
        && fraction.is_some_and(|v| v >= p.experiment.min_pass_pct)
        && errors.is_some_and(|v| v <= p.experiment.max_error_pct);
    json!({"trial":trial,"measured":measured,"successful":successful,"dropped":dropped,"unknown":unknown,"seconds":seconds,
        "requests_per_second":rate(successful),"output_tokens_per_second":output.and_then(|n|rate(n as usize)),
        "goodput":rate(pass).filter(|_|unknown==0),"pass_pct":fraction,"error_pct":errors,"qualified":qualified})
}
fn interval(trials: &[Value], key: &str) -> Value {
    estimate(
        &trials
            .iter()
            .filter_map(|r| r[key].as_f64())
            .collect::<Vec<_>>(),
    )
}
fn converged(trials: &[Value], p: &Plan) -> bool {
    let x = &p.experiment;
    if x.confidence_pct == 0.
        || trials.len() < x.min_trials
        || trials.iter().any(|v| v["successful"] != p.requests)
    {
        return false;
    }
    let ci = interval(trials, "requests_per_second");
    ci["count"] == trials.len()
        && ci["mean"].as_f64().is_some_and(|m| {
            m > 0. && (ci["high"].as_f64().unwrap() - m) * 100. / m <= x.confidence_pct
        })
}

// Finite-domain Gaussian process upper confidence bound on log concurrency.
// Cholesky factorization avoids inverting a nearly singular covariance matrix.
fn next_candidate(levels: &[usize], observations: &[(usize, f64)]) -> Option<usize> {
    let n = observations.len();
    if n == 0 {
        return Some(0);
    }
    let kernel =
        |i: usize, j: usize| (-0.5 * (levels[i] as f64 / levels[j] as f64).log2().powi(2)).exp();
    let mut l = vec![vec![0.; n]; n];
    for i in 0..n {
        for j in 0..=i {
            let v = kernel(observations[i].0, observations[j].0)
                - (0..j).map(|k| l[i][k] * l[j][k]).sum::<f64>();
            l[i][j] = if i == j {
                (v + 0.01).sqrt()
            } else {
                v / l[j][j]
            };
        }
    }
    let solve = |mut b: Vec<f64>| {
        for i in 0..n {
            b[i] = (b[i] - (0..i).map(|k| l[i][k] * b[k]).sum::<f64>()) / l[i][i];
        }
        b
    };
    let scale = observations.iter().map(|o| o.1).fold(1., f64::max);
    let y = solve(observations.iter().map(|o| o.1 / scale).collect());
    let acquisition = |i: usize| {
        let k = solve(observations.iter().map(|o| kernel(i, o.0)).collect());
        let mean = k.iter().zip(&y).map(|(a, b)| a * b).sum::<f64>();
        mean + 2. * (1. - k.iter().map(|v| v * v).sum::<f64>()).max(0.).sqrt()
    };
    (0..levels.len())
        .filter(|i| !observations.iter().any(|o| o.0 == *i))
        .max_by(|&a, &b| acquisition(a).total_cmp(&acquisition(b)))
}
impl Job {
    pub(crate) async fn experiment(&self) {
        let profiling = match self.prepare_server().await {
            Ok(active) => active,
            Err(message) => {
                self.halt(message.into());
                return;
            }
        };
        self.trials().await;
        if profiling && !self.finish_server().await {
            self.halt("Server profiler stop failed. Check the server.".into());
        }
    }
    async fn trials(&self) {
        let p = &self.p;
        let x = &p.experiment;
        let mut group = 0;
        for (li, &target) in p.lengths.iter().enumerate() {
            let mut observations = vec![];
            let mut best = 0;
            let (mut lo, mut hi) = (
                0,
                if x.search == "automatic" {
                    p.levels.len()
                } else {
                    x.levels_per_target(p)
                },
            );
            while lo < hi {
                let idx = match x.search.as_str() {
                    "paired" => li,
                    "automatic" => automatic_index(lo, hi, p.levels.len()),
                    "adaptive" => {
                        if lo == 0 {
                            0
                        } else {
                            (lo + hi) / 2
                        }
                    }
                    "bayesian" => match next_candidate(&p.levels, &observations) {
                        Some(i) => i,
                        None => break,
                    },
                    _ => lo,
                };
                group += 1;
                let mut trials = vec![];
                for t in 1..=x.trials {
                    if self.halted() || (t > 1 && !self.wait(x.cooldown_seconds).await) {
                        return;
                    }
                    let before = self.live.lock().unwrap().rows.len();
                    self.run_group(group, target, p.levels[idx], t).await;
                    if self.halted() {
                        return;
                    }
                    let live = self.live.lock().unwrap();
                    trials.push(trial_result(
                        &live.rows[before..].iter().collect::<Vec<_>>(),
                        p,
                        t,
                    ));
                    if converged(&trials, p) {
                        break;
                    }
                }
                let pass = trials.iter().all(|r| r["qualified"] == true);
                if pass {
                    best = best.max(p.levels[idx]);
                }
                match x.search.as_str() {
                    "paired" => break,
                    "adaptive" | "automatic" => {
                        if pass {
                            lo = idx + 1
                        } else {
                            hi = idx
                        }
                    }
                    "bayesian" => {
                        let score = if pass {
                            interval(&trials, "goodput")["mean"]
                                .as_f64()
                                .unwrap_or_default()
                        } else {
                            0.
                        };
                        observations.push((idx, score));
                        lo += 1;
                    }
                    _ => lo += 1,
                }
            }
            // A separate group keeps the confirmation sample independent of selection.
            if best > 0 && x.hold_trials > 0 {
                group += 1;
                for t in 1..=x.hold_trials {
                    if !self.wait(x.cooldown_seconds).await {
                        return;
                    }
                    self.run_group(group, target, best, x.trials + t).await;
                    if self.halted() {
                        return;
                    }
                }
            }
        }
    }
}

pub fn annotate(report: &mut Value, p: &Plan) {
    let rows = report["rows"].as_array().unwrap();
    let mut groups: BTreeMap<u64, BTreeMap<u64, Vec<&Value>>> = BTreeMap::new();
    let mut bins: BTreeMap<u64, Vec<&Value>> = BTreeMap::new();
    let slice = p.experiment.slice_seconds * 1000.;
    for r in rows {
        let group = r["group"].as_u64().unwrap_or(1);
        groups
            .entry(group)
            .or_default()
            .entry(r["trial"].as_u64().unwrap_or(1))
            .or_default()
            .push(r);
        if r["phase"] == "measure" {
            bins.entry((r["start_ms"].as_f64().unwrap_or(0.) / slice) as u64)
                .or_default()
                .push(r);
        }
    }
    let mut capacity: BTreeMap<u64, Option<u64>> = BTreeMap::new();
    let mut results = vec![];
    let mut candidates: BTreeMap<u64, Vec<(usize, f64, f64)>> = BTreeMap::new();
    for (group, by_trial) in groups {
        let row = by_trial.values().next().unwrap()[0];
        let level = row["concurrency"].as_u64().unwrap_or(1);
        let target = row["target"].as_u64().unwrap_or(0);
        let hold = row["trial"].as_u64().unwrap_or(1) > p.experiment.trials as u64;
        let latency = crate::metrics::dist(
            by_trial
                .values()
                .flatten()
                .filter(|r| r["phase"] == "measure" && r["status"] == "ok")
                .filter_map(|r| r["latency"].as_f64()),
        )
        .map(|d| d.p95);
        let trials = by_trial
            .into_iter()
            .map(|(t, rows)| trial_result(&rows, p, t as usize))
            .collect::<Vec<_>>();
        let qualified = report["state"] == "completed"
            && p.requests > 1
            && trials.iter().all(|t| t["qualified"] == true)
            && (if hold {
                trials.len() == p.experiment.hold_trials
            } else {
                trials.len() == p.experiment.trials || converged(&trials, p)
            })
            && p.requests >= level as usize
            && matches!(p.load.as_str(), "concurrency" | "stress")
            && matches!(p.mode.as_str(), "unique" | "sweep" | "static");
        let best = capacity.entry(target).or_default();
        let goodput = interval(&trials, "goodput");
        if qualified {
            if hold || p.experiment.hold_trials == 0 {
                *best = Some(level.max(best.unwrap_or_default()));
            }
            if !hold && let (Some(rate), Some(ms)) = (goodput["mean"].as_f64(), latency) {
                candidates
                    .entry(target)
                    .or_default()
                    .push((results.len(), rate, ms));
            }
        }
        results.push(json!({"group":group,"target":target,"concurrency":level,"qualified":qualified,
            "hold":hold,
            "goodput":goodput,"p95_latency_ms":latency,"pareto":null,
            "request_rate":interval(&trials,"requests_per_second"),"output_rate":interval(&trials,"output_tokens_per_second"),"trials":trials}));
    }
    // Only compare qualified groups at the same input length. Keep tied points.
    for points in candidates.values() {
        for &(index, rate, ms) in points {
            let dominated = points.iter().any(|&(_, other_rate, other_ms)| {
                other_rate >= rate && other_ms <= ms && (other_rate > rate || other_ms < ms)
            });
            results[index]["pareto"] = json!(!dominated);
        }
    }
    let slices=bins.into_iter().map(|(i,rs)|{
        let p95=|k:&str|crate::metrics::dist(rs.iter().filter(|r|r["status"]=="ok").filter_map(|r|r[k].as_f64())).map(|d|d.p95);
        json!({"start_ms":i as f64*slice,"measured":rs.len(),"successful":rs.iter().filter(|r|r["status"]=="ok").count(),
            "p95_ttft_ms":p95("ttft"),"p95_latency_ms":p95("latency")})
    }).collect::<Vec<_>>();
    let caps = capacity
        .into_iter()
        .map(|(target, level)| json!({"target":target,"concurrency":level}))
        .collect::<Vec<_>>();
    let sessions = p
        .dataset
        .flow
        .as_ref()
        .map(|_| crate::sessions::outcomes(rows));
    report["experiment"] =
        json!({"groups":results,"capacity":caps,"slices":slices,"sessions":sessions});
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn automatic_preview_bounds_every_threshold() {
        for count in 2..=64 {
            let mut longest = 0;
            for threshold in 0..=count {
                let (mut lo, mut hi, mut visits) = (0, count, 0);
                while lo < hi {
                    let i = automatic_index(lo, hi, count);
                    assert!((lo..hi).contains(&i));
                    visits += 1;
                    if i < threshold {
                        lo = i + 1;
                    } else {
                        hi = i;
                    }
                }
                assert_eq!(lo, threshold);
                longest = longest.max(visits);
            }
            assert_eq!(automatic_budget(0, count, count), longest);
        }
    }
    #[test]
    fn intervals_and_search() {
        assert!(estimate(&[1.])["low"].is_null());
        let ci = estimate(&[1., 2., 3.]);
        assert_eq!(ci["variance"], 1.);
        assert!((ci["high"].as_f64().unwrap() - 4.484).abs() < 0.001);
        let levels = [1, 2, 4, 8];
        let mut obs = vec![];
        while let Some(i) = next_candidate(&levels, &obs) {
            obs.push((i, levels[i] as f64));
        }
        assert_eq!(obs.len(), 4);
    }
    #[test]
    fn unknown_latency_precludes_capacity() {
        let row = json!({"phase":"measure","status":"ok","start_ms":0,"end_ms":100,"ttft":20,"latency":100});
        let p = Plan {
            requests: 1,
            ..Default::default()
        };
        assert_eq!(trial_result(&[&row], &p, 1)["qualified"], false);
    }
}
