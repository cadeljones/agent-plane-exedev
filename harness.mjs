import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { createServer, request } from "node:http";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { hostGuest } from "./guest-host.mjs";
import { requireValid } from "./machines.mjs";

const check = ok => requireValid(ok, "unauthorized_operation");
const modes = { pi: ["rpc", "tui"], claude: ["stream-json", "tui"], codex: ["rpc", "stream-json", "tui"] };

function call(socketPath, url, body, signal) {
  return new Promise((resolve, reject) => {
    const req = request({socketPath, path: url, method: "POST", agent: false, signal}, resolve);
    req.on("error", reject).end(JSON.stringify(body));
  });
}

async function bind(session, signal) {
  let after = session.workspace ?? "new", pending;
  for (let i = 0; i < 120; i++) {
    const response = await call(session.socket, "/workspace", {lease: session.lease, after}, signal);
    const parts = [];
    for await (const part of response) parts.push(part);
    check(response.statusCode === 200);
    const {workspace, status, binding} = JSON.parse(Buffer.concat(parts));
    check(!pending || workspace === pending);
    if (status === "running") {
      Object.assign(session, {workspace, binding});
      return;
    }
    if (status === "starting") pending = workspace;
    else if (["suspended", "exited"].includes(status) && !pending && after === "new") after = workspace;
    else check(false);
    await delay(500, null, {signal});
  }
  check(false);
}

function endpoint(kind, session, operation, signal) {
  const {lease, socket, localToken} = session;
  async function serve(req, res) {
    check(req.method === "POST" && !signal.aborted);
    let size = 0;
    const chunks = [];
    for await (const chunk of req) {
      size += chunk.length;
      check(size <= (kind === "sandbox" ? 524288 : 8 * 1024 * 1024));
      chunks.push(chunk);
    }
    const data = Buffer.concat(chunks);
    res.setHeader("connection", "close");
    if (kind === "sandbox") {
      check(req.url === "/v1/tools" && req.headers.authorization === `Bearer ${localToken}`);
      if (session.demand && (!session.workspace || !operation())) {
        session.pending ??= bind(session, signal).finally(() => { session.pending = null; });
        await session.pending;
      }
      const {tool, arguments: args} = JSON.parse(data);
      const path = args.path?.replace(/^\/workspace\/repo\//, "");
      let result = {exit_code: 0, stdout: "", stderr: ""};
      if (tool === "bash") {
        const output = await operation("exec_bounded", {command: ["/bin/sh", "-c", args.command],
          max_output_bytes: 48000, timeout_ms: 120000});
        result = {exit_code: output.exit_code, stdout: output.stdout, stderr: output.stderr};
      } else if (tool === "read") result.stdout = (await operation("read_file", {path})).content;
      else if (tool === "write") await operation("write_file", {path, content: args.content});
      else if (tool === "edit") {
        check(typeof args.oldText === "string" && args.oldText && typeof args.newText === "string");
        const original = (await operation("read_file", {path})).content;
        const parts = original.split(args.oldText);
        check(parts.length === 2);
        await operation("write_file", {path, content: parts.join(args.newText)});
      } else check(false);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(result));
      return;
    }
    const response = await call(socket, `/${kind}`, {lease, path: req.url.split("?", 1)[0], payload: data.toString("base64"),
      session: req.headers["mcp-session-id"]}, signal);
    res.statusCode = response.statusCode;
    for (const name of ["content-type", "mcp-session-id"])
      if (response.headers[name]) res.setHeader(name, response.headers[name]);
    await pipeline(response, res);
  }
  const server = createServer((req, res) => serve(req, res).catch(() => {
    if (res.headersSent) res.destroy();
    else res.writeHead(400).end();
  }));
  server.maxRequestsPerSocket = 1;
  server.on("upgrade", (_, socket) => socket.destroy());
  return server;
}

export function harnesses(env, operation) {
  if (!env.AP_HOST_SOCKET) return;
  const socket = env.AP_HOST_SOCKET;
  const template = JSON.parse(readFileSync(env.AP_HOST_TEMPLATE, "utf8"));
  check(/^ap-guest-[a-f0-9]+$/.test(template.name) && template.created && template.marker &&
    Object.keys(modes).every(name => /^sha256:[a-f0-9]{64}$/.test(template.images[name])));
  const origin = new URL(env.AP_CONTROL_ORIGIN);
  check(socket.startsWith("/") && origin.origin === env.AP_CONTROL_ORIGIN &&
    (origin.protocol === "https:" || (origin.protocol === "http:" && origin.hostname === "127.0.0.1")));
  const dir = join(env.STATE_DIRECTORY, "sessions");
  mkdirSync(dir, {recursive: true, mode: 0o700});
  const active = new Map();
  const retention = Number(env.AP_SESSION_DAYS ?? 7);
  check(Number.isSafeInteger(retention) && retention >= 1 && retention <= 365);
  let nextSweep = 0;
  function sweep() {
    const now = Date.now();
    if (now < nextSweep) return;
    for (const name of readdirSync(dir)) {
      if (!/^[a-f0-9]{64}(\.tmp)?$/.test(name)) continue;
      const path = join(dir, name);
      if ([...active.values()].some(s => path === s.path || path === s.path + ".tmp")) continue;
      if (name.endsWith(".tmp") || statSync(path).mtimeMs < now - retention * 86400000) unlinkSync(path);
    }
    nextSweep = now + 3600000;
  }
  async function prepare(p, inventory, signal) {
    const lease = p.harness_grant;
    const response = await call(socket, "/session", {lease}, signal);
    const parts = [];
    for await (const part of response) parts.push(part);
    check(response.statusCode === 200);
    const {claims, generation, repository, thinking_level, files = {}, workspace, servers, binding, demand} = JSON.parse(Buffer.concat(parts));
    const {harness, interface: mode, session_id: id, model_id, project, compartment, sub, exp} = claims;
    const auth = p.guest_bootstrap?.guest_auth;
    const url = `${origin.origin}/v1/harnesses/${sub}/guest`;
    requireValid(Object.hasOwn(modes, harness) && modes[harness].includes(mode), "unsupported_operation");
    check(p.harness_id === sub && p.session_id === id && p.expires_at === exp && p.harness === harness &&
      p.interface === mode && p.model_id === model_id && p.project === project && p.compartment === compartment &&
      p.sandbox_id === (claims.sandbox_id ?? undefined) && p.resources?.cpus === 1 && p.resources.memory_mib === 1536 &&
      claims.cpus === 1 && claims.memory_mib === 1536 && (!p.operation_id || claims.jti === p.operation_id) &&
      /^[\w-]{43}$/.test(auth) && p.guest_bootstrap.control_url === url);
    const vm = inventory.find(v => v.name === template.name && v.tags.includes("ap-harness-template") &&
      v.info.createdAt === template.created && v.info.comment === template.marker && v.info.status === "paused");
    const image = template.images[harness];
    check(vm && /^[a-f0-9]{32}$/.test(id) && /^sha256:[a-f0-9]{64}$/.test(image));
    for (const [name, value] of Object.entries(files))
      check(typeof value === "string" && !["session.json", "session.token"].includes(name) &&
        !/[\\\x00-\x1f]/.test(name) && !name.split("/").some(s => !s || s === "." || s === ".."));
    const localToken = randomBytes(48).toString("base64url");
    const config = {session_id: id.replace(/^(.{8})(.{4})(.{4})(.{4})(.*)$/, "$1-$2-$3-$4-$5"),
      project, repository, thinking_level, model_id, sandbox: !!workspace || demand,
      model_url: "http://127.0.0.1:18267" + (harness === "claude" ? "" : "/v1")};
    const sockets = ["control", "model"];
    if (workspace || demand) {
      check(!workspace || (/^[a-f0-9]{32}$/.test(workspace) && workspace !== sub));
      sockets.push("sandbox");
      files["session.token"] = localToken;
    }
    if (servers.length) {
      sockets.push("mcp");
      Object.assign(config, {mcp_url: "http://127.0.0.1:18268/mcp", mcp_servers: servers});
    }
    files["session.json"] = JSON.stringify(config);
    const owner = createHash("sha256").update(JSON.stringify([id, project, compartment, harness])).digest("hex");
    const path = join(dir, owner);
    check(![...active.values()].some(s => s.path === path));
    const record = existsSync(path) ? JSON.parse(readFileSync(path)) : null;
    check(!record || record.generation < generation);
    return {vm, path, generation, restore: record && Buffer.from(record.data, "base64"),
      auth, url, lease, localToken, socket, claims, workspace, binding, demand,
      spec: {image, harness, interface: mode, files, sockets, expires: exp}};
  }

  async function launch(vm, session, startup) {
    const {claims, auth, url, spec, path, generation, restore} = session;
    const id = claims.sub;
    check(![...active.values()].some(s => s.path === path));
    if (existsSync(path)) check(JSON.parse(readFileSync(path)).generation < generation);
    const control = new AbortController();
    const signal = AbortSignal.any([control.signal, AbortSignal.timeout(Math.max(1, claims.exp * 1000 - Date.now()))]);
    const send = async (action, body) => {
      const response = await fetch(`${url}/${action}`, {method: "POST", redirect: "error",
        headers: {authorization: `Bearer ${auth}`, "content-type": "application/json"},
        body: JSON.stringify(body), signal: AbortSignal.any([signal, AbortSignal.timeout(10000)])});
      check(response.ok);
      return response.json();
    };
    let queue = Buffer.alloc(0), eof = false, exit, guest;
    const stop = () => control.abort();
    startup.addEventListener("abort", stop, {once: true});
    const state = {path, stop};
    active.set(id, state);
    try {
      guest = await hostGuest(vm, spec, {
        restore,
        output(bytes) {
          if (!bytes.length) eof = true;
          check(queue.length + bytes.length <= 2097152);
          queue = Buffer.concat([queue, bytes]);
        },
        exit(code) { exit = code; },
        connection(kind, stream) {
          endpoint(kind, session, (op, params) => operation(session, op, params, signal), signal)
            .emit("connection", stream);
        },
      }, signal);
      guest.run.catch(stop);
      await send("ready", {});
      startup.throwIfAborted();
    } catch (err) {
      stop();
      active.delete(id);
      throw err;
    } finally {
      startup.removeEventListener("abort", stop);
    }
    async function pump() {
      let inputClosed = false;
      while (!signal.aborted) {
        const chunk = queue.subarray(0, 45000);
        queue = queue.subarray(chunk.length);
        const reply = await send("exchange", {output: chunk.toString("base64url"), eof: eof && !queue.length});
        if (reply.stop || state.stopping) {
          if (exit === undefined) await guest.stop();
          break;
        }
        if (exit !== undefined && !queue.length) break;
        if (reply.input) await guest.input(Buffer.from(reply.input, "base64url"));
        if (reply.eof && !inputClosed) {
          await guest.input("");
          inputClosed = true;
        }
        if (!queue.length) await delay(75, null, {signal});
      }
      await guest.run;
      const uid = spec.harness === "claude" ? 65532 : 1000;
      const archive = await vm.ssh(`sudo -n setpriv --reuid=${uid} --regid=${uid} --clear-groups -- tar czf - -C /var/lib/ap-data .`,
        {signal, maxOutputBytes: 32 * 1024 * 1024});
      check(archive.exitCode === 0 && archive.stdoutBytes.length < 32 * 1024 * 1024);
      writeFileSync(path + ".tmp", JSON.stringify({generation, data: Buffer.from(archive.stdoutBytes).toString("base64")}),
        {mode: 0o600, flush: true});
      renameSync(path + ".tmp", path);
      if (!state.stopping) await send("exit", {exit_code: exit ?? 1});
    }
    state.done = pump().catch(async () => {
      state.failed = true;
      if (!state.stopping) await send("exit", {exit_code: 1}).catch(() => {});
    }).finally(() => { stop(); active.delete(id); });
  }
  async function close(id) {
    const state = active.get(id);
    if (!state) return;
    state.stopping = true;
    const timer = setTimeout(state.stop, 20000);
    try { await state.done; } finally { clearTimeout(timer); }
    requireValid(!state.failed, "guest_operation_failed");
  }
  async function health(inventory) {
    check(inventory.some(v => v.name === template.name && v.tags.includes("ap-harness-template") &&
      v.info.createdAt === template.created && v.info.comment === template.marker && v.info.status === "paused"));
    await new Promise((resolve, reject) => {
      const req = request({socketPath: socket, path: "/health", signal: AbortSignal.timeout(3000)}, res => {
        res.resume();
        if (res.statusCode === 204) resolve();
        else reject(Error("Gateway not ready"));
      });
      req.on("error", reject).end();
    });
    return template.name;
  }
  return {prepare, launch, close, active, sweep, health};
}
