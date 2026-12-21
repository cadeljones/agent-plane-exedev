import { createServer } from "node:net";
import { chmodSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { exedev } from "@exedev/sdk";
import { provider, workloadLimit } from "./provider.mjs";

export function listen(backend, path) {
  const server = createServer((socket) => {
    socket.on("error", () => socket.destroy());
    socket.setTimeout(13000, () => socket.destroy());
    socket.setEncoding("utf8");
    let text = "";
    async function receive(chunk) {
      text += chunk;
      if (text.length > 230000) return socket.destroy();
      if (!text.includes("\n")) return;
      socket.off("data", receive);
      try {
        const params = JSON.parse(text);
        const limit = workloadLimit(params);
        const client = new AbortController();
        if (limit) {
          socket.setTimeout(limit + 13000);
          socket.once("close", () => client.abort());
        } else socket.pause();
        const reply = await backend.request(params, client.signal);
        socket.end(JSON.stringify(reply));
      } catch {
        socket.destroy();
      }
    }
    socket.on("data", receive);
  });
  server.maxConnections = 8;
  return server.listen(path, () => chmodSync(path, 0o600));
}

if (import.meta.main) {
  process.umask(0o077);
  const { RUNTIME_DIRECTORY, STATE_DIRECTORY, CREDENTIALS_DIRECTORY } =
    process.env;
  const token = readFileSync(
    join(CREDENTIALS_DIRECTORY, "exe-token"),
    "utf8",
  ).trim();
  if (!token || /\s/.test(token))
    throw new Error("Missing or invalid exe-token file");
  const backend = provider(
    exedev({ token }),
    STATE_DIRECTORY,
    Date.now,
    Number(process.env.AP_MAX_WORKERS ?? 1),
  );
  const sweep = () =>
    backend
      .sweep()
      .catch(() => console.error("Cleanup deferred; check tagged inventory."));
  await sweep();
  setInterval(sweep, 30000);
  listen(backend, join(RUNTIME_DIRECTORY, "provider.sock"));
}
