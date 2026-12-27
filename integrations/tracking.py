"""Opt-in publishers for selected trackers. SDKs are imported only on publication."""

from functools import partial
from tempfile import TemporaryDirectory
import time
from urllib.parse import urlsplit

from .reports import _record_metrics


BUILTIN_TRACKERS = ("mlflow", "wandb", "otel")


def _mlflow(metrics, *, destination, run_id, step):
    from mlflow.entities import Metric
    from mlflow.tracking import MlflowClient

    now = time.time_ns() // 1_000_000
    client = MlflowClient(tracking_uri=destination)
    batch = [Metric(name, float(value), now, step) for name, value in metrics.items()]
    client.log_batch(run_id, metrics=batch, synchronous=True)


def _wandb(metrics, *, destination, run_id, entity, project):
    import wandb

    with TemporaryDirectory(prefix="inferbench-wandb-", ignore_cleanup_errors=True) as folder:
        settings = wandb.Settings(base_url=destination, console="off", disable_git=True, silent=True,
                                  x_disable_stats=True, x_disable_meta=True, x_disable_machine_info=True)
        with wandb.init(id=run_id, entity=entity, project=project, resume="must", mode="online",
                        dir=folder, save_code=False, settings=settings) as run:
            run.log(metrics)


def _otel(metrics, *, destination):
    from opentelemetry.exporter.otlp.proto.http.metric_exporter import OTLPMetricExporter
    from opentelemetry.sdk.metrics import MeterProvider
    from opentelemetry.sdk.metrics.export import InMemoryMetricReader, MetricExportResult
    from opentelemetry.sdk.resources import Resource

    reader = InMemoryMetricReader()
    provider = MeterProvider(metric_readers=[reader], resource=Resource({}))
    try:
        _record_metrics(provider.get_meter("inferbench"), metrics)
        data = reader.get_metrics_data()
        exporter = OTLPMetricExporter(endpoint=destination, timeout=10)
        try:
            if exporter.export(data) != MetricExportResult.SUCCESS:
                raise RuntimeError("OTLP export did not report success")
        finally:
            exporter.shutdown()
    finally:
        provider.shutdown()


def publisher(name, *, destination=None, run_id=None, entity=None, project=None, step=None):
    """Validate explicit settings and return a callable, without initializing any SDK."""
    if name not in BUILTIN_TRACKERS:
        raise ValueError("Choose mlflow, wandb or otel")
    url = urlsplit(destination or "")
    local_file = name == "mlflow" and url.scheme == "file" and not url.netloc and url.path.startswith("/")
    remote = url.scheme in {"http", "https"} and url.hostname and (url.port is None or url.port > 0)
    if (not (local_file or remote) or url.username is not None or url.password is not None
            or url.query or url.fragment or any(ch.isspace() for ch in destination or "")):
        raise ValueError("Provide an explicit tracker destination URL without credentials, query or fragment")
    if name == "mlflow":
        if not run_id or entity is not None or project is not None or (step is not None and step < 0):
            raise ValueError("MLflow requires a run ID and accepts an optional non-negative step")
        send = partial(_mlflow, destination=destination, run_id=run_id, step=step or 0)
    elif name == "wandb":
        if not all((entity, project, run_id)) or step is not None:
            raise ValueError("Weights & Biases requires an entity, project and existing run ID")
        send = partial(_wandb, destination=destination, run_id=run_id, entity=entity, project=project)
    else:
        if any(value is not None for value in (run_id, entity, project, step)):
            raise ValueError("OpenTelemetry requires only the full OTLP HTTP metrics URL")
        send = partial(_otel, destination=destination)

    def publish_metrics(metrics):
        try:
            send(metrics)
        except ImportError:
            raise RuntimeError(f"Install the optional {name} SDK for this tracker") from None
        except Exception:
            raise RuntimeError(f"{name} publication did not confirm success. Check the tracker before retrying.") from None

    return publish_metrics
