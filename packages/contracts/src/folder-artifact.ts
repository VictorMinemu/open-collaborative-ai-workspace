// Node-only. The manifest inside the hashed daemon is authoritative, including
// the order and protocol of targets that cannot run on the installing machine.
import { createHash } from "node:crypto";
import { z } from "zod";
import { FolderArtifact, FolderArtifacts } from "./runtime-dist";

const prefix = "// OCW_FOLDER_HELPERS_V1 ";
export function decodeFolderArtifacts(bundle: Buffer, expected: unknown) {
  const line =
    bundle
      .subarray(0, 6 * 1024 * 1024)
      .toString("utf8")
      .split("\n", 3)[2] ?? "";
  if (!line.startsWith(prefix)) {
    if (expected !== undefined) throw new Error("Missing native manifest");
    return [];
  }
  const entries = z
    .array(z.strictObject({ metadata: FolderArtifact, bytes: z.base64().max(1400000) }))
    .max(4)
    .parse(JSON.parse(line.slice(prefix.length)));
  if (JSON.stringify(FolderArtifacts.parse(expected)) !== JSON.stringify(entries.map((e) => e.metadata)))
    throw new Error("Mismatched native manifest");
  return entries.map(({ metadata, bytes }) => {
    const raw = Buffer.from(bytes, "base64");
    if (
      raw.length === 0 ||
      raw.length > 1048576 ||
      createHash("sha256").update(raw).digest("hex") !== metadata.sha256
    )
      throw new Error("Mismatched native artifact");
    return { metadata, bytes: raw };
  });
}
