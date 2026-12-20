import { createHash, createPublicKey, type KeyObject, randomBytes, randomUUID, verify } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEVICE_CODE_GRANT_TYPE,
  type DeviceGrantRecoveryRequest,
  DeviceGrantStartRequest,
  DeviceGrantTokenRequest,
  type DeviceProofChallenge,
  deviceProofBytes,
} from "@ocw/contracts";
import { afterEach, describe, expect, it } from "vitest";
import {
  type ProtectedDeviceProvider,
  protectedSignerSlots,
  type ServiceKeyState,
} from "./device-key-store.js";
import { PairingCancelledError, PairingError, type PairOptions, pairByDeviceCode } from "./pair.js";
import { rotationPeer } from "./testing-key-rotation.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const origin = "https://ocw.example.com";
const web = "https://web.example.com";
const code = "ABCD-EFGH";
const bytes = () => randomBytes(32).toString("base64url");
const answer = (body: unknown, status = 200) => Response.json(body, { status });

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "ocw-pair-"));
  dirs.push(home);
  const config = join(home, "runtime.json");
  const slot = new Map<string, KeyObject>();
  let state: ServiceKeyState | null = null;
  const context = {
    origin,
    clientId: "ocw-runtime",
    manager: "none" as const,
    account: "fixture",
    uid: 1234,
    reference: randomUUID(),
  };
  const control = {
    locked: false,
    failOpen: false,
    lost: false,
    ambiguous: false,
    lostRecovery: false,
    noInterval: false,
    malformed: false,
    denial: false,
    slow: [] as string[],
    failAt: "" as string,
    delay: 5,
    expiry: 600,
    redirect: false,
    swappedRecovery: false,
    interrupted: false,
    unconsumed: false,
    wrongReceipt: false,
    invalidUri: false,
  };
  const provider: ProtectedDeviceProvider = {
    ...protectedSignerSlots((_scope, id) => ({
      async save(key) {
        slot.set(id, key);
      },
      async load() {
        const key = slot.get(id);
        if (!key || control.failOpen || control.locked) throw new Error("secret provider details");
        return key;
      },
    })),
    authorize: (_scope, id) => !control.locked && slot.has(id),
    async attest() {
      if (control.locked) throw new Error("secret provider details");
      return {
        manager: "none",
        account: context.account,
        uid: context.uid,
        kind: "restricted-signer",
        isolation: "restricted-helper",
      };
    },
    async read() {
      return structuredClone(state);
    },
    async replace(_scope, revision, next) {
      if ((state?.revision ?? null) !== revision) return false;
      state = structuredClone(next);
      if (control.interrupted && next.pending?.recovery) throw new Error("Synthetic interruption");
      return true;
    },
  };
  let now = 1_000_000;
  const user = randomUUID(),
    org = randomUUID(),
    device = randomUUID();
  let approval = randomUUID(),
    raw = "",
    fingerprint = "",
    intent = "new",
    pending = "",
    bootstrap = "";
  const seen: string[] = [],
    sleeps: number[] = [],
    output: string[] = [];
  const header = () => ({
    version: 1 as const,
    algorithm: "Ed25519" as const,
    audience: "ocw-device" as const,
    origin,
    ownerUserId: user,
    organizationId: org,
    clientId: context.clientId,
    nonce: bytes(),
    challengeId: randomUUID(),
    expiresAt: now + 60_000,
    fingerprint,
    approvalId: approval,
  });
  let proposed: DeviceProofChallenge | undefined;
  const done = () => ({
    organizationId: org,
    deviceId: device,
    generation: state!.pending?.generation ?? state!.active!.generation,
    recoveryId: approval,
  });
  const secrets = new Set<string>();
  let verified = 0,
    secure = true;
  let reconnect: ReturnType<typeof rotationPeer> | undefined;
  const fetchFn: typeof fetch = async (url, init) => {
    if (
      String(url) === `${origin}/ocw/api/v1/devices/challenge` ||
      String(url) === `${origin}/ocw/api/v1/devices/token`
    ) {
      const target = state?.pending?.recovery;
      if (!target) throw new Error("Missing candidate");
      reconnect ??= rotationPeer(`${origin}/ocw`, target, () => now);
      return reconnect.fetchFn(url, init);
    }
    secure = secure && init?.redirect === "error" && init?.method === "POST" && init.credentials === "omit";
    const suffix = String(url).split("/api/v1/devices/pairings")[1]!;
    seen.push(suffix);
    if (control.redirect) return answer({}, 307);
    if (suffix === "" || suffix === "/token") {
      const form = new URLSearchParams(String(init?.body));
      secure =
        secure &&
        String(url).startsWith(`${origin}/ocw/`) &&
        new Headers(init?.headers).get("content-type") === "application/x-www-form-urlencoded" &&
        new Headers(init?.headers).get("authorization") === null;
      if (suffix === "") {
        const start = DeviceGrantStartRequest.parse(Object.fromEntries(form));
        raw = start.public_key;
        fingerprint = createHash("sha256").update(Buffer.from(raw, "base64url")).digest("hex");
        intent = start.intent;
        approval = randomUUID();
        secure =
          secure &&
          state?.pending?.fingerprint === fingerprint &&
          start.runtime_version !== undefined &&
          start.platform === process.platform &&
          (start.intent === "new" || start.device_id === device);
        pending = bytes();
        secrets.add(pending);
        secrets.add(raw);
        if (control.malformed) return answer({ deviceCode: pending, userCode: code, deviceToken: bytes() });
        return answer({
          device_code: pending,
          user_code: code,
          verification_uri: `${web}/settings/devices?add=server`,
          verification_uri_complete: `${web}/settings/devices?pair=${control.invalidUri ? pending : code}`,
          expires_in: control.expiry,
          ...(control.noInterval ? {} : { interval: control.delay }),
        });
      }
      const token = DeviceGrantTokenRequest.parse(Object.fromEntries(form));
      secure =
        secure &&
        token.device_code === pending &&
        token.grant_type === DEVICE_CODE_GRANT_TYPE &&
        token.client_id === context.clientId;
      const next = control.slow.shift();
      if (next === "timeout") throw new DOMException("sensitive transport details", "TimeoutError");
      if (next === "offline") throw new Error("sensitive transport details");
      if (next === "unavailable") return answer({}, 503);
      if (next) return answer({ error: next }, 400);
      if (control.failAt === "late") now += control.expiry * 1000;
      const prior = state?.active;
      proposed =
        intent === "new"
          ? { ...header(), purpose: "new", generation: 1, enrollmentId: approval }
          : intent === "upgrade"
            ? { ...header(), purpose: "upgrade", generation: 1, deviceId: device }
            : {
                ...header(),
                purpose: "replace_lost_key",
                deviceId: device,
                generation: prior!.generation,
                nextGeneration: prior!.generation + 1,
                oldFingerprint: prior!.fingerprint,
              };
      bootstrap = `ocwb_${bytes()}`;
      secrets.add(bootstrap);
      const change =
        control.failAt === "origin"
          ? { origin: web }
          : control.failAt === "client"
            ? { clientId: "other" }
            : control.failAt === "fingerprint"
              ? { fingerprint: "f".repeat(64) }
              : control.failAt === "expired"
                ? { expiresAt: now }
                : control.failAt === "approval"
                  ? { approvalId: randomUUID() }
                  : control.failAt === "target"
                    ? { deviceId: randomUUID() }
                    : control.failAt === "owner"
                      ? { ownerUserId: randomUUID() }
                      : control.failAt === "old"
                        ? { oldFingerprint: "d".repeat(64) }
                        : {};
      return answer({
        access_token: bootstrap,
        token_type: "Bearer",
        expires_in: 60,
        device_id: device,
        challenge: { ...proposed, ...change },
      });
    }
    const data = JSON.parse(String(init?.body));
    if (suffix === "/recover/challenge") {
      if (control.lostRecovery) throw new Error("secret network details");
      const recovery = data as DeviceGrantRecoveryRequest;
      proposed = { ...header(), ...recovery, purpose: "recovery" };
      return answer(control.swappedRecovery ? { ...proposed, approvalId: randomUUID() } : proposed);
    }
    if (!proposed || !["/complete", "/recover"].includes(suffix)) return answer({}, 400);
    const sig = Buffer.from(data.proof.signature, "base64url");
    secrets.add(data.proof.signature);
    const publicKey = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: raw }, format: "jwk" });
    secure =
      secure &&
      data.challengeId === proposed.challengeId &&
      verify(null, deviceProofBytes(proposed), publicKey, sig) &&
      state?.pending?.recovery?.approvalId === approval;
    const auth = new Headers(init?.headers).get("authorization");
    secure =
      secure &&
      (suffix === "/complete" ? auth === `Bearer ${bootstrap}` : auth === null && data.publicKey === raw);
    verified++;
    if (suffix === "/complete" && control.ambiguous) throw new Error("secret network details");
    if (control.denial) return answer({ error: "invalid_grant" }, 400);
    if (suffix === "/recover" && control.unconsumed)
      return answer(
        {
          error: "approval_expired",
          challengeId: control.wrongReceipt ? randomUUID() : proposed.challengeId,
          approvalId: approval,
          intent,
        },
        409,
      );
    if (control.failAt === "binding") return answer({ ...done(), generation: 5 });
    return answer(done());
  };
  const authority = {
    context,
    provider,
    keyStatus: async () =>
      control.locked ? ("locked" as const) : control.lost ? ("lost" as const) : ("present" as const),
  };
  const options: PairOptions = {
    home,
    serverUrl: `${origin}/ocw/`,
    name: "station",
    authority,
    fetchFn,
    out: (s) => output.push(s),
    warn: (s) => output.push(s),
    sleep: async (ms) => {
      sleeps.push(ms);
      now += ms;
    },
    now: () => now,
  };
  const run = (over: Partial<PairOptions> = {}) => pairByDeviceCode({ ...options, ...over });
  return {
    control,
    home,
    config,
    device,
    org,
    context,
    user,
    output,
    seen,
    sleeps,
    run,
    provider,
    state: () => structuredClone(state),
    fingerprint: () => fingerprint,
    secure: () => secure,
    verified: () => verified,
    confirmed: () => reconnect?.calls.includes("/token") === true,
    lost: () => {
      slot.delete(state!.active!.id);
      control.lost = true;
    },
    safe: (other: unknown) => ![...secrets].some((s) => JSON.stringify([output, other]).includes(s)),
  };
}

describe("protected device pairing", () => {
  it("reopens the protected candidate before form POST, signs the approved claim and stores public references only", async () => {
    const f = fixture();
    f.control.slow.push("slow_down", "authorization_pending", "slow_down");
    writeFileSync(
      f.config,
      JSON.stringify({
        fullAccess: { optIn: false },
        pairedWith: { owner: "old", organization: "old", at: "old" },
      }),
      { mode: 0o600 },
    );
    const result = await f.run();
    expect(f.sleeps).toEqual([5000, 10000, 10000, 15000]);
    expect(f.seen).toEqual(["", "/token", "/token", "/token", "/token", "/complete"]);
    expect(f.secure()).toBe(true);
    expect(f.verified()).toBe(1);
    const printed = f.output.join("\n");
    for (const value of [
      `${web}/settings/devices?add=server`,
      `${web}/settings/devices?pair=${code}`,
      code,
      f.fingerprint(),
      "station",
      "10 minutes",
    ])
      expect(printed.includes(value)).toBe(true);
    const raw = readFileSync(f.config, "utf8");
    expect(f.safe([raw, result])).toBe(true);
    expect(statSync(f.config).mode & 0o777).toBe(0o600);
    const saved = JSON.parse(raw);
    expect(
      saved.deviceKeyRef === f.context.reference &&
        saved.deviceId === f.device &&
        saved.organizationId === f.org,
    ).toBe(true);
    expect(saved.fullAccess).toEqual({ optIn: false });
    expect(saved.pairedWith).toBeUndefined();
    expect(saved.webUrl).toBe(web);
    expect(saved.deviceName).toBe("station");
    expect(result.deviceId === f.device && result.organizationId === f.org).toBe(true);
    expect(existsSync(join(f.home, "device-token"))).toBe(false);
    expect(f.state()?.active?.generation).toBe(1);
    expect(f.state()?.pending).toBeUndefined();
  });
  it("defaults to five seconds and backs off on timeouts even after a slow-down", async () => {
    const f = fixture();
    f.control.noInterval = true;
    f.control.slow.push("offline", "slow_down", "timeout", "unavailable", "authorization_pending");
    await f.run();
    expect(f.sleeps).toEqual([5000, 5000, 10000, 20000, 20000, 20000]);
    expect(f.secure()).toBe(true);
  });
  it.each(["access_denied", "expired_token", "invalid_grant", "invalid_request"])(
    "stops after the terminal error %s without installing a credential",
    async (error) => {
      const f = fixture();
      f.control.slow.push(error);
      await expect(f.run()).rejects.toMatchObject({
        reason: error === "access_denied" ? "denied" : error === "expired_token" ? "expired" : "refused",
      });
      expect(f.seen).toHaveLength(2);
      expect(f.state()?.active).toBeUndefined();
      expect(existsSync(f.config)).toBe(false);
    },
  );
  it("honors cancellation and expiry, including a response arriving after the deadline", async () => {
    const f = fixture();
    f.control.expiry = 7;
    f.control.slow.push("authorization_pending");
    await expect(f.run()).rejects.toMatchObject({ reason: "expired" });
    expect(f.seen).toHaveLength(2);
    expect(f.state()?.active).toBeUndefined();
    const c = new AbortController();
    const second = fixture();
    await expect(second.run({ signal: c.signal, sleep: async () => c.abort() })).rejects.toBeInstanceOf(
      PairingCancelledError,
    );
    expect(second.seen).toHaveLength(1);
    expect(existsSync(second.config)).toBe(false);
    await expect(second.run({ signal: c.signal })).rejects.toBeInstanceOf(PairingCancelledError);
    expect(second.seen).toHaveLength(1);
  });
  it("refuses an old API with an upgrade hint and will not follow redirects or print substituted links", async () => {
    for (const key of ["malformed", "invalidUri", "redirect"] as const) {
      const f = fixture();
      f.control[key] = true;
      const message = await f.run().then(
        () => "unexpected",
        (e) => String(e.message),
      );
      expect(message).not.toBe("unexpected");
      if (key === "malformed") expect(message).toMatch(/upgrade/i);
      expect(f.safe(message)).toBe(true);
      expect(f.output).toHaveLength(0);
      expect(f.seen).toHaveLength(1);
    }
  });
  it("requires a supervisor, a usable signer and a pinned secure origin before any network call", async () => {
    const f = fixture();
    // Without a signer only a plain new pairing falls back to the legacy flow (legacy-device.test.ts).
    await expect(f.run({ authority: undefined, intent: "upgrade" })).rejects.toThrow(/protected/i);
    for (const url of [
      "http://workspace.example",
      "https://user:pass@ocw.example.com",
      "https://ocw.example.com?auth=sensitive",
      web,
    ]) {
      await expect(f.run({ serverUrl: url })).rejects.toThrow();
    }
    f.control.locked = true;
    await expect(f.run()).rejects.toThrow(/protected/i);
    f.control.locked = false;
    f.control.failOpen = true;
    await expect(f.run()).rejects.toThrow(/protected/i);
    expect(f.seen).toHaveLength(0);
    expect(f.output).toHaveLength(0);
    expect(existsSync(f.config)).toBe(false);
  });
  it.each(["origin", "client", "fingerprint", "approval", "expired", "binding"])(
    "rejects a substituted %s and leaves the active state alone",
    async (failAt) => {
      const f = fixture();
      f.control.failAt = failAt;
      await expect(f.run()).rejects.toBeInstanceOf(PairingError);
      expect(f.seen).toEqual(failAt === "binding" ? ["", "/token", "/complete"] : ["", "/token"]);
      expect(f.verified()).toBe(failAt === "binding" ? 1 : 0);
      expect(existsSync(f.config)).toBe(false);
      expect(f.state()?.active).toBeUndefined();
    },
  );
  it("discards a late grant before signing and does not treat a definitive refusal as an ambiguous response", async () => {
    const late = fixture();
    late.control.failAt = "late";
    await expect(late.run()).rejects.toMatchObject({ reason: "expired" });
    expect(late.seen).toEqual(["", "/token"]);
    expect(late.verified()).toBe(0);
    const refused = fixture();
    refused.control.denial = true;
    await expect(refused.run()).rejects.toMatchObject({ reason: "refused" });
    expect(refused.seen).toEqual(["", "/token", "/complete"]);
    expect(refused.state()?.active).toBeUndefined();
    expect(existsSync(refused.config)).toBe(false);
  });
  it("refuses a linked or malformed configuration without overwriting anything", async () => {
    const f = fixture();
    const other = join(f.home, "elsewhere");
    writeFileSync(other, "{}", { mode: 0o600 });
    symlinkSync(other, f.config);
    await expect(f.run()).rejects.toBeInstanceOf(PairingError);
    expect(readFileSync(other, "utf8")).toBe("{}");
    expect(f.seen).toHaveLength(0);
    const g = fixture();
    writeFileSync(g.config, "{", { mode: 0o600 });
    await expect(g.run()).rejects.toBeInstanceOf(PairingError);
    expect(readFileSync(g.config, "utf8")).toBe("{");
    expect(g.seen).toHaveLength(0);
  });
  it.each(["new", "upgrade", "replace_lost_key"] as const)(
    "retains the %s candidate across an interruption until the server confirms no activation",
    async (intent) => {
      const f = fixture();
      if (intent === "upgrade")
        writeFileSync(f.config, JSON.stringify({ serverUrl: `${origin}/ocw`, deviceId: f.device }));
      if (intent === "replace_lost_key") {
        await f.run();
        f.lost();
      }
      const start = f.seen.length;
      f.control.interrupted = true;
      await expect(f.run({ intent })).rejects.toBeInstanceOf(PairingError);
      expect(f.seen.slice(start)).toEqual(["", "/token"]);
      const pending = f.state()?.pending;
      expect(!!pending?.recovery).toBe(true);
      f.control.interrupted = false;
      f.control.lostRecovery = true;
      await expect(f.run({ intent })).rejects.toThrow(/recover/i);
      f.control.lostRecovery = false;
      f.control.denial = true;
      await expect(f.run({ intent })).rejects.toThrow(/10 minutes/i);
      f.control.denial = false;
      f.control.unconsumed = true;
      f.control.wrongReceipt = true;
      await expect(f.run({ intent })).rejects.toThrow(/recover/i);
      expect(f.state()?.pending?.recovery?.approvalId === pending?.recovery?.approvalId).toBe(true);
      f.control.wrongReceipt = false;
      await expect(f.run({ intent })).rejects.toMatchObject({ reason: "expired" });
      expect(f.seen.slice(start).filter((path) => path === "")).toHaveLength(1);
      expect(f.state()?.pending?.recovery).toBeUndefined();
      expect(f.state()?.pending?.id === pending?.id).toBe(true);
      await f.run({ intent });
      expect(f.seen.slice(-3)).toEqual(["", "/token", "/complete"]);
      expect(f.state()?.active?.id === pending?.id).toBe(true);
      expect(f.state()?.active?.recovery.deviceId === f.device).toBe(true);
      expect(f.secure()).toBe(true);
    },
  );
  it("recovers a lost completion immediately with a new proof and the original protected request handle", async () => {
    const f = fixture();
    f.control.ambiguous = true;
    await f.run();
    expect(f.seen).toEqual(["", "/token", "/complete", "/recover/challenge", "/recover"]);
    expect(f.verified()).toBe(2);
    expect(f.secure()).toBe(true);
    expect(f.state()?.active?.generation).toBe(1);
  });
  it("after an ambiguous response resumes recovery without creating another pairing or treating a lock as loss", async () => {
    const f = fixture();
    f.control.ambiguous = true;
    f.control.lostRecovery = true;
    await expect(f.run()).rejects.toThrow(/recover/i);
    const first = f.state()?.pending?.id;
    f.control.lostRecovery = false;
    f.control.locked = true;
    await expect(f.run({ intent: "replace_lost_key" })).rejects.toThrow();
    f.control.locked = false;
    f.control.swappedRecovery = true;
    await expect(f.run()).rejects.toThrow();
    expect(f.state()?.active).toBeUndefined();
    f.control.swappedRecovery = false;
    await f.run();
    expect(f.state()?.active?.id === first).toBe(true);
    expect(f.seen.filter((v) => v === "")).toHaveLength(1);
  });
  it("upgrades the exact saved unbound device without consulting a legacy bearer", async () => {
    const f = fixture();
    writeFileSync(
      f.config,
      JSON.stringify({
        serverUrl: `${origin}/ocw`,
        deviceId: f.device,
        deviceTokenPath: "managed-elsewhere",
      }),
    );
    await f.run({ intent: "upgrade" });
    expect(f.secure()).toBe(true);
    expect(JSON.parse(readFileSync(f.config, "utf8")).deviceId === f.device).toBe(true);
    expect(JSON.parse(readFileSync(f.config, "utf8")).deviceTokenPath).toBeUndefined();
  });
  it("resumes a lost replacement reply only on the explicit recovery path with the same candidate", async () => {
    const f = fixture();
    await f.run();
    f.lost();
    f.control.ambiguous = true;
    f.control.lostRecovery = true;
    await expect(f.run({ intent: "replace_lost_key" })).rejects.toThrow(/recover/i);
    const pending = f.state()?.pending;
    expect(!!pending?.recovery).toBe(true);
    const sent = f.seen.length;
    f.control.lostRecovery = false;
    await expect(f.run()).rejects.toThrow(/replace-lost-key/i);
    expect(f.seen.length).toBe(sent);
    await f.run({ intent: "replace_lost_key" });
    expect(f.state()?.active?.id === pending?.id).toBe(true);
    expect(f.confirmed()).toBe(true);
    expect(f.seen.slice(sent)).toEqual(["/recover/challenge", "/recover"]);
  });
  it("requires a separate explicit owner decision after genuine key loss and advances exactly one generation", async () => {
    const f = fixture();
    await f.run();
    const before = readFileSync(f.config);
    const old = f.state()?.active?.fingerprint;
    await expect(f.run({ intent: "replace_lost_key" })).rejects.toThrow();
    f.lost();
    await expect(f.run()).rejects.toThrow(/replace-lost-key/);
    f.control.slow.push("access_denied");
    await expect(f.run({ intent: "replace_lost_key" })).rejects.toMatchObject({ reason: "denied" });
    expect(readFileSync(f.config).equals(before)).toBe(true);
    expect(f.state()?.active?.generation).toBe(1);
    f.control.ambiguous = true;
    await f.run({ intent: "replace_lost_key" });
    expect(f.confirmed()).toBe(true);
    expect(f.output.some((line) => line.includes("generation 1") && line.includes("generation 2"))).toBe(
      true,
    );
    expect(f.state()?.active?.generation).toBe(2);
    expect(f.state()?.active?.fingerprint === old).toBe(false);
    expect(f.state()?.active?.recovery.deviceId === f.device).toBe(true);
    expect(f.secure()).toBe(true);
  });
  it.each(["owner", "target", "old"])("refuses a replacement with a substituted %s", async (failAt) => {
    const f = fixture();
    await f.run();
    f.lost();
    f.control.failAt = failAt;
    await expect(f.run({ intent: "replace_lost_key" })).rejects.toThrow();
    expect(f.state()?.active?.generation).toBe(1);
    expect(f.verified()).toBe(1);
  });
});
