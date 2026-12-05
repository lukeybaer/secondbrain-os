#!/usr/bin/env bash
# Install one pinned Claude CLI beside the shared one. The shared engine is not
# touched, so every job that already runs on it keeps the version it was proven on.
# Safe to run again: an installed version is kept, and only the pointer moves.
#   bash install-owner-named-engine.sh [version]
set -euo pipefail

VERSION="${1:-2.1.323}"
ROOT="${SECONDBRAIN_OWNER_ENGINE_ROOT:-/opt/secondbrain-shared/engines}"
DIR="$ROOT/claude-code-$VERSION"
BIN="$DIR/node_modules/@anthropic-ai/claude-code/bin/claude.exe"

case "$VERSION" in
  *[!0-9.]* | "") echo "version must be digits and dots" >&2; exit 2 ;;
esac

mkdir -p "$ROOT" "$ROOT/claude-config"
chmod 700 "$ROOT/claude-config"
if [ ! -x "$BIN" ]; then
  mkdir -p "$DIR"
  npm install --prefix "$DIR" --no-audit --no-fund --no-save "@anthropic-ai/claude-code@$VERSION" </dev/null
fi
[ -x "$BIN" ] || { echo "no engine binary at $BIN" >&2; exit 1; }
ln -sfn "$DIR" "$ROOT/claude-code-current"
echo "engine: $("$ROOT/claude-code-current/node_modules/@anthropic-ai/claude-code/bin/claude.exe" --version </dev/null)"
echo "path: $ROOT/claude-code-current/node_modules/@anthropic-ai/claude-code/bin/claude.exe"
