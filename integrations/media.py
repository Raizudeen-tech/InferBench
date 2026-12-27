"""Optional synchronous media and retrieval workload measurement."""
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
import math
from time import perf_counter


TRANSCRIPT_WORD_LIMIT = 4096
KINDS = ("transcription", "vision", "image_generation", "image_edit",
         "video_generation", "image_retrieval")


@dataclass(frozen=True)
class Case:
    """One SDK operation. Payloads stay in memory. Retrieval supports a batch of queries."""

    payload: object
    audio_seconds: float | None = None
    transcript: str | None = None
    relevant: tuple[frozenset[str], ...] = ()
    expected_text: str | None = None


@dataclass(frozen=True)
class Result:
    """Return after processing finishes, never when an asynchronous job is merely submitted."""

    text: str | None = None
    images: tuple[tuple[int, int], ...] = ()
    frames: int | None = None
    rankings: tuple[tuple[str, ...], ...] = ()
    video_seconds: float | None = None
    completed: bool = False


def _errors(reference, hypothesis):
    """Word-level edit distance with linear memory."""
    words = hypothesis.split(maxsplit=TRANSCRIPT_WORD_LIMIT)
    if len(words) > TRANSCRIPT_WORD_LIMIT:
        raise ValueError("Transcription exceeds the word grading limit")
    prior = list(range(len(words) + 1))
    for i, a in enumerate(reference.split(), 1):
        row = [i]
        for j, b in enumerate(words, 1):
            row.append(min(prior[j] + 1, row[-1] + 1, prior[j - 1] + (a != b)))
        prior = row
    return prior[-1]


def _positive(n):
    return type(n) is int and n > 0


def _duration(value):
    return (type(value) in (float, int) and 0 < value <= 10**12 and math.isfinite(value))


@dataclass(frozen=True)
class Workload:
    kind: str
    cases: tuple[Case, ...]
    concurrency: int = 1
    top_k: int = 10

    def preview(self):
        if self.kind not in KINDS:
            raise ValueError("Unknown media operation")
        if (not isinstance(self.cases, tuple) or not _positive(self.concurrency)
                or not self.concurrency <= min(256, len(self.cases))
                or len(self.cases) > 10000 or not _positive(self.top_k)):
            raise ValueError("Use up to 10,000 cases, 1–256 slots and a positive top_k")
        for case in self.cases:
            if not isinstance(case, Case):
                raise ValueError("Expected a Case")
            if self.kind == "transcription" and (
                    not _duration(case.audio_seconds) or (case.transcript is not None and
                    (not isinstance(case.transcript, str) or not case.transcript.strip()
                     or len(case.transcript.split(maxsplit=TRANSCRIPT_WORD_LIMIT)) > TRANSCRIPT_WORD_LIMIT))):
                raise ValueError("Supply a positive audio duration and optional nonempty reference")
            if self.kind == "vision" and case.expected_text is not None and (
                    not isinstance(case.expected_text, str) or not case.expected_text.strip()):
                raise ValueError("Supply a nonempty vision answer when grading")
            if self.kind == "image_retrieval" and (
                    not case.relevant or not all(isinstance(ids, frozenset) and ids
                                                and all(isinstance(i, str) and i for i in ids)
                                                for ids in case.relevant)):
                raise ValueError("Supply relevant document IDs for each query in a batch")
        return {"kind": self.kind, "operations": len(self.cases), "concurrency": self.concurrency,
                "queries": sum(len(c.relevant) for c in self.cases) if self.kind == "image_retrieval" else None}

    def _measure(self, case, reply, elapsed):
        if not isinstance(reply, Result):
            raise ValueError("Missing completed result")
        if self.kind == "transcription" and isinstance(reply.text, str):
            values = {"audio_seconds": case.audio_seconds, "real_time_factor": elapsed / case.audio_seconds}
            if case.transcript:
                values.update(word_errors=_errors(case.transcript, reply.text),
                              reference_words=len(case.transcript.split()))
            return values
        if self.kind == "vision" and isinstance(reply.text, str) and reply.text.strip():
            return ({"exact_match": reply.text.strip() == case.expected_text.strip()}
                    if case.expected_text is not None else {})
        if self.kind in ("image_generation", "image_edit") and reply.images:
            if all(_positive(w) and _positive(h) for w, h in reply.images):
                return {"images": len(reply.images), "pixels": sum(w * h for w, h in reply.images)}
        if self.kind == "video_generation" and (reply.completed is True or _positive(reply.frames)):
            values = {"videos": 1}
            if _positive(reply.frames):
                values["frames"] = reply.frames
            if _duration(reply.video_seconds):
                values["video_seconds"] = reply.video_seconds
            return values
        if (self.kind == "image_retrieval" and len(reply.rankings) == len(case.relevant)
                and all(isinstance(ranking, (tuple, list))
                        and all(isinstance(document_id, str) and document_id for document_id in ranking)
                        for ranking in reply.rankings)):
            recall = sum(len(ids.intersection(ranking[:self.top_k])) / len(ids)
                         for ids, ranking in zip(case.relevant, reply.rankings))
            return {"queries": len(case.relevant), "recall_at_k": recall / len(case.relevant)}
        raise ValueError("Missing operation measurements")

    def run(self, invoke, *, operations):
        """Invoke once per case. The caller controls the destination, timeouts and SDK retries."""
        plan = self.preview()
        if not callable(invoke) or not _positive(operations) or operations != plan["operations"]:
            raise ValueError("Review the preview and approve exactly its operation count")

        def send(index):
            case = self.cases[index]
            start = perf_counter()
            try:
                result = invoke(case.payload)
                end = perf_counter()
            except Exception:
                return start, perf_counter(), None
            try:
                values = self._measure(case, result, end - start)
            except (ValueError, TypeError, AttributeError):
                values = None
            return start, end, values

        with ThreadPoolExecutor(max_workers=self.concurrency) as pool:
            observations = list(pool.map(send, range(len(self.cases))))
        start = min(row[0] for row in observations)
        seconds = max(row[1] for row in observations) - start
        rows = []
        for i, (first, last, values) in enumerate(observations):
            row = {"index": i, "start_ms": (first - start) * 1000, "latency_ms": (last - first) * 1000}
            row["success"] = values is not None
            if values is not None:
                row.update(values)
            rows.append(row)
        ok = [r for r in rows if r["success"]]
        summary = {**plan, "successful": len(ok), "failed": len(rows) - len(ok), "seconds": seconds}
        for unit in ("images", "pixels", "videos", "frames", "video_seconds", "audio_seconds", "queries"):
            if ok and all(unit in row for row in ok):
                summary[unit + "_per_second"] = sum(r[unit] for r in ok) / seconds if seconds else None
        if self.kind == "transcription":
            words = sum(r.get("reference_words", 0) for r in ok)
            summary["reference_words"] = words
            summary["word_error_rate"] = sum(r.get("word_errors", 0) for r in ok) / words if words else None
        if self.kind == "image_retrieval":
            summary["top_k"] = self.top_k
            summary["recall_at_k"] = (sum(r["recall_at_k"] * r["queries"] for r in ok)
                                      / sum(r["queries"] for r in ok)) if ok else None
        if self.kind == "vision":
            graded = [row["exact_match"] for row in ok if "exact_match" in row]
            summary["graded"] = len(graded)
            summary["exact_match_rate"] = sum(graded) / len(graded) if graded else None
        return {"summary": summary, "rows": rows}


if __name__ == "__main__":
    from .media_http import main

    raise SystemExit(main())
