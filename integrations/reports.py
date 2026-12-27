"""Local analysis of v1, v2 and v3 exports. External clients are always supplied by the caller."""

import json
import math
from pathlib import Path
from collections.abc import Mapping


# Only numeric observations can enter exports. Identifiers, arbitrary provider
# fields, endpoint strings, prompts, responses and device labels stay private.
_FIELDS = (
    "group", "trial", "concurrency", "index", "start_ms", "first_ms", "last_ms", "end_ms",
    "ttft", "ttfb", "tpot", "latency", "first_generated_ms", "second_chunk_ms",
    "input_tokens", "output_tokens", "completion_tokens", "reasoning_tokens",
    "cached_tokens", "queue_depth", "dispatch_lag_ms", "stall_count",
    "dns_ms", "connect_ms", "headers_ms", "receive_ms", "sent_bytes", "received_bytes",
    "tcp_connect_ms", "send_wait_ms", "headers_to_body_ms", "ttft_after_connect_ms",
    "ttfb_after_connect_ms", "latency_after_connect_ms", "workflow_step", "session", "next_step",
    "visible_decode_ms", "full_decode_ms", "first_gap_ms", "gap_count", "visible_tokens_delta",
    "draft_tokens", "accepted_draft_tokens", "draft_acceptance_pct", "verification_steps",
    "accepted_prediction_tokens", "rejected_prediction_tokens", "input_audio_tokens",
    "output_audio_tokens", "tool_input_tokens", "e2e_output_tok_per_sec",
)

_SERVER = frozenset("""
    vllm:kv_cache_usage_perc vllm:gpu_cache_usage_perc vllm:num_requests_running
    vllm:num_requests_waiting vllm:num_requests_swapped vllm:prefix_cache_hits_total
    vllm:prefix_cache_queries_total vllm:prompt_tokens_total vllm:generation_tokens_total
    vllm:num_preemptions_total vllm:spec_decode_num_drafts_total vllm:spec_decode_num_draft_tokens_total
    vllm:spec_decode_num_accepted_tokens_total sglang:num_running_reqs sglang:num_queue_reqs
    sglang:token_usage sglang:cache_hit_rate sglang:spec_accept_length llamacpp:requests_processing
    llamacpp:requests_deferred llamacpp:kv_cache_usage_ratio DCGM_FI_DEV_POWER_USAGE
    DCGM_FI_DEV_GPU_TEMP DCGM_FI_DEV_GPU_UTIL DCGM_FI_DEV_FB_USED DCGM_FI_DEV_FB_FREE
    dcgm_power_series
""".split())


def _samples(report):
    if report.get("schema_version") not in (2, 3):
        raise ValueError("Telemetry requires Studio v2 or v3")
    for sample in report.get("samples", []):
        if not _number(sample.get("time")):
            continue
        sources = [("host", None, sample, ("cpu", "ram", "ram_total")),
                   ("server", None, sample.get("server") or {}, _SERVER)]
        for index, device in enumerate(sample.get("devices") or []):
            sources.append(("gpu", index, device, ("gpu", "vram", "capacity", "watts", "temperature_c")))
        for source, index, values, keys in sources:
            for name in sorted(keys):
                if _number(values.get(name)):
                    yield {"seconds": float(sample["time"]), "source": source, "device": index,
                           "metric": name, "value": float(values[name])}


def _number(x):
    return type(x) in (int, float) and math.isfinite(x)


def rows(report):
    version = report.get("schema_version")
    if version == 1:
        raw = (dict(row, group=i, concurrency=step["concurrency"], phase="measure")
               for i, step in enumerate(report["steps"], 1) for row in step["requests"])
    elif version in (2, 3):
        raw = iter(report["rows"])
    else:
        raise ValueError("Expected an InferBench v1, v2 or v3 report")
    for r in raw:
        if r.get("phase") != "measure" and not (
            r.get("phase") == "drop" and r.get("purpose") == "measure"
        ):
            continue
        row = {k: r[k] if _number(r.get(k)) else None for k in _FIELDS}
        row["dropped"] = r.get("phase") == "drop"
        row["success"] = r.get("status") == "ok" and not row["dropped"]
        if version == 1:
            start, first, last = row["start_ms"], row["first_ms"], row["last_ms"]
            row["latency"] = row["end_ms"] - start
            row["ttft"] = None if first is None else first - start
            chunk, count = r.get("first_chunk_tokens"), row["output_tokens"]
            if (first is not None and last is not None and last > first
                    and _number(chunk) and chunk > 0 and count is not None and count > chunk):
                row["tpot"] = (last - first) / (count - chunk)
        yield row


def summary_of(data):
    ok = [r for r in data if r["success"]]
    dropped = sum(r["dropped"] for r in data)
    out = {"measured": len(data) - dropped, "dropped": dropped, "successful": len(ok),
           "failed": len(data) - dropped - len(ok)}
    for metric in ("ttft", "latency", "tpot"):
        samples = sorted(r[metric] for r in ok if r[metric] is not None)
        out[f"{metric}_count"] = len(samples)
        for percentile in (50, 95, 99):
            rank = math.ceil(len(samples) * percentile / 100)
            out[f"{metric}_p{percentile}_ms"] = samples[rank - 1] if rank else None
    return out


def summarize(report, *, metrics=()):
    """Each trusted Python metric extension returns a mapping of names to numbers."""
    clean = list(rows(report))
    out = summary_of(clean)
    for metric in metrics:
        extras = metric([r.copy() for r in clean])
        if (not isinstance(extras, Mapping) or out.keys() & extras.keys()
                or not all(isinstance(k, str) and k and _number(v) for k, v in extras.items())):
            raise ValueError("Use new metric names and finite numeric values")
        out.update(extras)
    return out


def convert_dataset(records, destination, convert):
    """Use a custom Python loader to turn local records into Studio chat JSONL."""
    converted = []
    for record in records:
        item = convert(record)
        if not isinstance(item, dict) or not ("prompt" in item or "messages" in item):
            raise ValueError("Dataset extension must return prompt or messages")
        converted.append(json.dumps(item, ensure_ascii=False, allow_nan=False))
    with Path(destination).open("x", encoding="utf-8") as stream:
        for line in converted:
            stream.write(line + "\n")
    return len(converted)


def export_reports(reports, destination, *, telemetry=False):
    """Combine reports by index. Use a fresh local .jsonl, .png or .parquet path."""
    destination = Path(destination)
    reader = _samples if telemetry else rows
    if telemetry and destination.suffix.lower() not in (".jsonl", ".parquet"):
        raise ValueError("Choose .jsonl or .parquet for telemetry")
    data = [dict(r, report=i) for i, report in enumerate(reports, 1) for r in reader(report)]
    if not data:
        raise ValueError("No measured observations to export")
    suffix = destination.suffix.lower()
    if suffix == ".jsonl":
        with destination.open("x", encoding="utf-8") as stream:
            for row in data:
                stream.write(json.dumps(row, allow_nan=False) + "\n")
    elif suffix == ".parquet":
        import pyarrow as pa
        import pyarrow.parquet as pq

        table = pa.Table.from_pylist(data)
        with destination.open("xb") as stream:
            pq.write_table(table, stream)
    elif suffix == ".png":
        from matplotlib.figure import Figure

        figure = Figure(figsize=(10, 6), layout="constrained")
        axes = figure.subplots(2, 1)
        for idx in sorted({r["report"] for r in data}):
            series = [r for r in data if r["report"] == idx and not r["dropped"]]
            for ax, field, label in zip(axes, ("ttft", "latency"),
                                         ("First visible answer (ms)", "End-to-end latency (ms)")):
                values = [r[field] if r["success"] else None for r in series]
                ax.plot(range(1, len(series) + 1), values, ".-", label=f"Report {idx}")
                ax.set_ylabel(label)
                ax.grid(alpha=0.2)
        axes[0].legend()
        axes[1].set_xlabel("Measured request in report order")
        figure.suptitle("InferBench  /  Successful request timings")
        with destination.open("xb") as stream:
            figure.savefig(stream, format="png", dpi=150)
    else:
        raise ValueError("Choose .jsonl, .parquet or .png")
    return len(data)


def _record_metrics(meter, metrics):
    for name, value in metrics.items():
        meter.create_histogram("inferbench." + name, unit="ms" if name.endswith("_ms") else "1").record(value)


def publish(report, *, mlflow=None, wandb=None, otel_meter=None, tracker=None):
    """Opt in with caller-owned SDK clients or a callable that receives numeric metrics."""
    metrics = {k: v for k, v in summarize(report).items() if _number(v)}
    if mlflow is not None:
        mlflow.log_metrics(metrics.copy())
    if wandb is not None:
        wandb.log(metrics.copy())
    if otel_meter is not None:
        _record_metrics(otel_meter, metrics)
    if tracker is not None:
        tracker(metrics.copy())
    return metrics
