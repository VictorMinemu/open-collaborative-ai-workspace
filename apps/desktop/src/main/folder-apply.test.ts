import { randomUUID } from "node:crypto";
import type {
  FolderApplyConfirmation,
  FolderAuthorityReply,
  FolderAuthorityRequest,
  FolderDesktopIdentity,
  FolderSelection,
} from "@ocw/contracts/folder-native";
import { expect, it, vi } from "vitest";
import { applyFolderSelection, saveFolderRecovery, stopFolderSelection } from "./local-folders";

function fixture() {
  const identity: FolderDesktopIdentity = {
    organizationId: randomUUID(),
    ownerId: randomUUID(),
    deviceId: randomUUID(),
    ownerName: "Dana",
    deviceName: "Laptop",
    agents: [],
  };
  const target = {
    resultId: randomUUID(),
    generation: 2,
    originDeviceId: identity.deviceId,
    preparationId: randomUUID(),
  };
  const change = {
    kind: "removed" as const,
    before: { path: "draft.md", sha256: "e".repeat(64), bytes: 12, mode: 0o600 },
    after: null,
  };
  const itemId = randomUUID(),
    selectionId = randomUUID();
  const proof = { target, digest: "f".repeat(64), previewId: randomUUID() };
  const selection: FolderSelection = { ...proof, choices: [{ itemId, decision: "apply", remove: true }] };
  const prepared: FolderApplyConfirmation = {
    kind: "confirm-apply",
    selection,
    selectionId,
    digest: "d".repeat(64),
    ticket: randomUUID(),
    baseline: "a".repeat(64),
    alias: "Drafts",
    validUntil: Date.now() + 40000,
    items: [
      { itemId, change, reason: "unchanged", status: "ready", saved: change.before, destination: null },
    ],
  };
  const receipt = {
    resultId: target.resultId,
    selectionId,
    generation: 2,
    items: [{ itemId, outcome: "applied" as const }],
  };
  const copy = {
    id: randomUUID(),
    originDeviceId: identity.deviceId,
    folderId: randomUUID(),
    revision: 1,
    sha256: "b".repeat(64),
    path: "saved.md",
  };
  const request = vi.fn(async (message: FolderAuthorityRequest): Promise<FolderAuthorityReply> => {
    switch (message.step) {
      case "apply-review":
        return prepared;
      case "apply-confirm":
        return { kind: "applied-selection", receipt, pendingSync: false };
      case "apply-interrupt":
        return { kind: "interrupted", accepted: true };
      case "recovery-review":
        return {
          kind: "confirm-copy",
          request: copy,
          ticket: randomUUID(),
          alias: "Drafts",
          digest: "a".repeat(64),
          validUntil: Date.now() + 30000,
          source: {
            id: copy.id,
            sha256: copy.sha256,
            bytes: 6,
            path: "earlier.md",
            lateSave: true,
            createdAt: new Date().toISOString(),
          },
        };
      case "recovery-confirm":
        return { kind: "copied", id: copy.id, path: copy.path };
      default:
        return { kind: "refused", code: "cancelled" };
    }
  });
  const ctx = {
    identity: vi.fn(async () => identity),
    trusted: vi.fn(() => true),
    confirm: vi.fn(async (_detail: string) => true),
    request,
  };
  return {
    identity,
    selection,
    proof,
    prepared,
    receipt,
    copy,
    ctx,
    steps: () => request.mock.calls.map((c) => c[0].step),
  };
}
it("requires the current native owner and exact destructive summary before forwarding a private ticket", async () => {
  const f = fixture();
  expect(await applyFolderSelection(f.selection, f.ctx)).toMatchObject({
    kind: "applied-selection",
    receipt: f.receipt,
  });
  expect(f.steps()).toEqual(["apply-review", "apply-confirm"]);
  const message = f.ctx.confirm.mock.calls[0]![0];
  for (const term of [
    "Drafts",
    "draft.md",
    "Dana",
    "Laptop",
    "1",
    "unsaved",
    f.prepared.baseline.slice(0, 12),
    "Remove",
  ])
    expect(message).toContain(term);
  expect(f.ctx.request.mock.calls[1]![0]).toEqual({
    step: "apply-confirm",
    identity: f.identity,
    ticket: f.prepared.ticket,
    digest: f.prepared.digest,
  });
  expect(await stopFolderSelection(f.proof, f.ctx)).toEqual({ kind: "interrupted", accepted: true });
  expect(f.ctx.confirm).toHaveBeenCalledTimes(1);
});
it("cancels when navigation, expiry or selected hashes change and rejects untrusted renderer approval fields", async () => {
  for (const variant of ["deny", "account", "expired", "different", "renderer", "deletion", "device"]) {
    const f = fixture();
    let selection: unknown = f.selection;
    if (variant === "deny") f.ctx.confirm.mockResolvedValue(false);
    if (variant === "account")
      f.ctx.confirm.mockImplementation(async () => {
        f.ctx.identity.mockResolvedValue({ ...f.identity, ownerId: randomUUID() });
        return true;
      });
    if (variant === "expired") f.prepared.validUntil = Date.now() - 1;
    if (variant === "different") f.prepared.selection = { ...f.selection, digest: "a".repeat(64) };
    if (variant === "renderer") selection = { ...f.selection, ticket: f.prepared.ticket };
    if (variant === "deletion")
      f.selection.choices = [{ itemId: f.prepared.items[0]!.itemId, decision: "apply", remove: false }];
    if (variant === "device")
      selection = { ...f.selection, target: { ...f.selection.target, originDeviceId: randomUUID() } };
    expect((await applyFolderSelection(selection, f.ctx)).kind).toBe("refused");
    expect(f.steps()).not.toContain("apply-confirm");
    if (variant === "deny" || variant === "account") expect(f.steps()).toContain("apply-cancel");
  }
});
it("confirms recovery separately with both names and refuses an injected destination or a switched owner", async () => {
  const f = fixture();
  expect((await saveFolderRecovery(f.copy, f.ctx)).kind).toBe("copied");
  expect(f.ctx.confirm.mock.calls[0]![0]).toContain("earlier.md");
  expect(f.ctx.confirm.mock.calls[0]![0]).toContain("saved.md");
  expect((await saveFolderRecovery({ ...f.copy, root: "untrusted" }, f.ctx)).kind).toBe("refused");
  const g = fixture();
  g.ctx.confirm.mockImplementation(async () => {
    g.ctx.identity.mockResolvedValue({ ...g.identity, ownerId: randomUUID() });
    return true;
  });
  expect((await saveFolderRecovery(g.copy, g.ctx)).kind).toBe("refused");
  expect(g.steps()).not.toContain("recovery-confirm");
});
