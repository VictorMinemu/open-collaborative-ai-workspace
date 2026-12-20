import { createHash, createPublicKey, generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import {
  DEVICE_PROOF_VERSION,
  DeviceEnrollmentChallenge,
  DeviceExchangeChallenge,
  type DeviceProof,
  type DeviceProofChallenge,
  DevicePublicKey,
  DeviceRecoveryChallenge,
  DeviceRotationChallenge,
  DeviceSocketChallenge,
  deviceProofBytes,
  isLiveDeviceChallenge,
} from "@ocw/protocol";
import type { z } from "zod";

/** One isolated protected slot. Save must commit durably before resolving. */
export interface DeviceKeyStore {
  save(key: KeyObject): Promise<void>;
  load(): Promise<KeyObject>;
}

type Binding = Readonly<Pick<DeviceProofChallenge, "origin" | "clientId">>;
type RotationRole = "current" | "candidate";
export interface DeviceSigner {
  readonly publicKey: string;
  readonly fingerprint: string;
  signEnrollment(challenge: DeviceEnrollmentChallenge, nowMs?: number): DeviceProof;
  signRecovery(challenge: DeviceRecoveryChallenge, nowMs?: number): DeviceProof;
  signExchange(challenge: DeviceExchangeChallenge, nowMs?: number): DeviceProof;
  signSocket(challenge: DeviceSocketChallenge, presentedJwt: string, nowMs?: number): DeviceProof;
  signRotation(challenge: DeviceRotationChallenge, role: RotationRole, nowMs?: number): DeviceProof;
}

function identity(key: KeyObject) {
  if (key.type !== "private" || key.asymmetricKeyType !== "ed25519") throw new Error("Invalid device key");
  const publicKey = DevicePublicKey.parse(createPublicKey(key).export({ format: "jwk" }).x);
  const fingerprint = createHash("sha256").update(Buffer.from(publicKey, "base64url")).digest("hex");
  return { publicKey, fingerprint };
}

/** A newly saved candidate must survive an independent read before it can sign. */
export async function createDeviceSigner(store: DeviceKeyStore, binding: Binding): Promise<DeviceSigner> {
  try {
    const { origin, clientId } = binding;
    const { privateKey } = generateKeyPairSync("ed25519");
    const { fingerprint } = identity(privateKey);
    await store.save(privateKey);
    return await openDeviceSigner(store, fingerprint, { origin, clientId });
  } catch {
    throw new Error("Device key unavailable");
  }
}

export async function openDeviceSigner(
  store: Pick<DeviceKeyStore, "load">,
  expectedFingerprint: string,
  binding: Binding,
): Promise<DeviceSigner> {
  try {
    const { origin, clientId } = binding;
    const key = await store.load();
    const { publicKey, fingerprint } = identity(key);
    if (fingerprint !== expectedFingerprint) throw new Error("Device key mismatch");

    function issue(
      schema: z.ZodType<DeviceProofChallenge>,
      input: unknown,
      nowMs = Date.now(),
      options?: { jwt?: string; role?: RotationRole },
    ): DeviceProof {
      try {
        const c = schema.parse(input);
        if (c.origin !== origin || c.clientId !== clientId || !isLiveDeviceChallenge(c, nowMs))
          throw new Error("Invalid challenge context");
        if (
          c.purpose === "socket" &&
          (typeof options?.jwt !== "string" ||
            !options.jwt ||
            createHash("sha256").update(options.jwt).digest("hex") !== c.jwtDigest)
        )
          throw new Error("Invalid socket context");
        if (c.purpose === "rotation" && options?.role !== "candidate" && options?.role !== "current")
          throw new Error("Invalid rotation role");
        const expected =
          c.purpose === "rotation" && options?.role === "current" ? c.oldFingerprint : c.fingerprint;
        if (expected !== fingerprint) throw new Error("Wrong signing key");
        return {
          version: DEVICE_PROOF_VERSION,
          algorithm: "Ed25519",
          signature: sign(null, deviceProofBytes(c), key).toString("base64url"),
        };
      } catch {
        // Neither parser details, crypto errors nor the supplied context may escape.
        throw new Error("Device proof refused");
      }
    }

    return Object.freeze<DeviceSigner>({
      publicKey,
      fingerprint,
      signEnrollment: (c, at) => issue(DeviceEnrollmentChallenge, c, at),
      signRecovery: (c, at) => issue(DeviceRecoveryChallenge, c, at),
      signExchange: (c, at) => issue(DeviceExchangeChallenge, c, at),
      signSocket: (c, jwt, at) => issue(DeviceSocketChallenge, c, at, { jwt }),
      signRotation: (c, role, at) => issue(DeviceRotationChallenge, c, at, { role }),
    });
  } catch {
    throw new Error("Device key unavailable");
  }
}
