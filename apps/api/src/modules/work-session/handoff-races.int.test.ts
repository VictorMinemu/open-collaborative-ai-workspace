import { randomUUID } from "node:crypto";
import {
  WORK_SESSION_GRAINS as G,
  Id,
  WorkLaunchReview,
  WorkSessionDraft,
  WorkSessionList,
  workLaunchPrompt,
} from "@ocw/contracts";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { eventually, FakeDevice } from "../../testing-device";
import { keysBarrier, keysFixture } from "../../testing-keys";
import { ok } from "../../testing-tool-approvals";
import { launchChat, launchEffects, launchProject } from "../../testing-work-launch";
import { deviceBarrier, grantSessionActions, sessionView } from "../../testing-work-session-core";
import { CLAUDE_CATALOG, grantWorkHost, settled } from "../../testing-workzone";
import { resolveAiWorkOrigin } from "../ai-chat";

const fixture = keysFixture();
type World = Awaited<ReturnType<typeof launchProject>>;
let world: World;
const sessions = "/api/v1/work-sessions";
beforeAll(async () => {
  const f = fixture();
  world = await launchProject(f, "service");
  await grantSessionActions(
    f.victor,
    f.victorId,
    [G.FULL_CONTROL, G.QUEUE, G.STEER, G.REORDER_QUEUE],
    world.unitId,
  );
  await grantSessionActions(f.victor, f.samId, [G.QUEUE], world.unitId);
  await grantWorkHost(f.stack, world.host.client, {
    deviceId: world.deviceId,
    projectId: world.projectId,
    runtime: "claude-code",
    maxMode: "default",
  });
});
afterAll(async () => {
  await world?.device.close();
});

async function prepare(w = world) {
  const f = fixture(),
    chat = await launchChat(f);
  const host = await chat.grant({ kind: "user", id: w.host.userId }, "view");
  const grant = await chat.grant({ kind: "user", id: f.samId }, "chat");
  await chat.grant({ kind: "user", id: f.luisId }, "view");
  const note = "Only the reviewed team may receive this sentence.";
  const messageId = await chat.send(f.sam, note);
  const input = {
    source: chat.source,
    operationId: randomUUID(),
    readerIds: [f.victorId, w.host.userId, f.samId],
    deviceId: w.deviceId,
    projectId: w.projectId,
    runtime: "claude-code",
    settings: { model: "sonnet", permissionMode: "default" },
    task: "Prepare a bounded handoff",
  };
  const review = WorkLaunchReview.parse(
    await ok(f.victor.request("POST", `${sessions}/launch-review`, input)),
  );
  expect(review.summary?.includes(note)).toBe(true);
  const { operationId, reviewId, revision, fingerprint } = review;
  const body = { operationId, origin: { operationId, reviewId, revision, fingerprint, confirmed: true } };
  const start = () => f.victor.request("POST", sessions, body);
  return { chat, host, grant, messageId, review, note, start };
}

async function launch(w = world) {
  const prepared = await prepare(w);
  const id = Id.parse((await ok(prepared.start())).id);
  const command = await w.device.command("session.start", id);
  expect(command.payload).not.toHaveProperty("launchContext");
  const path = `${sessions}/${id}`;
  const { session, prompts } = await sessionView(fixture().victor, id);
  expect(prompts).toHaveLength(1);
  const prompt = prompts[0]!;
  expect(JSON.stringify({ session, prompts, command }).includes(prepared.note)).toBe(false);
  return { ...prepared, id, path, prompt, session, command, device: w.device };
}
type Started = Awaited<ReturnType<typeof launch>>;
function idle({ id, device, command }: Started) {
  device.ack(command.id);
  device.event(id, { type: "session.started", runtime: "claude-code", runtimeSessionId: randomUUID() });
  device.event(id, { type: "session.state", status: "idle" });
}

it("preserves a reviewed queue entry against edit, reorder, steering and another prompt", async () => {
  const f = fixture(),
    launched = await launch();
  const { path, prompt, session, device, command } = launched;
  const url = `${path}/prompts/${prompt.id}`;
  try {
    const request = (body: unknown) => f.victor.request("PATCH", url, body);
    for (const patch of [{ body: "A different instruction" }, { runNext: true }, { priority: "high" }]) {
      const res = await request({
        ...patch,
        operationId: randomUUID(),
        expectedVersion: prompt.version,
        expectedQueueRevision: session.queueRevision,
      });
      expect.soft(res.status).toBe(409);
    }
    expect([403, 409]).toContain((await f.victor.request("POST", `${url}/steer`)).status);
    for (const caller of [f.victor, f.sam]) {
      const result = await caller.request("POST", `${path}/prompts`, {
        operationId: randomUUID(),
        body: "An alternate prompt",
        requestedMode: "queue",
      });
      expect.soft(result.status).toBe(409);
    }
    const view = await sessionView(f.victor, launched.id);
    expect(view.prompts.map((p) => [p.id, p.version])).toEqual([[prompt.id, prompt.version]]);
  } finally {
    device.ack(command.id, false, "start_failed");
    await deviceBarrier(device);
  }
});

it("preserves the approved audience and owner on an assignable service host", async () => {
  const f = fixture(),
    { path, id, device, command } = await launch();
  try {
    const current = await sessionView(f.sam, id);
    expect(current.session.createdBy).toBe(f.victorId);
    const expand = await f.victor.request("PUT", `${path}/visibility`, { kind: "project" });
    expect.soft(expand.status).toBe(403);
    const promote = await f.victor.request("PUT", `${path}/participants/${f.samId}/template`, {
      template: "owner",
      expectedRevision: 0,
    });
    expect.soft(promote.status).toBe(403);
    expect(await ok(f.sam.request("GET", `${path}/assign`))).toMatchObject({
      allowed: false,
      reason: "not_allowed",
    });
    expect.soft((await f.sam.request("POST", `${path}/assign`)).status).toBe(403);
    const { rows } = await f.su.query(
      "select created_by=$2 as original,visibility from app.work_sessions where id=$1",
      [id, f.victorId],
    );
    expect(rows).toEqual([{ original: true, visibility: "people" }]);
    for (const client of [f.luis, f.marta, f.eve]) {
      const result = await client.request("GET", path);
      expect(result.status).toBe(404);
    }
  } finally {
    device.ack(command.id, false, "start_failed");
    await deviceBarrier(device);
  }
});

it("rejects a stale owner decision before any session, queue, usage or card is published", async () => {
  const f = fixture(),
    w = await launchProject(f);
  try {
    const request = await prepare(w);
    expect(request.review.requiresHostConsent).toBe(true);
    const draft = WorkSessionDraft.parse(await ok(request.start(), 202));
    expect((await request.chat.revoke(request.host)).status).toBe(204);
    await request.chat.grant({ kind: "user", id: w.host.userId }, "view");
    const before = await launchEffects(f);
    const decision = await w.host.client.request(
      "POST",
      `/api/v1/work-admissions/${draft.requestId}/decision`,
      { decision: "accept", expectedRevision: 1 },
    );
    expect(decision.status).toBe(200);
    const { rows } = await f.su.query(
      `select a.state, r.protected_input is null as cleared
    from app.work_session_admissions a join app.work_launch_reviews r on r.session_id=a.session_id where a.id=$1`,
      [draft.requestId],
    );
    expect(rows).toEqual([{ state: "failed", cleared: true }]);
    expect(await launchEffects(f)).toEqual(before);
    expect(w.device.pending("session.start")).toHaveLength(0);
  } finally {
    await w.device.close();
  }
});

it("never accepts a caller-supplied delivery principal, operation, chat or tenant", async () => {
  const f = fixture(),
    { id, prompt, review, chat, device, command } = await launch();
  const core = f.stack.built.core,
    other = await launchChat(f);
  const scope = { sessionId: id, promptId: prompt.id, operationId: review.operationId };
  const resolve = (userId: string | null, delivery = scope, source = chat.source, organizationId = f.orgA) =>
    core.db.withTenant({ organizationId, userId }, (tx) =>
      resolveAiWorkOrigin(core, tx, source, { kind: "handoff" }, delivery),
    );
  try {
    for (const caller of [f.victorId, f.samId, f.martaId]) {
      await expect(resolve(caller)).rejects.toMatchObject({ statusCode: 404 });
    }
    await expect(resolve(null, { ...scope, promptId: randomUUID() })).rejects.toMatchObject({
      statusCode: 404,
    });
    await expect(resolve(null, { ...scope, operationId: randomUUID() })).rejects.toMatchObject({
      statusCode: 404,
    });
    await expect(resolve(null, scope, other.source)).rejects.toMatchObject({ statusCode: 404 });
    await expect(resolve(null, scope, chat.source, f.orgB)).rejects.toMatchObject({ statusCode: 404 });
    expect((await resolve(null)).source).toEqual(chat.source);
  } finally {
    device.ack(command.id, false, "start_failed");
    await deviceBarrier(device);
  }
});

async function receipt(id: string) {
  const { rows } = await fixture().su.query(
    `select
   (select count(*)::int from app.work_launch_origins where work_session_id=$1) as cards,
   exists(select 1 from app.device_commands where work_session_id=$1 and payload #> '{launchContext,input}' is not null) as retained,
   c.status as command_status,c.error,c.sent_at is not null as issued,p.status as prompt_status
   from app.work_prompts p left join app.device_commands c on c.work_session_id=p.work_session_id
     and c.kind='prompt' and c.payload->>'promptId'=p.id::text
   where p.work_session_id=$1`,
    [id],
  );
  expect(rows).toHaveLength(1);
  return rows[0];
}

it.each(["before hydration", "after hydration", "regrant", "destination", "policy", "host", "edit"] as const)(
  "drops private bytes when %s changes ahead of the socket write",
  async (phase) => {
    const f = fixture(),
      current = await launch();
    const { id, device, chat, note, grant, host, messageId, path } = current;
    const handler = f.stack.built.deviceHub.sessionHandler!;
    const hydrate = handler.hydrateCommand!.bind(handler);
    const barrier = keysBarrier();
    let opened = false;
    const spy = vi.spyOn(handler, "hydrateCommand").mockImplementation(async (...args) => {
      const cmd = args[1];
      if (cmd.workSessionId !== id || cmd.kind !== "prompt") return hydrate(...args);
      if (phase === "before hydration") await barrier.pause();
      const payload = await hydrate(...args);
      opened = String(payload.text).includes(note);
      if (phase !== "before hydration") await barrier.pause();
      return payload;
    });
    const rule = randomUUID();
    try {
      idle(current);
      await barrier.entered;
      expect(opened).toBe(phase !== "before hydration");
      if (phase === "policy") {
        await f.su.query(
          `insert into app.permission_rules(id,organization_id,subject_kind,subject_id,permission,effect,scope_unit_id)
       values ($1,$2,'user',$3,'work_session.prompt','deny',$4)`,
          [rule, f.orgA, f.samId, world.unitId],
        );
      } else if (phase === "edit") {
        const updated = await f.su.query(
          "update app.messages set body='Changed after approval' where id=$1 and organization_id=$2",
          [messageId, f.orgA],
        );
        expect(updated.rowCount).toBe(1);
      } else if (phase === "destination") {
        const removed = await f.su.query("delete from app.unit_memberships where user_id=$1 and unit_id=$2", [
          f.samId,
          world.unitId,
        ]);
        expect(removed.rowCount).toBe(1);
      } else if (phase === "after hydration") {
        await chat.send(f.victor, "The approved source is no longer current.");
      } else {
        expect((await chat.revoke(phase === "host" ? host : grant)).status).toBe(204);
        if (phase === "regrant") await chat.grant({ kind: "user", id: f.samId }, "chat");
      }
      barrier.release();
      await eventually(async () => (await receipt(id)).command_status === "failed");
      await deviceBarrier(device);
      await settled(f.stack, f.orgA);
      expect(await receipt(id)).toMatchObject({
        cards: 1,
        retained: false,
        command_status: "failed",
        error: "access_revoked",
        issued: false,
      });
      expect(device.pending("prompt").some((frame) => frame.sessionId === id)).toBe(false);
      expect(JSON.stringify(device.frames).includes(note)).toBe(false);
      for (const client of [f.marta, f.luis, f.eve]) {
        const denied = await client.request("GET", path);
        expect(denied.status).toBe(404);
        expect(JSON.stringify(denied.body).includes(note)).toBe(false);
      }
      if (phase === "regrant" || phase === "before hydration") {
        expect((await f.sam.request("GET", path)).status).toBe(404);
        expect((await f.sam.request("PUT", `${path}/follow`)).status).toBe(404);
        expect((await f.sam.request("GET", `${path}/transcript`)).status).toBe(404);
        const list = WorkSessionList.parse(await ok(f.sam.request("GET", sessions)));
        expect(list.sessions.some((s) => s.id === id)).toBe(false);
        const visible = await f.stack.built.core.db.withTenant(
          { organizationId: f.orgA, userId: f.samId },
          async (tx) => (await tx.execute(sql`select 1 from app.work_sessions where id=${id}`)).rows.length,
        );
        expect(visible).toBe(0);
      }
    } finally {
      barrier.release();
      spy.mockRestore();
      if (phase === "policy") await f.su.query("delete from app.permission_rules where id=$1", [rule]);
      if (phase === "destination")
        await f.su.query(
          "insert into app.unit_memberships(organization_id,unit_id,user_id,role) values ($1,$2,$3,'member') on conflict do nothing",
          [f.orgA, world.unitId, f.samId],
        );
    }
  },
);

it("serializes the winning claim and never repeats uncertain bytes after a grant is removed and restored", async () => {
  const f = fixture(),
    current = await launch();
  const { device, id, review, chat, grant, messageId, note } = current;
  const hub = f.stack.built.deviceHub;
  const send = hub.withCurrentSocket.bind(hub),
    barrier = keysBarrier();
  const spy = vi.spyOn(hub, "withCurrentSocket").mockImplementation(async (...args) => {
    const cmd = args[3],
      fence = args[4];
    if (cmd?.kind === "prompt" && cmd.workSessionId === id && fence && args[2]) {
      const allowed = fence.allowed.bind(fence);
      args[4] = {
        ...fence,
        allowed: async (tx) => {
          const ok = await allowed(tx);
          if (ok) await barrier.pause();
          return ok;
        },
      };
    }
    return send(...args);
  });
  try {
    idle(current);
    await barrier.entered;
    expect((await receipt(id)).issued).toBe(false);
    await expect(
      f.su.query("select 1 from app.messages where id=$1 for update nowait", [messageId]),
    ).rejects.toMatchObject({ code: "55P03" });
    await expect(
      f.su.query("select 1 from app.ai_chat_grants where id=$1 for update nowait", [grant]),
    ).rejects.toMatchObject({ code: "55P03" });
    await expect(
      f.su.query("select 1 from app.unit_memberships where user_id=$1 and unit_id=$2 for update nowait", [
        f.samId,
        world.unitId,
      ]),
    ).rejects.toMatchObject({ code: "55P03" });
    const policy = await f.su.query("select pg_try_advisory_xact_lock(hashtextextended($1,0)) as unlocked", [
      `delegation:${f.orgA}`,
    ]);
    expect(policy.rows).toEqual([{ unlocked: false }]);
    const change = chat.revoke(grant);
    barrier.release();
    expect((await change).status).toBe(204);
    const frame = await device.command("prompt", id);
    expect(frame.payload.text === workLaunchPrompt(review.task, review.summary)).toBe(true);
    await eventually(async () => (await receipt(id)).issued);
    expect(await receipt(id)).toMatchObject({ retained: false, cards: 1, command_status: "sent" });
    await chat.grant({ kind: "user", id: f.samId }, "chat");
    await device.close();
    world.device = await FakeDevice.connect(f.stack.baseUrl, world.token, [id], {
      host: "service",
      claudeVersion: CLAUDE_CATALOG.runtimeVersion,
    });
    await deviceBarrier(world.device);
    expect(world.device.pending("prompt")).toHaveLength(0);
    expect(JSON.stringify(world.device.frames).includes(note)).toBe(false);
    expect(await receipt(id)).toMatchObject({ command_status: "sent", retained: false, issued: true });
    world.device.ack(frame.id);
    world.device.ack(frame.id, false, "duplicate");
    await deviceBarrier(world.device);
    expect(await receipt(id)).toMatchObject({ command_status: "acked", retained: false, cards: 1 });
  } finally {
    barrier.release();
    spy.mockRestore();
  }
});
