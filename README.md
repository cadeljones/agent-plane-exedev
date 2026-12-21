# Agent Plane exe.dev surface

This experimental compute provider runs Agent Plane harnesses and workspaces
on separate disposable [exe.dev](https://exe.dev) VMs. The control plane stays
online, and the first workspace tool can start a second VM on demand.

The JSON-RPC plugin supports explicit compute operations on stock Agent Plane
at `aaa4052`. Signed workloads use the external driver proposed in
[speedshop/agent-plane#387](https://github.com/speedshop/agent-plane/pull/387)
and the pinned [remote bridge](https://github.com/cadeljones/agent-plane-remote-bridge).

The [live integration probe](test/elastic.mjs) passed with Pi, Codex and Claude
Code using the same driver. It exercised real inference, remote tool calls,
session file persistence, workspace suspend/wake and cleanup with an isolated
issuer and inference relay. This is a single-operator Linux setup.

## How it works

`plugin` is the executable Agent Plane probes, verifies by SHA-256 and launches
with a cleared environment per request. It accepts surface ID `exedev`. Its
only backend connection is `/run/ap-exedev/provider.sock`. `server.mjs` is the
private operator-side service; `provider.mjs` uses the official `@exedev/sdk`.
Only this service receives the exe.dev management token via systemd credentials.
The socket is a capability to use this fleet. Only mount it into the trusted
test provisioner, never into a worker or an untrusted/shared provisioner.
Broker-sealed credentials are explicitly refused, not interpreted or ignored.
The caller of the explicit operation endpoint must be trusted. An identity
string pins a creation retry; it is **not** a signed execution grant.

| RPC (`surface.` prefix) | Behavior |
| --- | --- |
| `capabilities` | Six mandatory operations plus the six optional operations below |
| `create` | `sandbox_id`, optional `identity`, `runtime: exedev`, `resources: {cpus:1, memory_mib:2048}`. Persists random VM name and marker before requesting a standalone VM. Checks inventory and SSH readiness. |
| `state` | Confirms mapped VM via `ls`; running, stopped (paused) or missing. Errors are not treated as absence. |
| `exec_bounded` | `command` argv, `timeout_ms` 1–8000, `max_output_bytes` 1–65536 across stdout/stderr. Guest deadline and process-group cleanup; not an enforcement mechanism for hostile code. |
| `read_file` / `write_file` | Relative `path` and UTF-8 `content`, rooted in `workspace` under the guest login directory. No symlinks, hard links or traversal. Read cap 64 KiB; upstream request limit 32 KiB including JSON. |
| `terminate` | Checks name, tag, marker and creation timestamp when available. Removes only a matched VM and checks absence. Safe to repeat. |
| `suspend` / `wake` | Pause, confirm stopped, require a new identity on wake. The signed runtime invalidates the old placement. |
| `snapshot` | Freeze a build VM; clone only into the same project scope via `create.snapshot_id`. Signed jobs include source and setup in the scope. |
| `place_harness` | Launch the trusted guest worker under the lease and memory limits on a dedicated clone. |
| `egress_policy` | Workspace `mode: none` only, using a loopback-only network namespace. No custom host allowlists. |
| `prepare_image` | Verify a staged OCI index by SHA-256 and resolve Linux/amd64 in an operator mirror. Stage `images/<hex>/{index.json,repository}` in the state directory. Custom image boot has only fixture coverage. |

Uses the default exeuntu image with Python 3, `--egress=integrations` and
`--tag=agent-plane-worker`. This policy still allows metadata and attached
integrations. Use a dedicated tag. Signed workspace commands run as `nobody`
in a separate network namespace under the granted memory limit. The runtime
owns the authenticated mTLS preview tunnel. The driver serves one bounded
HTTP request per connection (24 KB request, 45 KB response, no upgrades).
`preview_tunnel` is not a standalone public plugin RPC.

On the private driver socket only, signed setup, resume and command execution
use the remaining worker lease (at most one hour). Workspace tools get at
most 600 seconds within that lease. The provider checks inventory during
long tools and cancels queued and active work on suspension or termination.
The guest drains both streams independently, retaining 256 KiB plus up to
four bytes per stream so the runtime can mark truncation at a UTF-8 boundary.
Noisy setup and resume hooks still have to exit successfully. Large scripts
and tool inputs are staged in chunks under the guest login directory.

## Offline validation

Node 24.12+, Python 3, Linux. From this directory:

```sh
npm ci --ignore-scripts
npm test
AP_LONG_TEST=1 npm test  # optional: run the silent tool for 121 seconds
node test/upstream.mjs
```

The last command needs Docker and the stock provisioner image:

```sh
docker build -t local/ap-provisioner:aaa4052 /path/to/agent-plane/apps/provisioner
```

The test launches a network-disabled, disposable provisioner container with
an empty database, a temporary signing key and exactly one configured surface.
It uses the upstream Rails request stack, placement engine, plugin digest
check, JSON-RPC driver and executable. The SDK calls an in-memory exe.dev HTTP
fixture. Only the fixed test commands run locally, in a temporary workspace.
No production database, credentials or runtime socket is mounted.

Observed on the `agent-plane` VM with this revision:

* Placement selects `exedev`; explicit `/v1/surfaces/exedev/operations/...`
  requests complete the six-operation lifecycle, including repeated termination.
* With the same surface available and no runtime socket, validly signed
  provisioner requests for `/v1/sandboxes` and `/v1/harnesses` both return
  `502 runtime_unavailable`. No further calls reach the plugin. The harness
  probe uses a synthetic sealed field accepted by the provisioner, not a
  runnable agent identity. These are controller-level probes, not CLI sessions.
* `SurfacesController#operate` invokes `ComputeSurfaceAdapter`; the signed
  placement controllers instead call `RuntimeClient` via the runtime socket.
  See `apps/provisioner/app/{controllers,services}` upstream. Adding a broker
  record with `ap surface add` is distinct from configuring the provisioner
  registry. The test uses `PROVISIONER_COMPUTE_SURFACES` and a read-only plugin
  mount; it does not enroll a production surface.

## Stock provisioner test and controller setup

**Verified 2026-12-21** against exe.dev with the stock `aaa4052` provisioner
in a disposable container. The guest hostname matched the new standalone VM
`ap-c9256b31eca666b3bfdf`. All six explicit operations passed, including the
file round trip, timeout, truncation and repeated termination. A separate
SDK inventory request found zero tagged workers and no remaining test VM.
The local reservation was cleared. Both signed launch probes still returned
`502 runtime_unavailable`; no model or AI session was used.

On `agent-plane` the repo is `~/agent-plane-exedev`, with Node available at
`bin/node`. Install the included systemd user unit and reload user systemd.
From an authenticated **client** terminal, send a fresh dedicated token over
SSH (the installer checks inventory access and refuses to overwrite a file):

```sh
ssh exe.dev ssh-key generate-api-key --json --label=agent-plane-orchestrator --cmds=new,ls,ssh,rm,pause,resume,cp,resize,restart,stat,tag,egress,whoami --exp=never | ssh "${CONTROLLER:?Set CONTROLLER to your own SSH destination}" 'cd ~/agent-plane-exedev && bin/node install-token.mjs'
```

Then on the controller:

```sh
cd ~/agent-plane-exedev
systemctl --user start exedev-provider.service
bin/node test/upstream.mjs --live
```

This explicit flag spends money. Only use a fresh tag with zero workers.
It runs the same isolated provisioner probe against the real API, additionally
checking hostname, and attempts removal even after failures. The upstream
driver timeout is 15 seconds. On a slow create, **do not issue a new create**:
inspect the reservation and tagged inventory. A lost response can still
produce a VM. Retry only the same sandbox ID or reconcile before continuing.

The provider keeps reservations in `~/.local/state/ap-exedev-workers`.
The unit allows two workers and up to two additional slots for snapshots.
Cleanup runs every 30 seconds and on startup. Unsigned requests default to
ten minutes, signed jobs follow grant expiration, suspended disks and
snapshots expire after one hour. Retained disks may incur charges. This is
best effort, not an exe.dev billing cap. If interrupted, leave the service
running until the reservation clears and independently check `ssh exe.dev ls`
from the operator machine. Review any remaining tagged VM before manual removal.
Never put a real exe.dev token in a surface descriptor or the repo.

### Portable guest installation (experimental)

Run `npm ci --ignore-scripts` here, then build the overlay with
`node_modules/.bin/ap-guest-bundle /path/to/agent-plane /path/to/bundle.tgz`.
The bridge is a versioned npm archive under `vendor/` with integrity checked
by the lockfile. To upgrade, run `npm pack` in the independent bridge repo
after bumping its version, copy the new archive here and install it with
`npm install --ignore-scripts ./vendor/NEW_ARCHIVE.tgz`. With the fleet
idle, run `bin/node build-seed.mjs build STATE /path/to/bundle.tgz`, where
STATE is the absolute provider state directory. The build creates a paid VM
with package download access. It must finish and seal the base with restricted
egress before any launches. Only the controller holds the management token.
The paused base disk remains billable until explicitly removed with
`bin/node build-seed.mjs remove STATE` after draining workers. On interruption
check the printed seed name against inventory before retrying.

The seed pin is local to STATE; two installations must not share a fleet
tag or an active seed. Set `AP_WORKER_TAG` identically for the builder, service
and probe. On a test installation create `isolated-provider` next to the
driver to require `provider.sock` there, without fallback to the normal socket.
The integration probe uses its own issuer and inference relay, not the
appliance broker or subscription credentials. Run from this directory with
`AP_RUNTIME=/absolute/ap-runtime AP_SEED=STATE/harness-seed.json bin/node test/elastic.mjs --live HARNESS`.

### Signed runtime integration on the controller

1. Check out the patched tree at `~/agent-plane`. Build with
   `cargo build --locked -p ap-runtime -j2 --config profile.dev.debug=0`.
   Install both user units, with Node 24 at `~/agent-plane-exedev/bin/node`.
   Order `agent-plane-daemon` after `ap-runtime` and restart the daemon after
   socket recreation (individual sockets are bind mounted).
2. In the private `~/ap-runtime/runtime.json`, set `surface_driver` to the
   absolute `driver` path, omit `smolvm`, and use the dispatcher's
   `http://127.0.0.1:4040` as `broker_url`. Use the broker verification key,
   matching runtime host ID, harness host key and provisioner bearer token.
   Link `gateway.sock` to the model gateway socket. Bind `runtime.sock` into
   the provisioner. The signed path invokes the driver directly; it does
   not use the explicit operation placement registry.
3. Configure the provisioner like `test/upstream.mjs` with a read-only plugin
   mount and matching SHA-256, the provider socket, and workloads `sandbox`
   and `harness`. Recompute the pin on plugin changes. Use the patched broker
   controller and `BROKER_ARCHIVE_REVOKED_WORKSPACES=1` to delete suspended
   session disks on revocation. Configure `BROKER_HOST_KEY_FILE`,
   `BROKER_PI_MODEL=gpt-4.1-mini`, `DISPATCHER_PANE_SOCKET=/tmp/panes.sock`
   and `DISPATCHER_HARNESS_BRIDGE_CMD=/app/bin/ap-pane-bridge`.
4. Commit the harness template and compatible model route in the catalog, then pin the revision in
   `client.json`. The live route uses `https://llm.int.exe.xyz/v1/chat/completions`.
   Put trusted `git archive --format=tar.gz` bundles (maximum 2 MiB) in
   `~/ap-runtime/sources/OWNER/REPO.tar.gz`, or `scratch.tar.gz`. These
   are staged revisions; remote checkout and artifacts are not supported.
   The portable transport forwards the optional MCP socket only if the runtime
   supplies one. Provider code never selects a model, route, or credential.
5. For local previews configure `preview_origin=http://localhost:4084`,
   `preview_tunnel_addr=tcp://127.0.0.1:4085` and runtime `preview/` with
   `ca.pem`, `client.pem`, `client.key`. The gateway certificate must cover
   `preview.internal` and its trusted client must match the runtime.

Run paid probes sequentially with no unrelated workers:

```sh
bin/node test/snapshot.mjs --live
# Use the portable integration probe above with explicit runtime and seed.
python3 test/cli.py --live
```

The last probe uses the installed CLI. `test/preview.py PREVIEW_ID` expects
a local preview serving `preview-ok` at `/check.txt`. Revoke it after testing.
