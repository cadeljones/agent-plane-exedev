import test from "node:test";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  rmSync,
  symlinkSync,
  readFileSync,
  readdirSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { provider } from "../provider.mjs";
import { fixture } from "./cloud-fixture.mjs";

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "ap-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { api, f } = fixture(dir);
  let time = Date.now();
  const start = () => provider(api, dir, () => time);
  let service = start();
  const call = (operation, options = {}) =>
    service.request({
      surface_id: "exedev",
      sandbox_id: "demo",
      operation,
      ...options,
    });
  const ok = async (...args) => {
    const { result, error } = await call(...args);
    assert.ok(
      result,
      JSON.stringify({ error, last: f.commands.at(-1)?.slice(0, 100) }),
    );
    return result;
  };
  return {
    f,
    call,
    ok,
    dir,
    restart() {
      service = start();
    },
    expire() {
      time += 610000;
      return service.sweep();
    },
  };
}
test("workspace expiry pauses compute and preserves the disk across restart", async (t) => {
  const { ok, f, expire, restart } = setup(t);
  await ok("create", { role: "workspace" });
  await expire();
  assert.equal(f.vm.status, "paused");
  restart();
  await ok("suspend");
  assert.equal(f.commands.filter(s => s.startsWith("pause ")).length, 1);
  await ok("terminate");
  assert.equal(f.vm, null);
});
test("standalone creation, restart, idempotent retry, guarded ownership and deletion", async (t) => {
  const { ok, call, f, restart } = setup(t);
  assert.equal((await ok("create")).state, "running");
  assert.match(
    f.commands.find((s) => s.startsWith("new ")),
    /--standalone/,
  );
  restart();
  await ok("create");
  assert.equal(f.commands.filter((s) => s.startsWith("new ")).length, 1);
  assert.ok((await call("create", { identity: "different" })).error);
  assert.ok((await call("create", { sandbox_id: "two" })).error);
  f.offline = true;
  const failed = await call("state");
  assert.ok(failed.error);
  assert.doesNotMatch(JSON.stringify(failed), /PRIVATE/);
  f.offline = false;
  f.vm.tags = [];
  assert.ok((await call("terminate")).error);
  assert.ok(f.vm);
  f.vm.tags = ["agent-plane-worker"];
  assert.equal((await ok("terminate")).already_absent, false);
  assert.equal((await ok("terminate")).already_absent, true);
  assert.equal(f.vm, null);
});
test("only a pinned OCI index may select the Linux guest image", async (t) => {
  const { dir, ok, call, f } = setup(t);
  const manifest = "sha256:" + "a".repeat(64);
  const index = JSON.stringify({
    schemaVersion: 2,
    manifests: [
      {
        platform: { os: "linux", architecture: "arm64" },
        digest: "sha256:" + "b".repeat(64),
      },
      { platform: { os: "linux", architecture: "amd64" }, digest: manifest },
    ],
  });
  const hash = createHash("sha256").update(index).digest("hex");
  const root = join(dir, "images", hash);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "repository"), "registry.example/project/base");
  writeFileSync(join(root, "index.json"), index);
  const digest = "sha256:" + hash;
  const { image_id } = await ok("prepare_image", { digest });
  await ok("create", { image_id });
  assert.ok(
    f.commands.some((c) =>
      c.includes("registry.example/project/base@" + manifest),
    ),
  );
  writeFileSync(join(root, "index.json"), index + " ");
  assert.ok((await call("prepare_image", { digest })).error);
});
test("an untracked tagged VM blocks provisioning and is never adopted", async (t) => {
  const { call, f } = setup(t);
  f.vm = {
    vm_name: "other",
    ssh_dest: "other.exe.xyz",
    https_url: "https://other.exe.xyz",
    tags: ["agent-plane-worker"],
  };
  assert.equal(
    (await call("create")).error.data.reason_code,
    "capacity_exhausted",
  );
  await call("terminate");
  assert.deepEqual(f.commands, ["ls"]);
});
test("lost create reply is reconciled after restart; expiry releases the reservation", async (t) => {
  const { ok, call, f, restart, expire } = setup(t);
  f.uncertain = true;
  assert.ok((await call("create")).error);
  restart();
  await ok("create");
  assert.equal(f.commands.filter((s) => s.startsWith("new ")).length, 1);
  await expire();
  assert.equal(f.vm, null);
});
test("argv, exit status, output limits and process deadline in the real guest helper", async (t) => {
  const { ok } = setup(t);
  await ok("create");
  const exec = (command, opts) => ok("exec_bounded", { command, ...opts });
  const literal = "$(id); 'hi' ☀";
  assert.equal((await exec(["/bin/echo", literal])).stdout, literal + "\n");
  assert.equal((await exec(["/bin/false"])).exit_code, 1);
  const r = await exec(["/usr/bin/printf", "abcdefgh"], {
    max_output_bytes: 3,
  });
  assert.equal(r.stdout, "abc");
  assert.equal(r.truncated, true);
  assert.equal(
    (await exec(["/bin/sleep", "2"], { timeout_ms: 30 })).timed_out,
    true,
  );
});
test("UTF-8 file round trip; reject traversal, symlinks and unsupported policy", async (t) => {
  const { ok, call, dir, f } = setup(t);
  assert.ok((await call("create", { network: { mode: "none" } })).error);
  assert.ok((await call("create", { resources: { cpus: 5 } })).error);
  assert.equal(f.commands.length, 0);
  await ok("create");
  const path = "a/b c",
    content = "☀\n";
  assert.equal((await ok("write_file", { path, content })).bytes_written, 4);
  assert.equal((await ok("read_file", { path })).content, content);
  const reservation = readdirSync(dir).find((name) =>
    name.startsWith("worker-"),
  );
  const original = readFileSync(join(dir, reservation), "utf8");
  symlinkSync(dir, join(dir, "workspace", "link"));
  for (const path of [
    "../reservation.json",
    "link/reservation.json",
    "/etc/passwd",
  ]) {
    assert.ok((await call("write_file", { path, content })).error);
  }
  assert.equal(readFileSync(join(dir, reservation), "utf8"), original);
});
test("CLI capability probe, mismatched operation and unsupported feature", () => {
  const run = (method, operation) =>
    JSON.parse(
      spawnSync("./plugin", [], {
        env: { PATH: process.env.PATH, AP_SURFACE_ID: "exedev" },
        input: JSON.stringify({
          jsonrpc: "2.0",
          id: 7,
          method: "surface." + method,
          params: { surface_id: "exedev", operation },
        }),
      }).stdout,
    );
  assert.equal(run("capabilities").result.mandatory.length, 6);
  assert.equal(
    run("create", "state").error.data.reason_code,
    "unauthorized_operation",
  );
  assert.equal(
    run("preview_tunnel", "preview_tunnel").error.data.reason_code,
    "unsupported_operation",
  );
});
