import { canonicalFileName, FOLDER_LIMITS as L } from "@ocw/contracts";
import { FolderFault, type FolderVolume, sha256 } from "./native.js";

export interface InventoryEntry {
  name: string;
  directory: boolean;
  stamp: string;
}
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
/** Includes protected names for on-device comparison only. Do not disclose
 * the entries or descend into a folder before applying the path policy. */
export async function inventory(volume: FolderVolume, dir: string, limit: number = L.nodes) {
  const { bytes, identity } = await volume.inventory(dir, limit);
  const keys = new Set<string>();
  const entries: InventoryEntry[] = [];
  let offset = 0;
  while (offset < bytes.length) {
    const end = bytes.indexOf(0, offset),
      meta = bytes.indexOf(0, end + 1);
    if (end <= offset + 1 || meta <= end + 1 || entries.length >= limit) throw new FolderFault("invalid");
    const kind = bytes[offset];
    const name = utf8.decode(bytes.subarray(offset + 1, end));
    const stamp = bytes.toString("ascii", end + 1, meta);
    const key = canonicalFileName(name);
    if (
      (kind !== 100 && kind !== 102) ||
      !name.isWellFormed() ||
      /[/\\\0]/.test(name) ||
      name === "." ||
      name === ".." ||
      keys.has(key) ||
      !/^(?:[a-f0-9]+\.){7}[a-f0-9]+$/.test(stamp)
    )
      throw new FolderFault("conflict");
    keys.add(key);
    entries.push({ name, directory: kind === 100, stamp });
    offset = meta + 1;
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { identity, entries, digest: sha256(JSON.stringify([identity, entries])) };
}
