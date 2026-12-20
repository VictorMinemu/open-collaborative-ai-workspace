import { randomUUID } from "node:crypto";
import {
  BUILTIN_TOOLS,
  composeNoticeTitle,
  NOTICE_FLAGS,
  NOTICE_LIMITS,
  NOTICE_SENTENCES,
  Notice,
  NoticeCount,
  NoticeList,
  type NoticeRefusal,
} from "@ocw/contracts";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { sha256Hex } from "../../lib/crypto";
import { finishFixtureTurns, type TestClient } from "../../testing";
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
  await finishFixtureTurns(s.stack, s.su, conversationId);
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

// ================================================================ Task 2

const core = () => s.stack.built.core;

/** `n` reminder notices for `userId`, written through the one writer (user-less, as a producer job would). */
async function writeFor(userId: string, n: number, opts: { agentId?: string } = {}): Promise<string[]> {
  const writer = core().notices;
  if (!writer) throw new Error("core.notices is wired in app.ts");
  return core().db.withTenant({ organizationId: s.orgA, userId: null }, async (tx) => {
    const ids: string[] = [];
    for (let i = 0; i < n; i++) {
      const written = await writer.write(
        tx,
        opts.agentId
          ? {
              userId,
              kind: "agent.notice",
              agentId: opts.agentId,
              title: composeNoticeTitle("agent.notice", { agent: "Nova" }),
              body: `Note ${i}`,
            }
          : { userId, kind: "reminder", title: composeNoticeTitle("reminder", { name: `Call ${i}` }) },
      );
      if (!written) throw new Error("the writer wrote nothing");
      ids.push(written.id);
    }
    return ids;
  });
}

const patch = (who: TestClient, id: string, body: Json) =>
  who.request("PATCH", `/api/v1/me/notices/${id}`, body) as Promise<Res>;

const unseenOf = async (who: TestClient) =>
  NoticeCount.parse(await ok(who.request("GET", "/api/v1/me/notices/count") as Promise<Res>)).unseen;

const noticeRow = async (id: string) =>
  (await s.su.query("select state, seen_at, done_at, snoozed_until from app.notices where id = $1", [id]))
    .rows[0] as Json;

describe("pages of 50, newest first, with an opaque cursor (D-05, UI-SPEC R6)", () => {
  it("53 notices: page 1 has 50 and a cursor, page 2 the last 3 and none; ties are broken by id", async () => {
    const ids = await writeFor(s.alexId, 53);
    // Two at a time share one creation instant, so the id breaks the tie.
    await s.su.query(
      `update app.notices n set created_at = now() - make_interval(secs => ((x.i - 1) / 2)::double precision)
         from unnest($1::uuid[]) with ordinality as x(id, i) where n.id = x.id`,
      [ids],
    );
    const expected = (
      await s.su.query(
        "select id from app.notices where user_id = $1 and state in ('open', 'seen') order by created_at desc, id desc",
        [s.alexId],
      )
    ).rows.map((r) => r.id as string);
    expect(expected).toHaveLength(53);

    const first = await listOf(s.alex);
    expect(first.items.map((n) => n.id)).toEqual(expected.slice(0, NOTICE_LIMITS.pageSize));
    expect(first.nextCursor).not.toBeNull();
    const second = await listOf(s.alex, `tab=open&cursor=${encodeURIComponent(first.nextCursor ?? "")}`);
    expect(second.items.map((n) => n.id)).toEqual(expected.slice(NOTICE_LIMITS.pageSize));
    expect(second.nextCursor).toBeNull();
    // Exactly 50 is one page without a cursor.
    await s.su.query("delete from app.notices where id = any($1::uuid[])", [expected.slice(50)]);
    expect((await listOf(s.alex)).nextCursor).toBeNull();
  });

  it("a tampered cursor, or one from another tab, is 400 invalid_cursor", async () => {
    await writeFor(s.alexId, 1);
    const page = await listOf(s.alex);
    // 51 open notices: the real cursor reads; the same cursor with its id swapped for something else does not.
    expect(page.nextCursor).not.toBeNull();
    const real = JSON.parse(Buffer.from(page.nextCursor ?? "", "base64url").toString("utf8")) as Json;
    const swapped = Buffer.from(JSON.stringify({ ...real, id: "1 or 1=1" })).toString("base64url");
    const forged = Buffer.from(JSON.stringify({ k: "open", t: "2026-01-01", id: randomUUID() })).toString(
      "base64url",
    );
    const extra = Buffer.from(
      JSON.stringify({ k: "open", t: "2026-01-01T00:00:00.000000Z", id: randomUUID(), u: s.samId }),
    ).toString("base64url");
    const otherTab = Buffer.from(
      JSON.stringify({ k: "done", t: "2026-01-01T00:00:00.000000Z", id: randomUUID() }),
    ).toString("base64url");
    for (const bad of ["abc", "e30", forged, extra, swapped]) {
      const res = (await s.alex.request(
        "GET",
        `/api/v1/me/notices?tab=open&cursor=${encodeURIComponent(bad)}`,
      )) as Res;
      expect(res.status, bad).toBe(400);
      expect(codeOf(res), bad).toBe("invalid_cursor");
    }
    const res = (await s.alex.request("GET", `/api/v1/me/notices?tab=open&cursor=${otherTab}`)) as Res;
    expect(res.status).toBe(400);
    expect(codeOf(res)).toBe("invalid_cursor");
    // An unknown tab is a 400 too.
    expect(((await s.alex.request("GET", "/api/v1/me/notices?tab=archived")) as Res).status).toBe(400);
  });
});

describe("Seen keeps it in Open, dimmed; Done moves it to Done; Open brings it back (D-07, D-09)", () => {
  let id: string;

  it("seen: still in Open with seenAt, notice.updated on Sam's stream only, no audit", async () => {
    [id] = (await writeFor(s.samId, 1)) as [string];
    const seen = Notice.parse(await ok(patch(s.sam, id, { state: "seen" })));
    expect(seen).toMatchObject({ id, state: "seen", doneAt: null, snoozedUntil: null });
    expect(seen.seenAt).not.toBeNull();
    const open = await listOf(s.sam);
    expect(open.items.find((n) => n.id === id)).toMatchObject({ state: "seen", seenAt: seen.seenAt });
  });

  it("done: gone from Open, listed in Done with doneAt (newest done first)", async () => {
    const done = Notice.parse(await ok(patch(s.sam, id, { state: "done" })));
    expect(done).toMatchObject({ id, state: "done" });
    expect(done.doneAt).not.toBeNull();
    expect((await listOf(s.sam)).items.map((n) => n.id)).not.toContain(id);
    const [other] = (await writeFor(s.samId, 1)) as [string];
    await ok(patch(s.sam, other, { state: "done" }));
    const doneTab = await listOf(s.sam, "tab=done");
    expect(doneTab.items.map((n) => n.id).slice(0, 2)).toEqual([other, id]);
    expect(doneTab.items.every((n) => n.state === "done" && n.doneAt !== null)).toBe(true);
  });

  it("open from Done: back in Open, doneAt cleared, seenAt kept; every change only on Sam's stream; nothing audited", async () => {
    const before = (await noticeRow(id)).seen_at as Date;
    const back = Notice.parse(await ok(patch(s.sam, id, { state: "open" })));
    expect(back).toMatchObject({ id, state: "open", doneAt: null, snoozedUntil: null });
    expect(back.seenAt).toBe(new Date(before).toISOString());
    expect((await listOf(s.sam)).items.map((n) => n.id)).toContain(id);
    expect((await listOf(s.sam, "tab=done")).items.map((n) => n.id)).not.toContain(id);

    expect(await eventsNaming(id)).toEqual([
      {
        stream_id: `user:${s.samId}`,
        type: "notice.created",
        payload: { noticeId: id, kind: "reminder", silent: false },
      },
      { stream_id: `user:${s.samId}`, type: "notice.updated", payload: { noticeId: id, state: "seen" } },
      { stream_id: `user:${s.samId}`, type: "notice.updated", payload: { noticeId: id, state: "done" } },
      { stream_id: `user:${s.samId}`, type: "notice.updated", payload: { noticeId: id, state: "open" } },
    ]);
    const audits = (
      await s.su.query(
        "select count(*)::int as n from app.audit_events where resource_id = $1 or metadata->>'noticeId' = $1",
        [id],
      )
    ).rows[0].n;
    expect(audits).toBe(0);
  });

  it("a snooze in the past (snooze itself: snooze.int.test.ts), an unknown state or an extra key is 400; nothing changes", async () => {
    const before = await noticeRow(id);
    const at = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const past = new Date(Date.now() - 60 * 1000).toISOString();
    for (const bad of [
      { state: "snoozed", snoozedUntil: past },
      { state: "archived" },
      { state: "done", doneAt: at },
      {},
    ]) {
      expect((await patch(s.sam, id, bad)).status, JSON.stringify(bad)).toBe(400);
    }
    expect(await noticeRow(id)).toEqual(before);
  });

  it("someone else's notice id is 404 for Alex, the admin and organization B, and Sam's notice is unchanged", async () => {
    const before = await noticeRow(id);
    for (const who of [s.alex, s.victor, s.eve]) {
      for (const state of ["seen", "done", "open"])
        expect((await patch(who, id, { state })).status).toBe(404);
    }
    expect((await patch(s.sam, randomUUID(), { state: "seen" })).status).toBe(404);
    expect(await noticeRow(id)).toEqual(before);
  });
});

describe("the unseen count: open, unseen and not silent (D-05, D-08)", () => {
  const expectedUnseen = async (userId: string) =>
    (
      await s.su.query(
        "select count(*)::int as n from app.notices where user_id = $1 and state = 'open' and seen_at is null and not silent",
        [userId],
      )
    ).rows[0].n as number;

  it("counts a new notice, stops counting it once seen or done, and never counts a silent one", async () => {
    const start = await unseenOf(s.sam);
    expect(start).toBe(await expectedUnseen(s.samId));
    expect(start).toBeGreaterThan(0);

    const [a, b] = (await writeFor(s.samId, 2)) as [string, string];
    expect(await unseenOf(s.sam)).toBe(start + 2);
    await ok(patch(s.sam, a, { state: "seen" }));
    await ok(patch(s.sam, b, { state: "done" }));
    expect(await unseenOf(s.sam)).toBe(start);

    // Under Sam's daily digest a digestible notice arrives silently: listed, never counted.
    await s.su.query(
      `insert into app.person_preferences (organization_id, user_id, digest_enabled) values ($1, $2, true)
       on conflict (organization_id, user_id) do update set digest_enabled = true`,
      [s.orgA, s.samId],
    );
    try {
      const [quiet] = (await writeFor(s.samId, 1, { agentId: novaId })) as [string];
      expect((await listOf(s.sam)).items.find((n) => n.id === quiet)).toMatchObject({
        silent: true,
        state: "open",
      });
      expect((await eventsNaming(quiet))[0]?.payload).toEqual({
        noticeId: quiet,
        kind: "agent.notice",
        silent: true,
      });
      expect(await unseenOf(s.sam)).toBe(start);
    } finally {
      await s.su.query("update app.person_preferences set digest_enabled = false where user_id = $1", [
        s.samId,
      ]);
    }
    // Nobody else's count moves with Sam's.
    expect(await unseenOf(s.victor)).toBe(0);
    expect(await unseenOf(s.eve)).toBe(0);
  });

  it("Mark as new: open on a notice in Open forgets it was seen and counts it again; a move back from Done or Snoozed keeps it seen", async () => {
    const start = await unseenOf(s.sam);
    const [a, b, c] = (await writeFor(s.samId, 3)) as [string, string, string];
    for (const n of [a, b, c]) await ok(patch(s.sam, n, { state: "seen" }));
    expect(await unseenOf(s.sam)).toBe(start);

    // Mark as new on a seen notice: unseen again, counted again.
    const fresh = Notice.parse(await ok(patch(s.sam, a, { state: "open" })));
    expect(fresh).toMatchObject({ id: a, state: "open", seenAt: null, doneAt: null, snoozedUntil: null });
    expect((await noticeRow(a)).seen_at).toBeNull();
    expect(await unseenOf(s.sam)).toBe(start + 1);

    // Done, then Move back to Open: still seen (dimmed), not counted.
    await ok(patch(s.sam, b, { state: "done" }));
    const back = Notice.parse(await ok(patch(s.sam, b, { state: "open" })));
    expect(back.seenAt).not.toBeNull();
    // Mark as new on that dimmed open notice forgets it too.
    expect(Notice.parse(await ok(patch(s.sam, b, { state: "open" }))).seenAt).toBeNull();

    // Snoozed, then Unsnooze by hand: still seen.
    const until = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    await ok(patch(s.sam, c, { state: "snoozed", snoozedUntil: until }));
    expect(Notice.parse(await ok(patch(s.sam, c, { state: "open" }))).seenAt).not.toBeNull();

    expect(await unseenOf(s.sam)).toBe(start + 2);
  });
});

const refusalOf = (code: NoticeRefusal) => ({ ok: false, code, sentence: NOTICE_SENTENCES[code] });

describe("ocw_notice: only a personal agent, only on its owner's turn (D-06, D-31, T-0724-14-E)", () => {
  let engId: string;

  beforeAll(async () => {
    engId = (await ok(s.victor.request("POST", "/api/v1/channels", { name: "eng" }) as Promise<Res>))
      .id as string;
    await ok(s.alex.request("POST", `/api/v1/channels/${engId}/join`) as Promise<Res>);
  });

  it("Nova's turn for Sam offers ocw_notice with its flags; Scout's turn and an HR-locked turn never do", async () => {
    const ev = await turnIn(s.sam, novaDm, novaId);
    expect(ev.turn.tools).toContain(NOTICE);
    expect(ev.turn.toolFlags[NOTICE]).toEqual(NOTICE_FLAGS);
    expect((await turnRow(ev.eventId)).tools).toContain(NOTICE);

    const scout = await turnIn(s.sam, s.samDm, s.scoutId);
    expect(scout.turn.tools).not.toContain(NOTICE);
    expect(scout.turn.toolFlags[NOTICE]).toBeUndefined();

    await s.su.query(
      `insert into app.hr_settings (organization_id, agent_id) values ($1, $2)
       on conflict (organization_id) do update set agent_id = excluded.agent_id`,
      [s.orgA, novaId],
    );
    try {
      expect((await turnIn(s.sam, novaDm, novaId)).turn.tools).not.toContain(NOTICE);
    } finally {
      await s.su.query("update app.hr_settings set agent_id = null where organization_id = $1", [s.orgA]);
    }
  });

  it("a team bot's turn (the tool forged on it) → not_personal, recorded and not counted", async () => {
    const ev = await turnIn(s.sam, s.samDm, s.scoutId);
    await forgeTool(ev);
    expect(await ok(send(ev))).toEqual(refusalOf("not_personal"));
    expect(await toolCalls(ev.eventId)).toEqual([{ decision: "denied", reason: "not_personal" }]);
    expect((await turnRow(ev.eventId)).tool_calls).toBe(0);
    expect(await sentAudits(ev.eventId)).toEqual([]);
  });

  it("a turn Nova runs for someone else (forged: Alex in #eng) → not_owner_turn; nothing for Alex or Sam", async () => {
    const ev = await turnIn(s.sam, novaDm, novaId);
    await s.su.query(
      "update app.agent_turns set user_id = $2, conversation_id = $3, conversation_kind = 'channel' where event_id = $1",
      [ev.eventId, s.alexId, engId],
    );
    const before = (await s.su.query("select count(*)::int as n from app.notices")).rows[0].n;
    expect(await ok(send(ev))).toEqual(refusalOf("not_owner_turn"));
    expect(await toolCalls(ev.eventId)).toEqual([{ decision: "denied", reason: "not_owner_turn" }]);
    expect((await s.su.query("select count(*)::int as n from app.notices")).rows[0].n).toBe(before);
  });

  it("a turned-off agent → agent_off; a turn without the tool → not_in_turn", async () => {
    const off = await turnIn(s.sam, novaDm, novaId);
    await s.su.query("update app.agents set status = 'disabled' where id = $1", [novaId]);
    try {
      expect(await ok(send(off))).toEqual(refusalOf("agent_off"));
    } finally {
      await s.su.query("update app.agents set status = 'ready' where id = $1", [novaId]);
    }
    expect(await toolCalls(off.eventId)).toEqual([{ decision: "denied", reason: "agent_off" }]);

    const without = await turnIn(s.sam, novaDm, novaId);
    await s.su.query("update app.agent_turns set tools = array_remove(tools, $2) where event_id = $1", [
      without.eventId,
      NOTICE,
    ]);
    expect(await ok(send(without))).toEqual(refusalOf("not_in_turn"));
    expect(await toolCalls(without.eventId)).toEqual([{ decision: "denied", reason: "not_in_turn" }]);
  });

  it("a turn Sam stopped, or organization B's token → 404 unknown_turn, nothing written", async () => {
    const stopped = await turnIn(s.sam, novaDm, novaId);
    await ok(s.sam.request("POST", `/api/v1/agent-turns/${stopped.eventId}/stop`) as Promise<Res>);
    const res = await send(stopped);
    expect(res.status).toBe(404);
    expect(codeOf(res)).toBe("unknown_turn");

    const ev = await turnIn(s.sam, novaDm, novaId);
    const tokenB = `ocw_cell_${randomUUID()}${randomUUID()}`;
    await s.su.query(
      "insert into app.agent_credentials (organization_id, kind, token_hash) values ($1, 'channel_plugin', $2)",
      [s.orgB, sha256Hex(tokenB)],
    );
    const foreign = await send(ev, {}, tokenB);
    expect(foreign.status).toBe(404);
    expect(codeOf(foreign)).toBe("unknown_turn");
    expect(await toolCalls(ev.eventId)).toEqual([]);
    expect(await sentAudits(stopped.eventId)).toEqual([]);
    expect(await sentAudits(ev.eventId)).toEqual([]);
  });

  it("a turn that read outside content still sends: the claim and agent.notice.sent say outsideContent", async () => {
    const ev = await turnIn(s.sam, novaDm, novaId);
    await s.su.query("update app.agent_turns set tainted = true where event_id = $1", [ev.eventId]);
    const body = await sendOk(ev, { text: "The supplier answered." });
    expect(body.delivered).toBe(true);
    const claim = (
      await s.su.query(
        "select result, metadata from app.audit_events where action = 'bot.tool_call' and resource_id = $1 and metadata->>'eventId' = $2",
        [NOTICE, ev.eventId],
      )
    ).rows;
    expect(claim).toHaveLength(1);
    expect(claim[0]).toMatchObject({ result: "success", metadata: { outsideContent: true, reason: null } });
    const audits = await sentAudits(ev.eventId);
    expect(audits).toHaveLength(1);
    expect(audits[0]?.metadata).toEqual({
      agentId: novaId,
      noticeId: body.noticeId,
      eventId: ev.eventId,
      outsideContent: true,
    });
  });
});

describe("a muted kind: answered ok, not delivered, nothing written or announced (D-07, D-09, D-29)", () => {
  it("Sam muted agent.notice → { ok: true, noticeId: null, delivered: false }, audited with noticeId null", async () => {
    await s.su.query(
      "insert into app.notice_mutes (organization_id, user_id, kind) values ($1, $2, 'agent.notice') on conflict do nothing",
      [s.orgA, s.samId],
    );
    try {
      const ev = await turnIn(s.sam, novaDm, novaId);
      const rows = async () =>
        (await s.su.query("select count(*)::int as n from app.notices where user_id = $1", [s.samId])).rows[0]
          .n;
      const created = async () =>
        (
          await s.su.query(
            "select count(*)::int as n from app.stream_events where stream_id = $1 and type = 'notice.created'",
            [`user:${s.samId}`],
          )
        ).rows[0].n;
      const [rowsBefore, createdBefore] = [await rows(), await created()];
      expect(await ok(send(ev))).toEqual({ ok: true, noticeId: null, delivered: false });
      expect(await rows()).toBe(rowsBefore);
      expect(await created()).toBe(createdBefore);
      expect(await toolCalls(ev.eventId)).toEqual([{ decision: "allowed", reason: null }]);
      const audits = await sentAudits(ev.eventId);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({ resource_type: "notice", resource_id: null, result: "success" });
      expect(audits[0]?.metadata).toEqual({
        agentId: novaId,
        noticeId: null,
        eventId: ev.eventId,
        outsideContent: false,
      });
    } finally {
      await s.su.query("delete from app.notice_mutes where user_id = $1", [s.samId]);
    }
  });
});

/** `agent.notice` notices `agentId` wrote today (the cap's own count). */
const sentToday = async (agentId: string) =>
  Number(
    (
      await s.su.query(
        "select count(*)::int as n from app.notices where agent_id = $1 and kind = 'agent.notice' and created_at >= date_trunc('day', now())",
        [agentId],
      )
    ).rows[0].n,
  );

describe("at most 20 a day per bot, counted under the bot's lock (D-06, T-0724-14-D)", () => {
  it("20 are delivered, a muted call is not counted, two racing calls at 19 never make 21, the 21st is refused", async () => {
    let sent = await sentToday(novaId);
    let ev = await turnIn(s.sam, novaDm, novaId);
    let used = 0;
    /** A turn with room for `n` more calls (the cap of 8 per turn). */
    const turnWithRoom = async (n: number) => {
      if (used + n > 5) {
        ev = await turnIn(s.sam, novaDm, novaId);
        used = 0;
      }
      used += n;
      return ev;
    };
    while (sent < NOTICE_LIMITS.perBotPerDay - 1) {
      await sendOk(await turnWithRoom(1), { text: `Update ${sent}` });
      sent += 1;
    }
    expect(await sentToday(novaId)).toBe(NOTICE_LIMITS.perBotPerDay - 1);

    // A call that writes nothing (muted) does not use one of the 20.
    await s.su.query(
      "insert into app.notice_mutes (organization_id, user_id, kind) values ($1, $2, 'agent.notice')",
      [s.orgA, s.samId],
    );
    try {
      expect((await sendOk(await turnWithRoom(1))).delivered).toBe(false);
    } finally {
      await s.su.query("delete from app.notice_mutes where user_id = $1", [s.samId]);
    }
    expect(await sentToday(novaId)).toBe(NOTICE_LIMITS.perBotPerDay - 1);

    const racing = await turnWithRoom(2);
    const [a, b] = await Promise.all([
      ok(send(racing, { text: "Race A" })),
      ok(send(racing, { text: "Race B" })),
    ]);
    expect([a.ok, b.ok].sort()).toEqual([false, true]);
    expect([a, b].find((r) => r.ok === false)).toEqual(refusalOf("notice_cap"));
    expect(await sentToday(novaId)).toBe(NOTICE_LIMITS.perBotPerDay);

    const last = await turnIn(s.sam, novaDm, novaId);
    const before = (await turnRow(last.eventId)).tool_calls as number;
    expect(await ok(send(last))).toEqual(refusalOf("notice_cap"));
    expect(await sentToday(novaId)).toBe(NOTICE_LIMITS.perBotPerDay);
    expect((await turnRow(last.eventId)).tool_calls).toBe(before);
    expect(await toolCalls(last.eventId)).toEqual([{ decision: "denied", reason: "notice_cap" }]);
    expect(await sentAudits(last.eventId)).toEqual([]);
  });

  it("Sam's other agent counts separately; notices sent yesterday do not count", async () => {
    const orbit = await ok(
      s.sam.request("POST", "/api/v1/agents/personal", { name: "Orbit" }) as Promise<Res>,
    );
    const orbitId = orbit.agent.id as string;
    await s.su.query("update app.agents set status = 'ready' where id = $1", [orbitId]);
    const orbitTurn = await turnIn(s.sam, orbit.dmId as string, orbitId);
    const sent = await sendOk(orbitTurn);
    expect(sent.delivered).toBe(true);
    expect((await listOf(s.sam)).items.find((n) => n.id === sent.noticeId)?.title).toBe("Note from Orbit");
    expect(await sentToday(orbitId)).toBe(1);

    await s.su.query(
      "update app.notices set created_at = created_at - interval '1 day' where agent_id = $1 and kind = 'agent.notice'",
      [novaId],
    );
    expect(await sentToday(novaId)).toBe(0);
    expect((await sendOk(await turnIn(s.sam, novaDm, novaId))).delivered).toBe(true);
    expect(await sentToday(novaId)).toBe(1);
  });
});
