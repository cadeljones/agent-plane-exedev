// Paid, operator-initiated template preparation. Only tracked sources from
// the specified Agent Plane revision are sent to the disposable builder.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { exedev } from "@exedev/sdk";

const [checkout, binary, destination, confirm] = process.argv.slice(2);
if (checkout === "--retire") {
  const manifest = JSON.parse(readFileSync(binary));
  const token = readFileSync(join(homedir(), ".config/ap-exedev/exe.token"), "utf8").trim();
  const inventory = await exedev({token}).ls();
  const owned = inventory.find(v => v.name === destination && /^ap-guest-[a-f0-9]+$/.test(destination) &&
    v.name === manifest.name && v.info.createdAt === manifest.created && v.info.status === "paused" &&
    v.info.comment === manifest.marker && v.tags.includes("ap-harness-template"));
  if (!owned) throw Error("Expected matching paused template: --retire MANIFEST EXACT_NAME");
  await owned.rm();
  console.log("Retired", destination);
  process.exit(0);
}
if (confirm !== "--build" || !destination || existsSync(destination))
  throw Error("Usage: node prepare-host.mjs CHECKOUT GUEST NEW_MANIFEST --build");
const target = resolve(destination);
const guest = readFileSync(binary);
const git = (...args) => execFileSync("git", ["-C", checkout, ...args], {maxBuffer: 16 * 1024 * 1024});
const revision = git("rev-parse", "--verify", "HEAD").toString().trim();
const sources = git("archive", "--format=tar.gz", revision, "harnesses/pi", "harnesses/shared",
  "harnesses/claude", "harnesses/codex", "harnesses/agy");
const token = readFileSync(join(homedir(), ".config/ap-exedev/exe.token"), "utf8").trim();
const api = exedev({token});
const name = "ap-guest-" + randomBytes(6).toString("hex");
const marker = randomBytes(16).toString("hex");
const tag = "ap-harness-template";
const signal = AbortSignal.timeout(900000);
console.error("Building", name, "from", revision);
try {
  const vm = await api.new({name, comment: marker, tag, cpu: 2, memory: "4096M", standalone: true,
    "no-email": true, waitUntil: "ssh", signal});
  await vm.writeFile("guest", guest, {signal});
  await vm.writeFile("sources.tgz", sources, {signal});
  const result = await vm.ssh(`set -eu
sudo -n install -D -m755 guest /opt/boot-ap/ap-harness-guest
tar xzf sources.tgz
docker build -q -t ap-pi harnesses/pi >/dev/null
for h in claude codex agy; do
  docker build -q -t ap-$h -f harnesses/$h/Dockerfile harnesses >/dev/null
done
docker image inspect --format '{{.Id}}' ap-pi ap-claude ap-codex ap-agy
sync`, {signal});
  const ids = result.stdout.trim().split(/\s+/);
  if (result.exitCode !== 0 || ids.length !== 4 || ids.some(id => !/^sha256:[a-f0-9]{64}$/.test(id)))
    throw Error("Harness build failed");
  await vm.egress("integrations", {signal});
  await vm.pause({signal});
  const images = {pi: ids[0], claude: ids[1], codex: ids[2], agy: ids[3]};
  writeFileSync(target, JSON.stringify({name, marker, created: vm.info.createdAt, revision, images}),
    {mode: 0o600, flag: "wx", flush: true});
  console.log(`Paused ${name}; set AP_HOST_TEMPLATE=${target}`);
} catch (err) {
  const owned = (await api.ls()).find(v => v.name === name && v.info.comment === marker && v.tags.includes(tag));
  if (owned) await owned.rm();
  throw err;
}
