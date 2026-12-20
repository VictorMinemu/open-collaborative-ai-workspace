// Only the OS boundary is synthetic. All storage, enrollment and signature checks run locally.
import { createHash, createPublicKey, randomBytes, randomUUID, verify } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import {
  DEVICE_LINK_PROTOCOL_VERSION,
  DeviceGrantCompletion,
  type DeviceGrantRecoveryRequest,
  DeviceGrantStartRequest,
  type DeviceSocketChallenge,
  deviceProofBytes,
} from "@ocw/contracts";
import { afterEach, expect, it } from "vitest";
import {
  provisionServiceControl,
  registerServiceControlProvider,
  rotateServiceControl,
  serviceControlAuthority,
} from "../control-secret.js";
import {
  exchangeDeviceKey,
  type ServiceKeyContext,
  type ServiceKeyState,
  serviceDeviceKeys,
} from "../device-key-store.js";
import { pairByDeviceCode, rotateDeviceKey } from "../pair.js";
import { reserveInstallation } from "../singleton.js";
import { rotationPeer } from "../testing-key-rotation.js";
import {
  createLinuxDeviceProvider,
  type LinuxDeviceCustody,
  type LinuxDeviceOperation,
  provisionLinuxDeviceStore,
} from "./linux-device-provider.js";

const origin = "https://workspace.example";
const random = () => randomBytes(32).toString("base64url");
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ocw-protected-")));
  roots.push(root);
  const home = join(root, "home");
  const stateDir = join(root, "private");
  for (const dir of [home, stateDir]) mkdirSync(dir, { mode: 0o700 });
  const context: ServiceKeyContext = {
    origin,
    manager: "systemd-system",
    uid: userInfo().uid,
    account: userInfo().username,
    reference: randomUUID(),
    clientId: "ocw-runtime",
  };
  const flags = { locked: false, bootstrap: true, lease: false, lost: "", deny: "", interrupt: false };
  const wrappingKey = randomBytes(32);
  let busy = false;
  const custody: LinuxDeviceCustody = {
    context,
    home,
    stateDir,
    installationId: randomUUID(),
    credential: () => Buffer.from(wrappingKey),
    exclusive<T>(work: () => T) {
      if (busy) throw new Error("synthetic lock collision");
      busy = true;
      try {
        const value = work();
        if (flags.interrupt) throw new Error("private lock diagnostic");
        return value;
      } finally {
        busy = false;
      }
    },
    check(op: LinuxDeviceOperation) {
      if (!busy || flags.locked) throw new Error("private custody diagnostic");
      if (op === "bootstrap") return flags.bootstrap;
      if (op === "replaceControl") return flags.lease;
      return op !== flags.deny;
    },
    confirmedLoss: (fingerprint) => fingerprint === flags.lost,
  };
  const open = (override: Partial<LinuxDeviceCustody> = {}) =>
    createLinuxDeviceProvider({ ...custody, ...override });
  const authority = () => {
    const provider = open();
    return { context, provider, keyStatus: provider.keyStatus };
  };
  function provision() {
    provisionLinuxDeviceStore(custody);
    flags.bootstrap = false;
  }
  const state = () => open().read(context) as Promise<ServiceKeyState>;
  const keys = () => serviceDeviceKeys(context, open());
  return { home, stateDir, custody, flags, open, provision, context, authority, keys, state, wrappingKey };
}

function grant() {
  const organizationId = randomUUID(),
    ownerUserId = randomUUID(),
    approvalId = randomUUID(),
    deviceId = randomUUID();
  const nonce = random(),
    challengeId = randomUUID(),
    code = random(),
    access = `ocwb_${random()}`;
  let publicKey = "",
    verified = false;
  const expected = (): DeviceGrantRecoveryRequest => ({
    organizationId,
    ownerUserId,
    approvalId,
    deviceId,
    clientId: "ocw-runtime",
    generation: 1,
    fingerprint: createHash("sha256").update(Buffer.from(publicKey, "base64url")).digest("hex"),
  });
  const challenge = () => {
    const { deviceId: _device, ...identity } = expected();
    return {
      ...identity,
      version: 1 as const,
      algorithm: "Ed25519" as const,
      audience: "ocw-device" as const,
      origin,
      nonce,
      challengeId,
      purpose: "new" as const,
      generation: 1 as const,
      enrollmentId: approvalId,
      expiresAt,
    };
  };
  const expiresAt = Date.now() + 60_000;
  const fetchFn: typeof fetch = async (url, init) => {
    const body = String(init?.body);
    switch (new URL(String(url)).pathname) {
      case "/api/v1/devices/pairings":
        publicKey = DeviceGrantStartRequest.parse(Object.fromEntries(new URLSearchParams(body))).public_key;
        return Response.json({
          device_code: code,
          user_code: "ABCD-EFGH",
          verification_uri: `${origin}/settings/devices?add=server`,
          expires_in: 600,
          interval: 5,
        });
      case "/api/v1/devices/pairings/token":
        return Response.json({
          access_token: access,
          token_type: "Bearer",
          expires_in: 60,
          device_id: deviceId,
          challenge: challenge(),
        });
      case "/api/v1/devices/pairings/complete": {
        const request = DeviceGrantCompletion.parse(JSON.parse(body));
        const key = createPublicKey({ format: "jwk", key: { kty: "OKP", crv: "Ed25519", x: publicKey } });
        verified =
          request.challengeId === challengeId &&
          verify(null, deviceProofBytes(challenge()), key, Buffer.from(request.proof.signature, "base64url"));
        break;
      }
    }
    // Both the completion response and the first recovery call are lost.
    throw new Error("private transport diagnostic");
  };
  return { fetchFn, expected, verified: () => verified, publicKey: () => publicKey, code, access };
}

it("recovers the same candidate after a lost approval reply and verifies an exchange and dual rotation", async () => {
  const f = fixture();
  f.provision();
  const peer = grant();
  const opts = () => ({
    home: f.home,
    serverUrl: origin,
    name: "synthetic",
    authority: f.authority(),
    sleep: async () => {},
    out: () => {},
  });
  await expect(pairByDeviceCode({ ...opts(), fetchFn: peer.fetchFn })).rejects.toThrow("Could not recover");
  expect(peer.verified()).toBe(true);
  expect((await f.keys().pending()).signer.publicKey === peer.publicKey()).toBe(true);
  await expect(f.keys().serviceCredential()).rejects.toThrow("Protected device key unavailable");
  const server = rotationPeer(origin, peer.expected());
  const installed = await pairByDeviceCode({ ...opts(), fetchFn: server.fetchFn });
  expect(installed.deviceKeyRef === f.context.reference).toBe(true);
  expect(server.calls).toEqual(["/pairings/recover/challenge", "/pairings/recover"]);
  const prior = await f.keys().active();
  expect(prior.signer.publicKey === peer.publicKey()).toBe(true);
  const credential = await exchangeDeviceKey(installed, f.keys(), new AbortController().signal, {
    fetchFn: server.fetchFn,
  });
  expect(credential.deviceId === peer.expected().deviceId).toBe(true);
  const { approvalId: _approval, ...identity } = peer.expected();
  const socket: DeviceSocketChallenge = {
    ...identity,
    origin,
    version: 1,
    algorithm: "Ed25519",
    audience: "ocw-device",
    nonce: random(),
    challengeId: randomUUID(),
    expiresAt: Date.now() + 30_000,
    purpose: "socket",
    protocolVersion: DEVICE_LINK_PROTOCOL_VERSION,
    connectionId: randomUUID(),
    jwtDigest: createHash("sha256").update(credential.token).digest("hex"),
  };
  expect(() => prior.signer.signSocket(socket, random())).toThrow();
  const publicKey = createPublicKey({
    format: "jwk",
    key: { kty: "OKP", crv: "Ed25519", x: peer.publicKey() },
  });
  expect(
    verify(
      null,
      deviceProofBytes(socket),
      publicKey,
      Buffer.from(credential.sign(socket).signature, "base64url"),
    ),
  ).toBe(true);
  await rotateDeviceKey({ ...opts(), fetchFn: server.fetchFn });
  expect(() => credential.sign(socket)).toThrow();
  expect((await f.keys().active()).recovery.generation).toBe(2);
  expect((await f.state()).previous).toBeUndefined();
  const config = readFileSync(join(f.home, "runtime.json"), "utf8");
  for (const value of [
    f.stateDir,
    peer.code,
    peer.access,
    peer.publicKey(),
    f.wrappingKey.toString("hex"),
    credential.token,
  ]) {
    expect(config.includes(value)).toBe(false);
  }
});

function enrollment(fingerprint: string) {
  const receipt = { ...grant().expected(), fingerprint };
  const { deviceId: _device, ...identity } = receipt;
  const header = {
    origin,
    version: 1 as const,
    algorithm: "Ed25519" as const,
    audience: "ocw-device" as const,
    nonce: random(),
    challengeId: randomUUID(),
    expiresAt: Date.now() + 60_000,
  };
  const challenge = {
    ...header,
    ...identity,
    purpose: "new" as const,
    generation: 1 as const,
    enrollmentId: identity.approvalId,
  };
  const { approvalId, ...active } = receipt;
  const exchange = { ...header, ...active, purpose: "exchange" as const };
  const binding = {
    generation: 1,
    recoveryId: approvalId,
    deviceId: receipt.deviceId,
    organizationId: receipt.organizationId,
  };
  return { receipt, challenge, exchange, binding };
}

it("allows one writer and confines proofs to the current approval, slot, role and trusted clock", async () => {
  const f = fixture();
  f.provision();
  const results = await Promise.allSettled([f.keys().prepare(), f.keys().prepare()]);
  expect(results.filter((r) => r.status === "fulfilled").length).toBe(1);
  const state = await f.state();
  const prepared = await f.keys().pending();
  const { receipt, challenge, exchange, binding } = enrollment(prepared.signer.fingerprint);
  expect(() => prepared.signer.signEnrollment(challenge)).toThrow();
  await f.keys().remember(receipt);
  expect(await f.open().replace(f.context, state.revision, { ...state, revision: randomUUID() })).toBe(false);
  expect(() => prepared.signer.signEnrollment(challenge)).toThrow();
  const pending = await f.keys().pending();
  expect(() => pending.signer.signExchange(exchange)).toThrow();
  await expect(f.keys().promote(binding)).rejects.toThrow("Protected device key unavailable");
  for (const item of [
    { ...challenge, organizationId: randomUUID() },
    { ...challenge, ownerUserId: randomUUID() },
    { ...challenge, enrollmentId: randomUUID() },
    { ...challenge, approvalId: randomUUID() },
    { ...challenge, expiresAt: Date.now() - 1 },
  ])
    expect(() => pending.signer.signEnrollment(item, 1)).toThrow();
  expect(Boolean(pending.signer.signEnrollment(challenge).signature)).toBe(true);
  await f.keys().releaseExpired(receipt);
  expect(() => pending.signer.signEnrollment(challenge)).toThrow();
  expect((await f.keys().pending()).recovery).toBeUndefined();
  await f.keys().remember(receipt);
  (await f.keys().pending()).signer.signEnrollment(challenge);
  const promotion = await Promise.allSettled([f.keys().promote(binding), f.keys().promote(binding)]);
  expect(promotion.filter((r) => r.status === "fulfilled").length).toBe(1);
  await f.keys().promote(binding);
  const { active } = await f.state();
  const p = f.open();
  const signer = await p.open(f.context, active!.id, active!.fingerprint);
  expect(() => signer.signEnrollment(challenge)).toThrow();
  expect(Boolean(signer.signExchange(exchange).signature)).toBe(true);
  for (const item of [
    { ...exchange, deviceId: randomUUID() },
    { ...exchange, generation: 2 },
    { ...exchange, organizationId: randomUUID() },
    { ...exchange, ownerUserId: randomUUID() },
  ])
    expect(() => signer.signExchange(item)).toThrow();
  for (const deny of ["signExchange", "authorize"]) {
    f.flags.deny = deny;
    expect(() => signer.signExchange(exchange)).toThrow("Protected device key unavailable");
  }
  f.flags.deny = "";
  let valid = true;
  const ending = f.open({
    check(operation) {
      const current = valid;
      if (operation === "signExchange") valid = false;
      return current && f.custody.check(operation);
    },
  });
  const held = await ending.open(f.context, active!.id, active!.fingerprint);
  expect(() => held.signExchange(exchange)).toThrow("Protected device key unavailable");
  f.flags.locked = true;
  expect(await p.keyStatus()).toBe("locked");
  expect(() => signer.signExchange(exchange)).toThrow();
  f.flags.locked = false;
  f.flags.lost = receipt.fingerprint;
  expect(await p.keyStatus()).toBe("lost");
  expect(() => signer.signExchange(exchange)).toThrow();
  expect(p.authorize(f.context, active!.id, active!.fingerprint)).toBe(false);
  const replacement = await f.keys().prepare(2);
  const next = { ...receipt, generation: 2, fingerprint: replacement.fingerprint, approvalId: randomUUID() };
  await f.keys().remember(next);
  const lost = {
    ...exchange,
    purpose: "replace_lost_key" as const,
    nextGeneration: 2,
    oldFingerprint: receipt.fingerprint,
    fingerprint: next.fingerprint,
    approvalId: next.approvalId,
  };
  const replace = (await f.keys().pending()).signer;
  f.flags.lost = "";
  expect(() => replace.signEnrollment(lost)).toThrow();
  f.flags.lost = receipt.fingerprint;
  expect(Boolean(replace.signEnrollment(lost).signature)).toBe(true);
});

it("refuses missing or corrupt records, another deployment and a replaced home without writing a fresh key", async () => {
  const f = fixture();
  const status = async (override?: Partial<LinuxDeviceCustody>) => f.open(override).keyStatus();
  expect(await status()).toBe("locked");
  f.flags.bootstrap = false;
  expect(() => provisionLinuxDeviceStore(f.custody)).toThrow();
  f.flags.bootstrap = true;
  f.provision();
  await f.keys().prepare();
  f.flags.bootstrap = true;
  expect(() => provisionLinuxDeviceStore(f.custody)).toThrow();
  for (const context of [
    { ...f.context, reference: randomUUID() },
    { ...f.context, origin: "https://different.example" },
    { ...f.context, uid: f.context.uid + 1 },
    { ...f.context, account: "root" },
    { ...f.context, manager: "systemd-user" as const },
  ])
    expect(await status({ context })).toBe("locked");
  expect(await status({ installationId: randomUUID() })).toBe("locked");
  expect(await status({ credential: () => randomBytes(32) })).toBe("locked");
  const [name] = readdirSync(f.stateDir);
  const path = join(f.stateDir, name!);
  const bytes = readFileSync(path);
  const pending = await f.keys().pending();
  expect(bytes.includes(pending.signer.fingerprint)).toBe(false);
  expect(bytes.includes(f.wrappingKey)).toBe(false);
  writeFileSync(path, Buffer.from("invalid"));
  expect(await status()).toBe("locked");
  await expect(f.keys().prepare()).rejects.toThrow("Protected device key unavailable");
  expect(readFileSync(path).equals(Buffer.from("invalid"))).toBe(true);
  rmSync(path);
  expect(await status()).toBe("locked");
  await expect(f.keys().prepare()).rejects.toThrow();
  expect(readdirSync(f.stateDir)).toEqual([]);
  writeFileSync(path, bytes, { mode: 0o600 });
  expect(await status()).toBe("present");
  renameSync(f.home, `${f.home}-previous`);
  mkdirSync(f.home, { mode: 0o700 });
  expect(await status()).toBe("locked");
});

it("reopens a committed promotion after interruption and retires the exact old slot", async () => {
  const f = fixture();
  f.provision();
  const { receipt, challenge, binding, exchange } = enrollment((await f.keys().prepare()).fingerprint);
  await f.keys().remember(receipt);
  (await f.keys().pending()).signer.signEnrollment(challenge);
  const state = await f.state();
  const next = {
    ...state,
    revision: randomUUID(),
    active: { ...state.pending!, recovery: receipt },
    pending: undefined,
  };
  f.flags.interrupt = true;
  await expect(f.open().replace(f.context, state.revision, next)).rejects.toThrow(
    "Protected device key unavailable",
  );
  f.flags.interrupt = false;
  expect((await f.state()).revision === next.revision).toBe(true);
  await f.keys().promote(binding);
  const { signer } = await f.keys().active();
  const candidate = await f.keys().prepare(2);
  const rotated = { ...receipt, generation: 2, fingerprint: candidate.fingerprint };
  await f.keys().remember(rotated);
  const rotation = {
    ...exchange,
    purpose: "rotation" as const,
    nextGeneration: 2,
    oldFingerprint: signer.fingerprint,
    fingerprint: candidate.fingerprint,
  };
  const current = (await f.keys().active()).signer;
  const pending = (await f.keys().pending()).signer;
  expect(() => current.signRotation(rotation, "candidate")).toThrow();
  expect(() => pending.signRotation(rotation, "current")).toThrow();
  current.signRotation(rotation, "current");
  pending.signRotation(rotation, "candidate");
  const updated = { ...binding, generation: 2 };
  await f.keys().promote(updated);
  expect(() => current.signExchange(exchange)).toThrow();
  const { previous } = await f.state();
  expect(previous?.fingerprint === signer.fingerprint).toBe(true);
  expect(f.open().authorize(f.context, previous!.id, previous!.fingerprint)).toBe(false);
  await expect(f.open().open(f.context, previous!.id, previous!.fingerprint)).rejects.toThrow();
  await f.keys().retire(updated);
  expect((await f.state()).previous).toBeUndefined();
});

it("provisions and rotates management under lease independently of the signing slot", async () => {
  const f = fixture();
  f.provision();
  registerServiceControlProvider(async (home) => (home === f.home ? f.open() : null));
  const lease = await reserveInstallation(f.home);
  try {
    await expect(serviceControlAuthority(f.home)).rejects.toThrow();
    await expect(provisionServiceControl(lease)).rejects.toThrow();
    f.flags.lease = true;
    const first = await provisionServiceControl(lease);
    const initial = first.control();
    expect(initial?.generation).toBe(1);
    expect(await f.open().read(f.context)).toBeNull();
    const pending = await f.keys().prepare();
    const client = await serviceControlAuthority(f.home);
    expect(client.control()?.token === initial?.token).toBe(true);
    const path = join(f.stateDir, readdirSync(f.stateDir)[0]!);
    const before = JSON.parse(readFileSync(path, "utf8"));
    const rotated = await rotateServiceControl(lease);
    expect(rotated.control()?.generation).toBe(2);
    expect(rotated.control()?.token === initial?.token).toBe(false);
    expect(client.control()).toBeNull();
    expect(first.control()).toBeNull();
    expect((await f.keys().pending()).signer.fingerprint === pending.fingerprint).toBe(true);
    for (const file of readdirSync(f.stateDir))
      expect(readFileSync(join(f.stateDir, file)).includes(rotated.control()!.token)).toBe(false);
    const latest = readFileSync(path);
    const image = JSON.parse(latest.toString("utf8"));
    for (const control of [before.control, image.device]) {
      writeFileSync(path, JSON.stringify({ ...image, control }));
      expect(rotated.control()).toBeNull();
      await expect(provisionServiceControl(lease)).rejects.toThrow("Protected runtime control unavailable");
      expect(await f.open().keyStatus()).toBe("locked");
    }
    writeFileSync(path, latest);
    expect(rotated.control()?.generation).toBe(2);
    f.flags.locked = true;
    expect(rotated.control()).toBeNull();
    await expect(serviceControlAuthority(f.home)).rejects.toThrow();
  } finally {
    await lease.close();
  }
});
