import { randomUUID } from "node:crypto";
import * as contracts from "@ocw/contracts";
import * as protocol from "@ocw/protocol";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import type { FakeDevice } from "../../testing-device";
import { connectWithProject, pairDevice } from "../../testing-workzone";
import type { DeviceRef } from "../device";
import type { WorkSessionService } from "./service";

let stack: TestStack;
let seed: pg.Client;
let owner: TestClient;
let device: FakeDevice;
let ref: DeviceRef;
let projectId: string;
const other = { organizationId: randomUUID(), ownerUserId: randomUUID(), deviceId: randomUUID() };
const sha = "abcd".repeat(10);
const commit = { kind: "commit" as const, baseSha: sha };
const started = {
  type: "session.started" as const,
  runtime: "claude-code" as const,
  model: "synthetic",
  permissionMode: "default",
};
const service = () => stack.built.deviceHub.sessionHandler as unknown as WorkSessionService;

beforeAll(async () => {
  stack = await startTestStack();
  seed = new pg.Client({ connectionString: stack.db.superuserUrl });
  await seed.connect();
  owner = new TestClient(stack.baseUrl);
  const setup = await owner.request("POST", "/api/v1/setup", {
    token: TEST_SETUP_TOKEN,
    name: "Owner",
    email: "checkout.owner@example.test",
    password: "test-setup-only-password",
    orgName: "Checkout fixtures",
  });
  expect(setup.status).toBe(200);
  const pair = await pairDevice(stack, owner, "Fixture");
  ref = {
    deviceId: pair.deviceId,
    organizationId: (setup.body!.organization as { id: string }).id,
    ownerUserId: (setup.body!.user as { id: string }).id,
  };
  const observedHello = vi.spyOn(stack.built.deviceHub.sessionHandler!, "onHello");
  try {
    ({ device, projectId } = await connectWithProject(stack, owner, pair.token, {
      localId: "lp_checkout",
      name: "Fixture project",
    }));

    const admitted = observedHello.mock.calls[0]?.[0];
    if (!admitted) throw new Error("Missing authenticated device hello");
    expect(Object.isFrozen(admitted)).toBe(true);
    expect(admitted).toMatchObject(ref);
    ref = admitted;
  } finally {
    observedHello.mockRestore();
  }
  await seed.query("insert into auth.organization (id,name,slug) values ($1,'Second',$2)", [
    other.organizationId,
    other.organizationId,
  ]);
  await seed.query("insert into auth.user (id,name,email) values ($1,'Peer',$2)", [
    other.ownerUserId,
    `${other.ownerUserId}@example.test`,
  ]);
  await seed.query(
    "insert into app.org_members (organization_id,user_id,display_name,role) values ($1,$2,'Peer','developer')",
    [other.organizationId, other.ownerUserId],
  );
  await seed.query(
    "insert into app.devices (id,organization_id,owner_user_id,name,platform,token_hash) values ($1,$2,$3,'Other','linux',$4)",
    [other.deviceId, other.organizationId, other.ownerUserId, randomUUID()],
  );
}, 180_000);
afterAll(async () => {
  await device?.close();
  await seed?.end();
  await stack?.stop();
});

async function start() {
  const response = await owner.request("POST", "/api/v1/work-sessions", {
    projectId,
    runtime: "claude-code",
  });
  expect(response.status).toBe(200);
  const sessionId = response.body!.id as string;
  const cmd = await device.command("session.start", sessionId);
  return { sessionId, startCommandId: cmd.id };
}
type Attempt = Awaited<ReturnType<typeof start>>;
function report(attempt: Attempt, checkout: unknown = commit, localSeq = 1) {
  return {
    type: "event",
    sessionId: attempt.sessionId,
    localSeq,
    event: {
      ...started,
      startCommandId: attempt.startCommandId,
      checkout,
      runtimeSessionId: "fixture-runtime",
    },
  } as contracts.EventFrame;
}
// Model the connection-scoped binding installed by the hub only after sending this exact start.
function grant(attempt: Attempt) {
  return { version: 1 as const, startCommandId: attempt.startCommandId };
}
async function state(id: string, actor = ref) {
  return stack.built.core.db.withTenant(
    { organizationId: actor.organizationId, userId: actor.ownerUserId },
    async (tx) => {
      const result =
        await tx.execute(sql`select checkout_admission as admission,last_local_seq::text as cursor,runtime_session_id as runtime,
      (select coalesce(jsonb_agg(payload->'event'),'[]') from app.stream_events
       where stream_id='ws:' || s.id and payload->'event'->>'type'='session.started') as published,
      (select count(*)::int from app.audit_events where session_id=s.id::text and action='work_session.checkout_admitted') as audits
      from app.work_sessions s where s.id=${id}`);
      return result.rows;
    },
  );
}

it("shares the checkout type with protocol and requires an exact paired start id and revision", () => {
  const attempt = { sessionId: randomUUID(), startCommandId: randomUUID() };
  expect(protocol.EventFrame).toBe(contracts.EventFrame);
  expect(protocol.SessionEvent).toBe(contracts.SessionEvent);
  expect(protocol.DEVICE_CHECKOUT_VERSION).toBe(1);
  expect(protocol.CheckoutAdmission).toBe(contracts.CheckoutAdmission);
  expect(protocol.EventFrame.parse(report(attempt))).toEqual(report(attempt));
  expect(protocol.SessionEvent.parse(started)).toEqual(started);
  for (const event of [
    { ...started, checkout: commit },
    { ...started, startCommandId: attempt.startCommandId },
    { ...started, startCommandId: "wrong", checkout: commit },
    ...[
      null,
      {},
      { kind: "unknown" },
      { kind: "unborn", baseSha: sha },
      { ...commit, baseSha: sha.slice(1) },
      { ...commit, baseSha: "x".repeat(64) },
      { ...commit, path: "private" },
    ].map((checkout) => ({ ...started, checkout, startCommandId: attempt.startCommandId })),
  ])
    expect(protocol.SessionEvent.safeParse(event).success).toBe(false);
});

it.each([commit, { kind: "commit", baseSha: "b".repeat(64) }, { kind: "unborn" }, { kind: "non_git" }])(
  "admits one verified $kind observation, redacts it from readers and ignores duplicate and conflicting deliveries",
  async (checkout) => {
    const attempt = await start();
    const current = () => true;
    const link = grant(attempt);
    const observed = report(attempt, checkout);
    expect(await service().onEvent(ref, observed, current, link)).toBe(1);
    const expected = [
      {
        admission: checkout,
        cursor: "1",
        runtime: "fixture-runtime",
        published: [{ ...started, runtimeSessionId: "fixture-runtime" }],
        audits: 1,
      },
    ];
    expect(await state(attempt.sessionId)).toEqual(expected);
    expect(await state(attempt.sessionId, other)).toEqual([]);
    for (const again of [
      observed,
      report(attempt, checkout, 2),
      report(attempt, { kind: "commit", baseSha: "d".repeat(40) }, 3),
    ]) {
      expect(await service().onEvent(ref, again, current, link)).toBeUndefined();
      expect(await state(attempt.sessionId)).toEqual(expected);
    }
    const detail = await owner.request("GET", `/api/v1/work-sessions/${attempt.sessionId}`);
    expect(detail.status).toBe(200);
    const visible = JSON.stringify(detail.body);
    for (const secret of [
      "checkoutAdmission",
      "checkout_admission",
      "startCommandId",
      attempt.startCommandId,
      "baseSha",
    ])
      expect(visible.includes(secret)).toBe(false);
    device.ack(attempt.startCommandId);
  },
);

it("leaves both the cursor and runtime untouched for unnegotiated, stale, forged, cross-device or foreign reports", async () => {
  const attempt = await start();
  const otherStart = await start();
  const before = await state(attempt.sessionId);
  const current = () => true;
  const frame = report(attempt);
  const live = grant(attempt);
  const stale = { ...attempt, startCommandId: otherStart.startCommandId };
  const results = [
    await service().onEvent(ref, frame, current),
    await service().onEvent(ref, frame, undefined, live),
    await service().onEvent(ref, { ...frame, localSeq: undefined }, current, live),
    await service().onEvent(
      ref,
      {
        ...frame,
        event: { ...started, runtime: "codex", checkout: commit, startCommandId: live.startCommandId },
      },
      current,
      live,
    ),
    await service().onEvent(ref, frame, () => false, live),
    await service().onEvent(ref, frame, current, grant(otherStart)),
    await service().onEvent(ref, report(stale), current, grant(stale)),
    await service().onEvent(ref, report(attempt, { ...commit, url: "private" }), current, live),
    await service().onEvent({ ...ref, deviceId: randomUUID() }, frame, current, live),
    await service().onEvent({ ...ref, ownerUserId: randomUUID() }, frame, current, live),
    await service().onEvent(other, frame, current, live),
  ];
  expect(results.every((result) => result === undefined)).toBe(true);
  expect(await state(attempt.sessionId)).toEqual(before);
  expect(await service().onEvent(ref, frame, current, live)).toBe(1);
  device.ack(attempt.startCommandId);
  device.ack(otherStart.startCommandId);
});

it("refuses to backfill a legacy start or a resume, a displaced command, and a different project", async () => {
  const current = () => true;
  const legacy = await start();
  await service().onEvent(
    ref,
    { type: "event", sessionId: legacy.sessionId, localSeq: 1, event: started },
    current,
  );
  const old = await state(legacy.sessionId);
  expect(old[0]).toMatchObject({ admission: null, cursor: "1", published: [started] });
  expect(await service().onEvent(ref, report(legacy, commit, 2), current, grant(legacy))).toBeUndefined();
  expect(await state(legacy.sessionId)).toEqual(old);
  device.ack(legacy.startCommandId);
  for (const update of [
    'update app.device_commands set payload=payload || \'{"resumeRuntimeSessionId":"resume"}\' where id=$1',
    'update app.device_commands set payload=payload || \'{"projectLocalId":"different"}\' where id=$1',
    "update app.device_commands set payload=payload - 'checkoutProjectId' where id=$1",
    "update app.device_commands set status='failed' where id=$1",
    "insert into app.device_commands(organization_id,device_id,work_session_id,kind) select organization_id,device_id,work_session_id,'session.start' from app.device_commands where id=$1",
  ]) {
    const attempt = await start();
    await seed.query(update, [attempt.startCommandId]);
    const before = await state(attempt.sessionId);
    expect(await service().onEvent(ref, report(attempt), current, grant(attempt))).toBeUndefined();
    expect(await state(attempt.sessionId)).toEqual(before);
    device.ack(attempt.startCommandId);
  }
});
