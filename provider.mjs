import { randomBytes, createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { initialize, placement, requireValid, run, wake } from "./machines.mjs";

const tag = "ap-native-worker";
export const computeOperations = Object.freeze(["create", "terminate", "state",
  "exec_bounded", "read_file", "write_file", "suspend", "wake"]);
const operations = new Set([...computeOperations, "place_harness"]);

export function provider(api, env, now = Date.now) {
  const dir = env.STATE_DIRECTORY;
  const capacity = Number(env.AP_MAX_WORKERS ?? 2);
  requireValid(Number.isSafeInteger(capacity) && capacity > 0);
  const slots = new Map();
  const locks = new Map();
  const active = new Map();
  const path = id => join(dir, `${id}.json`);
  for (const name of readdirSync(dir).filter(n => n.endsWith(".json"))) {
    const slot = JSON.parse(readFileSync(join(dir, name)));
    requireValid(name === `${slot.id}.json`);
    slots.set(slot.id, slot);
  }
  function save(slot) {
    const file = path(slot.id);
    writeFileSync(file + ".tmp", JSON.stringify(slot), { mode: 0o600, flush: true });
    renameSync(file + ".tmp", file);
    slots.set(slot.id, slot);
  }
  async function exclusive(id, fn) {
    const previous = locks.get(id);
    const task = Promise.resolve(previous).catch(() => {}).then(fn);
    locks.set(id, task);
    try { return await task; }
    finally { if (locks.get(id) === task) locks.delete(id); }
  }
  async function locate(slot, signal) {
    if (!slot?.name) return;
    const vm = (await api.ls(undefined, { signal })).find(v => v.name === slot.name);
    if (vm) requireValid(vm.tags.includes(tag) && vm.info.comment === slot.marker &&
      (!slot.created || slot.created === vm.info.createdAt), "unauthorized_operation");
    return vm;
  }
  async function retire(id) {
    const old = slots.get(id);
    const slot = { ...old, id, retired: old?.retired ?? now() + 3660000 };
    save(slot);
    const signal = AbortSignal.timeout(30000);
    const vm = await locate(slot, signal);
    if (vm) {
      await vm.rm({ signal });
      // Deletion can be acknowledged before the inventory view catches up.
      let remaining = await locate(slot, signal);
      for (const ms of [200, 400, 800, 1600]) {
        if (!remaining) break;
        await delay(ms, undefined, { signal });
        remaining = await locate(slot, signal);
      }
      requireValid(!remaining, "cleanup_pending");
    }
    // Keep an uncertain name under observation if the create reply was lost.
    if (slot.created || !slot.name) save({ id, retired: slot.retired });
    if (slot.retired <= now()) {
      unlinkSync(path(id));
      slots.delete(id);
    }
    return { sandbox_id: id, state: "missing" };
  }
  async function create(id, p, signal) {
    const binding = createHash("sha256").update(JSON.stringify(p)).digest("hex");
    const existing = slots.get(id);
    if (existing) {
      requireValid(!existing.retired && existing.ready && existing.expires > now() &&
        existing.binding === binding && (await locate(existing, signal))?.info.status === "running",
        "unauthorized_operation");
      return existing.result;
    }
    const plan = placement(p, env, now());
    requireValid([...slots.values()].filter(s => s.name && !s.retired).length < capacity, "capacity_exhausted");
    const slot = { id, binding, expires: plan.expires, harness: plan.harness, memory: plan.memory_mib,
      identity: createHash("sha256").update(p.identity ?? id).digest("hex"),
      name: `ap-${randomBytes(9).toString("hex")}`, marker: randomBytes(16).toString("hex") };
    save(slot);
    signal = AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, plan.expires - now()))]);
    try {
      const inventory = await api.ls(undefined, { signal });
      requireValid(inventory.filter(v => v.tags.includes(tag)).length < capacity, "capacity_exhausted");
      const memory = Math.max(2048, Math.ceil(plan.memory_mib / 512) * 512);
      const vm = await api.new({ name: slot.name, tag, comment: slot.marker,
        standalone: true, "no-email": true, cpu: plan.cpus, memory: `${memory}M`,
        image: plan.image, egress: plan.harness ? "all" : "integrations",
        waitUntil: "created", signal });
      requireValid(vm.name === slot.name && vm.info.createdAt);
      slot.created = vm.info.createdAt;
      save(slot);
      await initialize(vm, plan, signal);
      signal.throwIfAborted();
      slot.result = plan.harness ? { harness_id: id, status: "starting" } :
        { sandbox_id: id, state: "running", runtime: p.runtime ?? "exedev",
          resources: { cpus: plan.cpus, memory_mib: plan.memory_mib } };
      save({ ...slot, ready: true });
      return slot.result;
    } catch (error) {
      await retire(id);
      throw error;
    }
  }
  async function request(p, disconnected = new AbortController().signal) {
    requireValid(p.surface_id === "exedev" && operations.has(p.operation));
    const id = p.harness_id ?? p.sandbox_id;
    requireValid(typeof id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(id));
    requireValid(p.operation === "place_harness" ? !!p.harness_id :
      (!p.harness_id || p.harness_id === p.sandbox_id));
    if (p.operation === "terminate") active.get(id)?.abort();
    const timeout = p.operation === "exec_bounded" ? 615000 : 120000;
    const signal = AbortSignal.any([disconnected, AbortSignal.timeout(timeout)]);
    if (p.operation === "state") {
      const vm = await locate(slots.get(id), signal);
      return { sandbox_id: id, state: !vm ? "missing" :
        vm.info.status === "paused" ? "stopped" : "running" };
    }
    return exclusive(id, async () => {
      if (p.operation === "terminate") return retire(id);
      signal.throwIfAborted();
      const controller = new AbortController();
      active.set(id, controller);
      try {
        const cancel = AbortSignal.any([signal, controller.signal]);
        if (["create", "place_harness"].includes(p.operation)) return await create(id, p, cancel);
        const slot = slots.get(id);
        requireValid(slot?.ready && !slot.harness && !slot.retired && slot.expires > now(),
          "unauthorized_operation");
        const bounded = AbortSignal.any([cancel, AbortSignal.timeout(slot.expires - now())]);
        const vm = await locate(slot, bounded);
        requireValid(vm, "sandbox_missing");
        if (p.operation === "suspend") {
          if (vm.info.status !== "paused") await vm.pause({ signal: bounded });
          requireValid((await locate(slot, bounded))?.info.status === "paused", "suspend_pending");
          return { sandbox_id: id, state: "stopped" };
        }
        if (p.operation === "wake") {
          requireValid(typeof p.identity === "string" &&
            createHash("sha256").update(p.identity).digest("hex") === slot.identity,
          "unauthorized_operation");
          const expires = p.expires_at === undefined ? slot.expires : p.expires_at * 1000;
          requireValid(Number.isSafeInteger(expires) && expires > now() && expires <= now() + 3600000);
          await wake(vm, AbortSignal.any([bounded, AbortSignal.timeout(expires - now())]));
          save({ ...slot, expires });
          return { sandbox_id: id, state: "running" };
        }
        requireValid(vm.info.status === "running", "sandbox_stopped");
        return { sandbox_id: id, ...await run(vm, p, slot.expires, bounded, slot.memory) };
      } finally { active.delete(id); }
    });
  }
  async function sweep() {
    const work = [];
    for (const slot of slots.values()) {
      if (slot.retired && !slot.name && slot.retired > now()) continue;
      if (!slot.retired && slot.expires > now() && (slot.ready || locks.has(slot.id))) continue;
      if (slot.expires <= now()) active.get(slot.id)?.abort();
      if (!locks.has(slot.id)) work.push(exclusive(slot.id, () => retire(slot.id)));
    }
    await Promise.all(work);
  }
  return { request, sweep };
}
