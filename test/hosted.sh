#!/bin/bash
# Disposable Linux test host only. Never mount a real broker's keys here.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
[[ ${AP_EXE_LIVE:-} == 1 && ${1:-} =~ ^(stack|hosted)$ ]]
: "${AP_HOST_TEMPLATE:?Paused template manifest}" "${AP_TEST_CREDENTIAL:?Path to exe.dev token}"
: "${AP_CHECKOUT:?Disposable patched Agent Plane checkout}" "${AP_TEST_IMAGE:?Ruby image with all three bundles}"
: "${AP_TOOLS:?Directory with Linux ap and ap-catalog executables}"
exec 9>"$XDG_RUNTIME_DIR/ap-live.lock"
flock -n 9 || { echo "Run one paid stack fixture at a time" >&2; exit 1; }
export RUNTIME_DIRECTORY=$(mktemp -d "$XDG_RUNTIME_DIR"/ap-live.XXXXXX)
export STATE_DIRECTORY=$(mktemp -d "$XDG_RUNTIME_DIR"/ap-workers.XXXXXX)
export CREDENTIALS_DIRECTORY=$STATE_DIRECTORY
ln -s "$(realpath "$AP_TEST_CREDENTIAL")" "$STATE_DIRECTORY/exe-token"
export AP_HOST_KEYS=$RUNTIME_DIRECTORY AP_HOST_SOCKET=$RUNTIME_DIRECTORY/host.sock
export AP_MODEL_SOCKET=$RUNTIME_DIRECTORY/model.sock AP_DISPATCHER_SOCKET=$RUNTIME_DIRECTORY/dispatcher.sock
export AP_MCP_SOCKET=$RUNTIME_DIRECTORY/mcp.sock
export AP_GITHUB_REPOSITORIES=cadeljones/agent-plane-exedev AP_CONTROL_ORIGIN=http://127.0.0.1:${AP_TEST_PORT:-39222}
node server.mjs &
provider=$!
(until [[ -s $RUNTIME_DIRECTORY/lease.pub ]]; do sleep .1; done; exec node runtime-host.mjs) &
runtime=$!
cleanup() {
  local failed=0
  for slot in "$STATE_DIRECTORY"/*.json; do
    [[ -f $slot ]] || continue
    node --input-type=module - "$slot" <<'JS' || failed=1
import {readFileSync} from "node:fs";
import {createConnection} from "node:net";
const {id,name}=JSON.parse(readFileSync(process.argv[2]));
if (!name) process.exit(0);
const c=createConnection(process.env.RUNTIME_DIRECTORY+"/provider.sock");
c.setTimeout(60000,()=>c.destroy(Error("Cleanup timeout")));
c.write(JSON.stringify({jsonrpc:"2.0",id:1,method:"surface.terminate",
  params:{operation:"terminate",surface_id:"exedev",sandbox_id:id}})+"\n");
let reply="";
for await (const chunk of c) reply+=chunk;
if(JSON.parse(reply).result?.state!=="missing") throw Error("Inspect "+name);
JS
  done
  kill "$provider" "$runtime" 2>/dev/null || true
  wait "$provider" "$runtime" 2>/dev/null || true
  rm -rf "$RUNTIME_DIRECTORY"
  rm -f "$STATE_DIRECTORY/exe-token"
  if ((failed)); then echo "Inspect retained state: $STATE_DIRECTORY" >&2; exit 1; fi
  rm -rf "$STATE_DIRECTORY"
}
trap cleanup EXIT
for i in {1..100}; do [[ -S $RUNTIME_DIRECTORY/provider.sock ]] && break; sleep .1; done
[[ -S $RUNTIME_DIRECTORY/provider.sock ]]
args=(-w /repo "$AP_TEST_IMAGE" ruby /native/test/stack.rb)
if [[ $1 == hosted ]]; then
  args=(-w /repo/apps/provisioner -e RAILS_ENV=test -e PROVISIONER_DATA_DIR=/tmp
    -e PROVISIONER_PUBLIC_URL="$AP_CONTROL_ORIGIN" -e AP_LOCAL_INFERENCE -e AP_TEST_HARNESS
    "$AP_TEST_IMAGE" sh -ec 'bin/rails db:migrate >/dev/null && bundle exec ruby -Itest /native/test/hosted.rb')
fi
docker run --rm --network host -u "$(id -u):$(id -g)" -e AP_EXE_LIVE=1 \
  -v "$AP_CHECKOUT:/repo" -v "$PWD:/native:ro" -v "$AP_TOOLS:/tools:ro" \
  -v "$RUNTIME_DIRECTORY:/run/ap-native" "${args[@]}"
