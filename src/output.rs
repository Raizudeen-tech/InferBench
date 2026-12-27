use crate::runner::Report;
use anyhow::{Context, Result, ensure};
use std::{
    fs::{self, File},
    io::{BufWriter, Write},
    path::Path,
};

pub fn prepare(path: &Path) -> Result<()> {
    ensure!(
        !path.exists(),
        "{} already exists, choose a new output path",
        path.display()
    );
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    Ok(())
}

pub fn save(path: &Path, data: &[u8]) -> Result<()> {
    save_quiet(path, data)?;
    println!("Saved {}", path.display());
    Ok(())
}

pub fn save_quiet(path: &Path, data: &[u8]) -> Result<()> {
    let mut file =
        File::create_new(path).with_context(|| format!("creating {}", path.display()))?;
    file.write_all(data)?;
    Ok(())
}

pub fn dashboard(data: &str) -> Result<String> {
    let report: serde_json::Value = serde_json::from_str(data)?;
    let valid = match report["schema_version"].as_u64() {
        Some(1) => report["steps"].as_array().is_some_and(|steps| {
            !steps.is_empty()
                && steps.len() <= 64
                && steps.iter().all(|step| {
                    step["requests"]
                        .as_array()
                        .is_some_and(|rows| !rows.is_empty())
                })
        }),
        Some(2 | 3) => {
            report["rows"].is_array()
                && report["samples"].is_array()
                && report["plan"]["prices"].is_object()
        }
        _ => false,
    };
    ensure!(valid, "expected an InferBench v1, v2 or v3 report");
    Ok(studio_dashboard(data))
}

pub fn studio_dashboard(data: &str) -> String {
    // Keep untrusted strings out of the HTML parser and out of JavaScript source.
    let escaped = data.replace('<', r"\u003c");
    let defaults = serde_json::to_string(&crate::plan::Plan::default()).unwrap();
    let css = include_str!("../ui/dist/app.css");
    let js = include_str!("../ui/dist/app.js").replace("</script", r"<\/script");
    format!(
        r#"<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>InferBench report</title><style>{css}</style><div id="root"></div><script type="application/json" id="report">{escaped}</script><script>window.__DEFAULTS__={defaults};window.__REPORT__=JSON.parse(document.getElementById('report').textContent)</script><script type="module">{js}</script>"#
    )
}

pub fn csv(path: &Path, report: &Report<'_>) -> Result<()> {
    let mut file = BufWriter::new(File::create_new(path)?);
    writeln!(
        file,
        "concurrency,request,status,http_status,error,start_ms,first_ms,last_ms,end_ms,ttft_ms,tpot_ms,decode_tok_s,latency_ms,input_tokens,output_tokens,first_chunk_tokens,content_events,longest_gap_ms,finish_reason,prompt_tokens_per_second,input_tokens_per_ttft_second,ttfb_ms,byte_to_text_ms,events_before_text,reasoning_tokens,estimated_reasoning_tokens,reasoning_ms,reasoning_window_ms,reasoning_tokens_per_second,estimated_reasoning_tokens_per_second,content_latency_ms,stream_tail_ms,content_output_tok_per_sec,estimated_tpot_ms"
    )?;
    fn value(x: Option<impl ToString>) -> String {
        x.map(|v| v.to_string()).unwrap_or_default()
    }
    for step in &report.steps {
        for (i, r) in step.requests.iter().enumerate() {
            writeln!(
                file,
                "{},{},{},{},{},{},{},{},{},{},{},{},{},{},{},{},{},{},{},{},{},{},{},{},{},{},{},{},{},{},{},{},{},{}",
                step.concurrency,
                i + 1,
                r.status,
                value(r.http_status),
                value(r.error),
                r.start_ms,
                value(r.first_ms),
                value(r.last_ms),
                r.end_ms,
                value(r.ttft()),
                value(r.tpot()),
                value(r.tpot().map(|n| 1000. / n)),
                r.latency(),
                value(r.input_tokens),
                value(r.output_tokens),
                value(r.first_chunk_tokens),
                r.content_events,
                value(r.longest_gap_ms),
                value(r.finish_reason),
                value(r.prompt_tokens_per_second),
                value(r.input_tokens_per_ttft_second),
                value(r.ttfb()),
                value(r.byte_to_text()),
                value(r.events_before_text),
                value(r.reasoning_tokens),
                value(r.estimated_reasoning_tokens),
                value(r.reasoning_ms),
                value(r.reasoning_window_ms),
                value(r.reasoning_tokens_per_second),
                value(r.estimated_reasoning_tokens_per_second),
                value(r.diagnostics.delivery.content_latency_ms),
                value(r.diagnostics.delivery.stream_tail_ms),
                value(r.diagnostics.delivery.content_output_tok_per_sec),
                value(r.diagnostics.delivery.estimated_tpot_ms)
            )?;
        }
    }
    file.flush()?;
    println!("Saved {}", path.display());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn embeds_escaped_json_offline() {
        let html =
            dashboard(r#"{"schema_version":1,"steps":[{"concurrency":1,"requests":[{}]}],"model":"</script><script>alert(1)"}"#)
                .unwrap();
        assert!(html.contains(r"\u003c/script>"));
        assert!(!html.contains("src=\"app.js\""));
        assert!(!html.contains("href=\"styles.css\""));
        assert!(html.contains("id=\"report\""));
    }
}
