// Accept only stdin. Never print a token, account names, or API error bodies.
import { exedev } from "@exedev/sdk";
import { homedir } from "node:os";
import { join } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";

process.umask(0o077);
let input = "";
for await (const chunk of process.stdin) input += chunk;
const token = input.trim();
if (!/^exe1\.[^\s]{1,8192}$/.test(token))
  throw Error("Expected a single exe.dev API token via stdin.");
try {
  await exedev({ token }).ls(undefined, { signal: AbortSignal.timeout(10000) });
} catch {
  throw Error("Could not verify inventory access. No credential saved.");
}
const dir = join(homedir(), ".config/ap-exedev");
mkdirSync(dir, { recursive: true, mode: 0o700 });
writeFileSync(join(dir, "exe.token"), token, { flag: "wx", mode: 0o600 });
console.log(
  "Inventory access verified. Credential installed, no VM requested.",
);
