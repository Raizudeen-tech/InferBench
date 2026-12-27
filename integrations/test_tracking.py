"""Verify built-in tracker payloads with mock SDK modules and no network."""

from contextlib import redirect_stdout
from io import StringIO
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from types import ModuleType
import unittest
from unittest.mock import Mock, MagicMock, patch

from .__main__ import main
from .test_integrations import SPEC, report
from .tracking import publisher


def module(name, **attributes):
    result = ModuleType(name)
    result.__dict__.update(attributes)
    return result


class TrackingTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / "report.json"
        self.path.write_text(json.dumps(report(SPEC)), encoding="utf-8")
        self.url = "https://tracking.example.invalid"

    def invoke(self, *options):
        output = StringIO()
        args = ["integrations", "track", str(self.path), *options]
        with patch("sys.argv", args), redirect_stdout(output):
            self.assertEqual(main(), 0)
        return json.loads(output.getvalue())

    def test_mlflow_dry_run_and_publish(self):
        client = Mock()
        modules = {"mlflow.entities": module("mlflow.entities", Metric=Mock(side_effect=lambda *args: args)),
                   "mlflow.tracking": module("mlflow.tracking", MlflowClient=client)}
        options = ("--tracker", "mlflow", "--destination", self.url, "--run-id", "approved", "--step", "3")
        with patch.dict(sys.modules, modules):
            dry = self.invoke(*options)
            client.assert_not_called()
            self.assertEqual(self.invoke(*options, "--publish"), dry)
        client.assert_called_once_with(tracking_uri=self.url)
        call = client.return_value.log_batch.call_args
        self.assertEqual(call.args, ("approved",))
        self.assertTrue(call.kwargs["synchronous"])
        self.assertEqual({name: value for name, value, _, _ in call.kwargs["metrics"]}, dry)
        self.assertTrue(all(step == 3 and timestamp > 0 for _, _, timestamp, step in call.kwargs["metrics"]))

    def test_weights_and_biases_resumes_the_selected_run(self):
        settings, init = Mock(), MagicMock()
        fake = module("wandb", Settings=settings, init=init)
        with patch.dict(sys.modules, wandb=fake):
            result = self.invoke("--tracker", "wandb", "--destination", self.url, "--run-id", "approved",
                                 "--entity", "fixture", "--project", "benchmark", "--publish")
        self.assertEqual(settings.call_args.kwargs["base_url"], self.url)
        self.assertTrue(settings.call_args.kwargs["x_disable_meta"])
        self.assertTrue(settings.call_args.kwargs["x_disable_stats"])
        options = init.call_args.kwargs
        self.assertEqual((options["id"], options["entity"], options["project"], options["resume"]),
                         ("approved", "fixture", "benchmark", "must"))
        self.assertFalse(options["save_code"])
        init.return_value.__enter__.return_value.log.assert_called_once_with(result)
        init.return_value.__exit__.assert_called_once()

    def test_otel_exports_one_snapshot(self):
        destination = self.url + "/v1/metrics"
        reader, provider, exporter, resource = Mock(), Mock(), Mock(), Mock()
        success = object()
        exporter.return_value.export.return_value = success
        module_names = {
            "opentelemetry.exporter.otlp.proto.http.metric_exporter": {"OTLPMetricExporter": exporter},
            "opentelemetry.sdk.metrics": {"MeterProvider": provider},
            "opentelemetry.sdk.metrics.export": {"InMemoryMetricReader": reader,
                                                "MetricExportResult": Mock(SUCCESS=success)},
            "opentelemetry.sdk.resources": {"Resource": resource},
        }
        with patch.dict(sys.modules, {name: module(name, **data) for name, data in module_names.items()}):
            options = ("--tracker", "otel", "--destination", destination, "--publish")
            result = self.invoke(*options)
            exporter.assert_called_once_with(endpoint=destination, timeout=10)
            exporter.return_value.export.assert_called_once_with(reader.return_value.get_metrics_data.return_value)
            exporter.return_value.shutdown.assert_called_once()
            provider.return_value.shutdown.assert_called_once()
            resource.assert_called_once_with({})
            meter = provider.return_value.get_meter.return_value
            self.assertEqual(meter.create_histogram.call_count, len(result))
            self.assertIn(("inferbench.latency_p95_ms",), [call.args for call in meter.create_histogram.call_args_list])
            exporter.return_value.export.return_value = object()
            with self.assertRaisesRegex(RuntimeError, "did not confirm success"):
                self.invoke(*options)

    def test_requires_explicit_destination_and_run(self):
        for name in ("mlflow", "wandb", "otel"):
            with self.subTest(name=name), self.assertRaisesRegex(ValueError, "explicit tracker destination"):
                publisher(name)
        with self.assertRaisesRegex(ValueError, "requires a run ID"):
            publisher("mlflow", destination=self.url)
        with self.assertRaisesRegex(ValueError, "without credentials"):
            publisher("otel", destination="https://token@tracking.example.invalid/v1/metrics")
