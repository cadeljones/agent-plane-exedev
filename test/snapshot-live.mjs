import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { exedev } from "@exedev/sdk";
import { provider } from "../provider.mjs";
import { dispatch } from "../server.mjs";

if (process.argv[2] !== "--live") throw Error("Requires --live on an isolated controller");
const env = process.env;
const api = exedev({ token: readFileSync(`${env.CREDENTIALS_DIRECTORY}/exe-token`, "utf8").trim() });
const workers = async () => (await api.ls()).filter(v => v.tags.includes("ap-native-worker"));
assert.equal((await workers()).length, 0);
let backend = provider(api, env);
async function call(operation, sandbox_id, args = {}) {
  const request = { id: randomUUID(), jsonrpc: "2.0", method: `surface.${operation}`,
    params: { surface_id: "exedev", operation, sandbox_id, ...args } };
  const reply = await dispatch(backend, request);
  if (reply.error) throw Error(`${operation}: ${reply.error.data.reason_code}`);
  return reply.result;
}
const scope = { project: "demo", compartment: "personal", runtime: "exedev" };
const create = { ...scope, expires_at: Math.floor(Date.now() / 1000) + 360 };
const build = randomUUID(), clone = randomUUID(), next = randomUUID();
const owned = new Set([build, clone, next]);
let snapshot_id;
try {
  await call("create", build, create);
  await call("write_file", build, { path: "proof", content: build });
  ({ snapshot_id } = await call("snapshot", build, scope));
  owned.add(snapshot_id);
  console.log("sealed", snapshot_id);
  await call("terminate", build);
  backend = provider(api, env);
  await backend.sweep();
  assert.equal((await call("state", snapshot_id)).state, "stopped");
  await assert.rejects(call("create", clone, { ...create, snapshot_id, compartment: "other" }), /unauthorized/);
  await call("create", clone, { ...create, snapshot_id });
  assert.equal((await call("read_file", clone, { path: "proof" })).content, build);
  await call("write_file", clone, { path: "proof", content: "dirty" });
  await call("terminate", clone);
  await call("create", next, { ...create, snapshot_id });
  await call("terminate", snapshot_id, { snapshot_id });
  assert.equal((await call("read_file", next, { path: "proof" })).content, build);
  console.log("PASS restart, compartment check, independent clones, retirement");
} finally {
  for (const id of owned) await call("terminate", id).catch(e => console.error(e.message));
  const count = (await workers()).length;
  console.log("remaining workers:", count);
  assert.equal(count, 0);
}
