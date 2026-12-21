import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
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
const tag = "agent-plane-worker";
const runtime = "exedev";
const profile = { cpus: 1, memory_mib: 2048 };
const leaseMs = 10 * 60_000;
const id = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const actions = new Set([
  "create",
  "state",
  "terminate",
  "exec_bounded",
  "read_file",
  "write_file",
]);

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
    "The single test slot is reserved.",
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
    requireValid(
      Array.isArray(command) &&
        bounded(command.length, 256) &&
        command[0] &&
        command.every((s) => typeof s === "string" && !s.includes("\0")) &&
        bounded(timeout_ms, 8000) &&
        bounded(max_output_bytes, 65536),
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
  const reply = await vm.ssh(command, { signal, maxOutputBytes: 450000 });
  requireValid(reply.exitCode === 0);
  const r = JSON.parse(reply.stdout);
  if (args.operation === "exec_bounded") {
    const { stdout, stderr, exit_code, timed_out, truncated } = r;
    requireValid(
      typeof stdout === "string" &&
        typeof stderr === "string" &&
        Buffer.byteLength(stdout + stderr) <= 3 * args.max_output_bytes &&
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

// Single-owner proof-of-concept: persist the reservation BEFORE requesting a paid VM.
// A timeout during new must not cause a second allocation on the next invocation.
export function provider(api, dir, now = Date.now) {
  const file = join(dir, "reservation.json");
  let slot = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
  let locked = false;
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
  async function inventory(signal) {
    const vms = await api.ls(undefined, { signal });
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
  async function operate(p, signal) {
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
    if (operation === "create") {
      const { identity, resources = {}, runtime: requested = runtime } = p;
      requireValid(
        requested === runtime &&
          resources &&
          typeof resources === "object" &&
          !Array.isArray(resources) &&
          Object.entries(resources).every(
            ([k, v]) => Object.hasOwn(profile, k) && profile[k] === v,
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
              "resources",
              "runtime",
            ].includes(k),
          ),
      );
      const binding = createHash("sha256")
        .update(identity ?? sandbox)
        .digest("hex");
      if (slot && slot.sandbox !== sandbox) throw busy();
      if (slot && slot.binding !== binding) throw conflict();
      if (!slot) {
        // A lost state directory must not silently expand a dedicated test fleet.
        if (
          (await api.ls(undefined, { signal })).some((vm) =>
            vm.tags.includes(tag),
          )
        )
          throw busy();
        const name = "ap-" + randomBytes(10).toString("hex");
        const marker = "agent-plane-" + randomBytes(16).toString("hex");
        save({
          sandbox,
          name,
          marker,
          binding,
          expires: now() + leaseMs,
          confirmed: false,
        });
        const vm = await api.new({
          name,
          comment: marker,
          tag,
          standalone: true,
          cpu: profile.cpus,
          memory: "2G",
          egress: "integrations",
          "no-email": true,
          waitUntil: "created",
          signal,
        });
        if (vm.name !== name) throw conflict();
        save({ ...slot, confirmed: true, created: vm.info.createdAt });
      }
    }
    if (!slot || slot.sandbox !== sandbox) {
      if (operation === "state") return missing;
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
      if (operation === "state") return missing;
      throw unavailable();
    }
    if (now() >= slot.expires || vm.info.egressPolicy !== "integrations")
      throw conflict();
    if (!slot.confirmed)
      save({ ...slot, confirmed: true, created: vm.info.createdAt });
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
    if (operation === "create")
      return {
        ...base,
        runtime,
        state,
        resources: profile,
        identity_bound: p.identity !== undefined,
        vm_name: vm.name,
      };
    return { ...base, runtime, ...(await remote(vm, guestArgs(p), signal)) };
  }
  async function run(p) {
    if (locked) throw busy();
    locked = true;
    try {
      const signal = AbortSignal.timeout(11500);
      if (p) return await operate(p, signal);
      if (slot && now() >= slot.expires)
        await remove(await inventory(signal), signal);
    } finally {
      locked = false;
    }
  }
  return {
    async request(params) {
      try {
        requireValid(params && typeof params === "object");
        return { result: await run(params) };
      } catch (err) {
        const data = err instanceof Refusal ? err.data : unavailable().data;
        return { error: { code: -32000, message: data.message, data } };
      }
    },
    sweep: () => run(null),
  };
}
