import { quote } from "@exedev/sdk";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

const helper = readFileSync(new URL("./guest.py", import.meta.url));
const relay = readFileSync(new URL("./egress.py", import.meta.url));
const services = readFileSync(new URL("./services.py", import.meta.url));
const preview = readFileSync(new URL("./preview.py", import.meta.url));
const identifier = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

export function requireValid(ok, code = "invalid_parameters") {
  if (!ok) throw Object.assign(new Error(code), { reason: code });
}

export function placement(p, env, now) {
  const harness = p.operation === "place_harness";
  const { cpus = 1, memory_mib = 512 } = p.resources ?? {};
  const expires = p.expires_at ?? (harness ? null : Math.floor(now / 1000) + 600);
  requireValid(Number.isSafeInteger(expires) && expires * 1000 > now &&
    expires * 1000 <= now + 3600000);
  requireValid(Number.isInteger(cpus) && cpus >= 1 && cpus <= 4 &&
    Number.isInteger(memory_mib) && memory_mib >= 512 && memory_mib <= 8192);
  const git = {};
  if (p.git_identity) {
    for (const role of ["author", "committer"]) {
      const person = p.git_identity[role] ?? p.git_identity.author;
      for (const field of ["name", "email"]) {
        const value = person?.[field];
        requireValid(typeof value === "string" && value.trim() && Buffer.byteLength(value) <= 256 && !/[<>\r\n\0]/.test(value));
        git[`GIT_${role}_${field}`.toUpperCase()] = value;
      }
    }
  }
  const plan = { harness, cpus, memory_mib, git, expires: expires * 1000 };
  if (!harness) {
    requireValid(!p.runtime || ["cloud", "exedev"].includes(p.runtime));
    requireValid(!p.network, "unsupported_operation");
    return plan;
  }
  const b = p.guest_bootstrap;
  requireValid(typeof p.harness === "string" && identifier.test(p.harness) &&
    typeof p.interface === "string" && identifier.test(p.interface) &&
    typeof b?.guest_auth === "string" && /^[\w-]{43}$/.test(b.guest_auth));
  const argv = ["ap-harness-guest", "remote", p.harness, p.interface, String(expires)];
  requireValid(JSON.stringify(b.command) === JSON.stringify(argv));
  const origin = env.AP_CONTROL_ORIGIN;
  requireValid(origin?.startsWith("https://") && new URL(origin).origin === origin &&
    b.control_url === `${origin}/v1/harnesses/${p.harness_id}/guest`, "unauthorized_operation");
  const image = JSON.parse(env.AP_GUEST_IMAGES || "{}")[p.harness];
  requireValid(typeof image === "string" && /@sha256:[a-f0-9]{64}$/.test(image),
    "unsupported_operation");
  const variables = { AP_CONTROL_URL: b.control_url, AP_GUEST_TOKEN: b.guest_auth };
  for (const name of ["model_upstream", "mcp_upstream"]) {
    if (!b[name]) continue;
    const key = `AP_${name.toUpperCase()}`;
    requireValid(b[name] === env[key] && /^[\w.-]+:\d{1,5}$/.test(b[name]), "unauthorized_operation");
    variables[key] = b[name];
  }
  return { ...plan, image, argv, variables };
}

async function ssh(vm, command, signal) {
  const result = await vm.ssh(command, { signal, maxOutputBytes: 4 * 1024 * 1024 });
  requireValid(result.exitCode === 0, "guest_operation_failed");
  return result.stdout;
}

export async function startSupervisor(vm, expires, memory, signal, restore = false) {
  await vm.writeFile("ap-services.py", services, { signal, mode: 0o600 });
  await vm.writeFile("ap-preview.py", preview, { signal, mode: 0o600 });
  await ssh(vm, `set -eu
sudo -n install -d -m 700 -o exedev /run/ap-preview
sudo -n install -m 555 ap-preview.py /opt/ap-preview.py
rm ap-preview.py
sudo -n install -m 555 ap-services.py /usr/local/bin/ap-services
rm ap-services.py
sudo -n install -d -m 700 -o nobody /workspace/home /workspace/.ap-services /run/ap-services
sudo -n systemctl set-property --runtime apwork.slice MemoryMax=${memory}M MemorySwapMax=0
sudo -n systemctl stop ap-services.service 2>/dev/null || true
sudo -n rm -f /run/ap-services/control
sudo -n systemd-run --quiet --collect --unit=ap-services --slice=apwork.slice \
  -p KillMode=control-group -p RuntimeMaxSec=${Math.max(1, Math.ceil((expires - Date.now()) / 1000))} \
  /usr/sbin/ip netns exec ap runuser -u nobody -- /usr/local/bin/ap-services serve
for i in $(seq 1 50); do sudo -n test -S /run/ap-services/control && break; sleep .1; done
sudo -n test -S /run/ap-services/control
${restore ? "sudo -n ip netns exec ap runuser -u nobody -- /usr/local/bin/ap-services restore" : ""}`, signal);
}

// Build a clean index without changing the parent's index, refs or files.
// Never interpret workspace git configuration on the provider host.
export async function scratch(vm, signal) {
  const script = `set -eu
cd /workspace/repo
export HOME=/workspace/home
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
git init --bare -q "$tmp/git"
export GIT_DIR="$tmp/git" GIT_WORK_TREE="$PWD"
git add -A -- . ':!.agent-plane-identity' ':!.sandbox-token'
git archive --format=tar.gz "$(git write-tree)"`;
  const result = await vm.ssh(`sudo -n systemd-run --quiet --collect --pipe --wait --slice=apwork.slice \
    -p RuntimeMaxSec=45 /usr/sbin/ip netns exec ap runuser -u nobody -- /bin/sh -ec ${quote(script)}`,
    { signal, maxOutputBytes: 32 * 1024 * 1024 });
  requireValid(result.exitCode === 0 && result.stdoutBytes.length, "guest_operation_failed");
  return result.stdoutBytes;
}

export async function initialize(vm, plan, signal) {
  await vm.waitUntilReady({ signal, waitUntil: "ssh", timeoutMs: 60000 });
  const options = { signal, mode: 0o600 };
  if (plan.harness) {
    const data = Object.entries(plan.variables).map(([k, v]) => `${k}=${v}\n`).join("");
    await vm.writeFile("ap-guest.env", data, options);
    await ssh(vm, `set -eu
test -x /usr/local/bin/ap-harness-guest
sudo -n install -m 600 ap-guest.env /run/ap-guest.env
rm ap-guest.env
sudo -n systemd-run --unit=ap-guest --property=EnvironmentFile=/run/ap-guest.env \
  --property=MemoryMax=${plan.memory_mib}M --property=MemorySwapMax=0 \
  --property=User=exedev --property=RuntimeMaxSec=${Math.ceil((plan.expires - Date.now()) / 1000)} \
  /usr/local/bin/${plan.argv[0]} ${plan.argv.slice(1).map(quote).join(" ")}`, signal);
    return;
  }
  await vm.writeFile("ap-helper.py", helper, options);
  await vm.writeFile("ap-git.json", JSON.stringify(plan.git), options);
  if (plan.source) await vm.writeFile("source.tar.gz", plan.source, options);
  await ssh(vm, `set -eu
sudo -n install -m 555 ap-helper.py /opt/ap-helper.py
sudo -n install -m 444 ap-git.json /opt/ap-git.json
rm ap-git.json
sudo -n install -d -m 700 -o nobody /workspace/repo
test -e /run/netns/ap || sudo -n ip netns add ap
sudo -n ip -n ap link set lo up
test -z "$(sudo -n ip -n ap route show)"
${plan.source ? "sudo -n ip netns exec ap runuser -u nobody -- tar xzf - -C /workspace/repo < source.tar.gz" : ""}
${plan.commit ? "sudo -n ip netns exec ap runuser -u nobody -- git -C /workspace/repo -c core.hooksPath=/dev/null reset --hard --quiet HEAD" : ""}
${plan.scratch ? `sudo -n ip netns exec ap runuser -u nobody -- sh -ec '
cd /workspace/repo
git init -q -b workspace
git add -A
git -c user.name=agent-plane -c user.email=sandbox@agent-plane.local commit --allow-empty -qm "Scratch checkout"'` : ""}
rm -f source.tar.gz`, signal);
  await startSupervisor(vm, plan.expires, plan.memory_mib, signal);
}

export async function suspend(vm, signal) {
  await ssh(vm, `set -eu
sudo -n systemctl stop ap-services.service
sudo -n runuser -u nobody -- rm -f -- /workspace/repo/.agent-plane-identity /workspace/repo/.sandbox-token
rm -f -- job-* source.tar.gz ap-helper.py
sync`, signal);
  await vm.pause({ signal });
}

export async function wake(vm, signal) {
  if (vm.info.status === "paused")
    await vm.resume({ signal, waitUntil: "ssh", timeoutMs: 60000 });
  await ssh(vm, `set -eu
test -e /run/netns/ap || sudo -n ip netns add ap
sudo -n ip -n ap link set lo up
test -z "$(sudo -n ip -n ap route show)"
test -x /opt/ap-helper.py`, signal);
}

function relayCommand(action, network) {
  const encoded = Buffer.from(JSON.stringify(network)).toString("base64");
  requireValid(encoded.length <= 16384);
  return `python3 -I /opt/ap-egress.py ${action} ${encoded}`;
}

export async function configureNetwork(vm, network, signal) {
  requireValid(["none", "public", "allowlist"].includes(network?.mode) &&
    !network.allow_private?.length, "unsupported_operation");
  const check = relayCommand("check", network);
  await vm.writeFile("ap-egress.py", relay, { signal, mode: 0o600 });
  await ssh(vm, `set -eu
sudo -n install -m 555 ap-egress.py /opt/ap-egress.py
rm ap-egress.py
${check}`, signal);
  await vm.egress(network.mode === "none" ? "integrations" : "all", { signal });
}

export async function run(vm, p, expires, signal, memory, network, progress) {
  const args = { operation: p.operation };
  if (p.operation === "exec_bounded") {
    const { command, timeout_ms = 5000, max_output_bytes = 32768 } = p;
    requireValid(Array.isArray(command) && command.length > 0 && command.length <= 256 &&
      command.every(s => typeof s === "string" && !s.includes("\0")) &&
      Number.isSafeInteger(timeout_ms) && timeout_ms > 0 &&
      Number.isSafeInteger(max_output_bytes) && max_output_bytes > 0 && max_output_bytes <= 262144);
    const deadline_ms = Math.min(expires, (p.expires_at ?? expires / 1000) * 1000);
    requireValid(Number.isFinite(deadline_ms) && deadline_ms > Date.now());
    Object.assign(args, { command, timeout_ms: Math.min(timeout_ms, 600000),
      deadline_ms, max_output_bytes });
    if (progress) args.progress = true;
  } else {
    requireValid(["read_file", "write_file"].includes(p.operation) &&
      typeof p.path === "string" && !p.path.includes("\0"));
    args.path = p.path;
    if (p.operation === "write_file") {
      requireValid(typeof p.content === "string" && Buffer.byteLength(p.content) <= 524288);
      args.content = p.content;
    } else if (p.encoding != null) {
      requireValid(p.encoding === "base64" && Number.isSafeInteger(p.offset ?? 0) && (p.offset ?? 0) >= 0);
      Object.assign(args, {encoding: p.encoding, offset: p.offset ?? 0});
    }
  }
  const file = `job-${randomUUID()}`;
  const launch = network && p.operation === "exec_bounded" ? relayCommand("run", network) :
    "/usr/sbin/ip netns exec ap runuser -u nobody -- python3 -I /opt/ap-helper.py";
  await vm.writeFile(file, JSON.stringify(args), { signal, mode: 0o600 });
  const script = `trap 'rm -f ${file}' EXIT
sudo -n systemd-run --quiet --collect --pipe --wait --slice=apwork.slice -p MemoryMax=${memory}M -p MemorySwapMax=0 \
  -p KillMode=control-group -p RuntimeMaxSec=${Math.max(1, Math.ceil((expires-Date.now())/1000))} \
  ${launch} < ${file}`;
  let text;
  if (!progress) text = await ssh(vm, script, signal);
  else {
    let buffer = "";
    const response = await vm.ssh(script, {signal, capture: false, onStdout(chunk) {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop();
      requireValid(buffer.length <= 4 * 1024 * 1024);
      for (const line of lines) {
        if (!line) continue;
        if (line.startsWith("[")) progress(Buffer.from(JSON.parse(line)[1], "base64"));
        else text = line;
      }
    }});
    requireValid(response.exitCode === 0 && text, "guest_operation_failed");
  }
  const result = JSON.parse(text);
  if (result.timed_out) result.exit_code = 124;
  return result;
}
