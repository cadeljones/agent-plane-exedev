import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { exedev } from "@exedev/sdk";
import { provider } from "../provider.mjs";

if (process.argv[2] !== "--live") throw Error("Use --live and an approved OCI index digest");
const env = process.env;
const api = exedev({ token: readFileSync(`${env.CREDENTIALS_DIRECTORY}/exe-token`, "utf8").trim() });
const backend = provider(api, env);
const surface_id = "exedev";
const { image_id, ready } = await backend.request({ surface_id, operation: "prepare_image", image_digest: process.argv[3] });
assert.equal(ready, true);
const sandbox_id = randomUUID();
const call = (operation, params) => backend.request({ surface_id, sandbox_id, operation, ...params });
try {
  await call("create", { image_id, expires_at: Math.floor(Date.now() / 1000) + 180 });
  const result = await call("exec_bounded", { command: ["uname", "-m"] });
  assert.equal(result.stdout.trim(), "x86_64");
  console.log("PASS image probe, sandbox boot, command execution");
} finally {
  await call("terminate");
}
