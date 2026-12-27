import json
import unittest
from unittest.mock import Mock

from .media import Workload, Case, Result


class MediaTests(unittest.TestCase):
    def test_privacy_and_speech(self):
        job = Workload("transcription", (Case(b"private", 2, "hello there"),
                                         Case(b"second", 1, "hello"), Case(b"third", 2)), 1)
        invoke = Mock(side_effect=[Result(text="hello"), Result(text="hello"), OSError("private")])
        self.assertEqual(job.preview()["operations"], 3)
        with self.assertRaises(ValueError):
            job.run(invoke, operations=2)
        invoke.assert_not_called()
        report = job.run(invoke, operations=3)
        self.assertEqual(invoke.call_count, 3)
        self.assertEqual(report["summary"]["word_error_rate"], 1 / 3)
        self.assertGreater(report["summary"]["audio_seconds_per_second"], 0)
        self.assertEqual(report["summary"]["successful"], 2)
        self.assertNotIn("hello", json.dumps(report))
        self.assertNotIn("private", json.dumps(report))

    def test_image_and_video_completion(self):
        for name in ("image_generation", "image_edit"):
            job = Workload(name, (Case("a"), Case("b")), concurrency=2)
            report = job.run(lambda p: Result(images=((8, 16), (10, 10))), operations=2)
            self.assertEqual(report["rows"][0]["pixels"], 228)
            self.assertEqual(report["summary"]["successful"], 2)
        job = Workload("video_generation", (Case("a"),))
        self.assertEqual(job.run(lambda p: Result(), operations=1)["summary"]["successful"], 0)
        response = job.run(lambda p: Result(frames=48), operations=1)
        self.assertEqual(response["rows"][0]["frames"], 48)

    def test_batch_recall(self):
        cases = (Case("a", relevant=(frozenset("a"), frozenset("b"))),
                 Case("b", relevant=(frozenset("ac"),)))
        job = Workload("image_retrieval", cases, top_k=1)
        invoke = Mock(side_effect=[Result(rankings=(("a",), ("c", "b"))),
                                   Result(rankings=(("c", "a"),))])
        report = job.run(invoke, operations=2)
        self.assertEqual(report["summary"]["queries"], 3)
        self.assertEqual(report["summary"]["recall_at_k"], 0.5)
