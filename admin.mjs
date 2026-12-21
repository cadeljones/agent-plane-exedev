import { readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createConnection } from "node:net";
import { exedev } from "@exedev/sdk";

const [command, ...flags] = process.argv.slice(2);
const descriptor = JSON.parse(readFileSync(new URL("./surface.json", import.meta.url)));
const runtime = process.env.RUNTIME_DIRECTORY ?? join(process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`, "ap-native");
const state = process.env.STATE_DIRECTORY ?? join(process.env.XDG_STATE_HOME || join(homedir(), ".local/state"), "ap-native-workers");
const socket = join(runtime, "provider.sock");

async function rpc(operation, params = {}) {
  const client = createConnection(socket);
  client.setTimeout(35000, () => client.destroy(Error("Provider timeout")));
  client.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: `surface.${operation}`,
    params: { surface_id: descriptor.id, operation, ...params } }) + "\n");
  let data = "";
  for await (const part of client) data += part;
  const reply = JSON.parse(data);
  if (reply.error) throw Error(reply.error.data.reason_code);
  return reply.result;
}

function enrollment() {
  if (flags.some(f => !["--snapshots", "--images", "--offline", "--previews", "--harnesses", "--async-commands"].includes(f))) throw Error("Unknown enrollment option");
  descriptor.operations = descriptor.operations.filter(op => (op !== "snapshot" || flags.includes("--snapshots")) &&
    (op !== "egress_policy" || !flags.includes("--offline")));
  if (flags.includes("--images")) descriptor.operations.push("prepare_image");
  if (flags.includes("--previews")) descriptor.operations.push("preview_tunnel");
  if (flags.includes("--async-commands")) descriptor.metadata.async_commands = true;
  if (flags.includes("--harnesses")) {
    descriptor.operations.push("place_harness");
    descriptor.workloads.push("harness");
    descriptor.metadata.signed_harness = true;
  }
  return descriptor;
}

async function main() {
  if (command === "descriptor") return enrollment();
  const caps = await rpc("capabilities", {health: command === "doctor" || flags.includes("--harnesses")});
  if (command === "enroll") {
    const url = new URL(process.env.PROVISIONER_URL);
    if (url.username || url.password || (url.protocol !== "https:" &&
        !(url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname)))) throw Error("Use HTTPS or loopback");
    const body = enrollment();
    if (body.operations.some(op => !caps.operations.includes(op))) throw Error("Provider lacks requested capability");
    const token = readFileSync(0, "utf8").trim();
    if (!token) throw Error("Pass the provisioner broker token on stdin");
    const res = await fetch(new URL("/v1/surfaces", url), { method: "POST", redirect: "error",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
    if (res.status !== 201 || (await res.json()).surface?.id !== body.id) throw Error(`Enrollment failed (${res.status})`);
    return { enrolled: body.id, operations: body.operations };
  }
  if (command === "retire") {
    if (flags.length !== 1 || !/^snap-[0-9a-f]{32}$/.test(flags[0])) throw Error("Expected a snapshot ID");
    return rpc("terminate", { sandbox_id: flags[0], snapshot_id: flags[0] });
  }
  if (!["doctor", "inventory"].includes(command)) throw Error("Use doctor, inventory, descriptor, enroll or retire");
  for (const path of [runtime, state, socket]) {
    const stat = statSync(path);
    if (stat.uid !== process.getuid() || stat.mode & 0o077) throw Error(`Check ownership and permissions: ${path}`);
  }
  const token = readFileSync(join(homedir(), ".config/ap-exedev/exe.token"), "utf8").trim();
  const api = exedev({token});
  const workers = (await api.ls(undefined, {signal: AbortSignal.timeout(15000)}))
    .filter(vm => vm.tags.includes("ap-native-worker") ||
      (vm.tags.includes("ap-harness-template") && /^ap-[a-f0-9]{18}$/.test(vm.name)));
  const slots = readdirSync(state).filter(n => n.endsWith(".json"))
    .map(n => JSON.parse(readFileSync(join(state, n)))).filter(s => s.name);
  const inventory = workers.map(vm => {
    const slot = slots.find(s => s.name === vm.name && s.marker === vm.info.comment &&
      (!s.created || s.created === vm.info.createdAt));
    return { vm: vm.name, status: vm.info.status, owner: slot ? (slot.snapshot ?? slot.id) : "unmatched",
      cleanupPending: Boolean(slot?.retired), expires: slot?.expires, publishBy: slot?.pendingUntil };
  });
  return command === "inventory" ? inventory : { socket, state, template: caps.template, workers: inventory.length,
    unmatched: inventory.filter(v => v.owner === "unmatched").length, operations: caps.operations };
}
try {
  console.log(JSON.stringify(await main(), null, 2));
} catch (err) {
  console.error(err.constructor === Error ? err.message : "Check provider configuration, socket and credentials.");
  process.exitCode = 1;
}
