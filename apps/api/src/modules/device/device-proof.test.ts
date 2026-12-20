import { createHash, createPrivateKey, type KeyObject, sign } from "node:crypto";
import {
  type DeviceEnrollmentChallenge,
  DeviceProof,
  DeviceProofChallenge,
  DevicePublicKey,
  deviceProofBytes,
} from "@ocw/protocol";
import { describe, expect, it } from "vitest";
import {
  binding,
  enrollment,
  enrollmentDigest,
  nowMs,
  previous,
  rfc8032,
  signatureDigest,
  socketJwt,
  vectors,
} from "../../../../../packages/contracts/src/device-proof-vectors.test-fixture";

import { createDeviceSigner, openDeviceSigner } from "../../../../local-runtime/src/device-signer";
import {
  deviceKeyFingerprint,
  isVerifiedEnrollmentProof,
  isVerifiedRecoveryProof,
  verifyEnrollmentProof,
  verifyExchangeProof,
  verifyRecoveryProof,
  verifyRotationProof,
  verifySocketProof,
} from "./device-proof";

const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

describe("approved device enrollment", () => {
  it("agrees with the independent binary vector and the persisted test identity", async () => {
    expect(typeof deviceProofBytes).toBe("function");
    const key = fixtureKey(rfc8032);
    const signer = await openDeviceSigner({ load: async () => key }, enrollment.fingerprint, binding);
    expect(signer.publicKey === rfc8032.publicKey).toBe(true);
    const reversed = Object.fromEntries(Object.entries(enrollment).reverse()) as typeof enrollment;
    expect(digest(deviceProofBytes(reversed))).toBe(enrollmentDigest);
    const proof = signer.signEnrollment(reversed, nowMs);
    expect(digest(Buffer.from(proof.signature, "base64url"))).toBe(signatureDigest);
    const verified = verifyEnrollmentProof(enrollment, signer.publicKey, proof, nowMs);
    expect(isVerifiedEnrollmentProof(verified)).toBe(true);
    expect(JSON.stringify(verified) === "{}").toBe(true);
    expect(isVerifiedEnrollmentProof({ ...verified })).toBe(false);
    expect(Object.isFrozen(verified) && Object.isFrozen(verified?.challenge)).toBe(true);
  });

  it("accepts a newly persisted key only for the approved tenant, intent, algorithm and key", async () => {
    let saved: KeyObject | undefined;
    const signer = await createDeviceSigner(
      {
        async save(key) {
          saved = key;
        },
        async load() {
          if (!saved) throw new Error("not persisted");
          return saved;
        },
      },
      binding,
    );
    const trusted = { ...enrollment, fingerprint: signer.fingerprint };
    const proof = signer.signEnrollment(trusted, nowMs);
    const check = (
      challenge: DeviceEnrollmentChallenge = trusted,
      key = signer.publicKey,
      input: unknown = proof,
    ) => isVerifiedEnrollmentProof(verifyEnrollmentProof(challenge, key, input, nowMs));
    expect(check()).toBe(true);
    expect(check({ ...trusted, organizationId: enrollment.ownerUserId })).toBe(false);
    expect(check({ ...trusted, approvalId: enrollment.challengeId })).toBe(false);
    expect(check(trusted, rfc8032.publicKey)).toBe(false);
    expect(check(trusted, signer.publicKey, { ...proof, algorithm: "none" })).toBe(false);
    expect(check(trusted, signer.publicKey, { ...proof, challenge: trusted })).toBe(false);
    expect(check(trusted, signer.publicKey, { ...proof, publicKey: signer.publicKey })).toBe(false);
  });
});
function fixtureKey({ seedHex }: typeof previous | typeof rfc8032) {
  return createPrivateKey({
    format: "der",
    type: "pkcs8",
    key: Buffer.from(`302e020100300506032b657004220420${seedHex}`, "hex"),
  });
}

// Endpoint tests supply an independent peer, including proofs the real client refuses to make.
function proofFor(challenge: DeviceProofChallenge, signer: typeof previous | typeof rfc8032 = rfc8032) {
  const bytes = deviceProofBytes(challenge);
  const signature = sign(null, bytes, fixtureKey(signer)).toString("base64url");
  return { version: 1, algorithm: "Ed25519", signature } as const;
}

function accepts(c: DeviceProofChallenge, proof: unknown, now = nowMs) {
  const key = rfc8032.publicKey;

  switch (c.purpose) {
    case "new":
    case "upgrade":
    case "replace_lost_key":
      return isVerifiedEnrollmentProof(verifyEnrollmentProof(c, key, proof, now));
    case "recovery":
      return isVerifiedRecoveryProof(verifyRecoveryProof(c, key, proof, now));
    case "exchange":
      return verifyExchangeProof(c, key, proof, now);
    case "socket":
      return verifySocketProof(c, key, proof, socketJwt, now);
    case "rotation":
      return verifyRotationProof(
        c,
        previous.publicKey,
        key,
        {
          current: proofFor(vectors.rotation, previous),
          candidate: proof,
        },
        now,
      );
  }
}

const otherId = "1890f0a0-0000-4000-8000-000000000009";
const otherValue = {
  version: 2,
  algorithm: "Ed448",
  audience: "other",
  purpose: "unknown",
  organizationId: otherId,
  ownerUserId: otherId,
  clientId: "other",
  origin: "https://other.example",
  enrollmentId: otherId,
  deviceId: otherId,
  approvalId: otherId,
  generation: 3,
  challengeId: otherId,
  nonce: `${"B".repeat(42)}E`,
  expiresAt: enrollment.expiresAt + 1,
  fingerprint: "b".repeat(64),
  nextGeneration: 3,
  oldFingerprint: "c".repeat(64),
  connectionId: otherId,
  protocolVersion: 2,
  jwtDigest: "d".repeat(64),
};

describe("device proof separation", () => {
  for (const c of Object.values(vectors)) {
    it(`binds every ${c.purpose} field and rejects every other purpose`, () => {
      const proof = proofFor(c);
      expect(accepts(c, proof)).toBe(true);
      for (const field of Object.keys(c)) {
        const replacement = otherValue[field as keyof typeof otherValue];
        expect(replacement !== undefined, field).toBe(true);
        const changed = { ...c, [field]: replacement };
        if (field === "purpose") expect(DeviceProofChallenge.safeParse(changed).success).toBe(false);
        else expect(accepts(changed, proof), field).toBe(false);
      }
      for (const target of Object.values(vectors)) {
        if (target.purpose !== c.purpose) expect(accepts(target, proof), target.purpose).toBe(false);
      }
      const changed = Buffer.from(proof.signature, "base64url");
      changed[0] = changed.readUInt8(0) ^ 1;
      expect(accepts(c, { ...proof, signature: changed.toString("base64url") })).toBe(false);
      expect(accepts(c, proofFor(c, previous))).toBe(false);
    });

    it(`enforces the exclusive ${c.purpose} deadline and exact version`, () => {
      const proof = proofFor(c);
      expect(accepts(c, proof, c.expiresAt - 1)).toBe(true);
      for (const at of [c.expiresAt, c.expiresAt + 1, NaN, Infinity, -1, 0.1])
        expect(accepts(c, proof, at)).toBe(false);
      expect(accepts(c, { ...proof, version: 2 })).toBe(false);
      expect(accepts(c, { ...proof, extra: true })).toBe(false);
    });
  }

  it("accepts a recovery receipt only as a read by the committed key on a fresh handle challenge", () => {
    const c = vectors.recovery;
    const proof = proofFor(c);
    const result = verifyRecoveryProof(c, rfc8032.publicKey, proof, nowMs);
    expect(isVerifiedRecoveryProof(result)).toBe(true);
    expect(JSON.stringify(result) === "{}").toBe(true);
    expect(isVerifiedEnrollmentProof(result)).toBe(false);
    expect(isVerifiedRecoveryProof({ ...result })).toBe(false);
    expect(
      isVerifiedRecoveryProof(
        verifyEnrollmentProof(enrollment, rfc8032.publicKey, proofFor(enrollment), nowMs),
      ),
    ).toBe(false);
    expect(Object.isFrozen(result) && Object.isFrozen(result?.challenge)).toBe(true);
    expect(
      verifyRecoveryProof({ ...c, nonce: otherValue.nonce }, rfc8032.publicKey, proof, nowMs) === null,
    ).toBe(true);
    expect(verifyRecoveryProof(c, previous.publicKey, proof, nowMs) === null).toBe(true);
  });

  it("requires only the candidate on approved loss, and both distinct signers on rotation", () => {
    const loss = vectors.replace_lost_key;
    expect(accepts(loss, proofFor(loss))).toBe(true);
    expect(accepts(loss, proofFor(loss, previous))).toBe(false);
    const c = vectors.rotation;
    const current = proofFor(c, previous);
    const candidate = proofFor(c);
    const check = (proofs: unknown) =>
      verifyRotationProof(c, previous.publicKey, rfc8032.publicKey, proofs, nowMs);
    expect(check({ current, candidate })).toBe(true);
    for (const invalid of [
      { current },
      { candidate },
      { current, candidate, extra: true },
      { current: candidate, candidate: current },
      { current, candidate: current },
      { current: candidate, candidate },
      { current: proofFor(loss, previous), candidate },
    ])
      expect(check(invalid)).toBe(false);
    expect(verifyRotationProof(c, rfc8032.publicKey, rfc8032.publicKey, { current, candidate }, nowMs)).toBe(
      false,
    );
    for (const ch of [c, loss]) {
      expect(DeviceProofChallenge.safeParse({ ...ch, oldFingerprint: ch.fingerprint }).success).toBe(false);
      expect(DeviceProofChallenge.safeParse({ ...ch, nextGeneration: ch.generation + 2 }).success).toBe(
        false,
      );
      expect(DeviceProofChallenge.safeParse({ ...ch, generation: 0 }).success).toBe(false);
    }
  });

  it("ties the socket challenge to the JWT actually presented", () => {
    const c = vectors.socket;
    expect(verifySocketProof(c, rfc8032.publicKey, proofFor(c), Buffer.from(socketJwt) as never, nowMs)).toBe(
      false,
    );
    expect(verifySocketProof(c, rfc8032.publicKey, proofFor(c), `${socketJwt}x`, nowMs)).toBe(false);
  });
});

describe("canonical device proof input", () => {
  it("refuses invalid sizes, aliases, padding, wrong types and unsupported peers", () => {
    const proof = proofFor(enrollment);
    const last = "AQgw".indexOf(proof.signature.slice(-1));
    const alias = proof.signature.slice(0, -1) + "BRhx"[last];
    expect(Buffer.from(alias, "base64url").equals(Buffer.from(proof.signature, "base64url"))).toBe(true);
    for (const signature of [
      null,
      1,
      [],
      "A".repeat(10000),
      alias,
      `${proof.signature}==`,
      proof.signature.slice(1),
    ]) {
      expect(DeviceProof.safeParse({ ...proof, signature }).success).toBe(false);
      expect(accepts(enrollment, { ...proof, signature })).toBe(false);
    }
    for (const key of [`${"A".repeat(42)}F`, "a".repeat(20000), `${rfc8032.publicKey}=`, [], null]) {
      expect(DevicePublicKey.safeParse(key).success).toBe(false);
      expect(deviceKeyFingerprint(key) === null).toBe(true);
    }
    for (const change of [
      { nonce: `${"A".repeat(42)}F` },
      { nonce: "a".repeat(20000) },
      { nonce: 1 },
      { clientId: "a".repeat(129) },
      { clientId: "foo\nbar" },
      { clientId: "" },
      { expiresAt: "2100000000000" },
      { expiresAt: 1.5 },
      { expiresAt: 0 },
      { fingerprint: enrollment.fingerprint.toUpperCase() },
      { organizationId: otherId.toUpperCase() },
      { extra: true },
      { version: 2 },
      { algorithm: "ES256" },
      { purpose: "legacy" },
    ]) {
      const value = { ...enrollment, ...change };
      expect(DeviceProofChallenge.safeParse(value).success).toBe(false);
      expect(() => deviceProofBytes(value as DeviceProofChallenge)).toThrow("Invalid device challenge");
    }
  });

  it("requires a canonical server origin, allowing HTTP only on local test hosts", () => {
    for (const origin of [
      "https://workspace.example:9443",
      "http://127.0.0.1:1234",
      "http://[::1]",
      "http://localhost",
    ])
      expect(DeviceProofChallenge.safeParse({ ...enrollment, origin }).success).toBe(true);
    for (const origin of [
      "http://workspace.example",
      "http://localhost.example",
      "https://workspace.example/",
      "https://workspace.example:443",
      "https://user@workspace.example",
      "https://workspace.example?x",
      "https://WORKSPACE.EXAMPLE",
      "https://workspace.example#x",
      "file:///home",
      "null",
      `https://${"a".repeat(2048)}`,
    ])
      expect(DeviceProofChallenge.safeParse({ ...enrollment, origin }).success).toBe(false);
  });

  it("rejects torsion points and non-canonical coordinates before admitting a public key", () => {
    expect(deviceKeyFingerprint(rfc8032.publicKey) === enrollment.fingerprint).toBe(true);
    const p = (1n << 255n) - 19n;
    for (const y of [
      0n,
      1n,
      p - 1n,
      p,
      p + 1n,
      55188659117513257062467267217118295137698188065244968500265048394206261417927n,
      2707385501144840649318225287225658788936804267575313519463743609750303402022n,
    ]) {
      for (const sign of [0n, 1n << 255n]) {
        const raw = Buffer.from((y | sign).toString(16).padStart(64, "0"), "hex").reverse();
        expect(deviceKeyFingerprint(raw.toString("base64url")) === null).toBe(true);
      }
    }
  });

  it("does not expose a rejected signature, nonce or exception", () => {
    const hostile = {
      get version() {
        throw new Error(enrollment.nonce);
      },
    };
    expect(verifyEnrollmentProof(enrollment, rfc8032.publicKey, hostile, nowMs) === null).toBe(true);
  });
});
