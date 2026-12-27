"""Discover and fingerprint local tokenizer snapshots and format text conversations offline."""
import hashlib
import json
from pathlib import Path


def discover(root):
    """Return local tokenizer directories in deterministic order, without model downloads."""
    root = Path(root).resolve(strict=True)
    if not root.is_dir():
        raise ValueError("Select a directory of local tokenizers")
    return sorted(path.parent for path in root.rglob("tokenizer.json") if path.is_file()
                  and path.resolve().is_relative_to(root))


def fingerprint(directory):
    """Pin the serialized tokenizer and the chat template used by this converter."""
    root = Path(directory)
    parts = {}
    for name in ("tokenizer.json", "tokenizer_config.json", "chat_template.jinja"):
        path = root / name
        if name == "tokenizer.json" or path.exists():
            if path.stat().st_size > 64 * 1024 * 1024:
                raise ValueError("Tokenizer file exceeds 64 MiB")
            parts[name] = hashlib.sha256(path.read_bytes()).hexdigest()
    return parts


def _load(root):
    # Load the tokenizer JSON directly, avoiding model code and remote resolution.
    from transformers import PreTrainedTokenizerFast
    config = root / "tokenizer_config.json"
    settings = json.loads(config.read_text(encoding="utf-8")) if config.exists() else {}
    template = root / "chat_template.jinja"
    source = template.read_text(encoding="utf-8") if template.exists() else settings.get("chat_template")
    if not isinstance(source, str) or not source.strip():
        raise ValueError("Supply a single local chat template")
    special = {}
    for name in ("bos_token", "eos_token", "pad_token", "unk_token"):
        item = settings.get(name)
        if isinstance(item, dict):
            item = item.get("content")
        if isinstance(item, str):
            special[name] = item
    return PreTrainedTokenizerFast(tokenizer_file=str(root / "tokenizer.json"),
                                  chat_template=source, **special)


def format_dataset(directory, expected, records, destination):
    """Write one preformatted prompt per conversation for a raw completion endpoint."""
    root = Path(directory).resolve(strict=True)
    if fingerprint(root) != expected:
        raise ValueError("Tokenizer or chat template differs from the approved snapshot")
    tokenizer = _load(root)
    if fingerprint(root) != expected:
        raise ValueError("Tokenizer files changed while loading")
    output = bytearray()
    counts = []
    for record in records:
        messages = record.get("messages")
        if (not isinstance(messages, list) or not messages or len(messages) > 256
                or any(not isinstance(m, dict) or not isinstance(m.get("content"), str)
                       or m.get("role") not in ("system", "assistant", "user") for m in messages)
                or record.keys() - {"messages", "expected", "grading", "max_tokens"}):
            raise ValueError("Expected a text message history and optional grading or output cap")
        prompt = tokenizer.apply_chat_template(messages, tokenize=False, add_generation_prompt=True)
        if not prompt.strip():
            raise ValueError("The chat template produced an empty prompt")
        row = {k: v for k, v in record.items() if k != "messages"}
        row["prompt"] = prompt
        output.extend((json.dumps(row, ensure_ascii=False, allow_nan=False) + "\n").encode())
        if len(output) > 8_000_000 or len(counts) >= 10000:
            raise ValueError("Reduce the dataset to 10,000 rows and 8 MB")
        counts.append(len(tokenizer.encode(prompt, add_special_tokens=False)))
    if not counts:
        raise ValueError("Empty dataset")
    with Path(destination).open("xb") as out:
        out.write(output)
    return {"files": expected, "dataset_sha256": hashlib.sha256(output).hexdigest(),
            "prompt_tokens": counts}
