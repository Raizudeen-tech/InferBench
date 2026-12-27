use crate::lab::Job;
use serde_json::{Value, json};
use std::{collections::BTreeMap, sync::Arc, time::Duration};
use sysinfo::System;
use tokio::time::{sleep, timeout};
async fn gpu() -> Value {
    let mut cmd = tokio::process::Command::new("nvidia-smi");
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    let output = cmd
        .kill_on_drop(true)
        .args([
            "--query-gpu=utilization.gpu,memory.used,memory.total,power.draw,temperature.gpu",
            "--format=csv,noheader,nounits",
        ])
        .output();
    let Ok(Ok(o)) = timeout(Duration::from_millis(1300), output).await else {
        return Value::Null;
    };
    let mut rows = vec![];
    for line in String::from_utf8_lossy(&o.stdout).lines() {
        let v: Vec<_> = line
            .split(',')
            .map(|s| s.trim().parse::<f64>().ok())
            .collect();
        if v.len() == 5 {
            rows.push(
                json!({"gpu":v[0],"vram":v[1],"capacity":v[2],"watts":v[3],"temperature_c":v[4]}),
            )
        }
    }
    json!(rows)
}
// Prometheus samples may have a timestamp and labels containing spaces.
// Keep only allowlisted aggregate measurements, never label values or exemplars.
fn parse_metrics(body: &str) -> Value {
    let mut result = json!({});
    let mut series = BTreeMap::new();
    for line in body.lines().map(str::trim) {
        let Some(i) = line.find(['{', ' ', '\t']) else {
            continue;
        };
        let (name, tail) = line.split_at(i);
        match name {
            "vllm:kv_cache_usage_perc"
            | "vllm:gpu_cache_usage_perc"
            | "vllm:num_requests_running"
            | "vllm:num_requests_waiting"
            | "vllm:num_requests_swapped"
            | "vllm:prefix_cache_hits_total"
            | "vllm:prefix_cache_queries_total"
            | "vllm:prompt_tokens_total"
            | "vllm:generation_tokens_total"
            | "vllm:num_preemptions_total"
            | "vllm:spec_decode_num_drafts_total"
            | "vllm:spec_decode_num_draft_tokens_total"
            | "vllm:spec_decode_num_accepted_tokens_total"
            | "sglang:num_running_reqs"
            | "sglang:num_queue_reqs"
            | "sglang:token_usage"
            | "sglang:cache_hit_rate"
            | "sglang:spec_accept_length"
            | "llamacpp:requests_processing"
            | "llamacpp:requests_deferred"
            | "llamacpp:kv_cache_usage_ratio"
            | "DCGM_FI_DEV_POWER_USAGE"
            | "DCGM_FI_DEV_GPU_TEMP"
            | "DCGM_FI_DEV_GPU_UTIL"
            | "DCGM_FI_DEV_FB_USED"
            | "DCGM_FI_DEV_FB_FREE" => (),
            _ => continue,
        }
        let tail = if tail.starts_with('{') {
            let Some((_, rest)) = tail.split(" # ").next().unwrap().rsplit_once('}') else {
                continue;
            };
            rest
        } else {
            tail
        };
        let Some(v) = tail
            .split_whitespace()
            .next()
            .and_then(|s| s.parse::<f64>().ok())
            .filter(|v| v.is_finite() && *v >= 0. && (!name.starts_with("DCGM_") || *v < 1e12))
        else {
            continue;
        };
        let (sum, n) = series.entry(name).or_insert((0_f64, 0_u32));
        *sum = if name == "DCGM_FI_DEV_GPU_TEMP" {
            sum.max(v)
        } else {
            *sum + v
        };
        *n += 1;
    }
    for (name, (sum, n)) in series {
        let mean = matches!(
            name,
            "vllm:kv_cache_usage_perc"
                | "vllm:gpu_cache_usage_perc"
                | "sglang:token_usage"
                | "sglang:cache_hit_rate"
                | "sglang:spec_accept_length"
                | "llamacpp:kv_cache_usage_ratio"
                | "DCGM_FI_DEV_GPU_UTIL"
        );
        result[name] = json!(if mean { sum / f64::from(n) } else { sum });
        if name == "DCGM_FI_DEV_POWER_USAGE" {
            result["dcgm_power_series"] = json!(n);
        }
    }
    result
}

/// Integrate sampled watts inside one measured group. No interpolation across
/// missing readings or long holes. Short uncovered edges are held constant,
/// and their duration is excluded from the reported direct coverage.
fn integrate(samples: &[(f64, Option<f64>)], start: f64, end: f64) -> (f64, Option<f64>) {
    let span = &samples
        [samples.partition_point(|(t, _)| *t < start)..samples.partition_point(|(t, _)| *t <= end)];
    let mut combined = 0.;
    let mut coverage = 0.;
    let mut valid = span.len() >= 2;
    for pair in span.windows(2) {
        let dt = pair[1].0 - pair[0].0;
        if let (Some(a), Some(b)) = (pair[0].1, pair[1].1)
            && dt > 0.
            && dt <= 4.
        {
            combined += (a + b) * 0.5 * dt;
            coverage += dt;
        } else {
            valid = false;
        }
    }
    if !valid || coverage < 0.8 * (end - start) {
        return (coverage, None);
    }
    let (first, last) = (span[0], span[span.len() - 1]);
    if first.0 - start > 2. || end - last.0 > 2. {
        return (coverage, None);
    }
    combined += (first.0 - start) * first.1.unwrap() + (end - last.0) * last.1.unwrap();
    (coverage, Some(combined))
}

/// Use one source for an entire run. When present, DCGM reflects the explicitly
/// configured exporter. Local NVIDIA sensors may belong to the client machine.
pub fn energy(report: &Value) -> Value {
    let samples = report["samples"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    let dcgm = samples
        .iter()
        .any(|s| s["server"]["DCGM_FI_DEV_POWER_USAGE"].is_number());
    let count = |s: &Value| {
        if dcgm {
            s["server"]["dcgm_power_series"].as_u64().unwrap_or(0) as usize
        } else {
            s["devices"].as_array().map_or(0, Vec::len)
        }
    };
    let devices = samples.iter().map(count).max().unwrap_or(0);
    let mut series = vec![];
    for s in samples {
        let Some(t) = s["time"].as_f64() else {
            continue;
        };
        let watts = if devices == 0 || count(s) != devices {
            None
        } else if dcgm {
            s["server"]["DCGM_FI_DEV_POWER_USAGE"].as_f64()
        } else {
            s["devices"].as_array().and_then(|list| {
                list.iter()
                    .map(|d| d["watts"].as_f64().filter(|w| *w >= 0.))
                    .sum()
            })
        };
        series.push((t, watts));
    }
    let mut windows = BTreeMap::new();
    let mut tokens = Some(0_u64);
    let mut successes = 0_u64;
    let mut passing = Some(0_u64);
    let p = &report["plan"];
    for row in report["rows"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|r| r["phase"] == "measure")
    {
        let (Some(start), Some(end)) = (row["start_ms"].as_f64(), row["end_ms"].as_f64()) else {
            continue;
        };
        let key = (row["trial"].as_u64(), row["group"].as_u64());
        let window = windows.entry(key).or_insert((start, end));
        window.0 = window.0.min(start);
        window.1 = window.1.max(end);
        if row["status"] != "ok" {
            continue;
        }
        successes += 1;
        tokens = tokens.and_then(|n| n.checked_add(row["output_tokens"].as_u64()?));
        passing = passing
            .and_then(|n| Some(n + u64::from(crate::experiment::meets_report_limits(row, p)?)));
    }
    let mut coverage = 0.;
    let mut seconds = 0.;
    let mut energy = (!windows.is_empty() && devices > 0).then_some(0.);
    for (a, b) in windows.into_values() {
        let (start, end) = (a / 1000., b / 1000.);
        if end <= start {
            energy = None;
            continue;
        }
        let (duration, joules) = integrate(&series, start, end);
        seconds += end - start;
        coverage += duration;
        energy = energy.zip(joules).map(|(a, b)| a + b);
    }
    let energy = energy.filter(|n| n.is_finite() && *n > 0.);
    let source = (devices > 0).then_some(if dcgm { "dcgm" } else { "local_nvidia" });
    json!({
        "source":source,
        "coverage_pct":(seconds>0. && devices>0).then(||100.*coverage/seconds),
        "joules":energy,
        "joules_per_token":energy.zip(tokens.filter(|n|*n>0)).map(|(j,n)|j/n as f64),
        "tokens_per_joule":energy.zip(tokens).map(|(j,n)|n as f64/j),
        "joules_per_request":energy.filter(|_|successes>0).map(|j|j/successes as f64),
        "goodput_per_watt":energy.zip(passing).map(|(j,n)|n as f64/j),
    })
}
async fn prom(client: &reqwest::Client, url: &str) -> Option<Value> {
    if url.is_empty() {
        return None;
    }
    let mut response = client.get(url).send().await.ok()?.error_for_status().ok()?;
    let mut bytes = vec![];
    while let Some(chunk) = response.chunk().await.ok()? {
        if bytes.len() + chunk.len() > 4 * 1024 * 1024 {
            return None;
        }
        bytes.extend_from_slice(&chunk);
    }
    Some(parse_metrics(std::str::from_utf8(&bytes).ok()?))
}
pub async fn monitor(job: Arc<Job>) {
    let Ok(client) = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_millis(1500))
        .build()
    else {
        return;
    };
    let mut sys = System::new();
    if job.p.monitor {
        sys.refresh_cpu_usage()
    }
    while !job.halted() {
        let (device, metrics) = tokio::join!(
            async {
                if job.p.monitor {
                    gpu().await
                } else {
                    Value::Null
                }
            },
            prom(&client, &job.p.prom_url)
        );
        if job.halted() {
            break;
        }
        let mut sample = json!({"time":job.time(),"devices":device,"server":metrics});
        if job.p.monitor {
            sys.refresh_memory();
            sys.refresh_cpu_usage();
            if job.time() > 0.2 {
                sample["cpu"] = json!(sys.global_cpu_usage())
            }
            sample["ram"] = json!(sys.used_memory() / 1048576);
            sample["ram_total"] = json!(sys.total_memory() / 1048576);
        }
        job.live.lock().unwrap().samples.push(sample);
        sleep(Duration::from_secs(2)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scrape_aggregates_devices_and_ignores_labels_and_timestamps() {
        let metrics = parse_metrics(
            r#"
            # HELP DCGM_FI_DEV_POWER_USAGE power
            DCGM_FI_DEV_POWER_USAGE{uuid="private id"} 130.5 123456
            DCGM_FI_DEV_POWER_USAGE{gpu="1"} 70
            DCGM_FI_DEV_GPU_TEMP 55
            DCGM_FI_DEV_GPU_TEMP 65
            DCGM_FI_DEV_GPU_TEMP 9223372036854775794
            vllm:num_requests_waiting 3
            sglang:cache_hit_rate{replica="a"} 0.2
            sglang:cache_hit_rate{replica="b"} 0.8
            llamacpp:requests_deferred NaN
            private 42
        "#,
        );
        assert_eq!(metrics["DCGM_FI_DEV_POWER_USAGE"], 200.5);
        assert_eq!(metrics["dcgm_power_series"], 2);
        assert_eq!(metrics["DCGM_FI_DEV_GPU_TEMP"], 65.);
        assert_eq!(metrics["vllm:num_requests_waiting"], 3.);
        assert_eq!(metrics["sglang:cache_hit_rate"], 0.5);
        assert!(metrics["llamacpp:requests_deferred"].is_null());
        assert!(!metrics.to_string().contains("private"));
    }

    #[test]
    fn energy_integrates_only_measured_windows_with_complete_readings() {
        let mut report = json!({
            "plan":{"ttft":30,"tpot":20},
            "rows":[
                {"phase":"warmup","start_ms":0,"end_ms":2000},
                {"phase":"measure","group":1,"trial":1,"status":"ok","start_ms":2000,"end_ms":6000,"output_tokens":90,"ttft":30,"tpot":20},
                {"phase":"measure","group":1,"trial":2,"status":"ok","start_ms":12000,"end_ms":14000,"output_tokens":10,"ttft":50,"tpot":20}
            ],
            "samples":[
                {"time":0,"devices":[{"watts":900}]},
                {"time":2,"devices":[{"watts":100}]},
                {"time":4,"devices":[{"watts":200}]},
                {"time":6,"devices":[{"watts":100}]},
                {"time":8,"devices":[{"watts":900}]},
                {"time":12,"devices":[{"watts":100}]},
                {"time":14,"devices":[{"watts":100}]}
            ]
        });
        let e = energy(&report);
        assert_eq!(e["source"], "local_nvidia");
        assert_eq!(e["coverage_pct"], 100.);
        assert_eq!(e["joules"], 800.);
        assert_eq!(e["joules_per_request"], 400.);
        assert_eq!(e["joules_per_token"], 8.);
        assert_eq!(e["tokens_per_joule"], 0.125);
        assert_eq!(e["goodput_per_watt"], 1. / 800.);
        report["rows"][1]["output_tokens"] = Value::Null;
        report["rows"][2]["tpot"] = Value::Null;
        let e = energy(&report);
        assert_eq!(e["joules"], 800.);
        assert!(e["joules_per_token"].is_null());
        assert!(e["goodput_per_watt"].is_null());
        report["samples"][2]["devices"][0]["watts"] = Value::Null;
        assert!(energy(&report)["joules"].is_null());
        report["samples"] = json!([]);
        assert!(energy(&report)["source"].is_null());
        assert!(energy(&report)["joules"].is_null());
    }

    #[test]
    fn dcgm_precedes_local_power_and_incomplete_windows_are_withheld() {
        let mut report = json!({
            "rows":[{"phase":"measure","start_ms":0,"end_ms":5000,"status":"timeout"}],
            "samples":[
                {"time":0,"devices":[{"watts":500}],"server":{"DCGM_FI_DEV_POWER_USAGE":100,"dcgm_power_series":2}},
                {"time":2,"devices":[{"watts":500}],"server":{"DCGM_FI_DEV_POWER_USAGE":100,"dcgm_power_series":2}},
                {"time":4,"devices":[{"watts":500}],"server":{"DCGM_FI_DEV_POWER_USAGE":100,"dcgm_power_series":2}}
            ]
        });
        let e = energy(&report);
        assert_eq!(e["source"], "dcgm");
        assert_eq!(e["coverage_pct"], 80.);
        assert_eq!(e["joules"], 500.);
        assert_eq!(e["tokens_per_joule"], 0.);
        assert!(e["joules_per_request"].is_null());
        report["rows"][0]["end_ms"] = json!(6000);
        assert!(energy(&report)["joules"].is_null());
        report["rows"][0]["end_ms"] = json!(4000);
        report["samples"][1]["server"]["dcgm_power_series"] = json!(1);
        assert!(energy(&report)["joules"].is_null());
    }
}
