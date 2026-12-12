import { randomUUID } from "node:crypto";
import { messages } from "@ocw/db";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { sha256Hex } from "../../lib/crypto";
import type { TestClient } from "../../testing";
import { codeOf, type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import { reportTurnDone } from "../../testing-tasks";
import { loadDirectory, toMessage } from "../chat";

/**
 * 07.27-18 (D-32, D-53, SKL-07; T-0727-18-S, -E, -D, -I): `/compact` on the API. A person who may prompt a bot in its
 * agent chat or bot DM asks it to compact its context (`POST /api/v1/conversations/:id/compact`): the API decides it like
 * a prompt, records one pending compaction and tells the cell with ids only (`agent.conversation_compact.v1` on
 * `cell:<org>`). The cell answers `POST /agent-channel/v1/compactions/:compactionId/result`; on `done` the bot posts the
 * one "Context compacted" line (`systemEvent: "context_compacted"`) every reader sees, every outcome is audited
 * (`skill.compacted`, ids only) and told to the requester alone (`compaction.updated` on `user:<requester>`). Refused
 * while a turn runs or a compaction is pending (`compact_busy`), for anyone who may not prompt the bot there
 * (`compact_not_allowed`, or 404 when the conversation is hidden); a result is accepted once, in its organization, for a
 * live agent of the conversation. Real PostgreSQL, Redis and pg-boss.
 *
 * Cast (the turn-stop cast): Sam Lee owns the personal agent Nova and has an agent chat C with it; Scout is a team bot
 * with a DM with Sam (and in #eng); Alex Kim is another member; Víctor Ruiz is the admin; Eve is organization B's admin.
 */

let s: SandboxStack;
let novaId: string;
/** Sam's agent chat with Nova. */
let chatId: string;
/** Public: Scout, Sam and Alex (Víctor created it). */
let engId: string;
/** Organization B's own cell token (Eve's organization). */
let tokenB: string;

const core = () => s.stack.built.core;
const COMPACT_FRAME = "agent.conversation_compact.v1";

const compact = (who: TestClient, conversationId: string) =>
  who.request("POST", `/api/v1/conversations/${conversationId}/compact`) as Promise<Res>;

const result = (compactionId: string, outcome: "done" | "failed" | "busy", token?: string) =>
  s.cell(`/compactions/${compactionId}/result`, { outcome }, token);

const compactionRow = async (id: string) =>
  (
    await s.su.query(
      "select organization_id, conversation_id, agent_id, requested_by, status, message_id, decided_at from app.conversation_compactions where id = $1",
      [id],
    )
  ).rows[0] as Json | undefined;

/** Every compaction row and every cell compaction frame of organization A (refusals write neither). */
const world = async () => ({
  rows: Number(
    (
      await s.su.query(
        "select count(*)::int as n from app.conversation_compactions where organization_id = $1",
        [s.orgA],
      )
    ).rows[0].n,
  ),
  frames: Number(
    (await s.su.query("select count(*)::int as n from app.stream_events where type = $1", [COMPACT_FRAME]))
      .rows[0].n,
  ),
  updates: Number(
    (await s.su.query("select count(*)::int as n from app.stream_events where type = 'compaction.updated'"))
      .rows[0].n,
  ),
});

const cellFrames = async (compactionId: string) =>
  (
    await s.su.query(
      "select stream_id, payload from app.stream_events where type = $1 and payload->>'compactionId' = $2",
      [COMPACT_FRAME, compactionId],
    )
  ).rows as Json[];

const updatesOf = async (compactionId: string) =>
  (
    await s.su.query(
      "select stream_id, payload from app.stream_events where type = 'compaction.updated' and payload->>'compactionId' = $1 order by stream_id, seq",
      [compactionId],
    )
  ).rows as Json[];

const audits = async (compactionId: string) =>
  (
    await s.su.query(
      "select organization_id, actor_kind, actor_id, agent_id, user_id, resource_type, resource_id, result, metadata from app.audit_events where action = 'skill.compacted' and resource_id = $1",
      [compactionId],
    )
  ).rows as Json[];

const compactedLines = async (conversationId: string) =>
  (
    await s.su.query(
      "select id, author_kind, author_id, body, system_event from app.messages where conversation_id = $1 and system_event is not null order by seq",
      [conversationId],
    )
  ).rows as Json[];

const agentMessages = async (conversationId: string, agentId: string) =>
  Number(
    (
      await s.su.query(
        "select count(*)::int as n from app.messages where conversation_id = $1 and author_kind = 'agent' and author_id = $2",
        [conversationId, agentId],
      )
    ).rows[0].n,
  );

/** Marks every unfinished turn in `conversationId` done (the cast's opening turns), so no turn runs there. */
const finishTurnsIn = (conversationId: string) =>
  s.su.query("update app.agent_turns set done_at = now() where conversation_id = $1 and done_at is null", [
    conversationId,
  ]);

/** `who` writes in `conversationId`; `agentId`'s delivered turn (unfinished: it runs until the cell reports done). */
async function turnIn(who: TestClient, conversationId: string, agentId: string): Promise<Json> {
  await s.su.query("delete from app.agent_usage_daily");
  const msg = await ok(
    who.request("POST", `/api/v1/conversations/${conversationId}/messages`, {
      body: `please look into it ${randomUUID().slice(0, 6)}`,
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

/** Frames published on `topic` while `fn` runs (and `settleMs` after it). */
async function framesDuring<T>(topic: string, fn: () => Promise<T>, settleMs = 300) {
  const frames: Json[] = [];
  const off = await core().realtime.listen(topic, (f) => frames.push(f as unknown as Json));
  try {
    const value = await fn();
    await new Promise((r) => setTimeout(r, settleMs));
    return { value, frames };
  } finally {
    await off();
  }
}

/** A 202 compaction in `conversationId` by `who`; its id. */
async function accepted(who: TestClient, conversationId: string): Promise<string> {
  const res = await compact(who, conversationId);
  expect(res.status, JSON.stringify(res.body)).toBe(202);
  expect(Object.keys(res.body ?? {})).toEqual(["compactionId"]);
  return res.body?.compactionId as string;
}

beforeAll(async () => {
  s = await startSandboxStack();
  await s.su.query("update app.agents set status = 'ready' where id = $1", [s.scoutId]);
  const personal = await ok(
    s.sam.request("POST", "/api/v1/agents/personal", { name: "Nova" }) as Promise<Res>,
  );
  novaId = personal.agent.id as string;
  await s.su.query("update app.agents set status = 'ready' where id = $1", [novaId]);
  const opened = await ok(
    s.sam.request("POST", `/api/v1/agents/${novaId}/chats`, { body: "Plan the Q1 launch" }) as Promise<Res>,
  );
  chatId = opened.chat.id as string;
  await finishTurnsIn(chatId);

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

  tokenB = `ocw_cell_${randomUUID()}${randomUUID()}`;
  await s.su.query(
    "insert into app.agent_credentials (organization_id, kind, token_hash) values ($1, 'channel_plugin', $2)",
    [s.orgB, sha256Hex(tokenB)],
  );
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

afterEach(async () => {
  await s.su.query("delete from app.agent_usage_daily");
});

// ================================================================ Task 1 (tracer)

describe("tracer: Sam compacts his chat with Nova; the cell reports done; one Context compacted line (D-32, D-53)", () => {
  let compactionId: string;

  it("Sam's POST /conversations/:id/compact in his chat with Nova creates a pending compaction and emits agent.conversation_compact.v1 on the cell topic with ids only; the cell's POST /agent-channel/v1/compactions/:id/result done posts one bot message with systemEvent context_compacted and audits skill.compacted", async () => {
    compactionId = await accepted(s.sam, chatId);

    expect(await compactionRow(compactionId)).toMatchObject({
      organization_id: s.orgA,
      conversation_id: chatId,
      agent_id: novaId,
      requested_by: s.samId,
      status: "pending",
      message_id: null,
      decided_at: null,
    });
    // The cell hears ids only, on organization A's cell stream, exactly once.
    const frames = await cellFrames(compactionId);
    expect(frames).toHaveLength(1);
    expect(frames[0]?.stream_id).toBe(`cell:${s.orgA}`);
    expect(frames[0]?.payload).toEqual({ compactionId, conversationId: chatId, agentId: novaId });

    const { value: res, frames: convFrames } = await framesDuring(`conv:${chatId}`, () =>
      result(compactionId, "done"),
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ ok: true });

    const row = await compactionRow(compactionId);
    expect(row?.status).toBe("done");
    expect(row?.message_id).toBeTruthy();
    expect(row?.decided_at).not.toBeNull();

    const lines = await compactedLines(chatId);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toEqual({
      id: row?.message_id,
      author_kind: "agent",
      author_id: novaId,
      body: "Context compacted",
      system_event: "context_compacted",
    });

    // Every reader's frame carries the system event.
    const created = convFrames.filter((f) => f.type === "message.created");
    expect(created).toHaveLength(1);
    expect(created[0]?.data.message.id).toBe(row?.message_id);
    expect(created[0]?.data.message.systemEvent).toBe("context_compacted");
    expect(created[0]?.data.message.invokedSkill).toBeUndefined();

    // The REST read shows it too.
    const page = await ok(s.sam.request("GET", `/api/v1/conversations/${chatId}/messages`) as Promise<Res>);
    const line = (page.messages as Json[]).find((m) => m.id === row?.message_id);
    expect(line?.systemEvent).toBe("context_compacted");
    expect(line?.body).toBe("Context compacted");

    const audited = await audits(compactionId);
    expect(audited).toHaveLength(1);
    expect(audited[0]).toMatchObject({
      organization_id: s.orgA,
      actor_kind: "agent",
      actor_id: novaId,
      agent_id: novaId,
      user_id: s.samId,
      resource_type: "conversation_compaction",
      resource_id: compactionId,
      result: "success",
    });
    const allowed = ["compactionId", "conversationId", "agentId", "outcome", "messageId"];
    for (const k of Object.keys(audited[0]?.metadata ?? {})) expect(allowed).toContain(k);
    expect(audited[0]?.metadata).toEqual({
      compactionId,
      conversationId: chatId,
      agentId: novaId,
      outcome: "done",
      messageId: row?.message_id,
    });

    // The requester alone hears it was done.
    expect(await updatesOf(compactionId)).toEqual([
      {
        stream_id: `user:${s.samId}`,
        payload: { compactionId, conversationId: chatId, status: "done" },
      },
    ]);
  });

  it("a second done for the same id is 409 compaction_decided: still one line, one audit, one update", async () => {
    const before = await world();
    const again = await result(compactionId, "done");
    expect(again.status, JSON.stringify(again.body)).toBe(409);
    expect(codeOf(again)).toBe("compaction_decided");
    expect(await compactedLines(chatId)).toHaveLength(1);
    expect(await audits(compactionId)).toHaveLength(1);
    expect(await updatesOf(compactionId)).toHaveLength(1);
    expect(await world()).toEqual(before);
  });
});

describe("while a turn runs, or a compaction is pending, the route answers compact_busy and nothing is emitted", () => {
  it("a running turn refuses; after it ends the request succeeds; a second request while pending refuses", async () => {
    const ev = await turnIn(s.sam, chatId, novaId);
    const before = await world();
    const busy = await compact(s.sam, chatId);
    expect(busy.status, JSON.stringify(busy.body)).toBe(409);
    expect(codeOf(busy)).toBe("compact_busy");
    expect(await world()).toEqual(before);

    const done = await reportTurnDone(s, ev.eventId as string, "replied", { agentId: novaId });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    const id = await accepted(s.sam, chatId);

    const pending = await world();
    const second = await compact(s.sam, chatId);
    expect(second.status, JSON.stringify(second.body)).toBe(409);
    expect(codeOf(second)).toBe("compact_busy");
    expect(await world()).toEqual(pending);

    // Leave C free for the next tests.
    expect((await result(id, "failed")).status).toBe(200);
  });

  it("a turn older than the running window no longer blocks (a lost turn)", async () => {
    const ev = await turnIn(s.sam, chatId, novaId);
    await s.su.query(
      "update app.agent_turns set created_at = now() - make_interval(mins => 31) where event_id = $1",
      [ev.eventId],
    );
    const id = await accepted(s.sam, chatId);
    expect((await result(id, "failed")).status).toBe(200);
    await finishTurnsIn(chatId);
  });
});

describe("a person who may not prompt the bot there is refused (T-0727-18-E)", () => {
  it("a team bot's DM is accepted for its member", async () => {
    const id = await accepted(s.sam, s.samDm);
    expect(await compactionRow(id)).toMatchObject({
      conversation_id: s.samDm,
      agent_id: s.scoutId,
      requested_by: s.samId,
      status: "pending",
    });
    expect((await cellFrames(id))[0]?.payload).toEqual({
      compactionId: id,
      conversationId: s.samDm,
      agentId: s.scoutId,
    });
    expect((await result(id, "failed")).status).toBe(200);
  });

  it("a channel is not a bot chat: 403 compact_not_allowed", async () => {
    const before = await world();
    const res = await compact(s.sam, engId);
    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(codeOf(res)).toBe("compact_not_allowed");
    expect(await world()).toEqual(before);
  });

  it("a non-reader (Alex) and the admin (Víctor) do not find Sam's agent chat: 404", async () => {
    const before = await world();
    for (const who of [s.alex, s.victor]) {
      const res = await compact(who, chatId);
      expect(res.status, JSON.stringify(res.body)).toBe(404);
    }
    // Organization B's admin does not find it either (RLS), nor a conversation that does not exist.
    expect((await compact(s.eve, chatId)).status).toBe(404);
    expect((await compact(s.sam, randomUUID())).status).toBe(404);
    expect(await world()).toEqual(before);
  });

  it("a disabled bot's DM: 403 compact_not_allowed", async () => {
    // Disabled in place (its DM still open), then through the admin route (which also archives the DM).
    await s.su.query("update app.agents set status = 'disabled' where id = $1", [s.scoutId]);
    try {
      const before = await world();
      const res = await compact(s.sam, s.samDm);
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(codeOf(res)).toBe("compact_not_allowed");
      expect(await world()).toEqual(before);
    } finally {
      await s.su.query("update app.agents set status = 'ready' where id = $1", [s.scoutId]);
    }
    await ok(s.victor.request("PATCH", `/api/v1/agents/${s.scoutId}`, { enabled: false }) as Promise<Res>);
    try {
      const before = await world();
      const res = await compact(s.sam, s.samDm);
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(codeOf(res)).toBe("compact_not_allowed");
      expect(await world()).toEqual(before);
    } finally {
      await ok(s.victor.request("PATCH", `/api/v1/agents/${s.scoutId}`, { enabled: true }) as Promise<Res>);
      await s.su.query("update app.agents set status = 'ready' where id = $1", [s.scoutId]);
    }
  });
});

describe("a stale, foreign-agent or cross-tenant compactionId is refused and nothing changes (T-0727-18-S)", () => {
  it("an unknown id is 404 unknown_compaction", async () => {
    const before = await world();
    const res = await result(randomUUID(), "done");
    expect(res.status, JSON.stringify(res.body)).toBe(404);
    expect(codeOf(res)).toBe("unknown_compaction");
    expect(await world()).toEqual(before);
  });

  it("organization B's cell token with organization A's pending id is 404; the row stays pending", async () => {
    const id = await accepted(s.sam, chatId);
    const before = await world();
    const lines = await compactedLines(chatId);
    const res = await result(id, "done", tokenB);
    expect(res.status, JSON.stringify(res.body)).toBe(404);
    expect(codeOf(res)).toBe("unknown_compaction");
    expect((await compactionRow(id))?.status).toBe("pending");
    expect(await compactedLines(chatId)).toEqual(lines);
    expect(await audits(id)).toHaveLength(0);
    expect(await world()).toEqual(before);
    expect((await result(id, "failed")).status).toBe(200);
  });

  it("a pending compaction whose agent was deleted since is 404 and stays pending (no message)", async () => {
    const echo = await s.newBot("Echo");
    await s.su.query("update app.agents set status = 'ready' where id = $1", [echo.id]);
    const id = await accepted(s.sam, echo.dm);
    await s.su.query("update app.agents set deleted_at = now() where id = $1", [echo.id]);
    const before = await world();
    const res = await result(id, "done");
    expect(res.status, JSON.stringify(res.body)).toBe(404);
    expect(codeOf(res)).toBe("unknown_compaction");
    expect((await compactionRow(id))?.status).toBe("pending");
    expect(await agentMessages(echo.dm, echo.id)).toBe(0);
    expect(await audits(id)).toHaveLength(0);
    expect(await world()).toEqual(before);
  });

  it("a pending compaction whose agent left the conversation is 404 and stays pending", async () => {
    const echo = await s.newBot("Ember");
    await s.su.query("update app.agents set status = 'ready' where id = $1", [echo.id]);
    const id = await accepted(s.sam, echo.dm);
    await s.su.query(
      "delete from app.conversation_members where conversation_id = $1 and member_kind = 'agent' and member_id = $2",
      [echo.dm, echo.id],
    );
    const before = await world();
    const res = await result(id, "done");
    expect(res.status, JSON.stringify(res.body)).toBe(404);
    expect(codeOf(res)).toBe("unknown_compaction");
    expect((await compactionRow(id))?.status).toBe("pending");
    expect(await agentMessages(echo.dm, echo.id)).toBe(0);
    expect(await world()).toEqual(before);
  });
});

describe("busy and failed answer the person, post nothing and tell the requester alone (D-32)", () => {
  const notElsewhere = async (compactionId: string) => {
    const streams = (await updatesOf(compactionId)).map((u) => u.stream_id);
    for (const other of [`org:${s.orgA}`, `conv:${chatId}`, `user:${s.alexId}`, `user:${s.victorId}`])
      expect(streams).not.toContain(other);
  };

  it("busy: 200, the row busy, no message, one audit; the next /compact is accepted", async () => {
    const id = await accepted(s.sam, chatId);
    const novaPosts = await agentMessages(chatId, novaId);
    const res = await result(id, "busy");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const row = await compactionRow(id);
    expect(row?.status).toBe("busy");
    expect(row?.message_id).toBeNull();
    expect(row?.decided_at).not.toBeNull();
    expect(await agentMessages(chatId, novaId)).toBe(novaPosts);
    const audited = await audits(id);
    expect(audited).toHaveLength(1);
    expect(audited[0]?.metadata).toEqual({
      compactionId: id,
      conversationId: chatId,
      agentId: novaId,
      outcome: "busy",
    });
    expect(await updatesOf(id)).toEqual([
      { stream_id: `user:${s.samId}`, payload: { compactionId: id, conversationId: chatId, status: "busy" } },
    ]);
    await notElsewhere(id);
    // A refused result adds no update.
    expect((await result(id, "done")).status).toBe(409);
    expect(await updatesOf(id)).toHaveLength(1);

    const next = await accepted(s.sam, chatId);
    const failed = await result(next, "failed");
    expect(failed.status, JSON.stringify(failed.body)).toBe(200);
    expect((await compactionRow(next))?.status).toBe("failed");
    expect(await agentMessages(chatId, novaId)).toBe(novaPosts);
    expect((await audits(next))[0]).toMatchObject({ result: "error", metadata: { outcome: "failed" } });
    expect(await updatesOf(next)).toEqual([
      {
        stream_id: `user:${s.samId}`,
        payload: { compactionId: next, conversationId: chatId, status: "failed" },
      },
    ]);
    await notElsewhere(next);
  });

  it("a pending compaction older than 10 minutes is marked failed by the next request, which is accepted", async () => {
    const lost = await accepted(s.sam, chatId);
    await s.su.query(
      "update app.conversation_compactions set created_at = now() - make_interval(mins => 11) where id = $1",
      [lost],
    );
    const next = await accepted(s.sam, chatId);
    expect(next).not.toBe(lost);
    const row = await compactionRow(lost);
    expect(row?.status).toBe("failed");
    expect(row?.decided_at).not.toBeNull();
    expect(await updatesOf(lost)).toEqual([
      {
        stream_id: `user:${s.samId}`,
        payload: { compactionId: lost, conversationId: chatId, status: "failed" },
      },
    ]);
    await notElsewhere(lost);
    expect((await compactionRow(next))?.status).toBe("pending");
    expect((await result(next, "failed")).status).toBe(200);
  });

  it("a pending compaction younger than 10 minutes still blocks", async () => {
    const id = await accepted(s.sam, chatId);
    await s.su.query(
      "update app.conversation_compactions set created_at = now() - make_interval(mins => 9) where id = $1",
      [id],
    );
    const res = await compact(s.sam, chatId);
    expect(res.status).toBe(409);
    expect(codeOf(res)).toBe("compact_busy");
    expect((await compactionRow(id))?.status).toBe("pending");
    expect((await result(id, "failed")).status).toBe(200);
  });
});

describe("toMessage maps provenance (D-31, D-32)", () => {
  it("a stored invoked_skill reads back raw; a 07.26-shaped row carries neither key", async () => {
    const posted = await ok(
      s.sam.request("POST", `/api/v1/conversations/${engId}/messages`, {
        body: "plain message",
      }) as Promise<Res>,
    );
    expect(posted.invokedSkill).toBeUndefined();
    expect(posted.systemEvent).toBeUndefined();
    const invoked = { skillId: null, name: "x", state: "unknown" };
    const withSkill = await ok(
      s.sam.request("POST", `/api/v1/conversations/${engId}/messages`, {
        body: "with a skill",
      }) as Promise<Res>,
    );
    await s.su.query("update app.messages set invoked_skill = $2::jsonb where id = $1", [
      withSkill.id,
      JSON.stringify(invoked),
    ]);
    const versioned = { skillId: randomUUID(), name: "supplier-emails", version: "3", state: "used" };
    await s.su.query("update app.messages set invoked_skill = $2::jsonb where id = $1", [
      posted.id,
      JSON.stringify(versioned),
    ]);
    const plain = await ok(
      s.sam.request("POST", `/api/v1/conversations/${engId}/messages`, {
        body: "still plain",
      }) as Promise<Res>,
    );

    await core().db.withTenant({ organizationId: s.orgA, userId: s.samId }, async (tx) => {
      const dir = await loadDirectory(tx);
      const read = async (id: string) => {
        const [row] = await tx.select().from(messages).where(eq(messages.id, id));
        if (!row) throw new Error("message missing");
        return toMessage(row, dir);
      };
      expect((await read(withSkill.id as string)).invokedSkill).toEqual(invoked);
      expect((await read(posted.id as string)).invokedSkill).toEqual(versioned);
      const old = await read(plain.id as string);
      expect("invokedSkill" in old).toBe(false);
      expect("systemEvent" in old).toBe(false);
    });
  });
});
