import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { PostMessageRequest } from "./chat";
import { FileShareRequest, FileShareReview, SharedFileEdit, SharedFileRef } from "./file-sharing";
import { FileRef } from "./files";
import { AgentChannelSearchResponse, SearchOverview, SharedSearchHit } from "./search";

const id = randomUUID(),
  selection = { kind: "file", ref: { root: "saved", savedFileId: id }, version: 1 };
const folder = {
  kind: "folder",
  folderId: randomUUID(),
  generation: 3,
  items: [{ savedFileId: id, version: 1 }],
};
const request = { selection, subject: { kind: "person", id: randomUUID() }, role: "viewer" };
const shared = { root: "shared", itemId: randomUUID(), generation: 2, version: 4 };
it("keeps message and tool projections distinct from transferable file authority", () => {
  const question = { body: "Check the stock", sharedRef: shared };
  expect(PostMessageRequest.parse(question)).toMatchObject(question);
  for (const patch of [
    { fileRef: selection.ref },
    { attachmentIds: [id] },
    { sharedRef: { ...shared, root: "saved" } },
  ])
    expect(PostMessageRequest.safeParse({ ...question, ...patch }).success).toBe(false);
  const file = {
    kind: "file",
    id: shared.itemId,
    at: "2026-12-13T10:00:00Z",
    title: "Guide",
    where: "Shared with me",
    snippet: "guide",
    sharedRef: shared,
  };
  const answer = { block: "guide", hits: [file], hidden: 0 };
  expect(AgentChannelSearchResponse.parse(answer)).toEqual(answer);
  for (const patch of [{ kind: "memory" }, { id: randomUUID() }])
    expect(AgentChannelSearchResponse.safeParse({ ...answer, hits: [{ ...file, ...patch }] }).success).toBe(
      false,
    );
});
it("requires one reviewed subject, explicit role and stable non-root selection", () => {
  for (const kind of ["person", "team", "channel"])
    for (const role of ["viewer", "editor"])
      for (const choice of [selection, folder]) {
        const input = { subject: { kind, id }, role, selection: choice };
        expect(FileShareRequest.parse(input)).toEqual(input);
      }
  for (const patch of [
    { role: "owner" },
    { public: true },
    { ownerId: id },
    { selection: { ...folder, items: [] } },
    { selection: { ...folder, items: [...folder.items, ...folder.items] } },
    { selection: { ...folder, pathPrefix: "work/" } },
    { selection: { ...folder, future: true } },
    { selection: { ...selection, ref: shared } },
    { selection: { ...selection, version: 0 } },
    { selection: { ...selection, ref: { root: "sandbox", agentId: id, path: "secret.txt" } } },
  ])
    expect(FileShareRequest.safeParse({ ...request, ...patch }).success).toBe(false);
});
it("rejects a 2,001st effective reader-item edge and keeps shared references independent", () => {
  const review = {
    request,
    receipt: { receiptId: id, commitment: "a".repeat(64), expiresAt: "2026-12-12T11:00:00Z" },
    subjectName: "Sales",
    readers: Array.from({ length: 69 }, () => ({ id: randomUUID(), name: "Sam" })),
    items: Array.from({ length: 29 }, () => ({ id: randomUUID(), name: "Note", version: 1, bytes: 1 })),
  };
  expect(FileShareReview.safeParse(review).success).toBe(false);
  expect(SharedFileRef.parse(shared)).toEqual(shared);
  expect(FileRef.safeParse(shared).success).toBe(false);
  expect(SharedFileEdit.safeParse({ ref: shared, content: "new" }).success).toBe(false);
  expect(SharedFileEdit.safeParse({ ref: shared, content: "new", expectedVersion: 4 }).success).toBe(true);
  expect(SharedFileEdit.safeParse({ ref: shared, content: "new", expectedVersion: 3 }).success).toBe(false);
});
it("decodes old search and never sends a private locator as a shared hit", () => {
  const hit = {
    ref: shared,
    name: "Note.txt",
    type: "text/plain",
    snippet: "hello",
    updatedAt: "2026-12-12T11:00:00Z",
  };
  expect(SearchOverview.parse({ messages: [], people: [], channels: [] }).sharedFiles ?? []).toEqual([]);
  expect(SharedSearchHit.parse(hit)).toEqual(hit);
  for (const patch of [
    { ref: selection.ref },
    { savedFileId: id },
    { ownerId: id },
    { snippet: "0".repeat(2001) },
  ])
    expect(SharedSearchHit.safeParse({ ...hit, ...patch }).success).toBe(false);
});
