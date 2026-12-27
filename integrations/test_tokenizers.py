import hashlib
from importlib.util import find_spec
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from .tokenizers import discover, fingerprint, format_dataset


class TokenizerTests(unittest.TestCase):
    @unittest.skipUnless(all(find_spec(n) for n in ("transformers", "tokenizers", "jinja2")),
                         "Optional tokenizer packages unavailable")
    def test_local_template(self):
        from tokenizers import Tokenizer, models, pre_tokenizers
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            vocab = {"[UNK]": 0, "hello": 1, "assistant": 2}
            model = Tokenizer(models.WordLevel(vocab=vocab, unk_token="[UNK]"))
            model.pre_tokenizer = pre_tokenizers.Whitespace()
            model.save(str(root / "tokenizer.json"))
            (root / "chat_template.jinja").write_text(
                "{{ messages[0].content }}{% if add_generation_prompt %} assistant{% endif %}")
            records = [{"messages": [{"role": "user", "content": "hello"}]}]
            result = format_dataset(root, fingerprint(root), records, root / "out.jsonl")
            self.assertEqual(result["prompt_tokens"], [2])
            self.assertEqual(json.loads((root / "out.jsonl").read_bytes())["prompt"], "hello assistant")

    @patch("integrations.tokenizers._load")
    def test_snapshot(self, load):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "tokenizer.json").write_text("{}")
            self.assertEqual(discover(root), [root.resolve()])
            dest = root / "out.jsonl"
            files = fingerprint(root)
            messages = [{"role": "user", "content": "2+3?"}]
            records = [{"messages": messages, "expected": "5"}]
            tokenizer = load.return_value
            tokenizer.apply_chat_template.return_value = "user: 2+3? assistant:"
            tokenizer.encode.return_value = [1, 2, 3]
            result = format_dataset(root, files, records, dest)
            tokenizer.apply_chat_template.assert_called_once_with(
                messages, tokenize=False, add_generation_prompt=True)
            self.assertEqual(result["prompt_tokens"], [3])
            self.assertEqual(result["dataset_sha256"], hashlib.sha256(dest.read_bytes()).hexdigest())
            self.assertEqual(json.loads(dest.read_bytes()), {"prompt": "user: 2+3? assistant:", "expected": "5"})
            with self.assertRaises(FileExistsError):
                format_dataset(root, files, records, dest)
            (root / "chat_template.jinja").write_text("changed")
            with self.assertRaisesRegex(ValueError, "differs"):
                format_dataset(root, files, records, dest)
            self.assertEqual(load.call_count, 2)
