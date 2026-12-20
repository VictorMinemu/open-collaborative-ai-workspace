import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../app";
import { sha256Hex } from "../../lib/crypto";
import { TEST_SETUP_TOKEN, TestClient } from "../../testing";
import { eventually, FakeDevice, registerTestDevice } from "../../testing-device";
import { pairSignedDevice } from "../../testing-device-grant";
import { seedDeviceReferences } from "../../testing-device-references";
import { type DeviceReplicas, startDeviceReplicas } from "../../testing-device-replicas";
import { startTestStorage, type TestStorage } from "../../testing-storage";
import { invite, pairLegacyDevice } from "../../testing-workzone";

// Only disposable listeners can be selected. The companion transport suite exercises real,
// authorized transfers while this fixture holds all pre-upgrade references unchanged.
const families = ["files", "skills", "browser", "folders"] as const;
type Family = (typeof families)[number];
async function checkRuntime(stack: DeviceReplicas, family: Family, access: string, admitted = false) {
  const id = randomUUID();
  const routes = {
    files: `files/${id}`,
    skills: `skills/${id}`,
    folders: `local-folders/transfers/${id}`,
    browser: `browser-signins/uploads/${id}`,
  };
  for (const { built } of [stack, stack.peer]) {
    const response = await built.app.inject({
      method: family === "browser" ? "PUT" : "GET",
      url: `/api/v1/runtime/${routes[family]}`,
      headers: { authorization: `Bearer ${access}` },
      ...(family === "browser"
        ? {
            payload: {
              sessionId: randomUUID(),
              origin: "http://127.0.0.1:4301",
              changed: true,
              state: { cookies: [], origins: [] },
            },
          }
        : {}),
    });
    if (admitted) expect(response.statusCode).not.toBe(401);
    else expect(response.statusCode).toBe(401);
    expect(response.body.includes(access)).toBe(false);
  }
}

function rehearsal(setting: "false" | "true" | "absent") {
  // ADR-0104 transition mode: "true" and "absent" admit an unbound device through its exchanged JWT.
  const transition = setting !== "false";
  let stack: DeviceReplicas;
  let storage: TestStorage;
  let db: pg.Client;
  let org: string, actor: string, member: string;
  let owner: TestClient;

  beforeAll(async () => {
    storage = await startTestStorage();
    stack = await startDeviceReplicas({
      env: { ...storage.env, ...(setting === "absent" ? {} : { OCW_ACCEPT_LEGACY_DEVICE_TOKEN: setting }) },
    });
    db = new pg.Client({ connectionString: stack.db.superuserUrl });
    await db.connect();
    const admin = new TestClient(stack.baseUrl);
    const setup = await admin.request("POST", "/api/v1/setup", {
      token: TEST_SETUP_TOKEN,
      name: "Device administrator",
      email: "device-admin@example.test",
      password: "a-test-only-password",
      orgName: "Device migration",
    });
    expect(setup.status).toBe(200);
    org = (setup.body!.organization as { id: string }).id;
    const developer = await invite(stack, admin, "owner@example.test", "Owner", "developer");
    actor = developer.userId;
    owner = developer.client;
    member = (await invite(stack, admin, "member@example.test", "Peer", "developer")).userId;
  }, 180_000);

  afterAll(async () => {
    try {
      await db?.end();
    } finally {
      try {
        await stack?.stop();
      } finally {
        await storage?.stop();
      }
    }
  });

  async function inventory(id: string) {
    const current = await db.query(
      `select identity_state, key_generation, token_hash is not null as legacy,
              current_connection_id is not null as connected, key_fingerprint is not null as paired
       from app.devices where id=$1 and owner_user_id=$2 and organization_id=$3`,
      [id, actor, org],
    );
    expect(current.rowCount).toBe(1);
    return current.rows[0];
  }

  async function history() {
    const { deviceId, token } = await pairLegacyDevice(stack, owner, "Original machine");
    const match = await db.query("select token_hash = $1 as matches from app.devices where id = $2", [
      sha256Hex(token),
      deviceId,
    ]);
    expect(match.rows[0]?.matches).toBe(true);
    const references = await seedDeviceReferences(db, deviceId, org, actor, member);
    const before = await references();
    expect(before).toHaveLength(1);
    const subject = { deviceId, organizationId: org };
    const previous = await stack.built.core.identity.signUnboundDeviceAccessToken(subject);
    expect(Date.parse(previous.expiresAt)).toBeGreaterThan(Date.now());
    for (const { built } of [stack, stack.peer]) {
      expect(await built.core.identity.verifyDeviceAccessToken(previous.token)).toEqual(subject);
    }
    // A binding change invalidates the connection, not the user's work. Check the
    // one expected transition and pin its timestamps through every later reconnect.
    const preserved = { ...before[0].session };
    let parked = false;
    const unchanged = async () => {
      const after = await references();
      const expected = [{ ...before[0], session: preserved }];
      expect(isDeepStrictEqual(after, expected)).toBe(true);
    };
    const expectParked = async () => {
      expect(parked).toBe(false);
      expect(before[0].session).toMatchObject({ status: "idle", offline_since: null });
      const [{ session }] = await references();
      expect(session.status).toBe("host_offline");
      const changed = Date.parse(session.updated_at);
      const offline = Date.parse(session.offline_since);
      expect(offline).toBeGreaterThanOrEqual(Date.parse(preserved.updated_at));
      expect(changed).toBeGreaterThanOrEqual(Date.parse(preserved.updated_at));
      Object.assign(preserved, {
        status: "host_offline",
        updated_at: session.updated_at,
        offline_since: session.offline_since,
      });
      parked = true;
      await unchanged();
    };
    const intact = async () => {
      expect(await inventory(deviceId)).toEqual({
        identity_state: "unbound",
        key_generation: 0,
        legacy: true,
        connected: false,
        paired: false,
      });
      await unchanged();
    };
    await intact();
    return { deviceId, token, previous: previous.token, intact, unchanged, expectParked };
  }

  it(`${transition ? "admits" : "requires re-pairing for"} the pre-upgrade exchange`, async () => {
    const f = await history();
    for (const { baseUrl } of [stack, stack.peer]) {
      const exchanged = FakeDevice.exchange(baseUrl, f.token);
      if (transition) {
        const claims = await stack.built.core.identity.verifyDeviceAccessToken(await exchanged);
        expect(claims).toEqual({ deviceId: f.deviceId, organizationId: org });
      } else await expect(exchanged.then(() => undefined)).rejects.toThrow("HTTP 401");
    }
    await f.intact();
  });
  it("never opens the link with the raw legacy token", async () => {
    const f = await history();
    for (const { baseUrl } of [stack, stack.peer]) {
      await expect(FakeDevice.open(baseUrl, f.token)).rejects.toThrow("HTTP 401");
    }
    await f.intact();
  });
  it(`${transition ? "admits" : "requires re-pairing for"} the unbound link`, async () => {
    const f = await history();
    for (const { baseUrl } of [stack, stack.peer]) {
      const opened = FakeDevice.open(baseUrl, f.previous);
      if (transition) await (await opened).close();
      else await expect(opened).rejects.toThrow("HTTP 401");
    }
    await f.intact();
  });
  for (const family of families) {
    it(`${transition ? "admits" : "requires re-pairing for"} ${family}`, async () => {
      const f = await history();
      await checkRuntime(stack, family, f.previous, transition);
      await f.intact();
    });
  }

  it("preserves grants, history and queued work across approval, restart and signed rollback", async () => {
    const f = await history();
    const signer = await pairSignedDevice(stack, owner, { intent: "upgrade", deviceId: f.deviceId });
    expect(signer.claims.deviceId).toBe(f.deviceId);
    expect(await inventory(f.deviceId)).toEqual({
      identity_state: "bound",
      key_generation: 1,
      legacy: false,
      connected: false,
      paired: true,
    });
    await f.expectParked();
    // A fresh replica must read the same committed binding without process-local pairing state.
    // Then move the same signer back to the prior signed-capable reader, keeping the new schema.
    const restarted = await buildApp(stack.env, { secretStore: stack.built.core.secretStore, logger: false });
    try {
      const baseUrl = await restarted.app.listen({ host: "127.0.0.1", port: 0 });
      for (const listener of [stack, { ...stack, baseUrl, built: restarted }, { ...stack, ...stack.peer }]) {
        const paired = registerTestDevice(listener, signer);
        const device = await FakeDevice.connect(listener.baseUrl, paired.token);
        try {
          expect(device.closed).toBe(false);
          expect((await inventory(f.deviceId)).key_generation).toBe(1);
        } finally {
          await device.close();
        }
        await f.unchanged();
      }
    } finally {
      await restarted.close();
    }
  });

  it("requires a distinct owner decision to replace a lost key and retires the previous link", async () => {
    const f = await history();
    const target = { deviceId: f.deviceId, intent: "upgrade" } as const;
    const original = await pairSignedDevice(stack, owner, target);
    const paired = registerTestDevice(stack, original);
    await expect(pairSignedDevice(stack, owner, target)).rejects.toThrow(/review|approval|authorization/i);
    expect((await inventory(f.deviceId)).key_generation).toBe(1);
    await f.expectParked();
    const access = await FakeDevice.exchange(stack.baseUrl, paired.token);
    const device = await FakeDevice.connect(stack.peer.baseUrl, paired.token);
    try {
      await eventually(async () => (await inventory(f.deviceId)).connected);
      const replacement = await pairSignedDevice(stack, owner, {
        intent: "replace_lost_key",
        deviceId: f.deviceId,
      });
      expect(replacement.claims.deviceId).toBe(f.deviceId);
      expect(replacement.claims.generation).toBe(2);
      await eventually(async () => device.closed);
      expect(await inventory(f.deviceId)).toEqual({
        identity_state: "bound",
        key_generation: 2,
        legacy: false,
        connected: false,
        paired: true,
      });
      for (const family of families) await checkRuntime(stack, family, access);
      await expect(FakeDevice.open(stack.baseUrl, access)).rejects.toThrow("HTTP 401");
      const current = registerTestDevice(stack, replacement);
      const live = await FakeDevice.connect(stack.baseUrl, current.token);
      try {
        expect(live.closed).toBe(false);
      } finally {
        await live.close();
      }
      expect((await inventory(f.deviceId)).key_generation).toBe(2);
    } finally {
      await device.close();
    }
  });
}
describe("device cutover false", () => rehearsal("false"));
describe("device cutover true", () => rehearsal("true"));
describe("device cutover absent", () => rehearsal("absent"));
