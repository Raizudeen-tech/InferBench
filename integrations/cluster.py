"""Optional kubectl orchestration and offline collection for generated worker Jobs."""

from dataclasses import dataclass
import json
from pathlib import Path
import re
import subprocess

from .workers import (
    CONCURRENCY_ANNOTATION, GROUP_LABEL, GROUP_PATTERN, REQUESTS_ANNOTATION,
    WORKER_COMMAND, _fingerprint, aggregate,
)


@dataclass(frozen=True)
class Shard:
    name: str
    fingerprint: str
    requests: int
    concurrency: int


def inventory(manifest):
    """Accept a full, contiguous inventory produced by the shard planner."""
    try:
        jobs = manifest["items"]
        if (manifest["apiVersion"] != "v1" or manifest["kind"] != "List"
                or not isinstance(jobs, list) or not 2 <= len(jobs) <= 64):
            raise ValueError
        group = jobs[0]["metadata"]["labels"][GROUP_LABEL]
        if not re.fullmatch(GROUP_PATTERN, group):
            raise ValueError
        by_name = {}
        for job in jobs:
            meta, spec = job["metadata"], job["spec"]
            name = meta["name"]
            pod = spec["template"]["spec"]
            container, = pod["containers"]
            shard_name, index, count, digest = container["args"]
            requests = int(meta["annotations"][REQUESTS_ANNOTATION])
            concurrency = int(meta["annotations"][CONCURRENCY_ANNOTATION])
            if (job["apiVersion"] != "batch/v1" or job["kind"] != "Job"
                    or meta["labels"][GROUP_LABEL] != group or name in by_name
                    or name != shard_name or name != f"{group}-{int(index)}"
                    or count != str(len(jobs)) or not re.fullmatch(r"[a-f0-9]{64}", digest)
                    or not 1 <= concurrency <= requests or container["command"] != WORKER_COMMAND
                    or spec["backoffLimit"] != 0 or spec.get("parallelism", 1) != 1
                    or spec.get("completions", 1) != 1 or spec.get("backoffLimitPerIndex") is not None
                    or pod["restartPolicy"] != "Never" or pod["automountServiceAccountToken"] is not False):
                raise ValueError
            by_name[name] = Shard(name, digest, requests, concurrency)
        ordered = [by_name[f"{group}-{i}"] for i in range(len(jobs))]
        if sum(shard.requests for shard in ordered) > 10_000:
            raise ValueError
    except (AttributeError, KeyError, TypeError, ValueError):
        raise ValueError("Expected the complete generated Kubernetes shard inventory") from None
    return group, ordered


def _kubectl(binary, context, namespace, args, *, payload=None):
    if not isinstance(context, str) or not context.strip() or not re.fullmatch(
        r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", namespace or ""
    ):
        raise ValueError("Provide an explicit kubectl context and namespace")
    command = [binary, f"--context={context}", f"--namespace={namespace}", "--request-timeout=20s", *args]
    return subprocess.run(command, input=payload, capture_output=True, text=True,
                          encoding="utf-8", timeout=60, check=False)


def launch(manifest, *, context, namespace, kubectl="kubectl"):
    """Create reviewed Jobs once. A failed submission can leave Jobs running."""
    group, shards = inventory(manifest)
    if any(job["metadata"].get("namespace", namespace) != namespace for job in manifest["items"]):
        raise ValueError("Every Job must use the selected namespace")
    try:
        reply = _kubectl(kubectl, context, namespace, ["create", "-f", "-", "-o", "name"],
                         payload=json.dumps(manifest, allow_nan=False))
    except subprocess.TimeoutExpired:
        reply = None
    if reply is None or reply.returncode:
        raise RuntimeError(f"Submission outcome for {group} is uncertain. Check cluster status before taking action.")
    return {"group": group, "jobs": [shard.name for shard in shards],
            "context": context, "namespace": namespace, "state": "submitted"}


def _read_json(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def _artifact(root, *parts):
    path = root.joinpath(*parts).resolve()
    if not path.is_relative_to(root):
        raise ValueError("Worker artifact resolves outside the results directory")
    return path


def _progress(root, shard):
    try:
        data = _read_json(_artifact(root, shard.name, "progress.json"))
    except FileNotFoundError:
        return {"state": "awaiting_worker", "measured": None, "successful": None, "active": None}
    measured, successful, active = (data.get(k) for k in ("measured", "successful", "active"))
    state, run_id = data.get("state"), data.get("run_id")
    if (data.get("schema_version") != 1 or data.get("worker") != shard.name
            or data.get("fingerprint") != shard.fingerprint or data.get("planned") != shard.requests
            or state not in {"validating", "starting", "running", "completed", "failed",
                             "export_failed", "interrupted", "unknown"}
            or not all(type(x) is int for x in (measured, successful, active))
            or not 0 <= successful <= measured <= shard.requests or not 0 <= active <= shard.concurrency
            or (run_id is not None and (type(run_id) is not int or run_id < 0))
            or (state == "completed" and run_id is None)):
        raise ValueError(f"Invalid progress snapshot for {shard.name}")
    return {"state": state, "measured": measured, "successful": successful, "active": active,
            "run_id": run_id}


def _job_state(job):
    conditions = {c["type"] for c in job.get("conditions", []) if c.get("status") == "True"}
    if "Failed" in conditions or "FailureTarget" in conditions:
        return "failed"
    if "Complete" in conditions:
        return "completed"
    return "active" if job.get("active") else "pending"


def status(manifest, *, results=None, context=None, namespace=None, kubectl="kubectl"):
    """Describe Kubernetes Job state and logical progress from an optional mounted claim."""
    group, shards = inventory(manifest)
    states = None
    if context is not None or namespace is not None:
        try:
            reply = _kubectl(kubectl, context, namespace,
                             ["get", "jobs", "-l", f"{GROUP_LABEL}={group}", "-o", "json"])
        except subprocess.TimeoutExpired:
            reply = None
        if reply is None or reply.returncode:
            raise RuntimeError("Could not read Kubernetes Job status. Check context, namespace and permissions.")
        states = {item["metadata"]["name"]: _job_state(item.get("status", {}))
                  for item in json.loads(reply.stdout)["items"]}
    if results is None and states is None:
        raise ValueError("Provide a mounted results directory or a Kubernetes context and namespace")
    root = Path(results).resolve(strict=True) if results is not None else None
    if root is not None and not root.is_dir():
        raise ValueError("Provide a results directory")
    workers = []
    for shard in shards:
        progress = _progress(root, shard) if root is not None else {
            "state": "unobserved", "measured": None, "successful": None, "active": None,
        }
        job_state = states.get(shard.name, "missing") if states is not None else None
        workers.append({"name": shard.name, "planned": shard.requests,
                        "job_state": job_state, **progress})
    observed = [item for item in workers if item["measured"] is not None]
    return {"group": group, "workers": workers, "planned": sum(s.requests for s in shards),
            "workers_with_progress": len(observed),
            "observed_measured": sum(w["measured"] for w in observed) if observed else None,
            "observed_successful": sum(w["successful"] for w in observed) if observed else None,
            "complete": all(w["state"] == "completed" or (
                root is None and w["job_state"] == "completed"
            ) for w in workers),
            "needs_review": any(w["job_state"] == "failed" or w["state"] in {
                "failed", "export_failed", "interrupted", "unknown",
            } for w in workers)}


def collect(manifest, results):
    """Collect only a complete inventory of already-exported reports. No cluster access."""
    group, shards = inventory(manifest)
    root = Path(results).resolve(strict=True)
    snapshot = status(manifest, results=root)
    if not snapshot["complete"]:
        unfinished = ", ".join(f"{w['name']} ({w['state']})" for w in snapshot["workers"]
                               if w["state"] != "completed")
        raise ValueError(f"Worker reports are incomplete. Check {unfinished}")
    reports = []
    artifacts = []
    for shard, worker in zip(shards, snapshot["workers"]):
        run_id = worker["run_id"]
        folder = (shard.name, "reports", str(run_id))
        record = {format_: _artifact(root, *folder, f"report.{format_}") for format_ in ("json", "html")}
        if not all(path.is_file() for path in record.values()):
            raise ValueError(f"Missing JSON or HTML export for {shard.name}")
        report = _read_json(record["json"])
        if (report.get("id") != run_id or _fingerprint(report) != shard.fingerprint
                or report["plan"]["requests"] != shard.requests
                or report["plan"]["levels"] != [shard.concurrency]):
            raise ValueError(f"Worker report does not match the reviewed shard for {shard.name}")
        reports.append(report)
        artifacts.append({"worker": shard.name, **{key: str(path) for key, path in record.items()}})
    return {"group": group, **aggregate(reports), "artifacts": artifacts}
