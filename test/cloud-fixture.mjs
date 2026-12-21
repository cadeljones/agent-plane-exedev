// Only the external exe.dev HTTP boundary is simulated. No live SDK credentials.
import { exedev } from "@exedev/sdk";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFileSync } from "node:fs";

const run = promisify(execFile);
const guest = readFileSync(new URL("../guest.py", import.meta.url)).toString(
  "base64",
);
export function fixture(cwd) {
  const f = { commands: [], vm: null };
  const api = exedev({
    token: "fixture-only",
    fetch: async (_, { body, signal }) => {
      f.commands.push(body);
      const json = (value) => Response.json(value);
      if (body === "ls") {
        if (f.offline)
          return new Response("PRIVATE PROVIDER ERROR", { status: 503 });
        return json({ vms: f.vm ? [f.vm] : [] });
      }
      if (body.startsWith("new ")) {
        const flag = (name) => body.match(new RegExp(`--${name}=([^ ]+)`))?.[1];
        const vm_name = flag("name");
        f.vm = {
          vm_name,
          comment: flag("comment"),
          tags: [flag("tag")],
          status: "running",
          egress_policy: flag("egress"),
          created_at: "2026-12-21T00:00:00Z",
          ssh_dest: `${vm_name}.exe.xyz`,
          https_url: `https://${vm_name}.exe.xyz`,
        };
        if (f.uncertain) throw new Error("Response lost");
        return json({ ...f.vm, standalone: true });
      }
      if (f.vm && body === `pause ${f.vm.vm_name}`) {
        f.vm.status = "paused";
        return json(f.vm);
      }
      if (f.vm && body === `resume ${f.vm.vm_name}`) {
        f.vm.status = "running";
        return json(f.vm);
      }
      if (body === `rm ${f.vm?.vm_name}`) {
        const name = f.vm.vm_name;
        f.vm = null;
        return json({ deleted: [name], failed: [] });
      }
      if (f.vm && body.startsWith(`ssh ${f.vm.vm_name} `)) {
        let stdout = "",
          code = 0;
        if (!body.endsWith(" true")) {
          const data = body.match(/ ([a-zA-Z0-9+/]+=*)'$/)?.[1];
          if (!data || !body.includes(guest))
            throw Error("Unexpected guest program");
          const args = JSON.parse(Buffer.from(data, "base64"));
          if (f.guestCommand && args.command) {
            // Only the workload tests map guest-only sudo/netns invocations
            // to fixed, unprivileged fixture commands.
            args.command = f.guestCommand({ ...args });
          } else if (
            args.command &&
            ![
              "/bin/echo",
              "/bin/sleep",
              "/usr/bin/printf",
              "/bin/false",
            ].includes(args.command[0])
          ) {
            throw Error("Unexpected test command");
          }
          try {
            ({ stdout } = await run(
              "python3",
              [
                "-I",
                "-c",
                Buffer.from(guest, "base64").toString(),
                Buffer.from(JSON.stringify(args)).toString("base64"),
              ],
              {
                cwd,
                signal,
                timeout: f.timeout ?? 3000,
                maxBuffer: 4 * 1024 * 1024,
              },
            ));
          } catch (e) {
            code = e.code;
          }
        }
        const frames = [];
        const bytes = Buffer.from(stdout);
        for (let i = 0; i < bytes.length; i += 32768)
          frames.push(
            JSON.stringify({
              stdout: bytes.subarray(i, i + 32768).toString("base64"),
            }),
          );
        return new Response(
          frames.join("\n") + "\n" + JSON.stringify({ exit_code: code }) + "\n",
          { headers: { "content-type": "application/x-ndjson" } },
        );
      }
      throw Error("Unexpected exe.dev API command");
    },
  });
  return { api, f };
}
