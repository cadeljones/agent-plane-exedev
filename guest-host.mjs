import { readFileSync } from "node:fs";
import { Duplex } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { requireValid } from "./machines.mjs";

const worker = readFileSync(new URL("./harness.py", import.meta.url));

// The native container guest uses Unix sockets. Frame those streams and the
// terminal over SDK SSH, with a single ordered, atomic inbox on tmpfs.
export async function hostGuest(vm, spec, handlers, signal) {
  requireValid(/^sha256:[a-f0-9]{64}$/.test(spec.image));
  const options = {signal, mode: 0o600};
  const uid = spec.harness === "claude" ? 65532 : 1000;
  await vm.waitUntilReady({ signal, waitUntil: "ssh", timeoutMs: 60000 });
  await vm.writeFile("launch.json", JSON.stringify(spec), options);
  await vm.writeFile("host.py", worker, options);
  if (handlers.restore) await vm.writeFile("restore.tgz", handlers.restore, options);
  const setup = await vm.ssh(`set -eu
sudo -n install -d -m 700 -o exedev /run/ap-host
sudo -n install -d -m 700 -o ${uid} -g ${uid} /var/lib/ap-data
sudo -n mount --bind /var/lib/ap-data /var/lib/ap-data
sudo -n mount -o remount,bind,nosuid,nodev,noexec /var/lib/ap-data
${handlers.restore ? `sudo -n setpriv --reuid=${uid} --regid=${uid} --clear-groups -- tar xzf - -C /var/lib/ap-data <restore.tgz
rm restore.tgz` : ""}
docker image inspect ${spec.image} >/dev/null`, {signal});
  requireValid(setup.exitCode === 0, "guest_operation_failed");
  let index = 0, pending = Promise.resolve(), buffer = "", ready = false;
  const streams = new Map();
  function send(channel, bytes, close = false) {
    pending = pending.then(async () => {
      const record = Buffer.from(JSON.stringify([channel, Buffer.from(bytes).toString("base64"), close]));
      const path = `/run/ap-host/${index++}`;
      if (record.length < 48000) {
        const result = await vm.ssh(`umask 077; echo ${record.toString("base64")} | base64 -d >${path}.tmp && mv ${path}.tmp ${path}`, { signal });
        requireValid(result.exitCode === 0, "guest_operation_failed");
      } else {
        await vm.writeFile(path + ".tmp", record, options);
        requireValid((await vm.ssh(`mv ${path}.tmp ${path}`, {signal})).exitCode === 0, "guest_operation_failed");
      }
    });
    return pending;
  }
  function streamFor(channel, kind) {
    if (streams.has(channel)) return streams.get(channel);
    requireValid(streams.size < 16 && spec.sockets.includes(kind) && kind !== "control");
    // A response can arrive as a dozen HTTP chunks. Batch them with the
    // half-close so MCP discovery doesn't spend its entire deadline on SSH.
    let parts = [], size = 0, timer, sending;
    function flush(close) {
      clearTimeout(timer);
      timer = undefined;
      const body = Buffer.concat(parts, size);
      parts = [];
      size = 0;
      sending = send(channel, body, close);
      sending.catch(err => stream.destroy(err));
      return sending;
    }
    const stream = new Duplex({
      read() {},
      write(chunk, _, cb) {
        parts.push(chunk);
        size += chunk.length;
        if (size >= 32768) return flush(false).then(() => cb(), cb);
        const start = () => {
          if (!timer && size && !stream.destroyed) timer = setTimeout(() => flush(false), 15);
        };
        if (sending) sending.then(start, () => {});
        else start();
        cb();
      },
      final(cb) { flush(true).then(() => cb(), cb); },
      destroy(err, cb) { clearTimeout(timer); cb(err); },
    });
    stream.setTimeout = () => stream;
    stream.on("error", () => stream.destroy());
    stream.once("close", () => streams.delete(channel));
    streams.set(channel, stream);
    handlers.connection(kind, stream);
    return stream;
  }
  const run = vm.ssh("sudo -n python3 -I host.py", {
    signal, capture: false,
    onStderr: handlers.diagnostic,
    async onStdout(chunk) {
      buffer += chunk;
      while (buffer.includes("\n")) {
        const split = buffer.indexOf("\n");
        const [channel, data] = JSON.parse(buffer.slice(0, split));
        buffer = buffer.slice(split + 1);
        const bytes = Buffer.from(data, "base64");
        if (channel === "ready") ready = true;
        else if (channel === "pane") await handlers.output(bytes);
        else if (channel === "exit") await handlers.exit(Number(bytes.toString()));
        else {
          const stream = streamFor(channel, channel.split("-")[0]);
          requireValid(stream.readableLength + bytes.length <= 9 * 1024 * 1024);
          stream.push(bytes.length ? bytes : null);
        }
      }
      requireValid(buffer.length <= 65536);
    },
  }).finally(() => {
    for (const stream of streams.values()) stream.destroy();
  });
  let finished = false;
  const ended = run.finally(() => { finished = true; }).then(() => { throw Error("Guest exited before readiness"); });
  await Promise.race([ended, (async () => {
    while (!ready && !finished) await delay(100, null, {signal});
    await delay(500, null, {signal});
  })()]);
  return { run, input: bytes => send("pane", bytes), stop: () => send("stop", "") };
}
