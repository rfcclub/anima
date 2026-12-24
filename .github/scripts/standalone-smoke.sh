#!/usr/bin/env bash
set -euo pipefail
owned=$(mktemp -d "${TMPDIR:-/tmp}/anima-standalone.XXXXXXXX")
readonly owned
server_pid=''
identity_pid=''
cleanup() {
  if [[ -n "$server_pid" ]]; then kill "$server_pid" 2>/dev/null || true; wait "$server_pid" 2>/dev/null || true; fi
  if [[ -n "$identity_pid" ]]; then kill "$identity_pid" 2>/dev/null || true; wait "$identity_pid" 2>/dev/null || true; fi
  # The test owns only this mktemp directory. Other deletion requires human confirmation.
  [[ "$owned" == */anima-standalone.* && -d "$owned" && ! -L "$owned" ]] && rm -rf -- "$owned"
}
trap cleanup EXIT
mkdir -p "$owned/rooms" "$owned/state" "$owned/tmp"
export HOME="$owned" TMPDIR="$owned/tmp" ANIMA_HOME="$owned/anima" ANIMA_ROOMS_DIR="$owned/rooms" ANIMA_STATE_DIR="$owned/state" ANIMA_UI_STATE_DIR="$owned/ui"
export ANIMA_MESH_PRESENCE=off ANIMA_ACTIVATION_MODE=off ANIMA_SHARED_CONVERSATIONS=0 ANIMA_COST_DB=:memory: PORT=13700 IDENTITY_RUNTIME_PORT=13549 IDENTITY_RUNTIME_HOST=127.0.0.1
bun src/server.ts > "$owned/server.log" 2>&1 &
server_pid=$!
IDENTITY_RUNTIME_MESH_URL=http://127.0.0.1:1 IDENTITY_RUNTIME_MESH_KEY_FILE="$owned/missing-key" IDENTITY_RUNTIME_MESH_KID=fixture \
  bun packages/identity-runtime/src/main.ts > "$owned/identity.log" 2>&1 &
identity_pid=$!
for ((i=0;i<60;i++)); do
  if curl -fsS http://127.0.0.1:13700/api/health >/dev/null 2>&1 && grep -q 'identity-runtime listening' "$owned/identity.log"; then
    grep -q "identity-runtime mesh enrollment unavailable" "$owned/identity.log"
    bun -e 'import {runMeshTool} from "./src/mesh-a2a/agent-tools"; if (!(await runMeshTool("mesh_agents", {}, "example")).includes("mesh unavailable")) process.exit(1)'
    response=$(curl -sS -w '\n%{http_code}' -X POST -H 'Content-Type: application/json' -d '{}' http://127.0.0.1:13700/api/mesh/notify)
    [[ "$response" == *'mesh unavailable'* && "$response" == *$'\n503' ]]
    echo 'Standalone startup and unavailable Mesh tool passed'
    exit 0
  fi
  if ! kill -0 "$server_pid" 2>/dev/null || ! kill -0 "$identity_pid" 2>/dev/null; then break; fi
  sleep 1
done
cat "$owned/server.log" "$owned/identity.log"
exit 1
