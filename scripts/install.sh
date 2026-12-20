#!/bin/sh
set -eu
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
bin=${1:-"$HOME/.local/bin"}
if command -v sha256sum >/dev/null 2>&1; then
    checksum=$(sha256sum "$here/inferbench")
else
    checksum=$(shasum -a 256 "$here/inferbench")
fi
[ "${checksum%% *}" = "$(cat "$here/binary.sha256")" ] || { echo 'InferBench checksum mismatch' >&2; exit 1; }
mkdir -p "$bin"
install -m 755 "$here/inferbench" "$bin/inferbench"
"$bin/inferbench" doctor
echo "Installed $bin/inferbench"
echo "Use the absolute path or add $bin to your PATH."
printf 'codex mcp add inferbench -- "%s/inferbench" mcp\n' "$bin"
printf 'claude mcp add --scope user --transport stdio inferbench -- "%s/inferbench" mcp\n' "$bin"
