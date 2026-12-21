import { readFileSync, existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { exedev } from "@exedev/sdk";
import { provider } from "../provider.mjs";
import assert from "node:assert/strict";

if (process.env.AP_EXE_LIVE !== "1") throw Error("requires an isolated controller");
const dir = process.argv[2];
const preview_grant = readFileSync(0, "utf8");
const { sub: sandbox_id, project, compartment, port, session_id } = JSON.parse(Buffer.from(preview_grant.split(".")[1], "base64url"));
const api = exedev({token:readFileSync(process.env.AP_TEST_CREDENTIAL,"utf8").trim()});
const backend = provider(api, { STATE_DIRECTORY: dir, AP_PREVIEW_DIR: dir, AP_PREVIEW_TUNNEL_ADDR: `unix://${dir}/gateway` });
const call = (operation, params) => backend.request({ surface_id:"exedev", sandbox_id, operation, ...params });
try {
  await call("create", {project, compartment, session_id, expires_at:Math.floor(Date.now()/1000)+240});
  const service = [{ name:"docs",command:`python3 -m http.server ${port}`,ready_cmd:`curl -fsS http://127.0.0.1:${port}/` }];
  await call("write_file",{path:"proof",content:"preview-ok"});
  assert.equal((await call("exec_bounded",{command:["ap-services","start",JSON.stringify(service)]})).exit_code,0);
  await assert.rejects(call("preview_tunnel",{port:port+1,preview_grant}),/unauthorized/);
  await call("preview_tunnel",{port,preview_grant});
  process.stdout.write("1");
  const deadline=Date.now()+20000;
  while(!existsSync(`${dir}/done`) && Date.now()<deadline) await delay(100);
} finally { await call("terminate"); }
