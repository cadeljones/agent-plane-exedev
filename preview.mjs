import { createHash, createPublicKey, randomUUID, verify } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { performServerHandshake } from "node:http2";
import { join } from "node:path";
import { connect } from "node:tls";
import { requireValid } from "./machines.mjs";

const check = ok => requireValid(ok, "unauthorized_operation");
const seconds = () => Math.floor(Date.now() / 1000);

function signed(value, type, key, fields) {
  check(typeof value === "string" && value.length <= 8192 && /^[\w-]+\.[\w-]+\.[\w-]+$/.test(value));
  const [h, b, s] = value.split(".");
  check(verify(null, Buffer.from(`${h}.${b}`), key, Buffer.from(s, "base64url")));
  const header = JSON.parse(Buffer.from(h, "base64url"));
  check(header.alg === "EdDSA" && header.typ === type && Object.keys(header).length === 2);
  const claims = JSON.parse(Buffer.from(b, "base64url"));
  check(Object.keys(claims).sort().join(" ") === fields);
  check(Number.isSafeInteger(claims.iat) && Number.isSafeInteger(claims.exp) &&
    claims.iat <= seconds() && seconds() < claims.exp);
  return claims;
}

async function frame(socket) {
  async function read(size) {
    for (;;) {
      const part = socket.read(size);
      if (part) return part;
      check(!socket.destroyed && !socket.readableEnded);
      await once(socket, "readable");
    }
  }
  const size = (await read(4)).readUInt32BE();
  check(size > 0 && size <= 4096);
  return (await read(size)).toString();
}

// SDK SSH streams binary output but has no stdin channel. Publish upstream
// chunks by atomic rename in a private tmpfs directory, with backpressure.
async function relay(vm, port, stream) {
  const dir = `/run/ap-preview/${randomUUID()}`;
  const controller = new AbortController();
  const signal = controller.signal;
  stream.once("close", () => controller.abort());
  const shell = async cmd => check((await vm.ssh(cmd, { signal })).exitCode === 0);
  await shell(`umask 077; mkdir ${dir}`);
  let index = 0, total = 0;
  async function send(data) {
    total += data.length;
    check(total <= 64 * 1024 * 1024);
    await vm.writeFile(`${dir}/part`, data, { signal, mode: 0o600 });
    await shell(`mv ${dir}/part ${dir}/${index++}`);
  }
  const upload = async () => {
    for await (const data of stream) await send(data);
    await send(Buffer.alloc(0));
  };
  try {
    const download = vm.ssh(`sudo -n ip netns exec ap runuser -u exedev -- python3 -I /opt/ap-preview.py ${port} ${dir}`, {
      capture: false, signal, onStdoutBytes: async data => {
        if (!stream.write(data)) await once(stream, "drain", { signal });
      },
    });
    const result = await Promise.race([download, upload().then(() => download)]);
    check(result.exitCode === 0);
    stream.end();
  } finally {
    controller.abort();
    await vm.ssh(`rm -rf -- ${dir}`, {signal: AbortSignal.timeout(5000)}).catch(() => {});
  }
}

export function previews(env) {
  if (!env.AP_PREVIEW_DIR) return;
  const file = name => readFileSync(join(env.AP_PREVIEW_DIR, name));
  const key = createPublicKey(file("lease.pub"));
  check(key.asymmetricKeyType === "ed25519");
  const address = new URL(env.AP_PREVIEW_TUNNEL_ADDR);
  check(address.protocol === "unix:" || (address.protocol === "tcp:" && address.port));
  const routes = new Map();
  function close(id) {
    for (const route of routes.values()) if (route.id === id) route.destroy();
  }
  async function open(vm, slot, p, signal) {
    const token = p.preview_grant;
    const grant = signed(token, "ap-preview+jwt", key, "aud audience compartment exp iat jti port project session_id sub");
    check(grant.audience === "operator" && grant.aud === "exedev" && grant.sub === slot.id &&
      grant.exp - grant.iat <= 3600 && grant.exp * 1000 <= slot.expires &&
      [grant.jti, grant.sub, grant.session_id].every(id => typeof id === "string" && /^[a-f0-9]{32}$/.test(id)) &&
      Number.isInteger(grant.port) && grant.port >= 1024 && grant.port <= 65535 && grant.port === p.port &&
      slot.session && slot.session === grant.session_id && slot.scope === JSON.stringify([grant.project, grant.compartment, slot.result.runtime]));
    const digest = createHash("sha256").update(token).digest("hex");
    const old = routes.get(grant.jti);
    if (old) {
      check(old.digest === digest && old.live());
      return;
    }
    requireValid(routes.size < 16, "capacity_exhausted");
    const socket = connect({ ...(address.protocol === "unix:" ? {path: address.pathname} :
      { host: address.hostname, port: Number(address.port) }),
      minVersion: "TLSv1.3", servername: "preview.internal", ALPNProtocols: ["ap-preview/1"],
      ca: file("ca.pem"), cert: file("client.pem"), key: file("client.key"), rejectUnauthorized: true });
    let session, deadline = 0, timer;
    const destroy = () => {
      clearTimeout(timer);
      session?.destroy();
      socket.destroy();
      if (routes.get(grant.jti)?.destroy === destroy) routes.delete(grant.jti);
    };
    const live = () => deadline > seconds() && !socket.destroyed;
    routes.set(grant.jti, { id: slot.id, digest, destroy, live });
    socket.on("error", destroy).once("close", destroy);
    signal.addEventListener("abort", destroy, { once: true });
    const pulse = value => {
      const data = signed(value, "ap-preview-pulse+jwt", key, "aud exp iat lease_sha256 sub");
      check(data.aud === grant.aud && data.sub === grant.jti && data.lease_sha256 === digest &&
        data.iat >= grant.iat && data.exp <= grant.exp && data.exp - data.iat <= 15);
      deadline = Math.max(deadline, data.exp);
      clearTimeout(timer);
      timer = setTimeout(destroy, deadline * 1000 - Date.now());
    };
    try {
      await Promise.race([(async () => {
        await once(socket, "secureConnect");
        check(socket.alpnProtocol === "ap-preview/1");
        const header = Buffer.alloc(4);
        header.writeUInt32BE(token.length);
        socket.write(Buffer.concat([header, Buffer.from(token)]));
        pulse(await frame(socket));
      })(), new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error("preview handshake timeout")), 5000);
        socket.once("close", () => reject(Error("preview closed")));
      })]);
      signal.throwIfAborted();
      session = performServerHandshake(socket, { settings: { maxConcurrentStreams: 9, maxHeaderListSize: 4096 } });
      session.on("error", destroy).once("close", destroy);
      session.on("stream", (stream, headers) => {
        stream.on("error", () => stream.destroy());
        async function serve() {
          check(live() && headers[":method"] === "POST");
          if (headers[":path"] === "/v1/pulse") {
            stream.setTimeout(3000, () => stream.destroy());
            let value = "";
            for await (const part of stream) {
              value += part;
              check(value.length <= 4096);
            }
            check(live());
            pulse(value);
            stream.respond({ ":status": 204 }, { endStream: true });
          } else {
            check(headers[":path"] === "/v1/stream");
            stream.respond({ ":status": 200 });
            await relay(vm, grant.port, stream);
          }
        }
        serve().catch(() => stream.destroy());
      });
    } catch (err) {
      destroy();
      throw err;
    } finally {
      signal.removeEventListener("abort", destroy);
    }
  }
  return { open, close };
}
