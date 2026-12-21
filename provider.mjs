import { randomBytes, createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { configureNetwork, initialize, placement, requireValid, run, scratch, startSupervisor, suspend, wake } from "./machines.mjs";
import { resolveImage } from "./images.mjs";
import { source } from "./source.mjs";
import { previews } from "./preview.mjs";
import { harnesses } from "./harness.mjs";

const tag = "ap-native-worker";
export const computeOperations = Object.freeze(["create", "terminate", "state",
  "exec_bounded", "read_file", "write_file", "suspend", "wake", "snapshot", "egress_policy"]);
const operations = new Set([...computeOperations, "prepare_image", "place_harness", "preview_tunnel"]);

function identityDigest(value) {
  requireValid(typeof value === "string" && value.trim() && value.length <= 1024 && !value.includes("\0"));
  return createHash("sha256").update(value).digest("hex");
}

function scope(p) {
  for (const v of [p.project, p.compartment])
    requireValid(typeof v === "string" && v.length > 0 && v.length <= 256 && !v.includes("\0"));
  return JSON.stringify([p.project, p.compartment, p.runtime ?? "exedev"]);
}

export function provider(api, env, now = Date.now) {
  const dir = env.STATE_DIRECTORY;
  const capacity = Number(env.AP_MAX_WORKERS ?? 2);
  const maxSnapshots = Number(env.AP_MAX_SNAPSHOTS ?? 2);
  requireValid(Number.isSafeInteger(maxSnapshots) && maxSnapshots > 0);
  requireValid(Number.isSafeInteger(capacity) && capacity > 0);
  const slots = new Map();
  const locks = new Map();
  const active = new Map();
  const logs = new Map();
  function preparationPath(image) {
    return join(dir, "prepared", createHash("sha256").update(image).digest("hex"));
  }
  function ready(image) {
    try { return readFileSync(preparationPath(image), "utf8") === image; }
    catch (err) {
      if (err.code === "ENOENT") return false;
      throw err;
    }
  }
  const tunnels = previews(env);
  const hosts = harnesses(env, (session, operation, args, signal) => {
    const {workspace, claims} = session;
    const slot = slots.get(workspace);
    requireValid(slot?.ready && !slot.harness && slot.session === claims.session_id &&
      /^[0-9a-f]{64}$/.test(session.binding) && slot.workspaceBinding === session.binding &&
      slot.scope === scope({...claims, runtime: slot.result.runtime}), "unauthorized_operation");
    if (!operation) return !!slot.identity && !slot.retired && slot.expires > now();
    return request({surface_id: "exedev", sandbox_id: workspace, operation, ...args}, signal);
  });
  const advertised = [...computeOperations];
  if (hosts) advertised.push("place_harness");
  if (env.AP_OCI_REPOSITORY) advertised.push("prepare_image");
  if (tunnels) advertised.push("preview_tunnel");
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
    if (vm) requireValid(vm.tags.includes(slot.template ? "ap-harness-template" : tag) && vm.info.comment === slot.marker &&
      (!slot.created || slot.created === vm.info.createdAt), "unauthorized_operation");
    return vm;
  }
  async function retire(id) {
    tunnels?.close(id);
    await hosts?.close(id);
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
  async function snapshot(slot, p, signal) {
    requireValid(slot.scope === scope(p) && !slot.harness, "unauthorized_operation");
    if (slot.snapshot) return { snapshot_id: slot.snapshot };
    requireValid([...slots.values()].filter(s => s.snapshot && !s.retired).length < maxSnapshots,
      "capacity_exhausted");
    const vm = await locate(slot, signal);
    requireValid(vm?.info.status === "running", "sandbox_stopped");
    if (slot.network) await vm.egress("integrations", { signal });
    await suspend(vm, signal);
    requireValid((await locate(slot, signal))?.info.status === "paused", "snapshot_pending");
    signal.throwIfAborted();
    // A different build may have finished sealing while this VM paused.
    requireValid([...slots.values()].filter(s => s.snapshot && !s.retired).length < maxSnapshots,
      "capacity_exhausted");
    // Promote the paused disk in one journal update. The build ID loses all
    // access immediately; only snapshot retirement can now delete this disk.
    const snapshot = `snap-${randomBytes(16).toString("hex")}`;
    save({ id: slot.id, scope: slot.scope, name: slot.name, marker: slot.marker,
      created: slot.created, snapshot, pendingUntil: now() + 3600000 });
    return { snapshot_id: snapshot };
  }
  function findSnapshot(key) {
    requireValid(typeof key === "string" && /^snap-[0-9a-f]{32}$/.test(key));
    return [...slots.values()].find(s => s.snapshot === key);
  }
  async function create(id, p, signal, parent, probeImage) {
    const binding = createHash("sha256").update(JSON.stringify(p)).digest("hex");
    const existing = slots.get(id);
    if (existing) {
      requireValid(!existing.retired && existing.ready && existing.identity && existing.expires > now() &&
        existing.binding === binding && (await locate(existing, signal))?.info.status === "running",
        "unauthorized_operation");
      return existing.result;
    }
    const plan = placement(p, now());
    requireValid(!plan.harness || hosts, "unsupported_operation");
    if (probeImage) plan.image = probeImage;
    if (p.image_id != null) {
      requireValid(!parent && !plan.harness);
      plan.image = resolveImage(env, p.image_id);
      requireValid(ready(plan.image), "unauthorized_operation");
    }
    requireValid([...slots.values()].filter(s => s.name && !s.retired && !s.snapshot).length < capacity, "capacity_exhausted");
    const slot = { id, binding, expires: plan.expires, harness: plan.harness, memory: plan.memory_mib,
      session: p.session_id, repository: p.repository,
      workspaceBinding: p.workspace_binding,
      identity: identityDigest(p.identity ?? id),
      scope: p.project != null || p.compartment != null ? scope(p) : undefined,
      name: `ap-${randomBytes(9).toString("hex")}`, marker: parent?.marker ?? randomBytes(16).toString("hex") };
    save(slot);
    signal = AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, plan.expires - now()))]);
    try {
      if (parent?.scratch) Object.assign(plan, { source: parent.scratch, scratch: true });
      else if (!plan.harness && (!parent || (p.ref != null && !p.resume_from))) Object.assign(plan, await source(p, env, signal));
      const inventory = await api.ls(undefined, { signal });
      const session = plan.harness && await hosts.prepare(p, inventory, signal);
      if (session) {
        parent = {vm: session.vm};
        slot.marker = session.vm.info.comment;
        slot.template = true;
        save(slot);
      }
      const paused = new Set([...slots.values()].filter(s => s.snapshot && !s.retired).map(s => s.name));
      requireValid(inventory.filter(v => v.tags.includes(tag) && !paused.has(v.name)).length < capacity, "capacity_exhausted");
      const memory = Math.max(2048, Math.ceil(plan.memory_mib / 512) * 512);
      const opts = { name: slot.name, standalone: true, cpu: plan.cpus, memory: `${memory}M`,
        egress: "integrations", waitUntil: "created", signal };
      slot.provisioning = true;
      const vm = parent?.vm ? await parent.vm.cp({ ...opts, "copy-tags": true }) :
        await api.new({ ...opts, tag, comment: slot.marker, "no-email": true, image: plan.image });
      requireValid(vm.name === slot.name && vm.info.createdAt);
      slot.created = vm.info.createdAt;
      save(slot);
      if (session) await hosts.launch(vm, session, signal);
      else await initialize(vm, plan, signal);
      signal.throwIfAborted();
      slot.result = plan.harness ? { harness_id: id, status: "running" } :
        { sandbox_id: id, state: "running", runtime: p.runtime ?? "exedev",
          resources: { cpus: plan.cpus, memory_mib: plan.memory_mib },
          ...(plan.commit ? { commit: plan.commit } : {}) };
      save({ ...slot, ready: true });
      return slot.result;
    } catch (error) {
      if (!slot.provisioning) save({ id, retired: now() + 3660000 });
      else await retire(id);
      throw error;
    }
  }
  async function request(p, disconnected = new AbortController().signal) {
    requireValid(p.surface_id === "exedev" && operations.has(p.operation));
    if (p.operation === "prepare_image") {
      const key = p.image_digest;
      const image = resolveImage(env, key, p.oci_layout_path);
      return exclusive(`image:${key}`, async () => {
        if (!ready(image)) {
          const id = `probe-${randomBytes(16).toString("hex")}`;
          const signal = AbortSignal.any([disconnected, AbortSignal.timeout(120000)]);
          await exclusive(id, async () => {
            await create(id, { operation: "create", sandbox_id: id,
              expires_at: Math.floor(now() / 1000) + 150 }, signal, null, image);
            await retire(id);
          });
          mkdirSync(join(dir, "prepared"), { recursive: true, mode: 0o700 });
          writeFileSync(preparationPath(image), image, { mode: 0o600, flush: true });
        }
        return { image_id: key, ready: true };
      });
    }
    const id = p.harness_id ?? p.sandbox_id ?? p.snapshot_id;
    requireValid(typeof id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(id));
    if (/^snap-[0-9a-f]{32}$/.test(id)) {
      requireValid(["state", "terminate"].includes(p.operation) &&
        (!p.snapshot_id || p.snapshot_id === id), "unauthorized_operation");
      const parent = findSnapshot(id);
      const missing = { sandbox_id: id, state: "missing" };
      if (!parent) return missing;
      return exclusive(parent.id, async () => {
        if (slots.get(parent.id)?.snapshot !== id) return missing;
        if (p.operation === "terminate") {
          await retire(parent.id);
          return missing;
        }
        return await locate(parent, AbortSignal.timeout(10000)) ?
          { sandbox_id: id, state: "stopped" } : missing;
      });
    }
    requireValid(p.snapshot_id == null || p.operation === "create");
    requireValid(p.operation === "place_harness" ? !!p.harness_id :
      (!p.harness_id || p.harness_id === p.sandbox_id));
    if (p.operation === "terminate") active.get(id)?.abort();
    const timeout = p.operation === "exec_bounded" ? 615000 : 120000;
    const signal = AbortSignal.any([disconnected, AbortSignal.timeout(timeout)]);
    if (p.operation === "state") {
      const current = slots.get(id);
      if (p.include_log === true && logs.has(id) && current?.identity && current.expires > now()) {
        const log = logs.get(id);
        return {sandbox_id: id, state: "running", output: log.data.toString("utf8", 0, log.length)};
      }
      const vm = current?.snapshot ? null : await locate(current, signal);
      return { sandbox_id: id, state: !vm ? "missing" :
        !current.identity || vm.info.status === "paused" ? "stopped" : "running" };
    }
    return exclusive(id, async () => {
      const previous = slots.get(id);
      if (previous?.snapshot && !previous.retired) {
        if (p.operation === "terminate") {
          // SurfaceSnapshotService publishes before releasing the build.
          if (previous.pendingUntil) save({ ...previous, pendingUntil: null });
          return { sandbox_id: id, state: "missing" };
        }
        requireValid(p.operation === "snapshot", "unauthorized_operation");
        return snapshot(previous, p, signal);
      }
      if (p.operation === "terminate") return retire(id);
      signal.throwIfAborted();
      const controller = new AbortController();
      active.set(id, controller);
      try {
        const cancel = AbortSignal.any([signal, controller.signal]);
        if (p.operation === "create" && (p.scratch_from != null || p.resume_from != null)) {
          const from = p.scratch_from ?? p.resume_from;
          requireValid(!p.snapshot_id && !p.image_id && (!p.scratch_from || (!p.ref && !p.resume_from)) &&
            typeof from === "string" && from !== id && typeof p.session_id === "string" && p.session_id.length,
            "unauthorized_operation");
          if (previous) return await create(id, p, cancel);
          const parent = slots.get(from);
          requireValid(parent?.ready && !parent.harness && parent.scope === scope(p) &&
            parent.session === p.session_id && parent.repository === p.repository, "unauthorized_operation");
          return await exclusive(from, async () => {
            requireValid(slots.get(from) === parent && !parent.retired && parent.expires > now() &&
              !!parent.identity === !!p.scratch_from, "unauthorized_operation");
            const deadline = AbortSignal.any([cancel, AbortSignal.timeout(Math.max(1, parent.expires - now()))]);
            const vm = await locate(parent, deadline);
            requireValid(vm?.info.status === (p.scratch_from ? "running" : "paused"), "unauthorized_operation");
            const input = p.scratch_from ? {scratch: await scratch(vm, deadline)} : {vm, marker: parent.marker};
            return create(id, p, deadline, input);
          });
        }
        if (p.snapshot_id != null) {
          const parent = findSnapshot(p.snapshot_id);
          requireValid(parent && !parent.retired && parent.id !== id && parent.scope === scope(p), "unauthorized_operation");
          return await exclusive(parent.id, async () => {
            const current = slots.get(parent.id);
            requireValid(current?.snapshot === p.snapshot_id && !current.retired, "snapshot_missing");
            const vm = await locate(parent, cancel);
            requireValid(vm?.info.status === "paused" && vm.info.egressPolicy === "integrations", "snapshot_missing");
            const result = await create(id, p, cancel, { vm, marker: parent.marker });
            if (current.pendingUntil) save({ ...current, pendingUntil: null });
            return result;
          });
        }
        if (["create", "place_harness"].includes(p.operation)) return await create(id, p, cancel);
        const slot = slots.get(id);
        requireValid(slot?.ready && !slot.harness && !slot.retired && slot.expires > now(),
          "unauthorized_operation");
        const bounded = AbortSignal.any([cancel, AbortSignal.timeout(slot.expires - now())]);
        if (["snapshot", "suspend"].includes(p.operation)) tunnels?.close(id);
        if (p.operation === "snapshot") {
          requireValid(slot.identity, "sandbox_stopped");
          return await snapshot(slot, p, bounded);
        }
        const vm = await locate(slot, bounded);
        requireValid(vm, "sandbox_missing");
        if (p.operation === "suspend") {
          if (slot.network) await vm.egress("integrations", { signal: bounded });
          if (vm.info.status !== "paused") await suspend(vm, bounded);
          requireValid((await locate(slot, bounded))?.info.status === "paused", "suspend_pending");
          if (slot.identity) save({ ...slot, identity: null, binding: null,
            revoked: [...(slot.revoked ?? []), slot.identity] });
          return { sandbox_id: id, state: "stopped" };
        }
        if (p.operation === "wake") {
          // The CLI verifier uses the public sandbox ID as a placeholder.
          // Never reactivate that identity; mint a fresh local one instead.
          const identity = identityDigest(p.identity === id ? randomBytes(32).toString("hex") : p.identity);
          const expires = p.expires_at === undefined ? slot.expires : p.expires_at * 1000;
          requireValid(Number.isSafeInteger(expires) && expires > now() && expires <= slot.expires);
          if (slot.identity && vm.info.status === "running") {
            requireValid(slot.identity === identity && expires === slot.expires, "unauthorized_operation");
            return { sandbox_id: id, state: "running" };
          }
          const revoked = slot.identity ? [...(slot.revoked ?? []), slot.identity] : slot.revoked;
          requireValid(!revoked.includes(identity), "unauthorized_operation");
          const deadline = AbortSignal.any([bounded, AbortSignal.timeout(expires - now())]);
          if (slot.identity) save({ ...slot, identity: null, binding: null, revoked });
          await wake(vm, deadline);
          if (slot.network) await configureNetwork(vm, slot.network, deadline);
          await startSupervisor(vm, expires, slot.memory, deadline, true);
          deadline.throwIfAborted();
          save({ ...slot, binding: null, identity, revoked, expires });
          return { sandbox_id: id, state: "running" };
        }
        requireValid(slot.identity && vm.info.status === "running", "sandbox_stopped");
        if (p.identity !== undefined)
          requireValid(identityDigest(p.identity) === slot.identity, "unauthorized_operation");
        if (p.operation === "preview_tunnel") {
          requireValid(tunnels, "unsupported_operation");
          await tunnels.open(vm, slot, p, bounded);
          return { connected: true };
        }
        if (p.operation === "egress_policy") {
          // A failed restriction must not leave the previous relay available.
          if (slot.network) {
            save({ ...slot, network: null });
            await vm.egress("integrations", { signal: bounded });
          }
          await configureNetwork(vm, p.network, bounded);
          save({ ...slot, network: p.network.mode === "none" ? null : p.network });
          return { sandbox_id: id, applied: true };
        }
        let progress;
        if (p.operation === "exec_bounded" && p.progress === true) {
          const log = {data: Buffer.alloc(524288), length: 0};
          logs.set(id, log);
          progress = data => { log.length += data.copy(log.data, log.length); };
        }
        return { sandbox_id: id, ...await run(vm, p, slot.expires, bounded, slot.memory, slot.network, progress) };
      } finally { active.delete(id); logs.delete(id); }
    });
  }
  async function sweep() {
    hosts?.sweep();
    const work = [];
    for (const slot of slots.values()) {
      if (slot.snapshot && !slot.retired) {
        if (slot.pendingUntil && slot.pendingUntil <= now() && !locks.has(slot.id))
          work.push(exclusive(slot.id, () => retire(slot.id)));
        continue;
      }
      if (slot.retired && !slot.name && slot.retired > now()) continue;
      if (slot.template && slot.ready && !hosts?.active.has(slot.id) && !locks.has(slot.id)) {
        work.push(exclusive(slot.id, () => retire(slot.id)));
        continue;
      }
      if (!slot.retired && slot.expires > now() && (slot.ready || locks.has(slot.id))) continue;
      if (slot.expires <= now()) active.get(slot.id)?.abort();
      if (!locks.has(slot.id)) work.push(exclusive(slot.id, () => retire(slot.id)));
    }
    await Promise.all(work);
  }
  const health = hosts && (async () => hosts.health(await api.ls(undefined, {signal: AbortSignal.timeout(15000)})));
  return { request, sweep, advertised, health };
}
