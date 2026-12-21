# Native exe.dev compute surface (development)

Tested against Agent Plane `f9f617f`. The one-shot `plugin` speaks JSON-RPC and
connects to a single controller service. Only the service receives the
exe.dev management credential. No runtime driver or custom harness bridge.

Use Node 24.12+, `npm ci` and `npm test`. Tests use a simulated SDK.
For isolated staging use `exedev-provider.service`, the existing token
installer, and mount the service's runtime directory into the provisioner
at `/run/ap-native`, accessible only to its service UID. Install Node and
the executable `plugin` there, and register its SHA256 with surface ID and
runtime `exedev`, kind `plugin`, tier `elastic`. Use a dedicated service
account and state directory. Do not point this at legacy worker state.

Sandbox operations: create, state, exec_bounded, read_file, write_file,
terminate. Stage trusted archives without a leading directory under
`$STATE_DIRECTORY/sources/OWNER/REPO.tar.gz`. The guest requires Python 3,
sudo, iproute2, runuser and tar. Workload commands run without external
network access. Unsupported: snapshots, wake, public networking and previews.

For experimental `place_harness`, configure `AP_CONTROL_ORIGIN` (HTTPS
origin, no trailing slash) and `AP_GUEST_IMAGES` (JSON map from harness
name to pinned `registry/image@sha256:...`) in `~/.config/ap-exedev/native.env`.
Optional `AP_MODEL_UPSTREAM` and `AP_MCP_UPSTREAM` must exactly match
trusted private endpoints from the provisioner. The raw TCP proxies do
not add TLS. The harness image needs systemd, an exedev login with sudo,
`/usr/local/bin/ap-harness-guest` and the matching launcher. The stock
Pi container alone is insufficient. Session bootstrap, terminal support
and end-to-end inference still require upstream integration and live verification.

## Paid sandbox checks

Run in an isolated provisioner test container with a fresh SQLite test DB,
the plugin mounted at `/opt/native/plugin`, Node on the safe PATH, and the
test service socket mounted as above. Stage a small `acme/demo.tar.gz`.
The suite uses the upstream signed-controller and MCP tests against real
VMs, plus timeout, output, expiry and retirement checks. Verify the
`ap-native-worker` inventory independently before and after the run.

```sh
RAILS_ENV=test bin/rails db:migrate
RAILS_ENV=test AP_EXE_LIVE=1 AP_EXE_PLUGIN=/opt/native/plugin \
  bundle exec ruby -Itest /opt/native/test/live.rb \
  -i '/SandboxMcpService|signed_SandboxesController|live_provider/'
```

The minimum VM is 2 GiB. Smaller requests use a workload cgroup memory
limit inside that VM. An empty MCP resource request defaults to 1 CPU and
512 MiB of workload memory. VM billing follows the physical allocation.
