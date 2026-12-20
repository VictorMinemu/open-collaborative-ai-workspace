import { randomUUID } from "node:crypto";
import type {
  FolderAuthorityRequest,
  FolderComparison,
  FolderDesktopIdentity,
} from "@ocw/contracts/folder-native";
import { expect, it, vi } from "vitest";
import { compareFolderFile, compareFolderResult } from "./local-folders";

function fixture() {
  const identity: FolderDesktopIdentity = {
    organizationId: randomUUID(),
    ownerId: randomUUID(),
    deviceId: randomUUID(),
    ownerName: "Dana",
    deviceName: "Work laptop",
    agents: [],
  };
  const target = {
    resultId: randomUUID(),
    generation: 3,
    preparationId: randomUUID(),
    originDeviceId: identity.deviceId,
  };
  const before = { path: "notes.txt", mode: 0o600, bytes: 5, sha256: "b".repeat(64) };
  const after = { ...before, bytes: 4, sha256: "a".repeat(64) };
  const itemId = randomUUID(),
    digest = "c".repeat(64),
    previewId = randomUUID();
  const preview: FolderComparison = {
    kind: "comparison",
    target,
    digest,
    previewId,
    alias: "Drafts",
    folderId: randomUUID(),
    baseline: "b".repeat(64),
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 100000).toISOString(),
    validUntil: Date.now() + 30000,
    items: [
      {
        itemId,
        status: "ready",
        reason: "unchanged",
        change: { kind: "edited", before, after },
        saved: before,
        destination: null,
      },
    ],
  };
  const request = { target, digest, previewId, itemId };
  const detail = {
    kind: "comparison-file" as const,
    ...request,
    validUntil: preview.validUntil,
    base: "First",
    saved: "First",
    returned: "Next",
    destination: null,
  };
  const ctx = {
    identity: vi.fn(async () => identity),
    trusted: vi.fn(() => true),
    narrowOnly: vi.fn(() => false),
    confirm: vi.fn(async () => true),
    request: vi.fn(async (body: FolderAuthorityRequest) => (body.step === "compare" ? preview : detail)),
  };
  return { ctx, identity, preview, target, request, detail };
}
it("keeps three-way comparison on the authenticated owner's trusted top frame with a bounded private response", async () => {
  const { ctx, target, preview, identity, detail, request } = fixture();
  expect(await compareFolderResult(target, ctx)).toEqual(preview);
  expect(await compareFolderFile(request, ctx)).toEqual(detail);
  expect(ctx.request.mock.calls.map((c) => c[0])).toEqual([
    { step: "compare", identity, target },
    { step: "compare-file", identity, request },
  ]);
  expect(ctx.confirm).not.toHaveBeenCalled();
});
it("refuses renderer roots, injected chosen paths, foreign origins and an untrusted or offline subject before contacting the daemon", async () => {
  const { ctx, target, request } = fixture();
  for (const bad of [
    { ...target, root: "chosen" },
    { ...target, originDeviceId: randomUUID() },
    { ...target, resultId: randomUUID(), folderId: randomUUID() },
  ])
    expect((await compareFolderResult(bad, ctx)).kind).toBe("refused");
  expect((await compareFolderFile({ ...request, path: "note.txt" }, ctx)).kind).toBe("refused");
  ctx.trusted.mockReturnValueOnce(false);
  expect((await compareFolderResult(target, ctx)).kind).toBe("refused");
  ctx.narrowOnly.mockReturnValue(true);
  expect((await compareFolderFile(request, ctx)).kind).toBe("refused");
  expect(ctx.request).not.toHaveBeenCalled();
});
it("discards late responses on identity switch, navigation, stale preview, oversized text or changed comparison identity", async () => {
  const { ctx, target, identity, preview, detail, request } = fixture();
  ctx.identity.mockResolvedValueOnce(identity).mockResolvedValueOnce({ ...identity, ownerId: randomUUID() });
  expect((await compareFolderResult(target, ctx)).kind).toBe("refused");
  ctx.request.mockImplementationOnce(async () => {
    ctx.trusted.mockReturnValue(false);
    return detail;
  });
  expect((await compareFolderFile(request, ctx)).kind).toBe("refused");
  ctx.trusted.mockReturnValue(true);
  for (const bad of [
    { ...preview, validUntil: Date.now() - 1 },
    { ...preview, target: { ...target, generation: 5 } },
  ]) {
    ctx.request.mockResolvedValueOnce(bad);
    expect((await compareFolderResult(target, ctx)).kind).toBe("refused");
  }
  for (const bad of [
    { ...detail, digest: "f".repeat(64) },
    { ...detail, itemId: randomUUID() },
    { ...detail, previewId: randomUUID() },
    { ...detail, validUntil: Date.now() - 1 },
    { ...detail, saved: "a".repeat(1024 * 1024 + 1) },
    { ...detail, returned: "/private/secret-location" },
  ]) {
    ctx.request.mockResolvedValueOnce(bad);
    expect((await compareFolderFile(request, ctx)).kind).toBe("refused");
  }
});
