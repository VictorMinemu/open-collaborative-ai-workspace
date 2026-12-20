import { randomUUID } from "node:crypto";
import type { FolderAuthorityReply, FolderAuthorityRequest } from "@ocw/contracts/folder-native";
import { expect, it, vi } from "vitest";
import {
  compareFolderResult,
  confirmFolderConsent,
  type FolderMainContext,
  listFolderRecovery,
} from "./local-folders";

const folderPrivacy = randomUUID().replaceAll("-", "");
const absolute = "/private/fixture/" + folderPrivacy;
const secret = ["sk", "proj", folderPrivacy].join("-");
const identity = {
  organizationId: randomUUID(),
  ownerId: randomUUID(),
  deviceId: randomUUID(),
  deviceName: "Studio",
  ownerName: "Owner",
  agents: [],
};
const intent = { kind: "choose", alias: "Notes" };
const target = {
  originDeviceId: identity.deviceId,
  resultId: randomUUID(),
  generation: 2,
  preparationId: randomUUID(),
};
const address = { originDeviceId: identity.deviceId, folderId: randomUUID(), revision: 2 };
function fixture() {
  const ticket = randomUUID();
  const preview = {
    kind: "confirm" as const,
    alias: "Notes",
    ticket,
    digest: "3".repeat(64),
    grants: [],
    expiresAt: Date.now() + 45000,
  };
  const request = vi.fn(async (message: FolderAuthorityRequest): Promise<FolderAuthorityReply> => {
    if (message.step === "prepare") return preview;
    if (message.step === "confirm")
      return { kind: "saved", folderId: address.folderId, revision: 2, pendingSync: false };
    return { kind: "refused", code: "cancelled" };
  });
  const ctx = {
    trusted: () => true,
    choose: async () => absolute,
    identity: async () => identity,
    confirm: vi.fn(async (_text: string) => true),
    request,
  } satisfies FolderMainContext;
  return { ctx, ticket, request, preview };
}
it("shows the chosen location in the native decision only and releases neither ticket nor location to the renderer", async () => {
  const { ctx, ticket, request } = fixture();
  const answer = await confirmFolderConsent(intent, ctx);
  expect(answer).toEqual({ kind: "saved", folderId: address.folderId, revision: 2, pendingSync: false });
  expect(ctx.confirm).toHaveBeenCalledWith(expect.stringContaining(absolute));
  expect(request.mock.calls[1]?.[0]).toMatchObject({ step: "confirm", ticket });
  expect(JSON.stringify(answer)).not.toContain(ticket);
  expect(JSON.stringify(answer)).not.toContain(folderPrivacy);
  ctx.confirm.mockResolvedValueOnce(false);
  expect(await confirmFolderConsent(intent, ctx)).toEqual({ kind: "refused", code: "cancelled" });
  expect(request.mock.calls.at(-1)?.[0]).toMatchObject({ step: "cancel", ticket });
});
it("turns failures, stale authority replies and mixed error payloads into a fixed unavailable response", async () => {
  const { ctx, request, preview } = fixture();
  const refused = { kind: "refused", code: "unavailable" };
  for (const suspect of [
    absolute,
    "\\\\fixture\\folder\\" + folderPrivacy,
    "D:\\users\\" + folderPrivacy,
    secret,
  ]) {
    request.mockRejectedValueOnce(new Error(suspect, { cause: { value: [{ error: secret }] } }));
    expect(await confirmFolderConsent(intent, ctx)).toEqual(refused);
    request.mockResolvedValueOnce({ ...preview, alias: suspect });
    expect(await confirmFolderConsent(intent, ctx)).toEqual(refused);
    request.mockRejectedValueOnce(new Error(suspect));
    expect(await compareFolderResult(target, ctx)).toEqual(refused);
    request.mockRejectedValueOnce(new Error(suspect));
    expect(await listFolderRecovery(address, ctx)).toEqual(refused);
  }
  expect(ctx.confirm).not.toHaveBeenCalled();
  expect(await confirmFolderConsent({ ...intent, root: absolute }, ctx)).toEqual(refused);
});
