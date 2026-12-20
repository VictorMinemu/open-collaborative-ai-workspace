// SPDX-License-Identifier: AGPL-3.0-only
// Compile only for the executing host. Cross-target service inputs have a separate review path.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";

const source = fileURLToPath(new URL("../native/control/main.c", import.meta.url));
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
export const controlSourceDigest = () => digest(readFileSync(source));

export function buildControlHelper(out) {
  const { platform, arch } = process;
  if (!["darwin", "linux", "win32"].includes(platform) || !["x64", "arm64"].includes(arch))
    throw new Error("Unsupported control helper target");
  const basename = platform === "win32" ? "ocw-control.exe" : "ocw-control";
  const marker = `OCW_CONTROL_V1:${platform}:${arch}:${controlSourceDigest()}`;
  mkdirSync(out, { recursive: true, mode: 0o700 });
  const work = mkdtempSync(join(out, ".control-"));
  try {
    const binary = join(work, basename);
    if (platform === "win32") {
      execFileSync(
        "cl.exe",
        [
          "/nologo",
          "/std:c11",
          "/O2",
          "/GS",
          "/W4",
          "/D_CRT_SECURE_NO_WARNINGS",
          `/DOCW_CONTROL_BUILD="${marker}"`,
          source,
          `/Fe:${binary}`,
          "/link",
          "Advapi32.lib",
        ],
        { cwd: work, stdio: "pipe" },
      );
    } else {
      if (!existsSync("/usr/bin/cc")) throw new Error("Control helper requires the native compiler");
      execFileSync(
        "/usr/bin/cc",
        [
          "-std=c11",
          "-O2",
          "-Wall",
          "-Wextra",
          "-Werror",
          "-fstack-protector-strong",
          ...(platform === "darwin" ? ["-D_DARWIN_C_SOURCE"] : []),
          `-DOCW_CONTROL_BUILD="${marker}"`,
          source,
          "-o",
          binary,
        ],
        { cwd: work },
      );
      if (platform === "darwin") {
        execFileSync(
          "/usr/bin/codesign",
          ["--force", "--sign", "-", "--identifier", "dev.ocw.runtime.control", "--timestamp=none", binary],
          { stdio: "pipe" },
        );
        execFileSync("/usr/bin/codesign", ["--verify", "--strict", binary], { stdio: "pipe" });
      }
    }
    chmodSync(binary, 0o500);
    const bytes = readFileSync(binary);
    if (bytes.length > 1048576 || !bytes.includes(Buffer.from(marker)))
      throw new Error("Unverified native control build");
    renameSync(binary, join(out, basename));
    return { platform, arch, protocol: 1, basename, bytes: bytes.length, sha256: digest(bytes) };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// Each service row is pinned from two independent builds of this exact C file.
// Neither an API builder executable nor a supplied digest can replace a row.
const reviewedSource = "d3263386d19fec73b5952b57b8417c8a219e4ca7c6ea338e743f2028766216af";
const reviewed = {
  "darwin/arm64": "bbedefc2f0a7ef6063f032afbee346aa064f34c6ad5c0fec6d401929ad6bc260",
  "darwin/x64": "a0104439bd44719b7b4608f3d89612eac8058fba30b80ccbfa7c0441dfffb324",
  "linux/arm64": "4737f471c00158db6f53f77d88ad886005ba43e452c612043117e067ec156fb4",
  "linux/x64": "703a4c65bc90bf20de0d4443f7fca04c824fba312ab29832b736833c77c09a6e",
};
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const row = z.strictObject({
  platform: z.enum(["darwin", "linux", "win32"]),
  arch: z.enum(["arm64", "x64"]),
  protocol: z.literal(1),
  basename: z.enum(["ocw-control", "ocw-control.exe"]),
  sourceSha256: hash,
  sha256: hash,
  bytes: z.int().min(64).max(1048576),
  format: z.enum(["mach-o64", "elf64", "pe64"]),
  license: z.literal("AGPL-3.0-only"),
  base64: z.string().max(1398104).pipe(z.base64()),
});
const data = z.strictObject({ version: z.literal(1), targets: z.array(row).length(4) });
const refused = () => new Error("Invalid native control payload");
function executable(artifact, expected, target, sourceSha256) {
  const { platform, arch, base64, sha256, bytes, format, basename } = artifact;
  const raw = Buffer.from(base64, "base64");
  const arm = arch === "arm64";
  if (
    `${platform}/${arch}` !== target ||
    sourceSha256 !== artifact.sourceSha256 ||
    expected !== sha256 ||
    digest(raw) !== sha256 ||
    raw.length !== bytes ||
    raw.toString("base64") !== base64 ||
    basename !== (platform === "win32" ? "ocw-control.exe" : "ocw-control") ||
    !raw.includes(`OCW_CONTROL_V1:${platform}:${arch}:${sourceSha256}`)
  )
    throw refused();
  const pe = raw.readUInt32LE(60);
  if (platform === "darwin") {
    if (
      format !== "mach-o64" ||
      raw.readUInt32LE(0) !== 0xfeedfacf ||
      raw.readUInt32LE(4) !== (arm ? 0x0100000c : 0x01000007) ||
      raw.readUInt32LE(12) !== 2
    )
      throw refused();
  } else if (platform === "linux") {
    if (
      format !== "elf64" ||
      raw.readUInt32LE(0) !== 0x464c457f ||
      raw[4] !== 2 ||
      raw[5] !== 1 ||
      ![2, 3].includes(raw.readUInt16LE(16)) ||
      raw.readUInt16LE(18) !== (arm ? 183 : 62)
    )
      throw refused();
  } else if (
    format !== "pe64" ||
    raw.readUInt16LE(0) !== 0x5a4d ||
    pe + 26 > raw.length ||
    raw.readUInt32LE(pe) !== 0x4550 ||
    raw.readUInt16LE(pe + 4) !== (arm ? 0xaa64 : 0x8664) ||
    raw.readUInt16LE(pe + 24) !== 0x20b
  )
    throw refused();
}

export function validateControlInputs(input) {
  const parsed = data.safeParse(input);
  if (!parsed.success || controlSourceDigest() !== reviewedSource) throw refused();
  const { targets } = parsed.data;
  for (const [i, target] of Object.keys(reviewed).entries())
    executable(targets[i], reviewed[target], target, reviewedSource);
  return { version: 1, purpose: "service", sourceSha256: reviewedSource, targets };
}

function readInput(file, maximum) {
  const entry = lstatSync(file);
  if (!entry.isFile() || entry.nlink !== 1 || entry.size < 64 || entry.size > maximum) throw refused();
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const held = fstatSync(fd);
    if (!held.isFile() || held.dev !== entry.dev || held.ino !== entry.ino || held.size !== entry.size)
      throw refused();
    const bytes = readFileSync(fd);
    if (bytes.length !== entry.size) throw refused();
    return bytes;
  } finally {
    closeSync(fd);
  }
}

export function controlPayload(purpose) {
  if (purpose === "service") {
    const matrix = fileURLToPath(new URL("../native/control/service-inputs.json", import.meta.url));
    return validateControlInputs(JSON.parse(readInput(matrix, 6 * 1024 * 1024).toString("utf8")));
  }
  if (purpose !== "desktop" && purpose !== "local") throw refused();
  const sourceSha256 = controlSourceDigest();
  const work = mkdtempSync(join(tmpdir(), "ocw-build-control-"));
  try {
    const metadata = buildControlHelper(work);
    const bytes = readInput(join(work, metadata.basename), 1048576);
    const platform = process.platform;
    const target = row.parse({
      ...metadata,
      sourceSha256,
      license: "AGPL-3.0-only",
      format: platform === "darwin" ? "mach-o64" : platform === "linux" ? "elf64" : "pe64",
      base64: bytes.toString("base64"),
    });
    executable(target, metadata.sha256, `${platform}/${process.arch}`, sourceSha256);
    return { version: 1, purpose: "local", sourceSha256, targets: [target] };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
  console.log(JSON.stringify(buildControlHelper(process.argv[2])));
