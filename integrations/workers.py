"""Bounded fixed-concurrency partitions. No endpoint is contacted at planning time."""

from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
import hashlib
import json
import os
from pathlib import Path
import re
import uuid

from .client import Client, scenario
from .reports import rows, summary_of


GROUP_LABEL = "inferbench.io/group"
REQUESTS_ANNOTATION = "inferbench.io/requests"
CONCURRENCY_ANNOTATION = "inferbench.io/concurrency"
GROUP_PATTERN = r"inferbench-[a-f0-9]{16}"
WORKER_COMMAND = ["python", "-B", "-m", "integrations", "worker"]


def partition(spec, count):
    """Return disjoint consecutive record ranges and concurrency allocations."""
    s = spec.get("settings")
    if (not isinstance(s, dict) or not spec.get("target", {}).get("profile") or "recipe" in spec
            or s.keys() - {"max_output", "requests", "levels", "lengths", "experiment",
                           "stream", "seed", "temperature", "timeout", "usage",
                           "logprobs", "enable_thinking"}
            or not isinstance(s.get("experiment", {}), dict)
            or s.get("experiment", {}).keys() - {"workload_seed"}
            or not all(isinstance(s.get(k), list) for k in ("levels", "lengths"))
            or len(s.get("levels", [])) != 1 or len(s.get("lengths", [])) != 1):
        raise ValueError("Use a single fixed-concurrency profile scenario without a recipe")
    n, level = s.get("requests"), s["levels"][0]
    seed = s.get("experiment", {}).get("workload_seed", 42)
    if (not all(type(x) is int for x in (n, level, seed, count))
            or not 2 <= count <= 64 or not count <= level <= n <= 10000
            or not 0 <= seed <= 2**53 - n):
        raise ValueError("Use 2–64 workers with at least one slot and one request per worker")
    parts = []
    offset = 0
    for i in range(count):
        requests = n // count + int(i < n % count)
        concurrency = level // count + int(i < level % count)
        part = deepcopy(spec)
        part["settings"].update(requests=requests, levels=[concurrency],
                                experiment={"workload_seed": seed + offset})
        parts.append(part)
        offset += requests
    return parts


def prepare(controller, workers, spec):
    """All client homes must have been provisioned independently before calling this function."""
    homes = [client.home for client in workers]
    if None in homes or len(set(homes)) != len(homes) or controller.home in homes:
        raise ValueError("Choose distinct controller and worker homes")
    parts = partition(spec, len(workers))
    full = controller.preview(spec)  # Always check the entire workload before sharding.
    if full["attempts"] != spec["settings"]["requests"]:
        raise ValueError("Unexpected extra requests in preview")
    previews = [client.preview(part) for client, part in zip(workers, parts)]
    if any(p["url"] != full["url"] or p["plan"]["provider"] != full["plan"]["provider"]
           or p["plan"]["model"] != full["plan"]["model"]
           or p["plan"]["prices"] != full["plan"]["prices"] for p in previews):
        raise ValueError("Worker destinations, models, providers and pricing must match")
    if (sum(p["attempts"] for p in previews) != full["attempts"]
            or sum(p["tokens"] for p in previews) > full["tokens"]
            or sum(p["plan"]["budget"] for p in previews) > full["plan"]["budget"]):
        raise ValueError("Worker preview totals or token limits exceed the controller allowance")
    spend = full["plan"]["spend"]
    if spend and (any(not p["plan"]["spend"] for p in previews)
                  or sum(p["plan"]["spend"] for p in previews) > spend):
        raise ValueError("Allocate a share of the spending limit to each worker profile")
    return previews


class WorkerFailure(RuntimeError):
    def __init__(self, run_id, state):
        self.state = state
        super().__init__(f"Worker {run_id} ended in {state}. Check exports and recovery hints.")


def execute(client, preview, on_started, *, on_progress=None):
    run = client.start(preview["preview_id"])
    on_started(run)
    wait_options = {} if on_progress is None else {"on_progress": on_progress}
    done = client.wait(run["id"], **wait_options)
    if done["state"] != "completed":
        state = "interrupted" if done["state"] == "interrupted" else "failed"
        raise WorkerFailure(run["id"], state)
    if done.get("export_errors") or "json" not in done.get("artifacts", {}):
        raise WorkerFailure(run["id"], "export_failed")
    return json.loads(Path(done["artifacts"]["json"]).read_text(encoding="utf-8"))


def aggregate(reports):
    """Pool observations, never per-worker percentiles or independent clock offsets."""
    samples = []
    settings = None
    ranges = []
    for report in reports:
        p = report["plan"]
        if (report["state"] != "completed" or p["mode"] != "unique"
                or p["load"] != "concurrency" or len(p["levels"]) != 1
                or p.get("warmup", 0) or p.get("retries", 0)
                or p.get("experiment", {}).get("trials", 1) != 1
                or not isinstance(p.get("experiment", {}).get("workload_seed"), int)):
            raise ValueError("Incomplete or unsupported shard")
        shared = {k: p.get(k) for k in (
            "base_url", "model", "provider", "max_output", "lengths", "temperature",
            "seed", "stream", "usage", "timeout", "logprobs", "enable_thinking",
        )}
        if settings is not None and shared != settings:
            raise ValueError("Worker plans differ")
        settings = shared
        start = p["experiment"]["workload_seed"]
        data = list(rows(report))
        if len(data) != p["requests"]:
            raise ValueError("Incomplete worker request count")
        ranges.append((start, start + len(data)))
        samples.extend(data)
    ranges.sort()
    if len(ranges) < 2 or any(a[1] != b[0] for a, b in zip(ranges, ranges[1:])):
        raise ValueError("Expected adjacent disjoint workload seed ranges")
    return {**summary_of(samples), "workers": len(ranges), "requests_per_second": None,
            "note": "Independent worker clocks. Only request counts and pooled latencies are combined."}


def run_local(workers, previews, on_started):
    """Execute *reviewed* previews once. One subprocess-backed agent home per worker."""
    if len(workers) != len(previews) or not 2 <= len(workers) <= 64:
        raise ValueError("Expected a preview per worker")
    with ThreadPoolExecutor(max_workers=len(workers)) as pool:
        jobs = [pool.submit(execute, client, p, on_started) for client, p in zip(workers, previews)]
        return aggregate([job.result() for job in jobs])


def _fingerprint(preview):
    # Avoid embedding endpoint identifiers, input records or credentials in manifests.
    data = json.dumps(preview["plan"], sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(data.encode()).hexdigest()


def kubernetes(previews, image, claim, secret_prefix, *, auth_env=()):
    """Generate a Kubernetes List. This function never accesses a cluster."""
    if not 2 <= len(previews) <= 64:
        raise ValueError("Expected 2–64 worker previews")
    auth_env = tuple(auth_env)
    if len(set(auth_env)) != len(auth_env) or any(
        not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", name)
        or name.startswith(("INFERBENCH_", "PYTHON", "LD_", "DYLD_")) or name == "PATH"
        for name in auth_env
    ):
        raise ValueError("Use distinct, non-reserved credential environment variable names")
    group = "inferbench-" + uuid.uuid4().hex[:16]
    jobs = []
    for i, preview in enumerate(previews):
        name = f"{group}-{i}"
        container = {
            "name": "worker", "image": image,
            "command": WORKER_COMMAND.copy(),
            "args": [name, str(i), str(len(previews)), _fingerprint(preview)],
            "securityContext": {"allowPrivilegeEscalation": False, "runAsNonRoot": True,
                                "capabilities": {"drop": ["ALL"]}},
            "volumeMounts": [
                {"name": "inputs", "mountPath": "/inputs", "readOnly": True},
                {"name": "results", "mountPath": "/results"},
            ],
        }
        if auth_env:
            container["env"] = [
                {"name": key, "valueFrom": {"secretKeyRef": {"name": f"{secret_prefix}-{i}", "key": key}}}
                for key in auth_env
            ]
        pod = {
            "automountServiceAccountToken": False, "restartPolicy": "Never",
            "containers": [container],
            "volumes": [
                {"name": "inputs", "secret": {"secretName": f"{secret_prefix}-{i}"}},
                {"name": "results", "persistentVolumeClaim": {"claimName": claim}},
            ],
        }
        jobs.append({
            "apiVersion": "batch/v1", "kind": "Job",
            "metadata": {"name": name, "labels": {GROUP_LABEL: group}, "annotations": {
                REQUESTS_ANNOTATION: str(preview["attempts"]),
                CONCURRENCY_ANNOTATION: str(preview["plan"]["levels"][0]),
            }},
            "spec": {"backoffLimit": 0, "template": {
                "metadata": {"labels": {GROUP_LABEL: group}}, "spec": pod,
            }},
        })
    return {"apiVersion": "v1", "kind": "List", "items": jobs}


def worker(name, index, count, digest, *, binary="inferbench",
           inputs=Path("/inputs"), results=Path("/results")):
    """Container entry point. Requires pre-provisioned volumes and a matching local preview."""
    if (not re.fullmatch(GROUP_PATTERN + "-" + str(index), name) or not 0 <= index < count
            or not re.fullmatch(r"[a-f0-9]{64}", digest)):
        raise ValueError("Invalid worker name, index or fingerprint")
    spec = scenario(inputs / "scenario.json")
    shard = partition(spec, count)[index]
    home = results / name
    try:
        home.mkdir(mode=0o700)
    except FileExistsError:
        raise RuntimeError("Worker already claimed. Inspect its history before another run.") from None
    # Keep the claim even after failure and publish each snapshot atomically for readers.
    progress = {"schema_version": 1, "worker": name, "fingerprint": digest,
                "planned": shard["settings"]["requests"], "state": "validating",
                "measured": 0, "successful": 0, "active": 0}

    def save(**updates):
        progress.update(updates)
        temporary = home / "progress.tmp"
        temporary.write_text(json.dumps(progress), encoding="utf-8")
        temporary.replace(home / "progress.json")

    def started(run):
        save(state="running", run_id=run["id"])
        print(f"Started worker {index}, run {run['id']}", flush=True)

    def update(run):
        counts = run.get("summary") or run
        save(measured=counts.get("measured", progress["measured"]),
             successful=counts.get("successful", progress["successful"]), active=run.get("active", 0))

    save()
    try:
        (home / "profiles.toml").symlink_to((inputs / "profiles.toml").absolute())
        os.environ["INFERBENCH_IDLE_SECONDS"] = "0"
        client = Client(binary, home=home)
        preview = client.preview(shard)
        if _fingerprint(preview) != digest:
            save(state="failed", reason="preview_changed")
            raise RuntimeError("Worker plan differs from the reviewed preview")
        save(state="starting")
        report = execute(client, preview, started, on_progress=update)
        if report.get("id") != progress["run_id"] or _fingerprint(report) != digest:
            raise WorkerFailure(progress["run_id"], "export_failed")
        counts = summary_of(list(rows(report)))
        if counts["measured"] + counts["dropped"] != progress["planned"]:
            raise WorkerFailure(progress["run_id"], "export_failed")
        save(state="completed", measured=counts["measured"], successful=counts["successful"], active=0)
    except WorkerFailure as error:
        save(state=error.state, active=0)
        raise
    except Exception:
        if progress["state"] != "failed":
            if progress["state"] in {"starting", "running"}:
                save(state="unknown", reason="check_worker_history")
            else:
                save(state="failed", reason="preflight_failed")
        raise RuntimeError(f"Worker {index} ended in {progress['state']}. Check the worker history.") from None
