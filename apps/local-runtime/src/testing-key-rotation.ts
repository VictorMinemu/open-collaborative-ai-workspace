// A disposable, in-memory workspace peer. Tests use real signatures and the
// shared wire schemas. No network, persistent secrets or runtime dependency.
import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
  verify,
} from "node:crypto";
import {
  DEVICE_TOKEN_AUDIENCE,
  DeviceExchangeChallenge,
  type DeviceGrantRecoveryRequest,
  type DeviceProofChallenge,
  DeviceRecoveryChallenge,
  DeviceRotationChallenge,
  DeviceRotationProof,
  deviceProofBytes,
} from "@ocw/contracts";

const fingerprint = (x: string) => createHash("sha256").update(Buffer.from(x, "base64url")).digest("hex");
const segment = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

export function rotationPeer(serverUrl: string, initial: DeviceGrantRecoveryRequest, now = Date.now) {
  let active = { ...initial };
  const issuer = generateKeyPairSync("ed25519");
  const origin = new URL(serverUrl).origin;
  const prefix = `${serverUrl.replace(/\/$/, "")}/api/v1/devices`;
  let token = "";
  let candidate = "";
  let challenge: DeviceProofChallenge | undefined;
  const calls: string[] = [];
  const control = {
    offline: false,
    drop: false,
    expired: false,
    refuse: false,
    wrongGrant: false,
    wrongGeneration: false,
    wrongOwner: false,
    wrongOrigin: false,
    wrongDevice: false,
    wrongOrganization: false,
    lockedAfterChallenge: () => {},
  };
  const nonce = () => ({
    origin,
    challengeId: randomUUID(),
    expiresAt: now() + 30_000,
    nonce: randomBytes(32).toString("base64url"),
    version: 1 as const,
    algorithm: "Ed25519" as const,
    audience: "ocw-device" as const,
  });
  const fail = () => Response.json({ error: "invalid_grant" }, { status: 400 });
  const fetchFn: typeof fetch = async (url, init) => {
    if (
      !String(url).startsWith(`${prefix}/`) ||
      init?.redirect !== "error" ||
      init.credentials !== "omit" ||
      init.method !== "POST" ||
      init.cache !== "no-store"
    )
      throw new Error("Invalid synthetic transport");
    const path = String(url).slice(prefix.length);
    calls.push(path);
    const auth = new Headers(init.headers).get("authorization");
    const body = JSON.parse(String(init.body));
    if (auth !== (path.startsWith("/rotate") && token ? `Bearer ${token}` : null)) return fail();
    const { approvalId, ...current } = active;
    const binding = () =>
      Response.json({
        deviceId: active.deviceId,
        organizationId: active.organizationId,
        generation: active.generation,
        recoveryId: control.wrongGrant ? randomUUID() : approvalId,
      });
    if (path === "/challenge") {
      if (Object.entries(current).some(([key, value]) => body[key] !== value)) return fail();
      challenge = DeviceExchangeChallenge.parse({ ...current, ...nonce(), purpose: "exchange" });
      return Response.json(challenge);
    }
    if (path === "/rotate/challenge") {
      candidate = body.publicKey;
      challenge = DeviceRotationChallenge.parse({
        ...current,
        ...nonce(),
        purpose: "rotation",
        fingerprint: fingerprint(candidate),
        oldFingerprint: active.fingerprint,
        nextGeneration: active.generation + 1,
      });
      control.lockedAfterChallenge();
      return Response.json({
        ...challenge,
        ...(control.expired ? { expiresAt: now() } : {}),
        ...(control.wrongOwner ? { ownerUserId: randomUUID() } : {}),
        ...(control.wrongOrigin ? { origin: "https://different.example.test" } : {}),
        ...(control.wrongDevice ? { deviceId: randomUUID() } : {}),
        ...(control.wrongOrganization ? { organizationId: randomUUID() } : {}),
      });
    }
    if (path === "/pairings/recover/challenge") {
      if (control.offline) throw new Error("Unavailable synthetic peer");
      challenge = DeviceRecoveryChallenge.parse({ ...body, ...nonce(), purpose: "recovery" });
      return Response.json(challenge);
    }
    const pending = challenge;
    challenge = undefined;
    if (!pending || pending.challengeId !== body.challengeId) return fail();
    const valid = (key: string, signature: string) =>
      verify(
        null,
        deviceProofBytes(pending),
        createPublicKey({ format: "jwk", key: { kty: "OKP", crv: "Ed25519", x: key } }),
        Buffer.from(signature, "base64url"),
      );
    if (path === "/token" && pending.purpose === "exchange") {
      if (fingerprint(body.publicKey) !== active.fingerprint || !valid(body.publicKey, body.proof.signature))
        return fail();
      currentKey = body.publicKey;
      const iat = Math.floor(now() / 1000),
        exp = iat + 600;
      const claims = {
        sub: active.deviceId,
        org: active.organizationId,
        typ: "device",
        iat,
        exp,
        iss: origin,
        aud: DEVICE_TOKEN_AUDIENCE,
        keyId: active.fingerprint,
        generation: active.generation + (control.wrongGeneration && active.generation > 1 ? 1 : 0),
      };
      const data = `${segment({ alg: "EdDSA" })}.${segment(claims)}`;
      token = `${data}.${sign(null, Buffer.from(data), issuer.privateKey).toString("base64url")}`;
      return Response.json({ token, expiresAt: new Date(exp * 1000).toISOString() });
    }
    if (path === "/rotate" && pending.purpose === "rotation") {
      const proof = DeviceRotationProof.parse(body.proof);
      if (
        !valid(currentKey, proof.current.signature) ||
        !valid(candidate, proof.candidate.signature) ||
        control.refuse
      )
        return fail();
      active = { ...active, generation: pending.nextGeneration, fingerprint: pending.fingerprint };
      token = "";
      if (control.drop) throw new Error("Lost synthetic reply");
      return binding();
    }
    if (
      path === "/pairings/recover" &&
      pending.purpose === "recovery" &&
      pending.approvalId === approvalId &&
      pending.generation === active.generation &&
      pending.fingerprint === active.fingerprint &&
      fingerprint(body.publicKey) === active.fingerprint &&
      valid(body.publicKey, body.proof.signature)
    )
      return binding();
    return fail();
  };
  let currentKey = "";
  return { fetchFn, calls, control, active: () => ({ ...active }) };
}
