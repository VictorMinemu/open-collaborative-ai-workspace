import { createHash, randomUUID } from "node:crypto";
import {
  canonicalPromptBody,
  Id,
  INSTALLED_WORKSPACE_ORIGIN,
  MeResponse,
  WorkLaunchReview,
  type WorkLaunchSource,
  workspaceViewerKey,
} from "@ocw/contracts";
import type { FastifyRequest } from "fastify";
import { afterAll, beforeAll, expect, it } from "vitest";
import { WEB_ORIGIN } from "../../testing";
import { FakeDevice, pairTestDevice } from "../../testing-device";
import { keysFixture } from "../../testing-keys";
import { ok } from "../../testing-tool-approvals";
import { launchChat, launchEffects, launchProject } from "../../testing-work-launch";
import { grantWorkHost } from "../../testing-workzone";
import { bindPromptOrigin, consumePromptOrigin } from "../device";
import { createPermissionService } from "../organization";
import type { WorkSessionService } from "./service";
import { createWorkSession } from "./start";

const fixture = keysFixture();
const reviewRoute = "/api/v1/work-sessions/launch-review";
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

function draft(source = channel) {
  const f = fixture();
  return {
    source,
    operationId: randomUUID(),
    projectId: world.projectId,
    deviceId: world.deviceId,
    runtime: "claude-code" as const,
    settings: { model: "sonnet", permissionMode: "default" as const },
    task: "Check the selected project",
    readerIds: [f.victorId, world.host.userId, f.samId],
  };
}
function post(input: unknown, client = fixture().victor) {
  return client.request("POST", reviewRoute, input);
}

it("reviews one private channel without a command, prompt, approval or public effect", async () => {
  const f = fixture(),
    input = draft();
  const before = await launchEffects(f);
  const result = await post(input);
  expect(result.status).toBe(200);
  expect(result.headers.get("cache-control")).toContain("no-store");
  expect(result.body).toMatchObject({
    operationId: input.operationId,
    source: channel,
    requiresHostConsent: true,
    task: input.task,
    revision: 1,
    fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  expect(await launchEffects(f)).toEqual(before);
  const audit = await f.su.query(
    `select actor_id=$1 as requester, user_id=$1 as owner, device_id=$2 as execution,
       result, metadata = jsonb_build_object('operationId',$3::text) as minimal
      from app.audit_events where organization_id=$4 and action='work_launch.review' and resource_id=$5`,
    [f.victorId, world.deviceId, input.operationId, f.orgA, result.body?.reviewId],
  );
  expect(audit.rows).toEqual([
    { requester: true, owner: true, execution: true, result: "success", minimal: true },
  ]);
});

it("binds the exact thread root, rechecks authority on retry and never copies its content", async () => {
  const f = fixture(),
    conversationId = channel.conversationId;
  const text = "This stays in its thread.";
  const send = async (threadRootId?: string) =>
    String(
      (
        await ok(
          f.victor.request("POST", `/api/v1/conversations/${conversationId}/messages`, {
            body: text,
            threadRootId,
          }),
        )
      ).id,
    );
  const threadRootId = await send(),
    reply = await send(threadRootId);
  const input = draft({ kind: "thread", conversationId, threadRootId });
  const before = await launchEffects(f);
  const result = await post(input);
  expect(result.status).toBe(200);
  const dto = WorkLaunchReview.parse(result.body);
  expect(dto.source).toEqual(input.source);
  expect(dto.requiresHostConsent).toBe(true);
  expect(dto.readers.map((r) => r.userId).sort()).toEqual([...input.readerIds].sort());
  expect(dto.readers.find((r) => r.host)?.userId).toBe(world.host.userId);
  expect(dto.readers.find((r) => r.creator)?.userId).toBe(f.victorId);
  expect(dto.settings).toMatchObject(input.settings);
  expect(dto.summary).toBeNull();
  expect(dto.tainted).toBe(false);
  expect(JSON.stringify(result.body).includes(text)).toBe(false);
  for (const key of [
    "sessionId",
    "originDeviceId",
    "sourceRevision",
    "hostGeneration",
    "protectedInput",
    "visibility",
  ])
    expect(result.body).not.toHaveProperty(key);
  const retry = await post(input);
  expect(retry.status).toBe(200);
  expect(retry.body?.reviewId).toBe(dto.reviewId);
  expect(retry.body?.expiresAt).toBe(dto.expiresAt);
  expect((await post({ ...input, task: "Different intent" })).status).toBe(404);
  for (const thread of [randomUUID(), reply]) {
    const invalid = draft({ kind: "thread", conversationId, threadRootId: thread });
    expect((await post(invalid)).status).toBe(404);
  }
  expect(await launchEffects(f)).toEqual(before);
  await ok(f.victor.request("PATCH", `/api/v1/messages/${threadRootId}`, { body: "A new version." }));
  expect((await post(input)).status).toBe(404);
});

it("refuses invalid controller fields, unsupported commands and stale settings without reflecting input", async () => {
  const f = fixture(),
    before = await launchEffects(f),
    input = draft();
  const marker = "Private synthetic marker";
  for (const patch of [
    { originDeviceId: world.deviceId },
    { actorId: f.samId },
    { fingerprint: "0".repeat(64) },
    { hostGeneration: 1 },
    { readerIds: [f.victorId, f.victorId] },
    { settings: { ...input.settings, unknown: marker } },
    { summary: marker },
    { source: { ...channel, threadRootId: randomUUID() } },
    { task: "/model auto" },
  ]) {
    const result = await post({ ...input, task: marker, ...patch });
    expect(result.status).toBe(400);
    expect(result.headers.get("cache-control")).toContain("no-store");
    expect(JSON.stringify(result.body).includes(marker)).toBe(false);
  }
  for (const patch of [
    { projectId: randomUUID() },
    { deviceId: randomUUID() },
    { readerIds: [f.victorId] },
    { settings: { ...input.settings, model: "unsupported-model" } },
    { readerIds: [...input.readerIds, f.eveId] },
  ])
    expect((await post({ ...input, ...patch })).status).toBe(404);
  expect(await launchEffects(f)).toEqual(before);
  const rows = await f.su.query("select 1 from app.work_launch_reviews where operation_id=$1", [
    input.operationId,
  ]);
  expect(rows.rowCount).toBe(0);
  const declines = await f.su.query(
    `select result,resource_id is null and device_id is null and metadata=jsonb_build_object('operationId',$1::text) as minimal
      from app.audit_events where organization_id=$2 and action='work_launch.review' and metadata->>'operationId'=$1`,
    [input.operationId, f.orgA],
  );
  expect(declines.rows).toEqual(Array.from({ length: 5 }, () => ({ result: "denied", minimal: true })));
});

it("requires authentication, origin posting authority and a live authorized destination", async () => {
  const f = fixture(),
    input = draft();
  const foreign = await ok(
    f.eve.request("POST", "/api/v1/channels", { name: randomUUID(), visibility: "private" }),
  );
  expect((await f.victor.request("POST", reviewRoute, input, { noCookies: true })).status).toBe(401);
  const before = await launchEffects(f);
  for (const user of [f.eve, world.host.client, f.sam]) {
    const res = await post(input, user);
    expect(res.status).toBe(404);
    expect(JSON.stringify(res.body).includes(input.task)).toBe(false);
  }
  expect((await post(draft({ kind: "channel", conversationId: String(foreign.id) }))).status).toBe(404);
  expect((await post(draft({ kind: "channel", conversationId: f.dm }))).status).toBe(404);
  for (const permission of ["channel.post", "device.use", "work_session.create"]) {
    const rule = randomUUID();
    await f.su.query(
      "insert into app.permission_rules(id,organization_id,subject_kind,subject_id,permission,effect) values ($1,$2,'user',$3,$4,'deny')",
      [rule, f.orgA, f.victorId, permission],
    );
    try {
      expect((await post(draft())).status).toBe(404);
    } finally {
      await f.su.query("delete from app.permission_rules where id=$1", [rule]);
    }
  }
  expect(await launchEffects(f)).toEqual(before);
});

it("refuses an archived team project even to its creator", async () => {
  const f = fixture(),
    second = await launchProject(f);
  try {
    const input = {
      ...draft(),
      projectId: second.projectId,
      deviceId: second.deviceId,
      readerIds: [f.victorId, second.host.userId],
    };
    expect((await post(input)).status).toBe(200);
    await ok(f.victor.request("POST", `/api/v1/work-projects/${second.unitId}/archive`));
    const before = await launchEffects(f);
    expect((await post(input)).status).toBe(404);
    expect((await post({ ...input, operationId: randomUUID() })).status).toBe(404);
    expect(await launchEffects(f)).toEqual(before);
  } finally {
    await second.device.close();
  }
});

it.each(["HTTP", "transaction"])(
  "uses a fresh installed proof for only its own target and operation through %s",
  async (boundary) => {
    const f = fixture(),
      client = f.victor;
    const me = MeResponse.parse((await client.request("GET", "/api/v1/me")).body);
    const { deviceId, token } = await pairTestDevice(f.stack, client, "Review desk");
    const peer = await FakeDevice.openPaired(f.stack.baseUrl, token);
    const headers = {
      origin: INSTALLED_WORKSPACE_ORIGIN,
      "x-ocw-client": "desktop",
      "x-ocw-workspace": "installed",
      "x-ocw-viewer": workspaceViewerKey({
        userId: me.user.id,
        organizationId: me.organization.id,
        sessionId: me.sessionId,
      }),
    };
    const createRoute = "/api/v1/work-sessions",
      input = draft(),
      create = {
        operationId: input.operationId,
        projectId: input.projectId,
        runtime: input.runtime,
        worktree: false,
      };
    async function proof(target: string, body: { operationId: string }) {
      const { operationId } = body;
      const issued = await client.request(
        "POST",
        "/api/v1/work-prompt-origins",
        {
          operationId,
          deviceId,
          generation: 1,
          method: "POST",
          target,
          digest: createHash("sha256").update(canonicalPromptBody(body)).digest("hex"),
        },
        { headers },
      );
      expect(issued.status).toBe(200);
      const challengeId = Id.parse(issued.body?.challengeId);
      peer.send({ type: "prompt.origin.confirm", operationId, challengeId });
      expect((await peer.next((f) => f.type === "prompt.origin.receipt")).accepted).toBe(true);
      return { headers: { ...headers, "x-ocw-prompt-origin": challengeId } };
    }
    // The fixture signs in on web. Match the stored client label of an installed sign-in.
    const old = await f.su.query("select client_kind from auth.session where id=$1", [me.sessionId]);
    try {
      await f.su.query("update auth.session set client_kind='desktop' where id=$1", [me.sessionId]);
      peer.send({
        type: "hello",
        protocolVersion: 1,
        resume: 1,
        promptOrigin: 1,
        device: { name: "Review desk", platform: "darwin", host: "desktop" },
        runtimes: [],
      });
      expect((await peer.next((f) => f.type === "welcome")).promptOrigin).toBe(1);
      peer.send({ type: "resume", sessions: [] });
      await peer.next((f) => f.type === "resume.ack");
      const before = await launchEffects(f);
      expect(
        (await client.request("POST", createRoute, create, await proof(reviewRoute, input))).status,
      ).toBe(403);
      expect(
        (await client.request("POST", reviewRoute, input, await proof(createRoute, create))).status,
      ).toBe(403);
      expect(
        (
          await client.request(
            "POST",
            reviewRoute,
            { ...input, operationId: randomUUID() },
            await proof(reviewRoute, input),
          )
        ).status,
      ).toBe(403);
      const signed = await proof(reviewRoute, input);
      const result = await client.request("POST", reviewRoute, input, signed);
      expect(result.status).toBe(200);
      expect((await client.request("POST", reviewRoute, input, signed)).status).toBe(403);
      const { rows } = await f.su.query(
        "select origin_source,origin_device_id=$2 as matched from app.work_launch_reviews where operation_id=$1",
        [input.operationId, deviceId],
      );
      expect(rows).toEqual([{ origin_source: "verified_device", matched: true }]);
      expect(await launchEffects(f)).toEqual(before);
      const body = confirmation(WorkLaunchReview.parse(result.body));
      let requestId: string, sessionId: string;
      if (boundary === "HTTP") {
        expect((await client.request("POST", createRoute, body, { headers })).status).toBe(404);
        const confirmed = await proof(createRoute, body);
        const draft = await client.request("POST", createRoute, body, confirmed);
        expect(draft.status).toBe(202);
        expect((await client.request("POST", createRoute, body, confirmed)).status).toBe(403);
        requestId = Id.parse(draft.body?.requestId);
        sessionId = Id.parse(draft.body?.sessionId);
      } else {
        const { core, deviceHub: hub } = f.stack.built;
        const auth = await core.identity.authenticate({ cookie: client.cookieHeader });
        if (!auth) throw new Error("Fixture login unavailable");
        const deps = {
          core,
          hub,
          svc: hub.sessionHandler as WorkSessionService,
          perms: createPermissionService(core),
        };
        // Exercise the actual Device Link challenge, API binding and requester
        // transaction independently of the installed client's operation registry.
        const confirmed = await proof(createRoute, body);
        const request = {
          auth,
          method: "POST",
          url: createRoute,
          body,
          headers: confirmed.headers,
        } as unknown as FastifyRequest;
        await bindPromptOrigin(core, request, auth);
        const start = () =>
          core.db.withTenant(auth, async (tx) => {
            const verifiedOriginDeviceId = await consumePromptOrigin(request, tx);
            return createWorkSession(tx, deps, { ...auth, verifiedOriginDeviceId }, body, {
              allowDraft: true,
            });
          });
        await expect(
          core.db.withTenant(auth, (tx) => createWorkSession(tx, deps, auth, body, { allowDraft: true })),
        ).rejects.toMatchObject({ statusCode: 404 });
        const draft = await start();
        if (!draft.ok || !("draft" in draft)) throw new Error("Expected a private admission");
        await expect(start()).rejects.toMatchObject({ statusCode: 403 });
        requestId = draft.draft.requestId;
        sessionId = draft.draft.sessionId;
      }
      await ok(
        world.host.client.request("POST", `/api/v1/work-admissions/${requestId}/decision`, {
          decision: "accept",
          expectedRevision: 1,
        }),
      );
      expect((await ok(client.request("GET", `/api/v1/work-admissions/${requestId}`))).activeSessionId).toBe(
        sessionId,
      );
      if (boundary === "HTTP") {
        const session = await ok(client.request("POST", createRoute, body, await proof(createRoute, body)));
        expect(session.id).toBe(sessionId);
      }
      const source = await f.su.query(
        `select p.client_kind,p.origin_source,p.origin_device_id=$2 as matched,p.execution_device_id=$3 as execution,
      p.author_user_id=$4 as requester, a.origin_device_id=p.origin_device_id as preserved
      from app.work_prompts p join app.work_session_admissions a on a.first_prompt_id=p.id where a.id=$1`,
        [requestId, deviceId, world.deviceId, f.victorId],
      );
      expect(source.rows).toEqual([
        {
          client_kind: "desktop",
          origin_source: "verified_device",
          matched: true,
          execution: true,
          requester: true,
          preserved: true,
        },
      ]);
    } finally {
      await f.su.query("update auth.session set client_kind=$2 where id=$1", [
        me.sessionId,
        old.rows[0].client_kind,
      ]);
      await peer.close();
    }
  },
);

const createRoute = "/api/v1/work-sessions";
function confirmation({ operationId, reviewId, revision, fingerprint }: WorkLaunchReview) {
  return {
    operationId,
    origin: { operationId, reviewId, revision, fingerprint, confirmed: true as const },
  };
}

it("activates one reviewed channel launch under the existing grant across concurrent and dropped replies", async () => {
  const f = fixture(),
    input = draft();
  const grant = await grantWorkHost(f.stack, world.host.client, {
    deviceId: world.deviceId,
    projectId: world.projectId,
    runtime: input.runtime,
    maxMode: "default",
  });
  const review = WorkLaunchReview.parse(await ok(post(input)));
  expect(review.requiresHostConsent).toBe(false);
  const body = confirmation(review);
  const start = () => f.victor.request("POST", createRoute, body);
  const results = await Promise.all([start(), start()]);
  expect(results.map((r) => r.status)).toEqual([200, 200]);
  const retry = await start();
  expect(retry.status).toBe(200);
  const sessionId = Id.parse(retry.body?.id);
  expect(results.every((r) => r.body?.id === sessionId)).toBe(true);
  const { rows } = await f.su.query(
    `select r.state,r.protected_input is null as erased,r.session_id=$1 as reserved,
       o.conversation_id=$2 and o.thread_root_id is null and o.initiator_id=$3 as posted,
       s.created_by=$3 and s.visibility='people' and s.model='sonnet' as exact,
       p.author_user_id=$3 and p.execution_device_id=$4 and p.body=$5 as attributed,
       p.client_kind,p.origin_source,p.origin_device_id,p.operation_id=r.operation_id as same_op,
       p.created_at=r.created_at as original_time,
       a.grant_id=$6 and a.first_prompt_id=p.id and a.intent is null as admitted,
       (select count(*)::int from app.device_commands c where c.work_session_id=s.id and c.kind='session.start') as starts,
       (select count(*)::int from app.work_launch_readers x where x.work_session_id=s.id) as readers
     from app.work_launch_reviews r
     join app.work_launch_origins o on o.review_id=r.id and o.work_session_id=r.session_id
     join app.work_sessions s on s.id=r.session_id
     join app.work_prompts p on p.work_session_id=s.id
     join app.work_session_admissions a on a.session_id=s.id
     where r.id=$7`,
    [sessionId, channel.conversationId, f.victorId, world.deviceId, input.task, grant.id, review.reviewId],
  );
  expect(rows).toEqual([
    {
      state: "consumed",
      erased: true,
      reserved: true,
      posted: true,
      exact: true,
      attributed: true,
      client_kind: "web",
      origin_source: "web",
      origin_device_id: null,
      same_op: true,
      original_time: true,
      admitted: true,
      starts: 1,
      readers: 3,
    },
  ]);
});

async function grantedReview(input = draft()) {
  const f = fixture();
  await grantWorkHost(f.stack, world.host.client, {
    deviceId: world.deviceId,
    projectId: world.projectId,
    runtime: input.runtime,
    maxMode: "default",
  });
  const result = await post(input);
  expect(result.status).toBe(200);
  return WorkLaunchReview.parse(result.body);
}
async function root() {
  const { conversationId } = channel;
  const message = await ok(
    fixture().victor.request("POST", `/api/v1/conversations/${conversationId}/messages`, {
      body: "Keep this text in the channel.",
    }),
  );
  return { kind: "thread", conversationId, threadRootId: Id.parse(message.id) } as const;
}

it("rejects ambiguous or substituted confirmations without ordinary or scratch fallback", async () => {
  const f = fixture(),
    input = draft(),
    review = await grantedReview(input),
    body = confirmation(review),
    before = await launchEffects(f);
  const { origin } = body;
  for (const invalid of [
    { origin },
    { ...body, operationId: randomUUID() },
    { ...body, origin: { ...origin, confirmed: false } },
    { ...body, origin: { ...origin, confirmed: undefined } },
    { ...body, origin: { ...origin, task: "other" } },
    { ...body, origin: { ...origin, actorId: f.samId } },
    { ...body, projectId: input.projectId },
    { ...body, scratch: { deviceId: input.deviceId } },
    { ...body, deviceId: input.deviceId },
    { ...body, prompt: input.task },
    { ...body, visibility: { kind: "project" } },
    { ...body, originDeviceId: input.deviceId },
    { ...body, arbitrary: true },
  ]) {
    const refused = await f.victor.request("POST", createRoute, invalid);
    expect(refused.status).toBe(400);
    expect(JSON.stringify(refused.body).includes(input.task)).toBe(false);
  }
  for (const change of [{ reviewId: randomUUID() }, { revision: 2 }, { fingerprint: "0".repeat(64) }]) {
    const denied = await f.victor.request("POST", createRoute, { ...body, origin: { ...origin, ...change } });
    expect(denied.status).toBe(404);
  }
  for (const client of [f.eve, f.sam, world.host.client]) {
    expect((await client.request("POST", createRoute, body)).status).toBe(404);
  }
  // Reusing the private operation as a plain launch must not detach the review.
  const ordinary = await f.victor.request("POST", createRoute, {
    projectId: input.projectId,
    operationId: input.operationId,
    runtime: input.runtime,
    prompt: input.task,
    worktree: false,
  });
  expect(ordinary.status).toBe(409);
  const scratch = await f.victor.request("POST", createRoute, {
    operationId: input.operationId,
    scratch: { deviceId: input.deviceId },
  });
  expect(scratch.status).toBe(409);
  expect(await launchEffects(f)).toEqual(before);
  const retry = await f.victor.request("POST", createRoute, body);
  expect(retry.status).toBe(200);
  expect(retry.headers.get("cache-control")).toContain("no-store");
});

it("rolls back consumption and every provisional effect when Chat refuses the real notice", async () => {
  const f = fixture(),
    source = await root(),
    review = await grantedReview(draft(source)),
    body = confirmation(review),
    before = await launchEffects(f);
  await f.su.query(`create function app.reject_test_launch() returns trigger language plpgsql as $$
    begin raise exception 'Refused test notice' using errcode='23514'; end $$;
    create trigger reject_test_launch before insert on app.work_launch_origins
      for each row execute function app.reject_test_launch()`);
  try {
    expect((await f.victor.request("POST", createRoute, body)).status).toBe(404);
    expect(await launchEffects(f)).toEqual(before);
    const { rows } = await f.su.query(
      `select r.state,r.protected_input is not null as retained,
          (select count(*)::int from app.work_session_admissions a where a.session_id=r.session_id) as admissions,
          (select count(*)::int from app.audit_events e where e.session_id=r.session_id::text) as events,
          (select count(*)::int from app.work_prompt_operations p where p.operation_id=r.operation_id) as prompts
       from app.work_launch_reviews r where r.id=$1`,
      [review.reviewId],
    );
    expect(rows).toEqual([{ state: "pending", retained: true, admissions: 0, events: 0, prompts: 0 }]);
  } finally {
    await f.su.query(
      "drop trigger reject_test_launch on app.work_launch_origins; drop function app.reject_test_launch()",
    );
  }
  const dropped = await fetch(f.stack.baseUrl + createRoute, {
    method: "POST",
    headers: { cookie: f.victor.cookieHeader, origin: WEB_ORIGIN, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  await dropped.body?.cancel();
  expect(dropped.status).toBe(200);
  const session = await ok(f.victor.request("POST", createRoute, body));
  const { rows } = await f.su.query(
    `select m.thread_id=$1 and m.conversation_id=$2 as placed, root.reply_count, m.author_kind,
        (select count(*)::int from app.work_prompts where work_session_id=o.work_session_id) as prompts
       from app.work_launch_origins o join app.messages m on m.id=o.message_id
       join app.messages root on root.id=m.thread_id
      where o.work_session_id=$3 and o.operation_id=$4`,
    [source.threadRootId, source.conversationId, session.id, body.operationId],
  );
  expect(rows).toEqual([{ placed: true, reply_count: 1, author_kind: "system", prompts: 1 }]);
});

it("rechecks source, destination and current prompt authority before a launch replay", async () => {
  const f = fixture(),
    review = await grantedReview(),
    body = confirmation(review);
  const start = () => f.victor.request("POST", createRoute, body);
  const session = await ok(start());
  const before = await launchEffects(f);
  for (const permission of [
    "channel.post",
    "work_session.read",
    "work_session.prompt",
    "work_session.create",
    "device.use",
  ]) {
    const id = randomUUID();
    await f.su.query(
      "insert into app.permission_rules(id,organization_id,subject_kind,subject_id,permission,effect) values ($1,$2,'user',$3,$4,'deny')",
      [id, f.orgA, f.victorId, permission],
    );
    try {
      const res = await start();
      expect(res.status).toBe(404);
      expect(JSON.stringify(res.body).includes(String(session.id))).toBe(false);
    } finally {
      await f.su.query("delete from app.permission_rules where id=$1", [id]);
    }
  }
  expect((await ok(start())).id).toBe(session.id);
  const { rows } = await f.su.query(
    "select message_id from app.work_launch_origins where work_session_id=$1",
    [session.id],
  );
  await ok(f.victor.request("DELETE", `/api/v1/messages/${rows[0].message_id}`));
  expect((await start()).status).toBe(404);
  expect(await launchEffects(f)).toEqual(before);
});

it("recovers a committed owner launch by operation only while its requester can read the session", async () => {
  const f = fixture(),
    client = world.host.client;
  const created = await ok(
    client.request("POST", "/api/v1/channels", { name: randomUUID(), visibility: "private" }),
  );
  const input = draft({ kind: "channel", conversationId: Id.parse(created.id) });
  const review = WorkLaunchReview.parse(await ok(post(input, client)));
  const path = `/api/v1/work-admissions/by-operation/${input.operationId}`;
  expect((await client.request("GET", path)).status).toBe(404);
  const dropped = await fetch(f.stack.baseUrl + createRoute, {
    method: "POST",
    headers: { cookie: client.cookieHeader, origin: WEB_ORIGIN, "content-type": "application/json" },
    body: JSON.stringify(confirmation(review)),
  });
  await dropped.body?.cancel();
  expect(dropped.status).toBe(200);
  const before = await launchEffects(f);
  const { rows } = await f.su.query(
    `select r.session_id, p.body=$2 and p.operation_id=r.operation_id as exact_prompt,
       o.conversation_id=$3 and o.operation_id=r.operation_id as exact_card, a.id is null as direct
     from app.work_launch_reviews r
     join app.work_launch_origins o on o.work_session_id=r.session_id
     join app.work_prompts p on p.work_session_id=r.session_id
     left join app.work_session_admissions a on a.session_id=r.session_id
     where r.id=$1 and r.state='consumed'`,
    [review.reviewId, input.task, created.id],
  );
  const id = Id.parse(rows[0]?.session_id);
  expect(rows).toEqual([{ session_id: id, exact_prompt: true, exact_card: true, direct: true }]);
  const recovered = await client.request("GET", path);
  expect(recovered.status).toBe(200);
  expect(recovered.headers.get("cache-control")).toContain("no-store");
  expect(recovered.body).toEqual({ operationId: input.operationId, state: "activated", activeSessionId: id });
  expect((await client.request("GET", path, undefined, { noCookies: true })).status).toBe(401);
  expect((await client.request("GET", `${path}?requesterId=${world.host.userId}`)).status).toBe(400);
  expect((await client.request("GET", `/api/v1/work-admissions/${input.operationId}`)).status).toBe(404);
  const missing = async (as: typeof client) => {
    const result = await as.request("GET", path);
    expect(result.status).toBe(404);
    expect(result.headers.get("cache-control")).toContain("no-store");
    expect(JSON.stringify(result.body).includes(id)).toBe(false);
  };
  // The other readers (including the admin) and a different tenant cannot retrieve this receipt.
  for (const other of [f.sam, f.victor, f.eve]) await missing(other);
  const denial = randomUUID();
  await f.su.query(
    "insert into app.permission_rules(id,organization_id,subject_kind,subject_id,permission,effect) values ($1,$2,'user',$3,'work_session.read','deny')",
    [denial, f.orgA, world.host.userId],
  );
  try {
    await missing(client);
  } finally {
    await f.su.query("delete from app.permission_rules where id=$1", [denial]);
  }
  expect((await ok(client.request("GET", path))).activeSessionId).toBe(id);
  expect(await launchEffects(f)).toEqual(before);
});

it("allows a device owner to retry a reviewed start with no admission row", async () => {
  const f = fixture(),
    client = world.host.client;
  const created = await ok(
    client.request("POST", "/api/v1/channels", { name: randomUUID(), visibility: "private" }),
  );
  const input = draft({ kind: "channel", conversationId: Id.parse(created.id) });
  const review = WorkLaunchReview.parse(await ok(post(input, client)));
  expect(review.requiresHostConsent).toBe(false);
  const body = confirmation(review);
  const session = await ok(client.request("POST", createRoute, body));
  expect((await ok(client.request("POST", createRoute, body))).id).toBe(session.id);
  const denial = randomUUID();
  await f.su.query(
    "insert into app.permission_rules(id,organization_id,subject_kind,subject_id,permission,effect) values ($1,$2,'user',$3,'device.use','deny')",
    [denial, f.orgA, world.host.userId],
  );
  try {
    expect((await client.request("POST", createRoute, body)).status).toBe(404);
  } finally {
    await f.su.query("delete from app.permission_rules where id=$1", [denial]);
  }
  expect(
    (await f.su.query("select 1 from app.work_session_admissions where session_id=$1", [session.id]))
      .rowCount,
  ).toBe(0);
});

it("refuses a stale root, a lost participant and a changed AI source before any public effect", async () => {
  const f = fixture(),
    thread = await root();
  const threadBody = confirmation(await grantedReview(draft(thread)));
  await ok(f.victor.request("PATCH", `/api/v1/messages/${thread.threadRootId}`, { body: "Changed" }));
  const chat = await launchChat(f);
  await chat.grant({ kind: "user", id: world.host.userId }, "view");
  await chat.grant({ kind: "user", id: f.samId }, "chat");
  await chat.send(f.victor, "Consider these points.");
  const ai = confirmation(await grantedReview(draft(chat.source)));
  await chat.send(f.victor, "Additional points.");
  const removed = confirmation(await grantedReview());
  const before = await launchEffects(f);
  const id = randomUUID();
  await f.su.query(
    "insert into app.permission_rules(id,organization_id,subject_kind,subject_id,permission,effect) values ($1,$2,'user',$3,'work_session.read','deny')",
    [id, f.orgA, f.samId],
  );
  try {
    for (const body of [threadBody, ai, removed]) {
      expect((await f.victor.request("POST", createRoute, body)).status).toBe(404);
    }
  } finally {
    await f.su.query("delete from app.permission_rules where id=$1", [id]);
  }
  expect((await f.victor.request("POST", createRoute, removed)).status).toBe(404);
  expect(await launchEffects(f)).toEqual(before);
});

it("cannot turn an earlier ordinary start into a private review", async () => {
  const f = fixture(),
    client = world.host.client;
  const channel = await ok(
    client.request("POST", "/api/v1/channels", { name: randomUUID(), visibility: "private" }),
  );
  const input = draft({ kind: "channel", conversationId: Id.parse(channel.id) });
  const ordinary = {
    operationId: input.operationId,
    projectId: input.projectId,
    runtime: input.runtime,
    prompt: input.task,
  };
  const session = await ok(client.request("POST", createRoute, ordinary));
  const before = await launchEffects(f);
  expect((await post(input, client)).status).toBe(404);
  expect((await ok(client.request("POST", createRoute, ordinary))).id).toBe(session.id);
  expect(await launchEffects(f)).toEqual(before);
});

it("keeps separate concurrent operations on one root independent", async () => {
  const f = fixture(),
    client = world.host.client;
  const created = await ok(
    client.request("POST", "/api/v1/channels", { name: randomUUID(), visibility: "private" }),
  );
  const conversationId = Id.parse(created.id);
  const message = await ok(
    client.request("POST", `/api/v1/conversations/${conversationId}/messages`, { body: "Start here." }),
  );
  const thread = { kind: "thread", conversationId, threadRootId: Id.parse(message.id) } as const;
  const prepare = async () => WorkLaunchReview.parse(await ok(post(draft(thread), client)));
  const reviews = await Promise.all([prepare(), prepare()]);
  const results = await Promise.all(reviews.map((r) => client.request("POST", createRoute, confirmation(r))));
  expect(results.map((r) => r.status)).toEqual([200, 200]);
  expect(new Set(results.map((r) => r.body?.id)).size).toBe(2);
  const { rows } = await f.su.query("select reply_count from app.messages where id=$1", [
    thread.threadRootId,
  ]);
  expect(rows).toEqual([{ reply_count: 2 }]);
});
