import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { localFile } from "./compare-local.js";
import { nativeFixture } from "./native-fixture.js";
import { commitFolderChange } from "./writer.js";

it("creates only the reviewed missing hierarchy and rejects exchanged parents and late intermediate names", async () => {
  const { fs, root, vault } = await nativeFixture();
  const at = (s: string) => join(root, s);
  await mkdir(at("existing"));
  const path = "existing/new/inside/note.md",
    before = { kind: "absent" as const };
  const reviewed = await localFile(fs, path);
  expect(reviewed.parent).not.toBe("");
  const op = () => ({ path, id: randomUUID(), before, text: "Private note", parent: reviewed.parent });
  await mkdir(at("existing/new"));
  expect(await commitFolderChange(fs, vault, op(), async () => true, { createParents: true })).toBe(
    "conflict",
  );
  expect(await readdir(at("existing/new"))).toEqual([]);
  await rename(at("existing/new"), at("kept"));
  await rename(at("existing"), at("moved"));
  await mkdir(at("existing"));
  expect(await commitFolderChange(fs, vault, op(), async () => true, { createParents: true })).toBe(
    "conflict",
  );
  expect(await readdir(at("existing"))).toEqual([]);
  await rename(at("existing"), at("replaced"));
  await rename(at("moved"), at("existing"));
  expect(await commitFolderChange(fs, vault, op(), async () => true, { createParents: true })).toBe(
    "applied",
  );
  expect(await readFile(at(path), "utf8")).toBe("Private note");
}, 30000);
it("rejects a concurrent directory at the root, a vanished prefix and a mode-only change in a previously reviewed file", async () => {
  const { fs, root, vault } = await nativeFixture();
  const at = (s: string) => join(root, s);
  const path = "new/docs/plan",
    empty = await localFile(fs, path);
  expect(empty.parent).toBe("");
  await mkdir(at("new"));
  const op = { id: randomUUID(), path, before: { kind: "absent" as const }, parent: "", text: "New plan" };
  expect(await commitFolderChange(fs, vault, op, async () => true, { createParents: true })).toBe("conflict");
  const prefix = await localFile(fs, path);
  await rename(at("new"), at("elsewhere"));
  expect(
    await commitFolderChange(
      fs,
      vault,
      { ...op, parent: prefix.parent, id: randomUUID() },
      async () => true,
      { createParents: true },
    ),
  ).toBe("conflict");
  expect(await readdir(root)).toEqual(["elsewhere"]);
  await writeFile(at("file"), "Saved", { mode: 0o600 });
  const saved = await localFile(fs, "file");
  const change = {
    id: randomUUID(),
    path: "file",
    identity: saved.identity!,
    before: { kind: "existing" as const, sha256: saved.file!.sha256 },
    beforeMode: 0o700,
    text: "Other",
  };
  expect(await commitFolderChange(fs, vault, change, async () => true)).toBe("conflict");
  expect(await readFile(at("file"), "utf8")).toBe("Saved");
}, 30000);
