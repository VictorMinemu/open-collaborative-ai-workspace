import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadFolderHelper, probeFolderVolume } from "./native.js";

export async function nativeFixture() {
  const base = await realpath(await mkdtemp(join(tmpdir(), "ocw-files-")));
  const root = join(base, "source"),
    vault = join(base, "private");
  await mkdir(root, { mode: 0o700 });
  await mkdir(vault, { mode: 0o700 });
  const metadata = JSON.parse(
    execFileSync(
      process.execPath,
      [fileURLToPath(new URL("../../scripts/build-folders.mjs", import.meta.url)), base],
      { encoding: "utf8", windowsHide: true },
    ),
  );
  const helper = await loadFolderHelper(base, metadata);
  if (!helper) throw new Error("Native filesystem qualification required");
  const fs = await probeFolderVolume(helper, root, vault);
  return { base, root, vault, metadata, helper, fs };
}
