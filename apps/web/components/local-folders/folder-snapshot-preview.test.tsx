import { randomUUID } from "node:crypto";
import { FolderExportPreview } from "@ocw/contracts/folder-native";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { FolderSnapshotPreview } from "./folder-snapshot-preview";
import { acceptSnapshotPreview, confirmSnapshot, exportProblem, matchingStart } from "./snapshot-api";

const selection = {
  startId: randomUUID(),
  folderId: randomUUID(),
  revision: 4,
  originDeviceId: randomUUID(),
  serviceDeviceId: randomUUID(),
  runtime: "codex" as const,
  model: "workspace-a",
  source: { kind: "git" as const, ref: "HEAD" },
};
const preview = FolderExportPreview.parse({
  kind: "preview",
  selection,
  alias: "Study notes",
  serviceName: "Build server",
  serviceOwnerName: "Casey",
  serviceOwnerId: randomUUID(),
  administrators: 2,
  files: 3,
  bytes: 1832,
  commit: "1".repeat(40),
  digest: "2".repeat(64),
  baseline: "3".repeat(64),
  expiresAt: Date.now() + 60000,
  exclusions: { binary: 4, protected: 3, unsafe: 1 },
});
it("names the actual readers, workspace payer, immutable revision, expiry, exclusions and separate confirmation", () => {
  const text = renderToStaticMarkup(<FolderSnapshotPreview preview={preview} />);
  for (const label of [
    "Build server",
    "Casey",
    "2 administrators",
    "Workspace account",
    preview.baseline,
    preview.commit!,
    "4 binary",
    "3 protected",
    "7 days",
    "3 files",
    "expires",
  ])
    expect(text).toContain(label);
  expect(text).not.toContain(preview.digest);
  expect(text).not.toContain(selection.folderId);
});
it("invalidates changed choices, cancellation, offline, unsupported, busy or expired previews without sending a replacement", async () => {
  const confirmFolderExport = vi.fn().mockResolvedValue({ kind: "refused", code: "cancelled" });
  const desk = { confirmFolderExport };
  expect(acceptSnapshotPreview(selection, preview)).toEqual(preview);
  for (const change of [
    { source: { kind: "archive" as const } },
    { startId: randomUUID() },
    { model: "other" },
    { serviceDeviceId: randomUUID() },
  ]) {
    expect(acceptSnapshotPreview({ ...selection, ...change }, preview)).toBeNull();
  }
  expect(await confirmSnapshot(desk, { ...preview, expiresAt: 1 })).toMatchObject({
    kind: "refused",
    code: "expired",
  });
  expect(confirmFolderExport).not.toHaveBeenCalled();
  expect(await confirmSnapshot(desk, preview)).toMatchObject({ kind: "refused", code: "cancelled" });
  expect(confirmFolderExport).toHaveBeenCalledExactlyOnceWith({
    startId: selection.startId,
    digest: preview.digest,
  });
  for (const code of ["conflict", "busy", "offline", "unsupported", "changed", "unavailable"] as const)
    expect(exportProblem(code).length).toBeGreaterThan(12);
});
it("navigates to a verified binding only for the exact preparation and generation", () => {
  const ack = {
    kind: "started" as const,
    startId: selection.startId,
    preparationId: randomUUID(),
    generation: 2,
  };
  const sessionId = randomUUID();
  const status = {
    ...ack,
    sessionId,
    phase: "executing" as const,
    folderId: selection.folderId,
    originDeviceId: selection.originDeviceId,
    serviceDeviceId: selection.serviceDeviceId,
  };
  expect(matchingStart(ack, selection, status)).toBe(sessionId);
  for (const update of [
    { sessionId: null },
    { generation: 3 },
    { preparationId: randomUUID() },
    { phase: "closing" as const },
    { folderId: randomUUID() },
  ])
    expect(matchingStart(ack, selection, { ...status, ...update })).toBeNull();
});
