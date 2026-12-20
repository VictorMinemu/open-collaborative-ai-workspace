// Node-only. Service installers verify all advertised targets before selecting the local one.
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  type Stats,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import {
  CheckoutArtifact,
  CheckoutArtifacts,
  matchesCheckoutExecutable,
  RUNTIME_BUNDLE_FILE,
  RuntimeDistManifest,
} from "./runtime-dist";

const header = "// OCW_CHECKOUT_HELPERS_V1 ";
const required = "OCW_CHECKOUT_REQUIRED_V1";
const limit = 6 * 1024 * 1024;
const payload = z.strictObject({
  purpose: z.enum(["service", "local"]),
  source: RuntimeDistManifest.shape.source,
  sourceSha256: z.string().regex(/^[0-9a-f]{64}$/),
  license: z.literal("AGPL-3.0-only"),
  artifacts: z
    .array(
      z.strictObject({
        metadata: CheckoutArtifact,
        bytes: z.string().max(1398104).pipe(z.base64()),
      }),
    )
    .min(1)
    .max(4),
});
const hash = (b: Buffer) => createHash("sha256").update(b).digest("hex");
function requireMatch(ok: unknown): asserts ok {
  if (!ok) throw new Error("Invalid checkout companion");
}

export type CheckoutBinding = Pick<RuntimeDistManifest, "checkoutHelpers" | "source" | "sha256" | "bytes">;

function embeddedCheckout(bundle: Buffer) {
  const first = bundle.indexOf(10);
  const strict = bundle.subarray(0, Math.min(first === -1 ? bundle.length : first, 4096)).includes(required);
  const start = bundle.indexOf(`\n${header}`);
  if (start === -1) {
    requireMatch(!strict);
    return null;
  }
  const second = bundle.indexOf(10, first + 1);
  const end = bundle.indexOf(10, start + 1);
  requireMatch(
    first > 0 &&
      first <= 4096 &&
      second > first &&
      second <= 8192 &&
      bundle.indexOf(10, second + 1) === start &&
      start - second <= limit &&
      end > start &&
      end - start <= limit &&
      bundle
        .subarray(second + 1, second + 40)
        .toString()
        .startsWith("// OCW_FOLDER_HELPERS_V1 ") &&
      bundle.indexOf(`\n${header}`, start + 1) === -1,
  );
  const value = payload.parse(JSON.parse(bundle.toString("utf8", start + 1 + header.length, end)));
  requireMatch(strict === (value.purpose === "service"));
  return value;
}

/** A previous updater checks the whole bundle hash but drops the additive manifest field. The
 * successor still carries independent build-time source and target pins in the executable code. */
export function preflightCheckoutBinding(
  bundle: Buffer,
  targets: unknown,
  sourceSha256: string,
): CheckoutBinding {
  const value = embeddedCheckout(bundle);
  requireMatch(value && value.sourceSha256 === sourceSha256);
  return {
    source: value.source,
    bytes: bundle.length,
    sha256: hash(bundle),
    checkoutHelpers: CheckoutArtifacts.parse(targets),
  };
}

export function decodeCheckoutArtifacts(bundle: Buffer, manifest: CheckoutBinding) {
  requireMatch(manifest.bytes === bundle.length && hash(bundle) === manifest.sha256);
  const value = embeddedCheckout(bundle);
  if (!value) {
    requireMatch(manifest.checkoutHelpers === undefined);
    return [];
  }
  const list = CheckoutArtifacts.parse(manifest.checkoutHelpers);
  requireMatch(
    value.source.repository === "https://github.com/VictorMinemu/open-collaborative-ai-workspace" &&
      value.source.repository === manifest.source.repository &&
      value.source.commit === manifest.source.commit &&
      JSON.stringify(value.artifacts.map((a) => a.metadata)) === JSON.stringify(list),
  );
  requireMatch(value.purpose === "service" ? list.length === 4 : list.length === 1);
  return value.artifacts.map(({ metadata, bytes }) => {
    const raw = Buffer.from(bytes, "base64");
    requireMatch(
      metadata.platform !== "win32" &&
        raw.toString("base64") === bytes &&
        hash(raw) === metadata.sha256 &&
        matchesCheckoutExecutable(raw, metadata, value.sourceSha256),
    );
    return { metadata, bytes: raw };
  });
}

export function checkoutArtifactForHost(bundle: Buffer, manifest: CheckoutBinding) {
  const artifacts = decodeCheckoutArtifacts(bundle, manifest);
  if (!artifacts.length) return null;
  const target = artifacts.filter(
    ({ metadata: m }) => m.platform === process.platform && m.arch === process.arch,
  );
  requireMatch(target.length === 1);
  return target[0]!;
}

function same(a: Stats, b: Stats) {
  // APFS changes a directory's link count when a child file is added.
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.uid === b.uid &&
    a.mode === b.mode &&
    (a.isDirectory() || a.nlink === b.nlink)
  );
}
function owned(st: Stats) {
  return st.uid === process.getuid?.() && !(st.mode & 0o7022);
}

/** Reject redirected paths before creating or searching a service version. */
export function assertCheckoutLayout(home: string) {
  for (const path of [home, join(home, "runtime"), join(home, "runtime", "versions")]) {
    const st = lstatSync(path, { throwIfNoEntry: false });
    requireMatch(!st || (st.isDirectory() && owned(st)));
  }
}

export function isCheckoutStage(directory: string) {
  const name = basename(directory);
  return name.startsWith(".staging-") && z.uuid().safeParse(name.slice(".staging-".length)).success;
}

export function checkedCheckoutDirectory(directory: string) {
  const versions = dirname(directory);
  requireMatch(directory === realpathSync(directory) && versions.endsWith("/runtime/versions"));
  assertCheckoutLayout(dirname(dirname(versions)));
  const st = lstatSync(directory);
  requireMatch(st.isDirectory() && owned(st) && (st.mode & 0o7777) === 0o700);
  return () => {
    requireMatch(same(st, lstatSync(directory)) && directory === realpathSync(directory));
  };
}

export function readPrivateFile(file: string, maximum: number, mode?: number) {
  const st = lstatSync(file);
  requireMatch(
    st.isFile() &&
      owned(st) &&
      st.nlink === 1 &&
      st.size > 0 &&
      st.size <= maximum &&
      (mode === undefined || (st.mode & 0o7777) === mode),
  );
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    requireMatch(same(st, fstatSync(fd)));
    const raw = readFileSync(fd);
    requireMatch(raw.length === st.size && same(st, lstatSync(file)));
    return raw;
  } finally {
    closeSync(fd);
  }
}

/** Creation is exclusive and only for a producer-owned fresh stage. Never repair a cached executable. */
export function installCheckoutArtifact(
  directory: string,
  manifest: CheckoutBinding,
  phase: "fresh" | "reuse",
) {
  const recheck = checkedCheckoutDirectory(directory);
  const bundle = readPrivateFile(join(directory, RUNTIME_BUNDLE_FILE), manifest.bytes);
  const target = checkoutArtifactForHost(bundle, manifest);
  requireMatch(target);
  const file = join(directory, target.metadata.basename);
  recheck();
  if (phase === "fresh") {
    requireMatch(isCheckoutStage(directory));
    const fd = openSync(
      file,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
      0o500,
    );
    try {
      writeFileSync(fd, target.bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
  requireMatch(hash(readPrivateFile(file, target.metadata.bytes, 0o500)) === target.metadata.sha256);
  recheck();
}
