"""Opt-in HTTP entry point for the media workload harness."""

import argparse
import base64
from dataclasses import dataclass
from http.client import HTTPConnection, HTTPSConnection
from ipaddress import ip_address
import json
import os
from pathlib import Path
import re
from threading import Lock
from time import monotonic, sleep
from urllib.parse import urlsplit
from uuid import uuid4

from .media import Case, KINDS, Result, Workload


_ROUTES = {
    "transcription": "/audio/transcriptions",
    "vision": "/chat/completions",
    "image_generation": "/images/generations",
    "image_edit": "/images/edits",
    "video_generation": "/videos",
    "image_retrieval": "/image-retrieval",
}
_IMAGE_TYPES = {".png": "image/png", ".jpeg": "image/jpeg", ".jpg": "image/jpeg", ".webp": "image/webp"}
_AUDIO_TYPES = {".wav": "audio/wav", ".mp3": "audio/mpeg"}
_MIB = 1024 * 1024
_FILE_LIMIT = 16 * _MIB
_BODY_LIMIT = 24 * _MIB
_TOTAL_BODY_LIMIT = 128 * _MIB
_IMAGE_REPLY_LIMIT = 32 * _MIB
_REPLY_LIMIT = 2 * _MIB
_WIRE_LIMIT = 50_000


def _fields(value, required, optional=()):
    if (not isinstance(value, dict) or not set(required) <= value.keys()
            or value.keys() - set(required) - set(optional)):
        names = ", ".join((*required, *optional))
        raise ValueError(f"Expected object fields from: {names}")
    return value


def _text(value, field, max_chars):
    if not isinstance(value, str) or not value.strip() or len(value) > max_chars:
        raise ValueError(f"Supply nonempty {field} of at most {max_chars} characters")
    return value


def _integer(value, field, low, high):
    if type(value) is not int or not low <= value <= high:
        raise ValueError(f"{field} must be an integer from {low} to {high}")
    return value


def _number(value, field, low, high):
    if type(value) not in (float, int) or not low <= value <= high:
        raise ValueError(f"{field} must be a number from {low} to {high}")
    return value


def _read(path, limit):
    try:
        with path.open("rb") as file:
            data = file.read(limit + 1)
    except OSError:
        raise ValueError("Could not read media manifest or asset") from None
    if len(data) > limit:
        raise ValueError("Media manifest or asset exceeds its size limit")
    return data


def _image_dimensions(data):
    if data.startswith(b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR") and len(data) >= 33:
        return int.from_bytes(data[16:20], "big"), int.from_bytes(data[20:24], "big")
    if data.startswith(b"RIFF") and data[8:12] == b"WEBP" and len(data) >= 30:
        tag = data[12:16]
        if tag == b"VP8X":
            return 1 + int.from_bytes(data[24:27], "little"), 1 + int.from_bytes(data[27:30], "little")
        if tag == b"VP8L" and data[20] == 0x2f:
            header = int.from_bytes(data[21:25], "little")
            return 1 + (header & 0x3fff), 1 + ((header >> 14) & 0x3fff)
        if tag == b"VP8 " and data[23:26] == b"\x9d\x01\x2a":
            return int.from_bytes(data[26:28], "little") & 0x3fff, int.from_bytes(data[28:30], "little") & 0x3fff
    if data.startswith(b"\xff\xd8"):
        offset = 2
        while offset + 8 < len(data) and data[offset] == 0xff:
            while offset < len(data) and data[offset] == 0xff:
                offset += 1
            if offset + 8 >= len(data) or data[offset] in (0xda, 0xd9):
                break
            marker = data[offset]
            length = int.from_bytes(data[offset + 1:offset + 3], "big")
            if length < 2 or offset + length >= len(data):
                break
            if 0xc0 <= marker <= 0xcf and marker not in (0xc4, 0xc8, 0xcc) and length >= 8:
                return int.from_bytes(data[offset + 6:offset + 8], "big"), int.from_bytes(data[offset + 4:offset + 6], "big")
            offset += 1 + length
    raise ValueError("Expected dimensions in a PNG, WebP or JPEG image header")


def _asset(directory, name, types):
    path = Path(_text(name, "asset path", 1024))
    extension = path.suffix.lower()
    if path.anchor or extension not in types:
        raise ValueError("Expected a relative asset path with a supported extension")
    try:
        resolved = (directory / path).resolve()
        contained = resolved.is_relative_to(directory) and resolved.is_file()
    except (OSError, RuntimeError):
        contained = False
    if not contained:
        raise ValueError("Media assets must be files inside the manifest directory")
    data = _read(resolved, _FILE_LIMIT)
    mime = types[extension]
    if mime.startswith("image/"):
        signature = {"image/png": b"\x89PNG\r\n\x1a\n", "image/jpeg": b"\xff\xd8", "image/webp": b"RIFF"}
        if not data.startswith(signature[mime]) or not all(d > 0 for d in _image_dimensions(data)):
            raise ValueError("Expected an image of the declared file type with positive dimensions")
    elif mime == "audio/wav":
        if not data.startswith((b"RIFF", b"RF64")) or data[8:12] != b"WAVE":
            raise ValueError("Expected a WAV file header")
    elif not (data.startswith(b"ID3") or (len(data) >= 4 and data[0] == 255 and data[1] & 0xe0 == 0xe0)):
        raise ValueError("Expected an MP3 file header")
    return extension, mime, data


def _data_url(asset):
    _, mime, data = asset
    return f"data:{mime};base64,{base64.b64encode(data).decode('ascii')}"


@dataclass(frozen=True)
class _Body:
    content_type: str
    data: bytes


def _json_body(fields):
    return _Body("application/json", json.dumps(fields, allow_nan=False, separators=(",", ":")).encode())


def _multipart(fields, **files):
    boundary = uuid4().hex
    body = bytearray()
    for name, value in fields.items():
        body.extend(f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n'.encode())
        body.extend(str(value).encode())
        body.extend(b"\r\n")
    for name, (extension, mime, data) in files.items():
        body.extend((f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"; '
                     f'filename="asset{extension}"\r\nContent-Type: {mime}\r\n\r\n').encode())
        body.extend(data)
        body.extend(b"\r\n")
    body.extend(f"--{boundary}--\r\n".encode())
    return _Body(f"multipart/form-data; boundary={boundary}", bytes(body))


def _image_options(value):
    options = {}
    if "n" in value:
        options["n"] = _integer(value["n"], "n", 1, 10)
    if "size" in value:
        size = _text(value["size"], "size", 16)
        if not re.fullmatch(r"auto|[1-9]\d{0,4}x[1-9]\d{0,4}", size, flags=re.ASCII):
            raise ValueError("Expected auto or an image size like 1024x1024")
        options["size"] = size
    if "response_format" in value:
        if value["response_format"] != "b64_json":
            raise ValueError("Only the b64_json image response format is supported")
        options["response_format"] = "b64_json"
    return options


def _retrieval_case(value, directory, model, top_k):
    _fields(value, ("queries",))
    queries, relevant = [], []
    if not isinstance(value["queries"], list) or not 1 <= len(value["queries"]) <= 64:
        raise ValueError("Supply 1 to 64 image or text queries in a batch")
    input_chars = 0
    for query in value["queries"]:
        _fields(query, ("relevant",), ("image", "text"))
        if ("image" in query) == ("text" in query):
            raise ValueError("Supply one image or text per retrieval query")
        ids = query["relevant"]
        if not isinstance(ids, list) or not 1 <= len(ids) <= 1000:
            raise ValueError("Supply 1 to 1,000 relevant document IDs per retrieval query")
        relevant.append(frozenset(_text(id_, "document ID", 512) for id_ in ids))
        if "image" in query:
            key, data = "image_url", _data_url(_asset(directory, query["image"], _IMAGE_TYPES))
        else:
            key, data = "text", _text(query["text"], "query text", 32_768)
        input_chars += len(data)
        if input_chars > _BODY_LIMIT:
            raise ValueError("Media request exceeds its size limit")
        queries.append({key: data})
    return Case(_json_body({"model": model, "top_k": top_k, "queries": queries}), relevant=tuple(relevant))


def _prepare_case(kind, value, directory, model, top_k):
    if kind == "transcription":
        _fields(value, ("audio", "audio_seconds"), ("transcript",))
        audio = _asset(directory, value["audio"], _AUDIO_TYPES)
        return Case(_multipart({"model": model, "response_format": "json"}, file=audio),
                    audio_seconds=value["audio_seconds"], transcript=value.get("transcript"))
    if kind == "image_retrieval":
        return _retrieval_case(value, directory, model, top_k)
    options = {
        "vision": ("answer", "max_tokens", "max_completion_tokens"),
        "image_generation": ("n", "size", "response_format"),
        "image_edit": ("mask", "n", "size", "response_format"),
        "video_generation": ("seconds", "size", "image"),
    }
    required = ("prompt", "image") if kind in ("vision", "image_edit") else ("prompt",)
    _fields(value, required, options[kind])
    prompt = _text(value["prompt"], "prompt", 32_768)
    image = _asset(directory, value["image"], _IMAGE_TYPES) if "image" in value else None
    if kind == "vision":
        if "max_tokens" in value and "max_completion_tokens" in value:
            raise ValueError("Supply one vision output token limit")
        limit_field = "max_completion_tokens" if "max_completion_tokens" in value else "max_tokens"
        limit = _integer(value.get(limit_field, 256), limit_field, 1, 8192)
        body = _json_body({"model": model, "stream": False, limit_field: limit,
                           "messages": [{"role": "user", "content": [
                               {"type": "text", "text": prompt},
                               {"type": "image_url", "image_url": {"url": _data_url(image)}},
                           ]}]})
        return Case(body, expected_text=value.get("answer"))
    fields = {"model": model, "prompt": prompt, **_image_options(value)}
    if kind == "image_generation":
        return Case(_json_body(fields))
    if kind == "image_edit":
        files = {"image": image}
        if "mask" in value:
            files["mask"] = _asset(directory, value["mask"], {".png": "image/png"})
        return Case(_multipart(fields, **files))
    if "seconds" in value:
        fields["seconds"] = _integer(value["seconds"], "seconds", 1, 60)
    return Case(_multipart(fields, **({"input_reference": image} if image else {})))


@dataclass(frozen=True)
class _Plan:
    workload: Workload
    request_timeout: float
    deadline: float
    max_polls: int
    poll_interval: float

    def preview(self):
        preview = self.workload.preview()
        return {**preview, "route": _ROUTES[self.workload.kind],
                "request_body_bytes": sum(len(case.payload.data) for case in self.workload.cases),
                "max_requests": preview["operations"] * (1 + self.max_polls),
                "top_k": self.workload.top_k if self.workload.kind == "image_retrieval" else None,
                "request_timeout_seconds": self.request_timeout,
                "operation_deadline_seconds": self.deadline,
                "max_polls_per_operation": self.max_polls,
                "poll_interval_seconds": self.poll_interval if self.max_polls else None}

    def run(self, endpoint, token, *, operations, max_requests):
        plan = self.preview()
        _integer(max_requests, "max requests", 1, _WIRE_LIMIT)
        if max_requests < plan["max_requests"]:
            raise ValueError("Approved request limit is below the preview maximum")
        transport = _Transport(self, endpoint, token, max_requests)
        report = self.workload.run(transport.invoke, operations=operations)
        report["summary"].update(plan, attempted_requests=transport.attempts)
        return report


def _load_plan(manifest):
    try:
        config = json.loads(_read(manifest, _MIB).decode("utf-8-sig"))
    except (UnicodeError, ValueError, RecursionError):
        raise ValueError("Expected a UTF-8 JSON manifest of at most 1 MiB") from None
    _fields(config, ("kind", "model", "cases"), ("concurrency", "top_k", "request_timeout_seconds",
            "operation_deadline_seconds", "max_polls", "poll_interval_seconds"))
    kind = config["kind"]
    if kind not in KINDS:
        raise ValueError("Unknown media operation")
    video = kind == "video_generation"
    if not video and config.keys() & {"max_polls", "poll_interval_seconds"}:
        raise ValueError("Polling settings apply to video generation")
    if kind != "image_retrieval" and "top_k" in config:
        raise ValueError("top_k applies to image retrieval")
    top_k = _integer(config.get("top_k", 10), "top_k", 1, 1000)
    model = _text(config["model"], "model", 256)
    items = config["cases"]
    if not isinstance(items, list) or not 1 <= len(items) <= 10_000:
        raise ValueError("Supply 1 to 10,000 cases")
    if kind in ("image_generation", "image_edit"):
        max_concurrency = 16
    else:
        max_concurrency = 256
    concurrency = _integer(config.get("concurrency", 1), "concurrency", 1, min(max_concurrency, len(items)))
    max_polls = _integer(config.get("max_polls", 30), "max_polls", 0, 120) if video else 0
    if len(items) * (1 + max_polls) > _WIRE_LIMIT:
        raise ValueError("Media preview exceeds 50,000 total requests")
    poll_interval = _number(config.get("poll_interval_seconds", 2), "poll_interval_seconds", 0.01, 60)
    timeout = _number(config.get("request_timeout_seconds", 30), "request_timeout_seconds", 0.01, 120)
    deadline = _number(config.get("operation_deadline_seconds", 120 if video else 30),
                       "operation_deadline_seconds", 0.01, 900)
    directory = manifest.resolve().parent
    cases = []
    body_bytes = 0
    for item in items:
        case = _prepare_case(kind, item, directory, model, top_k)
        size = len(case.payload.data)
        body_bytes += size
        if size > _BODY_LIMIT or body_bytes > _TOTAL_BODY_LIMIT:
            raise ValueError("Media request or workload exceeds its request body limit")
        cases.append(case)
    return _Plan(Workload(kind, tuple(cases), concurrency, top_k), timeout, deadline, max_polls, poll_interval)


def _endpoint(value):
    failure = "Supply an HTTPS base URL or explicit loopback HTTP base URL without credentials, queries or fragments"
    if not isinstance(value, str) or len(value) > 1024 or not value.isascii() or not value.isprintable():
        raise ValueError(failure)
    try:
        url = urlsplit(value)
        port = url.port
        host = url.hostname
    except ValueError:
        raise ValueError(failure) from None
    if (url.scheme not in ("https", "http") or not host or not re.fullmatch(r"[a-z0-9.:-]+", host)
            or url.username is not None or "?" in value or "#" in value or port == 0
            or not re.fullmatch(r"(?:/[a-zA-Z0-9_~.-]+)*/?", url.path)
            or any(part in (".", "..") for part in url.path.split("/"))):
        raise ValueError(failure)
    if url.scheme == "http" and host != "localhost":
        try:
            loopback = ip_address(host).is_loopback
        except ValueError:
            loopback = False
        if not loopback:
            raise ValueError(failure)
    return (HTTPSConnection if url.scheme == "https" else HTTPConnection), host, port, url.path.rstrip("/")


def _image_result(value):
    images = value["data"]
    if not isinstance(images, list) or not 1 <= len(images) <= 10:
        raise ValueError("Expected generated image results")
    sizes = []
    for image in images:
        if "b64_json" in image:
            dimensions = _image_dimensions(base64.b64decode(image["b64_json"], validate=True))
        else:
            dimensions = image["width"], image["height"]
        sizes.append(tuple(_integer(dimension, "image dimension", 1, 100_000) for dimension in dimensions))
    return Result(images=tuple(sizes))


def _video_result(value):
    frames = value.get("frames")
    duration = value.get("duration_seconds", value.get("seconds"))
    if isinstance(duration, str) and re.fullmatch(r"[0-9]{1,6}(?:\.[0-9]{1,6})?", duration):
        duration = float(duration)
    if frames is not None:
        _integer(frames, "frame count", 1, 100_000_000)
    if duration is not None:
        _number(duration, "video duration", 0.001, 1_000_000)
    return Result(completed=True, frames=frames, video_seconds=duration)


class _Transport:
    def __init__(self, plan, endpoint, token, request_limit):
        self.plan = plan
        self.connection, self.host, self.port, self.prefix = _endpoint(endpoint)
        if token is not None and (not re.fullmatch(r"[!-~]{1,4096}", token)):
            raise ValueError("Expected a printable bearer token in the selected environment variable")
        self.token = token
        self.limit = request_limit
        self.attempts = 0
        self.lock = Lock()

    def _request(self, route, deadline, body=None):
        timeout = min(deadline - monotonic(), self.plan.request_timeout)
        if timeout <= 0:
            raise TimeoutError("Media operation deadline reached")
        with self.lock:
            if self.attempts >= self.limit:
                raise ValueError("Approved request limit reached")
            self.attempts += 1
        connection = self.connection(self.host, self.port, timeout=timeout)
        reply_limit = (_IMAGE_REPLY_LIMIT if self.plan.workload.kind in ("image_generation", "image_edit")
                       else _REPLY_LIMIT)
        headers = {"Accept": "application/json", "Accept-Encoding": "identity", "Connection": "close"}
        if body is not None:
            headers["Content-Type"] = body.content_type
        if self.token is not None:
            headers["Authorization"] = "Bearer " + self.token
        try:
            connection.request("GET" if body is None else "POST", self.prefix + route,
                               body=body.data if body is not None else None, headers=headers)
            with connection.getresponse() as response:
                if (response.status not in range(200, 300)
                        or response.getheader("Content-Encoding", "identity").lower() != "identity"):
                    raise ValueError("Media endpoint returned an unsuccessful or unsupported HTTP response")
                length = response.length
                if length is not None and length > reply_limit:
                    raise ValueError("Media endpoint response exceeds the reply limit")
                data = bytearray()
                while not response.isclosed():
                    if monotonic() >= deadline:
                        raise TimeoutError("Media operation deadline reached")
                    chunk = response.read1(min(65_536, reply_limit + 1 - len(data)))
                    if not chunk:
                        break
                    data.extend(chunk)
                    if len(data) > reply_limit:
                        raise ValueError("Media endpoint response exceeds the reply limit")
                if length is not None and len(data) != length:
                    raise ValueError("Media endpoint response was incomplete")
        finally:
            connection.close()
        if monotonic() >= deadline:
            raise TimeoutError("Media operation deadline reached")
        value = json.loads(data)
        if not isinstance(value, dict):
            raise ValueError("Expected an object from the media endpoint")
        return value

    def invoke(self, body):
        kind = self.plan.workload.kind
        deadline = monotonic() + self.plan.deadline
        value = self._request(_ROUTES[kind], deadline, body)
        if kind == "transcription":
            return Result(text=value["text"])
        if kind == "vision":
            return Result(text=value["choices"][0]["message"]["content"])
        if kind in ("image_generation", "image_edit"):
            return _image_result(value)
        if kind == "image_retrieval":
            rankings = value["rankings"]
            if not isinstance(rankings, list) or any(not isinstance(row, list) for row in rankings):
                raise ValueError("Expected ordered document IDs for each retrieval query")
            top_k = self.plan.workload.top_k
            return Result(rankings=tuple(tuple(row[:top_k]) for row in rankings))
        return self._finish_video(value, deadline)

    def _finish_video(self, value, deadline):
        if value.get("status") == "completed":
            return _video_result(value)
        job_id = value.get("id")
        if not isinstance(job_id, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,128}", job_id):
            raise ValueError("Expected a safe video job ID")
        route = _ROUTES["video_generation"] + "/" + job_id
        for _ in range(self.plan.max_polls):
            if value.get("status") not in ("queued", "in_progress", "processing", "running", "pending"):
                raise ValueError("Video job did not complete successfully")
            if monotonic() + self.plan.poll_interval >= deadline:
                raise TimeoutError("Video operation deadline reached")
            sleep(self.plan.poll_interval)
            value = self._request(route, deadline)
            if value.get("id", job_id) != job_id:
                raise ValueError("Video status does not match the submitted job")
            if value.get("status") == "completed":
                return _video_result(value)
        raise TimeoutError("Video job exceeded its poll budget")


def main():
    from .media_synth import add_arguments, synthesize

    parser = argparse.ArgumentParser(prog="python -m integrations.media")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("preview", help="validate a manifest and show budgets without sending requests").add_argument("manifest", type=Path)
    run = commands.add_parser("run", help="execute a previewed manifest")
    run.add_argument("manifest", type=Path)
    run.add_argument("--base-url", required=True)
    run.add_argument("--operations", type=int, required=True)
    run.add_argument("--max-requests", type=int, required=True)
    run.add_argument("--api-key-env", help="environment variable containing the bearer token")
    generate = commands.add_parser("synthesize", help="generate a seeded local manifest and synthetic assets")
    add_arguments(generate)
    args = parser.parse_args()
    try:
        if args.command == "synthesize":
            manifest, corpus, assets = synthesize(args)
            result = {**_load_plan(manifest).preview(), "manifest": str(manifest), "assets": assets, "seed": args.seed}
            if corpus is not None:
                result["retrieval_corpus"] = str(corpus)
        elif args.command == "preview":
            plan = _load_plan(args.manifest)
            result = plan.preview()
        else:
            plan = _load_plan(args.manifest)
            token = None
            if args.api_key_env is not None:
                if not re.fullmatch(r"[a-zA-Z_][a-zA-Z0-9_]*", args.api_key_env):
                    raise ValueError("Expected an environment variable name for --api-key-env")
                token = os.environ.get(args.api_key_env)
                if not token:
                    raise ValueError("The selected bearer token environment variable is empty or unset")
            result = plan.run(args.base_url, token, operations=args.operations, max_requests=args.max_requests)
    except (UnicodeError, OSError, RuntimeError):
        parser.error("Could not read or write the media manifest or its assets")
    except ValueError as error:
        parser.error(str(error))
    print(json.dumps(result, indent=2, allow_nan=False))
    return int(args.command == "run" and result["summary"]["failed"] > 0)
