// The protected build and installed update path consume the same reviewed
// public certificate pin. No machine store, environment or feed can select it.
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { basename, isAbsolute, win32 } from "node:path";
import { z } from "zod";

import { WindowsIdentity as Identity, PRODUCTION_RELEASE_POLICY } from "./release-policy.ts";

const Evidence = z.strictObject({
  status: z.literal("Valid"),
  signatureType: z.literal("Authenticode"),
  publisherName: Identity.shape.name,
  certificateSha256: Identity.shape.certificateSha256,
  chainTrusted: z.literal(true),
  timestampTrusted: z.literal(true),
});
export type WindowsPublisher = z.infer<typeof Identity>;
export const PRODUCTION_WINDOWS_PUBLISHER: Readonly<WindowsPublisher> | null =
  PRODUCTION_RELEASE_POLICY.windows;
const refused = () => new Error("Windows publisher verification failed");

export function windowsPublisher(pin: unknown = PRODUCTION_WINDOWS_PUBLISHER): Readonly<WindowsPublisher> {
  const parsed = Identity.safeParse(pin);
  if (!parsed.success) throw refused();
  return Object.freeze(parsed.data);
}

// Use the Windows trust provider for the signed bytes. Require an embedded
// Authenticode signature, a valid signer and an independently trusted time
// stamper. Only the bounded verification result crosses the process boundary.
const inspect = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules')
$file = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd()))
$s = Microsoft.PowerShell.Security\Get-AuthenticodeSignature -LiteralPath $file
if ($s.Status -ne 'Valid' -or $s.SignatureType -ne 'Authenticode' -or !$s.SignerCertificate -or !$s.TimeStamperCertificate) { exit 1 }
$signer = $s.SignerCertificate
$stamp = $s.TimeStamperCertificate
$hash = [Security.Cryptography.SHA256]::Create().ComputeHash($signer.RawData)
$r = @{
  status = $s.Status.ToString()
  signatureType = $s.SignatureType.ToString()
  publisherName = $signer.GetNameInfo('SimpleName', $false)
  certificateSha256 = [BitConverter]::ToString($hash).Replace('-', '').ToLowerInvariant()
  chainTrusted = $signer.Verify()
  timestampTrusted = $stamp.Verify()
}
[Console]::Out.Write((Microsoft.PowerShell.Utility\ConvertTo-Json -InputObject $r -Compress))
`;

// Pass only the file as data. Never interpolate it into PowerShell source.
function verifier(file: string) {
  const root = process.env.SystemRoot;
  if (
    process.platform !== "win32" ||
    process.arch !== "x64" ||
    !root ||
    !/^[A-Za-z]:\\Windows$/i.test(root) ||
    !win32.isAbsolute(file) ||
    !/^[A-Za-z]:\\/.test(file) ||
    file.length > 32767
  )
    throw refused();
  const exe = win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

  return {
    exe,
    args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", inspect],
    input: Buffer.from(file).toString("base64"),
    options: {
      env: { SystemRoot: root, windir: root },
      encoding: "utf8" as const,
      timeout: 10000,
      maxBuffer: 4096,
      windowsHide: true,
    },
  };
}

export function inspectWindowsSignature(file: string): unknown {
  try {
    const { exe, args, input, options } = verifier(file);
    return JSON.parse(
      execFileSync(exe, args, { ...options, input, stdio: ["pipe", "pipe", "ignore"], windowsHide: true }),
    );
  } catch {
    throw refused();
  }
}

// Readiness checks leave the main process responsive. Only the synchronous
// quit event and the offline build use the blocking verifier.
async function readNative(file: string): Promise<unknown> {
  const { exe, args, input, options } = verifier(file);
  return new Promise((resolve, reject) => {
    const child = execFile(exe, args, options, (error, stdout) => {
      if (error) return reject(refused());
      try {
        resolve(JSON.parse(stdout));
      } catch {
        reject(refused());
      }
    });
    child.stdin?.on("error", () => reject(refused()));
    child.stdin?.end(input);
  });
}

export const WINDOWS_NATIVE = Object.freeze({
  pin: PRODUCTION_WINDOWS_PUBLISHER,
  read: readNative,
  readSync: inspectWindowsSignature,
});

/** The separately hash-pinned upstream executable retains its original publisher. */
export function checkWindowsChain(file: string): void {
  if (!Evidence.safeParse(inspectWindowsSignature(file)).success) throw refused();
}

function fileGuard(file: string) {
  const before = lstatSync(file, { bigint: true });
  if (
    !isAbsolute(file) ||
    !before.isFile() ||
    before.nlink !== 1n ||
    before.ino === 0n ||
    before.size <= 0n ||
    realpathSync(file) !== file
  )
    throw refused();
  return (fd?: number) => {
    const after = fd === undefined ? lstatSync(file, { bigint: true }) : fstatSync(fd, { bigint: true });
    if (
      !after.isFile() ||
      after.nlink !== 1n ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.ctimeNs !== after.ctimeNs ||
      before.mtimeNs !== after.mtimeNs ||
      realpathSync(file) !== file
    )
      throw refused();
  };
}

function checkPublisher(evidence: unknown, pin: WindowsPublisher) {
  const result = Evidence.parse(evidence);
  if (result.publisherName !== pin.name || result.certificateSha256 !== pin.certificateSha256)
    throw refused();
}

export function checkWindowsSignature(
  file: string,
  pin: unknown = PRODUCTION_WINDOWS_PUBLISHER,
  read: (file: string) => unknown = inspectWindowsSignature,
): void {
  try {
    const expected = windowsPublisher(pin);
    const unchanged = fileGuard(file);
    checkPublisher(read(file), expected);
    unchanged();
  } catch {
    throw refused();
  }
}

export async function checkDownloadedSignature(
  file: string,
  pin: unknown,
  read: (file: string) => Promise<unknown>,
): Promise<void> {
  try {
    const expected = windowsPublisher(pin);
    const unchanged = fileGuard(file);
    checkPublisher(await read(file), expected);
    unchanged();
  } catch {
    throw refused();
  }
}

// The NSIS installer runs from a writable cache. Re-read the authorized SHA-512
// at quit even when the file still has the same name, length and publisher.
export function checkWindowsInstaller(
  file: string,
  asset: { name: string; size: number; sha512: string },
  pin: unknown,
  read: (file: string) => unknown,
): void {
  try {
    const unchanged = fileGuard(file);
    if (
      basename(file) !== asset.name ||
      !Number.isSafeInteger(asset.size) ||
      asset.size <= 0 ||
      asset.size > 8 * 1024 ** 3 ||
      lstatSync(file).size !== asset.size
    )
      throw refused();
    checkWindowsSignature(file, pin, read);
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      unchanged(fd);
      const hash = createHash("sha512");
      const block = Buffer.alloc(Math.min(asset.size, 1024 * 1024));
      for (let at = 0; at < asset.size; ) {
        const n = readSync(fd, block, 0, Math.min(block.length, asset.size - at), at);
        if (n <= 0) throw refused();
        hash.update(block.subarray(0, n));
        at += n;
      }
      if (hash.digest("base64") !== asset.sha512) throw refused();
      unchanged(fd);
      unchanged();
    } finally {
      closeSync(fd);
    }
  } catch {
    throw refused();
  }
}
