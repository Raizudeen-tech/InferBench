"""Optional commands for local reports, agent previews and reviewed worker Jobs."""

import argparse
from contextlib import redirect_stdout
import json
from pathlib import Path
import sys

from . import (Client, convert_dataset, export_reports, list_plugins, load_plugin,
               publish, scenario, summarize)
from .cluster import collect, launch, status
from .tracking import BUILTIN_TRACKERS, publisher
from .workers import aggregate, kubernetes, prepare, run_local, worker


def main():
    parser = argparse.ArgumentParser(prog="python -m integrations")
    parser.add_argument("--binary", default="inferbench")
    commands = parser.add_subparsers(dest="cmd", required=True)
    commands.add_parser("preview").add_argument("scenario")
    commands.add_parser("start").add_argument("preview_id")
    commands.add_parser("wait").add_argument("run_id", type=int)
    for group in ("export", "aggregate"):
        sub = commands.add_parser(group)
        sub.add_argument("files", type=Path, nargs="+")
        if group == "export":
            sub.add_argument("--out", required=True, type=Path)
            sub.add_argument("--telemetry", action="store_true")
    distributed = commands.add_parser("shard")
    distributed.add_argument("scenario")
    distributed.add_argument("--home", required=True, action="append")
    action = distributed.add_mutually_exclusive_group()
    action.add_argument("--execute", action="store_true")
    action.add_argument("--manifest", type=Path)
    distributed.add_argument("--image")
    distributed.add_argument("--claim")
    distributed.add_argument("--secret-prefix")
    distributed.add_argument("--auth-env", action="append", default=[])
    pod = commands.add_parser("worker", help="internal container entry point")
    pod.add_argument("name")
    pod.add_argument("index", type=int)
    pod.add_argument("count", type=int)
    pod.add_argument("digest")
    cluster = commands.add_parser("cluster", help="orchestrate reviewed Kubernetes Jobs")
    operations = cluster.add_subparsers(dest="cluster_action", required=True)
    for operation in ("launch", "status", "collect"):
        sub = operations.add_parser(operation)
        sub.add_argument("manifest", type=Path)
        if operation != "collect":
            sub.add_argument("--context", required=operation == "launch")
            sub.add_argument("--namespace", required=operation == "launch")
            sub.add_argument("--kubectl", default="kubectl")
        if operation != "launch":
            sub.add_argument("--results", required=operation == "collect", type=Path)
        if operation == "collect":
            sub.add_argument("--out", type=Path, help="save the aggregate to a fresh JSON file")
    commands.add_parser("plugins", help="list installed plugin names")
    conversion = commands.add_parser("convert-dataset", help="convert local JSONL with a selected plugin")
    conversion.add_argument("input", type=Path)
    conversion.add_argument("--out", type=Path, required=True)
    conversion.add_argument("--plugin", required=True)
    analysis = commands.add_parser("summarize", help="show report metrics with optional plugins")
    analysis.add_argument("report", type=Path)
    analysis.add_argument("--metric", action="append", default=[])
    tracking = commands.add_parser("track", help="preview or publish allowlisted numeric metrics")
    tracking.add_argument("report", type=Path)
    tracking.add_argument("--tracker", help="mlflow, wandb, otel, or an installed tracker plugin")
    tracking.add_argument("--destination", help="explicit URL for a built-in tracker")
    tracking.add_argument("--run-id", help="existing MLflow or Weights & Biases run ID")
    tracking.add_argument("--entity", help="Weights & Biases entity")
    tracking.add_argument("--project", help="Weights & Biases project")
    tracking.add_argument("--step", type=int, help="MLflow metric step (default 0)")
    tracking.add_argument("--publish", action="store_true")
    args = parser.parse_args()
    client = Client(args.binary)

    def started(run):
        print(f"Run {run['id']} {run.get('dashboard_url', '')}", file=sys.stderr, flush=True)

    if args.cmd == "worker":
        worker(args.name, args.index, args.count, args.digest, binary=args.binary)
        return 0
    if args.cmd == "shard":
        if args.manifest and not all((args.image, args.claim, args.secret_prefix)):
            parser.error("--manifest requires --image, --claim and --secret-prefix")
        if args.auth_env and not args.manifest:
            parser.error("--auth-env requires --manifest")
        workers = [Client(args.binary, home=home) for home in args.home]
        previews = prepare(client, workers, scenario(args.scenario))
        if args.execute:
            result = run_local(workers, previews, started)
        elif args.manifest:
            manifest = kubernetes(previews, args.image, args.claim, args.secret_prefix,
                                  auth_env=args.auth_env)
            with args.manifest.open("x", encoding="utf-8") as f:
                json.dump(manifest, f, indent=2)
            result = {"jobs": len(previews), "manifest": str(args.manifest)}
        else:
            result = [{"attempts": p["attempts"], "levels": p["plan"]["levels"],
                       "tokens": p["tokens"], "cost": p["cost"]} for p in previews]
    elif args.cmd == "preview":
        result = client.preview(scenario(args.scenario))
    elif args.cmd in ("start", "wait"):
        if args.cmd == "start":
            run = client.start(args.preview_id)
            started(run)
            args.run_id = run["id"]
        result = client.wait(args.run_id)
    elif args.cmd == "cluster":
        manifest = json.loads(args.manifest.read_text(encoding="utf-8-sig"))
        if args.cluster_action == "collect":
            result = collect(manifest, args.results)
            if args.out is not None:
                with args.out.open("x", encoding="utf-8") as stream:
                    json.dump(result, stream, indent=2, allow_nan=False)
        else:
            connection = {"context": args.context, "namespace": args.namespace, "kubectl": args.kubectl}
            if args.cluster_action == "launch":
                result = launch(manifest, **connection)
            else:
                result = status(manifest, results=args.results, **connection)
    elif args.cmd == "plugins":
        result = list_plugins()
    elif args.cmd == "convert-dataset":
        plugin = load_plugin("dataset", args.plugin)
        with args.input.open(encoding="utf-8-sig") as stream:
            records = (json.loads(line) for line in stream if line.strip())
            count = convert_dataset(records, args.out, plugin)
        result = {"rows": count}
    elif args.cmd in {"summarize", "track"}:
        report = json.loads(args.report.read_text(encoding="utf-8-sig"))
        if args.cmd == "summarize":
            result = summarize(report, metrics=[load_plugin("metric", metric) for metric in args.metric])
        else:
            if args.publish and not args.tracker:
                parser.error("--publish requires --tracker")
            options = {key: getattr(args, key) for key in ("destination", "run_id", "entity", "project", "step")}
            if args.tracker not in BUILTIN_TRACKERS and any(value is not None for value in options.values()):
                parser.error("Tracker destination and run options require mlflow, wandb or otel")
            tracker = None
            if args.publish:
                tracker = (publisher(args.tracker, **options) if args.tracker in BUILTIN_TRACKERS
                           else load_plugin("tracker", args.tracker))
            with redirect_stdout(sys.stderr):
                result = publish(report, tracker=tracker)
    else:
        reports = [json.loads(f.read_text(encoding="utf-8-sig")) for f in args.files]
        if args.cmd == "export":
            result = {"rows": export_reports(reports, args.out, telemetry=args.telemetry)}
        else:
            result = aggregate(reports)
    print(json.dumps(result, indent=2, allow_nan=False))
    if args.cmd in ("start", "wait"):
        s = result.get("summary") or {}
        return int(result["state"] != "completed" or bool(result.get("export_errors"))
                   or s.get("measured") != s.get("successful"))
    if args.cmd == "aggregate" or getattr(args, "execute", False):
        return int(bool(result["failed"] or result["dropped"]))
    if args.cmd == "cluster" and args.cluster_action == "collect":
        return int(bool(result["failed"] or result["dropped"]))
    if args.cmd == "cluster" and args.cluster_action == "status":
        return int(result["needs_review"])
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, KeyError, RuntimeError, ImportError) as error:
        sys.exit(str(error))
