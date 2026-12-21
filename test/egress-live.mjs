import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { exedev } from "@exedev/sdk";
import { provider } from "../provider.mjs";

if (process.argv[2] !== "--live") throw Error("Use an isolated controller and --live");
const env = process.env;
const api = exedev({ token: readFileSync(`${env.CREDENTIALS_DIRECTORY}/exe-token`, "utf8").trim() });
const backend = provider(api, env);
const sandbox_id = randomUUID();
const call = (operation, args = {}) => backend.request({ operation, surface_id: "exedev", sandbox_id, ...args });
const network = { mode: "allowlist", allow_hosts: ["registry.npmjs.org"], allow_patterns: [],
  allow_private: [], deny_cidrs: [] };
const apply = changes => call("egress_policy", { network: { ...network, ...changes } });
async function check(url, allowed, direct = false) {
  const result = await call("exec_bounded", { timeout_ms: 15000,
    command: ["curl", "-fsS", "--max-time", "10", "-o", "/dev/null", ...(direct ? ["--noproxy", "*"] : []), url] });
  assert.equal(result.exit_code === 0, allowed, `${url}: ${result.stderr}`);
}
const npm = "https://registry.npmjs.org/node/latest";
try {
  await call("create", { expires_at: Math.floor(Date.now() / 1000) + 240 });
  await check(npm, false);
  await apply({});
  await check(npm, true);
  await check(npm, false, true);
  await check("https://example.com", false);
  await call("suspend");
  await call("wake", { identity: randomUUID() });
  await check(npm, true);
  await apply({ deny_cidrs: ["0.0.0.0/0"] });
  await check(npm, false);
  await apply({ mode: "public", allow_hosts: [] });
  await check(npm, true);
  await check("https://localhost", false);
  await apply({ mode: "none", allow_hosts: [] });
  await check(npm, false);
  console.log("PASS default isolation, HTTPS allowlist, direct bypass blocked, wake, deny, public and reset");
} finally {
  await call("terminate");
}
