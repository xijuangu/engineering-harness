#!/usr/bin/env sh
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"

check_node_version() {
  candidate="$1"
  [ -x "$candidate" ] || return 1
  ver="$("$candidate" -p "process.versions.node" 2>/dev/null || true)"
  major="${ver%%.*}"
  rest="${ver#*.}"
  minor="${rest%%.*}"
  case "$major:$minor" in
    :*|*:|*[!0-9:]*) return 1 ;;
  esac
  [ "$major" -gt 24 ] || { [ "$major" -eq 24 ] && [ "$minor" -ge 9 ]; }
}

if [ "${DSH_NODE:-}" != "" ]; then
  if ! check_node_version "$DSH_NODE"; then
    echo "Error: Node.js 24.9 or later is required (DSH_NODE=$DSH_NODE)." >&2
    exit 1
  fi
  NODE_BIN="$DSH_NODE"
else
  NODE_BIN=""
  path_node="$(command -v node 2>/dev/null || true)"
  for candidate in \
    "$path_node" \
    "$HOME/.local/bin/node" \
    "/opt/homebrew/opt/node@24/bin/node" \
    "/usr/local/opt/node@24/bin/node"; do
    if [ "$candidate" != "" ] && check_node_version "$candidate"; then
      NODE_BIN="$candidate"
      break
    fi
  done
  if [ "$NODE_BIN" = "" ]; then
    echo "Error: Node.js 24.9 or later is required. Install it or set DSH_NODE=/path/to/node." >&2
    exit 1
  fi
fi

NODE_DIR="$(dirname -- "$NODE_BIN")"
export PATH="$NODE_DIR:$PATH"

exec "$NODE_BIN" "$SCRIPT_DIR/scripts/launch-web.mjs" "$@"
