"""Exercise explicit plugin discovery and numeric tracking without external SDKs."""

from contextlib import redirect_stdout
from io import StringIO
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch

from .__main__ import main
from .plugins import list_plugins, load_plugin, run_workload
from .providers import json_template
from .media import Workload, Case, Result
from .test_integrations import SPEC, report


class PluginTests(unittest.TestCase):
    @patch("integrations.plugins.load_plugin")
    def test_explicit_endpoint_and_transport(self, load):
        template = json_template({"inputs": [{"$field": "clip"}], "lang": "en"})
        job = Workload("transcription", (Case({"clip": "private"}, audio_seconds=1),))
        opts = dict(endpoint="speech", transport="fixture", destination="fixture")
        with self.assertRaises(ValueError):
            run_workload(job, operations=2, **opts)
        load.assert_not_called()
        with self.assertRaises(ValueError):
            template({"other": "x"})
        send = Mock(return_value={"text": "private"})
        mapping = Mock(return_value=(template, lambda data: Result(text=data["text"])))
        factory = Mock(return_value=send)
        load.side_effect = [mapping, factory]
        result = run_workload(job, operations=1, **opts)
        mapping.assert_called_once_with("transcription")
        factory.assert_called_once_with("fixture")
        send.assert_called_once_with({"inputs": ["private"], "lang": "en"})
        self.assertEqual(result["summary"]["successful"], 1)
        self.assertNotIn("private", json.dumps(result))

    @patch("integrations.plugins.entry_points")
    def test_discovery_does_not_load(self, entries):
        plugin = Mock()
        plugin.name = "fixture"
        entries.return_value = [plugin]
        self.assertEqual(list_plugins()["tracker"], ["fixture"])
        plugin.load.assert_not_called()
        self.assertIs(load_plugin("metric", "fixture"), plugin.load.return_value)
        entries.assert_called_with(group="inferbench.metrics", name="fixture")
        entries.return_value = [plugin, plugin]
        with self.assertRaisesRegex(ValueError, "found 2"):
            load_plugin("tracker", "fixture")
        plugin.load.assert_called_once()

    def invoke(self, *argv):
        output = StringIO()
        with patch("sys.argv", ["integrations", *argv]), redirect_stdout(output):
            self.assertEqual(main(), 0)
        return json.loads(output.getvalue())

    @patch("integrations.__main__.load_plugin")
    def test_numeric_dry_run_and_explicit_publish(self, load):
        with TemporaryDirectory() as temp:
            record = Path(temp) / "report.json"
            record.write_text(json.dumps(report(SPEC)), encoding="utf-8")
            preview = self.invoke("track", str(record), "--tracker", "fixture")
            load.assert_not_called()

            def tracker(metrics):
                self.assertEqual(metrics, preview)
                metrics.clear()

            load.return_value = Mock(side_effect=tracker)
            published = self.invoke("track", str(record), "--tracker", "fixture", "--publish")
        load.assert_called_once_with("tracker", "fixture")
        load.return_value.assert_called_once()
        self.assertEqual(published, preview)
        self.assertNotIn("private", json.dumps(published))
        self.assertNotIn("tpot_p95_ms", published)

    @patch("integrations.__main__.load_plugin")
    def test_dataset_and_metric_commands(self, load):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            records = root / "input.jsonl"
            records.write_text('{"query":"hello"}\n', encoding="utf-8")
            dest = root / "output.jsonl"
            load.return_value = lambda row: {"prompt": row["query"]}
            result = self.invoke("convert-dataset", str(records), "--out", str(dest), "--plugin", "fixture")
            self.assertEqual(result, {"rows": 1})
            self.assertEqual(json.loads(dest.read_text(encoding="utf-8")), {"prompt": "hello"})
            load.assert_called_with("dataset", "fixture")
            record = root / "report.json"
            record.write_text(json.dumps(report(SPEC)), encoding="utf-8")
            load.return_value = lambda rows: {"seen": len(rows)}
            result = self.invoke("summarize", str(record), "--metric", "fixture")
            self.assertEqual(result["seen"], 5)
            load.assert_called_with("metric", "fixture")
