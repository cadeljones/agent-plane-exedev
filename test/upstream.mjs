import { generateKeyPairSync, randomBytes, createHash } from "node:crypto";
import {
  copyFileSync,
  mkdtempSync,
  writeFileSync,
  readFileSync,
  mkdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { fixture } from "./cloud-fixture.mjs";
import { provider } from "../provider.mjs";
import { listen } from "../server.mjs";

const live = process.argv[2] === "--live";
const dir = mkdtempSync(join(tmpdir(), "exedev-contract-"));
const token = () => randomBytes(32).toString("hex");
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const socketDir = live
  ? join(process.env.XDG_RUNTIME_DIR, "ap-exedev")
  : join(dir, "socket");
const config = join(dir, "fixture");
mkdirSync(config, { mode: 0o700 });
copyFileSync("plugin", join(config, "plugin"));
copyFileSync("test/provisioner.rb", join(config, "probe.rb"));
writeFileSync(
  join(config, "broker.pem"),
  publicKey.export({ type: "spki", format: "pem" }),
);
writeFileSync(
  join(config, "signing.pem"),
  privateKey.export({ type: "pkcs8", format: "pem" }),
);
const surface = {
  id: "exedev",
  kind: "plugin",
  tier: "elastic",
  runtimes: ["exedev"],
  workloads: ["sandbox"],
  max_cpus: 1,
  max_memory_mib: 2048,
  optional_operations: [
    "suspend",
    "wake",
    "snapshot",
    "place_harness",
    "prepare_image",
    "egress_policy",
  ],
  plugin: {
    path: "/fixture/plugin",
    sha256: createHash("sha256").update(readFileSync("plugin")).digest("hex"),
  },
};
const env = {
  TEST_LIVE: live ? "1" : "0",
  PROVISIONER_COMPUTE_SURFACES: JSON.stringify([surface]),
  SECRET_KEY_BASE: token(),
  PROVISIONER_BROKER_TOKEN: token(),
  PROVISIONER_RUNTIME_TOKEN: token(),
  PROVISIONER_RUNTIME_ID: "test-runtime",
  PROVISIONER_LEASE_PUBLIC_KEY_FILE: "/fixture/broker.pem",
  PROVISIONER_RUNTIME_SOCKET: "/tmp/no-runtime.sock",
};
let server;
const seen = [];
try {
  if (!live) {
    mkdirSync(socketDir, { mode: 0o700 });
    const { api } = fixture(dir);
    const backend = provider(api, dir);
    server = listen(
      {
        request(p) {
          seen.push(p.operation);
          return backend.request(p);
        },
      },
      join(socketDir, "provider.sock"),
    );
    await once(server, "listening");
  }
  console.log(
    live
      ? "LIVE: one paid standalone VM via the operator service"
      : "OFFLINE: SDK HTTP fixture, real guest helper",
  );
  const child = spawn(
    "docker",
    [
      "run",
      "--rm",
      "--network=none",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--user",
      `${process.getuid()}:${process.getgid()}`,
      "--tmpfs",
      "/app/storage:mode=1777",
      "--tmpfs",
      "/app/tmp:mode=1777",
      "-v",
      `${config}:/fixture:ro`,
      "-v",
      `${process.execPath}:/usr/local/bin/node:ro`,
      "-v",
      `${socketDir}:/run/ap-exedev:ro`,
      ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
      "local/ap-provisioner:aaa4052",
      "sh",
      "-ec",
      "bin/rails db:migrate > /dev/null && exec bin/rails runner /fixture/probe.rb",
    ],
    { stdio: "inherit" },
  );
  const [code] = await once(child, "exit");
  if (code !== 0) process.exitCode = 1;
  else if (!live) {
    const expected = [
      "create",
      "state",
      "write_file",
      "read_file",
      "exec_bounded",
      "exec_bounded",
      "terminate",
      "terminate",
    ];
    if (JSON.stringify(seen) !== JSON.stringify(expected))
      throw new Error("Unexpected plugin dispatch sequence");
    console.log("PASS no additional plugin operations during signed launches");
  }
} finally {
  server?.close();
  rmSync(dir, { recursive: true, force: true });
}
