// ADR-0128 (principle 7): what the owner of this computer sees when they look for a folder, and which one may be used.
// Every case runs in a temp home; nothing here reads the real one.

import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEVICE_FOLDERS_MAX, FoldersListResult } from "@ocw/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FOLDER_CHOICE_TTL_MS, FolderChoices } from "./folder-choices.js";

let base: string;
let home: string;
let outside: string;
let now: number;
let registered: string[];
let choices: FolderChoices;

const dir = (...parts: string[]) => {
  const path = join(home, ...parts);
  mkdirSync(path, { recursive: true });
  return path;
};
/** The level's folders by name; fails when the list did. */
async function level(id: string | null = null) {
  const list = FoldersListResult.parse(await choices.list(id));
  if (!list.ok) throw new Error(list.reason);
  return list;
}
const names = async (id: string | null = null) => (await level(id)).folders.map((f) => f.name);
const idOf = async (name: string, inside: string | null = null) => {
  const found = (await level(inside)).folders.find((f) => f.name === name);
  if (!found) throw new Error(`no ${name}`);
  return found.id;
};

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "ocw-folders-")));
  home = join(base, "ana");
  outside = join(base, "disk");
  mkdirSync(home);
  mkdirSync(outside);
  now = 1_000_000;
  registered = [];
  choices = new FolderChoices({
    home,
    forbidden: [join(home, "custom-ocw")],
    registered: () => registered,
    now: () => now,
  });
});
afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

describe("listing", () => {
  it("shows only real folders a person would recognise, in natural order", async () => {
    for (const d of ["b10", "B2", "a", ".ssh", ".ocw", "Library", "custom-ocw", "Thing.app", "node_modules"])
      dir(d);
    writeFileSync(join(home, "notes.txt"), "x");
    symlinkSync(outside, join(home, "elsewhere"));
    expect(await names()).toEqual(["a", "B2", "b10"]);
  });

  it("opens a folder by its reference and marks repositories and existing projects", async () => {
    dir("dev", "garden", ".git");
    dir("dev", "plain");
    registered = [join(home, "dev", "plain")];
    const dev = await idOf("dev");
    expect((await level(dev)).folders).toEqual([
      expect.objectContaining({ name: "garden", git: true, project: false }),
      expect.objectContaining({ name: "plain", git: false, project: true }),
    ]);
  });

  it("carries no path anywhere", async () => {
    dir("dev", "garden");
    expect(JSON.stringify([await choices.list(null), await choices.list(await idOf("dev"))])).not.toContain(
      base,
    );
  });

  it("cuts a level that is too long and says so", async () => {
    for (let i = 0; i < DEVICE_FOLDERS_MAX + 3; i++) dir("many", `f${i}`);
    const list = await level(await idOf("many"));
    expect(list.folders).toHaveLength(DEVICE_FOLDERS_MAX);
    expect(list.truncated).toBe(true);
  });

  it.skipIf(process.getuid?.() === 0)("says a folder the computer won't let it read is denied", async () => {
    const locked = dir("locked");
    const id = await idOf("locked");
    chmodSync(locked, 0o000);
    try {
      expect(await choices.list(id)).toEqual({ ok: false, reason: "denied" });
    } finally {
      chmodSync(locked, 0o700);
    }
  });

  it("an unknown, expired or removed folder is gone", async () => {
    dir("dev");
    const id = await idOf("dev");
    expect(await choices.list("7d9f0c1e-5a55-4c39-9d0e-0b6f4d2f8a11")).toEqual({ ok: false, reason: "gone" });
    now += FOLDER_CHOICE_TTL_MS;
    expect(await choices.list(id)).toEqual({ ok: false, reason: "gone" });
    const again = await idOf("dev");
    rmSync(join(home, "dev"), { recursive: true });
    expect(await choices.list(again)).toEqual({ ok: false, reason: "gone" });
  });
});

describe("using one", () => {
  it("turns a listed reference back into its folder", async () => {
    const garden = dir("garden");
    expect(await choices.resolve(await idOf("garden"))).toBe(garden);
  });

  it("refuses a folder swapped for a link since it was shown", async () => {
    const garden = dir("garden");
    const id = await idOf("garden");
    renameSync(garden, join(home, "moved"));
    symlinkSync(outside, garden);
    await expect(choices.resolve(id)).rejects.toMatchObject({ code: "folder_unavailable" });
  });

  it("the native picker may offer a folder outside the home folder, never the home folder, Tandem's own or ~/Library", async () => {
    const offered = await choices.offer(outside);
    expect(offered).toEqual({ folder: expect.any(String), name: "disk", project: false });
    expect(await choices.resolve(offered.folder)).toBe(outside);
    for (const refused of [home, base, "/", dir("custom-ocw"), dir(".ocw", "x"), dir("Library", "Mail")])
      await expect(choices.offer(refused), refused).rejects.toMatchObject({ code: "folder_refused" });
    writeFileSync(join(home, "file"), "x");
    for (const missing of [join(home, "file"), join(home, "nope")])
      await expect(choices.offer(missing), missing).rejects.toMatchObject({ code: "folder_unavailable" });
  });

  it("the native picker says when the folder is already a project", async () => {
    registered = [dir("garden")];
    expect(await choices.offer(join(home, "garden"))).toMatchObject({ project: true });
  });
});
