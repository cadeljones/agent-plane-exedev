import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { credentials } from "../credentials.mjs";
import { dispatch } from "../server.mjs";

const [fresh, old] = JSON.parse(readFileSync(`${process.env.STATE_DIRECTORY}/fixtures`));
let calls = 0;
const backend = { credentials: credentials(process.env), request(params) {
  assert.ok(!("sealed_operation_credential" in params));
  calls++;
  return { state: "running" };
} };
function call(envelope, extra = {}) {
  const params = { surface_id: "exedev", operation: "create", sandbox_id: "demo",
    operation_id: "op-123", compartment: "personal", ...extra };
  if (envelope) params.sealed_operation_credential = envelope;
  return dispatch(backend, { jsonrpc: "2.0", id: 1, method: `surface.${params.operation}`, params });
}
async function denied(...args) {
  const response = await call(...args);
  assert.equal(response.error?.data.reason_code, "unauthorized_operation");
  assert.ok(!JSON.stringify(response).includes(fresh.ciphertext));
}
await denied();
await denied(old);
await denied({ ...fresh, tag: "AAAAAAAAAAAAAAAAAAAAAA==" });
await denied({ ...fresh, exp: 1 });
await denied(fresh, { operation: "terminate" });
await denied(fresh, { sandbox_id: "other" });
await denied(fresh, { operation_id: "other" });
await denied(fresh, { compartment: "other" });
backend.credentials = credentials({ ...process.env, AP_REQUIRE_SEALED: "all",
  AP_BROKER_VERIFY_SOCKET: `${process.env.STATE_DIRECTORY}/unavailable.sock` });
await denied(fresh);
await denied(undefined, { operation: "state" });
backend.credentials = credentials(process.env);
assert.equal(calls, 0);
assert.equal((await call(fresh)).result?.state, "running");
backend.credentials = credentials(process.env);
await denied(fresh);
assert.equal(calls, 1);
console.log("PASS real broker envelope, rotation, binding, rejection and persistent replay check");
