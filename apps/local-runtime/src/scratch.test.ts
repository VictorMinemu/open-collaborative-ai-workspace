import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scratchLocalId } from "@ocw/contracts";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ProjectRegistry } from "./config.js";
import { convertScratch, createScratch, deleteScratch, scratchDirectory } from "./scratch.js";

let temp: string, root: string, store: ProjectRegistry, id: string;
beforeEach(async () => {
  temp = realpathSync(mkdtempSync(join(tmpdir(), "ocw-scratch-test-")));
  root = join(temp, "projects");
  mkdirSync(root);
  store = new ProjectRegistry(temp);
  await store.load();
  id = randomUUID();
});
afterEach(() => rmSync(temp, { recursive: true, force: true }));
const path = () => join(root, ".ocw-scratch", id);
const move = (git = true) => ({
  scratchId: id,
  projectId: id,
  teamFolder: { unitId: randomUUID(), name: "Design" },
  name: "First draft",
  slug: "first-draft",
  git,
});

it("scratch.create allocates exactly one private folder without Git, kept out of sync even after restart", async () => {
  await createScratch(store, root, { scratchId: id });
  expect(existsSync(path())).toBe(true);
  expect(existsSync(join(path(), ".git"))).toBe(false);
  const restored = new ProjectRegistry(temp);
  await restored.load();
  await createScratch(restored, root, { scratchId: id });
  expect(await scratchDirectory(restored, root, id)).toBe(path());
  expect(restored.toSynced()).toEqual([]);
  expect(restored.get(scratchLocalId(id))?.git).toBe(false);
});
it("keeps using and removing the folder after its disk was numbered again (ADR-0199)", async () => {
  await createScratch(store, root, { scratchId: id });
  const file = join(temp, "projects.json");
  const saved = readFileSync(file, "utf8");
  writeFileSync(file, saved.replace(/"device":\s*"\d+"/, '"device":"7"'));
  expect(readFileSync(file, "utf8")).not.toBe(saved);
  const restored = new ProjectRegistry(temp);
  await restored.load();
  expect(await scratchDirectory(restored, root, id)).toBe(path());
  await deleteScratch(restored, root, { scratchId: id });
  expect(existsSync(path())).toBe(false);
});
it("scratch.delete is safe to retry, does not follow links and never adopts or removes unregistered directories", async () => {
  const outside = join(temp, "kept");
  mkdirSync(outside);
  await createScratch(store, root, { scratchId: id });
  symlinkSync(outside, join(path(), "link"), "junction");
  await deleteScratch(store, root, { scratchId: id });
  await deleteScratch(store, root, { scratchId: id });
  expect(existsSync(path())).toBe(false);
  expect(existsSync(outside)).toBe(true);
  mkdirSync(path());
  await expect(createScratch(store, root, { scratchId: id })).rejects.toThrow();
  await deleteScratch(store, root, { scratchId: id });
  expect(existsSync(path())).toBe(true);
  await expect(deleteScratch(store, root, { scratchId: "../kept" })).rejects.toThrow();
});
it.each(["child", "parent", "replacement"])(
  "refuses a %s swap for use, conversion and expiry",
  async (kind) => {
    await createScratch(store, root, { scratchId: id });
    const dir = kind === "parent" ? join(root, ".ocw-scratch") : path();
    const original = join(temp, "original");
    renameSync(dir, original);
    if (kind === "replacement") mkdirSync(dir);
    else symlinkSync(original, dir, "junction");
    await expect(scratchDirectory(store, root, id)).rejects.toThrow();
    await expect(convertScratch(store, root, randomUUID(), move())).rejects.toThrow();
    await expect(deleteScratch(store, root, { scratchId: id })).rejects.toThrow();
    expect(existsSync(original)).toBe(true);
    expect(existsSync(dir)).toBe(true);
  },
);
it.each([true, false])("moves the original files once with the team allocator and Git=%s", async (git) => {
  await createScratch(store, root, { scratchId: id });
  writeFileSync(join(path(), "notes.md"), "Keep my notes");
  mkdirSync(join(path(), ".ocw"));
  writeFileSync(join(path(), ".ocw", "uploads"), "Private");
  const payload = move(git),
    request = randomUUID();
  await store.setTeamFolder(payload.teamFolder.unitId, "design");
  mkdirSync(join(root, "design", "first-draft"), { recursive: true });
  const result = await convertScratch(store, root, request, payload);
  expect(result).toMatchObject({
    folder: "design/first-draft-2",
    suffixed: true,
    announcement: { git, localId: scratchLocalId(id) },
  });
  const target = join(root, result.folder);
  expect(readFileSync(join(target, "notes.md"), "utf8")).toBe("Keep my notes");
  expect(existsSync(join(target, ".git"))).toBe(git);
  if (git)
    expect(
      execFileSync("git", ["-C", target, "ls-tree", "-r", "--name-only", "HEAD"], {
        encoding: "utf8",
      }).trim(),
    ).toBe("notes.md");
  expect(existsSync(path())).toBe(false);
  await store.load();
  expect(await convertScratch(store, root, request, payload)).toEqual(result);
  await deleteScratch(store, root, { scratchId: id });
  expect(existsSync(target)).toBe(true);
  expect(store.toSynced()).toEqual([result.announcement]);
});
it("refuses existing git metadata, never runs project hooks, and preserves the original", async () => {
  await createScratch(store, root, { scratchId: id });
  mkdirSync(join(path(), ".git"));
  await expect(convertScratch(store, root, randomUUID(), move())).rejects.toThrow();
  expect(existsSync(join(path(), ".git"))).toBe(true);
  expect(store.toSynced()).toEqual([]);
});
