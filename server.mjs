import { createServer } from "node:net";
import { chmodSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { exedev } from "@exedev/sdk";
import { provider } from "./provider.mjs";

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
      if (input.length > 1048576) return socket.destroy();
      if (!input.includes("\n")) return;
      socket.off("data", receive);
      socket.setTimeout(0);
      try {
        const result = await backend.request(JSON.parse(input), controller.signal);
        socket.end(JSON.stringify({ result }));
      } catch (err) {
        const reason_code = err.reason ?? "surface_unreachable";
        const message = "exe.dev operation failed";
        socket.end(JSON.stringify({ error: { code: -32000, message,
          data: { reason_code, message, corrective_action: "Check surface configuration and worker inventory." } } }));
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
  const sweep = () => backend.sweep().catch(() => console.error("Worker reconciliation pending"));
  await sweep();
  setInterval(sweep, 5000).unref();
  listen(backend, join(env.RUNTIME_DIRECTORY, "provider.sock"));
}
