import { randomUUID } from "node:crypto";
import { Id, WorkLaunchReview, type WorkLaunchSource, WorkSessionDraft } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { type TestClient, WEB_ORIGIN } from "../../testing";
import { eventually } from "../../testing-device";
import { keysBarrier, keysFixture } from "../../testing-keys";
import { ok } from "../../testing-tool-approvals";
import { launchEffects, launchProject } from "../../testing-work-launch";
import { deviceBarrier } from "../../testing-work-session-core";
import { grantWorkHost, settled } from "../../testing-workzone";

const fixture = keysFixture();
const create = "/api/v1/work-sessions",
  admissions = "/api/v1/work-admissions";
let world: Awaited<ReturnType<typeof launchProject>>;
let channel: WorkLaunchSource;
beforeAll(async () => {
  const f = fixture();
  world = await launchProject(f);
  const row = await ok(
    f.victor.request("POST", "/api/v1/channels", { name: randomUUID(), visibility: "private" }),
  );
  channel = { kind: "channel", conversationId: Id.parse(row.id) };
}, 120_000);
afterAll(async () => {
  await world?.device.close();
});

async function intent(source = channel, target = world) {
  const f = fixture();
  const input = {
    source,
    operationId: randomUUID(),
    projectId: target.projectId,
    deviceId: target.deviceId,
    runtime: "claude-code",
    settings: { model: "sonnet", permissionMode: "default" },
    task: `Private request ${randomUUID()}`,
    readerIds: [f.victorId, target.host.userId, f.samId],
  };
  const review = WorkLaunchReview.parse(await ok(f.victor.request("POST", `${create}/launch-review`, input)));
  const { operationId, reviewId, revision, fingerprint } = review;
  const body = {
    operationId,
    origin: { operationId, reviewId, revision, fingerprint, confirmed: true as const },
  };
  const start = () => f.victor.request("POST", create, body);
  return { review, body, start };
}

async function pending(source = channel, target = world) {
  const f = fixture(),
    launch = await intent(source, target);
  expect(launch.review.requiresHostConsent).toBe(true);
  const initial = await launch.start();
  expect(initial.status).toBe(202);
  const draft = WorkSessionDraft.parse(initial.body);
  expect(draft).toMatchObject({ state: "pending", revision: 1, expiresAt: launch.review.expiresAt });
  const url = `${admissions}/${draft.requestId}`;
  const decide = (
    decision: "accept" | "reject" = "accept",
    client = target.host.client,
    expectedRevision = 1,
  ) => client.request("POST", `${url}/decision`, { decision, expectedRevision });
  return { ...launch, draft, url, decide, status: () => f.victor.request("GET", url) };
}

it("keeps the accepted review private until the owner independently admits the original requester", async () => {
  const f = fixture(),
    before = await launchEffects(f);
  const { body, review, start, draft, decide, status } = await pending();
  expect((await start()).body).toEqual(draft);
  expect((await status()).body).toEqual(draft);
  const ownerList = await ok(world.host.client.request("GET", admissions));
  expect(ownerList).toEqual({
    requests: [
      {
        requestId: draft.requestId,
        requesterId: f.victorId,
        deviceId: world.deviceId,
        projectId: world.projectId,
        runtime: review.runtime,
        permissionMode: review.settings.permissionMode,
        revision: 1,
        expiresAt: review.expiresAt,
      },
    ],
  });
  for (const client of [f.eve, f.sam, f.victor]) expect((await decide("accept", client)).status).toBe(404);
  expect((await decide("accept", world.host.client, 2)).status).toBe(409);
  expect(await launchEffects(f)).toEqual(before);
  const prior = await f.su.query(
    `select a.session_id=r.session_id as reserved, a.created_at=r.created_at as same_time,
       a.expires_at=r.expires_at as deadline, a.first_prompt_id is not null as prompt,
       a.intent->'origin'=$2::jsonb as exact, position($3 in a.intent::text)=0 as private,
       r.state, a.client_kind, a.origin_device_id
     from app.work_session_admissions a join app.work_launch_reviews r on a.operation_id=r.operation_id
     where a.id=$1`,
    [draft.requestId, JSON.stringify(body.origin), review.task],
  );
  expect(prior.rows).toEqual([
    {
      reserved: true,
      same_time: true,
      deadline: true,
      prompt: true,
      exact: true,
      private: true,
      state: "pending",
      client_kind: "web",
      origin_device_id: null,
    },
  ]);
  const [one, two] = await Promise.all([decide(), decide()]);
  expect([one.status, two.status]).toEqual([200, 200]);
  expect((await status()).body).toEqual({
    ...draft,
    state: "activated",
    revision: 4,
    activeSessionId: draft.sessionId,
  });
  expect((await ok(start())).id).toBe(draft.sessionId);
  const after = await f.su.query(
    `select s.id=$1 and s.created_by=$2 as session, p.author_user_id=$2 and p.author_agent_id is null as author,
       a.decided_by=$3 and a.intent is null and a.owner_user_id=$3 as approved,
       p.id=a.first_prompt_id and p.created_at=a.created_at and p.operation_id=a.operation_id and p.body=$4 as exact,
       p.client_kind,p.origin_device_id,p.execution_device_id=$5 as execution,
       o.initiator_id=$2 and o.work_session_id=$1 and o.review_id=r.id as posted,
       r.state, r.protected_input is null as erased,
       (select count(*)::int from app.device_commands where work_session_id=s.id and kind='session.start') as starts
     from app.work_sessions s join app.work_prompts p on p.work_session_id=s.id
     join app.work_session_admissions a on a.activated_session_id=s.id
     join app.work_launch_reviews r on r.session_id=s.id join app.work_launch_origins o on o.work_session_id=s.id
     where a.id=$6`,
    [draft.sessionId, f.victorId, world.host.userId, review.task, world.deviceId, draft.requestId],
  );
  expect(after.rows).toEqual([
    {
      session: true,
      author: true,
      approved: true,
      exact: true,
      client_kind: "web",
      origin_device_id: null,
      execution: true,
      posted: true,
      state: "consumed",
      erased: true,
      starts: 1,
    },
  ]);
  // A real delivery through the fake runtime must bill the author, never the
  // person who owns the host and approved this one start.
  const { device } = world,
    { sessionId } = draft;
  const launch = await device.command("session.start", sessionId);
  expect(device.pending("prompt")).toHaveLength(0);
  device.ack(launch.id);
  device.event(sessionId, {
    type: "session.started",
    runtime: "claude-code",
    runtimeSessionId: randomUUID(),
  });
  device.event(sessionId, { type: "session.state", status: "idle" });
  const first = await device.command("prompt", sessionId);
  expect(first.payload.text === review.task).toBe(true);
  const promptId = Id.parse(first.payload.promptId);
  device.ack(first.id);
  device.emitTurn(sessionId, { promptId, text: "Done" });
  const diff = await device.command("diff.request", sessionId);
  device.ack(diff.id);
  await deviceBarrier(device);
  await settled(f.stack, f.orgA);
  expect((await ok(start())).id).toBe(sessionId);
  const usage = await f.su.query(
    `select u.requester_user_id=$2 as payer, a.first_prompt_id=$3 as exact,
     (select count(*)::int from app.device_commands where work_session_id=u.work_session_id and kind='prompt') as dispatched
     from app.ai_usage_records u join app.work_session_admissions a on a.session_id=u.work_session_id
     where u.work_session_id=$1 and u.kind='work_zone'`,
    [sessionId, f.victorId, promptId],
  );
  expect(usage.rows).toEqual([{ payer: true, exact: true, dispatched: 1 }]);
});

async function drop(client: TestClient, path: string, body: unknown, status: number) {
  const response = await fetch(fixture().stack.baseUrl + path, {
    method: "POST",
    headers: { cookie: client.cookieHeader, origin: WEB_ORIGIN, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  await response.body?.cancel();
  expect(response.status).toBe(status);
}

async function evidence(draft: WorkSessionDraft) {
  const { rows } = await fixture().su.query(
    `select a.state, a.revision, a.intent is null as erased, r.protected_input is null as cleared,
       (select count(*)::int from app.work_launch_origins where work_session_id=a.session_id) as cards,
       (select count(*)::int from app.work_sessions where id=a.session_id) as sessions,
       (select count(*)::int from app.work_prompts where work_session_id=a.session_id) as prompts,
       (select count(*)::int from app.device_commands where work_session_id=a.session_id and kind='session.start') as starts
     from app.work_session_admissions a join app.work_launch_reviews r on r.session_id=a.session_id
     where a.id=$1 and a.session_id=$2`,
    [draft.requestId, draft.sessionId],
  );
  expect(rows).toHaveLength(1);
  return rows[0];
}
const zero = { cards: 0, sessions: 0, prompts: 0, starts: 0 };
const once = { cards: 1, sessions: 1, prompts: 1, starts: 1 };
const closed = { erased: true, cleared: true };

it("recovers both dropped replies without changing the attribution of the request or owner decision", async () => {
  const f = fixture(),
    launch = await intent();
  await drop(f.victor, create, launch.body, 202);
  const lookup = `${admissions}/by-operation/${launch.body.operationId}`;
  const draft = WorkSessionDraft.parse(await ok(f.victor.request("GET", lookup)));
  const concurrent = await Promise.all([launch.start(), launch.start()]);
  expect(concurrent.map((r) => [r.status, r.body])).toEqual([
    [202, draft],
    [202, draft],
  ]);
  expect((await world.host.client.request("GET", lookup)).status).toBe(404);
  expect((await f.eve.request("GET", lookup)).status).toBe(404);
  await drop(
    world.host.client,
    `${admissions}/${draft.requestId}/decision`,
    { expectedRevision: 1, decision: "accept" },
    200,
  );
  expect((await ok(launch.start())).id).toBe(draft.sessionId);
  expect(await evidence(draft)).toEqual({ ...once, ...closed, state: "activated", revision: 4 });
  const { rows } = await f.su.query(
    `select action, actor_id, user_id, device_id, metadata, position($2 in metadata::text)=0 as private
     from app.audit_events where session_id=$1 and action in
      ('work_admission.accepted','work_session.created','work_prompt.queued') order by action`,
    [draft.sessionId, launch.review.task],
  );
  expect(rows.map((e) => [e.action, e.actor_id, e.user_id, e.device_id, e.private])).toEqual([
    ["work_admission.accepted", world.host.userId, f.victorId, world.deviceId, true],
    ["work_prompt.queued", f.victorId, f.victorId, world.deviceId, true],
    ["work_session.created", f.victorId, f.victorId, world.deviceId, true],
  ]);
  expect(rows[2].metadata).toMatchObject({
    reviewId: launch.review.reviewId,
    operationId: launch.body.operationId,
    admissionId: draft.requestId,
    hostOwnerId: world.host.userId,
    hostGrantId: null,
    originDeviceId: null,
  });
});

it.each(["accepted", "promoting"] as const)(
  "recovers a committed %s review after an interruption without duplicating the card",
  async (state) => {
    const f = fixture(),
      { start, draft, decide, status } = await pending();
    const audit = f.stack.built.core.audit,
      record = audit.record.bind(audit);
    const failAt = state === "accepted" ? "work_admission.promoting" : "work_session.created";
    const failure = vi.spyOn(audit, "record").mockImplementation(async (tx, event) => {
      if (event.sessionId === draft.sessionId && event.action === failAt)
        throw new Error("Interrupted promotion");
      return record(tx, event);
    });
    try {
      expect((await decide()).status).toBe(500);
    } finally {
      failure.mockRestore();
    }
    const revision = state === "accepted" ? 2 : 3;
    expect((await status()).body).toEqual({ ...draft, state, revision });
    expect(await evidence(draft)).toEqual({ ...zero, state, revision, erased: false, cleared: false });
    const [one, two, owner] = await Promise.all([start(), start(), decide()]);
    expect([one.status, two.status, owner.status]).toEqual([200, 200, 200]);
    expect([one.body?.id, two.body?.id]).toEqual([draft.sessionId, draft.sessionId]);
    expect(await evidence(draft)).toEqual({ ...once, ...closed, state: "activated", revision: 4 });
  },
);

it.each(["rejected", "withdrawn", "expired"] as const)(
  "erases a %s review and prevents a late owner decision from reopening it",
  async (state) => {
    const f = fixture(),
      before = await launchEffects(f);
    const { draft, url, start, decide, status } = await pending();
    if (state === "rejected") expect((await decide("reject")).status).toBe(200);
    else if (state === "withdrawn")
      expect((await f.victor.request("DELETE", url, { expectedRevision: 1 })).status).toBe(200);
    else {
      await f.su.query(
        "update app.work_session_admissions set expires_at=clock_timestamp()-interval '1 second' where id=$1",
        [draft.requestId],
      );
      expect((await decide()).status).toBe(409);
    }
    expect(await evidence(draft)).toEqual({ ...zero, ...closed, state, revision: 2 });
    const receipt = await ok(status());
    expect(receipt).toMatchObject({ state, revision: 2, sessionId: draft.sessionId });
    expect((await start()).body).toEqual(receipt);
    expect((await decide()).status).toBe(404);
    expect(await launchEffects(f)).toEqual(before);
  },
);

async function thread() {
  const f = fixture();
  const { id } = await ok(
    f.victor.request("POST", "/api/v1/channels", { name: randomUUID(), visibility: "private" }),
  );
  const conversationId = Id.parse(id);
  const root = await ok(
    f.victor.request("POST", `/api/v1/conversations/${conversationId}/messages`, { body: "Review this." }),
  );
  return { kind: "thread", conversationId, threadRootId: Id.parse(root.id) } as const;
}

type Pending = Awaited<ReturnType<typeof pending>>;

/** Stop at the durable decision or at the last launch write, preserving all real locks. */
async function pausePromotion(request: Pending, action: "work_admission.promoting" | "work_session.created") {
  const audit = fixture().stack.built.core.audit,
    record = audit.record.bind(audit);
  const held = keysBarrier();
  const spy = vi.spyOn(audit, "record").mockImplementation(async (tx, event) => {
    await record(tx, event);
    if (event.action === action && event.sessionId === request.draft.sessionId) await held.pause();
  });
  const response = request.decide();
  const release = () => {
    held.release();
    spy.mockRestore();
  };
  try {
    await Promise.race([
      held.entered,
      response.then(() => {
        throw new Error("Promotion ended before the expected transition");
      }),
    ]);
    return { release, response };
  } catch (error) {
    release();
    throw error;
  }
}

it.each([
  ["edit", "change"],
  ["revoke", "change"],
  ["edit", "launch"],
  ["revoke", "launch"],
] as const)("serializes a source %s with a concurrent promotion when the %s wins", async (action, winner) => {
  const f = fixture(),
    source = await thread(),
    request = await pending(source);
  const change = async () => {
    if (action === "edit")
      await ok(
        f.victor.request("PATCH", `/api/v1/messages/${source.threadRootId}`, { body: "New version." }),
      );
    else
      expect(
        (
          await f.su.query(
            "delete from app.conversation_members where conversation_id=$1 and member_kind='user' and member_id=$2",
            [source.conversationId, f.victorId],
          )
        ).rowCount,
      ).toBe(1);
  };
  const held = await pausePromotion(
    request,
    winner === "change" ? "work_admission.promoting" : "work_session.created",
  );
  let concurrent: Promise<void> | undefined;
  try {
    if (winner === "change") await change();
    else {
      // A second real connection cannot take the conflicting lock, even before COMMIT.
      const competing =
        action === "edit"
          ? f.su.query("select id from app.messages where id=$1 for update nowait", [source.threadRootId])
          : f.su.query(
              "select member_id from app.conversation_members where conversation_id=$1 and member_id=$2 for update nowait",
              [source.conversationId, f.victorId],
            );
      await expect(competing).rejects.toMatchObject({ code: "55P03" });
      concurrent = change();
    }
  } finally {
    held.release();
    await concurrent;
  }
  expect((await held.response).status).toBe(200);
  expect(await evidence(request.draft)).toEqual({
    ...(winner === "change" ? zero : once),
    ...closed,
    state: winner === "change" ? "failed" : "activated",
    revision: 4,
  });
  if (winner === "launch" && action === "revoke") expect((await request.start()).status).toBe(404);
  if (winner === "change") expect((await request.status()).body).toMatchObject({ state: "failed" });
});

it.each([
  ["creator", "channel.post"],
  ["creator", "work_session.create"],
  ["creator", "work_session.prompt"],
  ["creator", "device.use"],
  ["reader", "work_session.read"],
] as const)(
  "refuses a newly denied %s permission %s without narrowing the audience or changing the author",
  async (subject, permission) => {
    const f = fixture(),
      request = await pending(),
      before = await launchEffects(f);
    const id = randomUUID();
    await f.su.query(
      "insert into app.permission_rules(id,organization_id,subject_kind,subject_id,permission,effect) values ($1,$2,'user',$3,$4,'deny')",
      [id, f.orgA, subject === "creator" ? f.victorId : f.samId, permission],
    );
    try {
      expect((await request.decide()).status).toBe(200);
      expect(await evidence(request.draft)).toEqual({ ...zero, ...closed, state: "failed", revision: 4 });
    } finally {
      await f.su.query("delete from app.permission_rules where id=$1", [id]);
    }
    expect((await request.start()).body).toMatchObject({ state: "failed", revision: 4 });
    expect(await launchEffects(f)).toEqual(before);
  },
);

it.each(["owner", "generation", "runtime"] as const)(
  "refuses a changed host %s after owner consent",
  async (change) => {
    const f = fixture(),
      request = await pending(),
      before = await launchEffects(f);
    const current = await f.su.query(
      "select runtime_catalog,key_generation,owner_user_id from app.devices where id=$1",
      [world.deviceId],
    );
    const { runtime_catalog, key_generation, owner_user_id } = current.rows[0];
    const held = await pausePromotion(request, "work_admission.promoting");
    try {
      await f.su.query(
        "update app.devices set runtime_catalog=$2::jsonb,key_generation=$3,owner_user_id=$4 where id=$1",
        [
          world.deviceId,
          JSON.stringify(change === "runtime" ? [] : runtime_catalog),
          change === "generation" ? key_generation + 1 : key_generation,
          change === "owner" ? f.luisId : owner_user_id,
        ],
      );
      held.release();
      expect((await held.response).status).toBe(200);
      expect(await evidence(request.draft)).toEqual({ ...zero, ...closed, state: "failed", revision: 4 });
    } finally {
      held.release();
      await f.su.query(
        "update app.devices set runtime_catalog=$2::jsonb,key_generation=$3,owner_user_id=$4 where id=$1",
        [world.deviceId, JSON.stringify(runtime_catalog), key_generation, owner_user_id],
      );
    }
    expect(await launchEffects(f)).toEqual(before);
  },
);

it.each(["proof", "marker", "client"] as const)(
  "rejects a substituted %s on the retained private intent",
  async (field) => {
    const f = fixture(),
      request = await pending(),
      before = await launchEffects(f);
    const path =
      field === "proof"
        ? ["origin", "fingerprint"]
        : field === "marker"
          ? ["prompt"]
          : ["_admission", "clientKind"];
    const value = field === "proof" ? "0".repeat(64) : field === "marker" ? "replaced" : "mobile";
    await f.su.query(
      "update app.work_session_admissions set intent=jsonb_set(intent,$2::text[],$3::jsonb) where id=$1",
      [request.draft.requestId, path, JSON.stringify(value)],
    );
    expect((await request.decide()).status).toBe(200);
    expect(await evidence(request.draft)).toEqual({ ...zero, ...closed, state: "failed", revision: 4 });
    expect(await launchEffects(f)).toEqual(before);
  },
);

it("keeps a service unit grant distinct from an owner's admission and honors only an existing reviewed host grant", async () => {
  const f = fixture(),
    service = await launchProject(f, "service");
  try {
    // ADR-0168: the owner's own link answers for them; a folder somebody else linked still asks.
    expect((await intent(channel, service)).review.requiresHostConsent).toBe(false);
    await f.su.query("update app.work_project_repos set linked_by=$2 where project_id=$1", [
      service.projectId,
      f.victorId,
    ]);
    const request = await pending(channel, service);
    expect((await request.decide()).status).toBe(200);
    expect(await evidence(request.draft)).toEqual({ ...once, ...closed, state: "activated", revision: 4 });
    const grant = await grantWorkHost(f.stack, service.host.client, {
      deviceId: service.deviceId,
      projectId: service.projectId,
      runtime: "claude-code",
      maxMode: "default",
    });
    const launch = await intent(channel, service);
    expect(launch.review.requiresHostConsent).toBe(false);
    const session = await ok(launch.start());
    const { rows } = await f.su.query(
      "select grant_id,grant_revision from app.work_session_admissions where session_id=$1",
      [session.id],
    );
    expect(rows).toEqual([{ grant_id: grant.id, grant_revision: grant.revision }]);
  } finally {
    await service.device.close();
  }
});

it("refuses an offline host after acceptance without another destination or a deferred command", async () => {
  const f = fixture(),
    request = await pending(),
    before = await launchEffects(f);
  const held = await pausePromotion(request, "work_admission.promoting");
  try {
    await world.device.close();
    // The socket disappears immediately. The database's presence grace period
    // must not let the disconnected execution host through.
    await eventually(async () => !f.stack.built.deviceHub.isConnectedHere(world.deviceId));
  } finally {
    held.release();
  }
  expect((await held.response).status).toBe(200);
  expect(await evidence(request.draft)).toEqual({ ...zero, ...closed, state: "failed", revision: 4 });
  expect(await launchEffects(f)).toEqual(before);
});
