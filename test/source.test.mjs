import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { source } from "../source.mjs";

test("a requested ref yields only its shallow Git tree, without remote config", async t => {
  const root = mkdtempSync(join(tmpdir(), "ap-source-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { STATE_DIRECTORY: root, AP_SCRATCH_DIR: root };
  const repo = join(root, "remotes/demo/code.git");
  mkdirSync(repo, { recursive: true });
  const git = (...argv) => execFileSync("git", ["-C", repo, ...argv], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  for (const file of ["one", "two"]) {
    writeFileSync(join(repo, file), file);
    git("add", file);
    git("-c", "user.name=example", "-c", "user.email=test@example.org", "commit", "-qm", file);
  }
  git("branch", "feature/demo", "HEAD^");
  git("update-ref", "refs/scratch/abc", "HEAD^");
  execFileSync("git", ["clone", "-q", "--mirror", repo, join(root, "session.git")]);
  const expected = git("rev-parse", "HEAD^");
  for (const input of [{ repository: "demo/code", ref: "feature/demo" },
    { repository: "github.com/demo/code", ref: expected }, { session_id: "session", ref: "refs/scratch/abc" }]) {
    const result = await source(input, env);
    assert.equal(result.commit, expected);
    const cwd = mkdtempSync(join(root, "guest-"));
    execFileSync("tar", ["xzf", "-"], { cwd, input: result.source });
    assert.equal(execFileSync("git", ["ls-tree", "--name-only", "HEAD"], { cwd, encoding: "utf8" }), "one\n");
    assert.equal(execFileSync("git", ["remote"], { cwd }).length, 0);
  }
});

test("no silent fallbacks for branch selection or untrusted Git source arguments", async () => {
  const env = { STATE_DIRECTORY: "/nonexistent" };
  for (const ref of ["-u", "a:b", "../main", "refs/scratch/test", "main"])
    await assert.rejects(source({ repository: "demo/code", ref }, env));
  await assert.rejects(source({ repository: "https://example.org/code" }, env));
});
