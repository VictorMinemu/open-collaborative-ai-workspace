import { createHash } from "node:crypto";
import {
  canonicalJson,
  compareFolderFiles,
  type FolderChange,
  FolderCommand,
  type FolderFile,
  type FolderGeneration,
  type FolderManifest,
} from "@ocw/contracts";
import { writeFolderZip } from "@ocw/contracts/folder-zip-write";
import { expect } from "vitest";
import type { FolderTraceOptions } from "./testing";
import { type SnapshotStack, snapshotStack } from "./testing-snapshot";
import { ownerClose, proofFor, registerRoot, stopFor } from "./testing-stop";
export const hash = (v: Buffer | string) => createHash("sha256").update(v).digest("hex");
const file = (text: string, path = "private.txt"): FolderFile => ({
  path,
  mode: 0o644,
  sha256: hash(text),
  bytes: Buffer.byteLength(text),
});
const manifest = (text: string, path?: string): FolderManifest => ({
  version: 1,
  complete: true,
  files: [file(text, path)],
});
const orig = "This is a synthetic note.",
  source = manifest(orig),
  baseline = hash(canonicalJson(source));
function packet(header: unknown, text?: string, path = "private.txt") {
  const raw = Buffer.from(canonicalJson(header));
  const size = Buffer.alloc(4);
  size.writeUInt32BE(raw.length);
  return Buffer.concat([
    size,
    raw,
    writeFolderZip(text === undefined ? [] : [{ path, bytes: Buffer.from(text) }]),
  ]);
}
export const returnStack = (options: FolderTraceOptions = {}) =>
  snapshotStack({ ...options, shared: true, snapshot: { baseline, data: packet(source, orig), files: 1 } });
export function changedObject(text = "Edited synthetic note.", damage = false, path = "private.txt") {
  const changes: FolderChange[] = compareFolderFiles(source, manifest(text, path));
  const index = { base: source, result: { version: 1, baseline, manifest: manifest(text, path), changes } };
  const data = packet(index, changes.length ? text : undefined, path);
  if (damage) data[data.length - 1] = 1;
  return {
    data,
    content: { bytes: data.length, sha256: hash(data), manifestSha256: hash(canonicalJson(index)) },
    index,
  };
}
export async function handoffFor(f: SnapshotStack, g: FolderGeneration) {
  const frame = await f.host.next(
    (q) =>
      q.kind === "folder.command" &&
      (q.payload as { action?: string }).action === "handoff" &&
      (q.payload as { generation?: FolderGeneration }).generation?.preparationId === g.preparationId,
  );
  const cmd = FolderCommand.parse(frame.payload);
  if (cmd.action !== "handoff") throw Error("Missing handoff");
  expect(cmd.generation).toEqual(g);
  return cmd;
}
export async function returning(
  f: SnapshotStack,
  kind: "changes" | "empty" | "damage" | "unicode" = "changes",
  withBot = false,
) {
  const { folderId } = await registerRoot(f, withBot);
  const binding = await f.bind(f.selection({ folderId }));
  const g = binding.execution;
  expect((await ownerClose(f, g)).status).toBe(200);
  const stop = await stopFor(f, g),
    proof = await proofFor(f, g, stop.stopId);
  const cmd = await handoffFor(f, g),
    id = cmd.operationId;
  const route = "handoffs/" + id + "/";
  const saved = changedObject(
    kind === "empty" ? orig : undefined,
    kind === "damage",
    kind === "unicode" ? "résumé.txt" : "private.txt",
  );
  const claim = { handoffId: id, stop: proof, content: saved.content };
  const upload = async () => {
    const ready = await f.server(route + "prepare", claim);
    expect(ready.status).toBe(200);
    return f.stream(true, id, g, saved.data);
  };
  return { binding, g, stop, proof, cmd, id, route, claim, upload, saved };
}
