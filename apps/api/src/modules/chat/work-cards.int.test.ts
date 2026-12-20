import { randomUUID } from "node:crypto";
import {
  type AgentCard,
  AiChatSnapshot,
  MessagePage,
  WorkLaunchReview,
  type WorkLaunchSource,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { FakeCellPlugin } from "../../../../../e2e/support/fake-cell-plugin";
import { forbidden, notFound } from "../../lib/errors";
import { keysFixture } from "../../testing-keys";
import { CELL_TOKEN, ok, seedTurn } from "../../testing-tool-approvals";
import { launchChat, launchEffects, launchProject } from "../../testing-work-launch";
import { grantWorkHost } from "../../testing-workzone";
import * as chat from "./index";
import { getMessage } from "./service";

const fixture = keysFixture();
let world: Awaited<ReturnType<typeof launchProject>>;
beforeAll(async () => {
  world = await launchProject(fixture());
}, 120_000);
afterAll(async () => {
  await world?.device.close();
});

const core = () => fixture().stack.built.core;
function run<T>(
  action: (tx: Tx) => Promise<T>,
  userId = fixture().victorId,
  organizationId = fixture().orgA,
) {
  return core().db.withTenant({ organizationId, userId, clientKind: "web" }, action);
}
async function channel() {
  const r = await ok(
    fixture().victor.request("POST", "/api/v1/channels", { name: randomUUID(), visibility: "private" }),
  );
  return String(r.id);
}
async function root(conversationId: string) {
  return String(
    (
      await ok(
        fixture().victor.request("POST", `/api/v1/conversations/${conversationId}/messages`, {
          body: "Start a thread",
        }),
      )
    ).id,
  );
}
async function reviewSource(source: WorkLaunchSource) {
  const f = fixture();
  return WorkLaunchReview.parse(
    await ok(
      f.victor.request("POST", "/api/v1/work-sessions/launch-review", {
        source,
        operationId: randomUUID(),
        projectId: world.projectId,
        deviceId: world.deviceId,
        runtime: "claude-code",
        settings: { model: "sonnet", permissionMode: "default" },
        task: "Private request",
        readerIds: [f.victorId, world.host.userId],
      }),
    ),
  );
}

async function prepare(source: WorkLaunchSource) {
  const review = await reviewSource(source);
  const { rows } = await run((tx) =>
    tx.execute<{ session_id: string }>(
      sql`select session_id from app.work_launch_reviews where id=${review.reviewId}`,
    ),
  );
  return {
    kind: "launch",
    source,
    operationId: review.operationId,
    reviewId: review.reviewId,
    sessionId: rows[0]!.session_id,
  } as const;
}
type Launch = Awaited<ReturnType<typeof prepare>>;
// Prepare the consuming transaction that owns the reserved session. Use
// the application role and the same SQL transitions as the launch service.
async function reserve(tx: Tx, b: Launch) {
  const f = fixture(),
    id = randomUUID();
  const { rows } = await tx.execute(
    sql`update app.work_launch_reviews set state='consumed' where id=${b.reviewId} and state='pending' returning state`,
  );
  expect(rows).toEqual([{ state: "consumed" }]);
  await tx.execute(sql`insert into app.conversations(id,organization_id,kind,name)
 values (${id},${f.orgA},'work_session','Private session')`);
  await tx.execute(sql`insert into app.work_sessions(id,organization_id,conversation_id,project_id,device_id,title,visibility,created_by)
 values(${b.sessionId},${f.orgA},${id},${world.projectId},${world.deviceId},'Private session','owner',${f.victorId})`);
}
const activate = (b: Launch) =>
  run(async (tx) => {
    await reserve(tx, b);
    return chat.postWorkCard(core(), tx, b);
  });

it("creates a system reply under exactly the approved root and accounts for both stream positions", async () => {
  const f = fixture(),
    conversationId = await channel(),
    threadRootId = await root(conversationId);
  const b = await prepare({ kind: "thread", conversationId, threadRootId });
  const reply = await activate(b);
  expect(reply.created).toBe(true);
  const { rows } = await f.su.query(
    `select m.id,m.author_kind,m.author_id,m.thread_id,m.body,m.seq::int,
 o.initiator_id,o.generation,o.work_session_id,o.version,root.reply_count,root.last_reply_at=m.created_at as current
 from app.messages m join app.work_launch_origins o on o.message_id=m.id
 join app.messages root on root.id=m.thread_id where m.conversation_id=$1`,
    [conversationId],
  );
  expect(rows).toEqual([
    {
      id: reply.messageId,
      author_kind: "system",
      author_id: null,
      thread_id: threadRootId,
      body: "Work Zone update",
      seq: reply.seq,
      initiator_id: f.victorId,
      generation: reply.generation,
      work_session_id: b.sessionId,
      version: 1,
      reply_count: 1,
      current: true,
    },
  ]);
  const events = await f.su.query(
    "select type,seq::int,payload from app.stream_events where stream_id=$1 and seq >= $2 order by seq",
    [`conv:${conversationId}`, reply.seq],
  );
  expect(events.rows).toMatchObject([
    {
      type: "message.created",
      seq: reply.seq,
      payload: {
        message: {
          id: reply.messageId,
          authorKind: "system",
          authorId: null,
          body: "Work Zone update",
          threadId: threadRootId,
          seq: reply.seq,
        },
        workCard: { messageId: reply.messageId },
      },
    },
    { type: "thread.updated", seq: reply.seq + 1, payload: { rootId: threadRootId, replyCount: 1 } },
  ]);
  expect(events.rows[0].payload.message).not.toHaveProperty("card");
  expect(events.rows[0].payload.workCard).toEqual({ messageId: reply.messageId });
  const wire = JSON.stringify(events.rows);
  for (const marker of [
    b.sessionId,
    b.operationId,
    b.reviewId,
    reply.generation,
    world.deviceId,
    "Team files",
    "Private request",
    "Private session",
    f.victorId,
  ])
    expect(wire.includes(marker)).toBe(false);
});

const post = (b: chat.WorkCardBinding, userId?: string, org?: string) =>
  run((tx) => chat.postWorkCard(core(), tx, b), userId, org);
// An artifact on another person's device is visible only under a live
// admission. Start these two publications through the actual grant and
// reviewed activation path, including the initial system notice.
async function activateResult(source: WorkLaunchSource) {
  const f = fixture();
  await grantWorkHost(f.stack, world.host.client, {
    deviceId: world.deviceId,
    projectId: world.projectId,
    runtime: "claude-code",
    maxMode: "default",
  });
  const { operationId, reviewId, revision, fingerprint } = await reviewSource(source);
  const start = await ok(
    f.victor.request("POST", "/api/v1/work-sessions", {
      operationId,
      origin: { operationId, reviewId, revision, fingerprint, confirmed: true },
    }),
  );
  const b = { kind: "launch", source, operationId, reviewId, sessionId: String(start.id) } as const;
  return { b, receipt: await post(b) };
}

const unavailable = { statusCode: 404 };
async function effects(conversationId: string) {
  const { rows } = await fixture().su.query(
    `select
 (select count(*)::int from app.messages where conversation_id=$1 and author_kind='system') notices,
 (select count(*)::int from app.work_launch_origins where conversation_id=$1) launches,
 (select count(*)::int from app.work_result_cards where conversation_id=$1) results,
 (select count(*)::int from app.stream_events where stream_id='conv:'||$1::text and payload ? 'workCard') invalidations,
 (select count(*)::int from app.audit_events where action='work_card.post' and metadata->>'conversationId'=$1::text) audits`,
    [conversationId],
  );
  return rows[0];
}

it("creates one top-level notice and returns that exact receipt on duplicate submissions", async () => {
  const f = fixture(),
    conversationId = await channel();
  await ok(
    f.victor.request("POST", `/api/v1/channels/${conversationId}/members`, { kind: "user", id: f.luisId }),
  );
  const b = await prepare({ kind: "channel", conversationId });
  await expect(post(b)).rejects.toMatchObject(unavailable);
  const first = await run(async (tx) => {
    await reserve(tx, b);
    const created = await chat.postWorkCard(core(), tx, b);
    expect(await chat.postWorkCard(core(), tx, b)).toEqual({ ...created, created: false });
    return created;
  });
  expect(first.created).toBe(true);
  for (const retry of await Promise.all([post(b), post(b)]))
    expect(retry).toEqual({ ...first, created: false });
  const page = await ok(f.victor.request("GET", `/api/v1/conversations/${conversationId}/messages`));
  expect(page.messages).toMatchObject([
    {
      id: first.messageId,
      threadId: null,
      replyCount: 0,
      body: "Work Zone update",
      authorId: null,
      authorKind: "system",
    },
  ]);
  expect(MessagePage.parse(page).messages[0]?.card?.workCard).toEqual({
    kind: "launch",
    sessionId: b.sessionId,
    generation: first.generation,
    initiatorId: f.victorId,
  });
  const restricted = await ok(f.luis.request("GET", `/api/v1/conversations/${conversationId}/messages`));
  expect(restricted.messages).toMatchObject([{ id: first.messageId, body: "Work Zone update" }]);
  expect(restricted.messages[0]).not.toHaveProperty("card");
  for (const fact of [b.sessionId, first.generation, "Private session", "Team Mac"])
    expect(JSON.stringify(restricted).includes(fact)).toBe(false);
  expect(await effects(conversationId)).toEqual({
    notices: 1,
    launches: 1,
    results: 0,
    invalidations: 1,
    audits: 1,
  });
  const audit = await f.su.query(
    "select user_id,resource_id,metadata from app.audit_events where action='work_card.post' and resource_id=$1",
    [first.messageId],
  );
  expect(audit.rows).toEqual([
    {
      user_id: f.victorId,
      resource_id: first.messageId,
      metadata: { conversationId, operationId: b.operationId },
    },
  ]);
  for (const change of [
    { operationId: randomUUID() },
    { reviewId: randomUUID() },
    { sessionId: randomUUID() },
    { actorId: f.victorId },
    { source: { kind: "channel" as const, conversationId: await channel() } },
  ])
    await expect(post({ ...b, ...change })).rejects.toMatchObject(unavailable);
  await expect(post(b, world.host.userId)).rejects.toMatchObject(unavailable);
  await expect(post(b, f.eveId, f.orgB)).rejects.toMatchObject(unavailable);
});

it("rolls back the root count, sequence, review and audit together, including a rejected substitution", async () => {
  const conversationId = await channel(),
    threadRootId = await root(conversationId),
    other = await root(conversationId);
  const b = await prepare({ kind: "thread", conversationId, threadRootId });
  const before = await effects(conversationId);
  const nextSeq = (await run((tx) => core().realtime.lastSeq(tx, `conv:${conversationId}`))) + 1;
  for (const change of [
    { source: { kind: "thread" as const, conversationId, threadRootId: other } },
    { source: { kind: "channel" as const, conversationId } },
    { sessionId: randomUUID() },
    { operationId: randomUUID() },
  ]) {
    await expect(
      run(async (tx) => {
        await reserve(tx, b);
        return chat.postWorkCard(core(), tx, { ...b, ...change });
      }),
    ).rejects.toMatchObject(unavailable);
  }
  await expect(
    run(async (tx) => {
      await reserve(tx, b);
      await chat.postWorkCard(core(), tx, b);
      throw new Error("Roll back activation");
    }),
  ).rejects.toThrow("Roll back activation");
  expect(await effects(conversationId)).toEqual(before);
  expect((await activate(b)).seq).toBe(nextSeq);
  const result = await fixture().su.query("select reply_count from app.messages where id=$1", [threadRootId]);
  expect(result.rows).toEqual([{ reply_count: 1 }]);
});

it("serializes concurrent launches to a shared root without skipping a stream position", async () => {
  const conversationId = await channel(),
    threadRootId = await root(conversationId);
  const source = { kind: "thread", conversationId, threadRootId } as const;
  const left = await prepare(source),
    right = await prepare(source);
  const before = await run((tx) => core().realtime.lastSeq(tx, `conv:${conversationId}`));
  const receipts = await Promise.all([activate(left), activate(right)]);
  expect(receipts.map((r) => r.seq).sort((a, b) => a - b)).toEqual([before + 1, before + 3]);
  expect(receipts[0].generation).not.toBe(receipts[1].generation);
  const rows = await fixture().su.query("select reply_count from app.messages where id=$1", [threadRootId]);
  expect(rows.rows).toEqual([{ reply_count: 2 }]);
  expect(await effects(conversationId)).toEqual({
    notices: 2,
    launches: 2,
    results: 0,
    invalidations: 2,
    audits: 2,
  });
});

it("rechecks a changed root and revoked posting permission in the consuming transaction", async () => {
  const f = fixture(),
    conversationId = await channel(),
    threadRootId = await root(conversationId);
  const b = await prepare({ kind: "thread", conversationId, threadRootId });
  await ok(f.victor.request("PATCH", `/api/v1/messages/${threadRootId}`, { body: "A new root revision" }));
  await expect(activate(b)).rejects.toMatchObject(unavailable);
  const fresh = await prepare({ kind: "channel", conversationId });
  const rule = randomUUID();
  await f.su.query(
    "insert into app.permission_rules (id,organization_id,subject_kind,subject_id,permission,effect) values ($1,$2,'user',$3,'channel.post','deny')",
    [rule, f.orgA, f.victorId],
  );
  try {
    await expect(activate(fresh)).rejects.toMatchObject(unavailable);
  } finally {
    await f.su.query("delete from app.permission_rules where id=$1", [rule]);
  }
  expect(await effects(conversationId)).toEqual({
    notices: 0,
    launches: 0,
    results: 0,
    invalidations: 0,
    audits: 0,
  });
});

// Seed only the completed publisher state. Chat never publishes bytes, grants
// recipients access or changes artifact policy on behalf of a poster.
async function publishedLaunchArtifact(
  f: ReturnType<typeof fixture>,
  world: Awaited<ReturnType<typeof launchProject>>,
  sessionId: string,
) {
  await f.su.query(
    `insert into app.work_zone_policies(organization_id,artifact_storage_mode,artifact_policy_revision)
  values($1,'encrypted_only',2) on conflict(organization_id) do update set artifact_storage_mode='encrypted_only',
  artifact_policy_revision=app.work_zone_policies.artifact_policy_revision+1
  where app.work_zone_policies.artifact_storage_mode<>'encrypted_only'`,
    [f.orgA],
  );
  const {
    rows: [transfer],
  } = await f.stack.built.core.db.withTenant(
    { organizationId: f.orgA, userId: f.victorId, clientKind: "web" },
    (tx) =>
      tx.execute<{ id: string; artifact_id: string }>(sql`
   insert into app.session_artifact_transfers
    (organization_id,work_session_id,device_id,project_id,actor_id,operation_id,request_hash,recipient_ids,
     checkout_generation,device_generation,connection_id,selection,source,policy_revision,retention_days,expires_at,retire_at)
    select d.organization_id,${sessionId},d.id,${world.projectId},${f.victorId},uuidv7(),repeat('a',64),array[${world.host.userId}::uuid],
    uuidv7(),d.key_generation,d.current_connection_id,
    jsonb_build_object('path','receipt.txt','identity',repeat('a',43),'expiresAt',now()+interval '1 minute'),
    '{}'::jsonb,p.artifact_policy_revision,p.artifact_retention_days,now()+interval '1 minute',
    now()+p.artifact_retention_days*interval '24 hours' from app.devices d
    join app.work_zone_policies p on p.organization_id=d.organization_id where d.id=${world.deviceId}
    returning id,artifact_id`),
  );
  if (!transfer) throw new Error("Missing test publication");
  const seal = randomUUID();
  await f.su.query(
    `insert into app.device_commands(id,organization_id,work_session_id,device_id,kind,status)
  values ($1,$2,$3,$4,'session.artifact.publish','acked')`,
    [transfer.id, f.orgA, sessionId, world.deviceId],
  );
  await f.su.query(
    `insert into app.secrets(id,organization_id,name,kind,ciphertext,iv,tag)
  values ($1,$2,$3,'session_artifact_key','c','i','t')`,
    [seal, f.orgA, randomUUID()],
  );
  await f.su.query(
    `update app.session_artifact_transfers set command_id=id,key_ref=$2,attempt_id=uuidv7(),
      attempt_state='complete',attempt_generation=1,verification='verified',receipt_id=$3,ack='accepted',ack_receipt_id=$3,
      manifest=jsonb_build_object('sizeBytes',2,'contentType','text/plain','sha256',repeat('a',64),
        'checks','passed','policyRevision',policy_revision),status='published' where id=$1`,
    [transfer.id, seal, randomUUID()],
  );
  await f.su.query(
    `insert into app.session_artifacts
      (organization_id,id,version,work_session_id,transfer_id,actor_id,filename,content_type,size_bytes,sha256)
      select organization_id,artifact_id,version,work_session_id,id,actor_id,'receipt.txt','text/plain',2,repeat('a',64)
      from app.session_artifact_transfers where id=$1`,
    [transfer.id],
  );
  return transfer.artifact_id;
}

it("posts one visible result revision under a race and refuses a changed destination, actor, version or retirement", async () => {
  const f = fixture(),
    conversationId = await channel();
  const { b } = await activateResult({ kind: "channel", conversationId });
  const artifactId = await publishedLaunchArtifact(f, world, b.sessionId);
  const threadRootId = await root(conversationId);
  const result = {
    kind: "result",
    source: { kind: "thread", conversationId, threadRootId },
    operationId: randomUUID(),
    sessionId: b.sessionId,
    artifactId,
    artifactVersion: 1,
  } as const;
  for (const changed of [
    { artifactId: randomUUID() },
    { artifactVersion: 2 },
    { sessionId: randomUUID() },
    { launchMessageId: randomUUID(), launchGeneration: randomUUID() },
  ])
    await expect(post({ ...result, ...changed })).rejects.toMatchObject(unavailable);
  await expect(post(result, f.eveId, f.orgB)).rejects.toMatchObject(unavailable);
  const receipts = await Promise.all([post(result), post(result)]);
  const [posted] = receipts.filter((r) => r.created);
  expect(posted).toBeDefined();
  expect(receipts.filter((r) => !r.created)).toEqual([{ ...posted, created: false }]);
  for (const change of [
    { operationId: randomUUID() },
    { source: { kind: "channel" as const, conversationId } },
    { artifactVersion: 2 },
  ]) {
    await expect(post({ ...result, ...change })).rejects.toMatchObject(unavailable);
  }
  expect(await effects(conversationId)).toEqual({
    notices: 2,
    launches: 1,
    results: 1,
    invalidations: 2,
    audits: 2,
  });
  const event = await f.su.query("select payload from app.stream_events where stream_id=$1 and seq=$2", [
    `conv:${conversationId}`,
    posted!.seq,
  ]);
  const data = event.rows[0].payload;
  expect(data.message).toMatchObject({
    id: posted!.messageId,
    authorKind: "system",
    authorId: null,
    body: "Work Zone update",
    threadId: threadRootId,
  });
  expect(data).not.toHaveProperty("message.card");
  for (const marker of [artifactId, b.sessionId, posted!.generation, "receipt.txt"])
    expect(JSON.stringify(data).includes(marker)).toBe(false);
  await f.su.query("update app.session_artifact_transfers set retire_at=now() where artifact_id=$1", [
    artifactId,
  ]);
  await expect(post(result)).rejects.toMatchObject(unavailable);
});

// A platform notice is outside the ordinary agent-card relation. Exercise
// both public routes and a genuine optimistic agent update as a control.
it("refuses manager, user and agent edits and all ordinary card actions without changing bot cards", async () => {
  const f = fixture(),
    conversationId = await channel();
  const b = await prepare({ kind: "channel", conversationId });
  const receipt = await activate(b);
  const paths = `/api/v1/cards/${receipt.messageId}`;
  expect(
    (await f.victor.request("PATCH", `/api/v1/messages/${receipt.messageId}`, { body: "Replace me" })).status,
  ).toBe(403);
  expect((await f.victor.request("GET", paths)).status).toBe(404);
  expect((await f.victor.request("POST", `${paths}/follow`)).status).toBe(404);
  expect((await f.victor.request("POST", `${paths}/decision`, { outcome: "approved" })).status).toBe(404);
  const forged = {
    kind: "launch",
    sessionId: b.sessionId,
    initiatorId: f.victorId,
    generation: receipt.generation,
  };
  const path = `/api/v1/conversations/${conversationId}/messages`;
  for (const patch of [
    { workCard: forged },
    { authorKind: "system" },
    { card: { kind: "work_zone", workCard: forged } },
  ]) {
    expect((await f.victor.request("POST", path, { body: "Work Zone update", ...patch })).status).toBe(400);
  }
  const human = await ok(f.victor.request("POST", path, { body: "Work Zone update" }));
  expect(human.authorKind).toBe("user");
  expect(human).not.toHaveProperty("card");
  expect(human).not.toHaveProperty("workCard");
  const plugin = new FakeCellPlugin({ apiUrl: f.stack.baseUrl, token: CELL_TOKEN });
  try {
    const patch = (id: string) =>
      plugin.request("PATCH", `/cards/${id}`, {
        agentId: f.keeperId,
        patch: { expectedVersion: 1, status: "succeeded", workCard: forged },
      });
    expect((await patch(receipt.messageId)).status).toBe(404);
    const turn = await seedTurn(f);
    const own = await plugin.request<{ messageId: string }>("POST", "/cards", {
      agentId: f.keeperId,
      conversationId: f.dm,
      threadRootId: null,
      eventId: turn.eventId,
      idempotencyKey: randomUUID(),
      card: {
        kind: "work_zone",
        title: "Agent work",
        summary: "An ordinary card",
        fields: [],
        actions: [],
        status: "running",
        platformOwned: true,
        workCard: forged,
      },
    });
    expect(own.status).toBe(201);
    const ownId = own.body!.messageId;
    const updated = await patch(ownId);
    expect(updated.status).toBe(200);
    expect(updated.body).toMatchObject({ messageId: ownId, version: 2 });
    const visible = await ok(f.sam.request("GET", `/api/v1/cards/${ownId}`));
    expect(visible).toMatchObject({ status: "succeeded", version: 2 });
    expect(visible.platformOwned).not.toBe(true);
    expect(visible).not.toHaveProperty("workCard");
    const dm = MessagePage.parse(await ok(f.sam.request("GET", `/api/v1/conversations/${f.dm}/messages`)));
    const ordinary = dm.messages.find((m) => m.id === ownId)?.card;
    expect(ordinary).toMatchObject({ status: "succeeded", version: 2 });
    expect(ordinary?.platformOwned).not.toBe(true);
    expect(ordinary?.workCard).toBeUndefined();
  } finally {
    await plugin.stop();
  }
  const records = await f.su.query(
    `select version,retired_at is null as active from app.work_launch_origins where message_id=$1`,
    [receipt.messageId],
  );
  expect(records.rows).toEqual([{ version: 1, active: true }]);
});

it("retires deleted notices and roots, rejects delayed maintenance and keeps the session intact", async () => {
  const f = fixture();
  for (const removeRoot of [false, true]) {
    const conversationId = await channel(),
      threadRootId = await root(conversationId);
    const b = await prepare({ kind: "thread", conversationId, threadRootId });
    const receipt = await activate(b);
    const advance = (version: number) =>
      core().db.withTenant({ organizationId: f.orgA, userId: null }, async (tx) => {
        const { rows } = await tx.execute(
          sql`select app.advance_work_card(${receipt.messageId},${receipt.generation},${version},'running') as next`,
        );
        return rows[0]?.next;
      });
    expect(await advance(1)).toBe(2);
    const id = removeRoot ? threadRootId : receipt.messageId;
    const result = await f.victor.request("DELETE", `/api/v1/messages/${id}`);
    expect(result.status).toBe(200);
    const binding = await f.su.query(
      `select o.retired_at is not null as retired, o.version, r.reply_count
    from app.work_launch_origins o join app.work_sessions s on o.work_session_id=s.id
    join app.messages r on r.id=o.thread_root_id where o.message_id=$1`,
      [receipt.messageId],
    );
    expect(binding.rows).toEqual([{ retired: true, version: 3, reply_count: removeRoot ? 1 : 0 }]);
    expect(await advance(2)).toBeNull();
    expect(await advance(3)).toBeNull();
    await expect(post(b)).rejects.toMatchObject(unavailable);
    const before = await effects(conversationId);
    expect(before).toMatchObject({ launches: 1, notices: 1, invalidations: 1 });
  }
});

it("returns an AI result only to its exact active launch and retires it with that source", async () => {
  const f = fixture(),
    origin = await launchChat(f);
  await origin.grant({ kind: "user", id: world.host.userId }, "view");
  await origin.grant({ kind: "user", id: f.luisId }, "view");
  await origin.send(f.victor, "A request");
  const { b, receipt } = await activateResult(origin.source);
  const artifactId = await publishedLaunchArtifact(f, world, b.sessionId);
  const result = {
    kind: "result",
    source: origin.source,
    operationId: randomUUID(),
    sessionId: b.sessionId,
    artifactId,
    artifactVersion: 1,
    launchMessageId: receipt.messageId,
    launchGeneration: receipt.generation,
  } as const;
  const other = await launchChat(f);
  await other.grant({ kind: "user", id: world.host.userId }, "view");
  for (const patch of [
    { launchMessageId: randomUUID() },
    { launchGeneration: randomUUID() },
    { source: other.source },
    { artifactVersion: 2 },
    { launchMessageId: undefined, launchGeneration: undefined },
  ]) {
    await expect(post({ ...result, ...patch })).rejects.toMatchObject(unavailable);
  }
  const before = await launchEffects(f);
  const outcome = await post(result);
  expect(outcome.created).toBe(true);
  expect(await post(result)).toEqual({ ...outcome, created: false });
  const after = await launchEffects(f);
  for (const key of ["generations", "calls", "usage", "cards", "prompts", "commands"] as const)
    expect(after[key]).toBe(before[key]);
  const path = `/api/v1/ai-chats/${origin.source.conversationId}`;
  const response = await ok(world.host.client.request("GET", path));
  const { messages } = AiChatSnapshot.parse(response);
  expect(messages.find((m) => m.id === receipt.messageId)?.card?.workCard).toEqual({
    kind: "launch",
    sessionId: b.sessionId,
    generation: receipt.generation,
    initiatorId: f.victorId,
  });
  // The launch reader has no independent artifact share in this fixture.
  const resultNotice = messages.find((m) => m.id === outcome.messageId);
  expect(resultNotice?.body).toBe("Work Zone update");
  expect(resultNotice?.card).toBeUndefined();
  for (const marker of [artifactId, outcome.generation, "receipt.txt"])
    expect(JSON.stringify(response).includes(marker)).toBe(false);
  const restricted = await ok(f.luis.request("GET", path));
  const visible = AiChatSnapshot.parse(restricted).messages;
  for (const id of [receipt.messageId, outcome.messageId]) {
    const message = visible.find((m) => m.id === id);
    expect(message?.body).toBe("Work Zone update");
    expect(message?.card).toBeUndefined();
  }
  for (const marker of [
    b.sessionId,
    receipt.generation,
    artifactId,
    outcome.generation,
    "receipt.txt",
    "Private session",
  ])
    expect(JSON.stringify(restricted).includes(marker)).toBe(false);
  await run((tx) =>
    tx.execute(sql`update app.messages set body='',deleted_at=now() where id=${receipt.messageId}`),
  );
  await expect(post(result)).rejects.toMatchObject(unavailable);
  await expect(post({ ...result, operationId: randomUUID() })).rejects.toMatchObject(unavailable);
  const { rows } = await f.su.query(
    "select retired_at is not null as retired from app.work_result_cards where message_id=$1",
    [outcome.messageId],
  );
  expect(rows).toEqual([{ retired: true }]);
});

// Verify the source again after the owning module has resolved a viewer.
// A stale or redirected reply must leave the ordinary notice unchanged.
it("drops denied, swapped and late projections after a root tombstone", async () => {
  const f = fixture(),
    conversationId = await channel(),
    threadRootId = await root(conversationId);
  const launch = await prepare({ kind: "thread", conversationId, threadRootId });
  const receipt = await activate(launch);
  const ref = {
    kind: "launch" as const,
    initiatorId: f.victorId,
    sessionId: launch.sessionId,
    generation: receipt.generation,
  };
  const card: AgentCard = {
    kind: "work_zone",
    version: 1,
    title: "For the current reader",
    fields: [],
    status: "info",
    decision: null,
    actions: [],
    platformOwned: true,
    updatedAt: new Date().toISOString(),
    workCard: ref,
  };
  const resolve = (read: chat.WorkCardReader) =>
    run(async (tx) => {
      const row = await getMessage(tx, receipt.messageId);
      if (!row) throw new Error("Missing fixture notice");
      const dto = chat.toMessage(row, await chat.loadDirectory(tx));
      const [shown] = await chat.withWorkCards(tx, [dto], [row], f.victorId, read);
      return shown?.card;
    });
  expect(await resolve(async () => card)).toEqual(card);
  expect(await resolve(async () => null)).toBeUndefined();
  expect(
    await resolve(async () => {
      throw notFound();
    }),
  ).toBeUndefined();
  expect(
    await resolve(async () => {
      throw forbidden();
    }),
  ).toBeUndefined();
  await expect(
    resolve(async () => {
      throw new Error("Reader unavailable");
    }),
  ).rejects.toThrow("Reader unavailable");
  for (const change of [
    { sessionId: randomUUID() },
    { generation: randomUUID() },
    { initiatorId: f.samId },
  ]) {
    expect(await resolve(async () => ({ ...card, workCard: { ...ref, ...change } }))).toBeUndefined();
  }
  expect(await resolve(async () => ({ ...card, version: 2 }))).toBeUndefined();
  const late = await resolve(async () => {
    const result = await f.victor.request("DELETE", `/api/v1/messages/${threadRootId}`);
    expect(result.status).toBe(200);
    return card;
  });
  expect(late).toBeUndefined();
});
