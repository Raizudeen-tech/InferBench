//! Studio's measured window includes failed requests. Costs include every phase.
use crate::metrics::{diagnostics::StreamTiming, dist};
use serde_json::{Value, json};
use std::collections::BTreeMap;

fn stats(rows: &[&Value], p: &Value) -> Value {
    let measured: Vec<_> = rows
        .iter()
        .copied()
        .filter(|r| r["phase"] == "measure")
        .collect();
    let ok: Vec<_> = measured
        .iter()
        .copied()
        .filter(|r| r["status"] == "ok")
        .collect();
    let start = measured
        .iter()
        .filter_map(|r| r["start_ms"].as_f64())
        .reduce(f64::min);
    let end = measured
        .iter()
        .filter_map(|r| r["end_ms"].as_f64())
        .reduce(f64::max);
    let seconds = start
        .zip(end)
        .map(|(a, b)| (b - a) / 1000.)
        .filter(|s| *s > 0.);
    let tokens = |rows: &[&Value], key: &str| {
        (!rows.is_empty())
            .then(|| rows.iter().map(|r| r[key].as_u64()).sum::<Option<u64>>())
            .flatten()
    };
    // Zero delivery is observable when every measured request failed.
    // Missing counts on successful replies still invalidate the aggregate.
    let output = if !measured.is_empty() && ok.is_empty() {
        Some(0)
    } else {
        tokens(&ok, "output_tokens")
    };
    let pass = ok
        .iter()
        .map(|r| crate::experiment::meets_report_limits(r, p).map(usize::from))
        .sum::<Option<usize>>();
    let distribution = |k: &str| dist(ok.iter().filter_map(|r| r[k].as_f64()));
    let delivery: Vec<_> = ok.iter().map(|r| StreamTiming::from_row(r)).collect();
    let visible = distribution("output_tokens");
    let reached = p["target_output"]
        .as_u64()
        .filter(|_| visible.is_some())
        .map(|target| {
            ok.iter()
                .filter(|r| r["output_tokens"].as_u64().is_some_and(|n| n >= target))
                .count()
        });
    let cost = rows
        .iter()
        .filter(|r| r["phase"] != "drop")
        .map(|r| r["cost"]["total"].as_f64())
        .sum::<Option<f64>>()
        .filter(|_| !rows.is_empty());
    let mut failures = BTreeMap::new();
    for r in &measured {
        if r["status"] != "ok" {
            let cause = r["error"]
                .as_str()
                .or(r["status"].as_str())
                .unwrap_or("unknown");
            *failures.entry(cause).or_insert(0) += 1;
        }
    }
    let cached = tokens(&measured, "cached_tokens");
    let input = tokens(&measured, "input_tokens");
    let recall: Vec<_> = ok
        .iter()
        .filter(|r| r["grader"].is_null())
        .filter_map(|r| r["accuracy"].as_bool())
        .collect();
    let mut grades = BTreeMap::new();
    for row in &measured {
        if let Some(grade) = row["grade"].as_str() {
            *grades.entry(grade).or_insert(0usize) += 1;
        }
    }
    let graded = grades.values().sum::<usize>();
    let correct = grades.get("correct").copied().unwrap_or(0);
    json!({"graded_accuracy_pct":(graded > 0).then(||100. * correct as f64 / graded as f64),"measured":measured.len(),"successful":ok.len(),"failures":failures,"grades":grades,
        "cached_tokens":cached,"cache_read_pct":cached.zip(input).filter(|(_,n)| *n>0).map(|(hits,n)|100.*hits as f64/n as f64),
        "recall_pct":(!recall.is_empty()).then(||100.*recall.iter().filter(|v|**v).count() as f64 / recall.len() as f64),
        "success_pct":(!measured.is_empty()).then(||100.*ok.len() as f64/measured.len() as f64),
        "seconds":seconds,"requests_per_second":seconds.map(|s|ok.len() as f64/s),
        "output_tokens_per_second":seconds.zip(output).map(|(s,n)|n as f64/s),
        "goodput":seconds.zip(pass).map(|(s,n)|n as f64/s),
        "ttfb_ms":distribution("ttfb"),"ttft_ms":distribution("ttft"),
        "byte_to_text_ms":dist(ok.iter().filter_map(|r|Some(r["ttft"].as_f64()? - r["ttfb"].as_f64()?))),
        "reasoning_tokens":distribution("reasoning_tokens"),
        "estimated_reasoning_tokens":distribution("estimated_reasoning_tokens"),
        "reasoning_ms":distribution("reasoning_ms"),
        "reasoning_window_ms":distribution("reasoning_window_ms"),
        "reasoning_tokens_per_second":distribution("reasoning_tokens_per_second"),
        "estimated_reasoning_tokens_per_second":distribution("estimated_reasoning_tokens_per_second"),
        "tpot_ms":distribution("tpot"),"latency_ms":distribution("latency"),
        "estimated_tpot_ms":dist(delivery.iter().filter_map(|d|d.estimated_tpot_ms)),
        "content_latency_ms":dist(delivery.iter().filter_map(|d|d.content_latency_ms)),
        "stream_tail_ms":dist(delivery.iter().filter_map(|d|d.stream_tail_ms)),
        "content_output_tok_per_sec":dist(delivery.iter().filter_map(|d|d.content_output_tok_per_sec)),
        "prompt_tokens_per_second":distribution("prompt_tokens_per_second"),
        "prompt_cache_unknown_samples":ok.iter().filter(|r|r["prompt_rate_source"]=="ollama_cache_unknown").count(),
        "input_tokens_per_ttft_second":distribution("input_tokens_per_ttft_second"),
        "input_tokens":input,"visible_output_tokens":output,"completion_tokens":tokens(&measured,"completion_tokens"),
        "visible_per_reply":visible,"reached_target":reached,"token_cost_usd":cost})
}

pub fn summarize(run: &Value) -> Value {
    let rows: Vec<_> = run["rows"].as_array().unwrap().iter().collect();
    let p = &run["plan"];
    let mut groups = BTreeMap::new();
    let mut issues = BTreeMap::new();
    for r in &rows {
        groups
            .entry(r["group"].as_u64().unwrap_or_default())
            .or_insert_with(Vec::new)
            .push(*r);
        if r["status"] != "ok" {
            let key = format!(
                "{} / {} / {}",
                r["phase"].as_str().unwrap_or(""),
                r["error"].as_str().or(r["status"].as_str()).unwrap_or(""),
                r["http_status"]
                    .as_u64()
                    .map_or(String::new(), |n| n.to_string())
            );
            *issues.entry(key).or_insert(0) += 1;
        }
    }
    let mut summary = stats(&rows, p);
    let dropped = rows.iter().filter(|r| r["phase"] == "drop").count();
    summary["dropped"] = json!(dropped);
    summary["dispatch_lag_ms"] = json!(dist(
        rows.iter()
            .filter(|r| r["phase"] == "measure")
            .filter_map(|r| r["dispatch_lag_ms"].as_f64())
    ));
    for key in [
        "first_generated_ms",
        "second_chunk_ms",
        "first_gap_ms",
        "visible_decode_ms",
        "full_decode_ms",
        "headers_ms",
        "dns_ms",
        "connect_ms",
        "receive_ms",
        "server_wait_ms",
        "draft_acceptance_pct",
        "e2e_output_tok_per_sec",
    ] {
        summary[key] = json!(dist(
            rows.iter()
                .filter(|r| r["phase"] == "measure" && r["status"] == "ok")
                .filter_map(|r| r[key].as_f64())
        ));
    }
    summary["energy"] = run["energy"].clone();
    summary["total_cost_usd"] = json!(
        summary["token_cost_usd"]
            .as_f64()
            .map(|c| c + run["hourly"].as_f64().unwrap_or(0.))
    );
    let group_stats:Vec<_>=groups.values().take(64).map(|g|{
        let a=stats(g,p);
        json!({"concurrency":g[0]["concurrency"],"target":g[0]["target"],"measured":a["measured"],"successful":a["successful"],
            "cache_read_pct":a["cache_read_pct"],"recall_pct":a["recall_pct"],"p95_tpot_ms":a["tpot_ms"]["p95"],
            "requests_per_second":a["requests_per_second"],"output_tokens_per_second":a["output_tokens_per_second"],"goodput":a["goodput"],
            "p50_prompt_tokens_per_second":a["prompt_tokens_per_second"]["p50"],
            "p50_estimated_tpot_ms":a["estimated_tpot_ms"]["p50"],
            "p95_content_latency_ms":a["content_latency_ms"]["p95"],
            "p50_stream_tail_ms":a["stream_tail_ms"]["p50"],
            "p50_content_output_tok_per_sec":a["content_output_tok_per_sec"]["p50"],
            "p50_input_tokens_per_ttft_second":a["input_tokens_per_ttft_second"]["p50"],
            "p50_ttfb_ms":a["ttfb_ms"]["p50"],"p95_ttfb_ms":a["ttfb_ms"]["p95"],
            "p50_ttft_ms":a["ttft_ms"]["p50"],"p50_byte_to_text_ms":a["byte_to_text_ms"]["p50"],
            "p95_ttft_ms":a["ttft_ms"]["p95"],"p95_latency_ms":a["latency_ms"]["p95"],"p50_tpot_ms":a["tpot_ms"]["p50"]})
    }).collect();
    let insights = insights(run, &summary, &group_stats);
    json!({"id":run["id"],"state":run["state"],"detail":run["detail"],"elapsed":run["elapsed"],"model":p["model"],
        "insights":insights,"planned_attempts":run["preview"]["attempts"],"load":p["load"],"lengths":p["lengths"],"levels":p["levels"],
        "mode":p["mode"],"enable_thinking":p["enable_thinking"],"save_responses":p["save_responses"],
        "target_output":p["target_output"],"max_output":p["max_output"],"attempts":rows.len()-dropped,"issues":issues,
        "capacity":run["experiment"]["capacity"],"trial_stats":run["experiment"]["groups"].as_array().map(|groups|groups.iter().take(64).map(|g|json!({"group":g["group"],"hold":g["hold"],"request_rate":g["request_rate"],"output_rate":g["output_rate"],"qualified":g["qualified"],"pareto":g["pareto"]})).collect::<Vec<_>>()),
        "summary":summary,"group_count":groups.len(),"groups":group_stats,"sessions":run["experiment"]["sessions"]})
}

fn insights(run: &Value, s: &Value, groups: &[Value]) -> Value {
    let p = &run["plan"];
    let ok = s["successful"].as_u64().unwrap_or(0);
    let total = s["measured"].as_u64().unwrap_or(0);
    let mut notes = vec![format!(
        "{ok} of {total} measured requests returned visible text."
    )];
    let mut best = None;
    if p["experiment"]["search"] == "automatic" {
        if let Some(level) = run["experiment"]["capacity"][0]["concurrency"].as_u64() {
            notes.push(format!("Concurrency {level} passed the search and confirmation for this workload. Validate with representative traffic before deployment."));
        } else {
            notes.push("No confirmed capacity. Check stop limits, errors and streaming token counts before repeating the test.".into());
        }
    } else if run["state"] != "completed" || ok != total || total == 0 {
        notes.push(
            "Inspect the run state, limits and issues before retrying or comparing capacity."
                .into(),
        );
    } else if total == 1 && p["mode"] == "retention" && s["recall_pct"].is_number() {
        let result = if s["recall_pct"] == 100.0 {
            "The reply contained the passcode."
        } else {
            "The reply missed the passcode."
        };
        notes.push(format!(
            "{result} One probe checks only this input length and depth."
        ));
    } else if total == 1 {
        notes.push("Connectivity confirmed. One reply cannot establish tail latency or capacity. Use the latency recipe for repeated measurements.".into());
    } else {
        if let Some(ms) = s["ttft_ms"]["p50"].as_f64() {
            notes.push(format!(
                "Half of the timed replies started within {ms:.1} ms."
            ));
        }
        if groups
            .iter()
            .any(|g| g["successful"].as_u64().unwrap_or(0) < 100)
        {
            notes.push("Fewer than 100 successful replies in at least one group. Treat tail latency as exploratory.".into());
        }
        if s["estimated_tpot_ms"].is_object() {
            notes.push("First chunk size missing. Estimated TPOT assumes one token in that chunk and is excluded from goodput. For measured TPOT use per-chunk usage, logprobs or a matching local tokenizer.".into());
        } else if s["goodput"].is_null() {
            notes.push("Goodput needs both first-token and per-token timing. Check streaming and first-chunk counts.".into());
        }
        // Only compare completed groups at a single input length. No automatic
        // increase in load or extrapolation beyond the tested levels.
        if groups
            .iter()
            .any(|g| g["concurrency"] != groups[0]["concurrency"])
            && groups.len() == p["levels"].as_array().map_or(0, Vec::len)
            && p["lengths"].as_array().is_some_and(|v| v.len() == 1)
            && matches!(p["load"].as_str(), Some("concurrency" | "stress"))
            && groups.iter().all(|g| {
                g["measured"] == p["requests"]
                    && g["goodput"].is_number()
                    && g["measured"].as_u64() >= g["concurrency"].as_u64()
            })
        {
            if let Some(winner) = groups
                .iter()
                .filter(|g| g["goodput"].as_f64().is_some_and(|v| v > 0.))
                .reduce(|a, b| {
                    if b["goodput"].as_f64() > a["goodput"].as_f64() {
                        b
                    } else {
                        a
                    }
                })
            {
                best = winner["concurrency"].as_u64();
                notes.push(format!("Concurrency {} delivered the most replies per second within the latency targets. Repeat near this level to confirm.",winner["concurrency"]));
            } else {
                notes.push("No measured reply met all targets. Check the latency distributions before increasing load.".into());
            }
        }
    }
    if ok > 0 && s["output_tokens_per_second"].is_null() {
        notes.push(
            "Output speed is unavailable. Request usage counts or supply a matching tokenizer."
                .into(),
        );
    }
    if p["mode"] == "identical" {
        if let Some(pct) = s["cache_read_pct"].as_f64() {
            notes.push(format!(
                "The provider reported cache reads for {pct:.1}% of input tokens."
            ));
        } else {
            notes.push("Cache reads are unknown. Latency alone cannot establish reuse.".into());
        }
    }
    json!({"notes":notes,"best_goodput_concurrency":best})
}

pub fn compare(a: &Value, b: &Value) -> Value {
    // Include future workload fields by default. Only emit field names so
    // differences cannot expose sensitive configuration.
    let keys = [a, b]
        .into_iter()
        .flat_map(|r| r["plan"].as_object().into_iter().flat_map(|p| p.keys()))
        .collect::<std::collections::BTreeSet<_>>();
    let changed: Vec<_> = keys
        .into_iter()
        .filter(|k| {
            !matches!(
                k.as_str(),
                "name" | "key" | "save_text" | "save_responses" | "redacted"
            ) && a["plan"][k.as_str()] != b["plan"][k.as_str()]
        })
        .collect();
    let (left, right) = (summarize(a), summarize(b));
    let mut warnings = vec![];
    if [a, b].iter().any(|r| r["plan"]["redacted"] == true) {
        warnings.push("Private fields were omitted. Prompt equivalence cannot be verified.");
    }
    if [&left, &right]
        .iter()
        .any(|r| r["summary"]["dropped"].as_u64().unwrap_or(0) > 0)
    {
        warnings.push("Scheduled arrivals were dropped. Compare offered and dispatched counts before interpreting throughput.");
    }
    if !changed.is_empty() {
        warnings.push("Settings differ. Check the changed fields before attributing a performance difference to the model.");
    }
    let complete = [a, b].iter().all(|r| r["state"] == "completed");
    if !complete {
        warnings.push(
            "At least one run was incomplete. Changes are hidden until both runs are complete.",
        );
    } else if [&left, &right]
        .iter()
        .any(|r| r["summary"]["successful"] != r["summary"]["measured"])
    {
        warnings.push("Review failed requests before comparing timings.");
    }
    if [&left, &right].iter().any(|r| {
        r["groups"].as_array().is_some_and(|g| {
            g.iter()
                .any(|v| v["successful"].as_u64().unwrap_or(0) < 100)
        })
    }) {
        warnings.push("Small samples make tail latency estimates uncertain.");
    }
    let mut delta = json!({});
    for (label, path) in [
        ("success_pct", "/success_pct"),
        ("output_tokens_per_second", "/output_tokens_per_second"),
        (
            "p50_prompt_tokens_per_second",
            "/prompt_tokens_per_second/p50",
        ),
        (
            "p50_input_tokens_per_ttft_second",
            "/input_tokens_per_ttft_second/p50",
        ),
        ("requests_per_second", "/requests_per_second"),
        ("goodput", "/goodput"),
        ("p50_ttfb_ms", "/ttfb_ms/p50"),
        ("p95_ttfb_ms", "/ttfb_ms/p95"),
        ("p50_ttft_ms", "/ttft_ms/p50"),
        ("p50_byte_to_text_ms", "/byte_to_text_ms/p50"),
        ("p95_ttft_ms", "/ttft_ms/p95"),
        ("p95_latency_ms", "/latency_ms/p95"),
        ("p50_tpot_ms", "/tpot_ms/p50"),
        ("total_cost_usd", "/total_cost_usd"),
    ] {
        let metric = |v: &Value| v["summary"].pointer(path).and_then(Value::as_f64);
        delta[label] = json!(
            metric(&left)
                .zip(metric(&right))
                .filter(|_| complete)
                .map(|(x, y)| y - x)
        );
    }
    json!({"baseline_id":a["id"],"candidate_id":b["id"],"different_settings":changed,"warnings":warnings,
        "baseline_state":a["state"],"candidate_state":b["state"],
        "baseline":left["summary"],"candidate":right["summary"],"candidate_minus_baseline":delta})
}
