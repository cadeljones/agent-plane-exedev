import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { requireValid } from "./machines.mjs";

const digest = /^sha256:[a-f0-9]{64}$/;

// Operators stage approved indexes and mirror their platform manifests
// before enrollment. RPC requests cannot choose a registry or filesystem root.
export function resolveImage(env, id, layout) {
  const repo = env.AP_OCI_REPOSITORY;
  requireValid(typeof repo === "string" &&
    /^[a-z0-9.-]+\/[a-z0-9_-]+(?:\/[a-z0-9_-]+)*$/.test(repo), "unsupported_operation");
  requireValid(typeof id === "string" && digest.test(id));
  const root = join(env.STATE_DIRECTORY, "images", id.slice(7));
  requireValid(layout == null || layout === root, "unauthorized_operation");
  const bytes = readFileSync(join(root, "index.json"));
  requireValid(`sha256:${createHash("sha256").update(bytes).digest("hex")}` === id, "unauthorized_operation");
  const index = JSON.parse(bytes);
  requireValid(index.schemaVersion === 2 && Array.isArray(index.manifests));
  const matches = index.manifests.filter(m =>
    m.platform?.os === "linux" && m.platform.architecture === "amd64" &&
    m.mediaType === "application/vnd.oci.image.manifest.v1+json");
  requireValid(matches.length === 1 && typeof matches[0].digest === "string" &&
    digest.test(matches[0].digest), "unsupported_operation");
  return `${repo}@${matches[0].digest}`;
}
