import { createHash, createPublicKey, verify } from "node:crypto";
import {
  DeviceEnrollmentChallenge,
  DeviceExchangeChallenge,
  DeviceProof,
  type DeviceProofChallenge,
  DevicePublicKey,
  DeviceRecoveryChallenge,
  DeviceRotationChallenge,
  DeviceRotationProof,
  DeviceSocketChallenge,
  deviceProofBytes,
  isLiveDeviceChallenge,
} from "@ocw/protocol";
import type { z } from "zod";

// RFC 8032 §5.1.3 encodes y in little endian and reserves the high bit for the sign of x.
// A small-order key cannot demonstrate possession. Exclude y = 0, ±1, the two order-eight
// coordinates (both signs), and y >= p before allowing an OpenSSL key import.
const fieldPrime = (1n << 255n) - 19n;
const orderEightY = 2707385501144840649318225287225658788936804267575313519463743609750303402022n;
function validEncoding(raw: Buffer): boolean {
  const y = BigInt(`0x${Buffer.from(raw).reverse().toString("hex")}`) & ((1n << 255n) - 1n);
  return y > 1n && y < fieldPrime - 1n && y !== orderEightY && y !== fieldPrime - orderEightY;
}

export function deviceKeyFingerprint(publicKey: unknown): string | null {
  const input = DevicePublicKey.safeParse(publicKey);
  if (!input.success) return null;
  const raw = Buffer.from(input.data, "base64url");
  return validEncoding(raw) ? createHash("sha256").update(raw).digest("hex") : null;
}

function matches(bytes: Uint8Array, key: string, fingerprint: string, proof: DeviceProof): boolean {
  if (deviceKeyFingerprint(key) !== fingerprint) return false;
  const signature = Buffer.from(proof.signature, "base64url");
  if (!validEncoding(signature.subarray(0, 32))) return false;
  const publicKey = createPublicKey({ format: "jwk", key: { kty: "OKP", crv: "Ed25519", x: key } });
  return verify(null, bytes, publicKey, signature);
}

type Verified<C> = Readonly<{ challenge: Readonly<C>; publicKey: string }>;
export type VerifiedEnrollmentProof = Verified<DeviceEnrollmentChallenge>;
export type VerifiedRecoveryProof = Verified<DeviceRecoveryChallenge>;

/**
 * The API reconstructs the challenge from trusted records and the configured origin. Only
 * the detached proof is a client input. Consumption and a final expiry check are transactional.
 */
function check<C extends DeviceProofChallenge>(
  schema: z.ZodType<C>,
  challenge: C,
  publicKey: string,
  proof: unknown,
  nowMs: number,
  jwt?: string,
): Verified<C> | null {
  try {
    const context = schema.safeParse(challenge);
    const parsed = DeviceProof.safeParse(proof);
    if (!context.success || !parsed.success || !isLiveDeviceChallenge(context.data, nowMs)) return null;
    const c = context.data;
    if (
      c.purpose === "socket" &&
      (typeof jwt !== "string" || !jwt || createHash("sha256").update(jwt).digest("hex") !== c.jwtDigest)
    )
      return null;
    if (!matches(deviceProofBytes(c), publicKey, c.fingerprint, parsed.data)) return null;
    return Object.freeze({ challenge: Object.freeze(c), publicKey });
  } catch {
    return null;
  }
}

// A process-local private brand distinguishes genuine receipts from copies and keeps
// challenge data out of ordinary logs. There is no lookup table or replay state here.
function receiptVerifier<C extends DeviceEnrollmentChallenge | DeviceRecoveryChallenge>(
  schema: z.ZodType<C>,
) {
  const issuer = Symbol();
  class Receipt {
    readonly #data: Verified<C>;

    constructor(token: symbol, data: Verified<C>) {
      if (token !== issuer) throw new Error("Invalid receipt");
      this.#data = data;
      Object.freeze(this);
    }

    get challenge() {
      return this.#data.challenge;
    }
    get publicKey() {
      return this.#data.publicKey;
    }

    static isVerified(value: unknown): value is Verified<C> {
      return typeof value === "object" && value !== null && #data in value;
    }
  }
  Object.freeze(Receipt.prototype);

  return {
    verify(challenge: C, publicKey: string, proof: unknown, nowMs = Date.now()): Verified<C> | null {
      const result = check(schema, challenge, publicKey, proof, nowMs);
      return result && new Receipt(issuer, result);
    },
    isVerified: Receipt.isVerified,
  };
}

export const { verify: verifyEnrollmentProof, isVerified: isVerifiedEnrollmentProof } =
  receiptVerifier(DeviceEnrollmentChallenge);
export const { verify: verifyRecoveryProof, isVerified: isVerifiedRecoveryProof } =
  receiptVerifier(DeviceRecoveryChallenge);

export function verifyExchangeProof(
  challenge: DeviceExchangeChallenge,
  publicKey: string,
  proof: unknown,
  nowMs = Date.now(),
): boolean {
  return check(DeviceExchangeChallenge, challenge, publicKey, proof, nowMs) !== null;
}

export const EXCHANGE_TTL_SECONDS = 60;

/** The request carries a detached proof and public key, never a trusted transcript.
 * Check possession before opening a tenant transaction. The caller must still require
 * this exact public key, client and generation under the live device lock. */
export function verifyStoredExchangeProof(
  raw: string | null,
  origin: string,
  answer: { challengeId: string; publicKey: string; proof: DeviceProof },
  nowMs = Date.now(),
): DeviceExchangeChallenge | null {
  if (!raw || raw.length > 2048) return null;
  try {
    const stored = DeviceExchangeChallenge.safeParse(JSON.parse(raw));
    if (!stored.success) return null;
    const c = stored.data;
    if (
      c.challengeId !== answer.challengeId ||
      c.origin !== origin ||
      c.expiresAt > nowMs + EXCHANGE_TTL_SECONDS * 1000 ||
      !verifyExchangeProof(c, answer.publicKey, answer.proof, nowMs)
    )
      return null;
    return c;
  } catch {
    return null;
  }
}

export function verifySocketProof(
  challenge: DeviceSocketChallenge,
  publicKey: string,
  proof: unknown,
  presentedJwt: string,
  nowMs = Date.now(),
): boolean {
  return check(DeviceSocketChallenge, challenge, publicKey, proof, nowMs, presentedJwt) !== null;
}

export function verifyRotationProof(
  challenge: DeviceRotationChallenge,
  currentKey: string,
  candidateKey: string,
  proofs: unknown,
  nowMs = Date.now(),
): boolean {
  try {
    const context = DeviceRotationChallenge.safeParse(challenge);
    const parsed = DeviceRotationProof.safeParse(proofs);
    if (!context.success || !parsed.success || !isLiveDeviceChallenge(context.data, nowMs)) return false;
    const c = context.data;
    const bytes = deviceProofBytes(c);
    return (
      matches(bytes, currentKey, c.oldFingerprint, parsed.data.current) &&
      matches(bytes, candidateKey, c.fingerprint, parsed.data.candidate)
    );
  } catch {
    return false;
  }
}
