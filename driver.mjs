import { connect } from "node:net";
import { readFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";

const [op, id, sockets, settings, data, harness, mode, expiry, cpus, memory] =
  process.argv.slice(2);
const ok = { exit_code: 0, stdout: "", stderr: "" };
if (!/^[0-9a-f]{32}$/.test(id)) throw Error("Invalid job");
async function rpc(operation, params = {}, target = id) {
  const socket = connect(
    existsSync(new URL("./isolated-provider", import.meta.url))
      ? new URL("./provider.sock", import.meta.url).pathname
      : `/run/user/${process.getuid()}/ap-exedev/provider.sock`,
  );
  socket.setTimeout((params.workload ? params.timeout_ms : 0) + 13500, () =>
    socket.destroy(Error("Provider timeout")),
  );
  try {
    socket.write(
      JSON.stringify({
        ...params,
        surface_id: "exedev",
        operation,
        sandbox_id: target,
      }) + "\n",
    );
    let raw = "";
    socket.setEncoding("utf8");
    for await (const part of socket) raw += part;
    const { result, error } = JSON.parse(raw);
    if (!result)
      throw Error(`${operation}: ${error?.data?.reason_code ?? "failed"}`);
    return result;
  } finally {
    socket.destroy();
  }
}
async function exec(command, workload) {
  // Signed scripts can be 64 KiB before JSON and base64 expansion. Keep
  // the privileged argv fixed and pass just the final script as data.
  if (
    workload &&
    workload !== "tool" &&
    Buffer.byteLength(JSON.stringify(command)) > 36000
  ) {
    const path = `script-${randomUUID()}`;
    await upload(path, command.at(-1));
    command = [
      "python3",
      "-I",
      "-c",
      "import os,sys;s=open(sys.argv[1],'rb').read();os.unlink(sys.argv[1]);os.execvp(sys.argv[2],sys.argv[2:]+[s])",
      path,
      ...command.slice(0, -1),
    ];
  }
  const { exit_code, stdout, stderr, truncated, timed_out } = await rpc(
    "exec_bounded",
    {
      command,
      runtime_control: true,
      workload,
      timeout_ms: workload === "tool" ? 600000 : workload ? 3600000 : 8000,
      // One extra code point lets the runtime mark each truncated stream.
      max_output_bytes: workload ? 256 * 1024 + 4 : 65536,
    },
  );
  if (
    workload !== "run" &&
    workload !== "tool" &&
    (exit_code !== 0 || (!workload && truncated) || timed_out)
  )
    throw Error(`Guest operation failed (${exit_code})`);
  return {
    exit_code: exit_code ?? 124,
    stdout,
    stderr,
  };
}
async function upload(path, bytes) {
  const encoded = Buffer.from(bytes).toString("base64");
  for (let i = 0; i < encoded.length; i += 30000)
    await exec([
      "python3",
      "-I",
      "-c",
      "import base64,sys;open(sys.argv[1],sys.argv[2]).write(base64.b64decode(sys.argv[3]))",
      path,
      i ? "ab" : "wb",
      encoded.slice(i, i + 30000),
    ]);
}
// Untrusted repository code runs without network, capabilities, host credentials
// or access to the guest login user's sudo permissions.
const isolated = [
  "sudo",
  "-n",
  "sh",
  "-ec",
  'limit=$(cat /run/ap-memory); exec systemd-run --scope --quiet --property="MemoryMax=${limit}M" -- "$@"',
  "sh",
  "ip",
  "netns",
  "exec",
  "ap",
  "setpriv",
  "--reuid=nobody",
  "--regid=nogroup",
  "--clear-groups",
  "--no-new-privs",
  "--bounding-set=-all",
  "env",
  "-i",
  "HOME=/workspace",
  "PATH=/usr/local/bin:/usr/bin:/bin",
  "/bin/sh",
  "-ec",
  'cd /workspace/repo; exec "$@"',
  "sh",
];
// Only rewrite our own include. Drop prior credentials and hook settings
// even when the new placement has no identity, preserving user Git settings.
async function configureGit(p) {
  const file = "/workspace/.ap-identity";
  if (!p.git && !p.workspace) return;
  const setup = `rm -f "$1"
if test "$2" = yes; then
  test -d .git || git init -q
  git config --global --get-all include.path | grep -Fxq "$1" ||
    git config --global --add include.path "$1"
fi`;
  await exec(
    [...isolated, "sh", "-ec", setup, "sh", file, p.git ? "yes" : "no"],
    "prepare",
  );
  if (!p.git) return;
  await exec(
    [
      ...isolated,
      "sh",
      "-ec",
      p.git_bootstrap,
      "sh",
      file,
      "/workspace/hooks",
      ...["author", "committer", "co_author"].flatMap((k) => [
        p.git[k]?.name ?? "",
        p.git[k]?.email ?? "",
      ]),
    ],
    "prepare",
  );
}

// Select a repository override before the shell parses any catalog code.
// Pass the fallback as data so its shebang selects the interpreter.
async function hook(name, fallback) {
  const script = `if test -f "$1"; then
  "$1" </dev/null
elif test -n "$2"; then
  tmp=$(mktemp /tmp/ap-catalog.XXXXXX)
  trap 'rm -f "$tmp"' EXIT
  printf '%s' "$2" > "$tmp"
  chmod 0700 "$tmp"
  case "$2" in
    '#!'*) "$tmp" </dev/null ;;
    *) /bin/sh "$tmp" </dev/null ;;
  esac
fi
sync`;
  await exec(
    [...isolated, "sh", "-ec", script, "sh", `.agents/${name}`, fallback || ""],
    "prepare",
  );
}

async function sandbox(p) {
  switch (op) {
    case "create": {
      if (!/^(scratch|[a-zA-Z0-9_-]+\/[a-zA-Z0-9_.-]+)$/.test(p.repository))
        throw Error("Unsupported repository");
      // Explicitly staged source archives only. No controller-side checkout of untrusted code.
      const archive = readFileSync(`sources/${p.repository}.tar.gz`);
      if (archive.length > 2 * 1024 * 1024)
        throw Error("Source bundle exceeds limit");
      if (
        !Number.isInteger(p.memory_mib) ||
        p.memory_mib < 256 ||
        p.memory_mib > 8192
      )
        throw Error("Invalid memory");
      const project = p.scope
        ? createHash("sha256")
            .update(p.scope)
            .update(archive)
            .update(JSON.stringify([p.setup, p.skip_setup]))
            .digest("hex")
        : undefined;
      let snapshot_id;
      if (p.build) writeFileSync(`jobs/${id}/snapshot-project`, project);
      else if (project && p.snapshot_id) {
        if (!/^[a-f0-9]{32}$/.test(p.snapshot_id))
          throw Error("Invalid snapshot reference");
        const source = `jobs/${p.snapshot_id}/snapshot-project`;
        if (
          existsSync(source) &&
          readFileSync(source, "utf8") === project &&
          (await rpc("state", {}, p.snapshot_id)).state === "stopped"
        )
          snapshot_id = p.snapshot_id;
      }
      await rpc("create", {
        identity: id,
        project,
        snapshot_id,
        role: p.build ? "build" : p.workspace ? "workspace" : "sandbox",
        resources: { cpus: p.cpus, memory_mib: Math.max(2048, p.memory_mib) },
        expires: p.expires,
      });
      await rpc("egress_policy", { mode: "none" });
      await exec([
        "sudo",
        "-n",
        "sh",
        "-ec",
        'echo "$1" > /run/ap-memory',
        "sh",
        String(p.memory_mib),
      ]);
      if (!snapshot_id) {
        const source = archive.toString("base64");
        for (let offset = 0; offset < source.length; offset += 224000)
          await rpc("stage_source", {
            offset,
            block: source.slice(offset, offset + 224000),
          });
        await exec([
          "sh",
          "-ec",
          `base64 -d source.b64 > source.tgz; echo '${createHash("sha256").update(archive).digest("hex")}  source.tgz' | sha256sum -c -`,
        ]);
        await exec([
          "sudo",
          "-n",
          "install",
          "-d",
          "-o",
          "nobody",
          "-g",
          "nogroup",
          "/workspace",
          "/workspace/repo",
        ]);
        await exec([
          "sudo",
          "-n",
          "install",
          "-m",
          "0444",
          "source.tgz",
          "/workspace/source.tgz",
        ]);
        await exec(
          [
            ...isolated,
            "tar",
            "--no-same-owner",
            "-xzf",
            "/workspace/source.tgz",
          ],
          "prepare",
        );
      }
      await configureGit(p);
      for (const name of p.build
        ? ["setup"]
        : p.skip_setup || snapshot_id
          ? ["resume"]
          : ["setup", "resume"])
        await hook(name, p[name]);
      return ok;
    }
    case "seal_snapshot": {
      const project = readFileSync(`jobs/${id}/snapshot-project`, "utf8");
      await exec(["sync"], "prepare");
      await rpc("snapshot", { project });
      // Publication, pinning and retirement belong to ap-runtime.
      return ok;
    }
    case "check":
      if ((await rpc("state")).state !== "running")
        throw Error("Worker stopped");
      return ok;
    case "suspend": {
      const { state } = await rpc("suspend");
      if (state === "missing") return { ...ok, stdout: "missing" };
      if (state !== "stopped") throw Error("Unconfirmed suspension");
      return ok;
    }
    case "wake":
      await rpc("wake", { identity: p.identity, expires: p.expires });
      await rpc("egress_policy", { mode: "none" });
      await exec([
        "sudo",
        "-n",
        "sh",
        "-ec",
        'echo "$1" > /run/ap-memory',
        "sh",
        String(p.memory_mib),
      ]);
      await configureGit(p);
      await hook("resume", p.resume);
      return ok;
    case "run":
      return exec([...isolated, "sh", "-c", p.command], "run");
    case "tool": {
      const input = JSON.stringify(p.input);
      if (Buffer.byteLength(JSON.stringify(input)) < 32000)
        return exec(
          [
            ...isolated,
            "python3",
            "-I",
            "-S",
            "-c",
            "import sys,io;sys.stdin=io.StringIO(sys.argv[1]);\n" + p.script,
            input,
          ],
          "tool",
        );
      // Larger writes/edits exceed SSH and Linux argv limits. Open and
      // unlink in the login user's private directory before dropping privilege.
      const path = `tool-${randomUUID()}`;
      await upload(path, input);
      return exec(
        [
          "python3",
          "-I",
          "-c",
          "import os,sys;f=open(sys.argv[1],'rb');os.unlink(sys.argv[1]);os.dup2(f.fileno(),0);os.execvp(sys.argv[2],sys.argv[2:])",
          path,
          ...isolated,
          "python3",
          "-I",
          "-S",
          "-c",
          p.script,
        ],
        "tool",
      );
    }
    case "terminate":
      await rpc("terminate");
      return ok;
    default:
      throw Error("Unknown driver operation");
  }
}

try {
  if (op === "harness") {
    const { host } = await import("agent-plane-remote-bridge");
    // ap-runtime journals this placement before spawning us. Its finalizer
    // owns deletion (including on startup failure); don't spend the guest's
    // cooperative shutdown window waiting for an additional VM deletion.
    await rpc("create", {
      identity: id,
      role: "harness",
      expires: Number(expiry),
      resources: {
        cpus: Number(cpus),
        memory_mib: Math.max(2048, Math.ceil(Number(memory) / 512) * 512),
      },
    });
    await host({
      sockets,
      settings,
      data,
      expiry: Number(expiry),
      upload,
      start: () =>
        rpc("place_harness", {
          harness,
          interface: mode,
          memory_mib: Number(memory),
        }),
      exchange: async (frame) =>
        (await exec(["python3", "-I", "worker.py", "poll", frame])).stdout,
    });
  } else if (op === "preview") {
    // A browser connection stays open while awaiting the response. Read exactly
    // one framed HTTP request instead of waiting for the tunnel to close.
    let bytes = Buffer.alloc(0),
      complete = false;
    for await (const chunk of process.stdin) {
      bytes = Buffer.concat([bytes, chunk]);
      if (bytes.length > 24000) throw Error("Preview request too large");
      const end = bytes.indexOf("\r\n\r\n");
      if (end < 0) continue;
      const headers = bytes.subarray(0, end).toString("latin1");
      if (/\r\n(?:transfer-encoding|upgrade):/i.test(headers))
        throw Error("Unsupported preview encoding");
      const lengths = headers
        .split("\r\n")
        .filter((s) => /^content-length:/i.test(s));
      if (lengths.length > 1) throw Error("Ambiguous length");
      const size = lengths.length ? Number(lengths[0].split(":")[1]) : 0;
      if (
        !Number.isSafeInteger(size) ||
        size < 0 ||
        bytes.length > end + 4 + size
      )
        throw Error("Invalid framing");
      if (bytes.length === end + 4 + size) {
        complete = true;
        break;
      }
    }
    if (!complete) throw Error("Incomplete request");
    const r = await rpc("preview_tunnel", {
      port: Number(sockets),
      request: bytes.toString("base64"),
    });
    process.stdout.write(Buffer.from(r.response, "base64"));
  } else {
    let raw = "";
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) raw += chunk;
    console.log(JSON.stringify(await sandbox(JSON.parse(raw))));
  }
} catch (e) {
  console.error(
    `External ${op} failed at ${e.stack?.match(/driver\.mjs:\d+/)?.[0] ?? "transport"}`,
  );
  process.exitCode = 1;
}
