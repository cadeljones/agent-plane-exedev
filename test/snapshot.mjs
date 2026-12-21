import { connect } from "node:net";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";

if (process.argv[2] !== "--live")
  throw Error("Pass --live to allocate paid VMs");
const build = randomUUID(),
  clone = randomUUID(),
  project = randomUUID();
async function call(sandbox_id, operation, fields = {}) {
  const socket = connect(
    `/run/user/${process.getuid()}/ap-exedev/provider.sock`,
  );
  socket.write(
    JSON.stringify({ sandbox_id, operation, surface_id: "exedev", ...fields }) +
      "\n",
  );
  let raw = "";
  for await (const chunk of socket) raw += chunk;
  const { result, error } = JSON.parse(raw);
  if (error) throw Error(error.data.reason_code);
  return result;
}
try {
  await call(build, "create", { project, role: "build" });
  const content = randomUUID();
  await call(build, "write_file", { path: "proof", content });
  await call(build, "snapshot", { project });
  await assert.rejects(
    call(build, "wake", { identity: clone }),
    /unauthorized_operation/,
  );
  await assert.rejects(
    call(clone, "create", { project: randomUUID(), snapshot_id: build }),
    /unauthorized_operation/,
  );
  await call(clone, "create", { project, snapshot_id: build });
  await call(build, "terminate");
  assert.equal(
    (await call(clone, "read_file", { path: "proof" })).content,
    content,
  );
  console.log(
    "PASS project isolation, immutable build and independent snapshot clone",
  );
} finally {
  for (const id of [clone, build]) await call(id, "terminate");
}
