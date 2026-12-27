"""Exercise Kubernetes orchestration with offline fixtures and no kubectl binary."""

from copy import deepcopy
import json
import os
from pathlib import Path
from subprocess import TimeoutExpired
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch

from .cluster import collect, inventory, launch, status
from .test_integrations import SPEC, preview, report
from .workers import kubernetes, partition, worker


class ClusterTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.results = Path(temp.name)
        self.specs = partition(SPEC, 2)
        self.previews = [preview(part, 2500) for part in self.specs]
        self.manifest = kubernetes(self.previews, "test-image", "test-claim", "test-secret",
                                   auth_env=["MODEL_API_KEY"])
        self.group, self.shards = inventory(self.manifest)

    def save_worker(self, index):
        shard = self.shards[index]
        run_id = index + 10
        home = self.results / shard.name
        folder = home / "reports" / str(run_id)
        folder.mkdir(parents=True)
        (folder / "report.html").write_text("fixture", encoding="utf-8")
        payload = report(self.specs[index])
        payload.update(id=run_id, plan=self.previews[index]["plan"])
        record = folder / "report.json"
        record.write_text(json.dumps(payload), encoding="utf-8")
        (home / "progress.json").write_text(json.dumps({
            "schema_version": 1, "worker": shard.name, "fingerprint": shard.fingerprint,
            "planned": shard.requests, "state": "completed", "run_id": run_id,
            "measured": shard.requests, "successful": shard.requests, "active": 0,
        }), encoding="utf-8")
        return record, payload

    @patch("integrations.cluster.subprocess.run")
    def test_create_only_and_no_automatic_retry(self, command):
        command.return_value.returncode = 0
        result = launch(self.manifest, context="fixture", namespace="bench")
        self.assertEqual(result["jobs"], [s.name for s in self.shards])
        args = command.call_args.args[0]
        self.assertEqual(args[1:3], ["--context=fixture", "--namespace=bench"])
        self.assertEqual(args[4:7], ["create", "-f", "-"])
        payload = json.loads(command.call_args.kwargs["input"])
        pod = payload["items"][0]["spec"]["template"]["spec"]
        key = pod["containers"][0]["env"][0]["valueFrom"]["secretKeyRef"]
        self.assertEqual(key, {"name": "test-secret-0", "key": "MODEL_API_KEY"})
        self.assertNotIn("private", json.dumps(payload))
        command.return_value.returncode = 1
        with self.assertRaisesRegex(RuntimeError, "Check cluster status"):
            launch(self.manifest, context="fixture", namespace="bench")
        command.side_effect = TimeoutExpired(args, 60)
        with self.assertRaisesRegex(RuntimeError, "Check cluster status"):
            launch(self.manifest, context="fixture", namespace="bench")
        self.assertEqual(command.call_count, 3)

    @patch("integrations.cluster.subprocess.run")
    def test_status_and_partial_inventory(self, command):
        self.save_worker(0)
        command.return_value.returncode = 0
        command.return_value.stdout = json.dumps({"items": [
            {"metadata": {"name": self.shards[0].name},
             "status": {"conditions": [{"type": "Complete", "status": "True"}]}},
            {"metadata": {"name": self.shards[1].name},
             "status": {"conditions": [{"type": "FailureTarget", "status": "True"}]}},
        ]})
        result = status(self.manifest, results=self.results, context="fixture", namespace="bench")
        self.assertEqual((result["observed_measured"], result["planned"]), (3, 5))
        self.assertEqual(result["workers_with_progress"], 1)
        self.assertFalse(result["complete"])
        self.assertTrue(result["needs_review"])
        self.assertEqual(result["workers"][1]["state"], "awaiting_worker")
        self.assertIsNone(result["workers"][1]["measured"])
        cluster_only = status(self.manifest, context="fixture", namespace="bench")
        self.assertIsNone(cluster_only["observed_measured"])
        with self.assertRaisesRegex(ValueError, "reports are incomplete"):
            collect(self.manifest, self.results)
        self.assertEqual(command.call_count, 2)

    def test_rejects_manifest_and_artifact_mismatches(self):
        tampered = deepcopy(self.manifest)
        tampered["items"][0]["spec"]["backoffLimit"] = 1
        with self.assertRaisesRegex(ValueError, "generated Kubernetes shard inventory"):
            inventory(tampered)
        self.save_worker(0)
        path, payload = self.save_worker(1)
        result = collect(self.manifest, self.results)
        self.assertEqual(result["successful"], 5)
        self.assertIsNone(result["requests_per_second"])
        self.assertEqual(Path(result["artifacts"][1]["json"]), path)
        payload["plan"]["budget"] = 1000
        path.write_text(json.dumps(payload), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "does not match the reviewed shard"):
            collect(self.manifest, self.results)

    @patch.dict(os.environ)
    @patch("integrations.workers.Path.symlink_to")
    @patch("integrations.workers.Client")
    def test_worker_progress_and_duplicate_claim(self, new_client, symlink):
        shard = self.shards[0]
        home = self.results / shard.name
        (self.results / "scenario.json").write_text(json.dumps(SPEC), encoding="utf-8")
        fake = new_client.return_value
        fake.preview.return_value = self.previews[0]
        fake.start.return_value = {"id": 10}

        def wait(run_id, *, on_progress):
            self.assertEqual(run_id, 10)
            on_progress({"measured": 2, "successful": 1, "active": 1})
            snapshot = status(self.manifest, results=self.results)
            self.assertEqual(snapshot["workers"][0]["state"], "running")
            self.assertEqual(snapshot["observed_measured"], 2)
            path = home / "reports" / "10" / "report.json"
            path.parent.mkdir(parents=True)
            payload = report(self.specs[0])
            payload.update(id=10, plan=self.previews[0]["plan"])
            path.write_text(json.dumps(payload), encoding="utf-8")
            return {"state": "completed", "artifacts": {"json": str(path)}}

        fake.wait.side_effect = wait
        selections = {"inputs": self.results, "results": self.results}
        worker(shard.name, 0, 2, shard.fingerprint, **selections)
        self.assertEqual(status(self.manifest, results=self.results)["workers"][0]["state"], "completed")
        with self.assertRaisesRegex(RuntimeError, "already claimed"):
            worker(shard.name, 0, 2, shard.fingerprint, **selections)
        fake.start.assert_called_once()
        symlink.assert_called_once()

    @patch.dict(os.environ)
    @patch("integrations.workers.Path.symlink_to")
    @patch("integrations.workers.Client")
    def test_uncertain_start_is_recorded(self, new_client, _symlink):
        shard = self.shards[0]
        (self.results / "scenario.json").write_text(json.dumps(SPEC), encoding="utf-8")
        fake = new_client.return_value
        fake.preview.return_value = self.previews[0]
        fake.start.side_effect = TimeoutExpired("fixture", 60)
        with self.assertRaisesRegex(RuntimeError, "unknown"):
            worker(shard.name, 0, 2, shard.fingerprint, inputs=self.results, results=self.results)
        fake.start.assert_called_once()
        result = status(self.manifest, results=self.results)
        self.assertTrue(result["needs_review"])
        self.assertEqual(result["workers"][0]["state"], "unknown")
