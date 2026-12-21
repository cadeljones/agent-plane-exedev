# Agent Plane exe.dev surface

External, sandbox-only JSON-RPC plugin targeting `speedshop/agent-plane` at
`aaa4052f404eef5853a0f2f35e23f0b2d1f866ea`. No upstream patches. This is a
single-operator test integration, **not** an Agent Plane runtime or harness.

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
| `capabilities` | Advertises exactly the six mandatory operations, no optional operations |
| `create` | `sandbox_id`, optional `identity`, `runtime: exedev`, `resources: {cpus:1, memory_mib:2048}`. Persists random VM name and marker before requesting a standalone VM. Checks inventory and SSH readiness. |
| `state` | Confirms mapped VM via `ls`; running, stopped (paused) or missing. Errors are not treated as absence. |
| `exec_bounded` | `command` argv, `timeout_ms` 1–8000, `max_output_bytes` 1–65536 across stdout/stderr. Guest deadline and process-group cleanup; not an enforcement mechanism for hostile code. |
| `read_file` / `write_file` | Relative `path` and UTF-8 `content`, rooted in `workspace` under the guest login directory. No symlinks, hard links or traversal. Read cap 64 KiB; upstream request limit 32 KiB including JSON. |
| `terminate` | Checks name, tag, marker and creation timestamp when available. Removes only a matched VM and checks absence. Safe to repeat. |

Uses the default exeuntu image with Python 3, `--egress=integrations` and
`--tag=agent-plane-worker`. This policy still allows metadata and attached
integrations. Use a dedicated tag and trusted test commands only. No optional
features are advertised: VM pause alone does not implement Agent Plane's
credential rotation, and copying a disk is not a project snapshot.

## Offline validation

Node 24.12+, Python 3, Linux. From this directory:

```sh
npm ci --ignore-scripts
npm test
node test/upstream.mjs
```

The third command needs Docker and the stock provisioner image:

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

## One live test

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
ssh exe.dev ssh-key generate-api-key --json --label=ap-exedev-test --tag=agent-plane-worker --cmds=new,ls,ssh,rm --exp=24h | ssh agent-plane.exe.xyz 'cd ~/agent-plane-exedev && bin/node install-token.mjs'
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

The provider keeps one reservation in `$XDG_STATE_HOME/ap-exedev` (default
`~/.local/state/ap-exedev`). It attempts cleanup every 30 seconds after a
10-minute wall-clock lifetime, including after service restart. This is
best effort, not an exe.dev billing cap. If interrupted, leave the service
running until the reservation clears and independently check `ssh exe.dev ls`
from the operator machine. Review any remaining tagged VM before manual removal.
Stop the service after confirming cleanup. No auto-start is required for this
one-off test. Never put a real exe.dev token in a surface descriptor or the repo.
