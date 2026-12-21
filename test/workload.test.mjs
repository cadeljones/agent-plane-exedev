import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { provider } from "../provider.mjs";
import { listen } from "../server.mjs";
import { fixture } from "./cloud-fixture.mjs";

const id = "a".repeat(32);
const limit = 256 * 1024;
async function setup(t, leaseSeconds = 1800) {
  const dir = mkdtempSync(join(tmpdir(), "ap-work-"));
  const socket = join(dir, "provider.sock");
  const { api, f } = fixture(dir);
  const backend = provider(api, dir);
  const server = listen(backend, socket);
  t.after(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await once(server, "listening");
  // Run the actual driver process against a disposable socket only.
  const source = readFileSync("driver.mjs", "utf8");
  const driver = join(dir, "driver.mjs");
  const local = source.replace(
    "`/run/user/${process.getuid()}/ap-exedev/provider.sock`",
    JSON.stringify(socket),
  );
  assert.notEqual(local, source);
  writeFileSync(driver, local);
  const invoke = async (op, input = null) => {
    const proc = promisify(execFile)(process.execPath, [driver, op, id], {
      cwd: dir,
      maxBuffer: 3 * 1024 * 1024 + 4096,
    });
    proc.child.stdin.end(JSON.stringify(input));
    return JSON.parse((await proc).stdout);
  };
  const call = (operation, params) =>
    backend.request({
      surface_id: "exedev",
      sandbox_id: id,
      operation,
      ...params,
    });
  const expires = Math.floor(Date.now() / 1000) + leaseSeconds;
  assert.ok((await call("create", { role: "workspace", expires })).result);
  f.guestCommand = () => ["/bin/true"];
  assert.ok((await call("egress_policy", { mode: "none" })).result);
  return { invoke, call, f, backend, expires };
}

test("long workspace tool survives probes, management timeouts and silent SSH", async (t) => {
  const { f, invoke, call } = await setup(t);
  const seconds = process.env.AP_LONG_TEST ? 121 : 16;
  f.timeout = seconds * 1000 + 5000;
  const started = Promise.withResolvers();
  f.guestCommand = (args) => {
    started.resolve(args);
    return ["/bin/sleep", String(seconds)];
  };
  const tool = invoke("tool", { script: "pass", input: {} });
  const args = await Promise.race([started.promise, tool]);
  assert.ok(args.timeout_ms > 590000 && args.timeout_ms <= 600000);
  assert.ok(args.command.includes("--no-new-privs"));
  assert.ok(args.command.includes("--reuid=nobody"));
  assert.ok(args.command.includes("netns"));
  assert.equal((await invoke("check")).exit_code, 0);
  assert.equal((await tool).exit_code, 0);
  for (const params of [
    { timeout_ms: 8001 },
    { max_output_bytes: 65537 },
    { workload: "tool", timeout_ms: 600001, runtime_control: true },
  ]) {
    const reply = await call("exec_bounded", {
      command: ["/bin/true"],
      workload: "run",
      ...params,
    });
    assert.equal(reply.error.data.reason_code, "invalid_parameters");
  }
  await invoke("terminate");
});

test("escaped streams fit runtime frame independently; excess drains through exit", async (t) => {
  const { invoke, f } = await setup(t);
  f.guestCommand = () => [
    "python3",
    "-I",
    "-c",
    `import os;os.write(1,bytes(${limit}));os.write(2,bytes(${limit}));exit(9)`,
  ];
  const exact = await invoke("run", { command: "fixture" });
  assert.equal(exact.exit_code, 9);
  assert.equal(exact.stdout, "\0".repeat(limit));
  assert.equal(exact.stderr, exact.stdout);
  f.guestCommand = () => [
    "python3",
    "-I",
    "-c",
    "import os;os.write(1,b'\\xff'*5000000);os.write(2,b'end');exit(7)",
  ];
  const large = await invoke("run", { command: "fixture" });
  assert.equal(large.exit_code, 7);
  assert.ok(Buffer.byteLength(large.stdout) > limit);
  assert.ok(Buffer.byteLength(large.stdout) <= limit + 4);
  assert.equal(large.stderr, "end");
  await invoke("terminate");
});

test("lease bounds guest and SSH; cleanup interrupts in-flight work", async (t) => {
  const { f, invoke, call, expires } = await setup(t, 45);
  const started = Promise.withResolvers();
  f.guestCommand = (args) => {
    started.resolve(args);
    return ["/bin/sleep", "20"];
  };
  const run = assert.rejects(invoke("run", { command: "sleep 20" }));
  const args = await Promise.race([started.promise, run]);
  assert.equal(args.deadline_ms, expires * 1000);
  assert.ok(args.timeout_ms > 8000 && args.timeout_ms <= 45000);
  const queued = call("exec_bounded", {
    command: ["/bin/true"],
    runtime_control: true,
    workload: "tool",
  });
  await invoke("suspend");
  await run;
  assert.ok((await queued).error);
  assert.equal(f.vm.status, "paused");
  await invoke("terminate");
});

test("lease expiry interrupts a silent tool and permits provider-only suspension", async (t) => {
  const { invoke, f, backend, expires } = await setup(t, 3);
  f.timeout = 10000;
  f.guestCommand = () => ["/bin/sleep", "10"];
  // Either side of the transport can observe the absolute deadline first.
  const result = await invoke("tool", { script: "pass", input: {} }).catch(
    () => null,
  );
  if (result) assert.equal(result.exit_code, 124);
  assert.ok(Date.now() >= expires * 1000);
  await backend.sweep();
  assert.equal(f.vm.status, "paused");
  await invoke("terminate");
});

test("wake runs a noisy resume under the new lease and rejects a failed hook", async (t) => {
  const { f, invoke } = await setup(t);
  let hook;
  const expires = Math.floor(Date.now() / 1000) + 1200;
  for (const failure of [false, true]) {
    await invoke("suspend");
    f.guestCommand = (args) => {
      if (args.command.at(-1).includes(".agents/resume")) {
        hook = args;
        return [
          "python3",
          "-I",
          "-c",
          `print('x'*400000);exit(${Number(failure)})`,
        ];
      }
      return ["/bin/true"];
    };
    const wake = invoke("wake", {
      identity: (failure ? "c" : "b").repeat(32),
      expires,
      memory_mib: 512,
      resume: "echo hello",
    });
    if (failure) await assert.rejects(wake);
    else assert.equal((await wake).exit_code, 0);
    assert.equal(hook.deadline_ms, expires * 1000);
    assert.ok(hook.command.includes("--bounding-set=-all"));
  }
  await invoke("terminate");
});

test("large tool input crosses SSH in chunks and reaches Python stdin", async (t) => {
  const { invoke, f } = await setup(t);
  const script = "import json,sys;print(len(json.load(sys.stdin)['text']))";
  f.guestCommand = ({ command }) => {
    assert.equal(command[0], "python3");
    assert.match(command[4], /^tool-[a-f0-9-]+$/);
    if (command[3].startsWith("import base64,sys;")) return command;
    assert.ok(command.includes("--no-new-privs"));
    assert.equal(command.at(-1), script);
    return [...command.slice(0, 5), "python3", "-I", "-S", "-c", script];
  };
  const result = await invoke("tool", {
    script,
    input: { text: "🌱".repeat(60000) },
  });
  assert.equal(result.stdout, "60000\n");
  await invoke("terminate");
});
