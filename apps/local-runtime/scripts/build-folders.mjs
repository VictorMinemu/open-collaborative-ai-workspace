import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** The helper's file name beside the daemon. Windows needs the executable suffix (ADR-0107). */
export const folderHelperName = (platform = process.platform) =>
  platform === "win32" ? "ocw-folders.exe" : "ocw-folders";

// Build with the host SDK only. Portable installations keep running without an artifact.
export function buildFolderHelper(out) {
  if (process.platform === "win32") return buildWindowsHelper(out);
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

// Windows x64 only, with the MSVC tools of the developer environment (`cl.exe`
// on PATH, as for the checkout helper). The linker is taken from the same
// directory as the compiler, never a `link` that another toolchain (Git's
// usr/bin) placed earlier on PATH. Without MSVC there is no artifact and the
// daemon announces no folder capability.
function msvcTools() {
  for (const dir of (process.env.PATH ?? "").split(";")) {
    if (dir && isAbsolute(dir) && existsSync(join(dir, "cl.exe")) && existsSync(join(dir, "link.exe")))
      return { cl: join(dir, "cl.exe"), link: join(dir, "link.exe") };
  }
  return null;
}
function buildWindowsHelper(out) {
  const tools = msvcTools();
  if (process.arch !== "x64" || !tools) return null;
  mkdirSync(out, { recursive: true, mode: 0o700 });
  const work = mkdtempSync(join(out, ".native-"));
  try {
    const temp = join(work, "ocw-folders.exe");
    const object = join(work, "windows.obj");
    const source = fileURLToPath(new URL("../native/folders/windows.c", import.meta.url));
    execFileSync(
      tools.cl,
      [
        "/nologo",
        "/c",
        "/std:c11",
        "/O2",
        "/GS",
        "/W4",
        "/D_CRT_SECURE_NO_WARNINGS",
        source,
        `/Fo:${object}`,
      ],
      { cwd: work, stdio: "pipe" },
    );
    execFileSync(
      tools.link,
      ["/nologo", "/MACHINE:X64", `/OUT:${temp}`, object, "ntdll.lib", "Advapi32.lib"],
      { cwd: work, stdio: "pipe" },
    );
    const bytes = readFileSync(temp);
    if (bytes.length > 1024 * 1024 || bytes.readUInt16LE(0) !== 0x5a4d)
      throw new Error("Unverified folder helper build");
    const target = join(out, "ocw-folders.exe");
    renameSync(temp, target);
    return folderHelperMetadata(target, process.platform, process.arch);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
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
