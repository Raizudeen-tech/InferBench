//! Monotonic open-loop arrivals. Build offsets before starting the clock so
//! slow replies can change the backlog but never the offered arrival rate.
use crate::plan::Plan;
use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(default, deny_unknown_fields)]
pub struct TrafficSpec {
    pub arrival: String,
    pub schedule_ms: Vec<f64>,
    pub gamma_shape: f64,
    pub queue_limit: usize,
    pub ramp_seconds: f64,
    pub concurrency_ramp_seconds: f64,
    pub phases: Vec<RatePhase>,
    pub warmup_rps: f64,
    pub warmup_concurrency: usize,
    pub warmup_duration_ms: u64,
    pub settle_ms: u64,
    pub drain_ms: u64,
    pub prefill_limit: usize,
    pub cancel_fraction: f64,
    pub cancel_after_ms: u64,
    pub failure_limit: usize,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(default, deny_unknown_fields)]
pub struct RatePhase {
    pub requests: usize,
    pub rps: f64,
    pub pause_seconds: f64,
    pub ramp_seconds: f64,
}

impl TrafficSpec {
    pub fn validate(&self, p: &Plan) -> Result<()> {
        let scheduled = !self.arrival.is_empty();
        ensure!(
            matches!(
                self.arrival.as_str(),
                "" | "fixed" | "poisson" | "gamma" | "schedule"
            ),
            "Choose fixed, poisson, gamma or schedule arrivals"
        );
        ensure!(
            !scheduled
                || (p.load == "rate" && matches!(p.mode.as_str(), "unique" | "sweep" | "static")),
            "Open-loop arrivals require rate load with unique, sweep or static prompts"
        );
        ensure!(
            scheduled
                || (self.queue_limit == 0
                    && self.concurrency_ramp_seconds == 0.
                    && self.ramp_seconds == 0.
                    && self.phases.is_empty()
                    && self.drain_ms == 0),
            "Choose an open-loop arrival pattern for queues, ramps, phases and drain limits"
        );
        ensure!(self.queue_limit <= 10000, "Queue limit must be 0–10000");
        ensure!(
            self.gamma_shape == 0. || (0.05..=100.).contains(&self.gamma_shape),
            "Gamma shape must be 0.05–100 or zero for the default of 1"
        );
        if self.arrival == "schedule" {
            ensure!(
                self.schedule_ms.len() == p.requests
                    && self.schedule_ms.is_sorted()
                    && self
                        .schedule_ms
                        .iter()
                        .all(|t| (0.0..=86400000.).contains(t))
                    && self.ramp_seconds == 0.
                    && self.phases.is_empty(),
                "Supply one nondecreasing millisecond offset per request (0–86400000) without rate ramps or phases"
            );
        } else {
            ensure!(
                self.schedule_ms.is_empty(),
                "Choose schedule arrivals for timestamp replay"
            );
        }
        ensure!(
            (0.0..=86400.).contains(&self.ramp_seconds)
                && (0.0..=86400.).contains(&self.concurrency_ramp_seconds),
            "Ramp duration must be 0–86400 seconds"
        );
        if !self.phases.is_empty() {
            ensure!(
                self.phases.len() <= 64
                    && self.ramp_seconds == 0.
                    && self.phases.iter().all(|x| (1..=10000).contains(&x.requests)
                        && (0.01..=10000.).contains(&x.rps)
                        && (0.0..=86400.).contains(&x.pause_seconds)
                        && (0.0..=86400.).contains(&x.ramp_seconds))
                    && self.phases.iter().map(|x| x.requests).sum::<usize>() == p.requests,
                "Use up to 64 phases with positive counts totaling Requests, 0.01–10000 req/s and per-phase ramps only"
            );
        }
        ensure!(
            (self.warmup_rps == 0. || (0.01..=10000.).contains(&self.warmup_rps))
                && p.levels
                    .iter()
                    .all(|&level| self.warmup_concurrency <= level)
                && [self.warmup_duration_ms, self.settle_ms, self.drain_ms]
                    .iter()
                    .all(|&ms| ms <= 86400000),
            "Check warm-up rate, concurrency (at most the lowest tested level), duration, settle and drain periods"
        );
        ensure!(
            self.prefill_limit <= 256 && (self.prefill_limit == 0 || p.stream),
            "Prefill concurrency requires streaming and must be at most 256"
        );
        ensure!(
            (0.0..=1.).contains(&self.cancel_fraction)
                && self.cancel_after_ms <= 3600000
                && (self.cancel_fraction == 0. || self.cancel_after_ms > 0)
                && self.failure_limit <= 50000,
            "Use a cancellation fraction of 0–1, a positive delay up to 3600000 ms and a failure limit of 0–50000"
        );
        Ok(())
    }

    pub fn concurrency(&self, level: usize, elapsed: f64) -> usize {
        if elapsed >= self.concurrency_ramp_seconds {
            level
        } else {
            1 + ((level - 1) as f64 * elapsed / self.concurrency_ramp_seconds) as usize
        }
    }

    pub fn cancel(&self, seed: u32, index: usize) -> bool {
        self.cancel_fraction > 0.
            && Random((u64::from(seed) << 32) | index as u64).uniform() < self.cancel_fraction
    }

    pub fn arrivals(&self, p: &Plan) -> Vec<Arrival> {
        if self.arrival == "schedule" {
            return self
                .schedule_ms
                .iter()
                .enumerate()
                .map(|(i, t)| Arrival {
                    index: i,
                    offset: t / 1000.,
                    phase: 1,
                })
                .collect();
        }
        let default = [RatePhase {
            requests: p.requests,
            rps: p.rps,
            ramp_seconds: self.ramp_seconds,
            pause_seconds: 0.,
        }];
        let phases = if self.phases.is_empty() {
            &default[..]
        } else {
            &self.phases
        };
        let mut rng = Random(p.seed.unwrap_or_default().into());
        let mut rows = Vec::with_capacity(p.requests);
        let mut start = 0.;
        for (i, phase) in phases.iter().enumerate() {
            start += phase.pause_seconds;
            let mut work = 0.;
            for _ in 0..phase.requests {
                rows.push(Arrival {
                    index: rows.len(),
                    offset: start + phase.offset(work),
                    phase: i + 1,
                });
                work += match self.arrival.as_str() {
                    "poisson" => -rng.uniform().ln(),
                    "gamma" if self.gamma_shape > 0. => {
                        rng.gamma(self.gamma_shape) / self.gamma_shape
                    }
                    "gamma" => -rng.uniform().ln(),
                    _ => 1.,
                };
            }
            start += phase.offset(work);
        }
        rows
    }
}

impl RatePhase {
    // Invert the integral of the rate, which rises linearly from zero to rps.
    fn offset(&self, work: f64) -> f64 {
        let seconds = work / self.rps;
        if seconds < self.ramp_seconds / 2. {
            (2. * seconds * self.ramp_seconds).sqrt()
        } else {
            seconds + self.ramp_seconds / 2.
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct Arrival {
    pub index: usize,
    pub offset: f64,
    pub phase: usize,
}

/// Deterministic SplitMix64 stream for reproducible traffic, independent of
/// prompt generation. Exclude both endpoints to keep logarithms finite.
struct Random(u64);

impl Random {
    fn uniform(&mut self) -> f64 {
        self.0 = self.0.wrapping_add(0x9e3779b97f4a7c15);
        let mut x = self.0;
        x = (x ^ (x >> 30)).wrapping_mul(0xbf58476d1ce4e5b9);
        x = (x ^ (x >> 27)).wrapping_mul(0x94d049bb133111eb);
        (((x ^ (x >> 31)) >> 12) as f64 + 0.5) / (1u64 << 52) as f64
    }

    // Marsaglia–Tsang gamma sampler with unit scale.
    fn gamma(&mut self, shape: f64) -> f64 {
        if shape < 1. {
            return self.gamma(shape + 1.) * self.uniform().powf(1. / shape);
        }
        let d = shape - 1. / 3.;
        let c = 1. / (9. * d).sqrt();
        loop {
            let x =
                (-2. * self.uniform().ln()).sqrt() * (std::f64::consts::TAU * self.uniform()).cos();
            let v = (1. + c * x).powi(3);
            if v > 0. && self.uniform().ln() < 0.5 * x * x + d * (1. - v + v.ln()) {
                return d * v;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{lab::Job, workload::Counter};
    use axum::{Router, routing::post};
    use std::{sync::Arc, time::Duration};

    fn plan() -> Plan {
        Plan {
            load: "rate".into(),
            model: "fixture".into(),
            rps: 2.,
            requests: 4,
            monitor: false,
            traffic: TrafficSpec {
                arrival: "fixed".into(),
                ..Default::default()
            },
            ..Default::default()
        }
    }

    #[test]
    fn rate_phases_use_absolute_offsets() {
        let mut p = plan();
        let offsets = |p: &Plan| {
            p.traffic
                .arrivals(p)
                .iter()
                .map(|r| r.offset)
                .collect::<Vec<_>>()
        };
        assert_eq!(offsets(&p), vec![0., 0.5, 1., 1.5]);
        p.traffic.phases = vec![
            RatePhase {
                requests: 2,
                rps: 1.,
                ..Default::default()
            },
            RatePhase {
                requests: 2,
                rps: 4.,
                pause_seconds: 0.75,
                ..Default::default()
            },
        ];
        p.traffic.validate(&p).unwrap();
        assert_eq!(offsets(&p), vec![0., 1., 2.75, 3.]);
        p.traffic.phases[1].requests = 1;
        assert!(p.traffic.validate(&p).is_err());
        p.traffic.phases.clear();
        p.traffic.ramp_seconds = 2.;
        p.traffic.concurrency_ramp_seconds = 2.;
        assert_eq!(offsets(&p), vec![0., 2_f64.sqrt(), 2., 2.5]);
        assert_eq!(p.traffic.concurrency(3, 1.), 2);
        p.traffic.arrival = "schedule".into();
        assert!(p.traffic.validate(&p).is_err());
        p.traffic.ramp_seconds = 0.;
        p.traffic.schedule_ms = vec![0., 3., 1., 5.];
        assert!(p.traffic.validate(&p).is_err());
    }

    #[test]
    fn seeded_traffic_preserves_rate() {
        let mut p = plan();
        p.requests = 10000;
        for (arrival, shape) in [("poisson", 0.), ("gamma", 0.5), ("gamma", 8.)] {
            p.traffic.arrival = arrival.into();
            p.traffic.gamma_shape = shape;
            let samples = p.traffic.arrivals(&p);
            let last = samples.last().unwrap().offset;
            assert!(samples.windows(2).all(|s| s[0].offset <= s[1].offset));
            assert_eq!(last, p.traffic.arrivals(&p).last().unwrap().offset);
            assert!((last - 5000.).abs() < 250.);
        }
    }

    async fn run(mut p: Plan) -> serde_json::Value {
        let preview = p.validate().unwrap();
        let job = Arc::new(Job::new(17, p, preview, Counter::default()).unwrap());
        tokio::time::timeout(Duration::from_secs(8), job.clone().run())
            .await
            .unwrap();
        job.snapshot(0, 0, true)
    }

    #[tokio::test]
    async fn overload_drops_do_not_dispatch_or_spend() {
        let server = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let mut p = plan();
        p.base_url = format!("http://{}/v1", server.local_addr().unwrap());
        p.traffic.arrival = "schedule".into();
        p.traffic.schedule_ms = vec![0.; p.requests];
        p.traffic.queue_limit = 1;
        let app = Router::new().route("/v1/chat/completions",post(|| async {
            tokio::time::sleep(Duration::from_millis(45)).await;
            "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}],\"usage\":{\"prompt_tokens\":4,\"completion_tokens\":1}}\n\ndata: [DONE]\n\n"
        }));
        let handle = tokio::spawn(async move { axum::serve(server, app).await });
        let data = run(p.clone()).await;
        let rows = data["rows"].as_array().unwrap();
        assert_eq!(rows.len(), 4);
        assert_eq!(data["tokens"], 10);
        assert_eq!(
            rows.iter()
                .filter(|r| r["phase"] == "drop" && r["attempt"] == 0)
                .count(),
            2
        );
        let second = rows.iter().find(|r| r["index"] == 2).unwrap();
        assert_eq!(second["status"], "ok");
        assert_eq!(second["queue_depth"], 1);
        assert!(second["dispatch_lag_ms"].as_f64().unwrap() > 30.);
        assert!(
            rows.iter()
                .all(|r| r["scheduled_ms"] == second["scheduled_ms"])
        );
        p.traffic.cancel_fraction = 1.;
        p.traffic.cancel_after_ms = 5;
        p.traffic.queue_limit = 0;
        let cancelled = run(p).await;
        assert!(
            cancelled["rows"]
                .as_array()
                .unwrap()
                .iter()
                .any(|r| r["error"] == "simulated_cancel")
        );
        handle.abort();
    }

    #[tokio::test]
    async fn failure_limit_stops_future_offers() {
        let server = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let mut p = plan();
        p.base_url = format!("http://{}/v1", server.local_addr().unwrap());
        p.traffic.failure_limit = 1;
        let app = Router::new().route(
            "/v1/chat/completions",
            post(|| async { axum::http::StatusCode::SERVICE_UNAVAILABLE }),
        );
        let handle = tokio::spawn(async move { axum::serve(server, app).await });
        let data = run(p).await;
        assert_eq!(data["rows"].as_array().unwrap().len(), 1);
        assert_eq!(data["state"], "limited");
        assert_eq!(data["detail"], "Failure limit reached");
        handle.abort();
    }
}
