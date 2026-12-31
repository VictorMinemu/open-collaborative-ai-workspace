import { randomBytes, randomUUID } from "node:crypto";
import {
  type AgentMentionEvent,
  BUILTIN_TOOLS,
  WHATSAPP_LIMITS,
  WHATSAPP_VIEW_HEADER,
  WhatsAppDraftResponse,
  WhatsAppReadResponse,
} from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type BotChatStack, startBotChatStack } from "../../testing-bot-chat";
import { ok, type Res } from "../../testing-sandbox";

// Phase 34 (D-03, PWA-06): the agent's reads of its owner's WhatsApp. Decided in the API on every call: the owner's own
// personal agent, only the turns the offer allows, only allowed chats; every read taints the turn, is bounded and is
// audited with ids and counts only. Nothing of the owner's reaches another member's turn or another organization.
let s: BotChatStack;
let link: string;
type ChatName = "Equipo" | "Ana" | "Private" | "Big" | "Voice";
const chats = {} as Record<ChatName, string>;
const handles: string[] = [];
const hex = () => {
  const h = randomBytes(32).toString("hex");
  handles.push(h);
  return h;
};

async function seedChat(name: ChatName, allowed: boolean, group = false) {
  const id = (
    await s.su.query(
      `insert into app.messaging_personal_chats(organization_id,link_id,owner_user_id,handle,is_group,name,allowed,allowed_at,last_at)
       values ($1,$2,$3,$4,$5,$6,$7,case when $7 then now() end,now()) returning id`,
      [s.orgA, link, s.samId, hex(), group, name, allowed],
    )
  ).rows[0].id as string;
  chats[name] = id;
  return id;
}
async function seedMessage(chat: string, body: string, at = Date.now() - 60_000, fromMe = false) {
  return (
    await s.su.query(
      `insert into app.messaging_personal_messages(organization_id,link_id,chat_id,owner_user_id,provider_key,from_me,
         sender_name,kind,body,sent_at,source,expires_at)
       values ($1,$2,$3,$4,$5,$6,'Ana','text',$7,$8,'live',$9) returning id`,
      [
        s.orgA,
        link,
        chat,
        s.samId,
        hex(),
        fromMe,
        body,
        new Date(at).toISOString(),
        new Date(at + 14 * 86_400_000).toISOString(),
      ],
    )
  ).rows[0].id as string;
}
async function markSynced(agoMs: number | null) {
  await s.su.query("update app.messaging_personal set last_sync_at = $2 where link_id = $1", [
    link,
    agoMs === null ? null : new Date(Date.now() - agoMs).toISOString(),
  ]);
}
async function syncJobs() {
  return (
    await s.su.query(
      "select data from pgboss.job where name = 'messaging.personal.sync' and data->>'linkId' = $1 and data->>'reason' = 'read'",
      [link],
    )
  ).rows;
}

beforeAll(async () => {
  s = await startBotChatStack();
  await s.su.query(
    `insert into app.messaging_org_settings(organization_id, personal_whatsapp) values ($1, true)
     on conflict (organization_id) do update set personal_whatsapp = true`,
    [s.orgA],
  );
  link = (
    await s.su.query(
      `insert into app.messaging_links(organization_id,created_by,owner_user_id,provider,mode,label,retention_days,retention_by,
        retention_revision,retention_at,risk_by,risk_at,status)
       values ($1,$2,$2,'whatsapp','personal','WhatsApp',14,$2,1,now(),$2,now(),'connected') returning id`,
      [s.orgA, s.samId],
    )
  ).rows[0].id as string;
  await s.su.query(
    "insert into app.messaging_personal(organization_id,link_id,owner_user_id,scope,retention_days,last_sync_at) values ($1,$2,$3,'chosen',14,now())",
    [s.orgA, link, s.samId],
  );
  const team = await seedChat("Equipo", true, true);
  const ana = await seedChat("Ana", true);
  const hidden = await seedChat("Private", false);
  await seedMessage(team, "canary-wa-team deploy at five");
  await seedMessage(ana, "canary-wa-ana lunch tomorrow?");
  await seedMessage(hidden, "canary-wa-hidden secret");
}, 180_000);
afterAll(async () => s?.stop());

const readOf = (event: AgentMentionEvent, body: Record<string, unknown>) =>
  s.cell("/whatsapp/read", { eventId: event.eventId, agentId: event.agent.id, ...body });
async function read(event: AgentMentionEvent, body: Record<string, unknown>) {
  return WhatsAppReadResponse.parse(await ok(readOf(event, body)));
}
async function tainted(event: AgentMentionEvent) {
  return (await s.su.query("select tainted from app.agent_turns where event_id = $1", [event.eventId]))
    .rows[0]?.tainted as boolean;
}
async function audits(event: AgentMentionEvent) {
  return (
    await s.su.query(
      "select metadata from app.audit_events where action = 'messaging.personal_read' and resource_id = $1 order by occurred_at",
      [event.eventId],
    )
  ).rows.map((r) => r.metadata as Record<string, unknown>);
}
/** A stored turn of the owner's personal agent in their DM, as a run or item delivery would write it. */
async function storedTurn(originKind: string, originRef: string | null, tools: string[]) {
  const eventId = randomUUID();
  await s.su.query(
    `insert into app.agent_turns(event_id,organization_id,agent_id,user_id,conversation_id,conversation_kind,message_id,
       tools,tool_flags,origin_kind,origin_ref)
     values ($1,$2,$3,$4,$5,'dm',$6,$7,'{}'::jsonb,$8,$9)`,
    [eventId, s.orgA, s.botId, s.samId, s.personalDm, randomUUID(), tools, originKind, originRef],
  );
  return { eventId, agent: { id: s.botId } } as AgentMentionEvent;
}
async function followUp() {
  return (
    await s.su.query(
      `insert into app.automations (organization_id, name, agent_id, run_as_user_id, created_by, trigger_kind, schedule_cron,
         time_zone, target_kind, source_kind, next_run_at)
       values ($1, 'Follow-up', $2, $3, $3, 'schedule', '*/10 * * * *', 'UTC', 'dm', 'personal_whatsapp', now()) returning id, created_at`,
      [s.orgA, s.botId, s.samId],
    )
  ).rows[0] as { id: string; created_at: string };
}

describe("reads in the owner's own turn", () => {
  it("lists, reads and searches allowed chats, tainting the turn and auditing counts only", async () => {
    const { event } = await s.open("What is new on my WhatsApp?");
    expect(event.turn?.tools).toContain(BUILTIN_TOOLS.whatsappRead);
    expect(await tainted(event)).toBe(false);

    const listed = await read(event, { action: "chats", scope: "allowed" });
    expect(listed).toMatchObject({ ok: true, action: "chats", untrusted: true });
    if (!listed.ok) throw new Error("refused");
    expect(listed.chats.map((c) => c.name).sort()).toEqual(["Ana", "Equipo"]);
    expect(await tainted(event)).toBe(true);

    const names = await read(event, { action: "chats", scope: "names" });
    if (!names.ok) throw new Error("refused");
    expect(names.chats.map((c) => c.name).sort()).toEqual(["Ana", "Equipo", "Private"]);
    expect(names.chats.find((c) => c.name === "Private")?.allowed).toBe(false);

    const thread = await read(event, { action: "read", chatRef: chats.Ana });
    if (!thread.ok) throw new Error("refused");
    expect(thread.messages).toHaveLength(1);
    expect(thread.messages[0]).toMatchObject({ chatRef: chats.Ana, text: "canary-wa-ana lunch tomorrow?" });

    const found = await read(event, { action: "search", query: "deploy" });
    if (!found.ok) throw new Error("refused");
    expect(found.messages.map((m) => m.chatRef)).toEqual([chats.Equipo]);
    expect(JSON.stringify([listed, names, thread, found])).not.toContain("canary-wa-hidden");
    for (const h of handles) expect(JSON.stringify([listed, names, thread, found])).not.toContain(h);

    const rows = await audits(event);
    expect(rows).toHaveLength(4);
    for (const metadata of rows) {
      expect(Object.keys(metadata).sort()).toEqual(["action", "bytes", "chats", "messages", "turnEventId"]);
      expect(metadata.turnEventId).toBe(event.eventId);
    }
    expect(rows.map((r) => r.action)).toEqual(["chats", "chats", "read", "search"]);
    expect(rows[2]).toMatchObject({ chats: 1, messages: 1 });
    expect(JSON.stringify(rows)).not.toMatch(/canary|deploy|Ana|Equipo/);

    // The eleventh read of one turn is refused.
    for (let i = 0; i < WHATSAPP_LIMITS.readsPerTurn - 4; i++)
      expect((await read(event, { action: "read", chatRef: chats.Equipo })).ok).toBe(true);
    expect(await read(event, { action: "read", chatRef: chats.Equipo })).toMatchObject({
      ok: false,
      code: "read_limit",
    });
    expect(await audits(event)).toHaveLength(WHATSAPP_LIMITS.readsPerTurn);
    await s.done(event);
  });

  it("reads voice notes, stickers and other items by kind with where the link stands; an older plugin gets files (ADR-0190)", async () => {
    const voice = await seedChat("Voice", true);
    const at = Date.now() - 30_000;
    for (const [i, kind] of (["audio", "sticker", "other"] as const).entries())
      await s.su.query(
        `insert into app.messaging_personal_messages(organization_id,link_id,chat_id,owner_user_id,provider_key,from_me,
           kind,body,sent_at,source,expires_at)
         values ($1,$2,$3,$4,$5,false,$6,null,$7,'live',$8)`,
        [
          s.orgA,
          link,
          voice,
          s.samId,
          hex(),
          kind,
          new Date(at - i).toISOString(),
          new Date(at + 86_400_000).toISOString(),
        ],
      );
    const { event } = await s.open("Did Ana send me anything on WhatsApp?");
    const ask = { eventId: event.eventId, agentId: event.agent.id, action: "read", chatRef: voice };
    const current = WhatsAppReadResponse.parse(
      await ok(s.cell("/whatsapp/read", ask, undefined, { [WHATSAPP_VIEW_HEADER]: "2" })),
    );
    if (!current.ok) throw new Error("refused");
    expect(current.messages.map((m) => [m.kind, m.text])).toEqual([
      ["audio", ""],
      ["sticker", ""],
      ["other", ""],
    ]);
    expect(current.status).toEqual({
      historyDays: 14,
      history: "idle",
      oldestAt: expect.any(String),
      contactNames: false,
    });
    // The oldest message the agent may read, never one of a chat it may not read.
    const { rows } = await s.su.query(
      `select min(m.sent_at) as at from app.messaging_personal_messages m join app.messaging_personal_chats c on c.id = m.chat_id
        where m.link_id = $1 and c.allowed and m.revoked_at is null and m.expires_at > now()`,
      [link],
    );
    expect(current.status?.oldestAt).toBe(new Date(rows[0].at).toISOString());
    await s.su.query("update app.messaging_personal_chats set name_source = 'contact' where id = $1", [
      voice,
    ]);
    const named = WhatsAppReadResponse.parse(
      await ok(s.cell("/whatsapp/read", ask, undefined, { [WHATSAPP_VIEW_HEADER]: "2" })),
    );
    expect(named.ok && named.status?.contactNames).toBe(true);
    // A plugin from before ADR-0190 sends no header: the four kinds it knows and no status, so it still parses.
    const older = await ok(readOf(event, { action: "read", chatRef: voice }));
    expect(older).not.toHaveProperty("status");
    expect(
      (older as { messages: { kind: string; text: string }[] }).messages.map((m) => [m.kind, m.text]),
    ).toEqual([
      ["file", ""],
      ["file", ""],
      ["file", ""],
    ]);
    await s.done(event);
    // The later cases count messages and chats: this one leaves none behind.
    await s.su.query("delete from app.messaging_personal_messages where chat_id = $1", [voice]);
    await s.su.query("delete from app.messaging_personal_chats where id = $1", [voice]);
  });

  it("cuts a long answer to whole messages under 32 KiB, and refuses a chat that is not allowed", async () => {
    const big = await seedChat("Big", true);
    for (let i = 0; i < 20; i++)
      await seedMessage(big, `${"x".repeat(3_000)} ${i}`, Date.now() - 120_000 + i);
    const { event } = await s.open("Read the big chat");
    const answer = await read(event, { action: "read", chatRef: big, limit: 50 });
    if (!answer.ok) throw new Error("refused");
    expect(answer.more).toBe(true);
    expect(answer.messages.length).toBeGreaterThan(0);
    expect(answer.messages.length).toBeLessThan(20);
    expect(answer.bytes).toBeLessThanOrEqual(WHATSAPP_LIMITS.answerBytes);
    expect(Buffer.byteLength(JSON.stringify(answer))).toBeLessThanOrEqual(WHATSAPP_LIMITS.answerBytes);
    for (const m of answer.messages) expect(m.text.startsWith("x".repeat(3_000))).toBe(true);

    expect(await read(event, { action: "read", chatRef: chats.Private })).toMatchObject({
      ok: false,
      code: "chat_not_allowed",
    });
    expect(await read(event, { action: "search", query: "secret", chatRef: chats.Private })).toMatchObject({
      ok: false,
      code: "chat_not_allowed",
    });
    // The owner's own `new`: the newest incoming messages of the allowed chats, no follow-up cursor moved.
    const recent = await read(event, { action: "new" });
    if (!recent.ok) throw new Error(recent.code);
    expect(recent.messages.length).toBeGreaterThan(0);
    expect(recent.messages.every((m) => !m.fromMe)).toBe(true);
    expect(recent.messages.map((m) => m.text)).not.toContain("canary-wa-hidden secret");
    const at = recent.messages.map((m) => Date.parse(m.at));
    expect(at).toEqual([...at].sort((a, b) => b - a));
    await s.done(event);
  });

  it("asks for a sync window when the link is stale, and still answers from what is stored", async () => {
    await markSynced(5 * 60_000);
    const before = (await syncJobs()).length;
    const { event } = await s.open("Anything new?");
    const answer = await read(event, { action: "read", chatRef: chats.Ana });
    expect(answer.ok).toBe(true);
    expect((await syncJobs()).length).toBe(before + 1);
    await markSynced(0);
    await read(event, { action: "read", chatRef: chats.Ana });
    expect((await syncJobs()).length).toBe(before + 1);
    await s.done(event);
  });
});

describe("follow-up runs", () => {
  it("returns new incoming messages since the cursors once, and only newer ones in the next run", async () => {
    const auto = await followUp();
    const created = new Date(auto.created_at).getTime();
    await seedMessage(chats.Ana, "canary-new-1", created + 1_000);
    await seedMessage(chats.Equipo, "canary-new-2", created + 2_000);
    await seedMessage(chats.Private, "canary-new-hidden", created + 3_000);
    await seedMessage(chats.Ana, "canary-new-mine", created + 4_000, true);

    const run = await storedTurn("automation", auto.id, [BUILTIN_TOOLS.whatsappRead]);
    const first = await read(run, { action: "new" });
    if (!first.ok) throw new Error("refused");
    expect(first.messages.map((m) => m.text)).toEqual(["canary-new-1", "canary-new-2"]);
    expect(await read(run, { action: "new" })).toMatchObject({ ok: true, messages: [] });
    expect(await read(run, { action: "chats", scope: "names" })).toMatchObject({
      ok: false,
      code: "not_owner_turn",
    });
    expect((await read(run, { action: "chats", scope: "allowed" })).ok).toBe(false);

    await seedMessage(chats.Ana, "canary-new-3", Date.now());
    const next = await storedTurn("automation", auto.id, [BUILTIN_TOOLS.whatsappRead]);
    const second = await read(next, { action: "new" });
    if (!second.ok) throw new Error("refused");
    expect(second.messages.map((m) => m.text)).toEqual(["canary-new-3"]);
    expect(await tainted(next)).toBe(true);
  });

  it("refuses `new` in a run of an automation that is not a personal WhatsApp follow-up of the owner", async () => {
    const other = (
      await s.su.query(
        `insert into app.automations (organization_id, name, agent_id, run_as_user_id, created_by, trigger_kind, schedule_cron,
           time_zone, target_kind, next_run_at)
         values ($1, 'Digest', $2, $3, $3, 'schedule', '0 9 * * *', 'UTC', 'dm', now()) returning id`,
        [s.orgA, s.botId, s.samId],
      )
    ).rows[0].id as string;
    const run = await storedTurn("automation", other, [BUILTIN_TOOLS.whatsappRead]);
    expect(await read(run, { action: "new" })).toMatchObject({ ok: false, code: "not_owner_turn" });
  });
});

describe("refusals", () => {
  it("refuses a turn that was not offered the read tool, like context read", async () => {
    const message = await ok(
      s.sam.request("POST", `${s.path(s.samDm)}/messages`, { body: "hi scout" }) as Promise<Res>,
    );
    const event = await s.mention(String(message.id));
    expect(event.turn?.tools).not.toContain(BUILTIN_TOOLS.whatsappRead);
    expect(await read(event, { action: "chats", scope: "allowed" })).toMatchObject({
      ok: false,
      code: "not_owner_turn",
    });
    expect(await tainted(event)).toBe(false);
    await s.done(event);
  });

  it("refuses a read once the turn is done", async () => {
    const { event } = await s.open("Read after done");
    await s.done(event);
    expect((await readOf(event, { action: "read", chatRef: chats.Ana })).status).toBe(404);
    expect(await audits(event)).toHaveLength(0);
  });

  it("audits an unknown turn with ids only, never the call's query", async () => {
    const eventId = randomUUID();
    const res = await s.cell("/whatsapp/read", {
      eventId,
      agentId: s.botId,
      action: "search",
      query: "canary-audit-query",
    });
    expect(res.status).toBe(404);
    const rows = (
      await s.su.query(
        "select metadata from app.audit_events where action = 'bot.tool_call' and metadata->>'eventId' = $1",
        [eventId],
      )
    ).rows.map((r) => r.metadata as Record<string, unknown>);
    expect(rows.length).toBeGreaterThan(0);
    for (const m of rows) expect(Object.keys(m).sort()).toEqual(["agentId", "eventId", "reason", "tool"]);
    expect(JSON.stringify(rows)).not.toContain("canary-audit-query");

    // A real turn with a stopped row reaches the locking select: its audit carries ids only too.
    const { event } = await s.open("Stopped turn");
    await s.su.query("update app.agent_turns set stopped_at = now() where event_id = $1", [event.eventId]);
    expect((await readOf(event, { action: "search", query: "canary-audit-query-2" })).status).toBe(404);
    const locked = (
      await s.su.query(
        "select metadata from app.audit_events where action = 'bot.tool_call' and metadata->>'eventId' = $1",
        [event.eventId],
      )
    ).rows.map((r) => r.metadata as Record<string, unknown>);
    expect(locked.length).toBeGreaterThan(0);
    for (const m of locked) expect(Object.keys(m).sort()).toEqual(["agentId", "eventId", "reason", "tool"]);
    expect(JSON.stringify(locked)).not.toContain("canary-audit-query");
  });

  it("reads nothing with another organization's cell token, and nothing of the owner in another member's turn", async () => {
    const { event } = await s.open("Check my chats");
    expect(
      (await s.otherCell("/whatsapp/read", { eventId: event.eventId, agentId: s.botId, action: "new" }))
        .status,
    ).toBe(404);
    expect(
      (
        await readOf(
          { ...event, agent: { ...event.agent, id: s.scoutId } },
          { action: "chats", scope: "allowed" },
        )
      ).status,
    ).toBe(404);
    await s.done(event);

    const personal = await ok(s.alex.request("POST", "/api/v1/agents/personal", {}) as Promise<Res>);
    const message = await ok(
      s.alex.request("POST", `${s.path(String(personal.dmId))}/messages`, {
        body: "my chats?",
      }) as Promise<Res>,
    );
    const theirs = await s.mention(String(message.id));
    const answer = await ok(readOf(theirs, { action: "read", chatRef: chats.Ana }));
    expect(answer).toMatchObject({ ok: false });
    expect(JSON.stringify(answer)).not.toContain("canary");
    await s.done(theirs);
  });
});

// ---------------------------------------------------------------- drafts and the whatsapp card (Task 3)

const draftOf = (event: AgentMentionEvent, body: Record<string, unknown>) =>
  s.cell("/whatsapp/draft", { eventId: event.eventId, agentId: event.agent.id, ...body });
async function draft(event: AgentMentionEvent, body: Record<string, unknown>) {
  return WhatsAppDraftResponse.parse(await ok(draftOf(event, body)));
}
async function cardRows(conversationId: string) {
  return (
    await s.su.query(
      "select message_id, fields, status, platform_owned from app.message_cards where conversation_id = $1 and kind = 'whatsapp'",
      [conversationId],
    )
  ).rows as Array<{ message_id: string; fields: unknown; status: string; platform_owned: boolean }>;
}
async function cardView(client: BotChatStack["sam"], conversationId: string, messageId: string) {
  const page = await ok(client.request("GET", `${s.path(conversationId)}/messages`) as Promise<Res>);
  const message = (page.messages as Array<{ id: string; card?: { whatsapp?: unknown; kind?: string } }>).find(
    (m) => m.id === messageId,
  );
  return message?.card ?? null;
}
const ADDRESS = /\d{7,}|@(s\.whatsapp\.net|lid|g\.us)|data:image|qr/i;
/** Serialized rows with their uuids taken out (a uuid may hold a long digit run). */
const withoutIds = (v: unknown) =>
  JSON.stringify(v).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<id>");

describe("the whatsapp card and drafts", () => {
  let alexDm = "";
  it("offers the link once per chat to a member without a link, readable only by that member", async () => {
    const personal = await ok(s.alex.request("POST", "/api/v1/agents/personal", {}) as Promise<Res>);
    alexDm = String(personal.dmId);
    const message = await ok(
      s.alex.request("POST", `${s.path(alexDm)}/messages`, { body: "Connect my WhatsApp" }) as Promise<Res>,
    );
    const event = await s.mention(String(message.id));
    expect(event.turn?.tools).toContain(BUILTIN_TOOLS.whatsappDraft);
    const posted = await draft(event, { action: "offer_link" });
    expect(posted).toMatchObject({ ok: true, status: "card_posted" });
    if (!posted.ok || posted.status !== "card_posted") throw new Error("not posted");
    expect(await draft(event, { action: "offer_link" })).toMatchObject({ messageId: posted.messageId });
    const rows = await cardRows(alexDm);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ message_id: posted.messageId, platform_owned: true, status: "pending" });
    expect(withoutIds(rows)).not.toMatch(ADDRESS);
    expect(await cardView(s.alex, alexDm, posted.messageId)).toMatchObject({
      kind: "whatsapp",
      whatsapp: { state: "offer" },
    });
    for (const other of [s.sam, s.victor])
      expect((await other.request("GET", `${s.path(alexDm)}/messages`)).status).toBe(404);
    const summary = (await s.su.query("select body from app.messages where id = $1", [posted.messageId]))
      .rows[0];
    expect(["Connect WhatsApp", "Conectar WhatsApp"]).toContain(summary?.body);
    const audit = (
      await s.su.query(
        "select metadata from app.audit_events where action = 'messaging.personal_card_posted' and resource_id = $1",
        [posted.messageId],
      )
    ).rows;
    expect(audit).toHaveLength(1);
    expect(withoutIds(audit)).not.toMatch(ADDRESS);

    // "Ahora no": only the member declines, through the card's decision route.
    const path = `/api/v1/cards/${posted.messageId}/whatsapp`;
    expect((await s.sam.request("POST", path, { action: "decline" })).status).toBe(404);
    const declined = await s.alex.request("POST", path, { action: "decline" });
    expect(declined.status).toBe(200);
    expect(await cardView(s.alex, alexDm, posted.messageId)).toMatchObject({
      status: "cancelled",
      whatsapp: { state: "declined" },
    });
    expect((await s.alex.request("POST", path, { action: "decline" })).status).toBe(409);
    expect(withoutIds(await cardRows(alexDm))).not.toMatch(ADDRESS);
    await s.done(event);
  });

  it("answers already_linked to a link offer from a member whose WhatsApp works", async () => {
    const { event } = await s.open("Connect WhatsApp please");
    expect(await draft(event, { action: "offer_link" })).toMatchObject({ ok: false, code: "already_linked" });
    expect(await cardRows(event.conversation.id)).toHaveLength(0);
    await s.done(event);
  });

  it("stores proposed work chats as suggestions on one card, refusing chats that are not the owner's", async () => {
    const { event } = await s.open("Which of my chats are work?");
    const proposed = await draft(event, { action: "propose_chats", chatRefs: [chats.Equipo, chats.Private] });
    expect(proposed).toMatchObject({ ok: true, status: "card_posted" });
    if (!proposed.ok || proposed.status !== "card_posted") throw new Error("not posted");
    const suggested = (
      await s.su.query("select suggested from app.messaging_personal where link_id = $1", [link])
    ).rows[0]?.suggested as string[];
    expect([...suggested].sort()).toEqual([chats.Equipo, chats.Private].sort());
    const view = await cardView(s.sam, event.conversation.id, proposed.messageId);
    expect(view).toMatchObject({ whatsapp: { state: "choosing" } });
    expect([...((view?.whatsapp as { suggested?: string[] } | undefined)?.suggested ?? [])].sort()).toEqual(
      [chats.Equipo, chats.Private].sort(),
    );
    // Nothing is allowed until the member saves (plan 15).
    const allowed = await s.su.query("select allowed from app.messaging_personal_chats where id = $1", [
      chats.Private,
    ]);
    expect(allowed.rows[0]?.allowed).toBe(false);

    const again = await draft(event, { action: "propose_chats", chatRefs: [chats.Ana] });
    expect(again).toMatchObject({ ok: true, messageId: proposed.messageId });
    expect(await cardRows(event.conversation.id)).toHaveLength(1);

    const foreign = (
      await s.su.query(
        `insert into app.messaging_links(organization_id,created_by,owner_user_id,provider,mode,label,retention_days,retention_by,
          retention_revision,retention_at,risk_by,risk_at,status)
         values ($1,$2,$2,'whatsapp','personal','WhatsApp',14,$2,1,now(),$2,now(),'connected') returning id`,
        [s.orgA, s.alexId],
      )
    ).rows[0].id as string;
    const theirChat = (
      await s.su.query(
        `insert into app.messaging_personal_chats(organization_id,link_id,owner_user_id,handle,is_group,name,allowed,allowed_at)
         values ($1,$2,$3,$4,false,'Theirs',true,now()) returning id`,
        [s.orgA, foreign, s.alexId, randomBytes(32).toString("hex")],
      )
    ).rows[0].id as string;
    expect(await draft(event, { action: "propose_chats", chatRefs: [chats.Ana, theirChat] })).toMatchObject({
      ok: false,
      code: "chat_not_allowed",
    });
    expect(await draft(event, { action: "propose_chats", chatRefs: [randomUUID()] })).toMatchObject({
      ok: false,
      code: "chat_not_allowed",
    });
    await s.done(event);
  });

  it("leaves one card that would turn sending on for a reply drafted after a read while sending is off", async () => {
    const { event } = await s.open("Draft an answer to Ana");
    const before = (
      await s.su.query("select count(*)::int n from app.message_cards where conversation_id = $1", [
        event.conversation.id,
      ])
    ).rows[0]?.n;
    const seen = await read(event, { action: "read", chatRef: chats.Ana });
    if (!seen.ok || !seen.messages?.[0]) throw new Error("nothing read");
    expect(await tainted(event)).toBe(true);
    const reply = await draft(event, {
      action: "reply",
      chatRef: chats.Ana,
      text: "Sure, see you at one.",
      replyTo: seen.messages[0].messageRef,
    });
    // ADR-0189: the draft is kept on a card that turns sending on and sends it, with the risk sentence; nothing is sent
    // and the setting stays off until the owner decides. A reply is a new message in that chat, and says so.
    expect(reply).toMatchObject({ ok: true, status: "card_posted" });
    if (!reply.ok || reply.status !== "card_posted") throw new Error("not posted");
    expect(reply.sentence).toContain("unofficial WhatsApp Web connection");
    expect(reply.sentence).toContain("not a quoted reply");
    const after = (
      await s.su.query("select count(*)::int n from app.message_cards where conversation_id = $1", [
        event.conversation.id,
      ])
    ).rows[0]?.n;
    expect(after).toBe(before + 1);
    const approvals = await s.su.query(
      `select r.status, d.enable_send, d.state from app.approval_requests r
         join app.messaging_personal_drafts d on d.id = r.resource_id
        where r.organization_id = $1 and r.kind = 'whatsapp.send' and d.event_id = $2`,
      [s.orgA, event.eventId],
    );
    expect(approvals.rows).toEqual([{ status: "pending", enable_send: true, state: "pending" }]);
    const setting = await s.su.query(
      "select allow_send from app.messaging_personal where owner_user_id = $1",
      [s.samId],
    );
    expect(setting.rows[0]?.allow_send).toBe(false);
    const claim = await s.su.query(
      "select decision from app.agent_tool_calls where event_id = $1 and tool = $2",
      [event.eventId, BUILTIN_TOOLS.whatsappDraft],
    );
    expect(claim.rows.map((r) => r.decision)).toEqual(["allowed"]);
    expect(await draft(event, { action: "reply", chatRef: chats.Private, text: "no" })).toMatchObject({
      ok: false,
      code: "chat_not_allowed",
    });
    await s.done(event);
  });

  it("refuses an agent posting a whatsapp card through the generic card route (platform-owned)", async () => {
    const { event } = await s.open("Post a card");
    const res = await s.cell("/cards", {
      agentId: event.agent.id,
      conversationId: event.conversation.id,
      threadRootId: null,
      idempotencyKey: `card-${randomUUID()}`,
      eventId: event.eventId,
      card: {
        kind: "whatsapp",
        title: "Connect WhatsApp",
        fields: [],
        status: "pending",
        actions: [],
        summary: "Connect WhatsApp",
      },
    });
    expect(res.status).toBe(400);
    expect(await cardRows(event.conversation.id)).toHaveLength(0);
    await s.done(event);
  });
});
