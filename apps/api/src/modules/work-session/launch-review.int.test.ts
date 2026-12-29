import { randomUUID } from "node:crypto";
import type { WorkLaunchSource } from "@ocw/contracts";
import { createTenantDb, type Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { keysFixture } from "../../testing-keys";
import { ok } from "../../testing-tool-approvals";
import { launchChat, launchEffects, launchProject } from "../../testing-work-launch";
import { pairDevice } from "../../testing-workzone";
import {
  consumeLaunchReview,
  expireLaunchReviews,
  loadLaunchReview,
  rejectLaunchReview,
  saveLaunchReview,
} from "./launch-review";
import type { WorkSessionActor } from "./start";

const fixture = keysFixture();
let world: Awaited<ReturnType<typeof launchProject>>;
let channel: WorkLaunchSource;
beforeAll(async () => {
  const f = fixture();
  world = await launchProject(f);
  const row = await ok(
    f.victor.request("POST", "/api/v1/channels", { name: randomUUID(), visibility: "private" }),
  );
  channel = { kind: "channel", conversationId: String(row.id) };
}, 120_000);
afterAll(async () => {
  await world?.device.close();
});

const deps = () => fixture().stack.built;
function creator(): WorkSessionActor {
  const f = fixture();
  return { organizationId: f.orgA, userId: f.victorId, clientKind: "web" };
}
function run<T>(action: (tx: Tx) => Promise<T>, as = creator()) {
  return deps().core.db.withTenant(as, action);
}
function draft(source = channel) {
  const f = fixture();
  return {
    operationId: randomUUID(),
    source,
    deviceId: world.deviceId,
    projectId: world.projectId,
    runtime: "claude-code" as const,
    settings: { model: "sonnet", permissionMode: "default" as const },
    task: "Describe the next step",
    readerIds: [f.victorId, world.host.userId, f.samId],
  };
}
async function personalReview() {
  const f = fixture(),
    chat = await launchChat(f);
  await chat.grant({ kind: "user", id: world.host.userId }, "view");
  const share = await chat.grant({ kind: "user", id: f.samId }, "chat");
  await chat.send(f.victor, "Review first.");
  return { chat, share, input: { ...draft(chat.source), summary: "Keep the final edit." } };
}
function state(operationId: string, as = creator()) {
  return run(
    async (tx) =>
      (
        await tx.execute(sql`select state,protected_input is not null as retained,
   length(fingerprint)=64 as bound,expires_at<=created_at+interval '10 minutes' as limited
   from app.work_launch_reviews where operation_id=${operationId}`)
      ).rows,
    as,
  );
}
const pending = [{ state: "pending", retained: true, bound: true, limited: true }];
const save = (input: unknown, as = creator(), expiresAt?: string) =>
  run((tx) => saveLaunchReview(deps(), tx, as, input, expiresAt), as);
async function saved(input: unknown, as = creator(), expiresAt?: string) {
  const r = await save(input, as, expiresAt);
  if (!r) throw new Error("Expected an eligible review");
  return r;
}
const load = (ref: unknown, as = creator()) => run((tx) => loadLaunchReview(deps(), tx, as, ref), as);
const consume = (ref: unknown, as = creator()) => run((tx) => consumeLaunchReview(deps(), tx, as, ref), as);
const closed = (status: string) => [{ state: status, retained: false, bound: true, limited: true }];
it("saves one protected final edit for the requester without publishing the draft", async () => {
  const f = fixture(),
    { input } = await personalReview();
  const before = await launchEffects(f);
  const review = await saved(input);
  expect(review.summary === input.summary).toBe(true);
  expect(await state(input.operationId)).toEqual(pending);
  const { rows } = await f.su.query(
    `select position($2 in to_jsonb(r)::text)=0 and position($3 in to_jsonb(r)::text)=0 as private
   from app.work_launch_reviews r where r.id=$1`,
    [review.reviewId, input.task, input.summary],
  );
  expect(rows).toEqual([{ private: true }]);
  expect((await load(review.ref))?.summary === input.summary).toBe(true);
  const duplicate = await saved(input);
  expect(duplicate.ref).toEqual(review.ref);
  expect(duplicate.sessionId).toBe(review.sessionId);
  expect(duplicate.expiresAt).toBe(review.expiresAt);
  expect(await save({ ...input, summary: "Another edit." })).toBeNull();
  expect(await launchEffects(f)).toEqual(before);
});

it("separates the host decision, actor, tenant and server-verified client from review authority", async () => {
  const f = fixture(),
    input = draft(),
    actor = creator();
  const { ref } = await saved(input);
  for (const other of [
    { ...actor, userId: world.host.userId },
    { ...actor, userId: f.samId },
    { ...actor, userId: f.eveId, organizationId: f.orgB },
  ]) {
    expect(await state(input.operationId, other)).toEqual([]);
    expect(await load(ref, other)).toBeNull();
    expect(await consume(ref, other)).toBeNull();
    expect(await run((tx) => loadLaunchReview(deps(), tx, actor, ref), other)).toBeNull();
    expect(await run((tx) => saveLaunchReview(deps(), tx, actor, draft()), other)).toBeNull();
  }
  const forged = { ...actor, clientKind: "desktop", verifiedOriginDeviceId: world.deviceId };
  expect(await save(draft(), forged)).toBeNull();
  for (const other of [forged, { ...actor, clientKind: "mobile" }, { ...actor, clientKind: "desktop" }]) {
    expect(await load(ref, other)).toBeNull();
    expect(await consume(ref, other)).toBeNull();
  }
  for (const change of [
    { operationId: randomUUID() },
    { reviewId: randomUUID() },
    { revision: 2 },
    { fingerprint: "c".repeat(64) },
    { originDeviceId: world.deviceId },
    { userId: world.host.userId },
  ]) {
    expect(await consume({ ...ref, ...change })).toBeNull();
  }
  expect(await state(input.operationId)).toEqual(pending);
  expect((await load(ref))?.ref).toEqual(ref);
});

it("keeps a verified desktop proof distinct from an unpaired desktop", async () => {
  const f = fixture(),
    actor = { ...creator(), clientKind: "desktop" };
  const { deviceId } = await pairDevice(f.stack, f.victor, "Requester");
  const verified = { ...actor, verifiedOriginDeviceId: deviceId };
  const unpaired = await saved(draft(), actor);
  expect(unpaired.originDeviceId).toBeNull();
  expect(unpaired.originSource).toBe("unpaired");
  expect(await load(unpaired.ref, verified)).toBeNull();
  const review = await saved(draft(), verified);
  expect(review.originDeviceId).toBe(deviceId);
  expect(await load(review.ref, actor)).toBeNull();
  expect((await load(review.ref, verified))?.ref).toEqual(review.ref);
  await f.su.query("update app.devices set revoked_at=now() where id=$1", [deviceId]);
  expect(await consume(review.ref, verified)).toBeNull();
  expect(await state(review.operationId)).toEqual(closed("rejected"));
});

it("rechecks the source before returning protected text and permanently retires stale reviews", async () => {
  const f = fixture(),
    { chat, share, input } = await personalReview();
  const first = await saved(input);
  const second = await saved({ ...input, operationId: randomUUID() });
  await chat.send(f.victor, "Update the source.");
  expect(await load(first.ref)).toBeNull();
  expect(await state(first.operationId)).toEqual(closed("rejected"));
  expect(await save(input)).toBeNull();
  await chat.revoke(share);
  expect(await consume(second.ref)).toBeNull();
  expect(await state(second.operationId)).toEqual(closed("rejected"));
});

it("retires an abandoned review and honors an earlier admission deadline", async () => {
  const declined = await saved(draft());
  expect(await run((tx) => rejectLaunchReview(tx, creator(), declined.ref))).toBe(true);
  expect(await run((tx) => rejectLaunchReview(tx, creator(), declined.ref))).toBe(false);
  expect(await state(declined.operationId)).toEqual(closed("rejected"));
  expect(await save(draft(), creator(), new Date(0).toISOString())).toBeNull();
  const expiredAt = await run(async (tx) => {
    const { rows } = await tx.execute<{ deadline: string }>(
      sql`select (clock_timestamp()+interval '3 seconds')::text as deadline`,
    );
    return new Date(rows[0]!.deadline).toISOString();
  });
  const review = await saved(draft(), creator(), expiredAt);
  const other = await saved(draft(), creator(), expiredAt);
  expect(review.expiresAt).toBe(expiredAt);
  const db = deps().core.db,
    f = fixture();
  await run(async (tx) => {
    await tx.execute(
      sql`select pg_sleep(greatest(0,extract(epoch from ${expiredAt}::timestamptz-clock_timestamp())))`,
    );
    expect(await consumeLaunchReview(deps(), tx, creator(), review.ref)).toBeNull();
  });
  expect(
    await db.withTenant({ organizationId: f.orgA, userId: world.host.userId }, expireLaunchReviews),
  ).toBe(0);
  expect(await db.withTenant({ organizationId: f.orgB, userId: null }, expireLaunchReviews)).toBe(0);
  expect(await db.withTenant({ organizationId: f.orgA, userId: null }, expireLaunchReviews)).toBe(1);
  expect(await db.withTenant({ organizationId: f.orgA, userId: null }, expireLaunchReviews)).toBe(0);
  expect(await state(other.operationId)).toEqual(closed("expired"));
  expect(await state(review.operationId)).toEqual(closed("expired"));
  expect(await consume(review.ref)).toBeNull();
});

it("rejects a changed live destination even when the original device reconnects", async () => {
  const review = await saved(draft());
  const connect = (tx: Tx, id: string) =>
    tx.execute(sql`update app.devices set current_connection_id=${id} where id=${world.deviceId}`);
  // In one transaction: the hub closes a socket whose connection it sees replaced, and later tests need this one.
  await run(async (tx) => {
    const { rows } = await tx.execute<{ id: string }>(
      sql`select current_connection_id as id from app.devices where id=${world.deviceId}`,
    );
    await connect(tx, randomUUID());
    expect(await consumeLaunchReview(deps(), tx, creator(), review.ref)).toBeNull();
    await connect(tx, rows[0]!.id);
  });
  expect(await state(review.operationId)).toEqual(closed("rejected"));
  expect(await load(review.ref)).toBeNull();
});

it("restores the review and rolls back the session and its real platform notice together", async () => {
  const f = fixture(),
    { input } = await personalReview(),
    review = await saved(input);
  const before = await launchEffects(f),
    conversationId = randomUUID(),
    messageId = randomUUID();
  await expect(
    run(async (tx) => {
      const receipt = await consumeLaunchReview(deps(), tx, creator(), review.ref);
      expect(receipt?.sessionId).toBe(review.sessionId);
      await tx.execute(sql`insert into app.conversations(id,organization_id,kind,name)
    values (${conversationId},${f.orgA},'work_session','Session')`);
      await tx.execute(sql`insert into app.work_sessions(id,organization_id,conversation_id,project_id,device_id,title,visibility,created_by)
    values(${review.sessionId},${f.orgA},${conversationId},${world.projectId},${world.deviceId},'Session','people',${f.victorId})`);
      await tx.execute(sql`insert into app.work_session_grants(organization_id,work_session_id,subject_kind,subject_id,granted_by)
    values (${f.orgA},${review.sessionId},'user',${f.samId},${f.victorId})`);
      const { rows } = await tx.execute(sql`select app.post_work_launch(${review.reviewId},${messageId},
    (select max(seq)+1 from app.messages where conversation_id=${input.source.conversationId})) as generation`);
      expect(rows[0]?.generation).toBeTruthy();
      const binding = await tx.execute(
        sql`select initiator_id from app.work_launch_origins where work_session_id=${review.sessionId}`,
      );
      expect(binding.rows).toEqual([{ initiator_id: f.victorId }]);
      throw new Error("Activation rolled back");
    }),
  ).rejects.toThrow("Activation rolled back");
  expect(await state(input.operationId)).toEqual(pending);
  expect(await launchEffects(f)).toEqual(before);
  const data = await f.su.query(
    "select 1 from app.conversations where id=$1 union all select 1 from app.work_launch_origins where message_id=$2",
    [conversationId, messageId],
  );
  expect(data.rows).toEqual([]);
  expect((await load(review.ref))?.ref).toEqual(review.ref);
});

it("saves one operation and admits one consumer across independent application pools", async () => {
  const f = fixture(),
    input = draft(),
    other = createTenantDb(f.stack.db.appUrl);
  try {
    const [review, copy] = await Promise.all([
      saved(input),
      other.withTenant(creator(), (tx) => saveLaunchReview(deps(), tx, creator(), input)),
    ]);
    expect(copy?.ref).toEqual(review.ref);
    const before = await launchEffects(f);
    const answers = await Promise.all([
      consume(review.ref),
      other.withTenant(creator(), (tx) => consumeLaunchReview(deps(), tx, creator(), copy!.ref)),
    ]);
    expect(answers.map((a) => a?.sessionId).filter(Boolean)).toEqual([review.sessionId]);
    expect(await state(input.operationId)).toEqual(closed("consumed"));
    expect(await consume(review.ref)).toBeNull();
    expect(await save(input)).toBeNull();
    expect(await launchEffects(f)).toEqual(before);
  } finally {
    await other.close();
  }
});
