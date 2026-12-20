import { randomUUID } from "node:crypto";
import type { SharedFile } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { FILE_ROOT_KEYS, parseSharedRoute, sharedFilePath } from "@/lib/file-refs";
import { SharedList } from "./shared-with-me";

const ref = { root: "shared" as const, itemId: randomUUID(), generation: 2, version: 7 };
const file: SharedFile = {
  ref,
  name: "Scope.md",
  role: "viewer",
  canEdit: false,
  canDownload: true,
  updatedAt: "2026-12-11T20:10:00Z",
  type: "text/markdown",
  bytes: 127,
  viewer: "markdown",
  relativeFolder: "Shipping/",
};
it("keeps Shared separate from raw file roots and only opens the canonical opaque version", () => {
  expect(FILE_ROOT_KEYS).not.toContain("shared");
  const href = sharedFilePath(ref);
  expect(href).toBe(`/agent/files/shared/${ref.itemId}/2/7`);
  const slug = href.split("/").slice(2);
  expect(parseSharedRoute(slug)).toEqual(ref);
  for (const bad of [
    [...slug, "secret"],
    [...slug.slice(0, 3), "02", "7"],
    [...slug.slice(0, 3), "2", "0"],
    ["files", "shared", "owner/notes", "2", "7"],
  ])
    expect(parseSharedRoute(bad)).toBeNull();
});
it("keeps duplicate names distinct, shows only approved relative labels and never shows stale placeholders", () => {
  const other = { ...file, ref: { ...ref, itemId: randomUUID() }, role: "editor" as const, canEdit: true };
  const html = renderToStaticMarkup(<SharedList items={[file, other]} />);
  for (const text of [
    "Viewer",
    "Editor",
    sharedFilePath(ref),
    sharedFilePath(other.ref),
    "Shipping/",
    "Scope.md",
    "Version 7",
  ])
    expect(html).toContain(text);
  expect(renderToStaticMarkup(<SharedList items={[]} />)).toContain("No files have been shared with you.");
});
