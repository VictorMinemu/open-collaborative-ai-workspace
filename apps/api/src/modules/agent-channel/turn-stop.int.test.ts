import { randomUUID } from "node:crypto";
import { type ActivityStep, AgentTurnStopResponse } from "@ocw/contracts";
import { agentTurns } from "@ocw/db";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { finishFixtureTurns, type TestClient } from "../../testing";
import { codeOf, type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import {
  ageTurn,
  drainTaskJobs,
  queuedTaskJobs,
  reportTurnDone,
  startTaskFor,
  taskRow,
} from "../../testing-tasks";
import { recordStep } from "./activity";
import { claimToolCall } from "./claim";

/**
 * 07.23-19 (D-09, D-17; AGS-07; T-07.23-19-01 … -05): Stop for a bot turn, platform-authoritative. A person stops a
 * running turn (`POST /api/v1/agent-turns/:eventId/stop`): the turn is marked stopped in one conditional update, the
 * cell hears `agent.turn_stop.v1` on `cell:<org>` (the plugin aborts the run, plan 06), the conversation's readers hear
 * the ids-only ephemeral `agent.turn_stopped`, and one `agent.turn.stop` is audited. From then on the Agent Channel API
 * refuses that turn's tool calls and posts (`turn_stopped`). Real PostgreSQL + Redis + pg-boss and the in-memory
 * sandboxd.
 *
 * Cast: Sam Lee (standard) owns the personal agent Nova (C = an agent chat with it); Alex Kim is another member; Víctor
 * Ruiz is the admin (a moderator of every channel). Scout is the team bot (#eng, Sam's DM). Eve is organization B's
 * admin.
 */

let s: SandboxStack;
let novaId: string;
/** Sam's DM with Nova (its first chat) and an agent chat with Nova. */
let novaDm: string;
let chatId: string;
/** Public: Scout, Sam and Alex (Víctor created it). */
let engId: string;

const core = () => s.stack.built.core;

/** `who` writes in `conversationId` (mentioning `@<handle>` when given); `agentId`'s delivered turn. */
async function turnIn(
  who: TestClient,
  conversationId: string,
  agentId: string,
  opts: { handle?: string; threadRootId?: string } = {},
): Promise<Json> {
  await s.su.query("delete from app.agent_usage_daily");
  await finishFixtureTurns(s.stack, s.su, conversationId, agentId);
  const text = `please look into it ${randomUUID().slice(0, 6)}`;
  const msg = await ok(
    who.request("POST", `/api/v1/conversations/${conversationId}/messages`, {
      body: opts.handle ? `@${opts.handle} ${text}` : text,
      ...(opts.threadRootId ? { threadRootId: opts.threadRootId } : {}),
    }) as Promise<Res>,
  );
  const rows = (
    await s.su.query(
      "select payload from app.stream_events where stream_id = $1 and type = 'agent.mention.v1' and payload->'message'->>'id' = $2 and payload->'agent'->>'id' = $3",
      [`cell:${s.orgA}`, msg.id, agentId],
    )
  ).rows;
  expect(rows, `one delivered turn of ${agentId}`).toHaveLength(1);
  return rows[0].payload as Json;
}

const stop = (who: TestClient, eventId: string) =>
  who.request("POST", `/api/v1/agent-turns/${eventId}/stop`) as Promise<Res>;

const turnRow = async (eventId: string) =>
  (
    await s.su.query(
      "select stopped_at, stopped_by_user_id, done_at, tool_calls, web_calls from app.agent_turns where event_id = $1",
      [eventId],
    )
  ).rows[0] as Json;

const stopAudits = async (eventId: string) =>
  (
    await s.su.query(
      "select organization_id, actor_kind, actor_id, agent_id, user_id, resource_type, resource_id, result, metadata from app.audit_events where action = 'agent.turn.stop' and metadata->>'eventId' = $1",
      [eventId],
    )
  ).rows as Json[];

const stopFrames = async (eventId: string) =>
  (
    await s.su.query(
      "select stream_id, payload from app.stream_events where type = 'agent.turn_stop.v1' and payload->>'eventId' = $1",
      [eventId],
    )
  ).rows as Json[];

/** Frames published on `topic` while `fn` runs (and `settleMs` after it). */
async function framesDuring<T>(topic: string, fn: () => Promise<T>, settleMs = 300) {
  const frames: Json[] = [];
  const off = await core().realtime.listen(topic, (f) => frames.push(f as unknown as Json));
  try {
    const result = await fn();
    await new Promise((r) => setTimeout(r, settleMs));
    return { result, frames };
  } finally {
    await off();
  }
}

/** The cell's flat reply to a delivered event (a private bot chat or a DM). */
const replyTo = (ev: Json, text = "Here is what I found.") =>
  s.cell("/messages", {
    agentId: ev.agent.id,
    conversationId: ev.conversation.id,
    threadRootMessageId: ev.conversation.kind === "channel" ? ev.thread.rootMessageId : null,
    inReplyToMessageId: ev.message.id,
    eventId: ev.eventId,
    text,
    idempotencyKey: `evt:${ev.eventId}:${randomUUID().slice(0, 6)}`,
  });

const cardFor = (ev: Json) =>
  s.cell("/cards", {
    agentId: ev.agent.id,
    conversationId: ev.conversation.id,
    threadRootId: null,
    eventId: ev.eventId,
    idempotencyKey: `card-${randomUUID()}`,
    card: {
      kind: "deployment",
      title: "Deploy api v2.3",
      fields: [{ label: "Environment", value: "production" }],
      status: "running",
      actions: [{ kind: "follow", label: "Follow" }],
      summary: "Deploying api v2.3 to production",
    },
  });

const agentMessagesIn = async (conversationId: string, agentId: string) =>
  Number(
    (
      await s.su.query(
        "select count(*)::int as n from app.messages where conversation_id = $1 and author_kind = 'agent' and author_id = $2",
        [conversationId, agentId],
      )
    ).rows[0].n,
  );

beforeAll(async () => {
  s = await startSandboxStack();
  await s.su.query("update app.agents set status = 'ready' where id = $1", [s.scoutId]);
  await s.setPolicy({ enabled: true });
  const personal = await ok(
    s.sam.request("POST", "/api/v1/agents/personal", { name: "Nova" }) as Promise<Res>,
  );
  novaId = personal.agent.id as string;
  novaDm = personal.dmId as string;
  await s.su.query("update app.agents set status = 'ready' where id = $1", [novaId]);
  const opened = await ok(
    s.sam.request("POST", `/api/v1/agents/${novaId}/chats`, { body: "Plan the Q1 launch" }) as Promise<Res>,
  );
  chatId = opened.chat.id as string;

  engId = (await ok(s.victor.request("POST", "/api/v1/channels", { name: "eng" }) as Promise<Res>))
    .id as string;
  await ok(
    s.victor.request("POST", `/api/v1/channels/${engId}/members`, {
      kind: "agent",
      id: s.scoutId,
    }) as Promise<Res>,
  );
  for (const c of [s.sam, s.alex])
    await ok(c.request("POST", `/api/v1/channels/${engId}/join`) as Promise<Res>);
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

afterEach(async () => {
  await s.su.query("delete from app.agent_usage_daily");
});

// ================================================================ Task 1 (tracer)

describe("tracer: Sam stops Nova's running turn in his agent chat; the turn can do nothing more (D-09)", () => {
  let ev: Json;

  it("200 stopped; the row is marked; the cell, the readers and the audit hear it with ids only", async () => {
    ev = await turnIn(s.sam, chatId, novaId);
    const { result: res, frames } = await framesDuring(`conv:${chatId}`, () => stop(s.sam, ev.eventId));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ stopped: true, alreadyStopped: false });
    expect(AgentTurnStopResponse.safeParse(res.body).success).toBe(true);

    const row = await turnRow(ev.eventId);
    expect(row.stopped_at).not.toBeNull();
    expect(row.stopped_by_user_id).toBe(s.samId);
    expect(row.done_at).toBeNull();

    // The cell's control frame (plan 06 aborts that run): ids only, on organization A's cell stream.
    const cellFrames = await stopFrames(ev.eventId);
    expect(cellFrames).toHaveLength(1);
    expect(cellFrames[0]?.stream_id).toBe(`cell:${s.orgA}`);
    expect(cellFrames[0]?.payload).toEqual({ eventId: ev.eventId, agentId: novaId });

    // The readers' ephemeral: exactly these keys (Pitfall 10), never a name, a text or the stopper.
    const stopped = frames.filter((f) => f.type === "agent.turn_stopped");
    expect(stopped).toHaveLength(1);
    expect(stopped[0]?.op).toBe("eph");
    expect(stopped[0]?.data).toEqual({
      eventId: ev.eventId,
      agentId: novaId,
      conversationId: chatId,
      threadRootId: null,
    });

    const audits = await stopAudits(ev.eventId);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      organization_id: s.orgA,
      actor_kind: "user",
      actor_id: s.samId,
      agent_id: novaId,
      user_id: s.samId,
      resource_type: "agent_turn",
      resource_id: ev.eventId,
      result: "success",
    });
    expect(audits[0]?.metadata).toEqual({
      eventId: ev.eventId,
      agentId: novaId,
      conversationId: chatId,
      requesterUserId: s.samId,
    });
  });

  it("its tool call is refused `turn_stopped` and no counter moves", async () => {
    const before = await turnRow(ev.eventId);
    const res = await s.cell("/tool-calls", {
      eventId: ev.eventId,
      agentId: novaId,
      tool: "web_search",
      params: { query: "q1 launch checklist" },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ allowed: false, reason: "turn_stopped" });
    const after = await turnRow(ev.eventId);
    expect({ tool: after.tool_calls, web: after.web_calls }).toEqual({
      tool: before.tool_calls,
      web: before.web_calls,
    });
    const [call] = (
      await s.su.query("select decision, reason from app.agent_tool_calls where id = $1", [res.body?.callId])
    ).rows;
    expect(call).toEqual({ decision: "denied", reason: "turn_stopped" });
  });

  it("the claim itself refuses a stopped turn even with a stale row (race-free: one conditional UPDATE)", async () => {
    const c = core();
    const claimed = await c.db.withTenant({ organizationId: s.orgA, userId: s.samId }, async (tx) => {
      const [stale] = await tx.select().from(agentTurns).where(eq(agentTurns.eventId, ev.eventId));
      if (!stale) throw new Error("turn missing");
      // The row as a route read it before the stop landed.
      return claimToolCall(tx, c, {
        cell: { organizationId: s.orgA, cellId: s.orgA, credentialId: "env", source: "env" },
        turn: { ...stale, stoppedAt: null, stoppedByUserId: null },
        tool: "web_search",
        flags: { untrustedOutput: true, sideEffecting: false },
        web: true,
        sourceKind: "builtin",
        sourceId: null,
        target: "duckduckgo.com",
        reason: null,
      });
    });
    expect(claimed).toMatchObject({ allowed: false, reason: "turn_stopped" });
  });

  it("its message post is refused 409 `turn_stopped`, nothing is stored, the refusal is audited", async () => {
    const before = await agentMessagesIn(chatId, novaId);
    const res = await replyTo(ev);
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(codeOf(res)).toBe("turn_stopped");
    expect(await agentMessagesIn(chatId, novaId)).toBe(before);
    const refused = (
      await s.su.query(
        "select actor_id, agent_id, metadata from app.audit_events where action = 'agent.message.refused' and metadata->>'eventId' = $1",
        [ev.eventId],
      )
    ).rows as Json[];
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({
      actor_id: novaId,
      agent_id: novaId,
      metadata: { reason: "turn_stopped", route: "messages", conversationId: chatId, eventId: ev.eventId },
    });
  });

  it("its card post is refused the same way", async () => {
    const before = await agentMessagesIn(chatId, novaId);
    const res = await cardFor(ev);
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(codeOf(res)).toBe("turn_stopped");
    expect(await agentMessagesIn(chatId, novaId)).toBe(before);
    const refused = (
      await s.su.query(
        "select metadata from app.audit_events where action = 'agent.message.refused' and metadata->>'eventId' = $1 and metadata->>'route' = 'cards'",
        [ev.eventId],
      )
    ).rows as Json[];
    expect(refused).toHaveLength(1);
    expect(refused[0]?.metadata).toMatchObject({ reason: "turn_stopped" });
  });

  it("every route that asks for a live turn treats it as ended (`liveTurn`): the sandbox answers 403 `no_trigger`", async () => {
    // Scout (sandbox on) in Sam's DM: the exec runs before the stop and is refused after it.
    const scoutTurn = await turnIn(s.sam, s.samDm, s.scoutId);
    const exec = () =>
      s.cell("/sandbox/exec", { eventId: scoutTurn.eventId, agentId: s.scoutId, argv: ["echo", "hi"] });
    expect((await exec()).status).toBe(200);
    expect((await stop(s.sam, scoutTurn.eventId)).status).toBe(200);
    const res = await exec();
    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(codeOf(res)).toBe("no_trigger");
  });

  it("a second stop answers alreadyStopped: no second audit, no second cell frame", async () => {
    const res = await stop(s.sam, ev.eventId);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ stopped: true, alreadyStopped: true });
    expect(await stopAudits(ev.eventId)).toHaveLength(1);
    expect(await stopFrames(ev.eventId)).toHaveLength(1);
  });
});

describe("a turn is stoppable only while it runs (D-09, D-17)", () => {
  it("a turn the cell reported done answers 409 `turn_done` and stays unstopped", async () => {
    const ev = await turnIn(s.sam, chatId, novaId);
    expect((await reportTurnDone(s, ev.eventId, "replied", { agentId: novaId })).status).toBe(200);
    const res = await stop(s.sam, ev.eventId);
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(codeOf(res)).toBe("turn_done");
    expect((await turnRow(ev.eventId)).stopped_at).toBeNull();
    expect(await stopAudits(ev.eventId)).toHaveLength(0);
    expect(await stopFrames(ev.eventId)).toHaveLength(0);
  });

  it("a turn older than 30 minutes (lost) answers 409 `turn_done`", async () => {
    const ev = await turnIn(s.sam, novaDm, novaId);
    await ageTurn(s, ev.eventId, 31);
    const res = await stop(s.sam, ev.eventId);
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(codeOf(res)).toBe("turn_done");
    expect((await turnRow(ev.eventId)).stopped_at).toBeNull();
  });

  it("a stop is never a failure: the cell's later `stopped` done report is accepted and marks the turn done", async () => {
    const ev = await turnIn(s.sam, novaDm, novaId);
    expect((await stop(s.sam, ev.eventId)).status).toBe(200);
    const done = await s.cell(`/turns/${ev.eventId}/done`, { agentId: novaId, outcome: "stopped" });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    const row = await turnRow(ev.eventId);
    expect(row.done_at).not.toBeNull();
    expect(row.stopped_by_user_id).toBe(s.samId);
  });
});

describe("existence is never confirmed (T-07.23-19-03)", () => {
  it("organization B's admin with A's event id gets 404, and an unknown id is 404 too", async () => {
    const ev = await turnIn(s.sam, chatId, novaId);
    const foreign = await stop(s.eve, ev.eventId);
    expect(foreign.status).toBe(404);
    expect(codeOf(foreign)).toBe("turn_not_found");
    const unknown = await stop(s.sam, randomUUID());
    expect(unknown.status).toBe(404);
    expect(codeOf(unknown)).toBe("turn_not_found");
    expect((await turnRow(ev.eventId)).stopped_at).toBeNull();
  });

  it("someone who does not read the conversation gets the same 404 (Víctor, the admin, on Sam's agent chat)", async () => {
    const ev = await turnIn(s.sam, chatId, novaId);
    const res = await stop(s.victor, ev.eventId);
    expect(res.status).toBe(404);
    expect(codeOf(res)).toBe("turn_not_found");
    expect((await turnRow(ev.eventId)).stopped_at).toBeNull();
  });
});

// ================================================================ Task 2: who may stop

describe("only the starter, the chat's owner or a channel moderator may stop, everywhere a turn runs (D-09)", () => {
  /** Private: Sam and Scout only (Víctor created it and left). */
  let opsId: string;
  /** A group DM: Sam, Alex, Víctor and Scout (never moderated). */
  let groupId: string;
  /** Víctor's AI chat with Scout as a persona; Sam and Alex may chat in it. */
  let aiChatId: string;
  const MOCK = { backend: "mock", provider: "mock", modelId: "mock-1" } as const;

  const expectRefused = async (who: TestClient, eventId: string, status: 403 | 404) => {
    const res = await stop(who, eventId);
    expect(res.status, JSON.stringify(res.body)).toBe(status);
    expect(codeOf(res)).toBe(status === 403 ? "not_allowed" : "turn_not_found");
    expect((await turnRow(eventId)).stopped_at).toBeNull();
  };
  const expectStopped = async (who: TestClient, whoId: string, eventId: string) => {
    const res = await stop(who, eventId);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ stopped: true, alreadyStopped: false });
    expect((await turnRow(eventId)).stopped_by_user_id).toBe(whoId);
  };

  beforeAll(async () => {
    opsId = (
      await ok(
        s.victor.request("POST", "/api/v1/channels", { name: "ops", visibility: "private" }) as Promise<Res>,
      )
    ).id as string;
    for (const member of [
      { kind: "agent", id: s.scoutId },
      { kind: "user", id: s.samId },
    ]) {
      await ok(s.victor.request("POST", `/api/v1/channels/${opsId}/members`, member) as Promise<Res>);
    }
    await s.su.query(
      "delete from app.conversation_members where conversation_id = $1 and member_kind = 'user' and member_id = $2",
      [opsId, s.victorId],
    );
    groupId = (
      await ok(
        s.sam.request("POST", "/api/v1/dms", {
          participants: [
            { kind: "user", id: s.alexId },
            { kind: "user", id: s.victorId },
            { kind: "agent", id: s.scoutId },
          ],
        }) as Promise<Res>,
      )
    ).id as string;
    const created = await ok(
      s.victor.request("POST", "/api/v1/ai-chats", {
        clientMessageId: randomUUID(),
        body: "Kick-off notes for the launch",
        model: MOCK,
      }) as Promise<Res>,
      201,
    );
    aiChatId = (created.chat?.id ?? created.id) as string;
    await ok(
      s.victor.request("POST", `/api/v1/ai-chats/${aiChatId}/agents`, { agentId: s.scoutId }) as Promise<Res>,
      201,
    );
    for (const id of [s.samId, s.alexId]) {
      await ok(
        s.victor.request("POST", `/api/v1/ai-chats/${aiChatId}/grants`, {
          subject: { kind: "user", id },
          level: "chat",
        }) as Promise<Res>,
        201,
      );
    }
  });

  it("channel: another reader is 403 `not_allowed`; the channel's moderator stops it", async () => {
    const ev = await turnIn(s.sam, engId, s.scoutId, { handle: "scout" });
    await expectRefused(s.alex, ev.eventId, 403);
    await expectStopped(s.victor, s.victorId, ev.eventId);
    const [audit] = await stopAudits(ev.eventId);
    expect(audit).toMatchObject({ actor_id: s.victorId, metadata: { requesterUserId: s.samId } });
  });

  it("channel: the person who started it stops it", async () => {
    const ev = await turnIn(s.sam, engId, s.scoutId, { handle: "scout" });
    await expectStopped(s.sam, s.samId, ev.eventId);
  });

  it("a private channel: someone who cannot read it is 404, whoever they are", async () => {
    const ev = await turnIn(s.sam, opsId, s.scoutId, { handle: "scout" });
    await expectRefused(s.alex, ev.eventId, 404);
    await expectRefused(s.victor, ev.eventId, 404);
    await expectStopped(s.sam, s.samId, ev.eventId);
  });

  it("a thread is judged on its channel: another reader 403, the moderator 200", async () => {
    const root = await ok(
      s.sam.request("POST", `/api/v1/conversations/${engId}/messages`, {
        body: "Release train",
      }) as Promise<Res>,
    );
    const ev = await turnIn(s.sam, engId, s.scoutId, { handle: "scout", threadRootId: root.id as string });
    expect(ev.thread?.rootMessageId).toBe(root.id);
    const { frames } = await framesDuring(`conv:${ev.conversation.id}`, async () => {
      await expectRefused(s.alex, ev.eventId, 403);
      await expectStopped(s.victor, s.victorId, ev.eventId);
    });
    expect(frames.find((f) => f.type === "agent.turn_stopped")?.data).toEqual({
      eventId: ev.eventId,
      agentId: s.scoutId,
      conversationId: ev.conversation.id,
      threadRootId: root.id,
    });
  });

  it("a group DM is never moderated, and the bot's manager is not enough: only the starter stops", async () => {
    const ev = await turnIn(s.sam, groupId, s.scoutId, { handle: "scout" });
    await expectRefused(s.alex, ev.eventId, 403);
    await expectRefused(s.victor, ev.eventId, 403);
    await expectStopped(s.sam, s.samId, ev.eventId);
  });

  it("an agent chat and the agent's DM: the owner stops a turn someone else started in them; an admin is 404", async () => {
    for (const conversationId of [chatId, novaDm]) {
      const ev = await turnIn(s.sam, conversationId, novaId);
      // A turn of the owner's chat that another person started (the row's human is the only thing that differs).
      await s.su.query("update app.agent_turns set user_id = $2 where event_id = $1", [ev.eventId, s.alexId]);
      await expectRefused(s.victor, ev.eventId, 404);
      await expectStopped(s.sam, s.samId, ev.eventId);
    }
  });

  it("an AI chat with a persona: the asker stops; another participant and the chat's owner are 403", async () => {
    await s.su.query("delete from app.agent_usage_daily");
    const sent = await s.sam.request("POST", `/api/v1/ai-chats/${aiChatId}/messages`, {
      clientMessageId: randomUUID(),
      body: "@scout what is left for the launch?",
      model: MOCK,
    });
    expect([200, 201, 202], JSON.stringify(sent.body)).toContain(sent.status);
    const messageId = ((sent.body as Json).userMessage as Json).id as string;
    const rows = (
      await s.su.query(
        "select payload from app.stream_events where stream_id = $1 and type = 'agent.mention.v1' and payload->'message'->>'id' = $2 and payload->'agent'->>'id' = $3",
        [`cell:${s.orgA}`, messageId, s.scoutId],
      )
    ).rows;
    expect(rows).toHaveLength(1);
    const ev = rows[0].payload as Json;
    expect(ev.conversation).toMatchObject({ id: aiChatId, kind: "ai_chat" });
    await expectRefused(s.alex, ev.eventId, 403);
    await expectRefused(s.victor, ev.eventId, 403);
    await expectStopped(s.sam, s.samId, ev.eventId);
  });
});

// ================================================================ Task 3: typing, activity, task and chain

describe("a stop clears typing and the live activity at once (D-09)", () => {
  const typing = (ev: Json, withEventId: boolean) =>
    s.cell("/typing", {
      agentId: ev.agent.id,
      conversationId: ev.conversation.id,
      typing: true,
      ...(withEventId ? { eventId: ev.eventId } : {}),
    });
  const typingFrames = (frames: Json[]) => frames.filter((f) => f.type === "agent.typing");

  it("typing names its running turn and who started it; after the stop it is dropped (an older plugin's is not)", async () => {
    const ev = await turnIn(s.sam, s.samDm, s.scoutId);
    const live = await framesDuring(`conv:${s.samDm}`, () => typing(ev, true));
    expect(live.result.status).toBe(200);
    expect(typingFrames(live.frames).map((f) => f.data)).toEqual([
      expect.objectContaining({ agentId: s.scoutId, eventId: ev.eventId, requesterUserId: s.samId }),
    ]);

    expect((await stop(s.sam, ev.eventId)).status).toBe(200);
    const dropped = await framesDuring(`conv:${s.samDm}`, () => typing(ev, true));
    expect(dropped.result.status).toBe(200);
    expect(typingFrames(dropped.frames)).toEqual([]);

    // Typing without an event id (an older plugin) behaves as before: published, with no turn named.
    const older = await framesDuring(`conv:${s.samDm}`, () => typing(ev, false));
    expect(older.result.status).toBe(200);
    const [frame] = typingFrames(older.frames);
    expect(frame?.data).toMatchObject({ agentId: s.scoutId, threadRootId: null });
    expect(frame?.data).not.toHaveProperty("eventId");
  });

  it("a running sandbox step's activity stops running, readers get the clearing frame, later steps are ignored", async () => {
    const ev = await turnIn(s.sam, s.samDm, s.scoutId);
    const wrote = await s.cell("/sandbox/write", {
      eventId: ev.eventId,
      agentId: s.scoutId,
      mode: "overwrite",
      path: "notes/plan.md",
      content: "Launch plan",
    });
    expect(wrote.status, JSON.stringify(wrote.body)).toBe(200);
    const activityRow = async () =>
      (await s.su.query("select running, steps from app.bot_turn_activity where event_id = $1", [ev.eventId]))
        .rows[0] as Json;
    expect((await activityRow()).running).toBe(true);

    const { frames } = await framesDuring(`conv:${s.samDm}`, () => stop(s.sam, ev.eventId));
    const after = await activityRow();
    expect(after.running).toBe(false);
    const cleared = frames.filter((f) => f.type === "turn.activity");
    expect(cleared).toHaveLength(1);
    expect(cleared[0]?.data).toMatchObject({
      conversationId: s.samDm,
      agentId: s.scoutId,
      activity: { eventId: ev.eventId, running: false, current: null },
    });
    expect(cleared[0]?.data?.activity.steps).toHaveLength(1);

    // A step recorded for the turn afterwards (a call that was in flight) changes nothing and publishes nothing.
    const c = core();
    const late = await framesDuring(`conv:${s.samDm}`, () =>
      c.db.withTenant({ organizationId: s.orgA, userId: s.samId }, async (tx) => {
        const [stale] = await tx.select().from(agentTurns).where(eq(agentTurns.eventId, ev.eventId));
        if (!stale) throw new Error("turn missing");
        return recordStep(tx, c, {
          turn: { ...stale, stoppedAt: null, stoppedByUserId: null },
          step: { ...(after.steps[0] as ActivityStep), id: "late-step" },
          inFlight: true,
        });
      }),
    );
    expect(late.result).toMatchObject({ eventId: ev.eventId, running: false, current: null });
    expect(late.frames.filter((f) => f.type === "turn.activity")).toEqual([]);
    const final = await activityRow();
    expect(final.running).toBe(false);
    expect(final.steps).toHaveLength(1);
  });
});

describe("a stop ends the work the turn drives (D-09; ADR-0042, ADR-0027)", () => {
  /** Public: Scout and Bea (consults on), Sam and Alex. */
  let floorId: string;
  let beaId: string;

  beforeAll(async () => {
    await ok(s.victor.request("PUT", "/api/v1/bot-policy", { tasks: { maxRunning: 100 } }) as Promise<Res>);
    beaId = (await s.newBot("Bea")).id;
    await s.su.query("update app.agents set status = 'ready' where id = $1", [beaId]);
    floorId = (await ok(s.victor.request("POST", "/api/v1/channels", { name: "floor" }) as Promise<Res>))
      .id as string;
    for (const id of [s.scoutId, beaId]) {
      await ok(
        s.victor.request("POST", `/api/v1/channels/${floorId}/members`, {
          kind: "agent",
          id,
        }) as Promise<Res>,
      );
    }
    await ok(s.sam.request("POST", `/api/v1/channels/${floorId}/join`) as Promise<Res>);
    // The organization switch "Bots may consult each other".
    await ok(
      s.victor.request("POST", "/api/v1/permission-rules", {
        subjectKind: "everyone",
        subjectId: null,
        permission: "agent.message",
        effect: "allow",
      }) as Promise<Res>,
    );
  });

  it("a task's turn: the task stops as `stopped_by_person`, its card updates, no continuation is scheduled", async () => {
    const { taskId, event } = await startTaskFor(s, { who: s.sam, conversationId: engId });
    const seq = (await taskRow(s, taskId)).wait_seq as number;
    expect((await stop(s.sam, event.eventId as string)).status).toBe(200);
    const row = await taskRow(s, taskId);
    expect(row).toMatchObject({
      status: "stopped",
      outcome: "stopped_by_person",
      stopped_by_user_id: s.samId,
      wait_seq: seq + 1,
    });
    const card = (
      await s.su.query("select status, notices from app.message_cards where message_id = $1", [
        row.card_message_id,
      ])
    ).rows[0];
    expect(card).toEqual({
      status: "cancelled",
      notices: [{ tone: "neutral", text: "Stopped by Sam Lee." }],
    });
    const audits = (
      await s.su.query(
        "select actor_id, metadata from app.audit_events where action = 'bot.task_stopped' and resource_id = $1",
        [taskId],
      )
    ).rows as Json[];
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actor_id: s.samId, metadata: { outcome: "stopped_by_person" } });

    // The cell's `stopped` report for that turn schedules nothing; draining the queue delivers nothing.
    const done = await s.cell(`/turns/${event.eventId}/done`, { agentId: s.scoutId, outcome: "stopped" });
    expect(done.status).toBe(200);
    expect(await queuedTaskJobs(s, taskId)).toEqual([]);
    await drainTaskJobs(s);
    expect((await taskRow(s, taskId)).status).toBe("stopped");
  });

  it("a chain's root turn: its chain is cancelled (`user`); the consulted bot's own turn is not stopped here (E9)", async () => {
    const root = await ok(
      s.sam.request("POST", `/api/v1/conversations/${floorId}/messages`, {
        body: "Pump order",
      }) as Promise<Res>,
    );
    const scout = await turnIn(s.sam, floorId, s.scoutId, {
      handle: "scout",
      threadRootId: root.id as string,
    });
    const asked = await s.cell("/consultations", {
      eventId: scout.eventId,
      agentId: s.scoutId,
      target: beaId,
      question: "Is the pump order confirmed?",
      idempotencyKey: `${scout.eventId}:consult:0`,
    });
    expect(asked.status, JSON.stringify(asked.body)).toBe(200);
    const chainId = asked.body?.chainId as string;
    const [beaTurn] = (
      await s.su.query(
        "select event_id from app.agent_turns where agent_id = $1 and chain_id = $2 and answering_hop_id is not null",
        [beaId, chainId],
      )
    ).rows as Json[];
    expect(beaTurn).toBeDefined();

    expect((await stop(s.sam, scout.eventId)).status).toBe(200);
    const chain = (
      await s.su.query(
        "select status, cancel_reason, cancelled_by_user_id from app.agent_chains where id = $1",
        [chainId],
      )
    ).rows[0];
    expect(chain).toEqual({ status: "cancelled", cancel_reason: "user", cancelled_by_user_id: s.samId });
    expect(
      (await s.su.query("select status from app.agent_chain_hops where chain_id = $1", [chainId])).rows,
    ).toEqual([{ status: "cancelled" }]);
    expect((await turnRow(beaTurn?.event_id as string)).stopped_at).toBeNull();
  });
});
