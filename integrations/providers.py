"""Optional, authenticated bridge for non-streaming SageMaker experiments.

Only the caller's Python code defines routes and mappings. No imports, credentials,
addresses or callables are read from datasets. Importing this module does no I/O.
"""
from contextlib import contextmanager
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
from tempfile import TemporaryDirectory
from threading import Lock, Thread
from typing import Callable


_MAX_BODY = 6 * 1024 * 1024


def _identity(body):
    return body


def json_template(template):
    """Compile a JSON mapping. Exact {"$field": "name"} leaves copy a typed input field."""
    frozen = json.loads(json.dumps(template, allow_nan=False))

    def render(node, payload):
        if isinstance(node, list):
            return [render(value, payload) for value in node]
        if isinstance(node, dict):
            if "$field" in node:
                field = node["$field"]
                if len(node) != 1 or not isinstance(field, str) or field not in payload:
                    raise ValueError("Missing or invalid template field")
                return payload[field]
            return {key: render(value, payload) for key, value in node.items()}
        return node

    def apply(payload):
        if not isinstance(payload, dict):
            raise ValueError("Expected a JSON object")
        return render(frozen, payload)
    return apply


@dataclass(frozen=True)
class Route:
    """A trusted, fixed AWS destination with optional JSON transformations."""

    endpoint: str
    target_model: str | None = None
    variant: str | None = None
    encode: Callable = _identity
    decode: Callable = _identity

    def __post_init__(self):
        for name in (self.endpoint, self.variant):
            if name is not None and not re.fullmatch(r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?", name):
                raise ValueError("Invalid SageMaker endpoint or variant")
        if not self.endpoint or not callable(self.encode) or not callable(self.decode):
            raise ValueError("Choose an endpoint and trusted JSON transformations")
        if self.target_model is not None and (not self.target_model or len(self.target_model) > 1024
                                              or not self.target_model.isprintable()):
            raise ValueError("Invalid SageMaker target model")


def _serialize(value):
    data = json.dumps(value, allow_nan=False, separators=(",", ":")).encode()
    if len(data) > _MAX_BODY:
        raise ValueError("Request or response exceeds bridge size limit")
    return data


def _client(region):
    """Use AWS SDK signing and credential resolution, never headers from the caller."""
    import boto3
    from botocore.config import Config

    if not re.fullmatch(r"[a-z]{2}-[a-z]+-\d+", region) or region.startswith("cn-"):
        raise ValueError("Use a commercial AWS region")
    config = Config(signature_version="v4", retries={"total_max_attempts": 1},
                    connect_timeout=5, read_timeout=70)
    return boto3.client("sagemaker-runtime", region_name=region, config=config,
                        endpoint_url=f"https://runtime.sagemaker.{region}.amazonaws.com", verify=True)


def _invoke(client, route, body):
    params = {"EndpointName": route.endpoint, "ContentType": "application/json",
              "Accept": "application/json", "Body": _serialize(route.encode(body))}
    if route.target_model is not None:
        params["TargetModel"] = route.target_model
    if route.variant is not None:
        params["TargetVariant"] = route.variant
    reply = client.invoke_endpoint(**params)["Body"]
    try:
        raw = reply.read(_MAX_BODY + 1)
        if len(raw) > _MAX_BODY:
            raise ValueError("SageMaker response too large")
        response = route.decode(json.loads(raw))
        if not isinstance(response, dict) or not isinstance(response.get("choices"), list):
            raise ValueError("Expected a chat completion after decoding")
        return _serialize(response)
    finally:
        reply.close()


class _Gateway:
    def __init__(self, client, routes, attempts):
        self.client = client
        self.routes = dict(routes)
        if not self.routes or not all(isinstance(n, str) and n and isinstance(r, Route)
                                      for n, r in self.routes.items()):
            raise ValueError("Configure at least one trusted named route")
        if type(attempts) is not int or not 1 <= attempts <= 50000:
            raise ValueError("Choose a request limit between 1 and 50000")
        self.remaining = attempts
        self.lock = Lock()
        self.token = secrets.token_urlsafe(32)

    def dispatch(self, authorization, payload):
        if not secrets.compare_digest(authorization, b"Bearer " + self.token.encode()):
            return 401, b""
        if len(payload) > _MAX_BODY:
            return 413, b""
        try:
            body = json.loads(payload)
            if not isinstance(body, dict) or body.get("stream") is not False or not body.get("messages"):
                return 400, b""
            route = self.routes.get(body.get("model"))
            if route is None:
                return 403, b""
        except (TypeError, ValueError, RecursionError):
            return 400, b""
        with self.lock:
            if not self.remaining:
                return 429, b""
            self.remaining -= 1
        try:
            return 200, _invoke(self.client, route, body)
        except Exception:
            # SDK and user callback errors can contain credentials or source text.
            return 502, b""


@contextmanager
def bridge(*, region, routes, attempts):
    """Yield a temporary loopback URL and bearer token. Never log either."""
    gateway = _Gateway(_client(region), routes, attempts)

    class Handler(BaseHTTPRequestHandler):
        timeout = 75

        def log_message(self, *args):
            pass

        def do_POST(self):
            if self.path != "/v1/chat/completions" or self.headers.get("Origin"):
                self.send_error(403)
                return
            length = self.headers.get("Content-Length", "")
            if (self.headers.get("Transfer-Encoding") or len(length) > 8 or not length.isascii()
                    or not length.isdigit() or not 0 < int(length) <= _MAX_BODY):
                self.send_error(400)
                return
            status, data = gateway.dispatch(self.headers.get("Authorization", "").encode("latin1"),
                                            self.rfile.read(int(length)))
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as http:
        http.daemon_threads = False
        server = Thread(target=http.serve_forever, daemon=True)
        server.start()
        try:
            yield f"http://127.0.0.1:{http.server_port}/v1", gateway.token
        finally:
            http.shutdown()
            server.join()
    gateway.client.close()


def experiment(plan, *, region, routes, attempts, out, binary="inferbench"):
    """Explicitly execute a user-approved plan, using only the named route."""
    if (plan.get("model") not in routes or plan.get("key") or plan.get("prom_url")
            or plan.get("hooks") or plan.get("retries") or plan.get("stream") or plan.get("routes")
            or plan.get("provider", "OpenAI compatible") != "OpenAI compatible"):
        raise ValueError("Choose a named non-streaming route without keys, hooks, retries or telemetry")
    if Path(out).exists():
        raise FileExistsError("Choose a new report path")
    with TemporaryDirectory() as work:
        config = Path(work) / "experiment.json"
        with bridge(region=region, routes=routes, attempts=attempts) as (url, token):
            spec = dict(plan, base_url=url, stream=False, monitor=False, retries=0)
            config.write_bytes(json.dumps(spec, allow_nan=False).encode())
            args = [binary, "experiment", "--config", str(config), "--data-dir", work]
            check = subprocess.run([*args, "--dry-run"], capture_output=True, check=True)
            if json.loads(check.stdout)["attempts"] > attempts:
                raise ValueError("Reduce the plan to the approved number of attempts")
            auth = "INFERBENCH_TEMP_BRIDGE_KEY"
            subprocess.run([*args, "--api-key-env", auth, "--out", str(out)],
                           env={**os.environ, auth: token}, capture_output=True, check=True)
