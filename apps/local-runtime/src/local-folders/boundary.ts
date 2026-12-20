import {
  canonicalFileName,
  decodeFolderText,
  FOLDER_LIMITS,
  folderPathRefusal,
  folderTextAllowed,
  SessionEvent,
} from "@ocw/contracts";
import { sanitizeEvent, sanitizeString } from "../sanitize.js";
import { FolderFault, type FolderVolume, sha256 } from "./native.js";

export async function readFolderFile(volume: FolderVolume, path: string, limit: number = FOLDER_LIMITS.file) {
  if (folderPathRefusal(path)) throw new FolderFault("denied");
  const entry = await volume.read(path, limit);
  if (entry.bytes.length > limit) throw new FolderFault("limit");
  const text = decodeFolderText(entry.bytes, limit);
  if (text === null || sanitizeString(text, []) !== text) throw new FolderFault("denied");
  return { ...entry, text, sha256: sha256(entry.bytes) };
}
export async function enumerateFolder(
  volume: FolderVolume,
  parent: string,
  limit: number = FOLDER_LIMITS.nodes,
) {
  if (parent && folderPathRefusal(parent)) throw new FolderFault("denied");
  const { bytes, identity } = await volume.list(parent, limit);
  const entries: { name: string; path: string; directory: boolean }[] = [];
  const seen = new Set<string>();
  let offset = 0,
    excluded = 0;
  while (offset < bytes.length) {
    const end = bytes.indexOf(0, offset);
    if (end <= offset + 1 || seen.size >= FOLDER_LIMITS.nodes) throw new FolderFault("limit");
    const directory = bytes[offset] === 100;
    if (!directory && bytes[offset] !== 102) throw new FolderFault("invalid");
    let name: string;
    try {
      name = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        bytes.subarray(offset + 1, end),
      );
    } catch {
      throw new FolderFault("invalid");
    }
    offset = end + 1;
    const key = canonicalFileName(name);
    if (seen.has(key)) throw new FolderFault("conflict");
    seen.add(key);
    const path = parent ? parent + "/" + name : name;
    const refused = folderPathRefusal(path);
    if (refused === "invalid") throw new FolderFault("invalid");
    if (refused || sanitizeString(name, []) !== name) {
      excluded++;
      continue;
    }
    entries.push({ name, path, directory });
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { entries, identity, excluded, count: seen.size };
}

function safeField(value: unknown, depth = 0): boolean {
  if (depth > 32) return false;
  if (typeof value === "string") return folderTextAllowed(value);
  if (value === null || typeof value !== "object") return true;
  return Object.entries(value).every(
    ([k, v]) => k !== "__proto__" && folderTextAllowed(k) && safeField(v, depth + 1),
  );
}
/** Contain relative worker paths before events enter the service daemon.
 * Invalid raw keys, locations, credentials or incomplete data become a
 * fixed diagnostic. No approval may describe a transformed action. */
export function folderEvent(input: SessionEvent): SessionEvent {
  const safe = sanitizeEvent(input, ["/work"], "/home/worker");
  const result = SessionEvent.safeParse(safe);
  if (
    !result.success ||
    !safeField(result.data) ||
    (input.type === "approval.requested" && JSON.stringify(input) !== JSON.stringify(safe))
  )
    return { type: "session.error", message: "The server could not safely share this event." };
  return result.data;
}
