// SPDX-License-Identifier: AGPL-3.0-only
// Compile only for the executing host. Cross-target service inputs have a separate review path.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const source = fileURLToPath(new URL("../native/checkout/main.c", import.meta.url));
const windows = fileURLToPath(new URL("../native/checkout/windows.c", import.meta.url));
// Set by the test configuration only. A package never carries it.
const testSpace = /^ocw-checkout-test[a-z0-9-]{0,20}$/u.exec(process.env.OCW_CHECKOUT_TEST_SPACE ?? "")?.[0];
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

// Service and Unix builds retain their reviewed single input. Only the Windows
// entry includes both files, in this order with a uint32 LE byte count per file.
export function checkoutSourceDigest(target = process.platform) {
  const common = readFileSync(source);
  if (target !== "win32") return digest(common);
  const hash = createHash("sha256");
  for (const body of [common, readFileSync(windows)]) {
    const size = Buffer.alloc(4);
    size.writeUInt32LE(body.length);
    hash.update(size).update(body);
  }
  return hash.digest("hex");
}

export function buildCheckoutHelper(out) {
  const { platform, arch } = process;
  if (
    !["darwin", "linux", "win32"].includes(platform) ||
    !["x64", "arm64"].includes(arch) ||
    (platform === "win32" && arch !== "x64")
  )
    throw new Error("Unsupported checkout helper target");
  const basename = platform === "win32" ? "ocw-checkout.exe" : "ocw-checkout";
  const marker = `OCW_CHECKOUT_V1:${platform}:${arch}:${checkoutSourceDigest()}`;
  mkdirSync(out, { recursive: true, mode: 0o700 });
  const work = mkdtempSync(join(out, ".checkout-"));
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
          `/DOCW_CHECKOUT_BUILD="${marker}"`,
          windows,
          `/Fe:${binary}`,
          "/link",
          "/MACHINE:X64",
          "Advapi32.lib",
          "Shell32.lib",
          "Ole32.lib",
          "Uuid.lib",
        ],
        { cwd: work, stdio: "pipe" },
      );
    } else {
      if (!existsSync("/usr/bin/cc")) throw new Error("Checkout helper requires the native compiler");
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
          // glibc's fortified headers mark write() warn_unused_result; the reviewed source discards one final
          // status byte on purpose, and changing it would invalidate the reviewed service artifacts.
          ...(platform === "linux" ? ["-Wno-unused-result"] : []),
          `-DOCW_CHECKOUT_BUILD="${marker}"`,
          ...(testSpace ? [`-DOCW_CHECKOUT_SPACE="${testSpace}"`] : []),
          source,
          "-o",
          binary,
        ],
        { cwd: work },
      );
      if (platform === "darwin") {
        execFileSync(
          "/usr/bin/codesign",
          ["--force", "--sign", "-", "--identifier", "dev.ocw.runtime.checkout", "--timestamp=none", binary],
          { stdio: "pipe" },
        );
        execFileSync("/usr/bin/codesign", ["--verify", "--strict", binary], { stdio: "pipe" });
      }
    }
    chmodSync(binary, 0o500);
    const bytes = readFileSync(binary);
    if (bytes.length > 1048576 || !bytes.includes(Buffer.from(marker)))
      throw new Error("Unverified native checkout build");
    renameSync(binary, join(out, basename));
    return { platform, arch, protocol: 1, basename, bytes: bytes.length, sha256: digest(bytes) };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
  console.log(JSON.stringify(buildCheckoutHelper(process.argv[2])));
