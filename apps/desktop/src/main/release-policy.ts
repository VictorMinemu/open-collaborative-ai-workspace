// ADR-0084. The application, standalone update helper and package tools
// read this public policy directly. Private adapters live outside this graph.
import { createHash, createPublicKey } from "node:crypto";
import { z } from "zod";

export const Version = z.string().regex(/^(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})$/);
export const KeyId = z.string().regex(/^[0-9a-f]{64}$/);
export const Time = z.int().positive();
export const WindowsIdentity = z.strictObject({
  name: z
    .string()
    .max(128)
    .regex(/^[A-Za-z0-9](?:[A-Za-z0-9 .'&()-]*[A-Za-z0-9.)])?$/),
  certificateSha256: KeyId,
});

export function compareVersions(a: string, b: string) {
  const [x, y, z] = a.split(".").map(Number);
  const [i, j, k] = b.split(".").map(Number);
  return x! - i! || y! - j! || z! - k!;
}

const Target = z.enum(["darwin-arm64", "win32-x64", "linux-x64"]);
const Pin = z.strictObject({
  role: z.literal("desktop-release"),
  keyId: KeyId,
  publicKey: z.string().length(59),
  targets: z.array(Target).min(1).max(3),
  fromVersion: Version,
  throughVersion: Version,
  notBefore: Time,
  expiresAt: Time,
});
const Trust = z.strictObject({ keys: z.array(Pin).max(16), revoked: z.array(KeyId).max(256) });
const Policy = z.strictObject({
  trust: Trust,
  windows: WindowsIdentity.nullable(),
  macTeam: z
    .string()
    .regex(/^[A-Z0-9]{10}$/)
    .nullable(),
});

function requirePolicy(ok: unknown): asserts ok {
  if (!ok) throw new Error("Invalid desktop release policy");
}

function publicKey(pin: z.infer<typeof Pin>) {
  const der = Buffer.from(pin.publicKey, "base64url");
  requirePolicy(der.length === 44 && der.toString("base64url") === pin.publicKey);
  requirePolicy(createHash("sha256").update(der).digest("hex") === pin.keyId);
  const key = createPublicKey({ key: der, type: "spki", format: "der" });
  requirePolicy(
    key.asymmetricKeyType === "ed25519" && key.export({ type: "spki", format: "der" }).equals(der),
  );
  return key;
}

function validateTrust(trust: z.infer<typeof Trust>) {
  requirePolicy(new Set(trust.keys.map((pin) => pin.keyId)).size === trust.keys.length);
  requirePolicy(new Set(trust.revoked).size === trust.revoked.length);
  for (const pin of trust.keys) {
    requirePolicy(new Set(pin.targets).size === pin.targets.length);
    requirePolicy(pin.notBefore < pin.expiresAt && compareVersions(pin.fromVersion, pin.throughVersion) <= 0);
    publicKey(pin);
  }
}

export function checkedReleasePolicy(input: unknown) {
  const { trust, windows, macTeam } = Policy.parse(input);
  validateTrust(trust);
  const targets = new Set(trust.keys.flatMap((pin) => pin.targets));
  requirePolicy(targets.has("win32-x64") === (windows !== null));
  requirePolicy(targets.has("darwin-arm64") === (macTeam !== null));
  return Object.freeze({
    windows: windows && Object.freeze(windows),
    macTeam,
    trust: Object.freeze({
      keys: Object.freeze(
        trust.keys.map((pin) => Object.freeze({ ...pin, targets: Object.freeze(pin.targets) })),
      ),
      revoked: Object.freeze(trust.revoked),
    }),
  });
}

// Add actual public approvals only in a separately reviewed change. A clean
// checkout has no trusted publisher and reports updates unavailable.
export const PRODUCTION_RELEASE_POLICY = checkedReleasePolicy({
  trust: { keys: [], revoked: [] },
  windows: null,
  macTeam: null,
});

export function approvedReleaseKey(
  input: unknown,
  release: {
    platform: string;
    arch: string;
    version: string;
    keyId: string;
    issuedAt: number;
    expiresAt: number;
  },
  now: number,
) {
  const trust = Trust.parse(input);
  validateTrust(trust);
  const pin = trust.keys.find((candidate) => candidate.keyId === release.keyId);
  requirePolicy(pin && !trust.revoked.includes(release.keyId));
  requirePolicy(pin.targets.some((t) => t === `${release.platform}-${release.arch}`));
  const version = Version.parse(release.version);
  requirePolicy(
    compareVersions(version, pin.fromVersion) >= 0 && compareVersions(version, pin.throughVersion) <= 0,
  );
  requirePolicy(
    pin.notBefore <= Time.parse(release.issuedAt) &&
      release.issuedAt <= Time.parse(now) &&
      now < Time.parse(release.expiresAt) &&
      release.expiresAt <= pin.expiresAt &&
      release.expiresAt - release.issuedAt <= 31 * 86400_000,
  );
  return publicKey(pin);
}
