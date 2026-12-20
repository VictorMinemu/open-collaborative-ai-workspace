// SPDX-License-Identifier: AGPL-3.0-only
// ADR-0093. Only a reviewed, signed desktop build can include a registration
// provider. No flags, environment variables or runtime paths select a handler.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, renameSync, rmdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const basename = "ocw-editor.node";
const source = fileURLToPath(new URL("../native/editor/macos.m", import.meta.url));
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const qualification = z.strictObject({
  platform: z.literal("darwin"),
  arch: z.enum(["arm64", "x64"]),
  editor: z.enum(["vscode", "cursor"]),
  bundleId: z
    .string()
    .max(128)
    .regex(/^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+$/),
  teamId: z.string().regex(/^[A-Z0-9]{10}$/),
  executable: z
    .string()
    .max(128)
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9 ._-]*$/),
  sourceSha256: hash,
  evidenceSha256: hash,
});

// Add a row only after independent packaged evidence for this exact editor,
// architecture, publisher and adapter. Smoke registrations never qualify.
const reviewed = z.array(qualification).max(4).parse([]);

export function editorTargets(platform, arch) {
  return reviewed.filter((row) => row.platform === platform && row.arch === arch).map((row) => row.editor);
}

export function buildEditorBridge(out) {
  const { platform, arch } = process;
  const editors = editorTargets(platform, arch);
  if (!editors.length) return null;
  const rows = reviewed.filter((row) => row.platform === platform && row.arch === arch);
  const sourceHash = digest(readFileSync(source));
  if (new Set(editors).size !== editors.length || rows.some((row) => row.sourceSha256 !== sourceHash))
    throw new Error("Unqualified editor bridge");

  const flags = rows.flatMap(({ editor, bundleId, teamId, executable }) => {
    const prefix = `-DOCW_${editor.toUpperCase()}`;
    return [
      `${prefix}_BUNDLE="${bundleId}"`,
      `${prefix}_TEAM="${teamId}"`,
      `${prefix}_EXECUTABLE="${executable}"`,
    ];
  });
  if (existsSync(join(out, basename))) throw new Error("Expected a fresh editor bridge destination");
  const work = mkdtempSync(join(out, ".editor-"));
  const binary = join(work, basename);
  execFileSync(
    "/usr/bin/clang",
    [
      "-bundle",
      "-undefined",
      "dynamic_lookup",
      "-arch",
      arch === "x64" ? "x86_64" : "arm64",
      "-mmacosx-version-min=12.0",
      "-std=gnu11",
      "-fobjc-arc",
      "-fblocks",
      "-fno-modules",
      "-O2",
      "-fstack-protector-strong",
      "-Wall",
      "-Wextra",
      "-Werror",
      "-Wno-unused-parameter",
      "-I",
      join(dirname(process.execPath), "../include/node"),
      ...flags,
      source,
      "-framework",
      "AppKit",
      "-framework",
      "Security",
      "-framework",
      "Foundation",
      "-o",
      binary,
    ],
    { cwd: work, stdio: "pipe" },
  );
  chmodSync(binary, 0o500);
  renameSync(binary, join(out, basename));
  rmdirSync(work);
  return { basename, signed: false };
}

export function signedEditorMetadata(out, artifact) {
  if (artifact.signed !== true || artifact.basename !== basename) throw new Error("Unsigned editor bridge");
  const { platform, arch } = process;
  const editors = editorTargets(platform, arch);
  const path = join(out, basename);
  const file = lstatSync(path);
  if (!editors.length || !file.isFile() || file.nlink !== 1 || file.size > 1048576 || file.mode & 0o022)
    throw new Error("Unverified editor bridge");
  execFileSync("/usr/bin/codesign", ["--verify", "--strict", path], { stdio: "pipe" });
  const bytes = readFileSync(path);
  return { protocol: 1, platform, arch, editors, bytes: bytes.length, sha256: digest(bytes) };
}
