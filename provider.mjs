import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { quote } from "@exedev/sdk";

const guest = readFileSync(new URL("./guest.py", import.meta.url)).toString(
  "base64",
);
const tag = process.env.AP_WORKER_TAG || "agent-plane-worker";
const runtime = "exedev";
const profile = { cpus: 1, memory_mib: 2048 };
const leaseMs = 10 * 60_000;
const maxLeaseMs = 3600000;
// Guest deadlines remain authoritative. Allow the SSH stream to deliver the
// final exit status and partial output, but never extend the signed lease.
const toolDrainMs = 4000;
const fencePath = (dir, sandbox) =>
  join(dir, `retired-${createHash("sha256").update(sandbox).digest("hex")}`);

// A supervisor can die before its child submits create. Fence even an
// already-absent ID before acknowledging teardown, across service restarts.
function retire(dir, sandbox, now) {
  const path = fencePath(dir, sandbox);
  writeFileSync(path + ".new", String(now + maxLeaseMs + 60000), {
    mode: 0o600,
    flush: true,
  });
  renameSync(path + ".new", path);
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
const streamLimit = 256 * 1024 + 4;
export function workloadLimit(p) {
  if (p?.operation !== "exec_bounded" || p.runtime_control !== true) return 0;
  if (p.workload === "tool") return 600000;
  return ["run", "prepare"].includes(p.workload) ? 3600000 : 0;
}
const id = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const actions = new Set([
  "create",
  "state",
  "terminate",
  "exec_bounded",
  "read_file",
  "write_file",
  "stage_source",
  "suspend",
  "wake",
  "snapshot",
  "place_harness",
  "egress_policy",
  "preview_tunnel",
]);

// The operator stages a registry mirror and its raw multi-platform OCI index.
// Select by digest, never a mutable tag or a caller-supplied registry URL.
function image(dir, digest) {
  requireValid(
    typeof digest === "string" && /^sha256:[0-9a-f]{64}$/.test(digest),
  );
  const base = join(dir, "images", digest.slice(7));
  const bytes = readFileSync(join(base, "index.json"));
  const registry = readFileSync(join(base, "repository"), "utf8").trim();
  requireValid(
    /^([a-z0-9.-]+\/)+[a-z0-9_.-]+$/.test(registry) &&
      digest === "sha256:" + createHash("sha256").update(bytes).digest("hex"),
  );
  const index = JSON.parse(bytes);
  requireValid(index.schemaVersion === 2 && Array.isArray(index.manifests));
  const manifest = index.manifests.find(
    (m) => m.platform?.os === "linux" && m.platform.architecture === "amd64",
  );
  requireValid(/^sha256:[0-9a-f]{64}$/.test(manifest?.digest));
  return `${registry}@${manifest.digest}`;
}

class Refusal extends Error {
  constructor(reason, message, action) {
    super(message);
    this.data = { reason_code: reason, message, corrective_action: action };
  }
}
function requireValid(ok) {
  if (!ok)
    throw new Refusal(
      "invalid_parameters",
      "Invalid sandbox, profile or operation parameters.",
      "Use the documented exedev sandbox profile, limits and relative workspace paths.",
    );
}
function unavailable() {
  return new Refusal(
    "upstream_unavailable",
    "Could not confirm the provider operation.",
    "Inspect tagged inventory before repeating any operation.",
  );
}
function conflict() {
  return new Refusal(
    "unauthorized_operation",
    "Sandbox ownership or binding mismatch.",
    "Check the provider reservation and VM tags. No unverified machine will be modified.",
  );
}
function busy() {
  return new Refusal(
    "capacity_exhausted",
    "The worker pool or sandbox is busy.",
    "Finish the current operation or release its sandbox.",
  );
}
function bounded(n, max) {
  return Number.isSafeInteger(n) && n > 0 && n <= max;
}
function guestArgs(p) {
  const {
    operation,
    path,
    command,
    timeout_ms = 5000,
    max_output_bytes = 32768,
  } = p;
  if (operation === "exec_bounded") {
    const workload = workloadLimit(p);
    requireValid(
      Array.isArray(command) &&
        bounded(command.length, 256) &&
        command[0] &&
        command.every((s) => typeof s === "string" && !s.includes("\0")) &&
        bounded(timeout_ms, workload || 8000) &&
        bounded(max_output_bytes, workload ? streamLimit : 65536),
    );
    return { operation, command, timeout_ms, max_output_bytes };
  }
  requireValid(
    typeof path === "string" &&
      path.length <= 1024 &&
      !path.includes("\0") &&
      path.split("/").every((s) => s && s !== "." && s !== ".."),
  );
  if (operation === "read_file") return { operation, path };
  requireValid(operation === "write_file" && typeof p.content === "string");
  return { operation, path, content: p.content };
}
async function remote(vm, args, signal) {
  const data = Buffer.from(JSON.stringify(args)).toString("base64");
  const program = `import base64;exec(base64.b64decode("${guest}"))`;
  const command = `python3 -I -c ${quote(program)} ${data}`;
  requireValid(command.length < 64000);
  const reply = await vm.ssh(command, {
    signal,
    maxOutputBytes: args.deadline_ms ? 12 * streamLimit + 4096 : 450000,
  });
  requireValid(reply.exitCode === 0);
  const r = JSON.parse(reply.stdout);
  if (args.operation === "exec_bounded") {
    const { stdout, stderr, exit_code, timed_out, truncated } = r;
    requireValid(
      typeof stdout === "string" &&
        typeof stderr === "string" &&
        (args.deadline_ms
          ? [stdout, stderr].every(
              (s) => Buffer.byteLength(s) <= args.max_output_bytes,
            )
          : Buffer.byteLength(stdout + stderr) <= 3 * args.max_output_bytes) &&
        typeof timed_out === "boolean" &&
        typeof truncated === "boolean" &&
        (timed_out ? exit_code === null : Number.isInteger(exit_code)),
    );
    return { stdout, stderr, exit_code, timed_out, truncated };
  }
  if (args.operation === "read_file") {
    requireValid(
      typeof r.content === "string" && Buffer.byteLength(r.content) <= 65536,
    );
    return { path: args.path, content: r.content };
  }
  requireValid(r.bytes_written === Buffer.byteLength(args.content));
  return { path: args.path, bytes_written: r.bytes_written };
}

// One systemd service owns the state directory. Serialize admission, not guest IO.
export function provider(api, dir, now = Date.now, capacity = 1) {
  requireValid(bounded(capacity, 16));
  const workers = new Map();
  const filename = (sandbox) =>
    join(
      dir,
      `worker-${createHash("sha256").update(sandbox).digest("hex")}.json`,
    );
  for (const name of readdirSync(dir)) {
    if (
      name !== "reservation.json" &&
      !/^worker-[0-9a-f]{64}\.json$/.test(name)
    )
      continue;
    const file = join(dir, name);
    const { sandbox } = JSON.parse(readFileSync(file, "utf8"));
    requireValid(id.test(sandbox) && !workers.has(sandbox));
    workers.set(sandbox, worker(api, file, now, workers));
  }
  let admitting = false;
  return {
    async request(p, disconnected) {
      try {
        if (p?.operation === "prepare_image") {
          requireValid(
            p.surface_id === runtime && !("sealed_operation_credential" in p),
          );
          image(dir, p.digest);
          return {
            result: {
              surface_id: runtime,
              image_id: p.digest,
              platform: "linux/amd64",
              status: "prepared",
            },
          };
        }
        requireValid(
          typeof p?.sandbox_id === "string" && id.test(p.sandbox_id),
        );
        const key = p.sandbox_id;
        let w = workers.get(key);
        if (!w) {
          w = worker(api, filename(key), now, workers);
          if (p.operation !== "create") return w.request(p);
          if (
            admitting ||
            [...workers.values()].filter((w) => !w.snapshot()).length >=
              capacity ||
            workers.size >= capacity + 2
          )
            throw busy();
          admitting = true;
          workers.set(key, w);
          try {
            return await w.request(p, (vm) =>
              [...workers.values()].some((other) => other.owns(vm)),
            );
          } finally {
            admitting = false;
            if (w.empty()) workers.delete(key);
          }
        }
        if (p.operation === "create" && admitting) throw busy();
        const reply = await w.request(
          p,
          (vm) => [...workers.values()].some((other) => other.owns(vm)),
          disconnected,
        );
        if (
          reply.result?.state === "missing" &&
          w.empty() &&
          workers.get(key) === w
        )
          workers.delete(key);
        return reply;
      } catch (e) {
        const data = e instanceof Refusal ? e.data : unavailable().data;
        return { error: { code: -32000, message: data.message, data } };
      }
    },
    async sweep() {
      for (const name of readdirSync(dir)) {
        if (!/^retired-[0-9a-f]{64}$/.test(name)) continue;
        const path = join(dir, name);
        if (Number(readFileSync(path, "utf8")) <= now()) unlinkSync(path);
      }
      const results = await Promise.allSettled(
        [...workers].map(async ([key, w]) => {
          await w.sweep();
          if (w.empty() && workers.get(key) === w) workers.delete(key);
        }),
      );
      if (results.some((r) => r.status === "rejected")) throw unavailable();
    },
  };
}

function worker(api, file, now, workers) {
  let slot = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
  let pending = 0;
  let workloads = 0;
  let cancel = new AbortController();
  let tail = Promise.resolve();
  function save(value) {
    if (value) {
      writeFileSync(file + ".new", JSON.stringify(value), {
        mode: 0o600,
        flush: true,
      });
      renameSync(file + ".new", file);
    } else unlinkSync(file);
    slot = value;
  }
  async function inventory(signal, expected = slot) {
    const vms = await api.ls(undefined, { signal });
    if (slot !== expected) throw conflict();
    const vm = vms.find((v) => v.name === slot.name);
    if (!vm) {
      // An interrupted creation can complete after the client disconnects.
      if (!slot.confirmed && now() < slot.expires) throw unavailable();
      return null;
    }
    if (
      !vm.tags.includes(tag) ||
      vm.info.comment !== slot.marker ||
      (slot.created && slot.created !== vm.info.createdAt)
    )
      throw conflict();
    return vm;
  }
  async function remove(vm, signal) {
    if (vm) {
      const result = await vm.rm({ signal });
      if (!result.deleted?.includes(slot.name) || (await inventory(signal)))
        throw unavailable();
    }
    save(null);
  }
  async function operate(p, signal, known, workload) {
    const { sandbox_id: sandbox, operation, surface_id } = p;
    requireValid(
      surface_id === runtime &&
        actions.has(operation) &&
        typeof sandbox === "string" &&
        id.test(sandbox) &&
        !("sealed_operation_credential" in p),
    );
    const base = { sandbox_id: sandbox, surface_id };
    const missing = { ...base, state: "missing" };
    const dir = join(file, "..");
    if (operation === "terminate") retire(dir, sandbox, now());
    if (operation === "create") {
      if (existsSync(fencePath(dir, sandbox))) throw conflict();
      const { identity, resources = {}, runtime: requested = runtime } = p;
      requireValid(
        requested === runtime &&
          resources &&
          typeof resources === "object" &&
          !Array.isArray(resources) &&
          Object.entries(resources).every(([k, v]) =>
            k === "cpus"
              ? bounded(v, 4)
              : k === "memory_mib" &&
                bounded(v, 8192) &&
                v >= 2048 &&
                v % 512 === 0,
          ) &&
          (identity === undefined ||
            (typeof identity === "string" && id.test(identity))) &&
          Object.keys(p).every((k) =>
            [
              "sandbox_id",
              "operation",
              "surface_id",
              "operation_id",
              "identity",
              "expires",
              "project",
              "snapshot_id",
              "role",
              "image_id",
              "resources",
              "runtime",
            ].includes(k),
          ),
      );
      const binding = createHash("sha256")
        .update(identity ?? sandbox)
        .digest("hex");
      requireValid(
        p.expires === undefined ||
          (Number.isSafeInteger(p.expires) &&
            p.expires * 1000 > now() &&
            p.expires * 1000 <= now() + maxLeaseMs),
      );
      const size = { ...profile, ...resources };
      const role = p.role ?? "sandbox";
      if (slot && slot.image_id !== p.image_id) throw conflict();
      requireValid(!p.image_id || (role !== "harness" && !p.snapshot_id));
      requireValid(["sandbox", "workspace", "harness", "build"].includes(role));
      requireValid(
        p.project === undefined ||
          (typeof p.project === "string" &&
            /^[a-zA-Z0-9_.-]+(\/[a-zA-Z0-9_.-]+)?$/.test(p.project)),
      );
      requireValid(role !== "build" || p.project);
      requireValid(
        p.snapshot_id === undefined ||
          (["sandbox", "workspace"].includes(role) &&
            p.project &&
            typeof p.snapshot_id === "string" &&
            id.test(p.snapshot_id)),
      );
      if (
        slot &&
        ((slot.role ?? "sandbox") !== role ||
          slot.project !== p.project ||
          slot.source !== p.snapshot_id)
      )
        throw conflict();
      if (slot && JSON.stringify(slot.size ?? profile) !== JSON.stringify(size))
        throw conflict();
      if (slot && slot.sandbox !== sandbox) throw busy();
      if (slot && slot.binding !== binding) throw conflict();
      if (!slot) {
        // A lost state directory must not silently expand a dedicated test fleet.
        const inventory = await api.ls(undefined, { signal });
        const pin = join(dir, "harness-seed.json");
        const seed = existsSync(pin) ? JSON.parse(readFileSync(pin)) : null;
        const baseImage =
          seed &&
          inventory.find(
            (vm) =>
              vm.name === seed.name &&
              vm.info.createdAt === seed.created &&
              vm.info.comment === seed.marker &&
              vm.tags.includes(tag) &&
              vm.info.status === "paused" &&
              vm.info.egressPolicy === "integrations",
          );
        if (
          inventory.some(
            (vm) => vm.tags.includes(tag) && vm !== baseImage && !known(vm),
          )
        )
          throw busy();
        const name = "ap-" + randomBytes(10).toString("hex");
        const selected = p.image_id
          ? image(join(file, ".."), p.image_id)
          : undefined;
        let source = role === "harness" ? baseImage : undefined;
        if (role === "harness" && !source) throw unavailable();
        if (p.snapshot_id) {
          const parent = workers.get(p.snapshot_id);
          if (!parent?.snapshot()) throw conflict();
          source = await parent.source(p.project, signal);
        }
        const marker =
          source?.info.comment ??
          "agent-plane-" + randomBytes(16).toString("hex");
        save({
          sandbox,
          name,
          marker,
          binding,
          size,
          role,
          project: p.project,
          source: p.snapshot_id,
          image_id: p.image_id,
          expires: p.expires ? p.expires * 1000 : now() + leaseMs,
          confirmed: false,
        });
        const options = {
          name,
          standalone: true,
          cpu: size.cpus,
          memory: `${size.memory_mib}M`,
          egress: "integrations",
          waitUntil: "created",
          signal,
        };
        const vm = source
          ? await source.cp({ ...options, "copy-tags": true })
          : await api.new({
              ...options,
              image: selected,
              comment: marker,
              tag,
              "no-email": true,
            });
        if (vm.name !== name) throw conflict();
        save({ ...slot, confirmed: true, created: vm.info.createdAt });
      }
    }
    if (!slot || slot.sandbox !== sandbox) {
      if (operation === "state" || operation === "suspend") return missing;
      if (operation === "terminate")
        return { ...missing, already_absent: true };
      throw conflict();
    }
    const vm = await inventory(signal);
    if (operation === "terminate") {
      await remove(vm, signal);
      return { ...missing, already_absent: !vm };
    }
    if (!vm) {
      if (operation === "suspend" && slot.confirmed) {
        save(null);
        return missing;
      }
      if (operation === "state") return missing;
      throw unavailable();
    }
    if (
      now() >= slot.expires &&
      (slot.snapshot || slot.suspended) &&
      (operation === "state" || operation === "suspend")
    ) {
      await remove(vm, signal);
      return missing;
    }
    const preserve =
      slot.role === "workspace" && operation === "suspend" && !slot.suspended;
    if (
      (!preserve && now() >= slot.expires) ||
      vm.info.egressPolicy !== "integrations"
    )
      throw conflict();
    if (!slot.confirmed)
      save({ ...slot, confirmed: true, created: vm.info.createdAt });
    if (slot.snapshot && operation !== "state" && operation !== "snapshot")
      throw conflict();
    if (operation === "suspend" || operation === "snapshot") {
      if (
        operation === "snapshot" &&
        (slot.role !== "build" || !slot.project || slot.project !== p.project)
      )
        throw conflict();
      if (slot.role === "harness") throw conflict();
      if (vm.info.status !== "paused") await vm.pause({ signal });
      if ((await inventory(signal))?.info.status !== "paused")
        throw unavailable();
      if (!slot.suspended) {
        save({ ...slot, suspended: true, expires: now() + 3600000 });
      }
      if (operation === "snapshot") {
        save({ ...slot, snapshot: true });
        return {
          ...base,
          state: "stopped",
          identity_bound: false,
          snapshot_id: sandbox,
          project: slot.project,
        };
      }
      return { ...base, state: "stopped", identity_bound: false };
    }
    if (operation === "wake") {
      requireValid(typeof p.identity === "string" && id.test(p.identity));
      const binding = createHash("sha256").update(p.identity).digest("hex");
      if (
        !slot.suspended &&
        binding === slot.binding &&
        vm.info.status === "running"
      )
        return { ...base, state: "running", identity_bound: true };
      if (
        !slot.suspended ||
        binding === slot.binding ||
        slot.retired?.includes(binding)
      )
        throw conflict();
      const expires =
        p.expires === undefined ? now() + leaseMs : p.expires * 1000;
      requireValid(
        Number.isSafeInteger(expires) &&
          expires > now() &&
          expires <= now() + 3600000,
      );
      if (vm.info.status === "paused")
        await vm.resume({ signal, waitUntil: "ssh", timeoutMs: 8000 });
      else await vm.waitUntilReady({ signal, timeoutMs: 8000 });
      const resumed = await inventory(signal);
      if (
        resumed?.info.status !== "running" ||
        resumed.info.egressPolicy !== "integrations"
      )
        throw unavailable();
      save({
        ...slot,
        suspended: false,
        binding,
        retired: [...(slot.retired ?? []), slot.binding],
        expires,
      });
      return { ...base, state: "running", identity_bound: true };
    }
    if (slot.suspended && operation !== "state") throw conflict();
    if (operation === "create")
      await vm.waitUntilReady({ signal, timeoutMs: 8000 });
    const state =
      vm.info.status === "running"
        ? "running"
        : vm.info.status === "paused"
          ? "stopped"
          : null;
    if (!state) throw unavailable();
    if (operation === "state") return { ...base, state };
    if (state !== "running") throw unavailable();
    if (operation === "egress_policy") {
      requireValid(
        p.mode === "none" &&
          !p.allow_hosts &&
          !p.allow_private &&
          !p.allow_patterns &&
          slot.role !== "harness",
      );
      const result = await remote(
        vm,
        guestArgs({
          operation: "exec_bounded",
          command: [
            "sudo",
            "-n",
            "sh",
            "-ec",
            'test -e /run/netns/ap || ip netns add ap; ip -n ap link set lo up; test -z "$(ip -n ap route show)"',
          ],
        }),
        signal,
      );
      if (result.exit_code !== 0) throw unavailable();
      save({ ...slot, network: "none" });
      return { ...base, mode: "none", scope: "workspace" };
    }
    if (operation === "preview_tunnel") {
      requireValid(
        slot.network === "none" &&
          bounded(p.port, 65535) &&
          p.port >= 1024 &&
          typeof p.request === "string" &&
          /^[A-Za-z0-9+/]{1,32000}={0,2}$/.test(p.request),
      );
      const script = `import socket,base64,sys
with socket.create_connection(("127.0.0.1",int(sys.argv[1])),timeout=5) as s:
 s.sendall(base64.b64decode(sys.argv[2]))
 s.shutdown(socket.SHUT_WR)
 print(base64.b64encode(s.makefile("rb").read(45001)).decode())`;
      const r = await remote(
        vm,
        guestArgs({
          operation: "exec_bounded",
          timeout_ms: 8000,
          max_output_bytes: 65536,
          command: [
            "sudo",
            "-n",
            "ip",
            "netns",
            "exec",
            "ap",
            "python3",
            "-I",
            "-c",
            script,
            String(p.port),
            p.request,
          ],
        }),
        signal,
      );
      if (
        r.exit_code !== 0 ||
        r.truncated ||
        Buffer.from(r.stdout, "base64").length > 45000
      )
        throw unavailable();
      return { ...base, response: r.stdout.trim() };
    }
    if (operation === "place_harness") {
      requireValid(
        slot.role === "harness" &&
          typeof p.harness === "string" &&
          /^[a-z][a-z0-9_-]{0,63}$/.test(p.harness) &&
          ["rpc", "stream-json", "tui"].includes(p.interface) &&
          bounded(p.memory_mib, slot.size.memory_mib),
      );
      const launch = await remote(
        vm,
        guestArgs({
          operation: "exec_bounded",
          command: [
            "sudo",
            "-n",
            "systemd-run",
            "--quiet",
            "--collect",
            "--same-dir",
            `--property=MemoryMax=${p.memory_mib}M`,
            `--property=RuntimeMaxSec=${Math.max(1, Math.floor((slot.expires - now()) / 1000))}`,
            "--property=TasksMax=160",
            "--unit=ap-harness",
            "/usr/bin/python3",
            "-I",
            "worker.py",
            p.harness,
            p.interface,
          ],
        }),
        signal,
      );
      if (launch.exit_code !== 0) throw unavailable();
      return {
        ...base,
        harness: p.harness,
        interface: p.interface,
        state: "starting",
        vm_name: vm.name,
      };
    }
    if (operation === "stage_source") {
      requireValid(
        Number.isInteger(p.offset) &&
          p.offset >= 0 &&
          p.offset < 3000000 &&
          typeof p.block === "string" &&
          /^[A-Za-z0-9+/]{1,224000}={0,2}$/.test(p.block),
      );
      const parts = p.block.match(/.{1,56000}/g);
      await Promise.all(
        parts.map(async (part, i) => {
          const offset = p.offset + i * 56000;
          const script = `import os,sys;f=os.open("workspace/source.b64",os.O_CREAT|os.O_WRONLY|os.O_NOFOLLOW,0o600);assert os.pwrite(f,sys.argv[1].encode(),${offset})==len(sys.argv[1])`;
          const out = await vm.ssh(`python3 -I -c ${quote(script)} ${part}`, {
            signal,
            maxOutputBytes: 1024,
          });
          if (out.exitCode !== 0) throw unavailable();
        }),
      );
      return { ...base, bytes_written: p.block.length };
    }
    if (operation === "create")
      return {
        ...base,
        runtime,
        state,
        resources: slot.size ?? profile,
        identity_bound: p.identity !== undefined,
        vm_name: vm.name,
      };
    const args = guestArgs(p);
    if (workload) {
      requireValid(
        slot.network === "none" &&
          slot.role !== "harness" &&
          (p.workload !== "tool" || slot.role === "workspace"),
      );
      signal.throwIfAborted();
      const start = now();
      const remaining = Math.min(
        args.timeout_ms,
        slot.expires - start,
        workload.deadline - start,
      );
      if (remaining <= 0) throw conflict();
      args.timeout_ms = remaining;
      args.deadline_ms = start + remaining;
      signal = AbortSignal.any([
        workload.signal,
        AbortSignal.timeout(
          Math.min(
            slot.expires - start,
            remaining + (p.workload === "tool" ? toolDrainMs : 0),
          ),
        ),
      ]);
      signal.throwIfAborted();
    }
    if (
      slot.network === "none" &&
      operation === "exec_bounded" &&
      !p.runtime_control
    )
      args.command = [
        "sudo",
        "-n",
        "ip",
        "netns",
        "exec",
        "ap",
        "setpriv",
        "--reuid=nobody",
        "--regid=nogroup",
        "--clear-groups",
        "--no-new-privs",
        "--bounding-set=-all",
        ...args.command,
      ];
    return { ...base, runtime, ...(await remote(vm, args, signal)) };
  }
  async function run(p, known, disconnected) {
    // The runtime probes every five seconds, including during long tools.
    // Only a confirmed worker's read-only inventory check can bypass the queue.
    if (workloads && p?.operation === "state" && slot?.confirmed)
      return operate(p, AbortSignal.timeout(11500), known);
    const expired = slot && now() >= slot.expires;
    const cleanup =
      p?.surface_id === runtime &&
      p.sandbox_id === slot?.sandbox &&
      !("sealed_operation_credential" in p) &&
      ["terminate", "suspend"].includes(p.operation);
    if (!p && pending && !expired) return;
    const limit = workloadLimit(p);
    if (workloads) {
      if (expired || cleanup) {
        // Revoke queued as well as in-flight work before serialized teardown.
        cancel.abort();
        cancel = new AbortController();
      } else if (!limit) throw busy();
    }
    if (pending >= 6) throw busy();
    const deadline = limit && now() + limit;
    const revoked = cancel.signal;
    if (limit) workloads++;
    pending++;
    const previous = tail;
    let release;
    tail = new Promise((resolve) => {
      release = resolve;
    });
    const signal = AbortSignal.timeout(11500);
    try {
      await previous;
      if (limit) {
        const remaining = deadline - now();
        if (remaining <= 0) throw busy();
        const signals = [
          revoked,
          AbortSignal.timeout(
            remaining + (p.workload === "tool" ? toolDrainMs : 0),
          ),
        ];
        if (disconnected) signals.push(disconnected);
        const work = AbortSignal.any(signals);
        work.throwIfAborted();
        // Charge queue time against the tool budget; keep inventory short.
        return await operate(
          p,
          AbortSignal.any([AbortSignal.timeout(11500), work]),
          known,
          { signal: work, deadline },
        );
      }
      signal.throwIfAborted();
      if (p) return await operate(p, signal, known);
      if (slot && now() >= slot.expires) {
        // Revocation ends compute, not the disk. Keep the existing bounded
        // suspended retention window even if the controller is offline.
        if (slot.role === "workspace" && slot.confirmed && !slot.suspended)
          await operate(
            {
              operation: "suspend",
              surface_id: runtime,
              sandbox_id: slot.sandbox,
            },
            signal,
          );
        else await remove(await inventory(signal), signal);
      }
    } finally {
      if (limit) workloads--;
      pending--;
      release();
    }
  }
  return {
    snapshot: () => !!slot?.snapshot,
    async source(project, signal) {
      if (!slot?.snapshot || slot.project !== project || now() >= slot.expires)
        throw conflict();
      const vm = await inventory(signal);
      if (
        vm?.info.status !== "paused" ||
        vm.info.egressPolicy !== "integrations"
      )
        throw conflict();
      return vm;
    },
    empty: () => !slot && !pending,
    owns: (vm) =>
      slot?.name === vm.name &&
      slot.marker === vm.info.comment &&
      (!slot.created || slot.created === vm.info.createdAt),
    async request(params, known, disconnected) {
      try {
        requireValid(params && typeof params === "object");
        return { result: await run(params, known, disconnected) };
      } catch (err) {
        const data = err instanceof Refusal ? err.data : unavailable().data;
        return { error: { code: -32000, message: data.message, data } };
      }
    },
    sweep: () => run(null),
  };
}
