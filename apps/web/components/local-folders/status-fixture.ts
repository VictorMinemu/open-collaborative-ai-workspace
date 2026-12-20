import { randomUUID } from "node:crypto";
import type { FolderSessionStatus } from "@ocw/contracts";
export const now = Date.parse("2026-08-10T14:00:00.000Z");
export const at = (delta: number) => new Date(now + delta).toISOString();
export function sessionStatus(input: Partial<FolderSessionStatus> = {}): FolderSessionStatus {
  return {
    folderId: randomUUID(),
    generation: 7,
    preparationId: randomUUID(),
    originDeviceId: randomUUID(),
    serviceDeviceId: randomUUID(),
    sessionId: randomUUID(),
    phase: "executing",
    disposition: "waiting",
    baseline: "1a".repeat(32),
    createdAt: at(-600000),
    lastContactAt: at(-15000),
    releasedAt: null,
    expiresAt: null,
    dispatchedAt: at(-540000),
    originReleasedAt: null,
    resultId: null,
    ...input,
  };
}
export const released = (row: FolderSessionStatus, change: Partial<FolderSessionStatus> = {}) =>
  sessionStatus({
    ...row,
    phase: "released",
    disposition: "pending",
    releasedAt: at(-10000),
    originReleasedAt: at(-5000),
    resultId: randomUUID(),
    expiresAt: at(7200000),
    ...change,
  });
