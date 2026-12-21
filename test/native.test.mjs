import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { provider } from "../provider.mjs";

test("workspace handoff requires the same session, project, repository and state", async t => {
  const { start, sandbox, machines } = fixture(t);
  const backend = start();
  const parent = { ...sandbox, session_id: "session", project: "demo", compartment: "private" };
  await backend.request(parent);
  const child = { ...parent, sandbox_id: "second", resume_from: parent.sandbox_id };
  await assert.rejects(backend.request(child), /unauthorized/);
  await backend.request({ ...parent, operation: "suspend" });
  for (const wrong of [{ session_id: "other" }, { compartment: "other" },
      { project: "other" }, { repository: "other/repo" }, { session_id: undefined }]) {
    await assert.rejects(backend.request({ ...child, ...wrong }), /unauthorized/);
  }
  assert.equal(machines.size, 1);
  assert.equal((await backend.request(child)).state, "running");
  assert.equal(machines.size, 2);
});

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "native-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { STATE_DIRECTORY: dir, AP_CONTROL_ORIGIN: "https://controller.example",
    AP_GUEST_IMAGES: JSON.stringify({ pi: `registry.example/pi@sha256:${"a".repeat(64)}` }) };
  const machines = new Map();
  const api = {
    async ls() { return [...machines.values()]; },
    async new(opts) {
      assert.equal(opts.memory, "2048M");
      const vm = { name: opts.name, tags: [opts.tag], files: {}, commands: [],
        info: { comment: opts.comment, createdAt: "today", status: "running", egressPolicy: opts.egress },
        async pause() { this.info.status = "paused"; },
        async resume() { this.info.status = "running"; },
        async cp(copy) { return api.new({ ...copy, tag: opts.tag, comment: opts.comment }); },
        async waitUntilReady() {},
        async writeFile(path, value) { this.files[path] = value; },
        async ssh(command) {
          this.commands.push(command);
          return { exitCode: 0, stdout: '{"timed_out":true,"truncated":false}' };
        },
        async rm() { machines.delete(this.name); } };
      machines.set(vm.name, vm);
      return vm;
    }
  };
  let now = Date.now();
  const start = extras => provider(api, { ...env, ...extras }, () => now);
  const expires_at = Math.floor(now / 1000) + 100;
  const base = { surface_id: "exedev", expires_at, resources: { cpus: 1, memory_mib: 1536 } };
  const sandbox = { ...base, sandbox_id: "work", operation: "create", runtime: "exedev" };
  const harness = { ...base, harness_id: "host", sandbox_id: "work", operation: "place_harness",
    harness: "pi", interface: "rpc", guest_bootstrap: {
      command: ["ap-harness-guest", "remote", "pi", "rpc", String(expires_at)],
      control_url: "https://controller.example/v1/harnesses/host/guest", guest_auth: "x".repeat(43)
    } };
  return { machines, start, sandbox, harness, dir, expire: (ms = 101000) => { now += ms; } };
}

test("separate harness and sandbox, pinned guest startup and restart cleanup", async t => {
  const { start, machines, harness, sandbox, expire, dir } = fixture(t);
  const service = start();
  await service.request(sandbox);
  assert.equal((await service.request(harness)).status, "starting");
  const [, vm] = machines.values();
  assert.match(vm.commands[0], /ap-harness-guest/);
  assert.match(vm.commands[0], /MemoryMax=1536M/);
  assert.ok(!vm.commands.join("").includes(harness.guest_bootstrap.guest_auth));
  assert.ok(!readFileSync(join(dir, "host.json"), "utf8").includes(harness.guest_bootstrap.guest_auth));
  const restarted = start();
  await restarted.request({ surface_id: "exedev", operation: "terminate", sandbox_id: "host", harness_id: "host" });
  assert.equal(machines.size, 1);
  await assert.rejects(start().request(harness), /unauthorized/);
  expire();
  await restarted.sweep();
  assert.equal(machines.size, 0);
});

test("a sealed disk survives build teardown and expiry but cannot be used outside its scope", async t => {
  const { start, machines, sandbox, expire } = fixture(t);
  const scope = { project: "demo", compartment: "team" };
  const create = { ...sandbox, ...scope };
  const service = start();
  await service.request(create);
  const seal = { ...create, operation: "snapshot" };
  const { snapshot_id } = await service.request(seal);
  assert.deepEqual(await start().request(seal), { snapshot_id });
  await service.request({ ...create, operation: "terminate" });
  expire();
  const fresh = start();
  await fresh.sweep();
  assert.equal(machines.size, 1);
  const clone = { ...create, sandbox_id: "new", snapshot_id, expires_at: sandbox.expires_at + 200 };
  for (const override of [{ compartment: "other" }, { project: "other" }, { runtime: "cloud" }])
    await assert.rejects(fresh.request({ ...clone, ...override }), /unauthorized/);
  await assert.rejects(fresh.request({ ...create, operation: "wake" }), /unauthorized/);
  await Promise.all([fresh.request(clone), fresh.request({ ...clone, sandbox_id: "snap-second" })]);
  assert.equal(machines.size, 3);
  await fresh.request({ operation: "terminate", snapshot_id, surface_id: "exedev" });
  assert.equal(machines.size, 2);
});

test("an interrupted publication cannot strand a candidate after restart", async t => {
  const { start, machines, sandbox, expire } = fixture(t);
  const service = start();
  const create = { ...sandbox, project: "demo", compartment: "team" };
  await service.request(create);
  await service.request({ ...create, operation: "snapshot" });
  expire(3601000);
  await start().sweep();
  assert.equal(machines.size, 0);
});

test("wake rotates identities across restarts and fences a failed resume", async t => {
  const { start, machines, sandbox, expire } = fixture(t);
  const call = (operation, identity, opts) => start().request({ ...sandbox, operation, identity, ...opts });
  await call("create", "first");
  await call("suspend");
  const [vm] = machines.values();
  await assert.rejects(call("wake", "first"), /unauthorized/);
  await assert.rejects(call("wake", "next", { expires_at: sandbox.expires_at + 1 }));
  assert.equal(vm.info.status, "paused");
  const ssh = vm.ssh;
  vm.ssh = async () => ({ exitCode: 1 });
  await assert.rejects(call("wake", "next"), /guest_operation_failed/);
  assert.equal((await call("state")).state, "stopped");
  await assert.rejects(call("read_file", undefined, { path: "proof" }), /sandbox_stopped/);
  vm.ssh = ssh;
  await call("wake", "next");
  await assert.rejects(call("read_file", "first", { path: "proof" }), /unauthorized/);
  await assert.rejects(call("wake", "third"), /unauthorized/);
  await call("suspend");
  await assert.rejects(call("wake", "first"), /unauthorized/);
  await call("wake", sandbox.sandbox_id);
  expire();
  await start().sweep();
  assert.equal(machines.size, 0);
});

test("OCI preparation is opt-in, pinned to a staged index and survives restart", async t => {
  const { start, machines, sandbox, dir } = fixture(t);
  const opts = { AP_OCI_REPOSITORY: "registry.example/base" };
  const manifest = architecture => ({ mediaType: "application/vnd.oci.image.manifest.v1+json",
    platform: { os: "linux", architecture }, digest: `sha256:${(architecture === "amd64" ? "a" : "b").repeat(64)}` });
  const index = JSON.stringify({schemaVersion: 2, manifests: [manifest("arm64"), manifest("amd64")]});
  const hash = createHash("sha256").update(index).digest("hex");
  const path = join(dir, "images", hash);
  mkdirSync(path, {recursive: true});
  writeFileSync(join(path, "index.json"), index);
  const prepare = { operation: "prepare_image", surface_id: "exedev", image_digest: `sha256:${hash}` };
  const create = { ...sandbox, image_id: prepare.image_digest };
  await assert.rejects(start().request(prepare), /unsupported/);
  await assert.rejects(start(opts).request(create), /unauthorized/);
  await assert.rejects(start(opts).request({ ...prepare, oci_layout_path: "/tmp" }), /unauthorized/);
  assert.equal((await start(opts).request(prepare)).ready, true);
  assert.equal(machines.size, 0);
  await start(opts).request(create);
  assert.equal(machines.size, 1);
  writeFileSync(join(path, "index.json"), "{}");
  await assert.rejects(start(opts).request(prepare), /unauthorized/);
});

test("reject an untrusted callback before provisioning", async t => {
  const { start, machines, harness } = fixture(t);
  harness.guest_bootstrap.control_url = "https://other.example";
  await assert.rejects(start().request(harness), /unauthorized/);
  assert.equal(machines.size, 0);
});

test("terminate waits for delayed deletion visibility without issuing duplicate deletes", async t => {
  const { start, machines, sandbox } = fixture(t);
  const service = start();
  await service.request(sandbox);
  const [vm] = machines.values();
  let calls = 0;
  vm.rm = async () => {
    calls++;
    setTimeout(() => machines.delete(vm.name), 50);
  };
  const reply = await service.request({ ...sandbox, operation: "terminate" });
  assert.equal(reply.state, "missing");
  assert.equal(machines.size, 0);
  assert.equal(calls, 1);
});

test("timeout is not a successful command; replacement VM is never deleted", async t => {
  const { start, machines, sandbox } = fixture(t);
  const service = start();
  await service.request({ ...sandbox, resources: {} });
  const result = await service.request({ ...sandbox, operation: "exec_bounded",
    command: ["sleep", "60"], max_output_bytes: 262144, timeout_ms: 30000 });
  assert.equal(result.exit_code, 124);
  const [vm] = machines.values();
  assert.match(vm.commands.at(-1), /MemoryMax=512M/);
  vm.info.comment = "another owner";
  await assert.rejects(service.request({ ...sandbox, operation: "terminate" }), /unauthorized/);
  assert.equal(machines.size, 1);
});
