import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);
const limit = 32 * 1024 * 1024;
const repoName = /^[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/;
function fail(reason = "invalid_parameters") {
  throw Object.assign(Error(reason), { reason });
}

async function archive(path) {
  if ((await stat(path)).size > limit) fail("capacity_exhausted");
  return readFile(path);
}

export async function source(p, env, signal) {
  const repo = p.repository?.replace?.(/^github\.com\//, "");
  const ref = p.ref ?? "HEAD";
  if (typeof ref !== "string" || !/^[A-Za-z0-9_][A-Za-z0-9_.\/-]{0,255}$/.test(ref) ||
      ref.includes("..") || ref.includes("//") || ref.endsWith("/")) fail();
  if (p.repository != null && !repoName.test(repo)) fail();
  let origin, authorization;
  if (ref.startsWith("refs/scratch/")) {
    if (!env.AP_SCRATCH_DIR || !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/.test(p.session_id ?? "") ||
        typeof p.session_id !== "string" || !/^refs\/scratch\/[\w.-]+$/.test(ref)) fail("unauthorized_operation");
    origin = join(env.AP_SCRATCH_DIR, `${p.session_id}.git`);
  } else if (!repo) {
    if (p.ref != null) fail();
    return {};
  } else if (env.AP_GITHUB_REPOSITORIES?.split(",").includes(repo)) {
    origin = `https://github.com/${repo}.git`;
    const key = join(env.STATE_DIRECTORY, "github", `${repo}.token`);
    if (existsSync(key)) {
      const info = await stat(key);
      if (info.uid !== process.getuid() || info.mode & 0o077) fail("unauthorized_operation");
      const token = (await readFile(key, "utf8")).trim();
      if (!/^[a-zA-Z0-9_.-]{1,1024}$/.test(token)) fail("unauthorized_operation");
      authorization = "Authorization: Basic " + Buffer.from(`x-access-token:${token}`).toString("base64");
    }
  } else {
    origin = join(env.STATE_DIRECTORY, "remotes", `${repo}.git`);
    if (!existsSync(origin)) {
      if (p.ref != null) fail("unsupported_operation");
      const file = join(env.STATE_DIRECTORY, "sources", `${repo}.tar.gz`);
      if (!existsSync(file)) fail("source_unavailable");
      return { source: await archive(file) };
    }
  }
  const cwd = await mkdtemp(join(env.STATE_DIRECTORY, "checkout-"));
  try {
    const options = { cwd, signal, timeout: 60000, maxBuffer: 65536,
      env: { PATH: "/usr/bin:/bin", HOME: cwd, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0",
        GIT_ALLOW_PROTOCOL: authorization || origin.startsWith("https:") ? "https" : "file" } };
    const git = (...args) => execute("git", args, options);
    await git("init", "--quiet", "--template=", "--initial-branch=workspace");
    const auth = authorization ? { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.extraHeader",
      GIT_CONFIG_VALUE_0: authorization } : {};
    await execute("git", ["-c", "http.followRedirects=false", "-c", "fetch.fsckObjects=true",
      "fetch", "--quiet", "--no-recurse-submodules", "--no-tags", "--depth=1", origin, ref],
    { ...options, env: { ...options.env, ...auth } });
    const commit = (await git("rev-parse", "--verify", "FETCH_HEAD^{commit}")).stdout.trim();
    await git("update-ref", "HEAD", commit);
    // No checkout, repository scripts, controller config or credentials cross this boundary.
    const entries = [".git/HEAD", ".git/objects", ".git/refs"];
    if (existsSync(join(cwd, ".git/shallow"))) entries.push(".git/shallow");
    await execute("tar", ["czf", "source.tar.gz", ...entries], options);
    return { source: await archive(join(cwd, "source.tar.gz")), commit };
  } catch (error) {
    fail(error.reason ?? "source_unavailable");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
