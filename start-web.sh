#!/usr/bin/env sh
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"

check_node_24() {
  candidate="$1"
  [ -x "$candidate" ] || return 1
  ver="$("$candidate" -p "process.versions.node" 2>/dev/null || true)"
  major="${ver%%.*}"
  case "$major" in
    ''|*[!0-9]*) return 1 ;;
    *) [ "$major" -ge 24 ] ;;
  esac
}

if [ "${DSH_NODE:-}" != "" ]; then
  if ! check_node_24 "$DSH_NODE"; then
    echo "Error: Node 24+ is required (DSH_NODE=$DSH_NODE)." >&2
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
    if [ "$candidate" != "" ] && check_node_24 "$candidate"; then
      NODE_BIN="$candidate"
      break
    fi
  done
  if [ "$NODE_BIN" = "" ]; then
    echo "Error: Node 24+ is required. Install Node 24 or set DSH_NODE=/path/to/node24." >&2
    exit 1
  fi
fi

NODE_DIR="$(dirname -- "$NODE_BIN")"
export PATH="$NODE_DIR:$PATH"

exec "$NODE_BIN" "$SCRIPT_DIR/scripts/launch-web.mjs" "$@"
