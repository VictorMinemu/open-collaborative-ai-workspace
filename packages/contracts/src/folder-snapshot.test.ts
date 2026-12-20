import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { FolderChanges, FolderManifest, FolderWriteReview, folderApprovalFits } from "./folder-snapshot";

const entry = { path: "a.txt", mode: 0o600, bytes: 1, sha256: "b".repeat(64) };
it("requires complete, canonical manifests and paired renames with exact old and new hashes", () => {
  const b = { ...entry, path: "b.txt" };
  const baseline = { version: 1, complete: true, files: [entry, b] };
  expect(FolderManifest.parse(baseline)).toEqual(baseline);
  for (const files of [[b, entry], [entry, { ...b, path: "A.TXT" }], [{ ...entry, mode: 0o4777 }]])
    expect(FolderManifest.safeParse({ ...baseline, files }).success).toBe(false);
  const rename = { kind: "renamed", before: entry, after: b };
  expect(FolderChanges.parse([rename])).toEqual([rename]);
  for (const c of [
    { ...rename, before: null },
    { ...rename, after: entry },
    { ...rename, after: { ...b, sha256: "d".repeat(64) } },
    { kind: "removed", after: null },
  ])
    expect(FolderChanges.safeParse([c]).success).toBe(false);
});
it("limits full escaped approval bytes and requires a complete verified previous file or absence", () => {
  const base = {
    approvalId: randomUUID(),
    actionHash: entry.sha256,
    folderId: randomUUID(),
    revision: 1,
    path: entry.path,
  };
  expect(FolderWriteReview.safeParse({ ...base, before: { kind: "absent" } }).success).toBe(true);
  expect(
    FolderWriteReview.safeParse({ ...base, before: { kind: "existing", sha256: entry.sha256 } }).success,
  ).toBe(false);
  expect(folderApprovalFits({ text: "é".repeat(16000) })).toBe(true);
  expect(folderApprovalFits({ text: '"'.repeat(17000) })).toBe(false);
});
