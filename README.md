# Native exe.dev compute surface (development)

Targets Agent Plane `6ba6009`. The one-shot `plugin` speaks JSON-RPC and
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
