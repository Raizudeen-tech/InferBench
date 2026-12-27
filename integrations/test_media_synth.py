from contextlib import redirect_stdout
from io import StringIO
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
import wave

from .media_http import _image_dimensions, _load_plan, main


class MediaSynthesisTests(unittest.TestCase):
    def setUp(self):
        self.directory = Path(self.enterContext(TemporaryDirectory()))

    def generate(self, destination, kind, *args):
        command = ["media", "synthesize", str(destination), "--kind", kind,
                   "--model", "local-model", "--cases", "12", *args]
        output = StringIO()
        with patch("sys.argv", command), redirect_stdout(output), patch("socket.getaddrinfo", side_effect=AssertionError):
            self.assertEqual(main(), 0)
        return json.loads(output.getvalue())

    def test_deterministic_silent_wav_with_varied_durations(self):
        first, second, third = [self.directory / f"clip-set-{i}" for i in range(3)]
        choices = ("--audio-ms", "20", "--audio-ms", "750", "--audio-ms", "1234")
        plan = self.generate(first, "transcription", *choices, "--seed", "8")
        self.generate(second, "transcription", *choices, "--seed", "8")
        self.generate(third, "transcription", *choices, "--seed", "9")
        self.assertEqual(plan["assets"], 3)
        self.assertEqual(plan["operations"], 12)
        self.assertEqual(plan["max_requests"], 12)
        for path in first.iterdir():
            self.assertEqual(path.read_bytes(), (second / path.name).read_bytes())
        self.assertNotEqual((first / "manifest.json").read_bytes(), (third / "manifest.json").read_bytes())
        manifest = json.loads((first / "manifest.json").read_text(encoding="utf-8"))
        self.assertGreater(len({case["audio_seconds"] for case in manifest["cases"]}), 1)
        for case in manifest["cases"]:
            with wave.open(str(first / case["audio"]), "rb") as audio:
                self.assertEqual(audio.getnframes() / audio.getframerate(), case["audio_seconds"])
                self.assertEqual(set(audio.readframes(audio.getnframes())), {0})

    def test_retrieval_corpus_and_mixed_batches(self):
        target = self.directory / "new" / "retrieval"
        report = self.generate(target, "image_retrieval", "--image-size", "16x24", "--image-size", "128x72",
                               "--batch-size", "1", "--batch-size", "5", "--seed", "5")
        corpus = json.loads(Path(report["retrieval_corpus"]).read_text(encoding="utf-8"))["documents"]
        catalog = {document["id"]: document for document in corpus}
        manifest = json.loads(Path(report["manifest"]).read_text(encoding="utf-8"))
        cases = manifest["cases"]
        lengths = {len(case["queries"]) for case in cases}
        self.assertEqual(lengths, {1, 5})
        self.assertEqual(report["queries"], sum(len(case["queries"]) for case in cases))
        dimensions = {_image_dimensions((target / row["image"]).read_bytes()) for row in corpus}
        self.assertEqual(dimensions, {(16, 24), (128, 72)})
        keys = set()
        for case in cases:
            for query in case["queries"]:
                self.assertTrue(set(query["relevant"]) <= catalog.keys())
                keys.update(query.keys() - {"relevant"})
        self.assertEqual(keys, {"text", "image"})
        self.assertEqual(_load_plan(Path(report["manifest"])).preview()["max_requests"], 12)

    def test_all_visual_manifests_validate_and_refuse_overwrite(self):
        for kind in ("vision", "image_generation", "image_edit", "video_generation"):
            with self.subTest(kind=kind):
                directory = self.directory / kind
                report = self.generate(directory, kind, "--image-size", "8x8", "--image-size", "9x10")
                data = Path(report["manifest"]).read_bytes()
                self.assertEqual(report["operations"], 12)
                with self.assertRaises(SystemExit) as denied, patch("sys.stderr", new=StringIO()):
                    self.generate(directory, kind)
                self.assertEqual(denied.exception.code, 2)
                self.assertEqual(Path(report["manifest"]).read_bytes(), data)

    def test_invalid_distribution_creates_no_files(self):
        directory = self.directory / "invalid"
        with self.assertRaises(SystemExit) as denied, patch("sys.stderr", new=StringIO()):
            self.generate(directory, "transcription", "--audio-ms", "0")
        self.assertEqual(denied.exception.code, 2)
        self.assertFalse(directory.exists())


if __name__ == "__main__":
    unittest.main()
