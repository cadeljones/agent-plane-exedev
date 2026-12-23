"""Run a scoped Git checkout on an exe.dev appliance and return a verified change set."""
import argparse
import base64
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile


def git(root, *args, data=None, index=None):
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env.update(GIT_LITERAL_PATHSPECS="1", GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull)
    if index:
        env["GIT_INDEX_FILE"] = str(index)
    return subprocess.run(["git", "-c", "core.hooksPath=/dev/null", "-c", "user.name=Agent Plane",
                           "-c", "user.email=workspace@agent-plane.local", *args],
                          input=data, cwd=root, env=env, stdout=subprocess.PIPE, check=True).stdout


def safe(name):
    path = Path(name)
    return (not path.is_absolute() and str(path) == name and name != "." and
            not any(c in name for c in "\0\n\r\\") and
            all(part.lower() not in {"..", ".git", ".ssh", ".credentials", ".npmrc", ".netrc",
                                     ".aws", ".netlify", ".wrangler", ".vercel", ".dev.vars", ".gitmodules",
                                     "credentials.json", ".agent-plane-identity", ".sandbox-token",
                                     "id_rsa", "id_ed25519"} and
                not part.lower().startswith(("._", ".env", "credentials-", "client_secret", "service-account")) and
                not part.lower().endswith((".pem", ".key", ".p12", ".pfx", ".token"))
                for part in path.parts))


def snapshot(root, stage, scopes):
    git(stage, "init", "-q", "--template=", "-b", "workspace")
    files = git(root, "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", *scopes)
    for name in set(files.decode().split("\0")) - {""}:
        if not safe(name):
            continue
        src = root / name
        if src.resolve() != src:
            raise ValueError(f"Symlink in scope: {name}")
        if not src.exists():
            continue
        if not src.is_file():
            raise ValueError(f"Not a regular file: {name}")
        dest = stage / name
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(src.read_bytes())
        dest.chmod(0o700 if src.stat().st_mode & 0o100 else 0o600)
    git(stage, "add", "-Af", ".")
    git(stage, "commit", "-qm", "Scoped working tree")
    return git(stage, "rev-parse", "HEAD").decode().strip()


def validate(root, stage, scopes, raw):
    if not raw:
        return b""
    git(stage, "apply", "--cached", "--whitespace=nowarn", "-", data=raw)
    names = git(stage, "diff", "--cached", "--no-renames", "--name-only", "-z").decode().split("\0")[:-1]
    for name in names:
        if not safe(name) or not any(name == s or name.startswith(s + "/") for s in scopes):
            raise ValueError(f"Change outside allowed paths: {name!r}")
        mode = git(stage, "ls-files", "--stage", "--", name).split(b" ", 1)[0]
        if mode not in (b"", b"100644", b"100755"):
            raise ValueError("Returned symlink or submodule")
        dest, old = root / name, stage / name
        if (dest.resolve() != dest or dest.exists() != old.exists() or
                old.exists() and (not dest.is_file() or dest.read_bytes() != old.read_bytes() or
                                  (dest.stat().st_mode ^ old.stat().st_mode) & 0o100)):
            raise ValueError(f"Local conflict: {name}")
    return git(stage, "diff", "--cached", "--binary", "--no-renames", "--no-ext-diff", "--no-textconv")


def publish(root, stage, patch, branch):
    git(root, "check-ref-format", "--branch", branch)
    parent = git(root, "rev-parse", "HEAD").strip().decode()
    index = stage / ".git/return-index"
    git(root, "read-tree", parent, index=index)
    # A branch must never accidentally include unrelated local edits.
    for name in git(stage, "diff", "--cached", "--no-renames", "--name-only", "-z").decode().split("\0")[:-1]:
        if git(root, "ls-tree", parent, "--", name) != git(stage, "ls-tree", "HEAD", "--", name):
            raise ValueError(f"Branch baseline differs from HEAD: {name}; use --apply instead")
    git(root, "apply", "--cached", "--whitespace=nowarn", "-", data=patch, index=index)
    tree = git(root, "write-tree", index=index).strip().decode()
    commit = git(root, "commit-tree", tree, "-p", parent, "-m", "Return exe.dev workspace changes").strip().decode()
    git(root, "update-ref", "refs/heads/" + branch, commit, "0" * 40)
    print("Created local branch:", branch, commit)
    return commit


def push(root, branch, commit):
    ref = "refs/heads/" + branch
    # Use the operator's normal Git credential helper. Require a new remote ref.
    subprocess.run(["git", "push", "--force-with-lease=" + ref + ":", "origin",
                    commit + ":" + ref], cwd=root, check=True)


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", required=True)
    parser.add_argument("-i", "--identity")
    parser.add_argument("--repo", required=True)
    parser.add_argument("--scope", action="append", required=True)
    parser.add_argument("--artifact", action="append", default=[])
    parser.add_argument("--out", required=True, type=Path)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--apply", action="store_true")
    mode.add_argument("--branch")
    parser.add_argument("--push", action="store_true", help="Publish --branch as a new branch on origin")
    parser.add_argument("command")
    args = parser.parse_args()
    root = Path.cwd()
    if args.push and not args.branch:
        parser.error("--push requires --branch")
    if args.branch:
        git(root, "check-ref-format", "refs/heads/" + args.branch)
        git(root, "check-ref-format", "--branch", args.branch)
    if git(root, "rev-parse", "--show-prefix").strip():
        parser.error("Run from the Git project root")
    if not all(safe(s) and not re.search(r"[*?\[\{]", s) for s in args.scope + args.artifact):
        parser.error("Specify literal project-relative paths without trailing slashes")
    if args.out.resolve().is_relative_to(root):
        parser.error("Use a fresh output directory outside the project")
    args.out.mkdir(mode=0o700)
    with tempfile.TemporaryDirectory() as tmp:
        stage = Path(tmp)
        base = snapshot(root, stage, args.scope)
        git(stage, "update-ref", "refs/scratch/upload", base)
        bundle = git(stage, "bundle", "create", "-", "refs/scratch/upload")
        if len(bundle) > 32 << 20:
            parser.error("Scratch bundle exceeds 32 MiB; narrow --scope")
        job = dict(repository=args.repo, base=base, command=args.command, artifacts=args.artifact)
        ssh = ["ssh", "-oBatchMode=yes", "-oConnectTimeout=15"]
        if args.identity:
            ssh.extend(["-oIdentitiesOnly=yes", "-i", args.identity])
        response = subprocess.run([*ssh, "--", args.host, "python3 -B ~/exedev-native/checkout_host.py"],
                                  input=json.dumps(job).encode() + b"\n" + bundle,
                                  stdout=subprocess.PIPE, timeout=390, check=True)
        result = json.loads(response.stdout)
        for name in args.artifact:
            path = args.out / "artifacts" / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(base64.b64decode(result["files"][name], validate=True))
        raw = base64.b64decode(result["patch"], validate=True)
        (args.out / "untrusted.patch").write_bytes(raw)
        (args.out / "receipt.json").write_text(json.dumps({
            "session": result["session"], "sandbox": result["sandbox"], "base": base,
            "repository": args.repo, "scope": args.scope}, indent=2))
        patch = validate(root, stage, args.scope, raw)
        (args.out / "changes.patch").write_bytes(patch)
        if not patch:
            print("No file changes.")
        elif args.apply:
            git(root, "apply", "--whitespace=nowarn", "-", data=patch)
            print("Applied to working tree.")
        elif args.branch:
            commit = publish(root, stage, patch, args.branch)
            if args.push:
                push(root, args.branch, commit)
        print("Returned files:", args.out)


if __name__ == "__main__":
    main()
