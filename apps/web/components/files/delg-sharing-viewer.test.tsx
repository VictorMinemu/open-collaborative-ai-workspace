import { randomUUID } from "node:crypto";
import type { SharedFile } from "@ocw/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { ApiRequestError } from "@/lib/api";
import { fileActions } from "@/lib/file-actions";
import { draftsOf } from "@/lib/text-file-adapter";
import { filePreviewPath } from "./server-preview";
import { buildSharedSource } from "./shared-source";

const ref = { root: "shared" as const, itemId: randomUUID(), generation: 2, version: 7 };
const file: SharedFile = {
  ref,
  name: "Scope.md",
  role: "viewer",
  canEdit: false,
  canDownload: true,
  updatedAt: "2026-12-11T20:10:00Z",
  type: "text/markdown",
  bytes: 7,
  viewer: "markdown",
  relativeFolder: "Shipping/",
};
const fake = vi.hoisted(() => ({ read: vi.fn(), patch: vi.fn(), mint: vi.fn() }));
vi.mock("@/lib/file-sharing-queries", () => ({
  sharedBytes: fake.read,
  writeShared: fake.patch,
  mintShared: fake.mint,
}));
afterEach(() => vi.resetAllMocks());
it("offers the checked projection only, starts no copy adapter, scopes drafts and discards late bytes", async () => {
  const lease = new AbortController(),
    conflict = vi.fn(),
    lost = vi.fn(),
    saved = vi.fn();
  const setup = (f: SharedFile) =>
    buildSharedSource(f, { scope: "session 1", signal: lease.signal, lost, saved, conflict });
  const viewer = setup(file);
  expect(viewer.adapters.edit).toBeUndefined();
  expect(viewer.adapters.editCopy).toBeUndefined();
  const item = viewer.source.item;
  expect(item.location).toEqual(["Shared with me", "Shipping"]);
  expect(item.canChange).toBe(false);
  expect(
    fileActions(item, {
      host: "files",
      inViewer: true,
      dockShowsIt: false,
      windows: true,
      messageId: null,
      memoryOn: true,
      savedFull: false,
      hasPersonalAgent: true,
      openedFrom: null,
    }),
  ).toEqual([]);
  const path = filePreviewPath("table", item.locator);
  expect(path && JSON.parse(new URL(path, "https://example.invalid").searchParams.get("ref") ?? "")).toEqual(
    ref,
  );
  const editor = setup({ ...file, role: "editor", canEdit: true }).adapters.edit;
  if (!editor) throw new Error("Expected a checked editor");
  const drafts = draftsOf(editor);
  drafts.start({ key: editor.key, baseVersion: ref.version, original: "draft" });
  fake.patch.mockRejectedValueOnce(new ApiRequestError(409, "conflict", "changed"));
  await expect(editor.write({ baseVersion: ref.version, text: "first" })).rejects.toThrow();
  expect(conflict).toHaveBeenCalledOnce();
  expect(fake.patch).toHaveBeenCalledOnce();
  await expect(editor.write({ baseVersion: 8, text: "invalid" })).rejects.toThrow();
  expect(fake.patch).toHaveBeenCalledOnce();
  fake.read.mockImplementationOnce(() => {
    lease.abort();
    return Promise.resolve(new Blob(["pending"]));
  });
  await expect(viewer.source.readText()).rejects.toThrow();
  expect(drafts.getState().draft).toBeNull();
  expect(saved).not.toHaveBeenCalled();
});
it("withdraws a revoked viewer on a denied delivery", async () => {
  const lost = vi.fn();
  const { source } = buildSharedSource(file, {
    scope: "session 2",
    signal: new AbortController().signal,
    lost,
    saved: vi.fn(),
    conflict: vi.fn(),
  });
  fake.read.mockRejectedValueOnce(new ApiRequestError(404, "file_not_found", "unavailable"));
  await expect(source.readBytes()).rejects.toThrow();
  expect(lost).toHaveBeenCalledOnce();
});
