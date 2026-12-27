"""Thin synchronous SDK for the existing JSON agent protocol."""

import json
import os
from pathlib import Path
import subprocess
import time


class OperationError(RuntimeError):
    def __init__(self, error):
        self.code = error["code"]
        self.hint = error.get("hint", "")
        super().__init__(f"{self.code}: {error['message']} {self.hint}")


class Client:
    def __init__(self, binary="inferbench", *, home=None):
        self.binary = os.fspath(binary)
        self.home = Path(home).resolve() if home is not None else None

    def call(self, operation, **data):
        env = os.environ.copy()
        if self.home is not None:
            env["INFERBENCH_HOME"] = str(self.home)
        result = subprocess.run(
            [self.binary, "agent", operation, "--json", "--input", "-"],
            input=json.dumps(data, allow_nan=False).encode(),
            capture_output=True, env=env, timeout=120, check=False,
        )
        try:
            reply = json.loads(result.stdout)
        except ValueError:
            # Never echo subprocess output, which can contain sensitive identifiers.
            raise RuntimeError(f"{operation} returned no JSON. Exit {result.returncode}") from None
        if reply.get("api_version") != 1:
            raise RuntimeError("Unsupported agent protocol")
        if not reply["ok"]:
            raise OperationError(reply["error"])
        if result.returncode:
            raise RuntimeError(f"{operation} exited with {result.returncode}")
        return reply["data"]

    def preview(self, spec):
        return self.call("preview-benchmark", **spec)

    def start(self, preview_id):
        return self.call("start-benchmark", preview_id=preview_id)

    def wait(self, run_id, *, timeout=None, interval=2.0, on_progress=None):
        """No automatic retry, resubmission or cancellation on timeout."""
        if interval <= 0:
            raise ValueError("Choose a positive polling interval")
        until = None if timeout is None else time.monotonic() + timeout
        while True:
            run = self.call("get-run", id=run_id)
            if on_progress is not None:
                on_progress(run)
            if run.get("ready"):
                return run
            if until is not None and time.monotonic() >= until:
                raise TimeoutError(f"Resume polling run {run_id}. It may still be running.")
            time.sleep(interval)

    def control(self, run_id, action):
        return self.call("control-run", id=run_id, action=action)

    def compare(self, baseline, candidate):
        return self.call("compare-runs", baseline_id=baseline, candidate_id=candidate)


def scenario(file):
    """Parse an agent preview input. YAML never imports code or expands environment variables."""
    file = Path(file)
    if file.stat().st_size > 1_000_000:
        raise ValueError("Scenario exceeds 1 MB")
    source = file.read_text(encoding="utf-8-sig")
    if file.suffix.lower() in {".yaml", ".yml"}:
        import yaml

        if any(isinstance(t, (yaml.tokens.AliasToken, yaml.tokens.AnchorToken))
               for t in yaml.scan(source)):
            raise ValueError("YAML aliases and anchors are unsupported")
        spec = yaml.safe_load(source)
    else:
        spec = json.loads(source)
    if not isinstance(spec, dict) or not {"target", "model"} <= spec.keys():
        raise ValueError("Expected a preview input with a target and model")
    if set(spec) - {"target", "model", "recipe", "settings"}:
        raise ValueError("Unknown scenario field")
    target = spec["target"]
    if not isinstance(target, dict) or set(target) != {"profile"} or not target["profile"]:
        raise ValueError("Use an approved target.profile")
    json.dumps(spec, allow_nan=False)
    return spec
