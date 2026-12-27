"""Generate deterministic local fixtures for optional media workloads."""

import argparse
from collections import defaultdict
import json
from pathlib import Path
import random
import re
from struct import pack
import wave
import zlib

from .media import KINDS


_COLORS = (
    ("red", (222, 33, 44)), ("green", (22, 182, 72)), ("blue", (29, 79, 224)),
    ("yellow", (240, 225, 39)), ("orange", (246, 140, 26)), ("purple", (149, 42, 192)),
    ("pink", (246, 122, 190)), ("brown", (126, 66, 29)),
)
_DEFAULT_IMAGES = ((64, 64), (128, 96), (256, 192))
_DEFAULT_GENERATED_IMAGES = ((256, 256), (512, 512), (1024, 1024))
_DEFAULT_AUDIO_MS = (250, 1000, 2500)
_DEFAULT_BATCH_SIZES = (1, 4, 8)


def _image_size(value):
    match = re.fullmatch(r"([0-9]{1,4})x([0-9]{1,4})", value)
    if match:
        dimensions = tuple(map(int, match.groups()))
        if all(8 <= dimension <= 1024 for dimension in dimensions):
            return dimensions
    raise argparse.ArgumentTypeError("expected a WIDTHxHEIGHT with both dimensions from 8 to 1024")


def add_arguments(parser):
    parser.add_argument("directory", type=Path, help="new directory for the manifest and any assets")
    parser.add_argument("--kind", required=True, choices=KINDS)
    parser.add_argument("--model", required=True)
    parser.add_argument("--seed", type=int, default=0)
    parser.add_argument("--cases", type=int, default=8)
    parser.add_argument("--concurrency", type=int, default=1)
    parser.add_argument("--image-size", action="append", type=_image_size, metavar="WIDTHxHEIGHT")
    parser.add_argument("--audio-ms", action="append", type=int, metavar="MILLISECONDS")
    parser.add_argument("--batch-size", action="append", type=int, metavar="QUERIES")
    parser.add_argument("--retrieval-mode", choices=("image", "text", "mixed"))


def _bounded_choices(requested, default, low, high, name):
    values = requested if requested is not None else default
    if len(values) > 16 or not all(low <= value <= high for value in values):
        raise ValueError(f"Supply up to 16 {name} choices between {low} and {high}")
    return values


def _chunk(kind, data):
    return pack(">I", len(data)) + kind + data + pack(">I", zlib.crc32(kind + data))


def _png(width, height, color):
    header = pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    rgb = bytes(color)
    dark = bytes(channel * 3 // 4 for channel in color)
    plain = b"\0" + rgb * width
    inset = width // 4
    stripe = b"\0" + rgb * inset + dark * (width - 2 * inset) + rgb * inset
    edge = height // 4
    pixels = plain * edge + stripe * (height - 2 * edge) + plain * edge
    return b"\x89PNG\r\n\x1a\n" + _chunk(b"IHDR", header) + _chunk(b"IDAT", zlib.compress(pixels)) + _chunk(b"IEND", b"")


def _write_wav(path, duration_ms):
    sample_rate = 8000
    frames = duration_ms * sample_rate // 1000
    with path.open("xb") as file, wave.open(file, "wb") as clip:
        clip.setparams((1, 2, sample_rate, frames, "NONE", "not compressed"))
        clip.writeframes(b"\0\0" * frames)


def _write_json(path, data):
    with path.open("x", encoding="utf-8", newline="\n") as file:
        json.dump(data, file, indent=2, allow_nan=False)
        file.write("\n")


def _image_corpus(directory, sizes, seed):
    palette = list(_COLORS)
    random.Random(seed).shuffle(palette)
    entries = {}
    for index, (width, height) in enumerate(dict.fromkeys(sizes)):
        color, rgb = palette[index % len(palette)]
        document_id = f"image-{width}x{height}"
        name = f"{document_id}.png"
        with (directory / name).open("xb") as file:
            file.write(_png(width, height, rgb))
        entries[width, height] = {"id": document_id, "image": name, "caption": color}
    return entries


def _retrieval_cases(rng, sizes, corpus, batches, count, mode):
    by_color = defaultdict(list)
    for entry in corpus.values():
        by_color[entry["caption"]].append(entry["id"])
    query_index = 0
    for _ in range(count):
        queries = []
        for _ in range(rng.choice(batches)):
            entry = corpus[rng.choice(sizes)]
            color = entry["caption"]
            if mode == "image" or (mode == "mixed" and query_index % 2 == 0):
                queries.append({"image": entry["image"], "relevant": [entry["id"]]})
            else:
                queries.append({"text": f"{color} rectangle", "relevant": by_color[color]})
            query_index += 1
        yield {"queries": queries}


def _visual_cases(kind, rng, sizes, corpus, count):
    for _ in range(count):
        width, height = rng.choice(sizes)
        if kind == "image_generation":
            yield {"prompt": "A rectangle on a flat background", "size": f"{width}x{height}"}
            continue
        entry = corpus[width, height]
        case = {"image": entry["image"]}
        if kind == "vision":
            case.update(prompt="Name the main color of the image in one word.", answer=entry["caption"])
        if kind == "image_edit":
            case.update(prompt="Add a small white circle in the center.")
        if kind == "video_generation":
            case.update(prompt="Move the rectangle slowly from left to right.")
        yield case


def synthesize(args):
    """Write a fresh manifest and assets locally, without contacting any service."""
    if not 0 <= args.seed < 2**32 or not 1 <= args.cases <= 100:
        raise ValueError("Choose a seed from 0 to 4294967295 and a case count from 1 to 100")
    if not 1 <= args.concurrency <= min(16, args.cases):
        raise ValueError("Choose concurrency from 1 to the case count, up to 16")
    if not args.model.strip() or len(args.model) > 256:
        raise ValueError("Supply a nonempty model of at most 256 characters")
    if args.audio_ms and args.kind != "transcription":
        raise ValueError("Audio duration choices apply to transcription")
    if args.image_size and args.kind == "transcription":
        raise ValueError("Image size choices apply to visual workloads")
    if (args.batch_size or args.retrieval_mode) and args.kind != "image_retrieval":
        raise ValueError("Batch sizes and retrieval mode apply to image retrieval")
    sizes = args.image_size or (_DEFAULT_GENERATED_IMAGES if args.kind == "image_generation" else _DEFAULT_IMAGES)
    if len(sizes) > 16:
        raise ValueError("Supply up to 16 image size choices")
    durations = _bounded_choices(args.audio_ms, _DEFAULT_AUDIO_MS, 20, 5000, "audio duration")
    batches = _bounded_choices(args.batch_size, _DEFAULT_BATCH_SIZES, 1, 16, "batch size")
    rng = random.Random(args.seed)
    try:
        args.directory.mkdir(parents=True)
    except FileExistsError:
        raise ValueError("Choose a new synthesis directory") from None
    corpus_path = None
    if args.kind == "transcription":
        files = {duration: f"audio-{duration}ms.wav" for duration in dict.fromkeys(durations)}
        for duration, name in files.items():
            _write_wav(args.directory / name, duration)
        selected = rng.choices(durations, k=args.cases)
        cases = [{"audio": files[duration], "audio_seconds": duration / 1000} for duration in selected]
        assets = len(files)
    else:
        corpus = {} if args.kind == "image_generation" else _image_corpus(args.directory, sizes, args.seed)
        assets = len(corpus)
        if args.kind == "image_retrieval":
            cases = list(_retrieval_cases(rng, sizes, corpus, batches, args.cases, args.retrieval_mode or "mixed"))
            corpus_path = args.directory / "retrieval-corpus.json"
            _write_json(corpus_path, {"documents": list(corpus.values())})
        else:
            cases = list(_visual_cases(args.kind, rng, sizes, corpus, args.cases))
    manifest = args.directory / "manifest.json"
    _write_json(manifest, {"kind": args.kind, "model": args.model, "concurrency": args.concurrency, "cases": cases})
    return manifest, corpus_path, assets
