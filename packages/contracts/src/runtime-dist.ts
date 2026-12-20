import { z } from "zod";
import { IsoDateTime } from "./common";

/**
 * Phase 07.12 (headless Work Zone server, HSR-01, D-01, D-10, D-13). The distribution vocabulary: the single-file
 * Local Runtime bundle the API serves from the workspace itself (no npm publish, no third-party host, principle 10),
 * its routes, the install command shown in Settings › Devices and the manifest that describes one build.
 *
 * Written by `apps/local-runtime/scripts/build-bundle.mjs` (07.12-01); served and re-verified by the API's device
 * module (07.12-06); read by `install.sh` (06), `ocw-runtime doctor` (05) and the web's Add a device dialog (07).
 *
 * Imports only `zod` and `./common`.
 */

/** The bundle's file name, everywhere: build output, download attachment name and the installed file. */
export const RUNTIME_BUNDLE_FILE = "ocw-runtime.mjs";

/** The public distribution routes (D-13), all under `/api/v1/runtime/`, all `authz: "public"` (07.12-06). */
export const RUNTIME_ROUTES = {
  installScript: "/api/v1/runtime/install.sh",
  bundle: "/api/v1/runtime/bundle",
  bundleSha256: "/api/v1/runtime/bundle.sha256",
  version: "/api/v1/runtime/version",
  /**
   * 07.17.1 (D-03, PD-16): the served bundle's `RUNTIME_EXTERNAL_LOCK_FILE`, read by the daemon's self-update (the
   * lockfile is otherwise only inside `install.sh`'s heredoc). Same rate limit and verification as the bundle.
   */
  externalLock: "/api/v1/runtime/npm-shrinkwrap.json",
} as const;

/** The one command a server owner pastes (Settings › Devices › Add a device › Server, D-01). */
export function runtimeInstallCommand(apiUrl: string): string {
  return `curl -fsSL ${apiUrl.replace(/\/+$/, "")}${RUNTIME_ROUTES.installScript} | sh`;
}

/**
 * The only licenses a package inlined into the bundle may carry (D-01): permissive, compatible with shipping inside an
 * AGPL file. The build fails on anything else (`build-bundle.mjs` keeps an equal copy; its test checks they match).
 */
export const BUNDLE_LICENSE_ALLOWLIST = [
  "MIT",
  "ISC",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "0BSD",
  "BlueOak-1.0.0",
] as const;
export const BundleLicense = z.enum(BUNDLE_LICENSE_ALLOWLIST);
export type BundleLicense = z.infer<typeof BundleLicense>;

/** The Claude Agent SDK: never inside the bundle, installed beside it from the server's npm registry (D-10). */
export const CLAUDE_AGENT_SDK_PACKAGE = "@anthropic-ai/claude-agent-sdk";

/**
 * The npm lockfile of everything installed beside the bundle (07.12 review ME-03): the SDK, its peers and their whole
 * dependency tree at the exact versions and integrity the runtime was built with. Written next to the bundle by the
 * build, embedded in `install.sh` with a `package.json` named `RUNTIME_EXTERNAL_LOCK_ROOT`, installed by `npm ci`.
 * `build-bundle.mjs` keeps equal copies of both names (bundle.test.ts checks them).
 */
export const RUNTIME_EXTERNAL_LOCK_FILE = "npm-shrinkwrap.json";
export const RUNTIME_EXTERNAL_LOCK_ROOT = "ocw-runtime-deps";

const NPM_NAME_RE = /^(@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
const EXACT_VERSION_RE = /^\d+\.\d+\.\d+$/;
const BUNDLE_VERSION_RE = /^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/;

/** An npm package at one exact version (`x.y.z`): what `install.sh` passes to `npm install` beside the bundle. */
export const NpmPackagePin = z.strictObject({
  name: z.string().max(214).regex(NPM_NAME_RE),
  version: z.string().regex(EXACT_VERSION_RE),
});
export type NpmPackagePin = z.infer<typeof NpmPackagePin>;

/** A third-party package inlined into the bundle, with its license (its notice is in the bundle's footer). */
export const BundledPackage = z.strictObject({
  name: z.string().max(214).regex(NPM_NAME_RE),
  version: z.string().max(64),
  license: BundleLicense,
});
export type BundledPackage = z.infer<typeof BundledPackage>;

/**
 * One build of the runtime (`manifest.json` beside `ocw-runtime.mjs`; `GET /api/v1/runtime/version`). `sha256` and
 * `bytes` are computed over the final file; the API re-hashes before serving and `install.sh` verifies before
 * installing. `external` is the SDK followed by its peer dependencies, each at the exact version the runtime was
 * tested with; `externalLockSha256` is the sha256 of `RUNTIME_EXTERNAL_LOCK_FILE`, which pins their whole tree (the API
 * re-hashes it before embedding it in `install.sh`). `bundled` never names the SDK. `source` points at the corresponding
 * source (AGPL).
 */
/** ADR-0107: Windows is a desktop x64 target only (`ocw-folders.exe`). */
export const FolderArtifact = z
  .strictObject({
    platform: z.enum(["darwin", "linux", "win32"]),
    arch: z.enum(["arm64", "x64"]),
    protocol: z.literal(1),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .refine((m) => m.platform !== "win32" || m.arch === "x64");
export type FolderArtifact = z.infer<typeof FolderArtifact>;
export const FolderArtifacts = z
  .array(FolderArtifact)
  .max(4)
  .refine((items) =>
    items.every((a, i) => {
      const prev = items[i - 1];
      return !prev || prev.platform + "/" + prev.arch < a.platform + "/" + a.arch;
    }),
  );
/** Checked independently of the folder companion. Windows is a desktop target only. */
export const CheckoutArtifact = z
  .strictObject({
    platform: z.enum(["darwin", "linux", "win32"]),
    arch: z.enum(["arm64", "x64"]),
    protocol: z.literal(1),
    basename: z.enum(["ocw-checkout", "ocw-checkout.exe"]),
    bytes: z.int().min(64).max(1048576),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .refine((m) => m.basename === (m.platform === "win32" ? "ocw-checkout.exe" : "ocw-checkout"));
export type CheckoutArtifact = z.infer<typeof CheckoutArtifact>;
export const CheckoutArtifacts = z
  .array(CheckoutArtifact)
  .min(1)
  .max(4)
  .refine((items) =>
    items.every((item, i) => {
      const previous = items[i - 1];
      return (
        (items.length === 1 || item.platform !== "win32") &&
        (!previous || `${previous.platform}/${previous.arch}` < `${item.platform}/${item.arch}`)
      );
    }),
  );

/** Verify the machine and executable type without loading native code. Callers separately check SHA-256. */
export function matchesCheckoutExecutable(
  bytes: Uint8Array,
  metadata: CheckoutArtifact,
  sourceSha256: string,
): boolean {
  if (
    bytes.length !== metadata.bytes ||
    bytes.length < 64 ||
    bytes.length > 1048576 ||
    !/^[a-f0-9]{64}$/.test(sourceSha256)
  )
    return false;
  const { platform, arch } = metadata;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u32 = (pos: number) => view.getUint32(pos, true);
  const u16 = (pos: number) => view.getUint16(pos, true);
  const arm = arch === "arm64";
  switch (platform) {
    case "darwin":
      if (u32(0) !== 0xfeedfacf || u32(4) !== (arm ? 0x0100000c : 0x01000007) || u32(12) !== 2) return false;
      break;
    case "linux":
      if (
        u32(0) !== 0x464c457f ||
        bytes[4] !== 2 ||
        bytes[5] !== 1 ||
        ![2, 3].includes(u16(16)) ||
        u16(18) !== (arm ? 183 : 62)
      )
        return false;
      break;
    case "win32": {
      const at = u32(60);
      if (
        u16(0) !== 0x5a4d ||
        at + 26 > bytes.length ||
        u32(at) !== 0x4550 ||
        u16(at + 4) !== (arm ? 0xaa64 : 0x8664) ||
        u16(at + 24) !== 0x20b
      )
        return false;
      break;
    }
  }
  const signature = new TextEncoder().encode(`OCW_CHECKOUT_V1:${platform}:${arch}:${sourceSha256}`);
  for (
    let i = bytes.indexOf(79);
    i !== -1 && i + signature.length <= bytes.length;
    i = bytes.indexOf(79, i + 1)
  ) {
    if (signature.every((ch, j) => ch === bytes[i + j])) return true;
  }
  return false;
}

export const RuntimeDistManifest = z.strictObject({
  checkoutHelpers: CheckoutArtifacts.optional(),
  folderHelpers: FolderArtifacts.optional(),
  version: z.string().max(64).regex(BUNDLE_VERSION_RE),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  bytes: z.number().int().positive(),
  file: z.literal(RUNTIME_BUNDLE_FILE),
  minNode: z.number().int().min(24),
  external: z
    .array(NpmPackagePin)
    .min(1)
    .max(10)
    .refine((pins) => pins[0]?.name === CLAUDE_AGENT_SDK_PACKAGE, {
      message: `the first external package must be ${CLAUDE_AGENT_SDK_PACKAGE}`,
    }),
  externalLockSha256: z.string().regex(/^[0-9a-f]{64}$/),
  bundled: z
    .array(BundledPackage)
    .max(300)
    .refine((pkgs) => pkgs.every((p) => p.name !== CLAUDE_AGENT_SDK_PACKAGE), {
      message: `${CLAUDE_AGENT_SDK_PACKAGE} is never bundled (D-10)`,
    }),
  source: z.strictObject({
    repository: z.url(),
    commit: z
      .string()
      .regex(/^[0-9a-f]{40}$/)
      .nullable(),
  }),
  builtAt: IsoDateTime,
});
export type RuntimeDistManifest = z.infer<typeof RuntimeDistManifest>;

/** The manifest's shape with every unknown key dropped (top level, `source`, each pin and bundled package). */
const ServedRuntimeDistManifestShape = RuntimeDistManifest.extend({
  external: z.array(NpmPackagePin.strip()),
  bundled: z.array(BundledPackage.strip()),
  source: RuntimeDistManifest.shape.source.strip(),
}).strip();

/**
 * 07.17.1 review WR-04: how a daemon reads the manifest its workspace serves. Keys a later release adds (a signature,
 * a minimum daemon version) are dropped instead of refused, so an older daemon keeps updating with one click; every
 * field the daemon uses is still checked exactly as `RuntimeDistManifest` checks it (the result is parsed by it). The
 * API's own dist store keeps the strict `RuntimeDistManifest`.
 */
export function parseServedRuntimeManifest(json: unknown): z.ZodSafeParseResult<RuntimeDistManifest> {
  const shape = ServedRuntimeDistManifestShape.safeParse(json);
  // A value the tolerant shape refuses fails the strict schema too, which then names the field.
  return RuntimeDistManifest.safeParse(shape.success ? shape.data : json);
}

/**
 * 07.17.1 (D-03, PD-16): the two npm files installed beside a bundle, from its manifest and its
 * `RUNTIME_EXTERNAL_LOCK_FILE`. Written the same way by `install.sh` (rendered by the API) and by the daemon's
 * self-update, so both lay out byte-identical files.
 *
 * Checks the lockfile's structure: lockfile v3, rooted at `RUNTIME_EXTERNAL_LOCK_ROOT` with exactly the manifest's
 * pins (same names, versions and order); throws `Error("the external lockfile is not rooted at the manifest's pins")`
 * otherwise, including for text that is not JSON. Returns `lockText` unchanged and the `package.json` text `npm ci`
 * needs beside it, with its trailing newline.
 *
 * It never hashes: callers check `sha256(lockText) === m.externalLockSha256` first (contracts import no Node
 * built-in, the web bundles this package).
 */
export function runtimeExternalFiles(
  m: RuntimeDistManifest,
  lockText: string,
): { lock: string; packageJson: string } {
  const refused = () => new Error("the external lockfile is not rooted at the manifest's pins");
  let lock: {
    lockfileVersion?: unknown;
    packages?: Record<string, { name?: unknown; dependencies?: unknown }>;
  };
  try {
    lock = JSON.parse(lockText);
  } catch {
    throw refused();
  }
  const root = lock?.packages?.[""];
  const pins = Object.fromEntries(m.external.map((p) => [p.name, p.version]));
  if (
    lock?.lockfileVersion !== 3 ||
    root?.name !== RUNTIME_EXTERNAL_LOCK_ROOT ||
    JSON.stringify(root.dependencies) !== JSON.stringify(pins)
  ) {
    throw refused();
  }
  const packageJson = `${JSON.stringify({ name: RUNTIME_EXTERNAL_LOCK_ROOT, private: true, dependencies: pins }, null, 2)}\n`;
  return { lock: lockText, packageJson };
}
