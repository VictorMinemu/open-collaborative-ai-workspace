import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
  sign,
  verify,
} from "node:crypto";
import { type DeviceProof, type DeviceProofChallenge, deviceProofBytes } from "@ocw/protocol";
import { describe, expect, it, vi } from "vitest";
import {
  binding,
  enrollment,
  nowMs,
  previous,
  rfc8032,
  signatureDigest,
  socketJwt,
  vectors,
} from "../../../packages/contracts/src/device-proof-vectors.test-fixture";
import { createDeviceSigner, type DeviceSigner, openDeviceSigner } from "./device-signer";

function fixtureKey({ seedHex }: typeof rfc8032 | typeof previous) {
  return createPrivateKey({
    format: "der",
    type: "pkcs8",
    key: Buffer.from(`302e020100300506032b657004220420${seedHex}`, "hex"),
  });
}
const key = fixtureKey(rfc8032);
const current = fixtureKey(previous);
const open = () => openDeviceSigner({ load: async () => key }, enrollment.fingerprint, binding);

function makeProof(signer: DeviceSigner, c: DeviceProofChallenge, at = nowMs): DeviceProof {
  switch (c.purpose) {
    case "new":
    case "upgrade":
    case "replace_lost_key":
      return signer.signEnrollment(c, at);
    case "recovery":
      return signer.signRecovery(c, at);
    case "exchange":
      return signer.signExchange(c, at);
    case "socket":
      return signer.signSocket(c, socketJwt, at);
    case "rotation":
      return signer.signRotation(c, "candidate", at);
  }
}

describe("protected device identity", () => {
  it("matches both RFC 8032 §7.1 examples and the common signed challenge vector", async () => {
    for (const vector of [rfc8032, previous]) {
      const testKey = fixtureKey(vector);
      const message = Buffer.from(vector.messageHex, "hex");
      expect(sign(null, message, testKey).toString("hex") === vector.signatureHex).toBe(true);
      expect(createPublicKey(testKey).export({ format: "jwk" }).x === vector.publicKey).toBe(true);
    }
    const proof = (await open()).signEnrollment(enrollment, nowMs);
    expect(createHash("sha256").update(Buffer.from(proof.signature, "base64url")).digest("hex")).toBe(
      signatureDigest,
    );
  });

  it("blocks publication until the protected slot commits and returns the same private key", async () => {
    const pending = Promise.withResolvers<void>();
    let saved: KeyObject | undefined;
    let reads = 0;
    let published = false;
    const store = {
      async save(value: KeyObject) {
        saved = value;
        await pending.promise;
      },
      async load() {
        reads++;
        if (!saved) throw new Error("Not committed");
        return saved;
      },
    };
    const creating = createDeviceSigner(store, binding).then((signer) => {
      published = true;
      return signer;
    });
    await Promise.resolve();
    expect(published).toBe(false);
    expect(reads).toBe(0);
    pending.resolve();
    const signer = await creating;
    expect(reads).toBe(1);
    const reopened = await openDeviceSigner(store, signer.fingerprint, binding);
    const challenge = { ...enrollment, fingerprint: signer.fingerprint };
    expect(
      signer.signEnrollment(challenge, nowMs).signature ===
        reopened.signEnrollment(challenge, nowMs).signature,
    ).toBe(true);
    expect(Object.isFrozen(signer)).toBe(true);
    expect(Object.keys(signer).sort()).toEqual([
      "fingerprint",
      "publicKey",
      "signEnrollment",
      "signExchange",
      "signRecovery",
      "signRotation",
      "signSocket",
    ]);
    expect(
      JSON.stringify(signer) ===
        JSON.stringify({ publicKey: signer.publicKey, fingerprint: signer.fingerprint }),
    ).toBe(true);
  });

  it("redacts storage and signing errors, never falling back or logging a canary", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => {}),
    );
    try {
      const canary = [enrollment.nonce, rfc8032.seedHex, rfc8032.signatureHex, "synthetic-store-error"].join(
        "/",
      );
      const fail = async (): Promise<never> => {
        throw new Error(canary);
      };
      const noRead = vi.fn(async () => key);
      const attempts = [
        createDeviceSigner({ save: fail, load: noRead }, binding),
        createDeviceSigner({ save: async () => {}, load: fail }, binding),
        createDeviceSigner({ save: async () => {}, load: async () => current }, binding),
        openDeviceSigner({ load: fail }, enrollment.fingerprint, binding),
        openDeviceSigner({ load: async () => current }, enrollment.fingerprint, binding),
        openDeviceSigner({ load: async () => createPublicKey(key) }, enrollment.fingerprint, binding),
        openDeviceSigner(
          { load: async () => generateKeyPairSync("ed448").privateKey },
          enrollment.fingerprint,
          binding,
        ),
      ];
      for (const outcome of await Promise.allSettled(attempts)) {
        expect(outcome.status).toBe("rejected");
        if (outcome.status === "rejected") {
          expect(String(outcome.reason) === "Error: Device key unavailable").toBe(true);
          expect(outcome.reason.cause === undefined).toBe(true);
        }
      }
      expect(noRead.mock.calls.length).toBe(0);
      const signer = await open();
      const malicious = {
        ...enrollment,
        get nonce(): string {
          throw new Error(canary);
        },
      };
      expect(() => signer.signEnrollment(malicious, nowMs)).toThrow(/^Device proof refused$/);
      for (const spy of spies) expect(spy.mock.calls.length).toBe(0);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});

describe("purpose-bound device signing", () => {
  for (const c of Object.values(vectors)) {
    it(`signs only a live ${c.purpose} challenge on its configured deployment`, async () => {
      const signer = await open();
      const proof = makeProof(signer, c);
      expect(
        verify(null, deviceProofBytes(c), createPublicKey(key), Buffer.from(proof.signature, "base64url")),
      ).toBe(true);
      for (const patch of [
        { origin: "https://other.example" },
        { clientId: "other" },
        { fingerprint: previous.fingerprint },
        { nonce: "?" },
        { version: 2 },
        { algorithm: "none" },
        { extra: 1 },
      ])
        expect(() => makeProof(signer, { ...c, ...patch } as DeviceProofChallenge)).toThrow(
          "Device proof refused",
        );
      for (const at of [c.expiresAt, c.expiresAt + 1, Infinity, NaN, -1])
        expect(() => makeProof(signer, c, at)).toThrow("Device proof refused");
    });
  }

  it("rejects a different method's complete challenge even when the caller bypasses typing", async () => {
    const signer = await open();
    for (const c of Object.values(vectors)) {
      const unexpected = c as never;
      if (!["new", "upgrade", "replace_lost_key"].includes(c.purpose))
        expect(() => signer.signEnrollment(unexpected, nowMs)).toThrow("Device proof refused");
      if (c.purpose !== "exchange")
        expect(() => signer.signExchange(unexpected, nowMs)).toThrow("Device proof refused");
      if (c.purpose !== "recovery")
        expect(() => signer.signRecovery(unexpected, nowMs)).toThrow("Device proof refused");
      if (c.purpose !== "socket")
        expect(() => signer.signSocket(unexpected, socketJwt, nowMs)).toThrow("Device proof refused");
      if (c.purpose !== "rotation")
        expect(() => signer.signRotation(unexpected, "candidate", nowMs)).toThrow("Device proof refused");
    }
    expect(() => signer.signSocket(vectors.socket, `${socketJwt}x`, nowMs)).toThrow("Device proof refused");
    expect(() => signer.signSocket(vectors.socket, Buffer.from(socketJwt) as never, nowMs)).toThrow(
      "Device proof refused",
    );
  });

  it("refuses the wrong role in rotation and never signs loss with the old key", async () => {
    const signer = await open();
    const oldSigner = await openDeviceSigner({ load: async () => current }, previous.fingerprint, binding);
    const c = vectors.rotation;
    const oldProof = oldSigner.signRotation(c, "current", nowMs);
    expect(
      verify(
        null,
        deviceProofBytes(c),
        createPublicKey(current),
        Buffer.from(oldProof.signature, "base64url"),
      ),
    ).toBe(true);
    expect(() => signer.signRotation(c, "current", nowMs)).toThrow("Device proof refused");
    expect(() => oldSigner.signRotation(c, "candidate", nowMs)).toThrow("Device proof refused");
    expect(() => signer.signRotation(c, "other" as never, nowMs)).toThrow("Device proof refused");
    expect(() => oldSigner.signEnrollment(vectors.replace_lost_key, nowMs)).toThrow("Device proof refused");
  });
});
