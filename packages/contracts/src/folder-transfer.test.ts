import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
  FolderCapabilities,
  FolderCommand,
  FolderReceipt,
  FolderTransfer,
  folderGeneration,
} from "./folder-transfer";

const preparation = {
  phase: "preparation",
  organizationId: randomUUID(),
  ownerId: randomUUID(),
  folderId: randomUUID(),
  generation: 2,
  preparationId: randomUUID(),
  originDeviceId: randomUUID(),
  serviceDeviceId: randomUUID(),
};
it("requires distinct devices and an exact binding on execution, stop and release", () => {
  const execution = { ...preparation, phase: "execution", sessionId: randomUUID() };
  for (const g of [preparation, execution]) {
    const stopId = randomUUID();
    const command = { action: "stop", operationId: randomUUID(), generation: g, stopId };
    expect(FolderCommand.parse(command)).toEqual(command);
    expect(FolderCommand.safeParse({ ...command, path: "name" }).success).toBe(false);
    expect(FolderReceipt.parse({ kind: "stopped", generation: g, stopId, quiescent: true }).kind).toBe(
      "stopped",
    );
    expect(
      FolderReceipt.safeParse({ kind: "stopped", generation: g, stopId, quiescent: false }).success,
    ).toBe(false);
  }
  for (const g of [
    { ...preparation, sessionId: randomUUID() },
    { ...execution, sessionId: undefined },
    { ...preparation, preparationId: undefined },
    { ...execution, originDeviceId: execution.serviceDeviceId },
  ])
    expect(folderGeneration.safeParse(g).success).toBe(false);
});
it("keeps legacy peers unsupported and rejects a claim of isolation without proof", () => {
  expect(FolderCapabilities.safeParse({ source: { version: 1, write: true } }).success).toBe(true);
  for (const c of [{}, { source: { version: 2 } }, { service: { version: 1, isolated: false } }])
    expect(FolderCapabilities.safeParse(c).success).toBe(false);
});

it("accepts a current review revision only on an older result download", () => {
  const base = {
    generation: preparation,
    operationId: randomUUID(),
    claimId: randomUUID(),
    objectId: randomUUID(),
    sha256: "1".repeat(64),
    manifestSha256: "2".repeat(64),
    expiresAt: new Date(Date.now() + 10000).toISOString(),
    bytes: 3,
    purpose: "result",
    direction: "download",
    revision: 2,
  };
  expect(FolderTransfer.parse(base)).toEqual(base);
  expect(FolderTransfer.parse({ ...base, reviewRevision: 3 })).toMatchObject({
    revision: 2,
    reviewRevision: 3,
  });
  for (const input of [
    { reviewRevision: 2 },
    { reviewRevision: 1 },
    { direction: "upload" },
    { purpose: "snapshot" },
  ])
    expect(FolderTransfer.safeParse({ ...base, reviewRevision: 3, ...input }).success).toBe(false);
});
