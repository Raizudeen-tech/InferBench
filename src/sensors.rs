use crate::lab::Job;
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
use sysinfo::System;
use tokio::time::{sleep, timeout};
async fn gpu() -> Value {
    let mut cmd = tokio::process::Command::new("nvidia-smi");
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    let output = cmd
        .kill_on_drop(true)
        .args([
            "--query-gpu=utilization.gpu,memory.used,memory.total,power.draw",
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
        if v.len() == 4 {
            rows.push(json!({"gpu":v[0],"vram":v[1],"capacity":v[2],"watts":v[3]}))
        }
    }
    json!(rows)
}
fn parse_metrics(body: &str) -> Value {
    let mut result = json!({});
    for line in body.lines() {
        let Some((metric, value)) = line.rsplit_once(char::is_whitespace) else {
            continue;
        };
        let name = metric.split('{').next().unwrap_or_default();
        if !matches!(
            name,
            "vllm:kv_cache_usage_perc"
                | "vllm:gpu_cache_usage_perc"
                | "vllm:num_requests_running"
                | "vllm:num_requests_waiting"
                | "vllm:prefix_cache_hits_total"
                | "vllm:prefix_cache_queries_total"
        ) {
            continue;
        }
        if let Ok(v) = value.parse::<f64>() {
            result[name] = json!(result[name].as_f64().unwrap_or_default() + v)
        }
    }
    result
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
