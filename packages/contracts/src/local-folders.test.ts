import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { FolderRegistration, localFolderCall } from "./local-folders";

it("binds named rights and refuses a renderer-supplied mapping or owner", () => {
  const grant = { agentId: randomUUID(), requesterId: randomUUID(), rights: ["read"] };
  const root = {
    folderId: randomUUID(),
    alias: "Project files",
    revision: 1,
    nonce: randomUUID(),
    grants: [grant],
  };
  expect(FolderRegistration.parse(root)).toEqual(root);
  for (const bad of [
    { path: "source" },
    { ownerId: randomUUID() },
    { identity: "abc" },
    { alias: "/home/project" },
    { grants: [{ ...grant, rights: [] }] },
    { grants: [grant, grant] },
  ])
    expect(FolderRegistration.safeParse({ ...root, ...bad }).success).toBe(false);
});
it("separates directory, discovery, read and exact write preconditions", () => {
  const folderId = randomUUID();
  for (const op of [
    { op: "list" },
    { op: "list", folderId, target: { kind: "root" } },
    { op: "read", folderId, path: "notes" },
    { op: "search", folderId, target: { kind: "root" }, query: ".*" },
    { op: "write", folderId, path: "new", text: "hello", before: { kind: "absent" } },
  ])
    expect(localFolderCall.parse(op)).toEqual(op);
  for (const op of [
    { op: "list", folderId },
    { op: "read", folderId, path: "." },
    { op: "read", folderId, path: "note", ownerId: folderId },
    { op: "search", folderId, target: { kind: "root" }, query: "é".repeat(65) },
    { op: "write", folderId, path: "new", text: "hello" },
    { op: "write", folderId, path: "new", text: "hello", before: { kind: "absent", sha256: "forged" } },
  ])
    expect(localFolderCall.safeParse(op).success).toBe(false);
});
