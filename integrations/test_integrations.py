"""Run with python -B -m unittest integrations.test_integrations. No live services."""

import importlib.util
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch

from . import Client, OperationError, convert_dataset, export_reports, publish, scenario, summarize
from .workers import aggregate, kubernetes, partition, prepare, run_local


SPEC = {"model": "fixture", "target": {"profile": "approved"},
        "settings": {"lengths": [512], "levels": [3], "requests": 5, "max_output": 128}}


def preview(spec, budget):
    s = spec["settings"]
    plan = dict(s, provider="Ollama", prices={}, model="fixture", mode="unique",
                load="concurrency", budget=budget, spend=0, base_url="private-url")
    return {"preview_id": "private-id", "attempts": s["requests"],
            "tokens": 640 * s["requests"], "plan": plan, "url": "private-url"}


def report(spec):
    return {"state": "completed", "schema_version": 3, "plan": preview(spec, 5000)["plan"],
            "rows": [{"phase": "warmup", "status": "ok", "ttft": 90}] + [
                {"phase": "measure", "status": "ok", "ttft": i + 1, "latency": 20,
                 "response": "private-response", "custom": "private-data"}
                for i in range(spec["settings"]["requests"])
            ]}


class Tests(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.folder = Path(directory.name)

    def test_protocol(self):
        with patch("integrations.client.subprocess.run") as command:
            command.return_value.returncode = 0
            command.return_value.stdout = b'{"api_version":1,"ok":true,"data":{"ready":true,"state":"interrupted"}}'
            self.assertEqual(Client().wait(4)["state"], "interrupted")
            self.assertEqual(command.call_count, 1)
            self.assertEqual(json.loads(command.call_args.kwargs["input"]), {"id": 4})
            self.assertEqual(command.call_args.args[0][-2:], ["--input", "-"])
            command.return_value.returncode = 1
            command.return_value.stdout = b'{"api_version":1,"ok":false,"error":{"code":"limit_exceeded","message":"Denied"}}'
            with self.assertRaises(OperationError):
                Client().preview(SPEC)
            self.assertEqual(command.call_count, 2)

    @unittest.skipUnless(os.getenv("INFERBENCH_BIN"), "set INFERBENCH_BIN to test CLI previews")
    def test_cli_previews(self):
        clients = []
        for index, budget in enumerate((5000, 2500, 2500)):
            home = self.folder / f"agent home {index}"
            home.mkdir()
            (home / "profiles.toml").write_text(
                '[approved]\nprovider = "OpenAI compatible"\n'
                'base_url = "http://127.0.0.1:1/v1"\nmodels = ["fixture"]\n'
                f'max_attempts = 5\nmax_concurrency = 3\nmax_tokens = {budget}\n',
                encoding="utf-8",
            )
            clients.append(Client(os.environ["INFERBENCH_BIN"], home=home))
        previews = prepare(clients[0], clients[1:], SPEC)
        self.assertEqual([p["attempts"] for p in previews], [3, 2])
        self.assertEqual([p["plan"]["experiment"]["workload_seed"] for p in previews], [42, 45])
        for client in clients:
            self.assertEqual(client.call("list-runs")["runs"], [])

    def test_telemetry(self):
        r = report(SPEC)
        r["samples"] = [{"time": 0.5, "cpu": 0, "ram": None,
                         "server": {"DCGM_FI_DEV_GPU_TEMP": 56, "private": 5},
                         "devices": [{"watts": 120, "uuid": "private"}, {"watts": 98}]}]
        out = self.folder / "metrics.jsonl"
        self.assertEqual(export_reports([r], out, telemetry=True), 4)
        self.assertNotIn("private", out.read_text())
        samples = [json.loads(line) for line in out.read_text().splitlines()]
        self.assertEqual([s["value"] for s in samples], [0, 56, 120, 98])
        self.assertEqual(samples[-1]["device"], 1)
        with self.assertRaises(ValueError):
            export_reports([r], self.folder / "invalid.png", telemetry=True)

    def test_redaction_and_quantiles(self):
        r = report(SPEC)
        r["rows"].extend([{"status": "timeout", "phase": "measure", "ttft": 900},
                          {"status": "dropped", "phase": "drop", "purpose": "measure"}])
        summary = summarize(r, metrics=[lambda data: {"total": len(data)}])
        self.assertEqual(summary["total"], 7)
        self.assertEqual(summary["ttft_p95_ms"], 5)
        self.assertEqual(summary["failed"], 1)
        self.assertEqual(summary["dropped"], 1)
        self.assertIsNone(summary["tpot_p50_ms"])
        out = self.folder / "private.jsonl"
        self.assertEqual(export_reports([r], out), 7)
        self.assertNotIn("private", out.read_text())
        with self.assertRaises(FileExistsError):
            export_reports([r], out)
        fakes = [Mock(), Mock(), Mock()]
        sent = publish(r, mlflow=fakes[0], wandb=fakes[1], otel_meter=fakes[2])
        fakes[0].log_metrics.assert_called_once_with(sent)
        fakes[1].log.assert_called_once_with(sent)
        self.assertEqual(fakes[2].create_histogram.call_count, len(sent))
        self.assertNotIn("private", repr(sent))
        self.assertNotIn("tpot_p50_ms", sent)

    def test_legacy_and_converter(self):
        r = {"schema_version": 1, "steps": [{"concurrency": 1, "requests": [
            {"status": "ok", "start_ms": 10, "first_ms": 15, "last_ms": 30, "end_ms": 45,
             "output_tokens": 5, "first_chunk_tokens": 2}]}]}
        self.assertEqual(summarize(r)["tpot_p50_ms"], 5)
        dest = self.folder / "dataset.jsonl"
        convert_dataset([{"query": "test"}], dest, lambda x: {"prompt": x["query"]})
        self.assertEqual(json.loads(dest.read_text()), {"prompt": "test"})

    def test_partitions_and_limits(self):
        shards = partition(SPEC, 2)
        self.assertEqual([s["settings"]["requests"] for s in shards], [3, 2])
        self.assertEqual([s["settings"]["levels"] for s in shards], [[2], [1]])
        self.assertEqual([s["settings"]["experiment"]["workload_seed"] for s in shards], [42, 45])
        with self.assertRaises(ValueError):
            partition(SPEC, 4)
        with self.assertRaises(ValueError):
            partition(dict(SPEC, recipe="capacity"), 2)
        with self.assertRaises(ValueError):
            aggregate([report(shards[0]), report(shards[0])])
        controller = Mock()
        controller.preview.return_value = preview(SPEC, 5000)
        clients = [Mock(home=Path(str(i))) for i in range(2)]
        for client, part in zip(clients, shards):
            client.preview.return_value = preview(part, 5000)
        with self.assertRaises(ValueError):
            prepare(controller, clients, SPEC)
        for i, (client, part) in enumerate(zip(clients, shards)):
            client.preview.return_value = preview(part, 2500)
            client.start.return_value = {"id": i}
            path = self.folder / f"worker-{i}.json"
            path.write_text(json.dumps(report(part)))
            client.wait.return_value = {"state": "completed", "artifacts": {"json": str(path)}}
        previews = prepare(controller, clients, SPEC)
        for c in clients:
            c.start.assert_not_called()
        manifest = kubernetes(previews, "example-image", "claim", "secret")
        self.assertNotIn("private", json.dumps(manifest))
        self.assertEqual(len(manifest["items"]), 2)
        for job in manifest["items"]:
            self.assertEqual(job["spec"]["backoffLimit"], 0)
            self.assertFalse(job["spec"]["template"]["spec"]["automountServiceAccountToken"])
        result = run_local(clients, previews, lambda run: None)
        self.assertEqual(result["successful"], 5)
        self.assertIsNone(result["requests_per_second"])

    @unittest.skipUnless(importlib.util.find_spec("yaml"), "requires PyYAML")
    def test_yaml(self):
        path = self.folder / "scenario.yaml"
        path.write_text("target: {profile: approved}\nmodel: fixture\n")
        self.assertEqual(scenario(path)["model"], "fixture")
        path.write_text("target: &a {profile: approved}\nmodel: *a\n")
        with self.assertRaises(ValueError):
            scenario(path)

    @unittest.skipUnless(importlib.util.find_spec("matplotlib"), "requires matplotlib")
    def test_png(self):
        path = self.folder / "plot.png"
        with patch.dict(os.environ, MPLCONFIGDIR=str(self.folder)):
            export_reports([report(SPEC), report(SPEC)], path)
        self.assertEqual(path.read_bytes()[:4], b"\x89PNG")

    @unittest.skipUnless(importlib.util.find_spec("pyarrow"), "requires pyarrow")
    def test_parquet(self):
        import pyarrow.parquet as pq

        path = self.folder / "records.parquet"
        export_reports([report(SPEC)], path)
        table = pq.read_table(path)
        self.assertEqual(table.num_rows, 5)
        self.assertNotIn("response", table.column_names)
        r = report(SPEC)
        r["samples"] = [{"time": 1, "server": {"vllm:num_requests_waiting": 5}},
                        {"time": 2.5, "devices": [{"watts": 3.5}]}]
        path = self.folder / "metrics.parquet"
        export_reports([r], path, telemetry=True)
        self.assertEqual(pq.read_table(path).column("value").to_pylist(), [5, 3.5])
