import { createHash } from "node:crypto";
import type { MiniAppManifest, MiniAppView } from "@ocw/contracts";

import { appHash } from "../../lib/mini-app-hash";

export { appHash };
export function miniAppSourceHash(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function miniAppVersion(bytes: Uint8Array, manifest: MiniAppManifest, view: MiniAppView) {
  const sourceHash = miniAppSourceHash(bytes);
  const schemaHash = appHash(
    "schema",
    manifest.collections.map((c) => [c.id, c.mode, c.fields]),
  );
  const bindingHash = appHash(
    "bindings",
    manifest.collections.map((c) => [c.id, c.alias, c.source, c.operations]),
  );
  const provenance = "outside_content" as const;
  const version = { abi: manifest.abi, provenance, sourceHash, schemaHash, bindingHash, manifest, view };
  return { ...version, digest: appHash("version", version) };
}
export type CompiledMiniApp = ReturnType<typeof miniAppVersion>;
