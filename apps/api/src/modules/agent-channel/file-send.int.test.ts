import { randomUUID } from "node:crypto";
import {
  BUILTIN_TOOLS,
  FILE_SEND_FLAGS,
  FILE_SEND_LIMITS,
  FILE_SEND_SENTENCES,
  type FileSendRefusal,
  TURN_CATALOG_TOOLS_MAX,
  TURN_TOOLS_MAX,
} from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sha256Hex } from "../../lib/crypto";
import { finishFixtureTurns, type TestClient, WEB_ORIGIN } from "../../testing";
import { type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import { startTestStorage, type TestStorage } from "../../testing-storage";

/**
 * 07.25-16 (AGS3-02, AGS3-08; D-06, D-46; T-0725-16-*): `POST /agent-channel/v1/files/send` (`ocw_file_send`). A bot
 * writes one small text file straight into its reply: decided like every cell tool (the delivered turn, the tool on the
 * turn, the claim, the audit), stored through `storeServerAttachment` as a pending attachment of the turn and linked to
 * the reply the bot posts for it (like `ocw_sandbox_share`), capped per turn, per day and per message. Real PostgreSQL +
 * Redis + Garage.
 *
 * Cast (organization A): Sam Lee owns the personal agent Nova; Scout is the organization's team bot (Sam's DM with it);
 * Alex Kim is another member, not in Sam's DM with Nova. Organization B (Eve) has its own cell token.
 */

let storage: TestStorage;
let s: SandboxStack;
let novaId: string;
let novaDm: string;

const TOOL = BUILTIN_TOOLS.fileSend;
const REPORT = "# Q3\nAll good.";
const REPORT_BYTES = Buffer.byteLength(REPORT, "utf8");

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
      body: body ?? `send me the report ${randomUUID().slice(0, 6)}`,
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

/** Puts `ocw_file_send` on a stored turn that does not carry it yet (no-op once the turn was offered it). */
const withTool = async (ev: Json): Promise<Json> => {
  await s.su.query(
    "update app.agent_turns set tools = array_append(tools, $2) where event_id = $1 and not ($2 = any(tools))",
    [ev.eventId, TOOL],
  );
  return ev;
};

/** The cell's `ocw_file_send` call for the delivered event `ev` (organization A's token by default). */
const send = (ev: Json, extra: Json = {}, token?: string) =>
  s.cell(
    "/files/send",
    { eventId: ev.eventId, agentId: ev.agent.id, name: "report.md", content: REPORT, ...extra },
    ...(token ? [token] : []),
  );

const sendOk = async (ev: Json, extra: Json = {}): Promise<Json> => {
  const body = await ok(send(ev, extra));
  expect(body.ok, JSON.stringify(body)).toBe(true);
  return body;
};

/** The cell's reply to a delivered turn, like the real plugin. */
const replyTo = (ev: Json, text = "Here is the report.") =>
  ok(
    s.cell("/messages", {
      agentId: ev.agent.id,
      conversationId: ev.conversation.id,
      threadRootMessageId: null,
      inReplyToMessageId: ev.message.id,
      eventId: ev.eventId,
      text,
      idempotencyKey: `evt:${ev.eventId}:${randomUUID().slice(0, 6)}`,
    }),
  );

const sentAudits = async (eventId: string) =>
  (
    await s.su.query(
      "select actor_kind, actor_id, agent_id, user_id, resource_type, resource_id, result, metadata from app.audit_events where action = 'agent.file_sent' and metadata->>'eventId' = $1",
      [eventId],
    )
  ).rows as Json[];

const refusalOf = (code: FileSendRefusal) => ({ ok: false, code, sentence: FILE_SEND_SENTENCES[code] });

/** The `ocw_file_send` ledger of one turn, oldest first. */
const toolCalls = async (eventId: string) =>
  (
    await s.su.query(
      "select decision, reason from app.agent_tool_calls where event_id = $1 and tool = $2 order by created_at",
      [eventId, TOOL],
    )
  ).rows as Json[];

/** How many attachment rows a turn has (pending or linked). */
const attachmentsOf = async (eventId: string): Promise<number> =>
  (await s.su.query("select count(*)::int as n from app.attachments where event_id = $1", [eventId])).rows[0]
    .n as number;

/** One send refused with `code`: 200, the fixed sentence, nothing stored, and (on a live turn) one denied claim. */
async function expectRefused(
  ev: Json,
  code: FileSendRefusal,
  extra: Json = {},
  token?: string,
): Promise<void> {
  const before = await attachmentsOf(ev.eventId);
  const calls = (await toolCalls(ev.eventId)).length;
  const res = await send(ev, extra, token);
  expect(res.status).toBe(200);
  expect(res.body).toEqual(refusalOf(code));
  expect(await attachmentsOf(ev.eventId)).toBe(before);
  const after = await toolCalls(ev.eventId);
  if (code === "not_in_turn") expect(after).toHaveLength(calls);
  else expect(after.at(-1)).toEqual({ decision: "denied", reason: code });
}

/** `who`'s GET of a download route without following the redirect. */
const download = (who: TestClient, path: string) =>
  fetch(`${s.stack.baseUrl}${path}`, {
    redirect: "manual",
    headers: { origin: WEB_ORIGIN, cookie: who.cookieHeader },
  });

beforeAll(async () => {
  storage = await startTestStorage();
  try {
    s = await startSandboxStack({ env: { ...storage.env } });
  } catch (err) {
    await storage.stop();
    throw err;
  }
  await s.su.query("update app.agents set status = 'ready' where id = $1", [s.scoutId]);
  const nova = await ok(s.sam.request("POST", "/api/v1/agents/personal", { name: "Nova" }) as Promise<Res>);
  novaId = nova.agent.id as string;
  novaDm = nova.dmId as string;
  await s.su.query("update app.agents set status = 'ready' where id = $1", [novaId]);
}, 240_000);

afterAll(async () => {
  try {
    await s?.stop();
  } finally {
    await storage?.stop();
  }
});

describe("tracer: Nova sends Sam report.md as an attachment of its reply (D-06)", () => {
  let ev: Json;
  let attachmentId: string;
  let downloadUrl: string;

  it("a bot's ocw_file_send of report.md in a live turn becomes an attachment of the turn's reply, served with Content-Disposition attachment, audited agent.file_sent { attachmentId, size } with no name or content", async () => {
    ev = await withTool(await turnIn(s.sam, novaDm, novaId));
    const body = await sendOk(ev);
    expect(body).toEqual({
      ok: true,
      attachmentId: expect.any(String),
      name: "report.md",
      size: REPORT_BYTES,
    });
    attachmentId = body.attachmentId as string;

    // Pending until the reply links it: nobody reads it yet.
    const pending = await download(s.sam, `/api/v1/attachments/${attachmentId}/download`);
    expect(pending.status).toBe(404);

    const reply = await replyTo(ev);
    const messages = (
      await ok(s.sam.request("GET", `/api/v1/conversations/${novaDm}/messages`) as Promise<Res>)
    ).messages as Json[];
    const posted = messages.find((m) => m.id === reply.messageId);
    expect(posted?.attachments).toHaveLength(1);
    const att = (posted?.attachments as Json[] | undefined)?.[0];
    expect(att).toMatchObject({
      id: attachmentId,
      messageId: reply.messageId,
      filename: "report.md",
      size: REPORT_BYTES,
      status: "ready",
      isImage: false,
    });
    downloadUrl = att?.downloadUrl as string;

    const res = await download(s.sam, downloadUrl);
    expect(res.status).toBe(302);
    const file = await fetch(res.headers.get("location") as string);
    expect(file.status).toBe(200);
    expect(file.headers.get("content-disposition")).toMatch(/^attachment;/);
    expect(await file.text()).toBe(REPORT);

    const audits = await sentAudits(ev.eventId);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actor_kind: "agent",
      actor_id: novaId,
      agent_id: novaId,
      user_id: s.samId,
      resource_type: "attachment",
      resource_id: attachmentId,
      result: "success",
    });
    expect(audits[0]?.metadata).toMatchObject({ attachmentId, size: REPORT_BYTES, eventId: ev.eventId });
    expect(audits[0]?.metadata).not.toHaveProperty("name");
    expect(audits[0]?.metadata).not.toHaveProperty("content");
    const claims = (
      await s.su.query(
        "select decision, reason, target from app.agent_tool_calls where event_id = $1 and tool = $2",
        [ev.eventId, TOOL],
      )
    ).rows;
    expect(claims).toEqual([{ decision: "allowed", reason: null, target: null }]);
    // Ids only: never the name or the content in any audit row of the turn.
    const raw = JSON.stringify(
      (
        await s.su.query("select metadata from app.audit_events where metadata->>'eventId' = $1", [
          ev.eventId,
        ])
      ).rows,
    );
    expect(raw).not.toContain("report.md");
    expect(raw).not.toContain("All good");
  });

  it("Alex (not in the DM) gets 404 on that attachment's download", async () => {
    const res = await download(s.alex, downloadUrl);
    expect(res.status).toBe(404);
  });
});

describe("not_in_turn and not_offered (D-06, D-38; T-0725-16-E)", () => {
  it("an unknown event id, another agent's id, a stopped turn and organization B's token with organization A's event → not_in_turn, no claim", async () => {
    const ev = await withTool(await turnIn(s.sam, novaDm, novaId));
    await expectRefused({ ...ev, eventId: randomUUID() }, "not_in_turn");
    await expectRefused({ ...ev, agent: { id: s.scoutId } }, "not_in_turn");

    const tokenB = `ocw_cell_${randomUUID()}${randomUUID()}`;
    await s.su.query(
      "insert into app.agent_credentials (organization_id, kind, token_hash) values ($1, 'channel_plugin', $2)",
      [s.orgB, sha256Hex(tokenB)],
    );
    await expectRefused(ev, "not_in_turn", {}, tokenB);
    expect(await toolCalls(ev.eventId)).toEqual([]);

    const stopped = await withTool(await turnIn(s.sam, novaDm, novaId));
    await ok(s.sam.request("POST", `/api/v1/agent-turns/${stopped.eventId}/stop`) as Promise<Res>);
    await expectRefused(stopped, "not_in_turn");
    expect(await toolCalls(stopped.eventId)).toEqual([]);
    // Recorded without a person: the unknown turns are audited, never with the name.
    const denied = (
      await s.su.query(
        "select metadata from app.audit_events where action = 'bot.tool_call' and resource_id = $1 and metadata->>'eventId' = $2 and result = 'denied'",
        [TOOL, stopped.eventId],
      )
    ).rows as Json[];
    expect(denied).toHaveLength(1);
    expect(denied[0]?.metadata).toMatchObject({ tool: TOOL, reason: "not_in_turn" });
    expect(JSON.stringify(denied)).not.toContain("report.md");
  });

  it("a turn without the tool → not_offered, claimed as denied and not counted; the HR agent's locked turn never carries it", async () => {
    const without = await turnIn(s.sam, novaDm, novaId);
    await s.su.query("update app.agent_turns set tools = array_remove(tools, $2) where event_id = $1", [
      without.eventId,
      TOOL,
    ]);
    await expectRefused(without, "not_offered");
    expect(
      (await s.su.query("select tool_calls from app.agent_turns where event_id = $1", [without.eventId]))
        .rows[0].tool_calls,
    ).toBe(0);

    await s.su.query(
      `insert into app.hr_settings (organization_id, agent_id) values ($1, $2)
       on conflict (organization_id) do update set agent_id = excluded.agent_id`,
      [s.orgA, novaId],
    );
    try {
      const locked = await turnIn(s.sam, novaDm, novaId);
      expect(locked.turn.tools).not.toContain(TOOL);
      await expectRefused(locked, "not_offered");
    } finally {
      await s.su.query("update app.hr_settings set agent_id = null where organization_id = $1", [s.orgA]);
    }
  });
});

describe("names, types, encodings and sizes (D-06; T-0725-16-D)", () => {
  it("a name with / or \\ or of 256 characters is refused by the body schema (400): nothing claimed or stored", async () => {
    const ev = await withTool(await turnIn(s.sam, novaDm, novaId));
    for (const name of ["../x.md", "a/b.md", "a\\b.md", `${"a".repeat(253)}.md`]) {
      const res = await send(ev, { name });
      expect(res.status, name).toBe(400);
    }
    expect(await toolCalls(ev.eventId)).toEqual([]);
    expect(await attachmentsOf(ev.eventId)).toBe(0);
  });

  it("invalid_name for a name that is empty once sanitized (dots, bidi and control characters only)", async () => {
    const ev = await withTool(await turnIn(s.sam, novaDm, novaId));
    for (const name of ["...", "\u202e\u200f", ". .\u0007"])
      await expectRefused(ev, "invalid_name", { name });
  });

  it("invalid_extension for run.sh, page.svg, report (no extension) and .md (a dot name)", async () => {
    const ev = await withTool(await turnIn(s.sam, novaDm, novaId));
    for (const name of ["run.sh", "page.svg", "report", ".md", "report.md.exe"]) {
      await expectRefused(ev, "invalid_extension", { name });
    }
  });

  it("every extension of the closed list is accepted, whatever its case: md, markdown, txt, csv, tsv, json, html, htm", async () => {
    const names = ["a.MD", "b.markdown", "c.txt", "d.csv", "e.tsv"];
    const ev = await withTool(await turnIn(s.sam, novaDm, novaId));
    for (const name of names) expect((await sendOk(ev, { name, content: "x" })).name).toBe(name);
    const next = await withTool(await turnIn(s.sam, novaDm, novaId));
    for (const name of ["f.json", "g.html", "h.HTM"])
      expect((await sendOk(next, { name, content: "{}" })).name).toBe(name);
  });

  it("not_utf8 for content with a NUL or a lone surrogate", async () => {
    const ev = await withTool(await turnIn(s.sam, novaDm, novaId));
    await expectRefused(ev, "not_utf8", { content: "a\u0000b" });
    await expectRefused(ev, "not_utf8", { content: "half \ud800 a pair" });
    await expectRefused(ev, "not_utf8", { content: "\udc00" });
  });

  it("too_large for 1 MiB + 2 bytes of UTF-8 (multi-byte characters counted as bytes); exactly 1 MiB is sent", async () => {
    const ev = await withTool(await turnIn(s.sam, novaDm, novaId));
    const over = "é".repeat(FILE_SEND_LIMITS.maxBytes / 2 + 1);
    expect(over.length).toBeLessThan(FILE_SEND_LIMITS.maxBytes);
    expect(Buffer.byteLength(over, "utf8")).toBe(FILE_SEND_LIMITS.maxBytes + 2);
    await expectRefused(ev, "too_large", { content: over });
    const exact = await sendOk(ev, { name: "big.txt", content: "é".repeat(FILE_SEND_LIMITS.maxBytes / 2) });
    expect(exact.size).toBe(FILE_SEND_LIMITS.maxBytes);
  });
});

describe("the per-turn and per-message caps (D-06, D-46; T-0725-16-D)", () => {
  it("turn_limit: five sends in one turn succeed, the sixth is refused and stores nothing", async () => {
    const ev = await withTool(await turnIn(s.sam, novaDm, novaId));
    for (let i = 1; i <= FILE_SEND_LIMITS.perTurn; i++) await sendOk(ev, { name: `part-${i}.md` });
    await expectRefused(ev, "turn_limit", { name: "part-6.md" });
    expect(await attachmentsOf(ev.eventId)).toBe(FILE_SEND_LIMITS.perTurn);
    // The reply carries the five.
    const reply = await replyTo(ev);
    const linked = (
      await s.su.query(
        "select count(*)::int as n from app.attachments where message_id = $1 and status = 'ready'",
        [reply.messageId],
      )
    ).rows[0].n;
    expect(linked).toBe(FILE_SEND_LIMITS.perTurn);
  });

  it("two racing sends at four never make six: exactly one passes, the other is turn_limit", async () => {
    const ev = await withTool(await turnIn(s.sam, novaDm, novaId));
    for (let i = 1; i < FILE_SEND_LIMITS.perTurn; i++) await sendOk(ev, { name: `part-${i}.md` });
    const both = await Promise.all([send(ev, { name: "a.md" }), send(ev, { name: "b.md" })]);
    expect(both.map((r) => r.status)).toEqual([200, 200]);
    expect(both.map((r) => r.body?.ok).sort()).toEqual([false, true]);
    expect(both.find((r) => r.body?.ok === false)?.body).toEqual(refusalOf("turn_limit"));
    expect(await attachmentsOf(ev.eventId)).toBe(FILE_SEND_LIMITS.perTurn);
  });

  it("message_attachment_limit: with 10 files already pending on the turn (ocw_sandbox_share's rows), a send is refused", async () => {
    const ev = await withTool(await turnIn(s.sam, novaDm, novaId));
    for (let i = 0; i < 10; i++) {
      await s.su.query(
        "insert into app.attachments (organization_id, conversation_id, uploader_id, filename, declared_type, size_bytes, status, event_id) values ($1, $2, $3, $4, 'text/csv', 10, 'pending', $5)",
        [s.orgA, novaDm, novaId, `shared-${i}.csv`, ev.eventId],
      );
    }
    await expectRefused(ev, "message_attachment_limit");
  });
});

describe("a tainted turn may still send (D-06)", () => {
  it("a turn that read outside content sends: the claim and agent.file_sent say outsideContent", async () => {
    const ev = await withTool(await turnIn(s.sam, novaDm, novaId));
    await s.su.query("update app.agent_turns set tainted = true where event_id = $1", [ev.eventId]);
    const body = await sendOk(ev, { name: "summary.csv", content: "a,b\n1,2\n" });
    const claim = (
      await s.su.query(
        "select result, metadata from app.audit_events where action = 'bot.tool_call' and resource_id = $1 and metadata->>'eventId' = $2",
        [TOOL, ev.eventId],
      )
    ).rows;
    expect(claim).toHaveLength(1);
    expect(claim[0]).toMatchObject({ result: "success", metadata: { outsideContent: true, reason: null } });
    const audits = await sentAudits(ev.eventId);
    expect(audits).toHaveLength(1);
    expect(audits[0]?.metadata).toMatchObject({ attachmentId: body.attachmentId, outsideContent: true });
  });
});

describe("the daily cap: 50 a bot in 24 hours, counted under the bot's lock (D-06; T-0725-16-D)", () => {
  it("daily_limit at 50 allowed claims in 24 h; Sam's other bot counts separately; a claim 25 h old does not count", async () => {
    const counted = async (agentId: string): Promise<number> =>
      (
        await s.su.query(
          "select count(*)::int as n from app.agent_tool_calls where agent_id = $1 and tool = $2 and decision = 'allowed' and created_at > now() - interval '24 hours'",
          [agentId, TOOL],
        )
      ).rows[0].n as number;
    const seeded: string[] = [];
    try {
      const missing = FILE_SEND_LIMITS.perDay - (await counted(novaId));
      for (let i = 0; i < missing; i++) {
        const row = await s.su.query(
          "insert into app.agent_tool_calls (organization_id, event_id, agent_id, user_id, tool, source_kind, decision, created_at) values ($1, $2, $3, $4, $5, 'builtin', 'allowed', now() - interval '1 hour') returning id",
          [s.orgA, randomUUID(), novaId, s.samId, TOOL],
        );
        seeded.push(row.rows[0].id as string);
      }
      expect(await counted(novaId)).toBe(FILE_SEND_LIMITS.perDay);
      // A denied call never counts.
      await s.su.query(
        "insert into app.agent_tool_calls (organization_id, event_id, agent_id, user_id, tool, source_kind, decision, reason) values ($1, $2, $3, $4, $5, 'builtin', 'denied', 'turn_limit')",
        [s.orgA, randomUUID(), novaId, s.samId, TOOL],
      );

      const full = await withTool(await turnIn(s.sam, novaDm, novaId));
      await expectRefused(full, "daily_limit");

      // Sam's second bot has its own day.
      const orbit = await ok(
        s.sam.request("POST", "/api/v1/agents/personal", { name: "Orbit" }) as Promise<Res>,
      );
      await s.su.query("update app.agents set status = 'ready' where id = $1", [orbit.agent.id]);
      const other = await withTool(await turnIn(s.sam, orbit.dmId as string, orbit.agent.id as string));
      await sendOk(other);

      // One of Nova's claims is 25 hours old: it leaves the window, so one more fits, then the cap holds again.
      await s.su.query(
        "update app.agent_tool_calls set created_at = now() - interval '25 hours' where id = $1",
        [seeded[0]],
      );
      const again = await withTool(await turnIn(s.sam, novaDm, novaId));
      await sendOk(again);
      await expectRefused(again, "daily_limit", { name: "second.md" });
    } finally {
      if (seeded.length > 0)
        await s.su.query("delete from app.agent_tool_calls where id = any($1::uuid[])", [seeded]);
    }
  });
});

describe("the offer: every turn the bot replies in, but the HR-locked one (D-06, D-46)", () => {
  const stored = async (eventId: string) =>
    (await s.su.query("select tools from app.agent_turns where event_id = $1", [eventId])).rows[0]
      ?.tools as string[];

  it("Nova's turn for Sam, Scout's turn in a channel and a tainted turn carry ocw_file_send with FILE_SEND_FLAGS; the HR agent's locked turn never does", async () => {
    const personal = await turnIn(s.sam, novaDm, novaId);
    expect(personal.turn.tools).toContain(TOOL);
    expect(personal.turn.toolFlags[TOOL]).toEqual(FILE_SEND_FLAGS);
    expect(await stored(personal.eventId)).toContain(TOOL);

    const opsId = (
      await ok(
        s.victor.request("POST", "/api/v1/channels", {
          name: `ops-${randomUUID().slice(0, 4)}`,
        }) as Promise<Res>,
      )
    ).id as string;
    await ok(
      s.victor.request("POST", `/api/v1/channels/${opsId}/members`, {
        kind: "agent",
        id: s.scoutId,
      }) as Promise<Res>,
    );
    await ok(s.sam.request("POST", `/api/v1/channels/${opsId}/join`) as Promise<Res>);
    const handle = (await s.su.query("select username from app.agents where id = $1", [s.scoutId])).rows[0]
      .username as string;
    const team = await turnIn(s.sam, opsId, s.scoutId, `@${handle} the weekly numbers please`);
    expect(team.conversation.kind).toBe("channel");
    expect(team.turn.tools).toContain(TOOL);
    expect(team.turn.toolFlags[TOOL]).toEqual(FILE_SEND_FLAGS);

    // A chat that started tainted (its opening turn read outside content): every turn there starts tainted.
    const chat = await ok(
      s.sam.request("POST", `/api/v1/agents/${novaId}/chats`, { body: "Supplier invoice" }) as Promise<Res>,
    );
    const chatId = chat.chat.id as string;
    await s.su.query("update app.agent_chats set tainted = true where conversation_id = $1", [chatId]);
    const tainted = await turnIn(s.sam, chatId, novaId);
    expect(tainted.turn.tainted).toBe(true);
    expect(tainted.turn.tools).toContain(TOOL);
    expect(tainted.turn.toolFlags[TOOL]).toEqual(FILE_SEND_FLAGS);
    // And the tainted turn may use it (D-06).
    await sendOk(tainted);

    await s.su.query(
      `insert into app.hr_settings (organization_id, agent_id) values ($1, $2)
       on conflict (organization_id) do update set agent_id = excluded.agent_id`,
      [s.orgA, novaId],
    );
    try {
      const locked = await turnIn(s.sam, novaDm, novaId);
      expect(locked.turn.tools).not.toContain(TOOL);
      expect(locked.turn.toolFlags[TOOL]).toBeUndefined();
      expect(await stored(locked.eventId)).not.toContain(TOOL);
    } finally {
      await s.su.query("update app.hr_settings set agent_id = null where organization_id = $1", [s.orgA]);
    }
  });

  it("the catalog leaves one slot less (TURN_PLATFORM_RESERVE): a bot with more organization tools than fit still gets ocw_file_send, nothing evicted", async () => {
    const bot = await s.newBot(`Bulky ${randomUUID().slice(0, 4)}`);
    await s.su.query("update app.agents set status = 'ready' where id = $1", [bot.id]);
    const server = randomUUID();
    await s.su.query(
      `insert into app.mcp_servers (id, organization_id, name, safe_name, transport, url, status, auth_mode)
       values ($1, $2, 'Bulk', 'bulk', 'streamable-http', 'https://bulk.example.test/mcp', 'ready', 'org_secret')`,
      [server, s.orgA],
    );
    const names = Array.from(
      { length: TURN_TOOLS_MAX + 10 },
      (_, i) => `bulk__t${String(i).padStart(3, "0")}`,
    );
    try {
      for (const name of names) {
        await s.su.query(
          "insert into app.mcp_server_tools (organization_id, server_id, name, openclaw_name, read_only) values ($1, $2, $3, $4, true)",
          [s.orgA, server, name.slice("bulk__".length), name],
        );
      }
      await ok(
        s.victor.request("PATCH", `/api/v1/agents/${bot.id}/capabilities`, {
          tools: names.map((tool) => ({ sourceKind: "mcp", sourceId: server, tool })),
        }) as Promise<Res>,
      );
      const full = await turnIn(s.sam, bot.dm, bot.id);
      const tools = full.turn.tools as string[];
      expect(tools.length).toBeLessThanOrEqual(TURN_TOOLS_MAX);
      expect(tools).toContain(TOOL);
      expect(full.turn.toolFlags[TOOL]).toEqual(FILE_SEND_FLAGS);
      const kept = names.filter((name) => tools.includes(name));
      expect(kept.length).toBeGreaterThan(0);
      expect(kept.length).toBeLessThan(TURN_CATALOG_TOOLS_MAX);
      expect(kept).toEqual(names.slice(0, kept.length));
      expect(full.turn.withheld ?? []).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ reason: "turn_full" })]),
      );
    } finally {
      await s.su.query("delete from app.mcp_servers where id = $1", [server]);
    }
  });
});
