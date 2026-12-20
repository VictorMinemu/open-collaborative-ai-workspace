import { randomUUID } from "node:crypto";
import type {
  FolderAuthorityRequest,
  FolderDesktopIdentity,
  FolderExportPreview,
} from "@ocw/contracts/folder-native";
import { expect, it, vi } from "vitest";
import { confirmFolderExport, previewFolderExport } from "./local-folders";

function fixture(git = false) {
  const identity: FolderDesktopIdentity = {
    organizationId: randomUUID(),
    ownerId: randomUUID(),
    deviceId: randomUUID(),
    ownerName: "Dana",
    deviceName: "Laptop",
    agents: [],
  };
  const request = {
    folderId: randomUUID(),
    revision: 1,
    originDeviceId: identity.deviceId,
    serviceDeviceId: randomUUID(),
    runtime: "codex" as const,
    model: "model-1",
    source: git ? { kind: "git" as const, ref: "refs/heads/main" } : { kind: "archive" as const },
    startId: randomUUID(),
  };
  const preview: FolderExportPreview = {
    kind: "preview",
    selection: request,
    alias: "Design files",
    serviceName: "Studio",
    serviceOwnerName: "Sky",
    serviceOwnerId: randomUUID(),
    administrators: 2,
    bytes: 1043,
    files: 5,
    baseline: "c".repeat(64),
    digest: "a".repeat(64),
    expiresAt: Date.now() + 50000,
    exclusions: { protected: 1, binary: 2, unsafe: 0 },
    ...(git ? { commit: "b".repeat(40) } : {}),
  };
  const ticket = randomUUID();
  const proof = { startId: request.startId, digest: preview.digest };
  const steps: string[] = [];
  const ctx = {
    identity: vi.fn(async () => identity),
    trusted: vi.fn(() => true),
    confirm: vi.fn(async (_text: string) => true),
    request: vi.fn(async (message: FolderAuthorityRequest) => {
      steps.push(message.step);
      if (message.step === "export-preview") return preview;
      if (message.step === "export-review") return { kind: "confirm-export" as const, preview, ticket };
      if (message.step === "export-confirm" && message.ticket === ticket && message.digest === proof.digest)
        return {
          kind: "started" as const,
          preparationId: randomUUID(),
          generation: 1,
          startId: request.startId,
        };
      return { kind: "refused" as const, code: "cancelled" as const };
    }),
  };
  return { request, preview, ticket, proof, ctx, steps, identity };
}
it.each([true, false])(
  "requires separate native consent over one exact preview, without any bot grants (Git %s)",
  async (git) => {
    const f = fixture(git);
    const preview = await previewFolderExport(f.request, f.ctx);
    expect(preview).toEqual(f.preview);
    expect(JSON.stringify(preview)).not.toContain(f.ticket);
    expect(f.ctx.confirm).not.toHaveBeenCalled();
    expect((await confirmFolderExport(f.proof, f.ctx)).kind).toBe("started");
    expect(f.steps).toEqual(["export-preview", "export-review", "export-confirm"]);
    const detail = f.ctx.confirm.mock.calls[0]![0];
    for (const text of [
      "Design files",
      "Studio",
      "Sky",
      f.preview.serviceOwnerId,
      "2 administrator",
      "5 files",
      "1043 bytes",
      "2 binary",
      "1 protected",
      f.preview.baseline,
      "Save open files first",
      "7 days",
      git ? f.preview.commit! : "Folder archive",
      "model-1",
    ])
      expect(detail).toContain(text);
  },
);
it("cancels on account replacement, a stale destination or audience digest, navigation and native decline", async () => {
  for (const kind of ["identity", "service", "audience", "navigation", "decline", "expired"]) {
    const f = fixture();
    f.ctx.confirm.mockImplementation(async () => {
      if (kind === "identity") f.ctx.identity.mockResolvedValue({ ...f.identity, ownerId: randomUUID() });
      if (kind === "navigation") f.ctx.trusted.mockReturnValue(false);
      return kind !== "decline";
    });
    if (kind === "service" || kind === "audience") f.preview.digest = "d".repeat(64);
    if (kind === "expired") f.preview.expiresAt = Date.now() - 1;
    expect((await confirmFolderExport(f.proof, f.ctx)).kind).toBe("refused");
    expect(f.steps).not.toContain("export-confirm");
    if (kind === "decline") expect(f.steps).toContain("export-cancel");
  }
});
it("refuses path injection and detached surfaces before requesting a local preview", async () => {
  const f = fixture();
  expect((await previewFolderExport({ ...f.request, path: "untrusted" }, f.ctx)).kind).toBe("refused");
  f.ctx.trusted.mockReturnValue(false);
  expect((await previewFolderExport(f.request, f.ctx)).kind).toBe("refused");
  expect(f.steps).toEqual([]);
});
