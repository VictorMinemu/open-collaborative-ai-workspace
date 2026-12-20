import { execFileSync } from "node:child_process";
import { link, mkdir, rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { enumerateFolder, readFolderFile } from "./boundary.js";
import { nativeFixture } from "./native-fixture.js";

it("reads exact bytes, refuses links and special files and never exposes a protected child", async () => {
  const { base, root, fs } = await nativeFixture();
  await writeFile(join(root, "note"), "safe");
  await writeFile(join(root, ".env"), "protected");
  expect((await readFolderFile(fs, "note")).text).toBe("safe");
  expect((await enumerateFolder(fs, "")).entries.map((e) => e.name)).toEqual(["note"]);
  await expect(readFolderFile(fs, ".env")).rejects.toThrow("denied");
  await writeFile(join(base, "outside"), "private");
  await symlink(join(base, "outside"), join(root, "alias"));
  await link(join(base, "outside"), join(root, "link"));
  execFileSync("mkfifo", [join(root, "fifo")]);
  for (const path of ["alias", "link", "fifo", "../outside"]) {
    await expect(readFolderFile(fs, path)).rejects.toThrow(/^(denied|conflict|invalid)$/);
  }
  await expect(enumerateFolder(fs, "")).rejects.toThrow();
});
it("reopens each parent and fails closed on alias replacement", async () => {
  const { base, root, fs } = await nativeFixture();
  await mkdir(join(root, "parent"));
  await writeFile(join(root, "parent", "file"), "approved");
  const before = await readFolderFile(fs, "parent/file");
  expect(before.parent).toBeTruthy();
  await rename(join(root, "parent"), join(base, "moved"));
  await symlink(join(base, "moved"), join(root, "parent"));
  await expect(readFolderFile(fs, "parent/file")).rejects.toThrow("conflict");
});
