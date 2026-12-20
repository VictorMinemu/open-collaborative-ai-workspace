import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Build with the host SDK only. Portable installations keep running without an artifact.
export function buildFolderHelper(out) {
  if (!["darwin", "linux"].includes(process.platform) || !["arm64", "x64"].includes(process.arch))
    return null;
  mkdirSync(out, { recursive: true, mode: 0o700 });
  const target = join(out, "ocw-folders");
  if (!existsSync("/usr/bin/cc")) return null;
  const work = mkdtempSync(join(out, ".native-"));
  const temp = join(work, "ocw-folders");
  const source = fileURLToPath(new URL("../native/folders/main.c", import.meta.url));
  execFileSync("/usr/bin/cc", [
    "-O2",
    "-std=c11",
    "-Wall",
    "-Wextra",
    "-Werror",
    "-fstack-protector-strong",
    ...(process.platform === "darwin" ? ["-D_DARWIN_C_SOURCE"] : []),
    source,
    "-o",
    temp,
  ]);
  if (process.platform === "darwin") {
    // The hash covers the final signed bytes. Never request a user identity
    // or contact a timestamp service for this local ad-hoc signature.
    execFileSync(
      "/usr/bin/codesign",
      ["--force", "--sign", "-", "--identifier", "dev.ocw.runtime.folders", "--timestamp=none", temp],
      { stdio: "pipe" },
    );
    execFileSync("/usr/bin/codesign", ["--verify", "--strict", temp], { stdio: "pipe" });
  }
  chmodSync(temp, 0o555);
  renameSync(temp, target);
  rmdirSync(work);
  return folderHelperMetadata(target, process.platform, process.arch);
}

// Protected desktop builds sign again with the approved publisher. Recompute
// the embedded identity from the final file before packing the daemon.
export function folderHelperMetadata(target, platform, arch) {
  return {
    platform,
    arch,
    protocol: 1,
    sha256: createHash("sha256").update(readFileSync(target)).digest("hex"),
  };
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
  console.log(JSON.stringify(buildFolderHelper(process.argv[2])));
