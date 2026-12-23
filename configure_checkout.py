"""Configure a stopped/idle single-user native appliance. Restart services separately."""
import argparse
import json
import os
from pathlib import Path
import secrets
import shutil

from checkout_host import post


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bundle", type=Path)
    parser.add_argument("--env", type=Path, default=Path.home()/".config/ap-exedev/native.env")
    args = parser.parse_args()
    os.umask(0o077)
    services = args.bundle / "services.json"
    active = Path.home() / ".agent-plane-appliance/daemon/services.json"
    manifest = json.loads(services.read_bytes())
    if json.loads(active.read_bytes()) != manifest:
        parser.error("Active daemon and bundle differ; reconcile them before configuration")
    provisioner = args.bundle / "provisioner.env"
    def values(path):
        return dict(line.split("=", 1) for line in path.read_text().splitlines() if "=" in line)
    secret = values(args.bundle / "broker.env").get("BROKER_SANDBOX_CAPABILITY_SECRET")
    current = values(provisioner).get("PROVISIONER_SANDBOX_CAPABILITY_SECRET")
    if not secret or current and current != secret:
        parser.error("Check the broker and provisioner capability secret configuration")
    gateway = next(x["env"] for x in manifest["services"] if x["name"] == "mcp-gateway")
    if gateway["MCP_BROKER_URL"] != "http://127.0.0.1:4060":
        parser.error("Expected the local appliance broker on port 4060")
    scratch = (args.bundle / "data-provisioner/scratch_git").resolve()
    config = args.env.read_text()
    setting = f"AP_SCRATCH_DIR={scratch}"
    if any(line.startswith("AP_SCRATCH_DIR=") and line != setting for line in config.splitlines()):
        parser.error("AP_SCRATCH_DIR already points to a different store")
    if not gateway["MCP_BROKER_TOKEN"].startswith("ap_svc_"):
        home = Path.home() / ".agent-plane-appliance"
        backup = services.with_name("services.before-checkout.json")
        with backup.open("xb") as out, services.open("rb") as src:
            shutil.copyfileobj(src, out)
        identity = post(4060, "/v1/services", (home/"broker-dispatcher.token").read_text().strip(), {
            "service_id": "mcp-" + secrets.token_hex(8), "service_kind": "mcp-gateway",
            "allowed_audiences": ["broker"],
        })
        gateway["MCP_BROKER_TOKEN"] = identity["token"]
        tmp = services.with_suffix(".new")
        with tmp.open("x") as out:
            json.dump(manifest, out, indent=2)
        tmp.replace(services)
        shutil.copyfile(services, active)
        print("Registered MCP service:", identity["service_id"])
    if not current:
        with provisioner.open("a") as out:
            out.write("\nPROVISIONER_SANDBOX_CAPABILITY_SECRET=" + secret + "\n")
    if setting not in config.splitlines():
        with args.env.open("a") as out:
            out.write("\n" + setting + "\n")
    print("Restart the native provider and appliance daemon after configuration changes.")


if __name__ == "__main__":
    main()
