import { z } from "zod";
import { IsoDateTime } from "./common";

export const DevicePlatform = z.enum(["darwin", "linux", "win32"]);
export type DevicePlatform = z.infer<typeof DevicePlatform>;

/** Shared by the socket transcript and the subsequent hello. */
export const DEVICE_LINK_PROTOCOL_VERSION = 1;

/**
 * Phase 07.12 (headless Work Zone server, HSR-03, D-03, D-13): terminal pairing by device code, the user-facing slice of
 * RFC 8628. A server runs `ocw-runtime enroll --server <url>` (or `setup`) without a code: it starts a pairing, prints
 * the short user code and the verification link, and polls the token route with the device code until the owner
 * approves or denies it, signed in, in Settings › Devices. Approval allows one short-lived grant.
 * The device must prove possession of the reviewed key to finish enrollment.
 *
 * Two secrets with different roles:
 * - the **device code** is the poll secret: random, long, only ever sent in request bodies between the runtime and the
 *   API, never shown to people, never logged, never stored (the API keeps only its hash);
 * - the **user code** is what a person compares and types: 8 Crockford base32 symbols (40 bits), shown `XXXX-XXXX`,
 *   valid 10 minutes, single use, rate-limited.
 *
 * Sent by `apps/local-runtime` (07.12-03), answered by the API's device module (07.12-02), shown and approved by the web
 * (07.12-07). Imports `zod`, `./common` and `./device`.
 */

// ---- user codes (D-03) ----

/**
 * Crockford base32: 32 symbols, no I, L, O or U (O reads as 0, I and L as 1; U is left out against accidental words).
 * Device-code user codes only; the typed-code flow keeps its own 31-symbol alphabet in the API.
 */
export const USER_CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** 8 symbols × 5 bits = 40 bits (D-03 asks ≥ 40). */
export const USER_CODE_LENGTH = 8;

const USER_CODE_SYMBOLS = new Set(USER_CODE_ALPHABET);

/**
 * The canonical user code (8 upper-case Crockford symbols, no separator) for what a person typed: trimmed, upper-cased,
 * spaces and dashes of any kind dropped, O read as 0, I and L as 1. Null for U, any other symbol outside the alphabet, or a length
 * other than 8.
 */
export function normalizeUserCode(text: string): string | null {
  const canonical = text
    .trim()
    .toUpperCase()
    .replace(/[\s\p{Pd}]+/gu, "")
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1");
  if (canonical.length !== USER_CODE_LENGTH) return null;
  for (const symbol of canonical) if (!USER_CODE_SYMBOLS.has(symbol)) return null;
  return canonical;
}

/** `ABCDEFGH` → `ABCD-EFGH`: how a user code is shown (terminal, web, verification link). */
export function formatUserCode(canonical: string): string {
  const half = USER_CODE_LENGTH / 2;
  return `${canonical.slice(0, half)}-${canonical.slice(half)}`;
}

/** A user code as a person may type it (`abcd-efgh`, `ABCD EFGH`, `ABCDEFGH`); normalize before any lookup. */
export const UserCodeInput = z
  .string()
  .trim()
  .min(8)
  .max(16)
  .refine((s) => normalizeUserCode(s) !== null, { message: "not a valid pairing code" });
export type UserCodeInput = z.infer<typeof UserCodeInput>;

const FormattedUserCode = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
const DeviceCode = z.string().min(32).max(128);
const DeviceName = z.string().trim().min(1).max(80);

// ---- timing (PD-06) ----

/** A pending pairing lives 10 minutes (D-03). */
export const PAIRING_TTL_SECONDS = 600;
/** The runtime polls the token route at most every 5 seconds (RFC 8628 `interval`). */
export const PAIRING_INTERVAL_SECONDS = 5;
/** On `slow_down` the runtime adds 5 seconds to its interval (RFC 8628 §3.5). */
export const PAIRING_SLOW_DOWN_STEP_SECONDS = 5;

// ---- start (public, the runtime) ----

/** `POST /api/v1/devices/pairings` (public, rate-limited per IP): the runtime asks for a pairing. */
export const StartPairingRequest = z.strictObject({
  /** The name the runtime proposes (the hostname by default); the approver may change it. */
  name: DeviceName,
  platform: DevicePlatform,
  runtimeVersion: z.string().max(64).optional(),
});
export type StartPairingRequest = z.infer<typeof StartPairingRequest>;

/**
 * The answer to a start. `deviceCode` is the poll secret (never shown to people); `userCode` is shown `XXXX-XXXX` with
 * `verificationUri` (Settings › Devices) and `verificationUriComplete` (the same page with `?pair=<userCode>`).
 */
export const StartPairingResponse = z.object({
  deviceCode: DeviceCode,
  userCode: FormattedUserCode,
  verificationUri: z.url(),
  verificationUriComplete: z.url(),
  expiresIn: z.number().int().positive(),
  interval: z.number().int().positive(),
});
export type StartPairingResponse = z.infer<typeof StartPairingResponse>;

// ---- token (public, the runtime polls) ----

/** Read pending, denied and expired states from the pre-signature namespace only. */
export const LegacyPairingPoll = z.strictObject({ deviceCode: DeviceCode });

/**
 * ADR-0104 transition mode only (`OCW_ACCEPT_LEGACY_DEVICE_TOKEN`): an approved legacy poll creates an unbound
 * device and returns its `ocwd_` token exactly once, as v0.6.8 did. The API stores only its SHA-256. A legacy
 * token never authorizes key binding; the owner upgrades the device to a signed identity separately.
 */
export const LegacyDeviceEnrollment = z.object({
  deviceId: z.uuid(),
  organizationId: z.uuid(),
  deviceToken: z.string().regex(/^ocwd_[A-Za-z0-9_-]{16,128}$/),
  /** The device's name as stored (the approver may have changed the proposed one). */
  name: z.string().max(80).optional(),
  /** The workspace's web origin (`OCW_PUBLIC_WEB_URL`), for the Settings › Devices link. */
  webUrl: z.url().optional(),
  organizationName: z.string().max(200).optional(),
  ownerName: z.string().max(200).optional(),
});
export type LegacyDeviceEnrollment = z.infer<typeof LegacyDeviceEnrollment>;

/**
 * RFC 8628 §3.5 error codes, answered as HTTP 400 in the API's `{ error: { code, message } }` envelope: keep polling,
 * poll slower, the owner denied it, or it expired / was already used / was never started (start again).
 */
export const PairingErrorCode = z.enum([
  "authorization_pending",
  "slow_down",
  "access_denied",
  "expired_token",
]);
export type PairingErrorCode = z.infer<typeof PairingErrorCode>;

// ---- lookup, approve, deny (signed-in user with `device.pair`, the web) ----

/** `POST /api/v1/devices/pairings/lookup`: the web shows what is asking before anyone approves it. */
export const PairingLookupRequest = z.strictObject({ userCode: UserCodeInput });
export type PairingLookupRequest = z.infer<typeof PairingLookupRequest>;

// ---- Signed device challenges, version 1 ----

// The unused low bits in the last Base64 digit must be zero. Many decoders accept aliases.
const Bytes32 = z
  .string()
  .length(43)
  .regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/);
const Bytes64 = z
  .string()
  .length(86)
  .regex(/^[A-Za-z0-9_-]{85}[AQgw]$/);
export const DevicePublicKey = Bytes32;
export const DeviceFingerprint = z
  .string()
  .length(64)
  .regex(/^[0-9a-f]{64}$/);
export const DeviceClientId = z.string().regex(/^[A-Za-z0-9._-]{1,128}$/);
const ProofId = z.uuid().refine((id) => id === id.toLowerCase());
const ProofOrigin = z
  .string()
  .max(512)
  .refine((value) => {
    if (value.length > 512) return false;
    try {
      const url = new URL(value);
      return (
        url.origin === value &&
        (url.protocol === "https:" ||
          (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
      );
    } catch {
      return false;
    }
  });

/** Reserve one second on issuance for clock differences between the runtime and API
 * replicas. Never add this margin to a signed expiry or a verification timeout. */
export const DEVICE_ISSUANCE_MARGIN_MS = 1_000;
export const DEVICE_PROOF_VERSION = 1;
export const DEVICE_PROOF_AUDIENCE = "ocw-device";
const proofHeader = { version: z.literal(DEVICE_PROOF_VERSION), algorithm: z.literal("Ed25519") };
export const DeviceProof = z.strictObject({ ...proofHeader, signature: Bytes64 });
export type DeviceProof = z.infer<typeof DeviceProof>;

const proofContext = {
  ...proofHeader,
  origin: ProofOrigin,
  audience: z.literal(DEVICE_PROOF_AUDIENCE),
  organizationId: ProofId,
  ownerUserId: ProofId,
  clientId: DeviceClientId,
  challengeId: ProofId,
  nonce: Bytes32,
  expiresAt: z.int().positive(), // Unix milliseconds, exclusive
  fingerprint: DeviceFingerprint,
};

const Generation = z.int().min(1).max(2_147_483_647);
const activeDevice = { ...proofContext, deviceId: ProofId, generation: Generation };
const keyChangeFields = z.strictObject({
  ...activeDevice,
  oldFingerprint: DeviceFingerprint,
  nextGeneration: Generation,
});
function changesKey(
  c: Pick<
    z.infer<typeof keyChangeFields>,
    "generation" | "nextGeneration" | "fingerprint" | "oldFingerprint"
  >,
) {
  return c.nextGeneration === c.generation + 1 && c.fingerprint !== c.oldFingerprint;
}

const enrollmentChallenges = [
  z.strictObject({
    ...proofContext,
    purpose: z.literal("new"),
    enrollmentId: ProofId,
    approvalId: ProofId,
    generation: z.literal(1),
  }),
  z.strictObject({
    ...activeDevice,
    purpose: z.literal("upgrade"),
    approvalId: ProofId,
    generation: z.literal(1),
  }),
  z
    .strictObject({
      ...keyChangeFields.shape,
      purpose: z.literal("replace_lost_key"),
      approvalId: ProofId,
    })
    .refine(changesKey),
] as const;
export const DeviceEnrollmentChallenge = z.discriminatedUnion("purpose", enrollmentChallenges);
export type DeviceEnrollmentChallenge = z.infer<typeof DeviceEnrollmentChallenge>;

/** Read-only reply recovery uses the committed approval reference as an opaque request handle. */
export const DeviceRecoveryChallenge = z.strictObject({
  ...activeDevice,
  purpose: z.literal("recovery"),
  approvalId: ProofId,
});
export type DeviceRecoveryChallenge = z.infer<typeof DeviceRecoveryChallenge>;

export const DeviceExchangeChallenge = z.strictObject({ ...activeDevice, purpose: z.literal("exchange") });
export type DeviceExchangeChallenge = z.infer<typeof DeviceExchangeChallenge>;

export const DeviceSocketChallenge = z.strictObject({
  ...activeDevice,
  purpose: z.literal("socket"),
  connectionId: ProofId,
  protocolVersion: z.literal(DEVICE_LINK_PROTOCOL_VERSION),
  jwtDigest: DeviceFingerprint,
});
export type DeviceSocketChallenge = z.infer<typeof DeviceSocketChallenge>;

/** In both forms of key change fingerprint is the candidate. Only rotation also requires the old key. */
export const DeviceRotationChallenge = z
  .strictObject({
    ...keyChangeFields.shape,
    purpose: z.literal("rotation"),
  })
  .refine(changesKey);
export type DeviceRotationChallenge = z.infer<typeof DeviceRotationChallenge>;
export const DeviceRotationProof = z.strictObject({ current: DeviceProof, candidate: DeviceProof });
export type DeviceRotationProof = z.infer<typeof DeviceRotationProof>;

export const DeviceProofChallenge = z.discriminatedUnion("purpose", [
  ...enrollmentChallenges,
  DeviceRecoveryChallenge,
  DeviceExchangeChallenge,
  DeviceSocketChallenge,
  DeviceRotationChallenge,
]);
export type DeviceProofChallenge = z.infer<typeof DeviceProofChallenge>;

export function isLiveDeviceChallenge(challenge: DeviceProofChallenge, nowMs: number): boolean {
  return Number.isSafeInteger(nowMs) && nowMs >= 0 && nowMs < challenge.expiresAt;
}

/**
 * Each field has a uint16 big-endian byte length and its exact UTF-8 bytes.
 * Integers are unsigned decimal strings without leading zeroes. All encodings
 * are canonical before serialization. Object order never affects a signature.
 */
export function deviceProofBytes(challenge: DeviceProofChallenge): Uint8Array {
  const parsed = DeviceProofChallenge.safeParse(challenge);
  if (!parsed.success) throw new Error("Invalid device challenge");
  const c = parsed.data;
  const fields = [
    "ocw/device-proof",
    c.version,
    c.algorithm,
    c.purpose,
    c.origin,
    c.audience,
    c.organizationId,
    c.ownerUserId,
    c.clientId,
    c.purpose === "new" ? c.enrollmentId : c.deviceId,
    c.generation,
    c.challengeId,
    c.nonce,
    c.expiresAt,
    c.fingerprint,
  ];
  if ("approvalId" in c) fields.push(c.approvalId);
  if ("oldFingerprint" in c) fields.push(c.oldFingerprint, c.nextGeneration);
  if (c.purpose === "socket") fields.push(c.connectionId, c.protocolVersion, c.jwtDigest);
  const encoder = new TextEncoder();
  const parts = fields.map((field) => encoder.encode(String(field)));
  const bytes = new Uint8Array(parts.reduce((size, part) => size + 2 + part.length, 0));
  const view = new DataView(bytes.buffer);
  let offset = 0;
  for (const part of parts) {
    view.setUint16(offset, part.length, false);
    bytes.set(part, offset + 2);
    offset += part.length + 2;
  }
  return bytes;
}

// ---- RFC 8628 for clients with protected Ed25519 keys ----

export const DEVICE_CODE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";
export const DEVICE_GRANT_SECONDS = 60;
const machineName = DeviceName.regex(/^[^\p{Cc}\p{Cf}\\/]+$/u);
const machineVersion = z
  .string()
  .max(64)
  .regex(/^[^\p{Cc}\p{Cf}\\/]*$/u);
const grantMachine = z.strictObject({
  name: machineName,
  platform: DevicePlatform,
  runtimeVersion: machineVersion.nullable(),
});
const grantStart = {
  client_id: DeviceClientId,
  public_key: DevicePublicKey,
  name: machineName,
  platform: DevicePlatform,
  runtime_version: machineVersion.optional(),
};
export const NewDeviceGrantRequest = z.strictObject({ ...grantStart, intent: z.literal("new") });
export const DeviceGrantStartRequest = z.discriminatedUnion("intent", [
  NewDeviceGrantRequest,
  z.strictObject({ ...grantStart, intent: z.literal("upgrade"), device_id: ProofId }),
  z.strictObject({ ...grantStart, intent: z.literal("replace_lost_key"), device_id: ProofId }),
]);
export type DeviceGrantStartRequest = z.infer<typeof DeviceGrantStartRequest>;
export const DeviceGrantStartResponse = z.strictObject({
  device_code: Bytes32,
  user_code: FormattedUserCode,
  verification_uri: z.url().max(2048),
  verification_uri_complete: z.url().max(2048).optional(),
  expires_in: z.int().positive().max(PAIRING_TTL_SECONDS),
  interval: z.int().positive().max(PAIRING_TTL_SECONDS),
});
export type DeviceGrantStartResponse = z.infer<typeof DeviceGrantStartResponse>;

const reviewedRequest = {
  reviewId: ProofId,
  organizationId: ProofId,
  ownerUserId: ProofId,
  clientId: DeviceClientId,
  fingerprint: DeviceFingerprint,
  machine: grantMachine,
};
const reviewedTarget = { ...reviewedRequest, deviceId: ProofId, targetName: DeviceName };
/** Echo the complete server review. A user code alone never approves a signed request. */
export const DeviceGrantReview = z.discriminatedUnion("intent", [
  z.strictObject({ ...reviewedRequest, intent: z.literal("new") }),
  z.strictObject({
    ...reviewedTarget,
    intent: z.literal("upgrade"),
    generation: z.literal(0),
    nextGeneration: z.literal(1),
  }),
  z
    .strictObject({
      ...reviewedTarget,
      intent: z.literal("replace_lost_key"),
      generation: Generation,
      oldFingerprint: DeviceFingerprint,
      nextGeneration: Generation,
    })
    .refine(changesKey),
]);
export type DeviceGrantReview = z.infer<typeof DeviceGrantReview>;

export const DeviceGrantTokenRequest = z.strictObject({
  client_id: DeviceClientId,
  device_code: Bytes32,
  grant_type: z.literal(DEVICE_CODE_GRANT_TYPE),
});
export type DeviceGrantTokenRequest = z.infer<typeof DeviceGrantTokenRequest>;
export const DeviceGrantError = z.strictObject({
  error: z.enum([...PairingErrorCode.options, "invalid_request", "invalid_grant", "temporarily_unavailable"]),
});
export type DeviceGrantError = z.infer<typeof DeviceGrantError>;
export const DeviceBootstrapToken = z.string().regex(/^ocwb_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/);
export const DeviceGrantTokenResponse = z.strictObject({
  access_token: DeviceBootstrapToken,
  token_type: z.literal("Bearer"),
  expires_in: z.int().positive().max(DEVICE_GRANT_SECONDS),
  device_id: ProofId,
  challenge: DeviceEnrollmentChallenge,
});
export type DeviceGrantTokenResponse = z.infer<typeof DeviceGrantTokenResponse>;

/** Only an RFC 8628 form poll can receive a grant. No device identity exists until signed completion. */
export const PairingTokenRequest = DeviceGrantTokenRequest;
export type PairingTokenRequest = DeviceGrantTokenRequest;
export const PairingTokenResponse = DeviceGrantTokenResponse;
export type PairingTokenResponse = DeviceGrantTokenResponse;

export const DeviceGrantCompletion = z.strictObject({ challengeId: ProofId, proof: DeviceProof });
export type DeviceGrantCompletion = z.infer<typeof DeviceGrantCompletion>;
export const DeviceGrantBinding = z.strictObject({
  organizationId: ProofId,
  deviceId: ProofId,
  generation: Generation,
  recoveryId: ProofId,
});
export type DeviceGrantBinding = z.infer<typeof DeviceGrantBinding>;

/** Save these public references with the pending protected key before completion.
 * A recovery request supplies each field without asking the server to look it up. */
export const DeviceGrantRecoveryRequest = DeviceRecoveryChallenge.pick({
  organizationId: true,
  ownerUserId: true,
  clientId: true,
  deviceId: true,
  generation: true,
  approvalId: true,
  fingerprint: true,
});
export type DeviceGrantRecoveryRequest = z.infer<typeof DeviceGrantRecoveryRequest>;
export const DeviceGrantRecoveryCompletion = DeviceGrantCompletion.extend({ publicKey: DevicePublicKey });
export type DeviceGrantRecoveryCompletion = z.infer<typeof DeviceGrantRecoveryCompletion>;

/** ADR-0110: a device holding its v0.6.8 token binds its own key, with no owner review.
 * `POST /api/v1/devices/legacy-upgrade/challenge` (Bearer: the legacy token) answers an
 * `upgrade` enrollment challenge; `POST /api/v1/devices/legacy-upgrade` takes the
 * `DeviceGrantCompletion` signed by that key and answers a `DeviceGrantBinding`. A lost
 * reply is recovered through the ordinary recovery routes with the saved approval. */
export const DeviceLegacyUpgradeStart = z.strictObject({ publicKey: DevicePublicKey });
export type DeviceLegacyUpgradeStart = z.infer<typeof DeviceLegacyUpgradeStart>;

/** Only a fresh proof can distinguish an expired, unused approval from a lost binding reply. */
export const DeviceGrantApprovalExpired = z.strictObject({
  error: z.literal("approval_expired"),
  approvalId: ProofId,
  challengeId: ProofId,
  intent: z.enum(["new", "upgrade", "replace_lost_key"]),
});
export type DeviceGrantApprovalExpired = z.infer<typeof DeviceGrantApprovalExpired>;

/** `POST /api/v1/devices/pairings/approve`: the approver chooses the device's name; audited. */
export const ApprovePairingRequest = z.strictObject({
  userCode: UserCodeInput,
  name: DeviceName,
  review: DeviceGrantReview.optional(),
});
export type ApprovePairingRequest = z.infer<typeof ApprovePairingRequest>;

/**
 * ADR-0185: the installed app approves the pairing it started itself, after the person confirmed it in a native window.
 * Only the desktop's main process asks: the path is closed to its page (`WORKSPACE_GENERIC_DENYLIST`), and the page never
 * sees a code. Only a new computer whose exact key the app holds; a changed key or an upgrade keeps its own review.
 */
export const OWN_PAIRING_ROUTE = "/api/v1/devices/pairings/own";
export const OwnPairingRequest = z.strictObject({
  userCode: UserCodeInput,
  fingerprint: DeviceFingerprint,
  name: DeviceName,
});
export type OwnPairingRequest = z.infer<typeof OwnPairingRequest>;

/** `POST /api/v1/devices/pairings/deny`: audited; the polling runtime gets `access_denied`. */
export const DenyPairingRequest = z.strictObject({
  userCode: UserCodeInput,
  review: DeviceGrantReview.optional(),
});
export type DenyPairingRequest = z.infer<typeof DenyPairingRequest>;

/**
 * A pending pairing as the approver sees it (anti-phishing: compare the code, the name, the platform, where the request
 * came from and how long ago, RFC 8628 §5.4). Never carries the device code.
 */
export const PairingRequestView = z.object({
  userCode: FormattedUserCode,
  name: z.string().max(80),
  platform: DevicePlatform,
  runtimeVersion: z.string().max(64).nullable(),
  requestIp: z.string().max(64).nullable(),
  requestedAt: IsoDateTime,
  expiresAt: IsoDateTime,
  review: DeviceGrantReview.optional(),
});
export type PairingRequestView = z.infer<typeof PairingRequestView>;
