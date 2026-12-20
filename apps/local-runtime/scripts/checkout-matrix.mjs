// SPDX-License-Identifier: AGPL-3.0-only
// A service package consumes independently reviewed bytes from four native builds.
// A desktop or developer package builds exactly its own executable.
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { buildCheckoutHelper, checkoutSourceDigest } from "./build-checkout.mjs";

const targets = ["darwin/arm64", "darwin/x64", "linux/arm64", "linux/x64"];
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const license = "AGPL-3.0-only";
const artifact = z.strictObject({
  metadata: z.strictObject({
    platform: z.enum(["darwin", "linux", "win32"]),
    arch: z.enum(["arm64", "x64"]),
    protocol: z.literal(1),
    basename: z.enum(["ocw-checkout", "ocw-checkout.exe"]),
    bytes: z.int().min(64).max(1048576),
    sha256: sha,
  }),
  bytes: z.string().max(1398104).pipe(z.base64()),
});
const inputs = z.strictObject({
  sourceSha256: sha,
  license: z.literal(license),
  artifacts: z.array(artifact).length(4),
});
const approval = z.strictObject({ sourceSha256: sha, targets: z.record(z.enum(targets), sha) });
const refused = () => new Error("Invalid reviewed checkout artifact");

function matchesHeader(binary, platform, arch) {
  const arm = arch === "arm64";
  if (platform === "darwin")
    return (
      binary.readUInt32LE(0) === 0xfeedfacf &&
      binary.readUInt32LE(4) === (arm ? 0x0100000c : 0x01000007) &&
      binary.readUInt32LE(12) === 2
    );
  if (platform === "linux")
    return (
      binary.subarray(0, 6).equals(Buffer.from([0x7f, 69, 76, 70, 2, 1])) &&
      [2, 3].includes(binary.readUInt16LE(16)) &&
      binary.readUInt16LE(18) === (arm ? 183 : 62)
    );
  const offset = binary.readUInt32LE(60);
  return (
    binary.readUInt16LE(0) === 0x5a4d &&
    offset + 26 <= binary.length &&
    binary.readUInt32LE(offset) === 0x4550 &&
    binary.readUInt16LE(offset + 4) === (arm ? 0xaa64 : 0x8664) &&
    binary.readUInt16LE(offset + 24) === 0x20b
  );
}

function verify({ metadata: m, bytes }, target, sourceSha256, reviewed) {
  const raw = Buffer.from(bytes, "base64");
  const marker = Buffer.from(`OCW_CHECKOUT_V1:${m.platform}:${m.arch}:${sourceSha256}`);
  if (
    `${m.platform}/${m.arch}` !== target ||
    m.basename !== (m.platform === "win32" ? "ocw-checkout.exe" : "ocw-checkout") ||
    raw.length !== m.bytes ||
    raw.toString("base64") !== bytes ||
    m.sha256 !== reviewed ||
    createHash("sha256").update(raw).digest("hex") !== m.sha256 ||
    !matchesHeader(raw, m.platform, m.arch) ||
    !raw.includes(marker)
  )
    throw refused();
}

export function validateCheckoutMatrix(matrix, review) {
  const { sourceSha256, artifacts } = inputs.parse(matrix);
  const checked = approval.parse(review);
  if (sourceSha256 !== checkoutSourceDigest("service") || checked.sourceSha256 !== sourceSha256)
    throw refused();
  for (const [i, target] of targets.entries())
    verify(artifacts[i], target, sourceSha256, checked.targets[target]);
  return artifacts;
}

// These pins come from independent, repeatable builds of the checked-in C source.
// A file supplied with --checkout-matrix cannot certify its own executable bytes.
const reviewed = {
  sourceSha256: "503c3ca6d02c334d61158c9e5c03305a3de420b79922063c48db2b5059e5206a",
  targets: {
    "darwin/arm64": "e81888ea0ce8709207a4f914146d4430cc9b6ca242582c9591b6c7982722e062",
    "darwin/x64": "31ca9886ceef3810d4259debfb5fc490f561d5e4c5b8c15f520ddb5726bb830e",
    "linux/arm64": "fbdad6eb3ecb910c15b3c58014434238f604112665c7ec7a711854991688d38b",
    "linux/x64": "cdf12eac0848b16bce773f8ff3b85988bdfc2e5f9dce8b40041f20888d65e94e",
  },
};
const serviceInput = z.strictObject({
  version: z.literal(1),
  targets: z
    .array(
      z.strictObject({
        ...artifact.shape.metadata.shape,
        format: z.enum(["mach-o64", "elf64"]),
        sourceSha256: sha,
        license: z.literal(license),
        base64: artifact.shape.bytes,
      }),
    )
    .length(4),
});

/** Format-only test vectors pass explicit expected hashes here. Packaging always supplies the fixed pins above. */
export function validateServiceInputs(matrix, review) {
  const { targets: rows } = serviceInput.parse(matrix);
  const checked = approval.parse(review);
  const artifacts = rows.map(({ sourceSha256, license: approvedLicense, format, base64, ...metadata }) => {
    if (
      sourceSha256 !== checked.sourceSha256 ||
      approvedLicense !== license ||
      format !== (metadata.platform === "darwin" ? "mach-o64" : "elf64")
    )
      throw refused();
    return { metadata, bytes: base64 };
  });
  return validateCheckoutMatrix({ sourceSha256: checked.sourceSha256, license, artifacts }, checked);
}

function boundedInput(file, limit) {
  const entry = lstatSync(file);
  if (!entry.isFile() || entry.size > limit) throw refused();
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const current = fstatSync(fd);
    if (
      !current.isFile() ||
      current.dev !== entry.dev ||
      current.ino !== entry.ino ||
      current.size !== entry.size
    )
      throw refused();
    const raw = readFileSync(fd);
    if (raw.length !== entry.size) throw refused();
    return JSON.parse(raw.toString("utf8"));
  } finally {
    closeSync(fd);
  }
}

export function checkoutPayload(
  out,
  source,
  { desktop, checkoutMatrix, checkoutReview, requireCheckoutMatrix },
) {
  if (requireCheckoutMatrix || checkoutMatrix || checkoutReview) {
    if (desktop || !checkoutMatrix || checkoutMatrix === checkoutReview)
      throw new Error("Separate reviewed checkout matrix required for a service build");
    if (checkoutReview) {
      const supplied = approval.parse(boundedInput(checkoutReview, 4096));
      if (
        supplied.sourceSha256 !== reviewed.sourceSha256 ||
        targets.some((t) => supplied.targets[t] !== reviewed.targets[t])
      )
        throw refused();
    }
    const artifacts = validateServiceInputs(boundedInput(checkoutMatrix, 6 * 1024 * 1024), reviewed);
    return { purpose: "service", source, sourceSha256: reviewed.sourceSha256, license, artifacts };
  }
  const sourceSha256 = checkoutSourceDigest();
  const metadata = buildCheckoutHelper(out);
  const binary = join(out, metadata.basename);
  const stat = lstatSync(binary);
  if (!stat.isFile() || stat.nlink !== 1 || (process.platform !== "win32" && (stat.mode & 0o7777) !== 0o500))
    throw refused();
  const row = artifact.parse({ metadata, bytes: readFileSync(binary).toString("base64") });
  verify(row, `${process.platform}/${process.arch}`, sourceSha256, metadata.sha256);
  return { purpose: desktop ? "desktop" : "local", source, sourceSha256, license, artifacts: [row] };
}
