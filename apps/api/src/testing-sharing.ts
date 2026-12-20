import {
  type FileShareRequest,
  FileShareReview,
  type FileShareRole,
  type FileShareSubject,
  SavedFile,
} from "@ocw/contracts";
import { afterAll, beforeAll } from "vitest";
import type { TestClient } from "./testing";
import { type SandboxStack, startSandboxStack } from "./testing-sandbox";
import { startTestStorage, type TestStorage, uploadAttachment } from "./testing-storage";
import { ok } from "./testing-tool-approvals";

/** Real owner and recipient sessions, an administrator and a second tenant. Every suite owns its Garage. */
export function sharingFixture(options: Record<string, string> = {}) {
  let storage: TestStorage;
  let fixture: SandboxStack;
  beforeAll(async () => {
    storage = await startTestStorage();
    fixture = await startSandboxStack({ env: { ...storage.env, ...options } });
  }, 240000);
  afterAll(async () => {
    try {
      await fixture?.stop();
    } finally {
      await storage?.stop();
    }
  }, 120000);
  return () => fixture;
}

export const filesApi = "/api/v1/files";
export const savedApi = "/api/v1/me/saved-files";
export const shareApi = `${filesApi}/shares`;
export const incomingApi = `${filesApi}/shared`;
export const makeNote = async (
  owner: TestClient,
  name = "Stock.txt",
  folder = "",
  content = "Approved stock count",
) => SavedFile.parse(await ok(owner.request("POST", savedApi, { kind: "new", name, folder, content })));
export const replaceNote = async (owner: TestClient, id: string, expectedVersion: number, content: string) =>
  SavedFile.parse(await ok(owner.request("PATCH", `${savedApi}/${id}`, { expectedVersion, content })));

export async function sendUpload(
  owner: TestClient,
  id: string,
  name = "Stock.txt",
  content = "Original attachment",
) {
  const attachmentId = await uploadAttachment(owner, id, {
    name,
    type: "text/plain",
    bytes: Buffer.from(content),
  });
  const msg = await ok(
    owner.request("POST", `/api/v1/conversations/${id}/messages`, {
      body: "Read the attached inventory.",
      attachmentIds: [attachmentId],
    }),
  );
  return { attachmentId, messageId: msg.id as string };
}

export async function sharingTeam(f: SandboxStack, name = "Logistics") {
  const dept = await ok(
    f.victor.request("POST", "/api/v1/units", {
      kind: "department",
      name: `${name} department`,
      parentId: null,
    }),
  );
  const team = await ok(f.victor.request("POST", "/api/v1/units", { kind: "team", name, parentId: dept.id }));
  const id = String(team.id);
  const endpoint = `/api/v1/units/${id}/members`;
  const add = async (userId = f.alexId) => ok(f.victor.request("POST", endpoint, { userId }));
  const remove = async (userId = f.alexId) => f.victor.request("DELETE", `${endpoint}/${userId}`);
  await add();
  return { subject: { kind: "team" as const, id }, add, remove, departmentId: dept.id as string };
}
export const shareFile = (
  file: SavedFile,
  subject: FileShareSubject,
  role: FileShareRole = "viewer",
): FileShareRequest => ({
  selection: { kind: "file", ref: { root: "saved", savedFileId: file.id }, version: file.version },
  subject,
  role,
});
export async function reviewShare(sender: TestClient, request: FileShareRequest) {
  const preview = FileShareReview.parse(await ok(sender.request("POST", `${shareApi}/preview`, request)));
  const { receiptId, commitment } = preview.receipt;
  const confirm = { ...request, receiptId, commitment };
  const apply = () => sender.request("POST", `${shareApi}/confirm`, confirm);
  return { preview, confirm, apply };
}
export const sendShare = async (sender: TestClient, request: FileShareRequest) =>
  ok((await reviewShare(sender, request)).apply());
