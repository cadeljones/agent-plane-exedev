# Native exe.dev compute surface

## Quick start

Use a dedicated Linux account with systemd user services, Git, tar, Node
24.12+ and npm. Stock exeuntu may need Node installed first. Run the
installer with the Node executable on your shell PATH; it pins that path
in the user unit. No management token goes into the provisioner.

```sh
git clone https://github.com/cadeljones/agent-plane-exedev.git ~/exedev-native
cd ~/exedev-native
./install.sh < /path/to/private-exe-token
node admin.mjs doctor
node admin.mjs inventory
```

Mount `$XDG_RUNTIME_DIR/ap-native` read-only at `/run/ap-native` for the
provisioner. Match its numeric UID with the provider's (the upstream Docker
image defaults to 10001; set `--user` and make its storage writable by that
UID if different). Keep the service running after logout using systemd
lingering. Enroll using a **provisioner broker token**, not the exe.dev key:

```sh
PROVISIONER_URL=http://127.0.0.1:39010 node admin.mjs enroll < /path/to/provisioner-broker-token
```

Use the actual loopback address or HTTPS URL. `node admin.mjs descriptor`
prints the stock registration without making a request. Both commands accept
`--snapshots`, `--images`, `--previews`, `--harnesses` and `--offline` (omit HTTPS egress). The default
is sandbox-only, without signed snapshots. `node admin.mjs retire snap-…`
permanently removes a retained disk; only retire snapshots no longer in use.

## Repository checkout

Add `AP_GITHUB_REPOSITORIES=owner/repo,another/project` to
`~/.config/ap-exedev/native.env` and restart `exedev-native.service`.
Only allow repositories trusted by **all callers of this socket**. For
private repos install a read-only token at
`$STATE_DIRECTORY/github/owner/repo.token` with mode 0600. For local sources
instead maintain `$STATE_DIRECTORY/remotes/owner/repo.git` as a Git mirror.
The state directory defaults to `~/.local/state/ap-native-workers`.

The provider fetches one requested branch, tag, PR ref or commit (default
HEAD), and transfers a shallow Git checkout without the controller's remote,
hooks or credentials. Compressed transfer limit: 32 MiB. Submodules, LFS
hydration and pushing are not automatic. Static archives work only without
a requested ref. With `AP_SCRATCH_DIR` set to the provisioner's trusted
scratch Git directory, explicit `refs/scratch/...` checkouts require the
caller to supply the authorized `session_id`. Use a provisioner that forwards
the session binding for surfaces advertising `workspace_hooks`.

For same-session children, `create` accepts `scratch_from` (a running
parent sandbox ID). The provider transfers a fresh working-tree snapshot
including unpublished edits, applying `.gitignore` and excluding workspace
identity files and Git history. This is a file handoff, not a disk clone.
`resume_from` instead clones a suspended workspace disk into a new lease.
Both require matching session, project, compartment, runtime and repository
and a still-valid parent lease. The parent remains independent and still
counts against worker capacity. Neither field can be combined with `image_id`
or `snapshot_id`. Automatic handoff requires provisioner support.

## Scoped checkout and return

`checkout.py` is an operator client for **one-shot shell jobs** on a
single-user native appliance. It uses Agent Plane's scratch upload and
`create_sandbox` / `wait_sandbox` / `read_sandbox_artifact` APIs. It does
not intercept interactive `ap pi` sessions or automatically sync on `ap end`.

### Appliance setup

Use the same plugin revision on both machines, Python 3.10+, Git and operator
SSH access. The host helper lives at `~/exedev-native/checkout_host.py`.
It requires a declared catalog repository, the local dispatcher (4040),
broker (4060), MCP gateway (4082), and a provisioner with scratch Git,
workspace hooks, binary reads and plugin artifact capture. The single-user
controller holds dispatcher authority and issues a scoped sandbox MCP token
for the job. Do not expose this script as a remote API or grant untrusted
users SSH access. This is for an operator-controlled, offline, one-CPU,
2 GiB exe.dev surface, not multi-tenant policy delegation.

With the appliance running and idle, on the controller:

```sh
cd ~/exedev-native
node admin.mjs inventory
python3 -B configure_checkout.py /absolute/path/to/active/bundle
systemctl --user restart exedev-native agent-plane-daemon
```

The setup command expects the daemon's installed `services.json` to match the
bundle. It points `AP_SCRATCH_DIR` at `data-provisioner/scratch_git`, pairs
the provisioner's capability verification secret with the broker's, and,
if needed, registers the MCP gateway service identity with audience `broker`.
It updates both copies of the service manifest and saves the prior manifest
as `services.before-checkout.json` inside the private bundle. Keep manifests,
environment files and backups private. Recheck after appliance upgrades.

### Run from the local Git root

```sh
python3 ~/exedev-native/checkout.py --host controller.example \
  -i ~/.ssh/agent-plane --repo owner/project \
  --scope sites/example --scope shared/styles.css \
  --artifact sites/example/index.html --out ../review-001 \
  'sed -i "s/Old headline/New headline/" sites/example/index.html; grep -q "New headline" sites/example/index.html'
git apply --check ../review-001/changes.patch
```

Use literal, repository-relative paths. The snapshot contains tracked and
non-ignored untracked regular files in scope, with local edits but no history,
remotes or operator Git credentials. Common secrets such as `.env*` and private
key files are excluded; review the scope for other sensitive data. Symlinks
and submodules are unsupported. All scopes are writable. A fresh `--out`
directory outside the checkout holds the receipt, requested artifacts and
patch. The worker runs `sh -ec` offline. Include dependencies explicitly.

- Default: produce `changes.patch` for review. `untrusted.patch` is the raw
  artifact, preserved for diagnosis even on validation failure. Do not apply
  that raw file. Artifacts are untrusted data, not commands.
- `--apply`: apply validated changes to the working tree, leaving the index
  alone. A concurrent change to a touched path stops the return.
- `--branch review/name`: create a new local branch from HEAD without switching
  branches. Touched paths must match HEAD at dispatch. Add `--push` to publish
  a **new** branch to the local checkout's `origin` with local Git credentials.
  An existing remote branch is never updated. `--repo` selects the appliance
  project, not the push destination.

The runner verifies the scratch commit, captures a binary Git diff plus
explicit artifacts before teardown, checks artifact digests and validates
patch paths against the original scope. It revokes the session on exit.
Default limits: 32 MiB compressed snapshot, 10 MiB per artifact (including
the patch), 50 MiB total and a 300-second MCP lease. A missing or oversized
artifact fails the return. Use a client subdirectory for large monorepos.

## Manual installation and verification

Tested with Agent Plane `ad88255`. The provisioner sends v1 JSON-RPC directly
to a private Unix socket. Only the service receives the exe.dev management
credential. The executable `plugin` is a thin stdio client for `ap surface verify`.

Use Linux with systemd and Node 24.12+ on the provider host. Tests also
require Python 3.10+. Install the
checkout at `~/exedev-native` for the example service. Use a dedicated user
and fresh state directory. `npm test` uses a simulated SDK.

```sh
npm ci
npm test
node install-token.mjs < /path/to/private-token
install -Dm644 exedev-provider.service ~/.config/systemd/user/exedev-native.service
systemctl --user daemon-reload
systemctl --user enable --now exedev-native.service
```

Mount `$XDG_RUNTIME_DIR/ap-native` read-only at `/run/ap-native` inside
the provisioner, matching the provider UID (directory 0700, socket 0600).
The socket grants compute access. Register the descriptor with the provisioner's
authenticated `POST /v1/surfaces`. The provisioner does not need Node.
On stock `ad88255`, generate a descriptor without signed snapshot support:

```sh
jq '.operations -= ["snapshot"]' surface.json > /tmp/exedev-stock.json
```
By default leave broker surface credentials unset. The provider rejects
sealed requests unless the optional verifier below is configured.

Run the CLI checks where Node and `/run/ap-native/provider.sock` are available.
The first needs a running service; the second creates a billable VM.

```sh
ap surface verify "$PWD/plugin" --surface-id exedev --json
ap surface verify "$PWD/plugin" --surface-id exedev --live --json
```

Sandbox operations: create, state, exec_bounded, read_file, write_file,
terminate, suspend, wake and snapshot. Suspension preserves the disk until lease expiry.
Suspend clears the workspace identity files and revokes the previous identity.
Wake takes a fresh identity and cannot extend the original lease. For the
CLI verifier's sandbox-ID placeholder the provider generates a fresh identity
locally. The private socket authorizes operations; identity is not a bearer token.
Stage trusted archives without a leading directory under
`$STATE_DIRECTORY/sources/OWNER/REPO.tar.gz`. The guest requires Python 3,
sudo, iproute2, runuser and tar. Workloads start offline. Harness placement
and preview tunnels are opt-in.

Text reads and writes support up to 512 KiB within the 1 MiB JSON request
limit. For binary artifacts use `read_file` with `encoding: "base64"` and
`offset: 0`; advance by the decoded `bytes` count until `eof` is true.
Each response contains up to 512 KiB of file data. The descriptor signals
`binary_reads`, `workspace_hooks` and `service_command` for provisioners
that support automated preparation and artifact capture.

`exec_bounded` with `progress: true` exposes a live copy of bounded output
through `state` with `include_log: true` while the command runs. Save the
final receipt for completed commands. `git_identity` accepts author and
optional committer objects (name and email only) for Git subprocesses.
For long `ap run` commands, enroll with `--async-commands` on a provisioner
that implements `metadata.async_commands`. The initial POST then returns
a running receipt and the CLI polls for completion. Synchronous provisioners
can exceed the stock dispatcher's 25-second launch deadline.

## Signed harness hosting

Requires a compatible control plane. At Agent Plane `7dd95d0`, the stock
provisioner does not forward the signed grant or workspace binding and
its remote pane wire format differs from the CLI. Keep sandbox-only
enrollment there. A compatible provisioner must send `harness_grant` on
`place_harness`, the signed workspace `token_sha256` as `workspace_binding`
on create, authenticate pane signatures and serve `{offset,data,closed}`
frames. Use the broker runtime ID `exedev`. Configure `PROVISIONER_PUBLIC_URL`
to match `AP_CONTROL_ORIGIN` exactly. Use HTTPS or host loopback.

Build the Linux amd64 `ap-harness-guest` binary from a trusted Agent Plane
checkout (`cargo build --release --locked -p ap-harness-guest`). Use a
libc compatible with the launcher images. The next command creates a
billable builder, runs the upstream Dockerfiles, records immutable local
image IDs and pauses the VM. The paused disk remains billable.

```sh
node prepare-host.mjs ~/agent-plane ~/agent-plane/target/release/ap-harness-guest \
  ~/.config/ap-exedev/template.json --build
```

Example `~/.config/ap-exedev/native.env` (replace UID and paths):

```ini
AP_HOST_SOCKET=/run/user/1000/ap-host/runtime.sock
AP_HOST_TEMPLATE=/home/exedev/.config/ap-exedev/template.json
AP_CONTROL_ORIGIN=http://127.0.0.1:39222
AP_MAX_WORKERS=4
AP_SESSION_DAYS=7
```

The trusted runtime reads `lease.pub` (broker Ed25519 public key, PEM)
and `host.key` (broker harness host key, 64 hex characters) from
`AP_HOST_KEYS`. Keep these outside VM images and provider state. Example
`~/.config/ap-exedev/runtime.env`:

```ini
AP_HOST_KEYS=/path/to/private/host-keys
AP_MODEL_SOCKET=/path/to/model-gateway.sock
AP_DISPATCHER_SOCKET=/path/to/dispatcher.sock
AP_MCP_SOCKET=/path/to/mcp-gateway.sock
```

Omit the last two only when not using on-demand workspaces or external
MCP respectively. `./install.sh` installs the runtime user service when
`runtime.env` exists. The two user units share a Unix trust boundary.
For privilege separation run `node runtime-host.mjs` under a separate
trusted account, set `AP_HOST_SOCKET` there and grant the provider access
only to that socket. `node admin.mjs doctor` checks template ownership,
paused state, runtime connectivity and gateway socket presence. Enroll
with `--harnesses` after checking a real model route.

Each harness uses one dedicated clone, separate from any tool workspace.
Guest launch modes: Pi RPC/TUI, Claude stream-json/TUI, Codex
RPC/stream-json/TUI. The `7dd95d0` broker accepts only RPC/TUI for Codex.
The agy image starts, but its first prompt requires vendor authentication
outside the signed gateway. Placement rejects it rather than reporting a
working session. The container uses only loopback and bridged sockets;
host OAuth mounts and direct provider Internet access are not provided.
Model and MCP authorization is added by the trusted runtime. Tool workspace
access requires matching session, scope and binding. A normal suspend saves
compressed `/data` under the private state directory (`sessions`, under
32 MiB per archive). Expired archives are pruned hourly. Abrupt host failure
can lose changes since the last save; orphan clones are reclaimed on restart.
Drain sessions before replacing the service or template. Retire an old
template with `node prepare-host.mjs --retire OLD_MANIFEST EXACT_VM_NAME`.

## Long-running services

Inside a sandbox run `ap-services start` to launch `.agents/services.yaml`,
`ap-services status` to inspect processes, or `ap-services stop` to disable
them. The same commands work via `exec_bounded` or MCP exec. Start accepts
an optional JSON array of additional declarations. Example:

```yaml
services:
  docs:
    command: python3 -m http.server 8080
    ready_cmd: curl -fsS http://127.0.0.1:8080/
```

Services share the workload's memory budget and loopback namespace. Logs
are in `/workspace/.ap-services/NAME.log`. The supervisor restores enabled
services after wake. It needs Python 3 with PyYAML for YAML files. Use no
secrets in declarations, which are stored on disk. Stock Agent Plane does
not automatically issue the start command for plugin services.

## Optional signed previews

Use `AP_PREVIEW_DIR` pointing at a private directory with the broker
Ed25519 public key (`lease.pub`), gateway CA (`ca.pem`) and pinned runtime
credentials (`client.pem`, `client.key`). Set `AP_PREVIEW_TUNNEL_ADDR` to
`unix:///absolute/socket` or `tcp://host:port`. The gateway must identify
as `preview.internal` and use host ID `exedev`. Restart and enroll with
`--previews`. The provider initiates the reverse mTLS connection and
relays authorized HTTP/2 streams into loopback in the workspace namespace.
There is no public worker port. Expired pulses, suspend and teardown close
the route. A disconnected route requires a new registration.

The `create` request must include `project`, `compartment`, `session_id`.
`preview_tunnel` requires `sandbox_id`, `port` and `preview_grant` (the
compact signed preview lease). The stock 7dd95d0 provisioner still sends
`POST /v1/previews` to its runtime. Normal automatic registration requires
the corresponding provisioner dispatch change. Tested directly with the
Agent Plane Go tunnel registry and a live guest HTTP server.

## Network access

`egress_policy` takes the broker's normalized network object. `none` keeps
the namespace offline. `allowlist` and `public` enable HTTPS CONNECT to
public IPv4 destinations on port 443 for proxy-aware commands. Hostnames
and `*.domain` rules apply to the CONNECT target, not encrypted traffic
inside a tunnel. DNS results are checked against private ranges and
`deny_cidrs` before dialing. Private grants are unsupported and rejected.
Direct connections, arbitrary ports and protocols such as SSH remain offline.

The VM host switches to exe.dev `all` egress while enabled. Workloads keep
their loopback-only namespace and get a per-command `HTTPS_PROXY`. Suspend
and snapshot sealing reset the VM to `integrations`; wake restores the
policy and clones start offline. Omit `egress_policy` from enrollment if
you need VM-wide integration-only egress or unrestricted TCP networking.

The minimum VM is 2 GiB. Smaller requests use a workload cgroup limit.
An empty MCP resource request defaults to 1 CPU and 512 MiB. VM billing
follows physical allocation. When `expires_at` is absent the service uses
a ten-minute TTL. At `4f27fb7` signed sandbox creation omits `repository`
and `expires_at`, and signed one-shot commands have an eight-second / 64 KiB
budget. Use MCP or direct plugin calls when the additional fields are needed.

## Optional OCI base images

Use an operator-approved OCI image index with one Linux/amd64 manifest.
The index may include other platforms. Mirror the selected manifest and its
layers to an exe.dev-readable repository **without changing the digest**.
exe.dev pulls by digest; this plugin does not upload local layers.
The guest must boot systemd and support the same tools as the default VM.

Set `AP_OCI_REPOSITORY=ghcr.io/boldsoftware/exeuntu` (or your own trusted
repository) in the service environment, restart, and add `prepare_image` to
the enrollment operations. Stage the exact index on the provider host:

```sh
hash=$(sha256sum index.json | cut -d' ' -f1)
install -Dm600 index.json "$STATE_DIRECTORY/images/$hash/index.json"
```

Call `prepare_image` with `image_digest: "sha256:<hash>"`. If supplied,
`oci_layout_path` must match that staged directory. The first call boots and
removes a billable test VM before returning `ready` and `image_id`. Use the
returned ID on `create` instead of `snapshot_id`. Readiness is cached by
repository and manifest digest. Remove the staged index to prevent new uses.
At `ad88255` this is a direct plugin operation; signed dispatch does not
select prepared images. With broker verification enabled, preparation also
requires a sealed grant with a matching sandbox ID and operation ID.

## Project snapshots

Supply the same nonempty `project`, `compartment` and matching `runtime` on
build `create`, `snapshot` and clone `create`. Use only clean builds: the
entire VM disk is retained, including files left behind by setup scripts.
Sealing pauses the build VM and revokes workload access via its sandbox ID.
Publish the returned `snapshot_id`, then terminate the build ID to acknowledge
publication. Unacknowledged candidates expire after one hour unless cloned.
If the acknowledgement fails, retry it before that deadline.

To restore, create a new sandbox with `snapshot_id` and the original scope.
It receives an independent disk instead of a fresh repository archive.
Terminate the **snapshot ID** to reclaim storage. Published disks can incur
charges until retired. `AP_MAX_SNAPSHOTS` defaults to two per provider,
separate from `AP_MAX_WORKERS`. Leave room for replacement builds.

Agent Plane `f20bf04` does not forward scope on signed creates. Use the
scoped provisioner changes for signed snapshot builds and restores. On stock
deployments omit `snapshot` from the registered operations until supported.

## Optional broker authorization

This mode uses a sealed credential as approval for a request. The provider
still uses its own exe.dev token for SDK calls. Enroll `exedev` (name and
provider) with a separate random authorization secret in the broker. Run
the verifier inside the trusted broker environment, with its database and
encryption key, from `apps/broker`:

```sh
AP_BROKER_VERIFY_SOCKET=/run/private/verify.sock bin/rails runner /path/to/broker/verify.rb
```

Use a private runtime directory and supervise the process. Expose only that
0600 socket to the provider under a matching UID. Set `AP_BROKER_VERIFY_SOCKET`
to its absolute provider-side path in `~/.config/ap-exedev/native.env` and
restart the service. Never copy the broker key to the provider.

`AP_REQUIRE_SEALED=create` (default with verifier) requires grants on create,
including clones. Other calls trust the private provisioner socket; any
supplied grant must verify. Use `all` only for clients issuing a fresh grant
per operation. Grants are single-use per provider state directory; retries
need a new grant. The verifier checks the active enrollment, credential
digest, deadline, operation, sandbox and operation ID. The envelope does
not authenticate arbitrary request parameters; restrict socket access.

Stock `f20bf04` reuses create grants on child calls. Signed workflows need
the provisioner change that passes the signed operation ID and stops this
reuse. The CLI live verifier sends no real grants; use an isolated default
mode provider for that check.
