# Native exe.dev compute surface (development)

Targets Agent Plane `4f27fb7`. The provisioner sends v1 JSON-RPC directly
to a private Unix socket. Only the service receives the exe.dev management
credential. The executable `plugin` is a thin stdio client for `ap surface verify`.

Use Linux with systemd and Node 24.12+ on the provider host. Install the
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
The socket grants compute access. Register `surface.json` with the provisioner's
authenticated `POST /v1/surfaces`. The provisioner does not need Node.
Use provider-local authentication: leave broker surface credentials unset.
Requests with `sealed_operation_credential` are rejected, never silently
substituted with the service credential. No broker master key is required.

Run the CLI checks where Node and `/run/ap-native/provider.sock` are available.
The first needs a running service; the second creates a billable VM.

```sh
ap surface verify "$PWD/plugin" --surface-id exedev --json
ap surface verify "$PWD/plugin" --surface-id exedev --live --json
```

Sandbox operations: create, state, exec_bounded, read_file, write_file,
terminate, suspend and wake. Suspension preserves the disk until lease expiry.
Wake requires the original identity. Stage trusted archives without a leading directory under
`$STATE_DIRECTORY/sources/OWNER/REPO.tar.gz`. The guest requires Python 3,
sudo, iproute2, runuser and tar. Workload commands run without external
network access. Unsupported: snapshots, public networking, harness placement and previews.

The minimum VM is 2 GiB. Smaller requests use a workload cgroup limit.
An empty MCP resource request defaults to 1 CPU and 512 MiB. VM billing
follows physical allocation. When `expires_at` is absent the service uses
a ten-minute TTL. At `4f27fb7` signed sandbox creation omits `repository`
and `expires_at`, and signed one-shot commands have an eight-second / 64 KiB
budget. Use MCP or direct plugin calls when the additional fields are needed.
