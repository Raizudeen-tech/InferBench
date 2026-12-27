use crate::config::Targets;
use serde::Serialize;
use std::collections::BTreeMap;

#[path = "diagnostics.rs"]
pub mod diagnostics;

#[derive(Default, Debug, Serialize)]
pub struct Request {
    pub status: &'static str,
    pub http_status: Option<u16>,
    pub error: Option<&'static str>,
    pub start_ms: f64,
    pub first_ms: Option<f64>,
    pub last_ms: Option<f64>,
    pub end_ms: f64,
    pub input_tokens: Option<u32>,
    pub cached_tokens: Option<u32>,
    pub cache_write_tokens: Option<u32>,
    pub prefill_ms: Option<f64>,
    pub prefill_tokens: Option<u32>,
    pub prompt_tokens_per_second: Option<f64>,
    pub prompt_rate_source: Option<&'static str>,
    pub input_tokens_per_ttft_second: Option<f64>,
    pub load_ms: Option<f64>,
    pub decode_ms: Option<f64>,
    pub first_byte_ms: Option<f64>,
    pub headers_ms: Option<f64>,
    pub dns_ms: Option<f64>,
    pub connect_ms: Option<f64>,
    pub tcp_connect_ms: Option<f64>,
    /// Whether the client pool supplied the socket used by this response.
    pub connection_reused: Option<bool>,
    pub send_wait_ms: Option<f64>,
    /// Compatibility alias for the combined send and header-wait observation.
    pub server_wait_ms: Option<f64>,
    pub headers_to_body_ms: Option<f64>,
    pub receive_ms: Option<f64>,
    pub ttfb_after_connect_ms: Option<f64>,
    pub ttft_after_connect_ms: Option<f64>,
    pub latency_after_connect_ms: Option<f64>,
    pub sent_bytes: usize,
    pub received_bytes: usize,
    #[serde(flatten)]
    pub diagnostics: diagnostics::Diagnostics,
    pub events_before_text: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub response: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub response_truncated: Option<bool>,
    #[serde(skip)]
    pub text: String,
    #[serde(skip)]
    pub first_text_len: usize,
    pub output_tokens: Option<u32>,
    pub first_chunk_tokens: Option<u32>,
    pub completion_tokens: Option<u32>,
    pub stream_metadata: crate::thinking::StreamMetadata,
    pub reasoning_tokens: Option<u32>,
    pub estimated_reasoning_tokens: Option<u32>,
    pub reasoning_ms: Option<f64>,
    pub reasoning_window_ms: Option<f64>,
    pub reasoning_tokens_per_second: Option<f64>,
    pub estimated_reasoning_tokens_per_second: Option<f64>,
    pub finish_reason: Option<&'static str>,
    pub termination: Option<&'static str>,
    pub stream_events: usize,
    /// Count evidence of reasoning without retaining its contents or estimating tokens.
    pub reasoning_events: usize,
    pub content_events: usize,
    pub longest_gap_ms: Option<f64>,
}

impl Request {
    /// Use the same evidence for streamed timing in the TOML runner and Studio.
    pub fn finish_metrics(&mut self, counter: &crate::workload::Counter) -> (Option<usize>, bool) {
        let can_count = self.status == "ok"
            && !self.stream_metadata.tools
            && self.finish_reason != Some("tool_calls");
        let need_first = can_count && self.first_chunk_tokens.is_none() && self.content_events > 1;
        let (exact, first) =
            counter.visible_counts(&self.text, need_first.then_some(self.first_text_len));
        let total = exact.and_then(|n| u32::try_from(n).ok()).filter(|&n| n > 0);
        let local_first =
            first.is_some() && (self.output_tokens.is_none() || self.output_tokens == total);
        if local_first {
            self.first_chunk_tokens = first;
        }
        // Compute provider/local count discrepancies before filling a missing total.
        self.finish_thinking(exact);
        if can_count && self.output_tokens.is_none() {
            self.output_tokens = total;
        }
        (exact, local_first)
    }

    /// Bound stored replies independently of the full text used for scoring.
    pub fn save_response(&mut self, attempts: usize) {
        let limit = 64 * 1024 * 1024 / attempts.max(1);
        let end = self.text.floor_char_boundary(limit.min(self.text.len()));
        self.response = Some(self.text[..end].to_owned());
        self.response_truncated = Some(end < self.text.len());
    }

    pub fn ttfb(&self) -> Option<f64> {
        self.first_byte_ms.map(|first| first - self.start_ms)
    }

    pub fn byte_to_text(&self) -> Option<f64> {
        Some(self.first_ms? - self.first_byte_ms?)
    }

    pub fn rate(tokens: Option<u32>, ms: Option<f64>) -> Option<f64> {
        let n = tokens.filter(|n| *n > 0)?;
        let rate = 1000. * f64::from(n) / ms.filter(|ms| *ms > 0.)?;
        (rate.is_finite() && rate > 0.).then_some(rate)
    }

    pub fn ttft(&self) -> Option<f64> {
        self.first_ms.map(|first| first - self.start_ms)
    }

    pub fn tpot(&self) -> Option<f64> {
        let span = self.last_ms? - self.first_ms?;
        let tokens = self.output_tokens?.checked_sub(self.first_chunk_tokens?)?;
        (span > 0.0 && tokens > 0).then(|| span / f64::from(tokens))
    }

    pub fn latency(&self) -> f64 {
        self.end_ms - self.start_ms
    }

    /// Remove only the measured connection setup on the selected transport.
    pub fn without_connect(&self, elapsed: f64) -> Option<f64> {
        let adjusted = match self.connection_reused? {
            true => elapsed,
            false => elapsed - self.connect_ms?,
        };
        (adjusted >= 0.).then_some(adjusted)
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct Distribution {
    pub count: usize,
    pub mean: f64,
    /// Population standard deviation of the observations in this distribution.
    pub stddev: f64,
    pub min: f64,
    pub p50: f64,
    pub p90: f64,
    pub p95: f64,
    pub p99: f64,
    pub max: f64,
}

pub(crate) fn dist(values: impl Iterator<Item = f64>) -> Option<Distribution> {
    let mut v: Vec<_> = values.collect();
    if v.is_empty() {
        return None;
    }
    v.sort_unstable_by(f64::total_cmp);
    let count = v.len();
    let p = |q: usize| v[(count * q).div_ceil(100) - 1];
    let mean = v.iter().sum::<f64>() / count as f64;
    Some(Distribution {
        count,
        mean,
        stddev: (v.iter().map(|x| (x - mean).powi(2)).sum::<f64>() / count as f64).sqrt(),
        min: v[0],
        p50: p(50),
        p90: p(90),
        p95: p(95),
        p99: p(99),
        max: p(100),
    })
}

#[derive(Serialize)]
pub struct Summary {
    pub seconds: f64,
    pub successful: usize,
    pub failures: BTreeMap<&'static str, usize>,
    pub req_per_sec: f64,
    pub output_tok_per_sec: Option<f64>,
    pub combined_tok_per_sec: Option<f64>,
    pub first_generated_ms: Option<Distribution>,
    pub second_chunk_ms: Option<Distribution>,
    pub first_gap_ms: Option<Distribution>,
    pub visible_decode_ms: Option<Distribution>,
    pub content_latency_ms: Option<Distribution>,
    pub stream_tail_ms: Option<Distribution>,
    pub content_output_tok_per_sec: Option<Distribution>,
    pub estimated_tpot_ms: Option<Distribution>,
    pub full_decode_ms: Option<Distribution>,
    pub e2e_output_tok_per_sec: Option<Distribution>,
    pub stall_count: Option<Distribution>,
    pub draft_acceptance_pct: Option<Distribution>,
    pub visible_tokens_delta: Option<Distribution>,
    pub goodput: Option<f64>,
    pub ttfb_ms: Option<Distribution>,
    pub connect_ms: Option<Distribution>,
    pub dns_ms: Option<Distribution>,
    pub tcp_connect_ms: Option<Distribution>,
    pub headers_ms: Option<Distribution>,
    pub send_wait_ms: Option<Distribution>,
    pub headers_to_body_ms: Option<Distribution>,
    pub receive_ms: Option<Distribution>,
    pub ttfb_after_connect_ms: Option<Distribution>,
    pub ttft_after_connect_ms: Option<Distribution>,
    pub latency_after_connect_ms: Option<Distribution>,
    pub byte_to_text_ms: Option<Distribution>,
    pub reasoning_tokens: Option<Distribution>,
    pub estimated_reasoning_tokens: Option<Distribution>,
    pub reasoning_ms: Option<Distribution>,
    pub reasoning_window_ms: Option<Distribution>,
    pub reasoning_tokens_per_second: Option<Distribution>,
    pub estimated_reasoning_tokens_per_second: Option<Distribution>,
    pub ttft_ms: Option<Distribution>,
    pub tpot_ms: Option<Distribution>,
    pub decode_tok_per_sec: Option<Distribution>,
    pub prompt_tokens_per_second: Option<Distribution>,
    pub input_tokens_per_ttft_second: Option<Distribution>,
    pub latency_ms: Option<Distribution>,
    pub longest_gap_ms: Option<Distribution>,
}

impl Summary {
    pub fn new(requests: &[Request], targets: Targets) -> Self {
        let start = requests
            .iter()
            .map(|r| r.start_ms)
            .fold(f64::INFINITY, f64::min);
        let end = requests.iter().map(|r| r.end_ms).fold(0., f64::max);
        let seconds = (end - start) / 1000.;
        let ok = requests.iter().filter(|r| r.status == "ok");
        let successful = ok.clone().count();
        let mut failures = BTreeMap::new();
        for r in requests.iter().filter(|r| r.status != "ok") {
            *failures.entry(r.status).or_default() += 1;
        }
        let tokens: Option<u64> = ok.clone().map(|r| r.output_tokens.map(u64::from)).sum();
        let combined: Option<u64> = ok
            .clone()
            .map(|r| Some(u64::from(r.input_tokens?) + u64::from(r.completion_tokens?)))
            .sum();
        let diagnostics = ok.clone().map(|r| &r.diagnostics);
        let passing: Option<usize> = ok
            .clone()
            .map(|r| {
                let (ttft, tpot) = (r.ttft()?, r.tpot()?);
                Some(usize::from(
                    ttft <= targets.ttft_ms.into() && tpot <= targets.tpot_ms.into(),
                ))
            })
            .sum();
        Self {
            seconds,
            successful,
            failures,
            req_per_sec: successful as f64 / seconds,
            output_tok_per_sec: tokens.map(|n| n as f64 / seconds),
            combined_tok_per_sec: combined
                .filter(|_| seconds > 0.)
                .map(|n| n as f64 / seconds),
            first_generated_ms: dist(diagnostics.clone().filter_map(|d| d.first_generated_ms)),
            second_chunk_ms: dist(diagnostics.clone().filter_map(|d| d.second_chunk_ms)),
            first_gap_ms: dist(diagnostics.clone().filter_map(|d| d.first_gap_ms)),
            visible_decode_ms: dist(diagnostics.clone().filter_map(|d| d.visible_decode_ms)),
            content_latency_ms: dist(
                diagnostics
                    .clone()
                    .filter_map(|d| d.delivery.content_latency_ms),
            ),
            stream_tail_ms: dist(
                diagnostics
                    .clone()
                    .filter_map(|d| d.delivery.stream_tail_ms),
            ),
            content_output_tok_per_sec: dist(
                diagnostics
                    .clone()
                    .filter_map(|d| d.delivery.content_output_tok_per_sec),
            ),
            estimated_tpot_ms: dist(
                diagnostics
                    .clone()
                    .filter_map(|d| d.delivery.estimated_tpot_ms),
            ),
            full_decode_ms: dist(diagnostics.clone().filter_map(|d| d.full_decode_ms)),
            e2e_output_tok_per_sec: dist(
                diagnostics.clone().filter_map(|d| d.e2e_output_tok_per_sec),
            ),
            stall_count: dist(
                diagnostics
                    .clone()
                    .filter_map(|d| d.stall_count.map(|n| n as f64)),
            ),
            draft_acceptance_pct: dist(diagnostics.clone().filter_map(|d| d.draft_acceptance_pct)),
            visible_tokens_delta: dist(
                diagnostics.filter_map(|d| d.visible_tokens_delta.map(|n| n as f64)),
            ),
            goodput: passing.map(|n| n as f64 / seconds),
            ttfb_ms: dist(ok.clone().filter_map(Request::ttfb)),
            connect_ms: dist(ok.clone().filter_map(|r| r.connect_ms)),
            dns_ms: dist(ok.clone().filter_map(|r| r.dns_ms)),
            tcp_connect_ms: dist(ok.clone().filter_map(|r| r.tcp_connect_ms)),
            headers_ms: dist(ok.clone().filter_map(|r| r.headers_ms)),
            send_wait_ms: dist(ok.clone().filter_map(|r| r.send_wait_ms)),
            headers_to_body_ms: dist(ok.clone().filter_map(|r| r.headers_to_body_ms)),
            receive_ms: dist(ok.clone().filter_map(|r| r.receive_ms)),
            ttfb_after_connect_ms: dist(ok.clone().filter_map(|r| r.ttfb_after_connect_ms)),
            ttft_after_connect_ms: dist(ok.clone().filter_map(|r| r.ttft_after_connect_ms)),
            latency_after_connect_ms: dist(ok.clone().filter_map(|r| r.latency_after_connect_ms)),
            byte_to_text_ms: dist(ok.clone().filter_map(Request::byte_to_text)),
            reasoning_tokens: dist(ok.clone().filter_map(|r| r.reasoning_tokens.map(f64::from))),
            estimated_reasoning_tokens: dist(
                ok.clone()
                    .filter_map(|r| r.estimated_reasoning_tokens.map(f64::from)),
            ),
            reasoning_ms: dist(ok.clone().filter_map(|r| r.reasoning_ms)),
            reasoning_window_ms: dist(ok.clone().filter_map(|r| r.reasoning_window_ms)),
            reasoning_tokens_per_second: dist(
                ok.clone().filter_map(|r| r.reasoning_tokens_per_second),
            ),
            estimated_reasoning_tokens_per_second: dist(
                ok.clone()
                    .filter_map(|r| r.estimated_reasoning_tokens_per_second),
            ),
            ttft_ms: dist(ok.clone().filter_map(Request::ttft)),
            tpot_ms: dist(ok.clone().filter_map(Request::tpot)),
            decode_tok_per_sec: dist(ok.clone().filter_map(Request::tpot).map(|v| 1000. / v)),
            prompt_tokens_per_second: dist(ok.clone().filter_map(|r| r.prompt_tokens_per_second)),
            input_tokens_per_ttft_second: dist(
                ok.clone().filter_map(|r| r.input_tokens_per_ttft_second),
            ),
            latency_ms: dist(ok.clone().map(Request::latency)),
            longest_gap_ms: dist(ok.filter_map(|r| r.longest_gap_ms)),
        }
    }

    pub fn print(&self, level: usize, total: usize) {
        let fmt = |v: Option<f64>| v.map_or_else(|| "n/a".to_string(), |n| format!("{n:.2}"));
        println!(
            "c={level} | {}/{} ok | {:.2} req/s | {} output tok/s | {} good req/s",
            self.successful,
            total,
            self.req_per_sec,
            fmt(self.output_tok_per_sec),
            fmt(self.goodput)
        );
        println!(
            "  {:<19} {:>9} {:>9} {:>9} {:>9} {:>9}",
            "metric", "mean", "p50", "p90", "p95", "p99"
        );
        for (label, d) in [
            ("first byte ms", &self.ttfb_ms),
            ("first generated ms", &self.first_generated_ms),
            ("second chunk ms", &self.second_chunk_ms),
            ("first gap ms", &self.first_gap_ms),
            ("first visible ms", &self.ttft_ms),
            ("byte to text ms", &self.byte_to_text_ms),
            ("thinking tokens", &self.reasoning_tokens),
            ("est. thinking tok", &self.estimated_reasoning_tokens),
            ("provider think ms", &self.reasoning_ms),
            ("reasoning window ms", &self.reasoning_window_ms),
            ("thinking tok/s", &self.reasoning_tokens_per_second),
            (
                "est. thinking tok/s",
                &self.estimated_reasoning_tokens_per_second,
            ),
            ("end to end ms", &self.latency_ms),
            ("per token ms", &self.tpot_ms),
            ("est. ms/token", &self.estimated_tpot_ms),
            ("last text ms", &self.content_latency_ms),
            ("stream tail ms", &self.stream_tail_ms),
            ("to last text tok/s", &self.content_output_tok_per_sec),
            ("decode tok/s", &self.decode_tok_per_sec),
            ("visible decode ms", &self.visible_decode_ms),
            ("full decode ms", &self.full_decode_ms),
            ("end to end tok/s", &self.e2e_output_tok_per_sec),
            ("prompt tok/s", &self.prompt_tokens_per_second),
            ("input/TTFT tok/s", &self.input_tokens_per_ttft_second),
            ("longest gap ms", &self.longest_gap_ms),
            ("stalls >=250 ms", &self.stall_count),
            ("draft acceptance %", &self.draft_acceptance_pct),
            ("visible token delta", &self.visible_tokens_delta),
        ] {
            if let Some(v) = d {
                println!(
                    "  {label:<19} {:>9.2} {:>9.2} {:>9.2} {:>9.2} {:>9.2}",
                    v.mean, v.p50, v.p90, v.p95, v.p99
                );
            } else {
                println!("  {label:<19}       n/a");
            }
        }
        if self.estimated_tpot_ms.is_some() {
            println!(
                "  Estimated TPOT assumes one token in the first chunk. Goodput requires measured TPOT."
            );
        }
        if !self.failures.is_empty() {
            eprintln!("  failures: {:?}", self.failures);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn overlap_and_trailing_usage() {
        let a = Request {
            status: "ok",
            start_ms: 100.,
            first_ms: Some(200.),
            last_ms: Some(600.),
            end_ms: 650.,
            output_tokens: Some(12),
            first_chunk_tokens: Some(2),
            ..Request::default()
        };
        let b = Request {
            status: "timeout",
            start_ms: 300.,
            end_ms: 1100.,
            ..Request::default()
        };
        let s = Summary::new(
            &[a, b],
            Targets {
                ttft_ms: 100,
                tpot_ms: 40,
            },
        );
        assert_eq!(s.seconds, 1.);
        assert_eq!(s.goodput, Some(1.));
        assert_eq!(s.output_tok_per_sec, Some(12.));
        assert_eq!(s.decode_tok_per_sec.unwrap().p50, 25.);
        assert_eq!(s.latency_ms.unwrap().mean, 550.);
        assert_eq!(s.ttft_ms.unwrap().p95, 100.);
    }

    #[test]
    fn ranks_and_missing_counts() {
        let d = dist([30., 10., 20., 0.].into_iter()).unwrap();
        assert_eq!((d.p50, d.p99), (10., 30.));
        let r = Request {
            status: "ok",
            start_ms: 0.,
            first_ms: Some(1.),
            last_ms: Some(1.),
            end_ms: 3.,
            ..Request::default()
        };
        let s = Summary::new(
            &[r],
            Targets {
                ttft_ms: 500,
                tpot_ms: 40,
            },
        );
        assert_eq!(s.goodput, None);
        assert_eq!(s.output_tok_per_sec, None);
    }
}
