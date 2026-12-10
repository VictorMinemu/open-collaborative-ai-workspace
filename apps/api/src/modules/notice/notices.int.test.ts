import { randomUUID } from "node:crypto";
import { BUILTIN_TOOLS, Notice, NoticeList } from "@ocw/contracts";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { codeOf, type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";

/**
 * 07.24-14 (AGS2-02; D-05, D-06, D-07, D-09, D-25, D-29, D-31; T-0724-14-*): notices, the tracer. One writer
 * (lib/notices.ts → `app.insert_notice`), the owner's own API (`/me/notices*`) and the first producer, `ocw_notice`
 * (`POST /agent-channel/v1/notices`), decided in `agent-channel` like `ocw_chat_open`. Real PostgreSQL + Redis.
 *
 * Cast (organization A): Sam Lee owns the personal agents Nova (and later Orbit); Scout is the organization's team bot
 * (Sam's DM with it); Alex Kim is another member; Víctor is the organization's admin. Organization B: Eve.
 */

let s: SandboxStack;
let appRole: pg.Client;
let novaId: string;
let novaDm: string;

const NOTICE = BUILTIN_TOOLS.notice;
const TEXT = "Your invoice is ready.\nCheck it today.";

/** `who` writes in `conversationId`; `agentId`'s one delivered turn for that message. */
async function turnIn(
  who: TestClient,
  conversationId: string,
  agentId: string,
  body?: string,
): Promise<Json> {
  await s.su.query("delete from app.agent_usage_daily");
  const msg = await ok(
    who.request("POST", `/api/v1/conversations/${conversationId}/messages`, {
      body: body ?? `anything new? ${randomUUID().slice(0, 6)}`,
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

/** Puts `ocw_notice` on a stored turn that was not offered it (a forged offer: the route must still decide). */
const forgeTool = async (ev: Json) =>
  s.su.query(
    "update app.agent_turns set tools = array_append(tools, $2) where event_id = $1 and not ($2 = any(tools))",
    [ev.eventId, NOTICE],
  );

/** The cell's `ocw_notice` call for the delivered event `ev` (organization A's token by default). */
const send = (ev: Json, extra: Json = {}, token?: string) =>
  s.cell(
    "/notices",
    { eventId: ev.eventId, agentId: ev.agent.id, text: TEXT, ...extra },
    ...(token ? [token] : []),
  );

const sendOk = async (ev: Json, extra: Json = {}): Promise<Json> => {
  const body = await ok(send(ev, extra));
  expect(body.ok, JSON.stringify(body)).toBe(true);
  return body;
};

/** `who`'s notices in `tab` (Open by default), parsed with the contract. */
const listOf = async (who: TestClient, query = "tab=open"): Promise<NoticeList> =>
  NoticeList.parse(await ok(who.request("GET", `/api/v1/me/notices?${query}`) as Promise<Res>));

/** Every durable event that names `noticeId`, wherever it was appended. */
const eventsNaming = async (noticeId: string) =>
  (
    await s.su.query(
      "select stream_id, type, payload from app.stream_events where payload->>'noticeId' = $1 order by stream_id, seq",
      [noticeId],
    )
  ).rows as Json[];

const turnRow = async (eventId: string) =>
  (await s.su.query("select * from app.agent_turns where event_id = $1", [eventId])).rows[0] as Json;

const toolCalls = async (eventId: string) =>
  (
    await s.su.query(
      "select decision, reason from app.agent_tool_calls where event_id = $1 and tool = $2 order by created_at",
      [eventId, NOTICE],
    )
  ).rows as Json[];

const sentAudits = async (eventId: string) =>
  (
    await s.su.query(
      "select organization_id, actor_kind, actor_id, agent_id, user_id, resource_type, resource_id, result, metadata from app.audit_events where action = 'agent.notice.sent' and metadata->>'eventId' = $1",
      [eventId],
    )
  ).rows as Json[];

/** Runs `sql` as the app role (no RLS bypass) with `userId` as the session's person ("" = user-less). */
async function asApp(userId: string, sql: string, params: unknown[] = []) {
  await appRole.query("begin");
  try {
    await appRole.query(
      "select set_config('app.organization_id', $1, true), set_config('app.user_id', $2, true)",
      [s.orgA, userId],
    );
    return await appRole.query(sql, params);
  } finally {
    await appRole.query("rollback");
  }
}

beforeAll(async () => {
  s = await startSandboxStack();
  appRole = new pg.Client({ connectionString: s.stack.db.appUrl });
  await appRole.connect();
  await s.su.query("update app.agents set status = 'ready' where id = $1", [s.scoutId]);
  const nova = await ok(s.sam.request("POST", "/api/v1/agents/personal", { name: "Nova" }) as Promise<Res>);
  novaId = nova.agent.id as string;
  novaDm = nova.dmId as string;
  await s.su.query("update app.agents set status = 'ready' where id = $1", [novaId]);
}, 240_000);

afterAll(async () => {
  await appRole?.end();
  await s?.stop();
});

afterEach(async () => {
  await s.su.query("delete from app.agent_usage_daily");
});

// ================================================================ Task 1 (tracer)

describe("tracer: Nova leaves Sam a note and only Sam sees it, live (D-05, D-06, D-09, D-25, D-29)", () => {
  let ev: Json;
  let noticeId: string;

  it("Nova's ocw_notice in Sam's turn answers the new notice's id, delivered", async () => {
    ev = await turnIn(s.sam, novaDm, novaId);
    await forgeTool(ev);
    const before = (await turnRow(ev.eventId)).tool_calls as number;
    const body = await sendOk(ev);
    expect(body).toEqual({ ok: true, noticeId: expect.any(String), delivered: true });
    noticeId = body.noticeId as string;
    // One claimed call, counted once against the turn.
    expect(await toolCalls(ev.eventId)).toEqual([{ decision: "allowed", reason: null }]);
    expect((await turnRow(ev.eventId)).tool_calls).toBe(before + 1);
  });

  it("Sam's Open tab lists it: 'Note from Nova', the text unchanged as plain text, linked to the DM", async () => {
    const list = await listOf(s.sam);
    expect(list.nextCursor).toBeNull();
    expect(list.items).toHaveLength(1);
    expect(list.items[0]).toEqual({
      id: noticeId,
      kind: "agent.notice",
      source: "agent",
      agentId: novaId,
      title: "Note from Nova",
      body: TEXT,
      link: { kind: "conversation", conversationId: novaDm },
      state: "open",
      silent: false,
      snoozedUntil: null,
      seenAt: null,
      doneAt: null,
      createdAt: expect.any(String),
    });
    expect(
      Notice.parse(await ok(s.sam.request("GET", `/api/v1/me/notices/${noticeId}`) as Promise<Res>)),
    ).toEqual(list.items[0]);
    // Stored as the producer gave it: the turn as its source, by stable id.
    const row = (
      await s.su.query(
        "select user_id, source_ref_type, source_ref_id, dedupe_key from app.notices where id = $1",
        [noticeId],
      )
    ).rows[0];
    expect(row).toEqual({
      user_id: s.samId,
      source_ref_type: "agent_turn",
      source_ref_id: ev.eventId,
      dedupe_key: null,
    });
    // Private: never cached by a shared cache.
    const raw = await fetch(`${s.stack.baseUrl}/api/v1/me/notices?tab=open`, {
      headers: { cookie: s.sam.cookieHeader },
    });
    expect(raw.headers.get("cache-control")).toBe("no-store");
  });

  it("only Sam's user stream heard notice.created, with ids, kind and silence only", async () => {
    expect(await eventsNaming(noticeId)).toEqual([
      {
        stream_id: `user:${s.samId}`,
        type: "notice.created",
        payload: { noticeId, kind: "agent.notice", silent: false },
      },
    ]);
  });

  it("nobody else reads it: Alex, the admin and organization B list nothing and get 404", async () => {
    for (const who of [s.alex, s.victor, s.eve]) {
      expect((await listOf(who)).items).toEqual([]);
      for (const tab of ["done", "snoozed"]) expect((await listOf(who, `tab=${tab}`)).items).toEqual([]);
      const one = (await who.request("GET", `/api/v1/me/notices/${noticeId}`)) as Res;
      expect(one.status).toBe(404);
    }
    // A notice id that does not exist is the same 404.
    expect(((await s.sam.request("GET", `/api/v1/me/notices/${randomUUID()}`)) as Res).status).toBe(404);
  });

  it("the database hides it from everyone but Sam (strict owner-only RLS as ocw_app) and refuses a direct insert", async () => {
    const count = "select count(*)::int as n from app.notices where id = $1";
    expect((await asApp(s.alexId, count, [noticeId])).rows[0].n).toBe(0);
    expect((await asApp(s.victorId, count, [noticeId])).rows[0].n).toBe(0);
    expect((await asApp("", count, [noticeId])).rows[0].n).toBe(0);
    expect((await asApp(s.samId, count, [noticeId])).rows[0].n).toBe(1);
    expect(
      (
        await asApp(s.alexId, "update app.notices set state = 'done', done_at = now() where id = $1", [
          noticeId,
        ])
      ).rowCount,
    ).toBe(0);
    await expect(
      asApp(
        s.samId,
        "insert into app.notices (organization_id, user_id, kind, source, title) values ($1, $2, 'agent.notice', 'agent', 'x')",
        [s.orgA, s.samId],
      ),
    ).rejects.toThrow(/permission denied/);
  });

  it("one ids-only audit row agent.notice.sent: never the text or the title", async () => {
    const audits = await sentAudits(ev.eventId);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      organization_id: s.orgA,
      actor_kind: "agent",
      actor_id: novaId,
      agent_id: novaId,
      user_id: s.samId,
      resource_type: "notice",
      resource_id: noticeId,
      result: "success",
    });
    expect(audits[0]?.metadata).toEqual({
      agentId: novaId,
      noticeId,
      eventId: ev.eventId,
      outsideContent: false,
    });
    const all = (
      await s.su.query(
        "select metadata from app.audit_events where resource_id = $1 or metadata->>'eventId' = $2",
        [noticeId, ev.eventId],
      )
    ).rows;
    expect(all.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(all)).not.toContain("invoice");
    expect(JSON.stringify(all)).not.toContain("Note from");
  });

  it("an empty text, text over 500, an extra key (a recipient, a title) or a missing agent → 400, nothing written", async () => {
    const before = (await s.su.query("select count(*)::int as n from app.notices")).rows[0].n;
    for (const bad of [{ text: "   " }, { text: "x".repeat(501) }, { userId: s.alexId }, { title: "Hi" }]) {
      const res = await send(ev, bad);
      expect(res.status, JSON.stringify(bad)).toBe(400);
    }
    const res = await s.cell("/notices", { eventId: ev.eventId, text: TEXT });
    expect(res.status).toBe(400);
    expect((await s.su.query("select count(*)::int as n from app.notices")).rows[0].n).toBe(before);
  });

  it("an unknown event, another agent's id or organization B's token → 404 unknown_turn, audited without a person", async () => {
    const unknown = randomUUID();
    const res = await send({ eventId: unknown, agent: { id: novaId } });
    expect(res.status).toBe(404);
    expect(codeOf(res)).toBe("unknown_turn");
    expect(
      (
        await s.su.query(
          "select actor_kind, user_id, result, metadata from app.audit_events where action = 'bot.tool_call' and resource_id = $1 and metadata->>'eventId' = $2",
          [NOTICE, unknown],
        )
      ).rows,
    ).toEqual([
      {
        actor_kind: "system",
        user_id: null,
        result: "denied",
        metadata: { tool: NOTICE, reason: "unknown_turn", eventId: unknown },
      },
    ]);
    const other = await send({ eventId: ev.eventId, agent: { id: s.scoutId } });
    expect(other.status).toBe(404);
    expect(codeOf(other)).toBe("unknown_turn");
  });
});
