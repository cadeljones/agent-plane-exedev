// Paid integration probe: isolated native runtime, ephemeral issuer, real model.
import {
  createCipheriv,
  createHash,
  createHmac,
  generateKeyPairSync,
  randomBytes,
  sign,
} from "node:crypto";
import { createServer, request } from "node:http";
import { spawn, execFileSync } from "node:child_process";
import {
  mkdtempSync,
  writeFileSync,
  existsSync,
  rmSync,
  mkdirSync,
  readFileSync,
  readdirSync,
} from "node:fs";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { exedev } from "@exedev/sdk";
if (process.argv[2] !== "--live")
  throw Error("Pass --live for paid compute and inference");
const home = process.env.HOME;
const driver = process.cwd() + "/driver";
const kind = process.argv[3] ?? "pi";
const [protocol, route, modelName, terminal] = {
  pi: ["rpc", "messages", "claude-sonnet-4-6", "agent_end"],
  codex: ["rpc", "responses", "gpt-6.1-sol", "turn.completed"],
  claude: ["stream-json", "messages", "claude-sonnet-4-6", "result"],
}[kind];
const dir = mkdtempSync("/tmp/ape-");
const host = "probe",
  project = "example/demo",
  compartment = "personal";
const id = () => randomBytes(16).toString("hex"),
  secret = () => randomBytes(64).toString("base64url");
const sandbox = id(),
  harness = id(),
  session = id(),
  auth = secret(),
  pane = secret(),
  model = secret(),
  workspace = secret();
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const hostKey = randomBytes(32);
const api = exedev({
  token: readFileSync(home + "/.config/ap-exedev/exe.token", "utf8").trim(),
});
const pin = JSON.parse(readFileSync(process.env.AP_SEED));
const workers = async () =>
  (await api.ls()).filter(
    (v) =>
      v.tags.includes(process.env.AP_WORKER_TAG || "agent-plane-worker") &&
      !(
        v.name === pin.name &&
        v.info.comment === pin.marker &&
        v.info.createdAt === pin.created &&
        v.info.status === "paused"
      ),
  );
assert.equal((await workers()).length, 0);
const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
function grant(typ, sub, fields) {
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    aud: host,
    sub,
    iat: now - 1,
    exp: now + 240,
    jti: id(),
    ...fields,
  };
  if (!fields) {
    delete claims.jti;
    claims.exp = now + 55;
  }
  const raw = enc({ alg: "EdDSA", typ }) + "." + enc(claims);
  return {
    lease:
      raw +
      "." +
      sign(null, Buffer.from(raw), privateKey).toString("base64url"),
  };
}
function call(path, body, token = auth, retries = 6) {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath: dir + "/runtime.sock",
        path: "/v1/" + path,
        method: body ? "POST" : "GET",
        headers: {
          authorization: "Bearer " + token,
          "content-type": "application/json",
        },
      },
      (res) => {
        let raw = "";
        res.on("data", (b) => (raw += b));
        res.on("end", () =>
          res.statusCode === 503 && !body && retries > 0
            ? resolve(
                delay(500).then(() => call(path, body, token, retries - 1)),
              )
            : res.statusCode === 200
              ? resolve(JSON.parse(raw))
              : reject(Error(`${path}: ${res.statusCode}`)),
        );
      },
    );
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}
let turns = 0;
const gateway = createServer(async (req, res) => {
  try {
    assert.equal(req.url, `/v1/harnesses/${harness}/${route}`);
    let body = "";
    req.setEncoding("utf8");
    for await (const chunk of req) body += chunk;
    const [version, time, nonce, proof] = req.headers.authorization
      .slice(7)
      .split(".");
    assert.equal(version, "v1");
    const { model: name } = JSON.parse(body);
    assert.equal(name, modelName);
    assert.equal(
      proof,
      createHmac("sha256", model)
        .update(
          `ap-model-request-v1\n${harness}\n${route}\n${name}\n${time}\n${nonce}`,
        )
        .digest("hex"),
    );
    assert.ok(++turns <= 6);
    const response = await fetch(`https://llm.int.exe.xyz/v1/${route}`, {
      method: "POST",
      body,
      headers: {
        "content-type": "application/json",
        "anthropic-version": "2023-06-01",
      },
      signal: AbortSignal.timeout(30000),
    });
    console.log("Model request", turns, response.status);
    if (!response.ok) {
      const detail = await response.clone().json().catch(() => ({}));
      console.log("Upstream rejection", detail.error?.type, detail.error?.param);
    }
    res.writeHead(response.status, {
      "content-type": response.headers.get("content-type"),
    });
    for await (const part of response.body) res.write(part);
    res.end();
  } catch (e) {
    console.error("Model exchange failed", e.name);
    res.writeHead(502);
    res.end();
  }
});
gateway.listen(dir + "/gateway.sock");
await once(gateway, "listening");
for (const d of ["harnesses", "sources/example", "fixture"])
  mkdirSync(`${dir}/${d}`, { recursive: true });
const challenge = id();
writeFileSync(dir + "/fixture/challenge", challenge);
execFileSync("tar", [
  "czf",
  dir + "/sources/example/demo.tar.gz",
  "-C",
  dir + "/fixture",
  ".",
]);
writeFileSync(
  dir + "/runtime.json",
  JSON.stringify({
    host_id: host,
    surface_driver: driver,
    max_cpus: 4,
    max_memory_mib: 8192,
  }),
);
writeFileSync(
  dir + "/broker.pem",
  publicKey.export({ format: "pem", type: "spki" }),
);
writeFileSync(dir + "/harnesses/host.key", hostKey.toString("hex"));
writeFileSync(dir + "/provisioner.token", auth);
const runtime = spawn(
  process.env.AP_RUNTIME || home + "/agent-plane/target/debug/ap-runtime",
  [dir],
  {
    stdio: "inherit",
    detached: true,
  },
);
async function ready(path) {
  for (let i = 0; i < 65; i++) {
    const r = await call(path);
    if (r.status === "running") return;
    if (r.status !== "starting")
      throw Error(`${path} ${r.status} ${r.stderr ?? ""}`);
    await delay(1000);
  }
  throw Error("Readiness timeout");
}
try {
  for (let i = 0; i < 60 && !existsSync(dir + "/runtime.sock"); i++)
    await delay(100);
  const space = {
    id: sandbox,
    session_id: session,
    project,
    compartment,
    token_sha256: createHash("sha256").update(workspace).digest("hex"),
  };
  await call(
    "sandboxes",
    grant("JWT", sandbox, {
      repository: project,
      workspace: space,
      cpus: 1,
      memory_mib: 2048,
    }),
  );
  await ready("sandboxes/" + sandbox);
  const tool = (command) =>
    call(`sandboxes/${sandbox}/tools`, {
      tool: "bash",
      arguments: { command },
    });
  assert.equal((await tool("cat challenge")).stdout, challenge);
  console.log("PASS signed workspace and native tool endpoint");
  const iv = randomBytes(12),
    cipher = createCipheriv("aes-256-gcm", hostKey, iv);
  cipher.setAAD(Buffer.from(`ap-harness-v1:${host}:${harness}`));
  const identity = {
    generation: 1,
    ...(kind === "pi" ? { thinking_level: "off" } : {}),
    pane_token: pane,
    model_token: model,
    workspace_token: workspace,
    tool_token: secret(),
    handoff_key: secret(),
  };
  const sealed = Buffer.concat([
    iv,
    cipher.update(JSON.stringify(identity)),
    cipher.final(),
    cipher.getAuthTag(),
  ]).toString("base64url");
  await call(
    "harnesses",
    grant("ap-harness+jwt", harness, {
      session_id: session,
      project,
      compartment,
      harness: kind,
      interface: protocol,
      model_id: modelName,
      sandbox_id: sandbox,
      cpus: 1,
      memory_mib: 1536,
      sealed,
    }),
  );
  await ready("harnesses/" + harness);
  const machines = await workers();
  assert.equal(machines.length, 2);
  console.log(
    `PASS signed ${kind} harness and separate VMs`,
    machines.map((v) => v.name),
  );
  const message =
    "Use the remote sandbox bash tool to run `cat challenge > answer && cat answer` and report the value.";
  let input = Buffer.from(
    JSON.stringify(
      kind === "claude"
        ? { type: "user", message: { role: "user", content: message } }
        : { type: "prompt", message, prompt: message },
    ) + "\n",
  ).toString("base64url");
  let offset = 0,
    text = "";
  for (let i = 0; i < 70; i++) {
    const frame = await call(
      `harnesses/${harness}/pane`,
      { input, offset, eof: false },
      pane,
    );
    input = "";
    offset = frame.offset;
    text += Buffer.from(frame.data, "base64url").toString();
    if (
      text.includes(`"type":"${terminal}"`) ||
      text.includes('"type":"turn.failed"') ||
      frame.closed
    )
      break;
  }
  console.log(
    "Pane events",
    text
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line).type;
        } catch {
          return "partial";
        }
      })
      .filter((s) => s !== "message_update")
      .slice(-18),
  );
  assert.ok(
    text.includes(challenge) &&
      text.includes(`"type":"${terminal}"`) &&
      turns >= 2,
  );
  assert.equal((await tool("cat answer")).stdout, challenge);
  console.log(
    "PASS live inference, pane stream, remote tool call and independent file verification",
  );
  await call(
    `harnesses/${harness}/suspend`,
    grant("ap-harness-suspend+jwt", harness),
  );
  // The external guest may use up to 30 seconds to transfer the last
  // checkpoint. Placement cleanup happens before publication of the result.
  const suspendDeadline = Date.now() + 45000;
  for (;;) {
    const status = (await call(`harnesses/${harness}`)).status;
    if (status === "suspended") break;
    assert.ok(
      Date.now() < suspendDeadline && status === "running",
      `Unexpected harness status: ${status}`,
    );
    await delay(500);
  }
  const sessions = `${dir}/sessions/${session}/data`;
  assert.ok(
    readdirSync(sessions, { recursive: true }).some(
      (name) => !name.endsWith(".lock"),
    ),
  );
  console.log("PASS suspended harness and persisted session files");
  async function suspend(key) {
    await call(`sandboxes/${key}/suspend`, grant("ap-suspend+jwt", key));
    for (let n = 0; n < 30; n++) {
      if ((await call(`sandboxes/${key}`)).status === "suspended") return;
      await delay(500);
    }
    throw Error("Suspension not confirmed");
  }
  await suspend(sandbox);
  const next = id();
  await call(
    "sandboxes",
    grant("JWT", next, {
      repository: project,
      workspace: {
        ...space,
        resume_from: sandbox,
        token_sha256: createHash("sha256").update(secret()).digest("hex"),
      },
      cpus: 1,
      memory_mib: 2048,
    }),
  );
  await ready("sandboxes/" + next);
  await assert.rejects(tool("pwd"));
  assert.equal(
    (
      await call(`sandboxes/${next}/tools`, {
        tool: "read",
        arguments: { path: "answer" },
      })
    ).stdout,
    challenge,
  );
  await suspend(next);
  assert.equal(
    (await call(`sandboxes/${next}/archive`, grant("ap-archive+jwt", next)))
      .status,
    "archived",
  );
  console.log(
    "PASS signed suspend/wake, stale placement rejection, disk retention and archive",
  );
} finally {
  // Upstream supervisors own their own process groups. Stop only the children
  // of this isolated runtime before removing its private state.
  try {
    const children = execFileSync(
      "ps",
      ["--ppid", String(runtime.pid), "-o", "pid="],
      { encoding: "utf8" },
    ).trim();
    for (const pid of children.split(/\s+/))
      if (
        Number(pid) > 1 &&
        readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("\0supervise\0")
      )
        process.kill(-Number(pid), "SIGTERM");
  } catch {}
  try {
    process.kill(-runtime.pid, "SIGTERM");
  } catch {}
  gateway.close();
  await delay(500);
  for (const key of [harness, sandbox]) {
    for (let i = 0; i < 6; i++) {
      try {
        execFileSync(driver, ["terminate", key], { input: "null", cwd: dir });
        break;
      } catch {
        await delay(1500);
      }
    }
  }
  rmSync(dir, { recursive: true, force: true });
  assert.equal((await workers()).length, 0);
  console.log("PASS zero remaining workers");
}
