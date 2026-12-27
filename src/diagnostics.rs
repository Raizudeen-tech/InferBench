//! Optional timing and usage facts. All times here are durations in ms, not
//! offsets on the step clock. No raw provider fields leave the decoder.
use super::{Distribution, Request, dist};
use serde::Serialize;
use serde_json::Value;

/// Separate visible delivery from protocol completion. The estimate never
/// contributes to TPOT targets, goodput or capacity.
#[derive(Default, Debug, Serialize)]
pub struct StreamTiming {
    pub content_latency_ms: Option<f64>,
    pub stream_tail_ms: Option<f64>,
    pub content_output_tok_per_sec: Option<f64>,
    pub estimated_tpot_ms: Option<f64>,
}

impl StreamTiming {
    fn calculate(
        start: f64,
        first: Option<f64>,
        last: Option<f64>,
        end: f64,
        tokens: Option<u32>,
        unknown_first: bool,
    ) -> Self {
        let Some((first, last)) = first
            .zip(last)
            .filter(|&(f, l)| 0. <= start && start <= f && f <= l && l <= end && end.is_finite())
        else {
            return Self::default();
        };
        let latency = last - start;
        Self {
            content_latency_ms: Some(latency),
            stream_tail_ms: Some(end - last),
            content_output_tok_per_sec: Request::rate(tokens, Some(latency)),
            estimated_tpot_ms: tokens
                .filter(|&n| unknown_first && n > 1 && last > first)
                .map(|n| (last - first) / f64::from(n - 1)),
        }
    }

    /// Recompute from original clocks so offline analysis also covers older reports.
    pub fn from_row(row: &Value) -> Self {
        let (Some(start), Some(end)) = (row["start_ms"].as_f64(), row["end_ms"].as_f64()) else {
            return Self::default();
        };
        let tokens = row["output_tokens"]
            .as_u64()
            .and_then(|n| u32::try_from(n).ok())
            .filter(|_| {
                row["stream_metadata"]["tools"] != true && row["finish_reason"] != "tool_calls"
            });
        Self::calculate(
            start,
            row["first_ms"].as_f64(),
            row["last_ms"].as_f64(),
            end,
            tokens,
            row["first_chunk_tokens"].is_null() && row["tpot"].is_null(),
        )
    }
}

#[derive(Default, Debug, Serialize)]
pub struct Diagnostics {
    #[serde(flatten)]
    pub delivery: StreamTiming,
    pub first_generated_ms: Option<f64>,
    pub second_chunk_ms: Option<f64>,
    pub first_gap_ms: Option<f64>,
    pub visible_decode_ms: Option<f64>,
    pub full_decode_ms: Option<f64>,
    pub e2e_output_tok_per_sec: Option<f64>,
    pub inter_chunk_ms: Option<Distribution>,
    pub token_gap_ms: Option<Distribution>,
    pub gap_count: Option<usize>,
    pub stall_count: Option<usize>,
    pub visible_tokens_delta: Option<i64>,
    pub accepted_prediction_tokens: Option<u32>,
    pub rejected_prediction_tokens: Option<u32>,
    pub input_audio_tokens: Option<u32>,
    pub output_audio_tokens: Option<u32>,
    pub tool_input_tokens: Option<u32>,
    pub draft_tokens: Option<u32>,
    pub accepted_draft_tokens: Option<u32>,
    pub draft_acceptance_pct: Option<f64>,
    pub verification_steps: Option<u32>,
    pub acceptance_histogram: Option<Vec<u32>>,
}

/// Preserve exact distributions for ordinary replies. For exceptionally long
/// streams, use a deterministic reservoir. Report the sample count separately
/// from the exact gap count, stall count and longest gap.
const SAMPLE_LIMIT: usize = 4096;
const STALL_MS: f64 = 250.;

#[derive(Default)]
pub struct Gaps {
    samples: Vec<f64>,
    state: u64,
    total: usize,
    stalls: usize,
    non_single: bool,
}

impl Gaps {
    pub fn observe(&mut self, gap: Option<f64>, single: bool) {
        self.non_single |= !single;
        let Some(ms) = gap else { return };
        self.total += 1;
        self.stalls += usize::from(ms >= STALL_MS);
        if self.total <= SAMPLE_LIMIT {
            self.samples.push(ms);
        } else {
            self.state = self.state.wrapping_mul(6364136223846793005).wrapping_add(1);
            let index = ((u128::from(self.state) * self.total as u128) >> 64) as usize;
            if index < SAMPLE_LIMIT {
                self.samples[index] = ms;
            }
        }
    }

    pub fn finish(&mut self, r: &mut Request) {
        if self.total == 0 {
            return;
        }
        let d = &mut r.diagnostics;
        d.gap_count = Some(self.total);
        d.stall_count = Some(self.stalls);
        d.inter_chunk_ms = dist(std::mem::take(&mut self.samples).into_iter());
        // Every visible event needs independent evidence of exactly one token.
        // Matching total counts alone do not prove the chunk boundaries.
        if !self.non_single && r.output_tokens.is_none_or(|n| n as usize == self.total + 1) {
            d.token_gap_ms = d.inter_chunk_ms.clone();
        }
    }
}

fn count(v: &Value) -> Option<u32> {
    v.as_u64().and_then(|n| n.try_into().ok())
}

impl Diagnostics {
    pub fn generated(&mut self, elapsed: f64) {
        if let Some(first) = self.first_generated_ms {
            if self.second_chunk_ms.is_none() {
                self.second_chunk_ms = Some(elapsed);
                self.first_gap_ms = Some(elapsed - first);
            }
        } else {
            self.first_generated_ms = Some(elapsed);
        }
    }

    pub fn usage(&mut self, usage: &Value) {
        let input = |key: &str| {
            count(&usage["prompt_tokens_details"][key])
                .or_else(|| count(&usage["input_tokens_details"][key]))
        };
        let output = |key: &str| {
            count(&usage["completion_tokens_details"][key])
                .or_else(|| count(&usage["output_tokens_details"][key]))
        };
        self.input_audio_tokens = input("audio_tokens");
        self.output_audio_tokens = output("audio_tokens");
        self.tool_input_tokens =
            count(&usage["tool_use_prompt_tokens"]).or_else(|| input("tool_tokens"));
        self.accepted_prediction_tokens = output("accepted_prediction_tokens");
        self.rejected_prediction_tokens = output("rejected_prediction_tokens");
    }

    /// Prediction-token billing fields are distinct from speculative decoding.
    /// Read only confirmed per-request counters. Never infer a request from
    /// server-wide Prometheus totals or trust a self-reported percentage.
    pub fn speculative(&mut self, message: &Value) -> bool {
        if message["choices"].as_array().is_some_and(|v| v.len() > 1) {
            return false;
        }
        let Some(payload) = [
            &message["metrics"]["speculative_decoding"],
            &message["choices"][0]["speculative_decoding"],
            &message["sglext"]["spec_tokens_details"],
            &message["usage"]["speculative_decoding"],
        ]
        .into_iter()
        .find(|x| x.is_object()) else {
            return false;
        };
        let Some((drafted, accepted)) = [
            ("num_draft_tokens", "num_accepted_draft_tokens"),
            ("total_draft_tokens", "total_accepted_draft_tokens"),
            ("spec_num_proposed_drafts", "spec_num_correct_drafts"),
            ("draft_tokens", "accepted_draft_tokens"),
        ]
        .into_iter()
        .find_map(|(d, a)| count(&payload[d]).zip(count(&payload[a]))) else {
            return false;
        };
        let steps = count(&payload["num_spec_steps"]).or_else(|| count(&payload["spec_verify_ct"]));
        if accepted > drafted || (steps == Some(0) && drafted > 0) {
            return false;
        }
        self.draft_tokens = Some(drafted);
        self.accepted_draft_tokens = Some(accepted);
        self.verification_steps = steps;
        self.draft_acceptance_pct =
            (drafted > 0).then(|| 100. * f64::from(accepted) / f64::from(drafted));
        self.acceptance_histogram = steps.and_then(|steps| {
            let raw = payload["acceptance_histogram"]
                .as_array()
                .or_else(|| payload["spec_correct_drafts_histogram"].as_array())?;
            if raw.is_empty()
                || raw.len() > 257
                || count(&payload["num_spec_tokens"]).is_some_and(|n| n as usize != raw.len() - 1)
            {
                return None;
            }
            let bins: Vec<u32> = raw.iter().map(count).collect::<Option<_>>()?;
            let sum: u64 = bins.iter().map(|&n| u64::from(n)).sum();
            let weighted: u64 = bins
                .iter()
                .enumerate()
                .map(|(i, &n)| i as u64 * u64::from(n))
                .sum();
            (sum == u64::from(steps) && weighted == u64::from(accepted)).then_some(bins)
        });
        true
    }
}

impl Request {
    pub fn finish_diagnostics(&mut self, exact_visible: Option<usize>) {
        let latency = self.latency();
        let d = &mut self.diagnostics;
        if self.first_ms.is_none() && self.content_events == 0 {
            // Nonstreaming Ollama shares its parser with streamed responses.
            d.first_generated_ms = None;
            d.second_chunk_ms = None;
            d.first_gap_ms = None;
        }
        if self.status != "ok" {
            return;
        }
        d.visible_decode_ms = self
            .last_ms
            .zip(self.first_ms)
            .map(|(end, start)| end - start);
        d.full_decode_ms = d
            .first_generated_ms
            .map(|start| latency - start)
            .filter(|&ms| ms >= 0.);
        let local = exact_visible.and_then(|v| u32::try_from(v).ok());
        d.visible_tokens_delta = self
            .output_tokens
            .zip(local)
            .map(|(reported, measured)| i64::from(reported) - i64::from(measured));
        let visible = self
            .output_tokens
            .or_else(|| (!self.stream_metadata.tools).then_some(local).flatten());
        d.e2e_output_tok_per_sec = Self::rate(visible, Some(latency));
        d.delivery = StreamTiming::calculate(
            self.start_ms,
            self.first_ms,
            self.last_ms,
            self.end_ms,
            visible.filter(|_| {
                !self.stream_metadata.tools && self.finish_reason != Some("tool_calls")
            }),
            self.first_chunk_tokens.is_none(),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn long_streams_have_bounded_samples_and_exact_stall_counts() {
        let mut gaps = Gaps::default();
        for i in 0..100_000 {
            gaps.observe(Some(if i % 2 == 0 { 300. } else { 1. }), false);
        }
        let mut request = Request::default();
        gaps.finish(&mut request);
        assert_eq!(
            request.diagnostics.inter_chunk_ms.unwrap().count,
            SAMPLE_LIMIT
        );
        assert_eq!(request.diagnostics.gap_count, Some(100_000));
        assert_eq!(request.diagnostics.stall_count, Some(50_000));
    }

    #[test]
    fn invalid_drafts_or_bins_do_not_create_metrics() {
        let mut d = Diagnostics::default();
        assert!(!d.speculative(&json!({"choices":[{"speculative_decoding":{"total_draft_tokens":2,"total_accepted_draft_tokens":3}}]})));
        assert!(d.draft_acceptance_pct.is_none());
        assert!(d.speculative(&json!({"sglext":{"spec_tokens_details":{"spec_num_proposed_drafts":3,"spec_num_correct_drafts":0,"spec_verify_ct":2,"spec_correct_drafts_histogram":[1,1]}}})));
        assert_eq!(d.draft_acceptance_pct, Some(0.));
        assert!(d.acceptance_histogram.is_none());
        assert!(d.speculative(&json!({"choices":[{"speculative_decoding":{"total_draft_tokens":0,"total_accepted_draft_tokens":0}}]})));
        assert!(d.draft_acceptance_pct.is_none());
    }
}
