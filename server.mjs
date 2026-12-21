import { createServer } from "node:net";
import { chmodSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { exedev } from "@exedev/sdk";
import { provider, computeOperations } from "./provider.mjs";
import { credentials } from "./credentials.mjs";

function failure(id, reason_code, code = -32000) {
  const source = reason_code === "source_unavailable";
  const message = source ? "Repository or ref unavailable" : "exe.dev operation failed";
  return { jsonrpc: "2.0", id, error: { code, message, data: {
    reason_code: source ? "invalid_parameters" : reason_code, message,
    corrective_action: source ? "Configure an approved GitHub repository, a local Git mirror, or a staged source archive." :
      "Check surface configuration and worker inventory.",
  } } };
}

export async function dispatch(backend, request, signal) {
  const { jsonrpc, id, method, params } = request ?? {};
  if (jsonrpc !== "2.0" || !["number", "string"].includes(typeof id) ||
      typeof method !== "string") return failure(null, "invalid_request", -32600);
  const operations = backend?.advertised ?? computeOperations;
  if (method === "surface.capabilities" && params?.surface_id === "exedev" && params.health && backend.health) {
    try { return {jsonrpc, id, result: {operations, template: await backend.health()}}; }
    catch { return failure(id, "harness_runtime_unavailable"); }
  }
  if (method === "surface.capabilities" && (!params?.surface_id || params.surface_id === "exedev"))
    return { jsonrpc, id, result: { operations } };
  const op = method.slice("surface.".length);
  if (!method.startsWith("surface.") || !operations.includes(op))
    return failure(id, "unsupported_operation", -32601);
  if (params?.operation !== op || params.surface_id !== "exedev" ||
      ("harness_id" in params && !(operations.includes("place_harness") &&
        (op === "place_harness" || (op === "terminate" && params.harness_id === params.sandbox_id)))) ||
      "runtime_control" in params ||
      ("sealed_operation_credential" in params && !backend.credentials))
    return failure(id, "unauthorized_operation");
  try {
    await backend.credentials?.authorize(params);
    const { sealed_operation_credential, ...input } = params;
    return { jsonrpc, id, result: await backend.request(input, signal) };
  } catch (err) {
    return failure(id, err.reason ?? "surface_unreachable");
  }
}

export function listen(backend, path) {
  const server = createServer(socket => {
    const controller = new AbortController();
    socket.once("close", () => controller.abort());
    socket.on("error", () => socket.destroy());
    socket.setTimeout(5000, () => socket.destroy());
    socket.setEncoding("utf8");
    let input = "";
    socket.on("data", async function receive(chunk) {
      input += chunk;
      if (Buffer.byteLength(input) > 1048576) return socket.destroy();
      if (!input.includes("\n")) return;
      socket.off("data", receive);
      socket.setTimeout(0);
      try {
        const response = await dispatch(backend, JSON.parse(input), controller.signal);
        socket.end(JSON.stringify(response) + "\n");
      } catch {
        socket.end(JSON.stringify(failure(null, "invalid_parameters", -32700)) + "\n");
      }
    });
  });
  server.maxConnections = 32;
  return server.listen(path, () => chmodSync(path, 0o600));
}

if (import.meta.main) {
  process.umask(0o077);
  const env = process.env;
  const token = readFileSync(join(env.CREDENTIALS_DIRECTORY, "exe-token"), "utf8").trim();
  if (!token) throw Error("Missing controller credential");
  const backend = provider(exedev({ token }), env);
  if (env.AP_REQUIRE_SEALED && !env.AP_BROKER_VERIFY_SOCKET) throw Error("Missing broker verifier");
  backend.credentials = credentials(env);
  const sweep = async () => {
    try {
      await backend.sweep();
      backend.credentials?.sweep();
    } catch {
      console.error("Worker reconciliation pending");
    }
  };
  await sweep();
  setInterval(sweep, 5000).unref();
  listen(backend, join(env.RUNTIME_DIRECTORY, "provider.sock"));
}
