import { execFileSync } from "node:child_process";
import { chmod, mkdtemp, readFile, realpath, rename, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { readFolderArtifact } from "./artifact.js";
import { loadFolderHelper, sha256 } from "./native.js";

it("binds the actual build and refuses a substituted binary, link or architecture", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "ocw-build-")));
  const build = () =>
    execFileSync(
      process.execPath,
      [fileURLToPath(new URL("../../scripts/build-bundle.mjs", import.meta.url)), "--out", dir],
      { stdio: "pipe" },
    );
  build();
  const manifest = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
  const bundle = await readFile(join(dir, "ocw-runtime.mjs"));
  const artifact = readFolderArtifact(bundle, manifest.folderHelpers);
  expect(artifact).toBeTruthy();
  expect(sha256(bundle)).toEqual(manifest.sha256);
  expect(sha256(artifact!.bytes)).toEqual(artifact!.metadata.sha256);
  expect(await loadFolderHelper(dir, artifact!.metadata)).toBeTruthy();
  expect(await loadFolderHelper(dir, { ...artifact!.metadata, arch: "bogus" })).toBeNull();
  expect(() => readFolderArtifact(bundle, [{ ...artifact!.metadata, protocol: 2 }])).toThrow();
  const file = join(dir, "ocw-folders");
  await rename(file, file + ".old");
  await symlink(file + ".old", file);
  expect(await loadFolderHelper(dir, artifact!.metadata)).toBeNull();
  await rename(file, file + ".link");
  await writeFile(file, "replacement", { mode: 0o555 });
  expect(await loadFolderHelper(dir, artifact!.metadata)).toBeNull();
  await chmod(file, 0o755);
  expect(await loadFolderHelper(dir, { ...artifact!.metadata, sha256: sha256("replacement") })).toBeNull();
  build();
  expect(sha256(await readFile(join(dir, "ocw-runtime.mjs")))).toEqual(manifest.sha256);
}, 60_000);
