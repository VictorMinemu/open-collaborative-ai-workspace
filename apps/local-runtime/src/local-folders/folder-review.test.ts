import { randomUUID } from "node:crypto";
import { chmod, mkdir, readdir, readFile, rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { canonicalJson, FolderResultIndex, FOLDER_LIMITS as L } from "@ocw/contracts";
import type { FolderComparison } from "@ocw/contracts/folder-native";
import { expect, it, vi } from "vitest";
import { sha256 } from "./native.js";
import { FolderReview } from "./review.js";
import { reviewFixture } from "./review-fixture.js";

async function fixture() {
  const f = await reviewFixture();
  const review = new FolderReview(f.roots, f.link);
  return { ...f, review, open: () => review.reviewFolderResult(f.target) };
}
function entry(preview: FolderComparison, kind: string) {
  const item = preview.items.find((i) => i.change.kind === kind);
  if (!item) throw Error("Missing comparison row");
  const { target, digest, previewId } = preview;
  return { target, previewId, digest, itemId: item.itemId };
}
it("recomputes the entire authenticated edit set without copying the result into the source", async () => {
  const f = await fixture();
  const names = await readdir(f.root);
  const view = await f.open();
  expect(view).toMatchObject({
    kind: "comparison",
    alias: "Test files",
    target: f.target,
    baseline: f.original.baseline,
    createdAt: f.descriptor.createdAt,
    expiresAt: f.descriptor.expiresAt,
    folderId: f.g.folderId,
  });
  expect(view.validUntil).toBeGreaterThan(Date.now());
  expect(view.validUntil).toBeLessThanOrEqual(Date.now() + L.confirmationMs);
  expect(view.items.map((i) => i.change)).toEqual(f.result.index.result.changes);
  expect(view.items.map((i) => i.status)).toEqual(Array(5).fill("ready"));
  expect(JSON.stringify(view)).not.toContain(f.root);
  expect(JSON.stringify(view)).not.toContain("Original alpha.");
  const detail = await f.review.detail(entry(view, "edited"));
  expect(detail).toMatchObject({
    kind: "comparison-file",
    base: "Original alpha.",
    saved: "Original alpha.",
    returned: "Edited alpha.\nSecond line.",
    destination: null,
  });
  expect(await f.review.detail(entry(view, "added"))).toMatchObject({
    base: null,
    saved: null,
    returned: "A new note.",
  });
  expect(await f.review.detail(entry(view, "removed"))).toMatchObject({
    base: "Previously saved.",
    returned: null,
  });
  expect(await f.review.detail(entry(view, "renamed"))).toMatchObject({
    base: "One unique rename.",
    returned: "One unique rename.",
    destination: null,
  });
  expect((await f.open()).previewId).not.toBe(view.previewId);
  expect(f.control.downloads).toBe(1);
  await expect(f.review.detail(entry(view, "edited"))).rejects.toThrow("stale");
  expect(await readdir(f.root)).toEqual(names);
  expect(await readFile(f.at("docs/alpha.md"), "utf8")).toBe("Original alpha.");
}, 60000);
it("compares mode, deletion, occupied additions and both names of a rename, including an already applied receipt", async () => {
  const f = await fixture();
  await mkdir(f.at("new"));
  await writeFile(f.at("new/readme.md"), "Local addition.");
  await chmod(f.at("mode.txt"), 0o400);
  await writeFile(f.at("renamed.md"), "Divergent target.");
  await rename(f.at("remove.md"), f.at("preserved.md"));
  const p = await f.open();
  for (const [kind, reason] of [
    ["mode", "modified"],
    ["removed", "missing"],
    ["added", "occupied"],
    ["renamed", "occupied"],
  ]) {
    expect(p.items.find((i) => i.change.kind === kind)).toMatchObject({ status: "conflict", reason });
  }
  expect(await f.review.detail(entry(p, "renamed"))).toMatchObject({
    saved: "One unique rename.",
    destination: "Divergent target.",
  });
  expect(await f.review.detail(entry(p, "added"))).toMatchObject({
    base: null,
    saved: "Local addition.",
    returned: "A new note.",
  });
  const edit = entry(p, "edited");
  f.control.grant = {
    ...f.descriptor,
    items: f.descriptor.items.map((i) => (i.itemId === edit.itemId ? { ...i, outcome: "applied" } : i)),
  };
  await expect(f.review.detail(edit)).rejects.toThrow("stale");
  expect((await f.open()).items.find((i) => i.itemId === edit.itemId)?.status).toBe("applied");
}, 60000);
it("guards identical-byte replacements, exchanged parents, late saves and withheld entries", async () => {
  const f = await fixture();
  const view = await f.open();
  await writeFile(f.at("docs/alpha.md"), "Saved after comparison.");
  await expect(f.review.detail(entry(view, "edited"))).rejects.toThrow("stale");
  const changed = await f.open();
  expect(changed.items.find((i) => i.change.kind === "edited")).toMatchObject({
    status: "conflict",
    reason: "modified",
  });
  expect(await f.review.detail(entry(changed, "edited"))).toMatchObject({ saved: "Saved after comparison." });
  await rename(f.at("docs"), f.at("previous"));
  await mkdir(f.at("docs"));
  await rename(f.at("previous/alpha.md"), f.at("docs/alpha.md"));
  await writeFile(f.at("docs/alpha.md"), "Original alpha.");
  await rename(f.at("remove.md"), f.at("before.md"));
  await writeFile(f.at("remove.md"), "Previously saved.", { mode: 0o600, flag: "wx" });
  const swapped = await f.open();
  for (const kind of ["edited", "removed"])
    expect(swapped.items.find((i) => i.change.kind === kind)).toMatchObject({
      status: "conflict",
      reason: "replaced",
    });
  await writeFile(f.at("mode.txt"), Buffer.from([0, 5, 0]));
  const binary = await f.open();
  expect(binary.items.find((i) => i.change.kind === "mode")?.status).toBe("withheld");
  await expect(f.review.detail(entry(binary, "mode"))).rejects.toThrow();
  await rename(f.at("old.md"), f.at("saved.md"));
  await symlink("saved.md", f.at("old.md"));
  expect((await f.open()).items.find((i) => i.change.kind === "renamed")?.status).toBe("withheld");
}, 60000);
it("refuses a forged root, owner, base, digest, missing entry or duplicate item even for cached bytes", async () => {
  const f = await fixture(),
    d = f.descriptor;
  await expect(f.review.reviewFolderResult({ ...f.target, originDeviceId: randomUUID() })).rejects.toThrow();
  for (const bad of [
    { ...d, generation: { ...d.generation, ownerId: randomUUID() } },
    { ...d, generation: { ...d.generation, generation: 9 } },
    { ...d, resultId: randomUUID() },
    { ...d, baseline: "b".repeat(64) },
    { ...d, content: { ...d.content, manifestSha256: "9".repeat(64) } },
    { ...d, items: d.items.slice(1) },
    { ...d, items: [...d.items, d.items[0]] },
    { ...d, items: [] },
    { ...d, revision: 2 },
    { ...d, expiresAt: new Date(Date.now() - 10).toISOString() },
  ]) {
    f.control.grant = bad;
    await expect(f.open()).rejects.toThrow();
  }
  f.control.grant = d;
  const p = await f.open();
  const q = entry(p, "renamed");
  for (const bad of [
    { ...q, digest: "a".repeat(64) },
    { ...q, itemId: randomUUID() },
    { ...q, target: { ...q.target, resultId: randomUUID() } },
  ]) {
    await expect(f.review.detail(bad)).rejects.toThrow();
  }
  const now = vi.spyOn(Date, "now").mockReturnValue(p.validUntil);
  try {
    await expect(f.review.detail(q)).rejects.toThrow();
  } finally {
    now.mockRestore();
  }
  f.control.live = false;
  await expect(f.open()).rejects.toThrow("offline");
  expect(await readFile(f.at("old.md"), "utf8")).toBe("One unique rename.");
}, 60000);
it("rejects a damaged image and never substitutes a display diff for canonical verified changes", async () => {
  const f = await fixture();
  const { base, result } = f.result.index,
    first = result.changes[0];
  for (const edit of [
    { ...result, changes: result.changes.slice(1) },
    { ...result, changes: [first, ...result.changes] },
    { ...result, changes: [{ ...first, kind: "execute" }, ...result.changes.slice(1)] },
    { ...result, patch: "display only" },
    { ...result, manifest: { ...result.manifest, complete: false } },
    {
      ...result,
      manifest: { ...result.manifest, files: result.manifest.files.map((x) => ({ ...x, mode: 0o777 })) },
    },
  ]) {
    expect(FolderResultIndex.safeParse({ base, result: edit }).success).toBe(false);
  }
  f.control.reply = Buffer.from(f.result.image);
  const last = f.control.reply.length - 1;
  f.control.reply[last] = f.control.reply[last]! ^ 1;
  expect(sha256(f.control.reply)).not.toBe(f.descriptor.content.sha256);
  await expect(f.open()).rejects.toThrow();
  expect(await readFile(f.at("docs/alpha.md"), "utf8")).toBe("Original alpha.");
  expect((await readdir(f.localVault)).some((name) => name.startsWith("result-"))).toBe(false);
}, 60000);
it("requires a matching private evidence set, released generation and live grant at the end of a comparison", async () => {
  const f = await fixture(),
    target = f.target;
  const name = join(f.localVault, "baseline-" + target.preparationId + ".json");
  const evidence = JSON.parse(await readFile(name, "utf8"));
  await writeFile(name, canonicalJson({ ...evidence, pins: [...evidence.pins.slice(1), evidence.pins[1]] }));
  await expect(f.open()).rejects.toThrow();
  await writeFile(name, canonicalJson(evidence));
  const p = await f.open();
  expect(p.digest).not.toBe(sha256(""));
  await f.locks.freeze(
    { ...f.p, preparationId: randomUUID(), generation: 2 },
    1,
    f.original.baseline,
    async () => true,
  );
  await expect(f.review.detail(entry(p, "mode"))).rejects.toThrow("stale");
  await expect(f.open()).rejects.toThrow("stale");
}, 60000);
