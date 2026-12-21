import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dispatch } from "../server.mjs";

const descriptor = JSON.parse(readFileSync(new URL("../surface.json", import.meta.url)));
const request = {
  jsonrpc: "2.0", id: 1, method: "surface.state",
  params: { surface_id: descriptor.id, operation: "state", sandbox_id: "first" },
};

test("the registered surface only advertises reachable compute operations", async () => {
  const response = await dispatch(null, { ...request, method: "surface.capabilities", params: {} });
  assert.deepEqual(response.result.operations, descriptor.operations);
  assert.ok(!response.result.operations.includes("place_harness"));
});

test("bad or credential-bearing calls never reach the controller", async () => {
  let calls = 0;
  const backend = { request() { calls++; } };
  for (const params of [{ operation: "terminate" }, { surface_id: "elsewhere" },
    { sealed_operation_credential: { ciphertext: "private-value" } }, { harness_id: "second" }]) {
    const response = await dispatch(backend, { ...request, params: { ...request.params, ...params } });
    assert.equal(response.error.data.reason_code, "unauthorized_operation");
    assert.equal(response.id, request.id);
    assert.ok(!JSON.stringify(response).includes("private-value"));
  }
  assert.equal(calls, 0);
});
