import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { FolderArtifact } from "@ocw/contracts";
import { decodeFolderArtifacts } from "@ocw/contracts/folder-artifact";
import { FolderFault, loadFolderHelper } from "./native.js";

declare const __OCW_FOLDER_HELPERS__: FolderArtifact[];
export function readFolderArtifact(bundle: Buffer, expected: unknown) {
  return (
    decodeFolderArtifacts(bundle, expected).find(
      ({ metadata: m }) => m.arch === process.arch && m.platform === process.platform,
    ) ?? null
  );
}
export async function installFolderArtifact(
  directory: string,
  bundle: Buffer,
  expected: unknown,
  reuse = false,
) {
  const target = readFolderArtifact(bundle, expected);
  if (!target) return;
  if (!reuse) await writeFile(join(directory, "ocw-folders"), target.bytes, { flag: "wx", mode: 0o555 });
  if (!(await loadFolderHelper(directory, target.metadata))) throw new FolderFault("unsupported");
}
export async function bundledFolderHelper() {
  if (typeof __OCW_FOLDER_HELPERS__ === "undefined") return null;
  const target = __OCW_FOLDER_HELPERS__.find(
    (x) => x.arch === process.arch && x.platform === process.platform,
  );
  return target ? loadFolderHelper(import.meta.dirname, target) : null;
}
