import { createHash, createHmac, createPublicKey, randomBytes, randomUUID, verify } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeviceGrantStartRequest, type DeviceProofChallenge, deviceProofBytes } from "@ocw/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { desktopSigner } from "../../../local-runtime/src/desktop-identity.js";
import { exchangeDeviceKey } from "../../../local-runtime/src/device-key-store.js";
import * as runtimeEnrollment from "../../../local-runtime/src/enroll.js";
import { rotationPeer } from "../../../local-runtime/src/testing-key-rotation.js";
import { pairingMenuItems } from "../shared/runtime-state";
import { ConfigStore, type TokenCipher } from "./config-store";
import { checkServer, DesktopEnrollment, EnrollError, pairDesktop } from "./enroll";

function fakeFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fn = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return handler(String(url), init);
  }) as typeof fetch;
  return { fn, calls };
}
const json = (status: number, body: unknown) => Response.json(body, { status });
const work = {
  apiUrl: "https://api.example.test",
  webUrl: "https://web.example.test",
  deviceName: "Synthetic laptop",
};
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const cipher: TokenCipher = {
  isAvailable: () => true,
  encrypt: (plain) => Buffer.from(Buffer.from(plain).toString("hex")),
  decrypt: (raw) => Buffer.from(raw.toString(), "hex").toString(),
};
const random = () => randomBytes(32).toString("base64url");

async function fixture(encryption = cipher) {
  const dir = mkdtempSync(join(tmpdir(), "ocw-desktop-enroll-"));
  dirs.push(dir);
  const store = new ConfigStore(dir, encryption);
  await store.load();
  await store.update(work);
  let deviceId = randomUUID();
  const organizationId = randomUUID(),
    ownerUserId = randomUUID();
  let now = 5_000_000,
    candidate = "",
    fingerprint = "",
    approvalId = "",
    oldFingerprint = "",
    generation = 0;
  let challenge: DeviceProofChallenge;
  const secret = random(),
    bootstrap = `ocwb_${random()}`;
  const state = {
    ambiguous: false,
    recoveryOffline: false,
    expiredUnconsumed: false,
    substitute: false,
    denied: false,
    rejected: false,
    differentWeb: false,
    closed: false,
    locked: false,
    throttle: false,
  };
  const seen: string[] = [],
    reviews: unknown[] = [],
    delays: number[] = [];
  let checked = 0;
  const base = () => ({
    version: 1 as const,
    algorithm: "Ed25519" as const,
    audience: "ocw-device" as const,
    organizationId,
    ownerUserId,
    origin: work.apiUrl,
    clientId: "ocw-desktop",
    approvalId,
    challengeId: randomUUID(),
    fingerprint,
    nonce: random(),
    expiresAt: now + 30_000,
  });
  let intent: "new" | "upgrade" | "replace_lost_key" = "new";
  let reconnect: ReturnType<typeof rotationPeer> | undefined;
  const fetchFn: typeof fetch = async (url, init) => {
    if (
      String(url) === `${work.apiUrl}/api/v1/devices/challenge` ||
      String(url) === `${work.apiUrl}/api/v1/devices/token`
    ) {
      reconnect ??= rotationPeer(
        work.apiUrl,
        {
          deviceId,
          organizationId,
          ownerUserId,
          generation,
          fingerprint,
          approvalId,
          clientId: "ocw-desktop",
        },
        () => now,
      );
      return reconnect.fetchFn(url, init);
    }
    const path = String(url).slice(`${work.apiUrl}/api/v1/devices/pairings`.length);
    seen.push(path);
    if (
      String(url) !== `${work.apiUrl}/api/v1/devices/pairings${path}` ||
      init?.method !== "POST" ||
      init.redirect !== "error" ||
      init.credentials !== "omit" ||
      init.cache !== "no-store"
    )
      throw new Error("invalid request");
    const auth = new Headers(init.headers).get("authorization");
    if (auth !== (path === "/complete" ? `Bearer ${bootstrap}` : null))
      throw new Error("unexpected authentication");
    const form = new URLSearchParams(String(init.body));
    if (path === "") {
      if (state.rejected) return json(307, {});
      const start = DeviceGrantStartRequest.parse(Object.fromEntries(form));
      if (start.client_id !== "ocw-desktop" || (start.intent !== "new" && start.device_id !== deviceId))
        throw new Error("wrong target");
      intent = start.intent;
      if (intent === "new" && generation > 0) {
        deviceId = randomUUID();
        generation = 0;
      }
      const read = new ConfigStore(dir, encryption);
      await read.load();
      if (!read.config.encryptedPending) throw new Error("key was not committed");
      approvalId = randomUUID();
      candidate = start.public_key;
      oldFingerprint = fingerprint;
      fingerprint = createHash("sha256").update(Buffer.from(candidate, "base64url")).digest("hex");
      return json(201, {
        device_code: secret,
        user_code: "ABCD-EFGH",
        verification_uri:
          (state.differentWeb ? "https://different.example.test" : work.webUrl) +
          "/settings/devices?add=server",
        interval: 5,
        expires_in: 600,
      });
    }
    if (path === "/token") {
      if (form.get("device_code") !== secret || form.get("client_id") !== "ocw-desktop")
        throw new Error("wrong poll");
      if (state.denied) return json(400, { error: "access_denied" });
      if (state.throttle) {
        state.throttle = false;
        return json(400, { error: "slow_down" });
      }
      challenge =
        intent === "new"
          ? { ...base(), purpose: "new", enrollmentId: approvalId, generation: 1 }
          : intent === "upgrade"
            ? { ...base(), purpose: "upgrade", deviceId, generation: 1 }
            : {
                ...base(),
                purpose: "replace_lost_key",
                deviceId,
                generation,
                nextGeneration: generation + 1,
                oldFingerprint,
              };
      return json(200, {
        access_token: bootstrap,
        token_type: "Bearer",
        device_id: deviceId,
        expires_in: 30,
        challenge: state.substitute
          ? { ...challenge, organizationId: randomUUID(), origin: "https://other.example.test" }
          : challenge,
      });
    }
    if (path === "/recover/challenge") {
      if (state.recoveryOffline) throw new Error("offline");
      challenge = { ...base(), ...JSON.parse(String(init.body)), purpose: "recovery" };
      return json(200, challenge);
    }
    if (path !== "/complete" && path !== "/recover") throw new Error("unknown path");
    const answer = JSON.parse(String(init.body));
    const verified =
      answer.challengeId === challenge.challengeId &&
      verify(
        null,
        deviceProofBytes(challenge),
        createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: candidate }, format: "jwk" }),
        Buffer.from(answer.proof.signature, "base64url"),
      );
    if (!verified) throw new Error("invalid proof");
    checked++;
    if (path === "/recover" && state.expiredUnconsumed)
      return json(409, { error: "approval_expired", approvalId, challengeId: challenge.challengeId, intent });
    if (path === "/complete") {
      const again = new ConfigStore(dir, encryption);
      await again.load();
      if (again.identity().state !== "recovery") throw new Error("recovery not saved");
      generation++;
      if (state.ambiguous) throw new Error("response lost");
    }
    return json(200, { deviceId, organizationId, generation, recoveryId: approvalId });
  };
  const opts = {
    fetchFn,
    now: () => now,
    sleep: async (ms: number) => {
      delays.push(ms);
      now += ms;
    },
    onReview: (review: unknown) => reviews.push(review),
  };
  const run = (intent: "new" | "upgrade" | "replace_lost_key" = "new", s = store) =>
    pairDesktop(s, { ...work, intent }, opts);
  return {
    dir,
    store,
    seen,
    deviceId,
    organizationId,
    ownerUserId,
    run,
    opts,
    state,
    delays,
    reviews,
    checked: () => checked,
    confirmed: () => reconnect?.calls.includes("/token") === true,
    privateOutput: () =>
      [candidate, secret, bootstrap, ownerUserId, approvalId].some(
        (v) => v && JSON.stringify(reviews).includes(v),
      ),
  };
}

describe("desktop signed pairing", () => {
  it("reopens the encrypted candidate before requesting approval and shows only public review details", async () => {
    const f = await fixture();
    f.state.throttle = true;
    await f.run();
    expect(f.seen).toEqual(["", "/token", "/token", "/complete"]);
    expect(f.delays).toEqual([5000, 10000]);
    expect(f.checked()).toBe(1);
    expect(f.privateOutput()).toBe(false);
    expect(f.reviews.length).toBe(1);
    expect(f.store.identity().state).toBe("signed");
    expect(f.store.token()).toBeNull();
  });
  it("refuses unavailable, basic_text or non-round-tripping storage before any request", async () => {
    for (const invalid of [
      { ...cipher, isAvailable: () => false },
      { ...cipher, backend: () => "basic_text" },
      { ...cipher, decrypt: () => "" },
    ]) {
      const f = await fixture(invalid);
      await expect(f.run()).rejects.toBeInstanceOf(EnrollError);
      expect(f.seen.length).toBe(0);
      expect(f.store.paired).toBe(false);
    }
  });
  it("fails closed on a substituted challenge, redirect, denial or different verification origin", async () => {
    for (const condition of ["substitute", "rejected", "denied", "differentWeb"] as const) {
      const f = await fixture();
      f.state[condition] = true;
      await expect(f.run()).rejects.toBeInstanceOf(EnrollError);
      expect(f.checked()).toBe(0);
      expect(f.store.paired).toBe(false);
      expect(f.seen.includes("/complete")).toBe(false);
      if (condition === "differentWeb") expect(f.reviews.length).toBe(0);
    }
  });
  it("requires a fresh owner action after an interrupted upgrade expires without activation", async () => {
    const f = await fixture();
    await f.store.setDevice({
      deviceId: f.deviceId,
      organizationId: f.organizationId,
      deviceName: work.deviceName,
      token: random(),
    });
    await f.store.migrate();
    const remember = f.store.remember.bind(f.store);
    vi.spyOn(f.store, "remember").mockImplementationOnce(async (...input) => {
      await remember(...input);
      throw new Error("Synthetic interruption");
    });
    await expect(f.run("upgrade")).rejects.toBeInstanceOf(EnrollError);
    expect(f.seen).toEqual(["", "/token"]);
    const saved = f.store.config.encryptedPending;
    const next = new ConfigStore(f.dir, cipher);
    await next.load();
    await next.migrate();
    expect(next.storageState()).toBe("recovery");
    f.state.recoveryOffline = true;
    await expect(f.run("upgrade", next)).rejects.toBeInstanceOf(EnrollError);
    expect(next.config.encryptedPending === saved).toBe(true);
    f.state.recoveryOffline = false;
    f.state.expiredUnconsumed = true;
    await expect(f.run("upgrade", next)).rejects.toMatchObject({ reason: "expired" });
    expect(f.seen.slice(2)).toEqual(["/recover/challenge", "/recover/challenge", "/recover"]);
    expect(next.identity()).toMatchObject({ state: "legacy", deviceId: f.deviceId });
    await f.run("upgrade", next);
    expect(next.identity()).toEqual({ state: "signed", deviceId: f.deviceId });
    expect(f.seen.slice(-3)).toEqual(["", "/token", "/complete"]);
    expect(f.reviews).toHaveLength(2);
  });
  it("after lost completion and restart only proves the original binding with the original key", async () => {
    const f = await fixture();
    f.state.ambiguous = true;
    f.state.recoveryOffline = true;
    await expect(f.run()).rejects.toBeInstanceOf(EnrollError);
    const next = new ConfigStore(f.dir, cipher);
    await next.load();
    expect(next.identity().state).toBe("recovery");
    f.state.recoveryOffline = false;
    await f.run("new", next);
    expect(f.seen).toEqual([
      "",
      "/token",
      "/complete",
      "/recover/challenge",
      "/recover/challenge",
      "/recover",
    ]);
    expect(f.checked()).toBe(2);
    expect(next.identity().state).toBe("signed");
  });
  it("upgrades the same device, limits replacement to confirmed lost keys and preserves folder records", async () => {
    const f = await fixture();
    const old = random();
    await f.store.setDevice({
      deviceId: f.deviceId,
      organizationId: f.organizationId,
      deviceName: work.deviceName,
      token: old,
    });
    await expect(f.run("new")).rejects.toBeInstanceOf(EnrollError);
    await f.run("upgrade");
    const expected = createHmac("sha256", old)
      .update(`ocw.folder.pairing.v1\0${new URL(work.apiUrl).toString()}`)
      .digest("hex");
    expect(f.store.launchIdentity()?.pairingId === expected).toBe(true);
    expect(f.store.token()).toBeNull();
    await expect(f.run("replace_lost_key")).rejects.toBeInstanceOf(EnrollError);
    const saved = JSON.parse(readFileSync(f.store.file, "utf8"));
    const requests = f.seen.length;
    for (const scenario of ["locked", "wrongDevice", "wrongOrganization", "damagedKey"]) {
      const modified = { ...saved };
      if (scenario === "wrongDevice") modified.deviceId = randomUUID();
      if (scenario === "wrongOrganization") modified.organizationId = randomUUID();
      if (scenario === "damagedKey") modified.encryptedKey = cipher.encrypt(random()).toString("base64");
      writeFileSync(f.store.file, JSON.stringify(modified));
      const locked = new ConfigStore(f.dir, {
        ...cipher,
        decrypt: (bytes) => {
          if (scenario === "locked") throw new Error("Locked");
          return cipher.decrypt(bytes);
        },
      });
      await locked.load();
      expect(locked.identity().state).toBe("locked");
      expect(locked.launchIdentity() === null).toBe(true);
      await expect(f.run("replace_lost_key", locked)).rejects.toBeInstanceOf(EnrollError);
      expect(f.seen.length).toBe(requests);
    }
    writeFileSync(f.store.file, JSON.stringify({ ...saved, encryptedKey: null }));
    const next = new ConfigStore(f.dir, cipher);
    await next.load();
    expect(next.identity().state).toBe("lost");
    await f.run("replace_lost_key", next);
    expect(f.confirmed()).toBe(true);
    const active = next.launchIdentity();
    expect(
      active?.kind === "signed" &&
        active.recovery.generation === 2 &&
        active.recovery.deviceId === f.deviceId &&
        active.pairingId === expected,
    ).toBe(true);
    expect(f.checked()).toBe(2);
  });
});

describe("shared tray and Runtime menu", () => {
  it.each(["win32", "linux", "darwin"] as const)(
    "opens owner review for an onboarded legacy profile on %s without changing the device",
    async (platform) => {
      const f = await fixture();
      await f.store.setDevice({
        deviceId: f.deviceId,
        organizationId: f.organizationId,
        deviceName: work.deviceName,
        token: random(),
      });
      await f.store.update({ onboarded: true });
      const next = new ConfigStore(f.dir, cipher);
      await next.load();
      await next.migrate();
      expect(next.config.onboarded).toBe(true);
      const actions = { onboard: vi.fn(), unpair: vi.fn(), retry: vi.fn() };
      const items = pairingMenuItems(next.storageState(), "offline", actions);
      expect(items.map((item) => item.label)).toEqual(["Upgrade this device…"]);
      items[0]!.click();
      expect(actions.onboard).toHaveBeenCalledOnce();
      expect(actions.retry).not.toHaveBeenCalled();
      expect(actions.unpair).not.toHaveBeenCalled();
      const enrollment = new DesktopEnrollment(next, async () => {}, f.opts);
      expect(enrollment.handle({ action: "status" })).toMatchObject({
        intent: "upgrade",
        targetId: f.deviceId,
      });
      const host = vi.spyOn(runtimeEnrollment, "platformOf").mockReturnValue(platform);
      try {
        enrollment.handle({ action: "start", intent: "upgrade", deviceName: work.deviceName });
        await enrollment.settled();
        expect(host).toHaveBeenCalled();
        expect(next.identity()).toEqual({ state: "signed", deviceId: f.deviceId });
      } finally {
        host.mockRestore();
      }
    },
  );

  it("keeps a signed profile after a rejected reconnect until a confirmed local reset and fresh pairing", async () => {
    const f = await fixture();
    await f.run();
    await f.store.update({ onboarded: true });
    const next = new ConfigStore(f.dir, cipher);
    await next.load();
    await next.migrate();
    const original = next.launchIdentity();
    if (original?.kind !== "signed") throw new Error("Expected a signed profile");
    const { recovery, privateKey, apiUrl } = original;
    const signer = await desktopSigner(apiUrl, privateKey, recovery.fingerprint);
    await expect(
      exchangeDeviceKey(
        { serverUrl: apiUrl, deviceId: recovery.deviceId },
        { active: async () => ({ signer, recovery }) },
        new AbortController().signal,
        { fetchFn: async () => json(401, {}) },
      ),
    ).rejects.toThrow();
    expect(next.storageState()).toBe("signed");
    const actions = { onboard: vi.fn(), unpair: vi.fn(), retry: vi.fn() };
    for (const status of ["offline", "connecting", "online", "paused"] as const) {
      const items = pairingMenuItems(next.storageState(), status, actions);
      expect(items.map((item) => item.label)).toEqual(["Unpair this computer…"]);
      if (status === "connecting") items[0]!.click();
    }
    expect(actions.unpair).toHaveBeenCalledOnce();
    await expect(next.unpair(async () => false)).rejects.toThrow();
    expect(next.identity()).toEqual({ state: "signed", deviceId: f.deviceId });
    await next.unpair(async () => true);
    expect(next.storageState()).toBe("unpaired");
    pairingMenuItems(next.storageState(), "needs_pairing", actions)[0]!.click();
    expect(actions.onboard).toHaveBeenCalledOnce();
    await f.run("new", next);
    expect(next.identity().state).toBe("signed");
    expect(next.config.deviceId).not.toBe(f.deviceId);
  });
});

describe("desktop enrollment control", () => {
  it("coalesces duplicate start, exposes only the comparison and cancels without a late poll", async () => {
    const f = await fixture();
    const ready = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    let restarts = 0;
    const c = new DesktopEnrollment(
      f.store,
      async () => {
        restarts++;
      },
      {
        ...f.opts,
        sleep: async () => {
          ready.resolve();
          await release.promise;
        },
      },
    );
    const start = { action: "start" as const, intent: "new" as const, deviceName: work.deviceName };
    expect(c.approval()).toBeNull();
    expect(c.handle(start).state).toBe("working");
    expect(c.handle(start).state).toBe("working");
    expect(c.approval()).toBeNull();
    await ready.promise;
    expect(c.approval()).toEqual({
      userCode: "ABCD-EFGH",
      url: `${work.webUrl}/settings/devices?pair=ABCD-EFGH`,
    });
    const view = c.handle({ action: "status" });
    expect(view.state).toBe("waiting");
    expect(Object.keys(view).sort()).toEqual([
      "deviceName",
      "expiresAt",
      "fingerprint",
      "intent",
      "state",
      "userCode",
    ]);
    expect(f.seen).toEqual([""]);
    c.handle({ action: "cancel" });
    expect(c.approval()).toBeNull();
    release.resolve();
    await c.settled();
    expect(f.seen).toEqual([""]);
    expect(f.store.config.encryptedPending === null).toBe(true);
    expect(restarts).toBe(0);
    expect(c.handle({ action: "status" }).state).toBe("ready");
  });

  it("refuses a wrong intent, and reconnects a signed device without another enrollment", async () => {
    const f = await fixture();
    let restarts = 0;
    const c = new DesktopEnrollment(
      f.store,
      async () => {
        restarts++;
      },
      f.opts,
    );
    const start = { action: "start" as const, deviceName: work.deviceName };
    expect(c.handle({ ...start, intent: "upgrade" }).state).toBe("ready");
    expect(f.seen.length).toBe(0);
    c.handle({ ...start, intent: "new" });
    await c.settled();
    expect(c.handle({ action: "status" }).state).toBe("complete");
    expect(restarts).toBe(1);
    const reopened = new DesktopEnrollment(
      f.store,
      async () => {
        restarts++;
      },
      f.opts,
    );
    expect(reopened.handle({ action: "status" })).toMatchObject({ state: "ready", intent: "reconnect" });
    reopened.handle({ ...start, intent: "reconnect" });
    await reopened.settled();
    expect(restarts).toBe(2);
    expect(f.seen).toEqual(["", "/token", "/complete"]);
  });
});

describe("checkServer", () => {
  it("validates the public address but probes only the normalized API health endpoint", async () => {
    const { fn, calls } = fakeFetch((url) =>
      url.endsWith("/health") ? json(200, { status: "ok" }) : json(307, {}),
    );
    await expect(checkServer("http://localhost:3000", "http://localhost:4000", fn)).resolves.toEqual({
      web: true,
      api: true,
      message: null,
    });
    expect(calls.map((c) => c.url)).toEqual(["http://localhost:4000/health"]);
    expect(calls[0]?.init).toMatchObject({ method: "GET", redirect: "manual", credentials: "omit" });
    expect(calls[0]?.init?.signal).toBeInstanceOf(AbortSignal);
  });
  it("never contacts an invalid address or follows a redirect, missing health or oversized body", async () => {
    const good = fakeFetch(() => json(200, { status: "ok" }));
    await expect(
      checkServer("https://workspace.example/books", "https://api.example/v1", good.fn),
    ).resolves.toMatchObject({ web: true, api: true });
    expect(good.calls.map((c) => c.url)).toEqual(["https://api.example/health"]);
    for (const invalid of ["file:///private", "https://name@server.example", "http://public.example"]) {
      expect((await checkServer(invalid, work.apiUrl, good.fn)).api).toBe(false);
      expect((await checkServer(work.webUrl, invalid, good.fn)).api).toBe(false);
    }
    expect(good.calls).toHaveLength(1);
    for (const response of [
      json(200, {}),
      json(200, { status: "error" }),
      json(503, { status: "ok" }),
      json(307, { status: "ok" }),
      json(200, { status: "ok", extra: "x".repeat(32768) }),
      new Response("not health"),
      new Response("{}", { headers: { "content-type": "application/json", "content-length": "32769" } }),
    ]) {
      const { fn, calls } = fakeFetch(() => response);
      expect((await checkServer(work.webUrl, work.apiUrl, fn)).api).toBe(false);
      expect(calls).toHaveLength(1);
    }
  });

  it("explains which side is down", async () => {
    const { fn } = fakeFetch((url) => {
      if (url.endsWith("/health")) throw new TypeError("refused");
      return json(200, {});
    });
    const res = await checkServer("http://localhost:3000", "http://localhost:4000", fn);
    expect(res.api).toBe(false);
    expect(res.message).toMatch(/API at http:\/\/localhost:4000/);
  });
});

describe("main-process identity rotation", () => {
  async function installed() {
    const f = await fixture();
    await f.run();
    const old = f.store.launchIdentity();
    if (old?.kind !== "signed") throw new Error("Missing fixture identity");
    const peer = rotationPeer(work.apiUrl, old.recovery);
    let starts = 0;
    const enrollment = (store = f.store) =>
      new DesktopEnrollment(
        store,
        async () => {
          const live = store.launchIdentity();
          if (live?.kind !== "signed" || live.recovery.fingerprint !== peer.active().fingerprint)
            throw new Error("Unconfirmed identity");
          starts++;
        },
        { fetchFn: peer.fetchFn },
      );
    return { f, peer, old, enrollment, starts: () => starts };
  }
  it("rotates without ordinary enrollment, changes no folder identifier and ignores duplicate clicks", async () => {
    const { f, peer, old, enrollment, starts } = await installed();
    const main = enrollment();
    await Promise.all([main.rotate(), main.rotate()]);
    expect(peer.calls.filter((path) => path === "/rotate")).toHaveLength(1);
    expect(starts()).toBe(1);
    const now = f.store.launchIdentity();
    expect(
      now?.kind === "signed" &&
        now.recovery.deviceId === old.recovery.deviceId &&
        now.recovery.generation === 2 &&
        now.pairingId === old.pairingId &&
        now.privateKey !== old.privateKey,
    ).toBe(true);
    expect(main.handle({ action: "status" })).toEqual({ state: "complete" });
  });
  it("recovers the stored candidate after a dropped reply and verifies reconnect before promotion", async () => {
    const { f, peer, enrollment, starts } = await installed();
    const old = f.store.config.encryptedKey;
    peer.control.drop = true;
    peer.control.offline = true;
    await expect(enrollment().rotate()).rejects.toBeInstanceOf(EnrollError);
    expect(starts()).toBe(0);
    expect(f.store.config.encryptedKey === old && !!f.store.config.encryptedPending).toBe(true);
    const next = new ConfigStore(f.dir, cipher);
    await next.load();
    const main = enrollment(next);
    peer.control.offline = false;
    peer.control.wrongGeneration = true;
    await expect(main.rotate()).rejects.toBeInstanceOf(EnrollError);
    expect(next.config.encryptedKey === old).toBe(true);
    peer.control.wrongGeneration = false;
    await main.rotate();
    expect(next.config.encryptedPending).toBeNull();
    expect(next.config.encryptedKey !== old).toBe(true);
    expect(starts()).toBe(1);
    expect(peer.calls.filter((path) => path === "/rotate")).toHaveLength(1);
  });
  it("allows a renderer reconnect to finish recovery but never submit a new rotation", async () => {
    const { peer, enrollment, starts } = await installed();
    peer.control.refuse = true;
    const main = enrollment();
    await expect(main.rotate()).rejects.toBeInstanceOf(EnrollError);
    const count = peer.calls.length;
    expect(main.handle({ action: "status" })).toMatchObject({
      state: "ready",
      intent: "reconnect",
      recovery: true,
    });
    peer.control.refuse = false;
    main.handle({ action: "start", intent: "reconnect", deviceName: work.deviceName });
    await main.settled();
    expect(peer.calls.slice(count)).toEqual(["/pairings/recover/challenge", "/pairings/recover"]);
    expect(starts()).toBe(0);
    await main.rotate();
    expect(starts()).toBe(1);
  });
  it("keeps the signed identity available on precommit failure and refuses locked storage", async () => {
    const { f, peer, old, enrollment, starts } = await installed();
    const locked = new ConfigStore(f.dir, { ...cipher, isAvailable: () => false });
    await locked.load();
    await expect(enrollment(locked).rotate()).rejects.toBeInstanceOf(EnrollError);
    expect(peer.calls).toHaveLength(0);
    peer.control.wrongOwner = true;
    await expect(enrollment().rotate()).rejects.toBeInstanceOf(EnrollError);
    expect(starts()).toBe(0);
    expect(f.store.launchIdentity()?.pairingId === old.pairingId).toBe(true);
    expect(peer.calls).not.toContain("/rotate");
  });
});
