import base64
from contextlib import contextmanager
from email import policy
from email.parser import BytesParser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Thread
import unittest
from unittest.mock import patch

from .media_http import _endpoint, _load_plan


_PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aHA0AAAAASUVORK5CYII=")
_WAV = (b"RIFF\x26\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\x40\x1f\x00\x00"
        b"\x80\x3e\x00\x00\x02\x00\x10\x00data\x02\x00\x00\x00\x00\x00")


@contextmanager
def _server(responses):
    received = []

    class Fixture(BaseHTTPRequestHandler):
        def respond(self):
            body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
            received.append((self.command, self.path, dict(self.headers.items()), body))
            status, headers, reply = responses.get((self.command, self.path), (404, {}, {"secret": "fixture-secret"}))
            data = json.dumps(reply).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            for name, value in headers.items():
                self.send_header(name, value)
            self.end_headers()
            self.wfile.write(data)

        do_POST = respond
        do_GET = respond

        def log_message(self, *_):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Fixture) as server:
        thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}/v1", received
        finally:
            server.shutdown()
            thread.join()


def _multipart_fields(record):
    headers, payload = record[2:]
    message = BytesParser(policy=policy.default).parsebytes(
        b"Content-Type: " + headers["Content-Type"].encode() + b"\r\n\r\n" + payload)
    return {part.get_param("name", header="content-disposition"): part for part in message.iter_parts()}


class MediaHttpTests(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(TemporaryDirectory())
        self.manifest = Path(directory) / "spec.json"
        (self.manifest.parent / "private-image.png").write_bytes(_PNG)
        (self.manifest.parent / "private-audio.wav").write_bytes(_WAV)

    def prepare(self, kind, cases, **options):
        self.manifest.write_text(json.dumps({"kind": kind, "model": "local-model", "cases": cases, **options}),
                                 encoding="utf-8")
        return _load_plan(self.manifest)

    def test_transcription_cli_enforces_budget_and_keeps_report_private(self):
        self.prepare("transcription", [{"audio": "private-audio.wav", "audio_seconds": 2,
                                       "transcript": "secret reference"}])
        endpoint = "/v1/audio/transcriptions"
        with _server({("POST", endpoint): (200, {}, {"text": "secret output"})}) as (base, calls):
            cli = (sys.executable, "-B", "-m", "integrations.media")
            preview = subprocess.run((*cli, "preview", str(self.manifest)), capture_output=True, text=True, check=True)
            plan = json.loads(preview.stdout)
            self.assertEqual(plan["max_requests"], 1)
            self.assertEqual(calls, [])
            start = (*cli, "run", str(self.manifest), "--base-url", base, "--max-requests", "1")
            denied = subprocess.run((*start, "--operations", "2"), capture_output=True, text=True)
            self.assertEqual(denied.returncode, 2)
            self.assertEqual(calls, [])
            with patch.dict("os.environ", {"INFERBENCH_MEDIA_TEST_TOKEN": "private-test-token"}):
                result = subprocess.run((*start, "--operations", "1", "--api-key-env", "INFERBENCH_MEDIA_TEST_TOKEN"),
                                        capture_output=True, text=True, check=True)
        report = json.loads(result.stdout)
        self.assertEqual(calls[0][:2], ("POST", endpoint))
        self.assertEqual(calls[0][2]["Authorization"], "Bearer private-test-token")
        self.assertEqual(report["summary"]["attempted_requests"], 1)
        self.assertEqual(report["summary"]["word_error_rate"], 0.5)
        self.assertEqual(report["rows"][0]["audio_seconds"], 2)
        for private in ("secret", "private", "local-model", "127.0.0.1"):
            self.assertNotIn(private, result.stdout)
        form = _multipart_fields(calls[0])
        self.assertEqual(form["file"].get_payload(decode=True), _WAV)
        self.assertEqual(form["file"].get_filename(), "asset.wav")
        self.assertEqual(form["model"].get_payload(), "local-model")
        self.assertNotIn(b"secret reference", calls[0][3])

    def test_vision_and_batched_retrieval(self):
        vision = self.prepare("vision", [{"prompt": "Private question", "image": "private-image.png",
                                          "answer": "triangle", "max_completion_tokens": 8}])
        retrieval = self.prepare("image_retrieval", [{"queries": [
            {"image": "private-image.png", "relevant": ["private-label-a", "private-label-b"]},
            {"text": "Private query", "relevant": ["private-label-c"]},
        ]}], top_k=1)
        routes = {("POST", "/v1/chat/completions"): (200, {}, {"choices": [{"message": {"content": "triangle "}}]}),
                  ("POST", "/v1/image-retrieval"): (200, {}, {"rankings": [["private-label-a", "private-label-b"], []]})}
        with _server(routes) as (base, calls):
            vision_report = vision.run(base, None, operations=1, max_requests=1)
            result = retrieval.run(base, None, operations=1, max_requests=1)
        self.assertEqual(vision_report["summary"]["exact_match_rate"], 1)
        self.assertNotIn("triangle", json.dumps(vision_report))
        vision_payload = json.loads(calls[0][3])
        self.assertIs(vision_payload["stream"], False)
        self.assertEqual(vision_payload["max_completion_tokens"], 8)
        vision_url = vision_payload["messages"][0]["content"][1]["image_url"]["url"]
        self.assertEqual(base64.b64decode(vision_url.split(",")[1]), _PNG)
        data = json.loads(calls[1][3])
        self.assertEqual(data["queries"], [{"image_url": vision_url}, {"text": "Private query"}])
        self.assertNotIn(b"private-label", calls[1][3])
        self.assertNotIn("private", json.dumps(result))
        self.assertEqual(result["summary"]["recall_at_k"], 0.25)
        self.assertEqual(result["summary"]["queries"], 2)

    def test_image_dimensions_generation_and_edit(self):
        generation = self.prepare("image_generation", [{"prompt": "generate", "response_format": "b64_json"}])
        edit = self.prepare("image_edit", [{"prompt": "edit", "image": "private-image.png", "mask": "private-image.png"}])
        routes = {("POST", "/v1/images/generations"): (200, {}, {"data": [{"b64_json": base64.b64encode(_PNG).decode()}]}),
                  ("POST", "/v1/images/edits"): (200, {}, {"data": [{"width": 12, "height": 32, "url": "/trap"}]})}
        with _server(routes) as (base, calls):
            self.assertEqual(generation.run(base, None, operations=1, max_requests=1)["rows"][0]["pixels"], 1)
            self.assertEqual(edit.run(base, None, operations=1, max_requests=1)["rows"][0]["pixels"], 384)
        self.assertEqual(len(calls), 2)
        self.assertEqual(json.loads(calls[0][3])["response_format"], "b64_json")
        self.assertEqual(_multipart_fields(calls[1])["mask"].get_payload(decode=True), _PNG)

    def test_video_completion_bounds_and_missing_metrics(self):
        plan = self.prepare("video_generation", [{"prompt": "move", "seconds": 4, "image": "private-image.png"}],
                            max_polls=2, poll_interval_seconds=0.01)
        submit = ("POST", "/v1/videos")
        poll = ("GET", "/v1/videos/video_a-1")
        started = (200, {}, {"status": "queued", "id": "video_a-1", "url": "/ignore-this"})
        routes = {submit: started, poll: (200, {}, {"status": "completed", "seconds": "4"})}
        with _server(routes) as (base, calls):
            with self.assertRaisesRegex(ValueError, "request limit"):
                plan.run(base, None, operations=1, max_requests=2)
            self.assertEqual(calls, [])
            result = plan.run(base, None, operations=1, max_requests=3)
        self.assertEqual([call[:2] for call in calls], [submit, poll])
        self.assertEqual(_multipart_fields(calls[0])["input_reference"].get_payload(decode=True), _PNG)
        self.assertEqual(result["summary"]["attempted_requests"], 2)
        self.assertNotIn("frames_per_second", result["summary"])
        self.assertEqual(result["rows"][0]["video_seconds"], 4)
        with _server({submit: started, poll: started}) as (base, calls):
            result = plan.run(base, None, operations=1, max_requests=3)
        self.assertEqual([call[:2] for call in calls], [submit, poll, poll])
        self.assertEqual(result["summary"]["failed"], 1)
        deadline_plan = self.prepare("video_generation", [{"prompt": "move"}], max_polls=1,
                                     operation_deadline_seconds=0.2, poll_interval_seconds=0.25)
        with _server({submit: started, poll: started}) as (base, calls):
            result = deadline_plan.run(base, None, operations=1, max_requests=2)
        self.assertEqual([call[:2] for call in calls], [submit])
        self.assertEqual(result["summary"]["failed"], 1)

    def test_redirect_job_id_and_url_only_image_do_not_issue_get(self):
        video = self.prepare("video_generation", [{"prompt": "move"}], max_polls=1, poll_interval_seconds=0.01)
        image = self.prepare("image_generation", [{"prompt": "generate"}])
        with _server({("POST", "/v1/videos"): (200, {}, {"id": "../trap", "status": "queued"}),
                      ("POST", "/v1/images/generations"): (302, {"Location": "/trap"}, {})}) as (base, calls):
            bad_id = video.run(base, None, operations=1, max_requests=2)
            redirect = image.run(base, None, operations=1, max_requests=1)
        self.assertEqual(bad_id["summary"]["failed"], 1)
        self.assertEqual(redirect["summary"]["failed"], 1)
        self.assertEqual([call[0] for call in calls], ["POST", "POST"])
        with _server({("POST", "/v1/images/generations"): (200, {}, {"data": [{"url": "/trap"}]})}) as (base, calls):
            report = image.run(base, None, operations=1, max_requests=1)
        self.assertEqual(len(calls), 1)
        self.assertEqual(report["summary"]["failed"], 1)

    def test_manifest_rejects_unapproved_destinations_and_assets(self):
        for base in ("http://example.invalid/v1", "http://127.0.0.1/user/../v1", "http://127.0.0.1/v1?",
                     "http://token@127.0.0.1/v1", "http://127.0.0.1/v1#trap", "file:///tmp/data"):
            with self.subTest(base=base), self.assertRaises(ValueError):
                _endpoint(base)
        with self.assertRaisesRegex(ValueError, "inside the manifest directory"):
            self.prepare("vision", [{"image": "../outside.png", "prompt": "local only"}])
        with self.assertRaisesRegex(ValueError, "Expected object fields"):
            self.prepare("image_generation", [{"prompt": "local only", "endpoint": "http://127.0.0.1"}])


if __name__ == "__main__":
    unittest.main()
