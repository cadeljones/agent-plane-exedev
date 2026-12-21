// Run as the trusted harness runtime, separate from the compute provider.
// Only this process needs the harness host key and gateway sockets.
import { createDecipheriv, createHash, createHmac, createPublicKey, randomBytes, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { createServer, request } from "node:http";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";

const now = () => Math.floor(Date.now() / 1000);
function check(ok) { if (!ok) throw Error("Invalid harness request"); }

function open(lease, key, hostKey) {
  check(typeof lease === "string" && lease.length <= 524288 && /^[\w-]+\.[\w-]+\.[\w-]+$/.test(lease));
  const [h, b, s] = lease.split(".");
  check(verify(null, Buffer.from(`${h}.${b}`), key, Buffer.from(s, "base64url")));
  const header = JSON.parse(Buffer.from(h, "base64url"));
  check(header.alg === "EdDSA" && header.typ === "ap-harness+jwt");
  const grant = JSON.parse(Buffer.from(b, "base64url"));
  check(grant.aud === "exedev" && [grant.sub, grant.session_id, grant.jti].every(id => /^[a-f0-9]{32}$/.test(id)) &&
    Number.isSafeInteger(grant.iat) && Number.isSafeInteger(grant.exp) &&
    grant.iat <= now() && now() < grant.exp && grant.exp - grant.iat <= 3600);
  const bytes = Buffer.from(grant.sealed, "base64url");
  const cipher = createDecipheriv("aes-256-gcm", hostKey, bytes.subarray(0, 12));
  cipher.setAAD(Buffer.from(`ap-harness-v1:${grant.aud}:${grant.sub}`));
  cipher.setAuthTag(bytes.subarray(-16));
  const identity = JSON.parse(Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()]));
  check(Number.isSafeInteger(identity.generation) && identity.generation > 0 &&
    /^[\w-]{86}$/.test(identity.model_token));
  return {grant, identity};
}

export function runtime(env) {
  const root = env.AP_HOST_KEYS;
  const key = createPublicKey(readFileSync(join(root, "lease.pub")));
  const hostKey = Buffer.from(readFileSync(join(root, "host.key"), "utf8").trim(), "hex");
  check(key.asymmetricKeyType === "ed25519" && hostKey.length === 32 && env.AP_MODEL_SOCKET?.startsWith("/"));
  async function handle(req, res) {
    if (req.method === "GET" && req.url === "/health") {
      const sockets = [env.AP_MODEL_SOCKET, env.AP_DISPATCHER_SOCKET, env.AP_MCP_SOCKET].filter(Boolean);
      await Promise.all(sockets.map(path => new Promise((resolve, reject) => {
        check(path.startsWith("/"));
        const client = createConnection({path, signal: AbortSignal.timeout(1500)});
        client.once("error", reject).once("connect", () => {
          client.destroy();
          resolve();
        });
      })));
      res.writeHead(204).end();
      return;
    }
    check(req.method === "POST");
    let size = 0;
    const chunks = [];
    for await (const part of req) {
      size += part.length;
      check(size <= 12 * 1024 * 1024);
      chunks.push(part);
    }
    const {lease, path, payload, session, after} = JSON.parse(Buffer.concat(chunks));
    const {grant, identity} = open(lease, key, hostKey);
    const demand = !!identity.demand_key;
    const digest = value => createHash("sha256").update(value).digest("hex");
    if (req.url === "/workspace") {
      check(demand && env.AP_DISPATCHER_SOCKET?.startsWith("/") && /^(new|[a-f0-9]{32})$/.test(after));
      const issued = now();
      const proof = createHmac("sha256", identity.demand_key)
        .update(`ap-workspace-demand-v1\n${grant.sub}\n${after}\n${issued}`).digest("hex");
      const response = await new Promise((resolve, reject) => {
        const call = request({socketPath: env.AP_DISPATCHER_SOCKET, method: "POST", agent: false,
          path: `/v1/harnesses/${grant.sub}/workspace`, signal: AbortSignal.timeout(60000),
          headers: {authorization: `Bearer v1.${issued}.${after}.${proof}`, "content-type": "application/json"}}, resolve);
        call.once("error", reject).end("{}");
      });
      let data = "";
      for await (const chunk of response) {
        data += chunk;
        check(data.length <= 16384);
      }
      check(response.statusCode === 200 && grant.exp > now());
      const {sandbox_id, status} = JSON.parse(data);
      check(/^[a-f0-9]{32}$/.test(sandbox_id));
      const token = createHmac("sha512", identity.handoff_key).update(`ap-workspace-v1:${sandbox_id}`).digest("base64url");
      res.end(JSON.stringify({workspace: sandbox_id, status, binding: digest(token)}));
      return;
    }
    if (req.url === "/session") {
      const {generation, repository, thinking_level, files, current_sandbox, mcp_tokens} = identity;
      const workspace = grant.sandbox_id ?? current_sandbox;
      check(!identity.tool_token || workspace || demand);
      check(!demand || (identity.handoff_key && identity.tool_token && env.AP_DISPATCHER_SOCKET));
      check(!workspace || (identity.workspace_token && identity.tool_token));
      const servers = Object.keys(mcp_tokens ?? {});
      check(!servers.length || env.AP_MCP_SOCKET);
      const {sealed, ...claims} = grant;
      res.end(JSON.stringify({claims, generation, repository, thinking_level, files, workspace, servers, demand,
        binding: workspace ? digest(identity.workspace_token) : undefined}));
      return;
    }
    const body = Buffer.from(payload, "base64");
    check(body.length <= 8 * 1024 * 1024);
    let socketPath, target, authorization;
    const headers = {"content-type": "application/json", "content-length": body.length, connection: "close"};
    if (req.url === "/model") {
      const route = path.slice(4);
      const allowed = {pi: ["messages", "chat/completions"], claude: ["messages"],
        codex: ["responses"]};
      check(path.startsWith("/v1/") && allowed[grant.harness]?.includes(route));
      const model = JSON.parse(body).model || grant.model_id;
      check(typeof model === "string" && /^[!-~]{1,200}$/.test(model));
      const issued = now(), nonce = randomBytes(16).toString("hex");
      const proof = createHmac("sha256", identity.model_token)
        .update(`ap-model-request-v1\n${grant.sub}\n${route}\n${model}\n${issued}\n${nonce}`).digest("hex");
      authorization = `v1.${issued}.${nonce}.${proof}`;
      target = `/v1/harnesses/${grant.sub}/${route}`;
      socketPath = env.AP_MODEL_SOCKET;
    } else {
      const names = Object.keys(identity.mcp_tokens ?? {});
      if (req.url === "/mcp" && path === "/mcp" && names.length === 1) {
        target = `/mcp/${names[0]}`;
      } else target = path;
      check(req.url === "/mcp" && /^\/mcp\/[A-Za-z0-9][\w.-]{0,127}$/.test(target));
      authorization = identity.mcp_tokens?.[target.slice(5)];
      check(typeof authorization === "string" && authorization.startsWith("ap_mcp_"));
      socketPath = env.AP_MCP_SOCKET;
      headers.accept = "application/json, text/event-stream";
      if (session) headers["mcp-session-id"] = session;
    }
    check(socketPath?.startsWith("/"));
    headers.authorization = `Bearer ${authorization}`;
    const upstream = await new Promise((resolve, reject) => {
      const call = request({socketPath, method: "POST", path: target, headers, agent: false,
        signal: AbortSignal.timeout(Math.max(1, Math.min(300000, grant.exp * 1000 - Date.now())))}, resolve);
      res.once("close", () => call.destroy());
      call.once("error", reject).end(body);
    });
    res.statusCode = upstream.statusCode;
    for (const name of ["content-type", "mcp-session-id"])
      if (upstream.headers[name]) res.setHeader(name, upstream.headers[name]);
    await pipeline(upstream, res);
  }
  return createServer((req, res) => handle(req, res).catch(() => {
    if (res.headersSent) res.destroy();
    else res.writeHead(403).end();
  }));
}

if (import.meta.main) {
  process.umask(0o077);
  runtime(process.env).listen(process.env.AP_HOST_SOCKET);
}
