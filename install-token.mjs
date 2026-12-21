// Accept only stdin. Report generator errors without dumping the response.
import { exedev } from "@exedev/sdk";
import { homedir } from "node:os";
import { join } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";

process.umask(0o077);
let input = "";
for await (const chunk of process.stdin) input += chunk;
function fail(message) {
  console.error(message);
  process.exit(1);
}
const raw = input.trim();
if (!raw) fail("No input received. Check the first SSH command.");
let token = raw;
if (raw.startsWith("{")) {
  let response;
  try {
    response = JSON.parse(raw);
  } catch {
    fail("Invalid JSON from SSH. Use generate-api-key --json.");
  }
  if (response.error) {
    const detail = typeof response.error === "string" ? response.error : response.error.message;
    const reason = String(detail || response.code || "unknown error")
      .replaceAll(response.token || "\0", "[redacted]")
      .replace(/exe\d+\.[^\s]+|Bearer\s+\S+|[A-Za-z0-9._~+/=-]{40,}/gi, "[redacted]")
      .replace(/[\x00-\x1f\x7f]/g, " ")
      .slice(0, 300);
    fail(`exe.dev: ${reason}`);
  }
  token = response.token;
}
if (typeof token !== "string" || !/^[\x21-\x7e]{1,8192}$/.test(token))
  fail("Expected a token or the JSON response from generate-api-key --json.");
try {
  await exedev({ token }).ls(undefined, { signal: AbortSignal.timeout(10000) });
} catch {
  fail("Could not verify inventory access. No credential saved.");
}
const dir = join(homedir(), ".config/ap-exedev");
mkdirSync(dir, { recursive: true, mode: 0o700 });
writeFileSync(join(dir, "exe.token"), token, { flag: "wx", mode: 0o600 });
console.log(
  "Inventory access verified. Credential installed, no VM requested.",
);
