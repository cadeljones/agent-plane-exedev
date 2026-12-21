import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, createCipheriv, randomBytes, sign, createHmac } from "node:crypto";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, request } from "node:http";
import { once } from "node:events";
import { runtime } from "../runtime-host.mjs";

test("signed runtime restricts routes and returns proofs rather than credentials", async t => {
  const root = mkdtempSync(join(tmpdir(), "ap-host-"));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const {privateKey, publicKey} = generateKeyPairSync("ed25519");
  const key = randomBytes(32), iv = randomBytes(12);
  writeFileSync(join(root, "host.key"), key.toString("hex"));
  writeFileSync(join(root, "lease.pub"), publicKey.export({type:"spki", format:"pem"}));
  const sub = "1".repeat(32), now = Math.floor(Date.now()/1000);
  const model_token = randomBytes(64).toString("base64url");
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(`ap-harness-v1:exedev:${sub}`));
  const identity = {generation:1, model_token, mcp_tokens:{docs:"ap_mcp_private"}};
  const sealed = Buffer.concat([iv, cipher.update(JSON.stringify(identity)), cipher.final(), cipher.getAuthTag()]).toString("base64url");
  function grant(overrides = {}) {
    const b64 = value => Buffer.from(JSON.stringify(value)).toString("base64url");
    const body = b64({aud:"exedev", sub, jti:sub, session_id:sub, harness:"pi", model_id:"fixture",
      iat:now-1, exp:now+60, sealed, ...overrides});
    const data = `${b64({alg:"EdDSA",typ:"ap-harness+jwt"})}.${body}`;
    return `${data}.${sign(null, Buffer.from(data), privateKey).toString("base64url")}`;
  }
  const socketPath = join(root,"host"), gateway = join(root,"gateway");
  const calls = [];
  const upstream = createServer((req,res) => {
    calls.push([req.url,req.headers.authorization]);
    req.resume();
    res.end("ok");
  });
  const server = runtime({AP_HOST_KEYS:root, AP_MODEL_SOCKET:gateway, AP_MCP_SOCKET:gateway});
  for (const [s,path] of [[upstream,gateway],[server,socketPath]]) {
    s.listen(path);
    await once(s,"listening");
    t.after(() => s.close());
  }
  const lease = grant();
  const payload = Buffer.from('{"model":"fixture"}').toString("base64");
  function post(path, args = {}) {
    return new Promise((resolve,reject) => {
      const req = request({socketPath, path, method:"POST", agent:false}, res => {
        let text = "";
        res.on("data", data => {text += data;});
        res.on("end", () => resolve([res.statusCode,text]));
      });
      req.on("error",reject).end(JSON.stringify({lease,payload,...args}));
    });
  }
  for (const invalid of [lease+"z",grant({exp:now}),grant({aud:"other"}),grant({sub:"2".repeat(32)})])
    assert.deepEqual(await post("/session",{lease:invalid}),[403,""]);
  const [status,text] = await post("/session");
  assert.equal(status,200);
  assert.deepEqual(JSON.parse(text).servers,["docs"]);
  for (const secret of [model_token,sealed,"ap_mcp_private"]) assert.ok(!text.includes(secret));
  assert.deepEqual(await post("/model",{path:"/v1/responses"}),[403,""]);
  assert.deepEqual(await post("/mcp",{path:"/mcp/other"}),[403,""]);
  assert.deepEqual(await post("/mcp",{path:"/mcp/docs"}),[200,"ok"]);
  assert.deepEqual(await post("/mcp",{path:"/mcp"}),[200,"ok"]);
  assert.deepEqual(await post("/model",{path:"/v1/chat/completions"}),[200,"ok"]);
  assert.equal(calls.length,3);
  assert.deepEqual(calls[0],["/mcp/docs","Bearer ap_mcp_private"]);
  assert.deepEqual(calls[1],calls[0]);
  const [,issued,nonce,proof] = calls[2][1].split(".");
  assert.equal(calls[2][0],`/v1/harnesses/${sub}/chat/completions`);
  assert.equal(proof,createHmac("sha256",model_token)
    .update(`ap-model-request-v1\n${sub}\nchat/completions\nfixture\n${issued}\n${nonce}`).digest("hex"));
});
