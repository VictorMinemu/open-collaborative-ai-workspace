import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { dispatchFileShare, type FileHostContext, type FileItem, fileActions } from "@/lib/file-actions";
import { folderTarget } from "@/lib/file-sharing-queries";

const id = randomUUID();
const item: FileItem = {
  locator: { root: "saved", agentId: randomUUID(), ref: id },
  name: "Note.md",
  size: 100,
  contentType: "text/markdown",
  viewerKind: "markdown",
  version: 2,
  location: ["Saved"],
  editable: true,
  canChange: true,
  readOnly: false,
  agent: null,
};
const host: FileHostContext = {
  host: "files",
  inViewer: false,
  dockShowsIt: false,
  windows: true,
  messageId: null,
  memoryOn: true,
  savedFull: false,
  hasPersonalAgent: true,
  openedFrom: null,
};
it("offers Share only for the current issuer, matching reference and mounted handler", () => {
  const open = vi.fn();
  const target = { ref: { root: "saved" as const, savedFileId: id } };
  const intent = { target, open };
  for (const h of ["files", "dock", "window", "chat", "dialog"] as const) {
    const before = fileActions(item, { ...host, host: h });
    expect(before.some((a) => a.id === "share")).toBe(false);
    const after = fileActions(item, { ...host, host: h }, intent);
    expect(after.find((a) => a.id === "share")?.enabled).toBe(true);
    expect(after.filter((a) => a.id !== "share")).toEqual(before);
  }
  expect(fileActions(item, host, null).find((a) => a.id === "share")).toMatchObject({
    enabled: false,
    reason: expect.any(String),
  });
  dispatchFileShare(item, undefined);
  dispatchFileShare(item, null);
  dispatchFileShare({ ...item, deleted: true }, intent);
  dispatchFileShare({ ...item, locator: { ...item.locator, ref: randomUUID() } }, intent);
  const sandbox: FileItem = { ...item, locator: { ...item.locator, root: "sandbox", ref: "notes/one.md" } };
  expect(fileActions(sandbox, host, intent).some((a) => a.id === "share")).toBe(false);
  dispatchFileShare(sandbox, intent);
  expect(open).not.toHaveBeenCalled();
  dispatchFileShare(item, intent);
  expect(open).toHaveBeenCalledExactlyOnceWith(target);
});
it("only uses the matching server folder identity, never the path as a grant", () => {
  const folders = [{ id, path: "Notes/", generation: 1 }];
  expect(folderTarget(folders, "Notes/")).toEqual({ folderId: id });
  expect(folderTarget(folders, "Notes")).toBeNull();
  expect(folderTarget(folders, "notes/")).toBeNull();
  expect(folderTarget([...folders, { ...folders[0]!, id: randomUUID() }], "Notes/")).toBeNull();
});
