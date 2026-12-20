import {
  canonicalFileName,
  canonicalJson,
  compareFolderFiles,
  decodeFolderText,
  type FolderChange,
  type FolderFile,
  FolderMode,
  type FolderResultGrant,
  FOLDER_LIMITS as L,
} from "@ocw/contracts";
import type { FolderComparisonItem } from "@ocw/contracts/folder-native";
import { sanitizeString } from "../sanitize.js";
import type { CapturedBaseline } from "./capture.js";
import { inventory } from "./inventory.js";
import type { ImageFile } from "./manifest.js";
import { FolderFault, type FolderVolume, sha256 } from "./native.js";
import type { SealedResult } from "./result.js";
import { readCurrent } from "./writer.js";

export const matchesData = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
type Evidence = CapturedBaseline["pins"][number];
export interface LocalFile {
  path: string;
  file: FolderFile | null;
  identity: string | null;
  parent: string;
  text: string | null;
}
export interface ComparedEntry {
  item: FolderComparisonItem;
  saved: LocalFile | null;
  destination: LocalFile | null;
  base: string | null;
  returned: string | null;
}

const same = (file: FolderFile, bytes: ImageFile) =>
  file.path === bytes.path &&
  file.bytes === bytes.bytes.length &&
  file.mode === bytes.mode &&
  file.sha256 === sha256(bytes.bytes);
function checkedImage(file: FolderFile, bytes?: ImageFile) {
  if (!bytes || !same(file, bytes)) throw new FolderFault("invalid");
  const text = decodeFolderText(bytes.bytes);
  if (text === null || sanitizeString(text, []) !== text || sanitizeString(file.path, []) !== file.path)
    throw new FolderFault("denied");
  return text;
}

/** No text, selected paths or filesystem identities are sent back on the
 * device link. The retained root and file pins belong to this pairing. */
export function verifyComparison(
  grant: FolderResultGrant,
  baseline: CapturedBaseline,
  returned: SealedResult,
  rootIdentity: string,
) {
  const { base, result } = returned.index;
  const changes = compareFolderFiles(baseline.manifest, result.manifest);
  if (
    baseline.identity !== rootIdentity ||
    baseline.baseline !== grant.baseline ||
    result.baseline !== grant.baseline ||
    !matchesData(base, baseline.manifest) ||
    !matchesData(changes, result.changes) ||
    grant.content.manifestSha256 !== returned.manifestSha256 ||
    grant.content.sha256 !== returned.sha256 ||
    grant.content.bytes !== returned.image.length ||
    changes.length !== grant.items.length ||
    baseline.files.length !== base.files.length ||
    baseline.pins.length !== base.files.length
  )
    throw new FolderFault("stale");
  const pins = new Map<string, Evidence>(),
    parents = new Map<string, string>();
  const source = new Map(baseline.files.map((f) => [f.path, f])),
    final = new Map(returned.files.map((f) => [f.path, f]));
  const originals = new Map<string, string>(),
    edits = new Map<string, string>();
  for (const pin of baseline.pins) {
    const route = pin.path.split("/").slice(0, -1),
      chain = pin.parent ? pin.parent.split("/") : [];
    if (
      pins.has(pin.path) ||
      !source.has(pin.path) ||
      route.length !== chain.length ||
      ![pin.identity, ...chain].every((id) => /^[a-f0-9]+\.[a-f0-9]+$/.test(id))
    )
      throw new FolderFault("stale");
    for (let i = 0; i < route.length; i++) {
      const path = route.slice(0, i + 1).join("/"),
        prefix = chain.slice(0, i + 1).join("/");
      if (parents.has(path) && parents.get(path) !== prefix) throw new FolderFault("stale");
      parents.set(path, prefix);
    }
    pins.set(pin.path, pin);
  }
  for (const file of base.files) {
    if (!pins.has(file.path)) throw new FolderFault("stale");
    originals.set(file.path, checkedImage(file, source.get(file.path)));
  }
  for (const change of changes)
    if (change.after) edits.set(change.after.path, checkedImage(change.after, final.get(change.after.path)));
  if (edits.size !== returned.files.length) throw new FolderFault("invalid");
  return { changes, pins, parents, originals, edits };
}
type TrustedIndex = ReturnType<typeof verifyComparison>;

/** An absent leaf still has a physical parent. For a new hierarchy pin the
 * deepest existing prefix and prove the first missing component is absent.
 * Never create a directory during review. */
async function absentParent(volume: FolderVolume, path: string) {
  const parts = path.split("/");
  let prefix = "";
  const ids: string[] = [];
  for (const part of parts) {
    const list = await inventory(volume, prefix);
    if (prefix && list.identity !== ids.at(-1)) throw new FolderFault("conflict");
    const match = list.entries.find((e) => canonicalFileName(e.name) === canonicalFileName(part));
    prefix = prefix ? prefix + "/" + part : part;
    if (!match) {
      const proof = await volume.absent(prefix);
      if (proof.parent !== ids.join("/")) throw new FolderFault("conflict");
      return proof.parent;
    }
    if (match.name !== part || !match.directory) throw new FolderFault("conflict");
    ids.push(match.stamp.split(".").slice(0, 2).join("."));
  }
  throw new FolderFault("conflict");
}
export async function localFile(volume: FolderVolume, path: string): Promise<LocalFile> {
  const value = await readCurrent(volume, path);
  if (!value)
    return { path, file: null, identity: null, parent: await absentParent(volume, path), text: null };
  if (!FolderMode.safeParse(value.mode).success) throw new FolderFault("unsupported");
  const { mode, identity, parent, text, sha256 } = value;
  return { path, file: { path, mode, sha256, bytes: value.bytes.length }, identity, parent, text };
}
function replacedParent(file: LocalFile, parents: Map<string, string>) {
  const parts = file.path.split("/").slice(0, -1),
    ids = file.parent.split("/");
  for (let i = 0; i < parts.length; i++) {
    const expected = parents.get(parts.slice(0, i + 1).join("/"));
    if (expected !== undefined && expected !== ids.slice(0, i + 1).join("/")) return true;
  }
  return false;
}

function compare(
  change: FolderChange,
  index: TrustedIndex,
  saved: LocalFile,
  destination: LocalFile | null,
): FolderComparisonItem["reason"] {
  if (replacedParent(saved, index.parents) || (destination && replacedParent(destination, index.parents)))
    return "replaced";
  if (destination?.file || (!change.before && saved.file)) return "occupied";
  if (change.before) {
    const pin = index.pins.get(change.before.path);
    if (!saved.file) return "missing";
    if (!pin || pin.parent !== saved.parent || pin.identity !== saved.identity) return "replaced";
    if (!matchesData(saved.file, change.before)) return "modified";
  }
  return "unchanged";
}

export function localProof(file: LocalFile | null) {
  return file && { path: file.path, identity: file.identity, parent: file.parent, file: file.file };
}
export function entryProof(e: ComparedEntry) {
  return { item: e.item, saved: localProof(e.saved), destination: localProof(e.destination) };
}
export function withheld(
  itemId: string,
  change: FolderChange,
  reason: "unavailable" | "uncertain" = "unavailable",
): ComparedEntry {
  return {
    item: { itemId, change, status: "withheld", reason, saved: null, destination: null },
    saved: null,
    destination: null,
    base: null,
    returned: null,
  };
}
export async function compareEntry(
  volume: FolderVolume,
  index: TrustedIndex,
  position: number,
  grant: FolderResultGrant,
): Promise<ComparedEntry> {
  const change = index.changes[position],
    result = grant.items[position];
  if (!change || !result) throw new FolderFault("invalid");
  const { itemId, outcome } = result;
  const base = change.before ? (index.originals.get(change.before.path) ?? null) : null;
  const returned = change.after ? (index.edits.get(change.after.path) ?? null) : null;
  if ((change.before && base === null) || (change.after && returned === null))
    throw new FolderFault("invalid");
  try {
    const saved = await localFile(volume, (change.before ?? change.after).path);
    const destination = change.kind === "renamed" ? await localFile(volume, change.after.path) : null;
    const reason = outcome === "pending" ? compare(change, index, saved, destination) : "complete";
    const status = outcome === "pending" ? (reason === "unchanged" ? "ready" : "conflict") : outcome;
    const item: FolderComparisonItem = {
      itemId,
      change,
      saved: saved.file,
      destination: destination?.file ?? null,
      reason,
      status,
    };
    if (Buffer.byteLength(JSON.stringify([base, returned, saved.text, destination?.text])) > L.scan - 8192)
      return withheld(itemId, change);
    return { item, saved, destination, base, returned };
  } catch (error) {
    if (!(error instanceof FolderFault)) throw error;
    return withheld(itemId, change);
  }
}
