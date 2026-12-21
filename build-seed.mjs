// Offline base for cloning. No session or provider credentials enter the image.
import { exedev, quote } from "@exedev/sdk";
import { randomBytes, createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
const [action, state, archive] = process.argv.slice(2);
const pin = join(state, "harness-seed.json");
const api = exedev({
  token: readFileSync(
    `${process.env.HOME}/.config/ap-exedev/exe.token`,
    "utf8",
  ).trim(),
});
if (action === "remove") {
  const saved = JSON.parse(readFileSync(pin));
  const vm = (await api.ls()).find((v) => v.name === saved.name);
  if (vm) {
    if (vm.info.comment !== saved.marker || vm.info.createdAt !== saved.created)
      throw Error("Seed identity changed");
    await vm.rm();
    if ((await api.ls()).some((v) => v.name === saved.name))
      throw Error("Seed remains");
  }
  unlinkSync(pin);
} else if (action === "build" && !existsSync(pin)) {
  const bytes = readFileSync(archive);
  const name = "ap-base-" + randomBytes(7).toString("hex");
  const marker = "ap-base-" + randomBytes(16).toString("hex");
  console.log("Building", name);
  const vm = await api.new({
    name,
    comment: marker,
    tag: process.env.AP_WORKER_TAG || "agent-plane-worker",
    standalone: true,
    "no-email": true,
    cpu: 1,
    memory: "2048M",
    egress: "all",
  });
  try {
    async function run(command) {
      const result = await vm.ssh(command, {
        signal: AbortSignal.timeout(180000),
      });
      if (result.exitCode) throw Error(result.stderr.slice(-650));
    }
    const data = bytes.toString("base64");
    for (let i = 0; i < data.length; i += 52000)
      await run(
        `echo ${quote(data.slice(i, i + 52000))} | base64 -d >> bundle.tgz`,
      );
    await run(`echo '${createHash("sha256").update(bytes).digest("hex")}  bundle.tgz' | sha256sum -c - &&
      mkdir build && cd build && tar xzf ../bundle.tgz && sudo -n bash build.sh`);
    await vm.egress("integrations");
    await vm.pause();
    const v = (await api.ls()).find((v) => v.name === name);
    if (
      v.info.status !== "paused" ||
      v.info.egressPolicy !== "integrations" ||
      v.info.comment !== marker ||
      !v.info.createdAt
    )
      throw Error("Seed not sealed");
    writeFileSync(
      pin,
      JSON.stringify({ name, marker, created: v.info.createdAt }),
      { mode: 0o600, flag: "wx" },
    );
    console.log("Sealed", name);
  } catch (e) {
    await vm.rm();
    throw e;
  }
} else throw Error("Expected build STATE BUNDLE or remove STATE");
