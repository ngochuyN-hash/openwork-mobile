#!/usr/bin/env bash
# OpenWork Mobile bridge launcher for Linux (double-clickable; no terminal use).
#
# What it does, in order:
#   1. find a Node runtime (system node, else the OpenWork desktop Electron
#      binary run in Node mode via ELECTRON_RUN_AS_NODE=1)
#   2. one-time provisioning: merge ../room-provision.json into
#      ~/.openwork-bridge/config.json, then delete that file
#   3. point the bridge at this machine's OpenWork data dir (engine/token files)
#   4. start the bridge detached (nohup), unless it is already running
#   5. open a browser window showing the pairing code for the phone
#
# Safe to run again at any time - it restarts nothing that is healthy.

set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
REPO_DIR="$(dirname "$SCRIPT_DIR")"
BRIDGE_ENTRY="$REPO_DIR/bridge/src/index.js"
DATA_DIR="${OPENWORK_BRIDGE_DIR:-$HOME/.openwork-bridge}"
mkdir -p "$DATA_DIR"
LAUNCH_LOG="$DATA_DIR/launcher.log"

log() { echo "$*"; echo "$(date '+%F %T') $*" >> "$LAUNCH_LOG"; }

# Show a GUI error when something fails, then exit 1. Uses the pairing page as
# fallback when zenity is missing, so the user always sees something.
gui_error() {
  local msg="$1"
  log "ERROR: $msg"
  if command -v zenity >/dev/null 2>&1; then
    zenity --error --title="OpenWork Bridge" --text="$msg" >/dev/null 2>&1 || true
  else
    python3 - "$msg" <<'PY' 2>/dev/null || true
import sys, html
open("/tmp/owm-bridge-error.html", "w").write(
    "<html><body style='font-family:sans-serif'><h2>OpenWork Bridge problem</h2>"
    "<p>" + html.escape(sys.argv[1]) + "</p></body></html>")
PY
    xdg-open /tmp/owm-bridge-error.html >/dev/null 2>&1 || true
  fi
  exit 1
}

# ---- 1. Node runtime -------------------------------------------------------
NODE_BIN=""
NODE_IS_ELECTRON=0

if command -v node >/dev/null 2>&1; then
  NODE_BIN="$(command -v node)"
else
  # OpenWork desktop is Electron: it runs arbitrary JS with ELECTRON_RUN_AS_NODE=1.
  while IFS= read -r -d '' bin; do
    if ELECTRON_RUN_AS_NODE=1 "$bin" -e "process.stdout.write('node-ok')" 2>/dev/null | grep -q node-ok; then
      NODE_BIN="$bin"
      NODE_IS_ELECTRON=1
      break
    fi
  done < <(find /usr/lib /opt "$HOME/.local" /usr/local -maxdepth 4 \( -iname 'openwork' -o -iname 'openwork-desktop' \) -type f -print0 2>/dev/null)
fi

if [ -z "$NODE_BIN" ]; then
  gui_error "No Node.js runtime found. Install Node.js 20+ (e.g. from your package manager or nodejs.org), or make sure the OpenWork desktop app is installed."
fi

run_node() {
  if [ "$NODE_IS_ELECTRON" = "1" ]; then
    ELECTRON_RUN_AS_NODE=1 "$NODE_BIN" "$@"
  else
    "$NODE_BIN" "$@"
  fi
}

log "node runtime: $NODE_BIN (electron=$NODE_IS_ELECTRON)"

# ---- 2. One-time room provisioning ----------------------------------------
if [ -f "$SCRIPT_DIR/room-provision.json" ]; then
  if run_node "$SCRIPT_DIR/provision.js" "$SCRIPT_DIR/room-provision.json" "$DATA_DIR" >> "$LAUNCH_LOG" 2>&1; then
    log "room provisioning done"
  else
    gui_error "Provisioning failed - see $LAUNCH_LOG"
  fi
fi

# ---- 3. OpenWork data dir (engine-instances.json / tokens.json) ------------
if [ -z "${OPENWORK_DIR:-}" ]; then
  for d in "$HOME/.config/OpenWork" "$HOME/.config/openwork" "$HOME/.openwork"; do
    if [ -f "$d/engine-instances.json" ]; then
      export OPENWORK_DIR="$d"
      break
    fi
  done
fi
if [ -n "${OPENWORK_DIR:-}" ]; then
  log "OPENWORK_DIR=$OPENWORK_DIR"
else
  log "OPENWORK_DIR not found - bridge will fall back to its own candidate list"
fi

# ---- 4. Start the bridge (skip when already healthy) -----------------------
bridge_healthy() {
  # Use the resolved Node runtime instead of curl: it is guaranteed to exist.
  run_node -e "fetch('http://127.0.0.1:8788/health',{signal:AbortSignal.timeout(2000)}).then(r=>r.json()).then(b=>process.exit(b&&b.ok===true&&typeof b.opencodeVersion==='string'?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1
}

if bridge_healthy; then
  log "bridge already running"
else
  # nohup is an external command and cannot invoke the run_node shell function.
  if [ "$NODE_IS_ELECTRON" = "1" ]; then
    nohup env ELECTRON_RUN_AS_NODE=1 "$NODE_BIN" "$BRIDGE_ENTRY" >> "$DATA_DIR/bridge-stdout.log" 2>&1 &
  else
    nohup "$NODE_BIN" "$BRIDGE_ENTRY" >> "$DATA_DIR/bridge-stdout.log" 2>&1 &
  fi
  disown
  log "bridge started (pid $!)"
  # Wait up to 90 s for /health (first run downloads cloudflared, ~50 MB).
  ok=""
  for _ in $(seq 1 90); do
    if bridge_healthy; then ok=1; break; fi
    sleep 1
  done
  if [ -z "$ok" ]; then
    gui_error "The bridge did not become healthy within 90 seconds. Check $DATA_DIR/bridge-stdout.log and $LAUNCH_LOG."
  fi
fi

# ---- 5. Pairing window ----------------------------------------------------
PAIRING_HTML="$(run_node "$SCRIPT_DIR/show-pairing.js" 2>> "$LAUNCH_LOG")" || {
  gui_error "Could not read the pairing code - see $LAUNCH_LOG"
}
if [ -z "$PAIRING_HTML" ]; then
  gui_error "Could not read the pairing code - see $LAUNCH_LOG"
fi
xdg-open "$PAIRING_HTML" >/dev/null 2>&1 || true
log "pairing window: $PAIRING_HTML"
