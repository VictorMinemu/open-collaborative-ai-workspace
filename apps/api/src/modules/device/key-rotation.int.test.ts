import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import {
  DEVICE_CODE_GRANT_TYPE,
  DeviceAccessToken,
  DeviceExchangeChallenge,
  DeviceGrantBinding,
  DeviceGrantStartResponse,
  DeviceGrantTokenResponse,
  type DeviceProofChallenge,
  DeviceRecoveryChallenge,
  DeviceRotationChallenge,
  deviceProofBytes,
} from "@ocw/contracts";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { TEST_SETUP_TOKEN, TestClient } from "../../testing";
import { eventually, FakeDevice } from "../../testing-device";
import { pairSignedDevice, type SignedTestDevice } from "../../testing-device-grant";
import { type DeviceReplicas, startDeviceReplicas } from "../../testing-device-replicas";
import { invite, shareDevice, startSession } from "../../testing-workzone";

let stack: DeviceReplicas;
let db: pg.Client;
let admin: TestClient;
let left: TestClient;
let right: TestClient;
const sockets = new Set<FakeDevice>();
const devices = "/api/v1/devices";
const rotate = `${devices}/rotate`;
const pair = `${devices}/pairings`;
const auth = (token: string) => ({ headers: { authorization: `Bearer ${token}` } });
const digest = (input: string | Buffer) => createHash("sha256").update(input).digest("hex");
let serial = 1;
function replicas() {
  beforeAll(async () => {
    stack = await startDeviceReplicas({ env: { OCW_TRUST_PROXY: "1" } });
    db = new pg.Client({ connectionString: stack.db.superuserUrl });
    await db.connect();
    admin = new TestClient(stack.baseUrl);
    const setup = await admin.request("POST", "/api/v1/setup", {
      token: TEST_SETUP_TOKEN,
      name: "Operator",
      email: "operator@example.test",
      password: "disposable-fixture-password",
      orgName: "Rotations",
    });
    expect(setup.status).toBe(200);
    left = new TestClient(stack.baseUrl);
    right = stack.clientOnPeer(left);
  }, 180_000);

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all([...sockets].map((s) => s.close()));
    sockets.clear();
  });

  afterAll(async () => {
    try {
      await db?.end();
    } finally {
      await stack?.stop();
    }
  });
}
function nextKey(who: SignedTestDevice): SignedTestDevice {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const x = publicKey.export({ format: "jwk" }).x!;
  return {
    ...who,
    bootstrap: "",
    publicKey: x,
    claims: {
      ...who.claims,
      keyId: digest(Buffer.from(x, "base64url")),
      generation: who.claims.generation + 1,
    },
    prove: (c: DeviceProofChallenge) => ({
      version: 1,
      algorithm: "Ed25519",
      signature: sign(null, deviceProofBytes(c), privateKey).toString("base64url"),
    }),
  };
}
function context(d: SignedTestDevice) {
  const { deviceId, organizationId, keyId, generation } = d.claims;
  return {
    deviceId,
    organizationId,
    ownerUserId: d.ownerUserId,
    clientId: d.clientId,
    generation,
    fingerprint: keyId,
  };
}
async function exchangeAnswer(who: SignedTestDevice) {
  const res = await left.request("POST", `${devices}/challenge`, context(who));
  expect(res.status).toBe(200);
  const parsed = DeviceExchangeChallenge.safeParse(res.body);
  if (!parsed.success) throw new Error("No signed exchange challenge");
  const c = parsed.data;
  return { publicKey: who.publicKey, challengeId: c.challengeId, proof: who.prove(c) };
}
async function exchange(who: SignedTestDevice) {
  const res = await right.request("POST", `${devices}/token`, await exchangeAnswer(who));
  expect(res.status).toBe(200);
  const parsed = DeviceAccessToken.safeParse(res.body);
  if (!parsed.success) throw new Error("No signed session");
  return parsed.data.token;
}
async function fixture() {
  const { client: owner } = await invite(
    stack,
    admin,
    `owner-${++serial}@example.test`,
    "Owner",
    "developer",
  );
  const who = await pairSignedDevice(stack, owner);
  const { deviceId: id } = who.claims;
  const token = await exchange(who);
  const read = async () =>
    (
      await db.query(
        `select key_generation as generation, revoked_at is not null as revoked, current_connection_id as connection,
 enrollment_recovery_id as approval, status,
 (select count(*)::int from app.audit_events where device_id=$1 and action='device.key_rotated') as rotated,
 (select count(*)::int from app.audit_events where device_id=$1 and action='device.identity_bound') as bound,
 (select count(*)::int from app.audit_events where device_id=$1 and action='device.revoked') as revocations
 from app.devices where id=$1`,
        [id],
      )
    ).rows[0];
  return { who, id, owner, token, read };
}
type Target = Awaited<ReturnType<typeof fixture>>;
async function rotation(t: Target, next = nextKey(t.who)) {
  const before = Date.now();
  const reply = await left.request(
    "POST",
    `${rotate}/challenge`,
    { publicKey: next.publicKey },
    auth(t.token),
  );
  expect(reply.status).toBe(200);
  expect(reply.headers.get("cache-control")).toBe("no-store");
  const challenge = DeviceRotationChallenge.safeParse(reply.body);
  if (!challenge.success) throw new Error("Unexpected challenge");
  const c = challenge.data;
  expect(c.oldFingerprint === t.who.claims.keyId && c.fingerprint === next.claims.keyId).toBe(true);
  expect(c.expiresAt > before && c.expiresAt <= Date.now() + 60_000).toBe(true);
  expect(c).toMatchObject({
    generation: t.who.claims.generation,
    nextGeneration: next.claims.generation,
    deviceId: t.id,
    ownerUserId: t.who.ownerUserId,
    organizationId: t.who.claims.organizationId,
    clientId: t.who.clientId,
    origin: new URL(stack.env.OCW_PUBLIC_API_URL).origin,
  });
  const request = {
    challengeId: c.challengeId,
    proof: { current: t.who.prove(c), candidate: next.prove(c) },
  };
  const commit = (client = right, body: unknown = request, token = t.token) =>
    client.request("POST", rotate, body, auth(token));
  return { next, c, request, commit };
}
async function recover(who: SignedTestDevice, approvalId: string) {
  const reply = await left.request("POST", `${pair}/recover/challenge`, { ...context(who), approvalId });
  const c = DeviceRecoveryChallenge.safeParse(reply.body);
  if (!c.success) throw new Error("No recovery challenge");
  return right.request("POST", `${pair}/recover`, {
    challengeId: c.data.challengeId,
    publicKey: who.publicKey,
    proof: who.prove(c.data),
  });
}
async function connect(
  who: SignedTestDevice,
  token: string,
  url = stack.peer.baseUrl,
  sessions: string[] = [],
) {
  const d = await FakeDevice.openSigned(url, token, who);
  sockets.add(d);
  d.send({
    type: "hello",
    protocolVersion: 1,
    resume: 1,
    eventReceipts: 1,
    device: { name: "Synthetic device", platform: "linux" },
    runtimes: [{ id: "codex", installed: true, version: "0.160.0", loggedIn: true }],
  });
  await d.next((f) => f.type === "welcome");
  d.send({ type: "resume", sessions });
  await d.next((f) => f.type === "resume.ack");
  await drain(d);
  return d;
}
async function drain(d: FakeDevice) {
  const requestId = randomUUID();
  d.send({ type: "drain", requestId });
  expect((await d.next((f) => f.type === "drain.ack")).requestId === requestId).toBe(true);
}
async function observe(t: Target) {
  const d = await connect(t.who, t.token);
  const all = [d];
  for (const url of [stack.baseUrl, stack.peer.baseUrl]) {
    const s = await FakeDevice.open(url, t.token);
    sockets.add(s);
    expect((await s.next(() => true)).type).toBe("socket.challenge");
    all.push(s);
  }
  const codes: number[] = [];
  for (const s of all) s.ws.once("close", (code) => codes.push(code));
  const answer = await exchangeAnswer(t.who);
  return {
    d,
    async fenced() {
      for (const client of [left, right]) {
        expect(
          (
            await client.request(
              "POST",
              `${rotate}/challenge`,
              { publicKey: nextKey(t.who).publicKey },
              auth(t.token),
            )
          ).status,
        ).toBe(401);
      }
      expect((await left.request("POST", `${devices}/token`, answer)).status).toBe(401);
      await eventually(async () => codes.length === all.length, 5000);
      expect(codes).toEqual([4403, 4403, 4403]);
    },
  };
}

/** Issue only the test authorization's initial poll early. All approval, proof,
 * ownership, locking and lifetime checks are those of the real endpoints. */
async function replacement(t: Target, next = nextKey(t.who), wrongOwner?: TestClient) {
  const ip = `127.0.0.${++serial}`;
  const name = "Owner recovery";
  const form = async (path: string, fields: Record<string, string>) => {
    const reply = await fetch(stack.baseUrl + pair + path, {
      method: "POST",
      headers: { "x-forwarded-for": ip },
      body: new URLSearchParams(fields),
    });
    expect(reply.status).toBe(200);
    return reply.json();
  };
  const started = DeviceGrantStartResponse.safeParse(
    await form("", {
      name,
      platform: "linux",
      client_id: next.clientId,
      public_key: next.publicKey,
      intent: "replace_lost_key",
      device_id: t.id,
    }),
  );
  if (!started.success) throw new Error("Invalid replacement start");
  const { user_code: userCode, device_code: deviceCode } = started.data;
  if (wrongOwner) expect((await wrongOwner.request("POST", `${pair}/lookup`, { userCode })).status).toBe(404);
  const seen = await t.owner.request("POST", `${pair}/lookup`, { userCode });
  expect(seen.status).toBe(200);
  const review = seen.body?.review as Record<string, unknown>;
  expect(
    review.intent === "replace_lost_key" &&
      review.deviceId === t.id &&
      review.ownerUserId === t.who.ownerUserId &&
      review.fingerprint === next.claims.keyId &&
      review.oldFingerprint === t.who.claims.keyId &&
      review.generation === t.who.claims.generation &&
      review.nextGeneration === next.claims.generation,
  ).toBe(true);
  if (wrongOwner)
    expect((await wrongOwner.request("POST", `${pair}/approve`, { userCode, review, name })).status).toBe(
      404,
    );
  expect((await t.owner.request("POST", `${pair}/approve`, { userCode, review, name })).status).toBe(200);
  await stack.built.core.bus.pub.hSet(
    `ocw:pair:v1:poll:${digest(deviceCode)}`,
    "next",
    String(Date.now() - 1),
  );
  const grant = DeviceGrantTokenResponse.safeParse(
    await form("/token", {
      client_id: next.clientId,
      device_code: deviceCode,
      grant_type: DEVICE_CODE_GRANT_TYPE,
    }),
  );
  if (!grant.success) throw new Error("Invalid replacement grant");
  const { challenge, access_token: token } = grant.data;
  expect(challenge.purpose).toBe("replace_lost_key");
  const commit = (client = right, signer = next) =>
    client.request(
      "POST",
      `${pair}/complete`,
      { challengeId: challenge.challengeId, proof: signer.prove(challenge) },
      auth(token),
    );
  return { next, commit };
}

describe("key changes", () => {
  replicas();
  it("rolls back binding, presence and notifications on an audit failure and burns the proof", async () => {
    const t = await fixture();
    const old = await connect(t.who, t.token);
    const before = await t.read();
    const r = await rotation(t);
    const audit = stack.peer.built.core.audit;
    const saved = audit.record.bind(audit);
    vi.spyOn(audit, "record").mockImplementation(async (tx, event) => {
      if (event.action === "device.key_rotated") throw new Error("Fixture rollback");
      return saved(tx, event);
    });
    expect((await r.commit()).status).toBe(503);
    expect((await r.commit(left)).status).toBe(400);
    expect(await t.read()).toEqual(before);
    await drain(old);
  });

  it("allows only one concurrent redemption and ignores a delayed retirement after reconnect", async () => {
    const t = await fixture();
    const r = await rotation(t);
    const hold = Promise.withResolvers<void>();
    let notices = 0;
    for (const bus of [stack.built.core.bus, stack.peer.built.core.bus]) {
      const send = bus.publish.bind(bus);
      vi.spyOn(bus, "publish").mockImplementation(async (channel, payload) => {
        if (channel === `ocw:device:${t.id}` && JSON.parse(payload).op === "replaced" && notices++ === 0)
          await hold.promise;
        return send(channel, payload);
      });
    }
    const responses = Promise.all([r.commit(left), r.commit(right)]);
    try {
      await eventually(async () => notices === 1);
      expect(await t.read()).toMatchObject({ generation: 2, rotated: 1 });
      const fresh = await connect(r.next, await exchange(r.next));
      hold.resolve();
      const replies = await responses;
      expect(replies.filter((reply) => reply.status === 200).length).toBe(1);
      expect(replies.every((reply) => [200, 400, 401].includes(reply.status))).toBe(true);
      await drain(fresh);
      const audit = await db.query(
        "select actor_kind,actor_id,user_id,resource_id,result,metadata from app.audit_events where action='device.key_rotated' and device_id=$1",
        [t.id],
      );
      expect(audit.rows).toEqual([
        {
          actor_kind: "device",
          actor_id: t.id,
          user_id: t.who.ownerUserId,
          resource_id: t.id,
          result: "success",
          metadata: { generation: 2 },
        },
      ]);
    } finally {
      hold.resolve();
      await responses;
    }
  }, 15000);

  it("denies an inactive owner even with already approved keys and an unexpired JWT", async () => {
    const t = await fixture();
    const before = await t.read();
    const r = await rotation(t);
    const recovery = await replacement(t);
    await db.query("update app.org_members set deactivated_at=now() where user_id=$1", [t.who.ownerUserId]);
    expect((await r.commit()).status).toBe(401);
    expect((await recovery.commit()).status).toBe(400);
    expect(await t.read()).toEqual(before);
  });

  it("commits one dual proof across replicas and recovers a lost reply with the new key", async () => {
    const t = await fixture();
    const old = await observe(t);
    const before = await t.read();
    const r = await rotation(t);
    const stale = await rotation(t);
    expect((await r.commit()).status).toBe(200);
    await old.fenced();
    expect((await r.commit(left)).status).toBe(401);
    expect((await stale.commit()).status).toBe(401);
    expect(await t.read()).toMatchObject({
      connection: null,
      revoked: false,
      generation: 2,
      approval: before.approval,
      rotated: 1,
      bound: 1,
    });
    expect((await recover(t.who, before.approval)).status).toBe(400);
    const recovered = await recover(r.next, before.approval);
    expect(recovered.status).toBe(200);
    expect(DeviceGrantBinding.safeParse(recovered.body).success).toBe(true);
    expect(recovered.body).toMatchObject({
      deviceId: t.id,
      organizationId: t.who.claims.organizationId,
      generation: 2,
      recoveryId: before.approval,
    });
    await connect(r.next, await exchange(r.next), stack.baseUrl);
    expect((await t.read()).rotated).toBe(1);
  }, 15000);

  it("requires current authority and both signatures over one stored intent", async () => {
    const t = await fixture();
    const next = nextKey(t.who);
    const before = await t.read();
    for (const client of [left, t.owner]) {
      expect(
        (await client.request("POST", `${rotate}/challenge`, { publicKey: next.publicKey })).status,
      ).toBe(401);
    }
    expect(
      (await left.request("POST", `${rotate}/challenge`, { publicKey: t.who.publicKey }, auth(t.token)))
        .status,
    ).toBe(400);
    expect(
      (
        await left.request(
          "POST",
          `${rotate}/challenge`,
          { publicKey: next.publicKey, deviceId: randomUUID() },
          auth(t.token),
        )
      ).status,
    ).toBe(400);
    for (const role of ["current", "candidate"] as const) {
      const r = await rotation(t);
      const proof = { ...r.request.proof, [role]: next.prove(r.c) };
      expect((await r.commit(left, { ...r.request, proof })).status).toBe(400);
      expect((await r.commit()).status).toBe(400);
    }
    expect(await t.read()).toEqual(before);
    await exchange(t.who);
  });

  it("requires the signed-in owner and the reviewed candidate without using the lost key", async () => {
    const t = await fixture();
    const old = await observe(t);
    const before = await t.read();
    const failed = await replacement(t, undefined, admin);
    expect((await failed.commit(left, nextKey(t.who))).status).toBe(400);
    expect((await failed.commit()).status).toBe(400);
    expect(await t.read()).toEqual(before);
    const valid = await replacement(t);
    const stale = await rotation(t);
    const reply = await valid.commit();
    expect(reply.status).toBe(200);
    await old.fenced();
    expect((await stale.commit()).status).toBe(401);
    const state = await t.read();
    expect(state).toMatchObject({ generation: 2, rotated: 0, bound: 2, revoked: false });
    expect(state.approval !== before.approval).toBe(true);
    expect((await recover(valid.next, state.approval)).status).toBe(200);
    await connect(valid.next, await exchange(valid.next));
  }, 15000);

  it("keeps the competing tenant's proof and authority separate and rejects an expired challenge", async () => {
    const t = await fixture();
    const { client, userId } = await invite(stack, admin, "foreign@example.test", "Foreign", "developer");
    const organizationId = randomUUID();
    await db.query("insert into auth.organization (id,name,slug) values ($1,'Other',$2)", [
      organizationId,
      organizationId,
    ]);
    await db.query("delete from auth.member where user_id=$1", [userId]);
    await db.query("delete from app.org_members where user_id=$1", [userId]);
    await db.query("insert into auth.member (organization_id,user_id,role) values ($1,$2,'owner')", [
      organizationId,
      userId,
    ]);
    await db.query(
      "insert into app.org_members (organization_id,user_id,display_name,role) values ($1,$2,'Owner','admin')",
      [organizationId, userId],
    );
    await db.query("update auth.session set active_organization_id=$1 where user_id=$2", [
      organizationId,
      userId,
    ]);
    const outside = await pairSignedDevice(stack, client);
    const before = await t.read();
    const r = await rotation(t);
    const foreign = await exchange(outside);
    expect((await r.commit(right, r.request, foreign)).status).toBe(400);
    const timer = vi.spyOn(Date, "now").mockReturnValue(r.c.expiresAt);
    try {
      expect((await r.commit()).status).toBe(400);
    } finally {
      timer.mockRestore();
    }
    expect(await t.read()).toEqual(before);
    const valid = await rotation(t);
    expect((await valid.commit(left, valid.request, foreign)).status).toBe(400);
    expect((await valid.commit()).status).toBe(200);
    await exchange(outside);
  });

  it("does not change the registration or settle an old acknowledgement when the notification is missed", async () => {
    const t = await fixture();
    const old = await connect(t.who, t.token);
    old.send({
      type: "projects.sync",
      projects: [{ localId: "repo", name: "Repo", gitRemote: null, defaultBranch: "main" }],
    });
    await old.next((f) => f.type === "projects.ack");
    const { userId } = await invite(stack, admin, "reader@example.test", "Reader", "developer");
    await shareDevice(t.owner, t.id, userId);
    const history = async () =>
      (
        await db.query(
          `select d.name,d.platform,d.owner_user_id,p.id as project,g.max_mode,g.created_at
 from app.devices d join app.projects p on p.device_id=d.id join app.device_grants g on g.device_id=d.id
 where d.id=$1 and g.principal_id=$2 and g.revoked_at is null`,
          [t.id, userId],
        )
      ).rows;
    const before = await history();
    expect(before.length).toBe(1);
    const hub = stack.peer.built.deviceHub;
    const { organizationId } = t.who.claims;
    const id = await stack.peer.built.core.db.withTenant({ organizationId, userId: null }, (tx) =>
      hub.enqueue(tx, { deviceId: t.id, workSessionId: null, kind: "diff.request", payload: {} }),
    );
    await old.command("diff.request");
    const ack = hub.onAck.bind(hub);
    const hold = Promise.withResolvers<void>();
    const delayed = vi.spyOn(hub, "onAck").mockImplementationOnce(async (...args) => {
      await hold.promise;
      return ack(...args);
    });
    const bus = stack.built.core.bus;
    const publish = bus.publish.bind(bus);
    let dropped = 0;
    vi.spyOn(bus, "publish").mockImplementation(async (channel, body) => {
      if (channel === `ocw:device:${t.id}`) {
        dropped++;
        throw new Error("Fixture unavailable");
      }
      return publish(channel, body);
    });
    try {
      old.ack(id);
      await eventually(async () => delayed.mock.calls.length === 1);
      const r = await rotation(t);
      expect((await r.commit(left)).status).toBe(200);
      expect(dropped).toBe(1);
      hold.resolve();
      await delayed.mock.results[0]?.value;
      expect(
        (await db.query("select status from app.device_commands where id=$1", [id])).rows[0].status,
      ).toBe("sent");
      expect(await history()).toEqual(before);
      const fresh = await connect(r.next, await exchange(r.next), stack.baseUrl);
      const replay = await fresh.command("diff.request");
      expect(replay.id).toBe(id);
      fresh.ack(id);
      await eventually(
        async () =>
          (await db.query("select status from app.device_commands where id=$1", [id])).rows[0].status ===
          "acked",
      );
    } finally {
      hold.resolve();
      await delayed.mock.results[0]?.value;
    }
  }, 15000);
});

type Change = "rotate" | "replace" | "revoke";
async function change(t: Target, kind: Change) {
  if (kind === "revoke") {
    return {
      action: "device.revoked",
      next: null,
      commit: (client: TestClient) =>
        (client === left ? t.owner : stack.clientOnPeer(t.owner)).request("DELETE", `${devices}/${t.id}`),
    };
  }
  const attempt = kind === "rotate" ? await rotation(t) : await replacement(t);
  return {
    action: kind === "rotate" ? "device.key_rotated" : "device.identity_bound",
    next: attempt.next,
    commit: (client: TestClient) => attempt.commit(client),
  };
}

describe("session reconciliation", () => {
  replicas();

  async function executing() {
    const t = await fixture();
    const d = await connect(t.who, t.token);
    d.send({
      type: "projects.sync",
      projects: [{ localId: "working", name: "Draft", gitRemote: null, defaultBranch: "main" }],
    });
    await d.next((f) => f.type === "projects.ack");
    const { rows } = await db.query("select id from app.projects where device_id=$1", [t.id]);
    expect(rows).toHaveLength(1);
    const id = await startSession(t.owner, d, rows[0].id, { runtime: "codex" });
    const posted = await t.owner.request("POST", `/api/v1/work-sessions/${id}/prompts`, {
      body: "Draft a plan",
    });
    expect(posted.status).toBe(200);
    const cmd = await d.command("prompt", id);
    const promptId = cmd.payload.promptId;
    d.ack(cmd.id);
    d.event(id, { type: "prompt.started", promptId });
    await drain(d);
    const state = async () =>
      (
        await db.query(
          "select s.status as session, p.status as turn from app.work_sessions s join app.work_prompts p on p.work_session_id=s.id where s.id=$1 and p.id=$2",
          [id, promptId],
        )
      ).rows[0];
    expect(await state()).toEqual({ session: "running", turn: "running" });
    return { t, state, id };
  }

  for (const kind of ["rotate", "replace"] as const) {
    it(`parks an active session across replicas on ${kind} even if no replacement goes online`, async () => {
      const { t, state } = await executing();
      const action = await change(t, kind);
      const res = await action.commit(left);
      expect(res.status).toBe(200);
      expect(await t.read()).toMatchObject({ generation: 2, connection: null, status: "offline" });
      expect(await state()).toEqual({ session: "host_offline", turn: "running" });
      expect(await stack.peer.built.core.jobs.drain("device.reconcile_sessions")).toBeGreaterThanOrEqual(1);
      expect(await state()).toEqual({ session: "host_offline", turn: "running" });
    });
  }

  it("ignores durable reconciliation when the replacement has already resumed the session", async () => {
    const { t, state, id } = await executing();
    const r = await rotation(t);
    expect((await r.commit(left)).status).toBe(200);
    expect(await state()).toEqual({ session: "host_offline", turn: "running" });
    const fresh = await connect(r.next, await exchange(r.next), stack.peer.baseUrl, [id]);
    const current = await t.read();
    expect(current).toMatchObject({ generation: 2, status: "online", connection: expect.any(String) });
    expect(await state()).toEqual({ session: "running", turn: "running" });
    expect(await stack.peer.built.core.jobs.drain("device.reconcile_sessions")).toBeGreaterThanOrEqual(1);
    await drain(fresh);
    expect(await t.read()).toEqual(current);
    expect(await state()).toEqual({ session: "running", turn: "running" });
  });

  it("rolls back the entire revoke if its durable follow-up cannot be stored", async () => {
    const { t, state } = await executing();
    const before = await t.read();
    expect(before).toMatchObject({ revoked: false, revocations: 0, connection: expect.any(String) });
    const revoke = await change(t, "revoke");
    const submit = vi.spyOn(stack.built.core.jobs, "sendInTx").mockResolvedValueOnce(null);
    expect((await revoke.commit(left)).status).toBe(500);
    expect(submit).toHaveBeenCalledWith(expect.anything(), "device.reconcile_sessions", {
      organizationId: t.who.claims.organizationId,
      deviceId: t.id,
      ownerUserId: t.who.ownerUserId,
    });
    expect(await t.read()).toEqual(before);
    expect(await state()).toEqual({ session: "running", turn: "running" });
    submit.mockRestore();
    expect((await revoke.commit(left)).status).toBe(200);
    expect(await t.read()).toMatchObject({ revoked: true, revocations: 1, connection: null });
    expect(await state()).toEqual({ session: "failed", turn: "failed" });
  });

  it("repairs an interrupted revoke on a second replica and retires the original turn exactly once", async () => {
    const { t, state } = await executing();
    const revoke = await change(t, "revoke");
    const cleanup = vi
      .spyOn(stack.built.deviceHub.sessionHandler!, "onOffline")
      .mockRejectedValueOnce(new Error("transient"));
    expect((await revoke.commit(left)).status).toBe(200);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(await t.read()).toMatchObject({ revoked: true, revocations: 1, connection: null });
    expect(await state()).toEqual({ session: "running", turn: "running" });
    expect(await stack.peer.built.core.jobs.drain("device.reconcile_sessions")).toBeGreaterThanOrEqual(1);
    expect(await state()).toEqual({ session: "failed", turn: "failed" });
    expect(await stack.peer.built.core.jobs.drain("device.reconcile_sessions")).toBe(0);
    expect(await t.read()).toMatchObject({ revocations: 1 });
  });
});

describe("lock ordering", () => {
  replicas();

  /** Wait at the first writer's real uncommitted audit row. The other replica
   * must actually queue in PostgreSQL before either operation can finish. */
  for (const [a, b] of [
    ["rotate", "rotate"],
    ["replace", "replace"],
    ["rotate", "replace"],
    ["replace", "rotate"],
    ["rotate", "revoke"],
    ["revoke", "rotate"],
    ["replace", "revoke"],
    ["revoke", "replace"],
  ] as const) {
    it(`serializes ${a} then ${b} against a common generation`, async () => {
      const t = await fixture();
      const first = await change(t, a),
        second = await change(t, b);
      const audit = stack.built.core.audit;
      const record = audit.record.bind(audit);
      const gate = Promise.withResolvers<void>();
      let pid = 0;
      vi.spyOn(audit, "record").mockImplementation(async (tx, event) => {
        await record(tx, event);
        if (event.action !== first.action || event.deviceId !== t.id) return;
        const rows = await tx.execute(sql`select pg_backend_pid() as pid`);
        pid = Number(rows.rows[0]?.pid);
        await gate.promise;
      });
      const run = first.commit(left);
      let contender: ReturnType<typeof second.commit> | undefined;
      try {
        await eventually(async () => pid > 0);
        contender = second.commit(right);
        await eventually(
          async () =>
            (
              await db.query(
                "select exists(select from pg_stat_activity where $1=any(pg_blocking_pids(pid))) as blocked",
                [pid],
              )
            ).rows[0].blocked,
        );
        expect(await t.read()).toMatchObject({
          generation: 1,
          revoked: false,
          bound: 1,
          rotated: 0,
          revocations: 0,
        });
      } finally {
        gate.resolve();
        await Promise.allSettled([run, contender]);
      }
      expect((await run).status).toBe(200);
      expect((await contender).status).toBe(b === "revoke" ? 200 : b === "rotate" ? 401 : 400);
      const revoked = a === "revoke" || b === "revoke";
      expect(await t.read()).toMatchObject({
        revoked,
        generation: b === "revoke" ? 3 : 2,
        bound: a === "replace" ? 2 : 1,
        rotated: a === "rotate" ? 1 : 0,
        revocations: revoked ? 1 : 0,
      });
      const denied = async (d: SignedTestDevice) =>
        expect((await left.request("POST", `${devices}/token`, await exchangeAnswer(d))).status).toBe(401);
      await denied(t.who);
      if (second.next) await denied(second.next);
      if (first.next) {
        if (revoked) await denied(first.next);
        else await connect(first.next, await exchange(first.next));
      }
    }, 15000);
  }
});
