import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
  randomUUID,
  sign,
  verify,
} from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isDeepStrictEqual } from "node:util";
import {
  DEVICE_TOKEN_AUDIENCE,
  DeviceExchangeChallenge,
  DeviceGrantRecoveryCompletion,
  DeviceSocketChallenge,
  deviceProofBytes,
  SocketProofFrame,
} from "@ocw/contracts";
import type { WebSocket } from "ws";
import {
  type ProtectedDeviceProvider,
  protectedSignerSlots,
  type ServiceKeyState,
  serviceDeviceKeys,
} from "./device-key-store.js";

/** In-memory supervisor for local service fixtures, including tests with the real pairing API. */
type FixtureAccount = { account: string; uid: number; accountFile?: boolean };

export function testDeviceSupervisor(origin: string, desktopKey?: KeyObject, profile?: FixtureAccount) {
  const context = {
    origin,
    clientId: desktopKey ? "ocw-desktop" : "ocw-runtime",
    reference: randomUUID(),
    manager: "none" as const,
    account: profile?.account ?? "fixture",
    uid: profile?.uid ?? 1234,
  };
  const slot = new Map<string, KeyObject>();
  let record: ServiceKeyState | null = null;
  const counts = { challenges: 0, tokens: 0, proofs: 0, failures: 0 };
  const control = {
    locked: false,
    substitute: "" as "" | "exchange" | "socket" | "token" | "expired",
    beforeToken: undefined as Promise<void> | undefined,
    /** The device was removed: its challenge still answers, its proof gets the uniform 401. */
    removed: false,
  };
  const provider: ProtectedDeviceProvider = {
    ...protectedSignerSlots((_scope, id) => ({
      async save(key) {
        slot.set(id, key);
      },
      async load() {
        const key = slot.get(id);
        if (!key || control.locked) throw new Error("No test key");
        return key;
      },
    })),
    authorize: (_scope, id) => !control.locked && slot.has(id),
    async attest() {
      return {
        manager: context.manager,
        account: context.account,
        uid: context.uid,
        ...(profile?.accountFile
          ? { kind: "account-file", isolation: "same-account" }
          : { kind: "restricted-signer", isolation: "restricted-helper" }),
      };
    },
    async read() {
      return structuredClone(record);
    },
    async replace(_scope, revision, next) {
      if ((record?.revision ?? null) !== revision) return false;
      record = structuredClone(next);
      return true;
    },
  };
  return { context, provider, control, counts };
}

/** A disposable supervisor, separate token issuer and server-side proof verifier for loopback tests. */
export async function signedDeviceFixture(
  origin: string,
  deviceId = randomUUID(),
  organizationId = randomUUID(),
  desktopKey?: KeyObject,
  profile?: FixtureAccount,
) {
  const { context, provider, control, counts } = testDeviceSupervisor(origin, desktopKey, profile);
  const keys = serviceDeviceKeys(context, provider);
  const signer = desktopKey
    ? (() => {
        const publicKey = createPublicKey(desktopKey).export({ format: "jwk" }).x!;
        return {
          publicKey,
          fingerprint: createHash("sha256").update(Buffer.from(publicKey, "base64url")).digest("hex"),
        };
      })()
    : await keys.prepare();
  const binding = {
    deviceId,
    organizationId,
    generation: 1,
    ownerUserId: randomUUID(),
    clientId: context.clientId,
    fingerprint: signer.fingerprint,
  };
  const approvalId = randomUUID();
  if (!desktopKey) {
    await keys.remember({ ...binding, approvalId });
    await keys.promote({ deviceId, organizationId, generation: 1, recoveryId: approvalId });
  }
  const publicKey = createPublicKey({
    format: "jwk",
    key: { kty: "OKP", crv: "Ed25519", x: signer.publicKey },
  });
  const issuer = generateKeyPairSync("ed25519");
  const request = () => ({
    ...binding,
    origin,
    version: 1 as const,
    algorithm: "Ed25519" as const,
    audience: "ocw-device" as const,
    nonce: randomBytes(32).toString("base64url"),
    challengeId: randomUUID(),
  });
  const exchanges = new Map<string, DeviceExchangeChallenge>();
  const validTokens = new Map<string, number>();
  const knownBearer = (value?: string) => !!value && (validTokens.get(value) ?? 0) > Date.now();
  const issued: string[] = [];
  const issue = () => {
    const iat = Math.floor(Date.now() / 1000),
      exp = iat + 600;
    const segment = (input: unknown) => Buffer.from(JSON.stringify(input)).toString("base64url");
    const claims = {
      sub: deviceId,
      org: organizationId,
      iat,
      exp,
      aud: DEVICE_TOKEN_AUDIENCE,
      typ: "device",
      iss: origin,
      keyId: binding.fingerprint,
      generation: control.substitute === "token" ? 2 : 1,
    };
    const signingInput = `${segment({ alg: "EdDSA", kid: randomUUID() })}.${segment(claims)}`;
    const token = `${signingInput}.${sign(null, Buffer.from(signingInput), issuer.privateKey).toString("base64url")}`;
    issued.push(token);
    validTokens.set(`Bearer ${token}`, exp * 1000);
    return { token, expiresAt: new Date(exp * 1000).toISOString() };
  };
  async function exchange(req: IncomingMessage, res: ServerResponse, path: string) {
    const reject = () => {
      counts.failures++;
      res.writeHead(401).end();
    };
    try {
      if (
        req.method !== "POST" ||
        req.headers.authorization ||
        req.headers["content-type"] !== "application/json"
      )
        return reject();
      let raw = "";
      for await (const bytes of req) raw += bytes;
      const body: unknown = JSON.parse(raw);
      if (path === "/api/v1/devices/challenge") {
        if (!isDeepStrictEqual(body, binding)) return reject();
        counts.challenges++;
        const challenge = DeviceExchangeChallenge.parse({
          ...request(),
          purpose: "exchange",
          expiresAt: Date.now() + 60_000,
        });
        exchanges.set(challenge.challengeId, challenge);
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(
            JSON.stringify(
              control.substitute === "exchange" ? { ...challenge, ownerUserId: randomUUID() } : challenge,
            ),
          );
        return;
      }
      const parsed = DeviceGrantRecoveryCompletion.safeParse(body);
      if (path !== "/api/v1/devices/token" || !parsed.success) return reject();
      const { challengeId, publicKey: key, proof } = parsed.data;
      const challenge = exchanges.get(challengeId);
      exchanges.delete(challengeId);
      if (
        !challenge ||
        control.removed ||
        Date.now() >= challenge.expiresAt ||
        key !== signer.publicKey ||
        !verify(null, deviceProofBytes(challenge), publicKey, Buffer.from(proof.signature, "base64url"))
      )
        return reject();
      counts.tokens++;
      await control.beforeToken;
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(issue()));
    } catch {
      reject();
    }
  }
  function prove(ws: WebSocket, req: IncomingMessage) {
    const bearer = req.headers.authorization;
    if (!bearer || !knownBearer(bearer)) {
      counts.failures++;
      ws.close(4403);
      return () => false;
    }
    const challenge = DeviceSocketChallenge.parse({
      ...request(),
      purpose: "socket",
      expiresAt: Date.now() + (control.substitute === "expired" ? -1 : 10_000),
      connectionId: randomUUID(),
      protocolVersion: 1,
      jwtDigest: createHash("sha256").update(bearer.slice(7)).digest("hex"),
    });
    ws.send(
      JSON.stringify({
        type: "socket.challenge",
        challenge: control.substitute === "socket" ? { ...challenge, deviceId: randomUUID() } : challenge,
      }),
    );
    let done = false;
    return (value: unknown) => {
      if (done) return true;
      const frame = SocketProofFrame.safeParse(value);
      if (
        !frame.success ||
        frame.data.challengeId !== challenge.challengeId ||
        Date.now() >= challenge.expiresAt ||
        !verify(
          null,
          deviceProofBytes(challenge),
          publicKey,
          Buffer.from(frame.data.proof.signature, "base64url"),
        )
      ) {
        counts.failures++;
        ws.close(4403);
        return false;
      }
      done = true;
      counts.proofs++;
      return false;
    };
  }
  return {
    counts,
    control,
    exchange,
    prove,
    knownBearer,
    issued,
    async credential() {
      const { signer: current } = await keys.active();
      const { token, expiresAt } = issue();
      const expiresAtMs = Date.parse(expiresAt);
      return {
        token,
        expiresAtMs,
        refreshAtMs: expiresAtMs - 60_000,
        deviceId,
        organizationId,
        sign: (challenge: DeviceSocketChallenge) => current.signSocket(challenge, token, Date.now()),
      };
    },
    authority: { context, provider },
    binding,
    config: { deviceId, deviceKeyRef: context.reference, serverUrl: origin },
  };
}
