import { createConnection } from "node:net";
import { join } from "node:path";
import { mkdirSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { requireValid } from "./machines.mjs";

const denied = "unauthorized_operation";

async function check(path, request) {
  const socket = createConnection({ path, signal: AbortSignal.timeout(4000) });
  try {
    socket.write(JSON.stringify(request) + "\n");
    let response = "";
    for await (const part of socket) {
      response += part;
      if (response.length > 8) return false;
    }
    return response === "ok\n";
  } catch {
    return false;
  } finally {
    socket.destroy();
  }
}

export function credentials(env) {
  const path = env.AP_BROKER_VERIFY_SOCKET;
  if (!path) return null;
  requireValid(path.startsWith("/"));
  const dir = join(env.STATE_DIRECTORY, "consumed");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const requireAll = env.AP_REQUIRE_SEALED === "all";
  requireValid(!env.AP_REQUIRE_SEALED || ["all", "create"].includes(env.AP_REQUIRE_SEALED));
  return {
    async authorize(params) {
      const { operation, operation_id, compartment, sealed_operation_credential: envelope } = params;
      const sandbox_id = params.harness_id ?? params.sandbox_id;
      if (!("sealed_operation_credential" in params)) {
        requireValid(!requireAll && !["create", "prepare_image", "place_harness"].includes(operation), denied);
        return;
      }
      const now = Math.floor(Date.now() / 1000);
      requireValid(envelope?.surface === "exedev" && envelope.operation === operation &&
        typeof sandbox_id === "string" && sandbox_id === envelope.sandbox_id &&
        typeof envelope.jti === "string" && /^[0-9a-f]{32}$/.test(envelope.jti) &&
        Number.isSafeInteger(envelope.exp) && envelope.exp > now && envelope.exp <= now + 60, denied);
      requireValid(await check(path, { operation, sandbox_id, operation_id, compartment, harness: !!params.harness_id, envelope }), denied);
      requireValid(envelope.exp * 1000 > Date.now(), denied);
      try {
        writeFileSync(join(dir, `${envelope.exp}-${envelope.jti}`), "", { flag: "wx", mode: 0o600, flush: true });
      } catch {
        requireValid(false, denied);
      }
    },
    sweep() {
      for (const file of readdirSync(dir)) {
        const match = /^(\d+)-[a-f0-9]{32}$/.exec(file);
        if (match && Number(match[1]) * 1000 < Date.now() - 60000) unlinkSync(join(dir, file));
      }
    },
  };
}
