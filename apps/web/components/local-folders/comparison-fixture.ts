import { createHash, randomUUID } from "node:crypto";
import type { FolderFile } from "@ocw/contracts";
import {
  FolderComparison,
  type FolderComparisonFile,
  type FolderDevice,
  type FolderSelection,
} from "@ocw/contracts/folder-native";
import { at, now, released, sessionStatus } from "./status-fixture";

const sha = (t: string) => createHash("sha256").update(t).digest("hex");
const file = (path: string, text: string, mode = 0o600): FolderFile => ({
  path,
  bytes: Buffer.byteLength(text),
  mode,
  sha256: sha(text),
});
export function comparisonFixture() {
  const status = released(sessionStatus()),
    { preparationId, generation, originDeviceId, folderId, baseline } = status;
  const scope = { deviceId: originDeviceId, ownerId: randomUUID(), organizationId: randomUUID() };
  const target = { preparationId, generation, originDeviceId, resultId: status.resultId! };
  const device: FolderDevice = {
    ...scope,
    connected: true,
    local: [{ folderId, revision: 4, ready: true, pendingSync: false, grants: [] }],
  };
  const base = "a\nold\nz",
    saved = "a\nmy save\nz",
    returned = "a\n<script>![](file)</script>\nz";
  const path = "copy/essay.md",
    before = file(path, base),
    after = file(path, returned, 0o640);
  const edited = randomUUID(),
    renamed = randomUUID(),
    removed = randomUUID(),
    blocked = randomUUID(),
    added = randomUUID(),
    mode = randomUUID();
  const old = file("draft.txt", base),
    gone = file("extra.txt", base),
    run = file("mode.txt", base);
  const preview = FolderComparison.parse({
    kind: "comparison",
    alias: "Book draft",
    folderId,
    baseline,
    target,
    previewId: randomUUID(),
    digest: sha("proof"),
    validUntil: now + 45000,
    createdAt: at(-12000),
    expiresAt: status.expiresAt,
    items: [
      {
        itemId: edited,
        change: { kind: "edited", before, after },
        saved: file(path, saved),
        destination: null,
        status: "conflict",
        reason: "modified",
      },
      {
        itemId: renamed,
        change: { kind: "renamed", before: old, after: { ...old, path: "final.txt" } },
        saved: old,
        destination: null,
        status: "ready",
        reason: "unchanged",
      },
      {
        itemId: removed,
        change: { kind: "removed", before: gone, after: null },
        saved: gone,
        destination: null,
        status: "ready",
        reason: "unchanged",
      },
      {
        itemId: blocked,
        change: { kind: "added", before: null, after: file("locked.txt", base) },
        saved: null,
        destination: null,
        status: "withheld",
        reason: "unavailable",
      },
      {
        itemId: added,
        change: { kind: "added", before: null, after: file("new.txt", base) },
        saved: null,
        destination: null,
        status: "ready",
        reason: "unchanged",
      },
      {
        itemId: mode,
        change: { kind: "mode", before: run, after: { ...run, mode: 0o640 } },
        saved: run,
        destination: null,
        status: "ready",
        reason: "unchanged",
      },
    ],
  });
  const detail: FolderComparisonFile = {
    kind: "comparison-file",
    target,
    itemId: edited,
    digest: preview.digest,
    previewId: preview.previewId,
    validUntil: preview.validUntil,
    base,
    saved,
    returned,
    destination: null,
  };
  const bridge = {
    localFolderDevice: async () => device,
    compareFolderResult: async () => preview,
    compareFolderFile: async () => detail,
    applyFolderSelection: async (input: FolderSelection) => ({
      kind: "applied-selection" as const,
      pendingSync: false,
      receipt: {
        resultId: target.resultId,
        generation,
        selectionId: randomUUID(),
        items: input.choices.map((c) => ({
          itemId: c.itemId,
          outcome: c.decision === "keep" ? ("kept" as const) : ("applied" as const),
        })),
      },
    }),
  };
  const context = { scope, status, now: () => now };
  return { context, device, target, bridge, preview, detail, edited, renamed, removed, blocked, added, mode };
}
