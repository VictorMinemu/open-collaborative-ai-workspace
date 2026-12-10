import { randomUUID } from "node:crypto";
import { AgentChannelEventTypes, automationItemSentence } from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";

/**
 * 07.24-46 (AGS2-05; D-06, D-17, D-34): a personal agent's "N days before a date" run works on each due card in a NEW
 * agent chat with its owner. The board is only the source: the server reads the due cards as the owner, after the
 * readability re-check, and composes each into the owner's new chat (title = the card, origin = the automation, open
 * key per card × date, tainted); one tainted `automation_item` turn runs there (`dm` delivery). Nothing lands in the
 * board and the bot never joins it. A lost read access skips the run and tells the owner once. Real PostgreSQL + Redis +
 * pg-boss through the real `automation.fire` and `automation.item` workers. Organization A: Víctor Ruiz (admin) owns the
 * "Inspection file" template and the private boards made from it; Sam Lee (standard) reads them and owns the personal
 * agents Nova and Sage; Alex Kim (standard) owns Pip; the team bot Atlas is a member where a test says so. Organization
 * B: Eve (admin) with her own template, board and personal agent Quill.
 */

let s: SandboxStack;
let atlasId: string;
let novaId: string;
let templateId: string;

const ZONE = "Europe/Madrid";
const WJ = "⁠";
const core = () => s.stack.built.core;
const drainFires = () => core().jobs.drain("automation.fire");
const drainItems = () => core().jobs.drain("automation.item");

/** The local day (`YYYY-MM-DD`) `days` after `at`'s day in `zone`. */
function localDay(at: Date, days = 0, zone = ZONE): string {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" })
      .formatToParts(at)
      .map((x) => [x.type, x.value]),
  );
  const d = new Date(`${p.year}-${p.month}-${p.day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const q = async (text: string, values: unknown[] = []) => (await s.su.query(text, values)).rows as Json[];
const count = async (text: string, values: unknown[]) => Number((await q(text, values))[0]?.n ?? 0);

/** A template "Inspection file" in the caller's organization (date field `inspection`). */
async function newTemplate(as = s.victor): Promise<string> {
  return (
    await ok(
      as.request("POST", "/api/v1/record-templates", {
        unitId: null,
        name: "Inspection file",
        fields: [
          { key: "inspection", label: "Inspection", type: "date" },
          { key: "site", label: "Site", type: "text" },
          { key: "notes", label: "Notes", type: "text" },
        ],
        columns: [
          { name: "To schedule", category: "backlog" },
          { name: "Scheduled", category: "started" },
          { name: "Done", category: "done" },
          { name: "Dropped", category: "cancelled" },
        ],
      }) as Promise<Res>,
    )
  ).id as string;
}

/** A private board from the template, made by Víctor and read by Sam (Atlas a member only when asked). */
async function newBoard(name: string, opts: { atlas?: boolean } = {}): Promise<string> {
  const id = (
    await ok(
      s.victor.request("POST", "/api/v1/channels", {
        name,
        layout: "board",
        visibility: "private",
        templateId,
      }) as Promise<Res>,
    )
  ).id as string;
  const members: Json[] = [{ kind: "user", id: s.samId }];
  if (opts.atlas) members.push({ kind: "agent", id: atlasId });
  for (const member of members) {
    await ok(s.victor.request("POST", `/api/v1/channels/${id}/members`, member) as Promise<Res>);
  }
  return id;
}

/** A card on `boardId` with its inspection `date`, filed by `as` (Sam by default). */
async function card(
  boardId: string,
  title: string,
  date: string,
  as = s.sam,
  site = "Calle Mayor 3",
): Promise<string> {
  return (
    await ok(
      as.request("POST", `/api/v1/boards/${boardId}/cards`, {
        clientMessageId: randomUUID(),
        title,
        description: `${title}: check the fire extinguishers.`,
        fields: { inspection: date, site, notes: "Call @alex first" },
      }) as Promise<Res>,
    )
  ).messageId as string;
}

/** An "N days before a date" agent turn on `boardId` for `agentId` (Nova by default), 08:00 Madrid, 5 days before. */
const boardDate = (boardId: string, agentId = novaId): Json => ({
  name: "Inspections soon",
  agentId,
  instructions: "Prepare the inspection: confirm the visit and list what to bring.",
  trigger: {
    kind: "schedule",
    schedule: { kind: "board_date", fieldKey: "inspection", offsetDays: 5, time: "08:00", timeZone: ZONE },
  },
  target: { kind: "board", conversationId: boardId },
  maxRunsPerDay: 5,
});

async function create(body: Json, as = s.sam): Promise<Json> {
  return (await ok(as.request("POST", "/api/v1/automations", body) as Promise<Res>, 201)).automation as Json;
}

const itemsOf = (automationId: string) =>
  q("select * from app.automation_conversations where automation_id = $1 order by created_at, id", [
    automationId,
  ]);
const chatsOf = (automationId: string) =>
  q(
    "select * from app.agent_chats where origin_kind = 'automation' and origin_ref = $1 order by created_at",
    [automationId],
  );
const chatMessages = (conversationId: string) =>
  q("select * from app.messages where conversation_id = $1 order by seq", [conversationId]);
const boardMessages = (boardId: string) =>
  count("select count(*)::int as n from app.messages where conversation_id = $1", [boardId]);
const boardCards = (boardId: string) =>
  count("select count(*)::int as n from app.board_cards where conversation_id = $1", [boardId]);
const agentMember = (conversationId: string, agentId: string) =>
  count(
    "select count(*)::int as n from app.conversation_members where conversation_id = $1 and member_kind = 'agent' and member_id = $2",
    [conversationId, agentId],
  );
const runOf = async (runId: string) =>
  (await q("select * from app.automation_runs where id = $1", [runId]))[0] as Json;
/** The `agent.automation_item.v1` events of one item on `orgId`'s cell stream. */
const itemEvents = async (itemId: string, orgId = s.orgA) =>
  (
    await q(
      "select payload from app.stream_events where stream_id = $1 and type = $2 and payload->'automationItem'->>'itemId' = $3 order by seq",
      [`cell:${orgId}`, AgentChannelEventTypes.automationItem, itemId],
    )
  ).map((r) => r.payload as Json);
/** The person's `automation.run_failed` notices about one run. */
const runFailedNotices = (userId: string, runId: string) =>
  q(
    "select * from app.notices where user_id = $1 and kind = 'automation.run_failed' and source_ref_id = $2",
    [userId, runId],
  );

/** A run of `automationId` scheduled for `at`, queued and fired through the real `automation.fire` worker. */
async function fireAt(automationId: string, at: Date, orgId = s.orgA): Promise<string> {
  const [run] = await q(
    `insert into app.automation_runs (organization_id, automation_id, trigger, scheduled_for, status)
     values ($1, $2, 'schedule', $3, 'queued') returning id`,
    [orgId, automationId, at.toISOString()],
  );
  const runId = run!.id as string;
  await refire(runId, orgId);
  return runId;
}

/** The `automation.fire` job of `runId` sent again and drained (a retried job). */
async function refire(runId: string, orgId = s.orgA): Promise<void> {
  await core().db.withTenant({ organizationId: orgId }, (tx) =>
    core().jobs.sendInTx(tx, "automation.fire", { organizationId: orgId, runId }),
  );
  expect(await drainFires()).toBe(1);
}

beforeAll(async () => {
  s = await startSandboxStack();
  for (const org of [s.orgA, s.orgB]) {
    await s.su.query(
      `insert into app.bot_policies (organization_id, max_automations_per_user) values ($1, 1000)
       on conflict (organization_id) do update set max_automations_per_user = 1000`,
      [org],
    );
  }
  atlasId = (await s.newBot("Atlas")).id;
  novaId = (await ok(s.sam.request("POST", "/api/v1/agents/personal", { name: "Nova" }) as Promise<Res>))
    .agent.id as string;
  templateId = await newTemplate();
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

// ---------------------------------------------------------------- Task 1: the tracer

describe("Nova works on each due card in a new chat with Sam, never in the board (D-34)", () => {
  it("a personal bot's board_date agent run opens one agent chat per due card for the owner, none in the board", async () => {
    const board = await newBoard("inspections-nova");
    const a = await create(boardDate(board));
    expect(await agentMember(board, novaId)).toBe(0);
    const now = new Date();
    const due = localDay(now, 5);
    const cardA = await card(board, "Boiler room", due);
    const cardB = await card(board, "Roof access", due);
    await card(board, "Old warehouse", localDay(now, 6));
    const messagesBefore = await boardMessages(board);
    const cardsBefore = await boardCards(board);
    await drainItems();

    const runId = await fireAt(a.id, now);
    expect(await runOf(runId)).toMatchObject({ status: "answered", reason: null });

    // Two new chats of Sam with Nova, one per due card (none for C), opened by the automation.
    const chats = await chatsOf(a.id);
    expect(chats).toHaveLength(2);
    const byKey = new Map(chats.map((c) => [c.open_key as string, c]));
    const roots = new Map<string, string>();
    for (const [cardId, title] of [
      [cardA, "Boiler room"],
      [cardB, "Roof access"],
    ] as const) {
      const chat = byKey.get(`board:${a.id}:${cardId}:${due}`);
      expect(chat, `${title}'s chat`).toMatchObject({
        organization_id: s.orgA,
        agent_id: novaId,
        owner_user_id: s.samId,
        origin_kind: "automation",
        origin_ref: a.id,
        title,
        title_source: "agent",
        emoji: "calendar",
        tainted: true,
      });
      // The first (and only) message: the card as the server composed it, by Nova for Sam, mentions defused.
      const msgs = await chatMessages(chat!.conversation_id as string);
      expect(msgs).toHaveLength(1);
      const m = msgs[0]!;
      expect(m).toMatchObject({
        author_kind: "agent",
        author_id: novaId,
        origin_kind: "automation",
        origin_ref: a.id,
        thread_id: null,
        mentions: [],
      });
      const body = m.body as string;
      expect(body.split("\n")[0]).toBe(`**${title}**`);
      expect(body).toContain(`Inspection: ${due}`);
      expect(body).toContain("Site: Calle Mayor 3");
      expect(body).toContain(`Notes: Call ${WJ}@alex first`);
      expect(body).not.toContain("check the fire extinguishers");
      const [mc] = await q("select * from app.message_cards where message_id = $1", [m.id]);
      expect(mc).toMatchObject({ kind: "automation", title, platform_owned: true, agent_id: novaId });
      expect(mc!.fields).toEqual([
        { label: "Inspection", value: due },
        { label: "Site", value: "Calle Mayor 3" },
        { label: "Notes", value: `Call ${WJ}@alex first` },
      ]);
      roots.set(chat!.conversation_id as string, m.id as string);
    }
    // The defused @alex reached nobody.
    expect(
      await count(
        "select count(*)::int as n from app.notifications where user_id = $1 and conversation_id = any($2::uuid[])",
        [s.alexId, [...roots.keys()]],
      ),
    ).toBe(0);

    // One keyed row per card: the chat, rooted on its first message, queued.
    const items = await itemsOf(a.id);
    expect(items).toHaveLength(2);
    for (const i of items) {
      expect(roots.get(i.conversation_id as string)).toBeDefined();
      expect(i).toMatchObject({
        run_id: runId,
        root_message_id: roots.get(i.conversation_id as string),
        status: "queued",
      });
    }
    // Nothing in the board: no message, no thread reply, no card; Nova is still not a member.
    expect(await boardMessages(board)).toBe(messagesBefore);
    expect(await boardCards(board)).toBe(cardsBefore);
    expect(await agentMember(board, novaId)).toBe(0);

    // One tainted automation_item turn per card, in its chat.
    expect(await drainItems()).toBe(2);
    for (const i of items) {
      const [ev, ...more] = await itemEvents(i.id as string);
      expect(more).toEqual([]);
      expect(ev!.conversation).toMatchObject({ id: i.conversation_id, kind: "agent_chat" });
      expect(ev!.message).toMatchObject({
        id: i.root_message_id,
        text: automationItemSentence("Inspections soon"),
        author: { kind: "user", id: s.samId },
      });
      const chat = chats.find((c) => c.conversation_id === i.conversation_id)!;
      expect(ev!.automationItem.item.title).toBe(chat.title);
      expect(ev!.automationItem.item.text).toContain(`Inspection: ${due}`);
      const [turn] = await q("select * from app.agent_turns where event_id = $1", [ev!.eventId]);
      expect(turn).toMatchObject({
        origin_kind: "automation_item",
        origin_ref: a.id,
        user_id: s.samId,
        agent_id: novaId,
        conversation_id: i.conversation_id,
        message_id: i.root_message_id,
        tainted: true,
      });
    }
    for (const i of await itemsOf(a.id)) expect(i.status).toBe("delivered");
    expect(await boardMessages(board)).toBe(messagesBefore);
    expect(await agentMember(board, novaId)).toBe(0);

    // Audits carry ids only: never a card's title or date.
    const audits = await q(
      "select metadata from app.audit_events where metadata->>'automationId' = $1 and action like 'automation.%'",
      [a.id],
    );
    expect(JSON.stringify(audits)).not.toContain("Boiler room");
    expect(JSON.stringify(audits)).not.toContain(due);
  });

  it("a re-run that day opens none", async () => {
    const board = await newBoard("inspections-nova-rerun");
    const a = await create(boardDate(board));
    const now = new Date();
    await card(board, "Boiler room", localDay(now, 5));
    const runId = await fireAt(a.id, now);
    expect(await runOf(runId)).toMatchObject({ status: "answered" });
    expect(await chatsOf(a.id)).toHaveLength(1);
    expect(await itemsOf(a.id)).toHaveLength(1);
    expect(await drainItems()).toBe(1);
    const chat = (await chatsOf(a.id))[0]!;
    const messages = (await chatMessages(chat.conversation_id as string)).length;

    // The same run fired again (a retried job after its row went back to queued): no chat, no message, no row, no job.
    await s.su.query("update app.automation_runs set status = 'queued', answered_at = null where id = $1", [
      runId,
    ]);
    await refire(runId);
    expect(await chatsOf(a.id)).toHaveLength(1);
    expect(await itemsOf(a.id)).toHaveLength(1);
    expect(await drainItems()).toBe(0);
    // A second run that same day finds the same keys: nothing new either.
    await fireAt(a.id, new Date(now.getTime() + 60_000));
    expect(await chatsOf(a.id)).toHaveLength(1);
    expect(await itemsOf(a.id)).toHaveLength(1);
    expect(await drainItems()).toBe(0);
    expect((await chatMessages(chat.conversation_id as string)).length).toBe(messages);
  });
});

// ---------------------------------------------------------------- Task 2: lost access, guarded delivery, tenants

describe("a lost access skips the run and tells the owner; delivery stays inside the owner's own chats (D-06, D-34)", () => {
  it("an owner who lost read access gets the run skipped plus an automation notice", async () => {
    const board = await newBoard("inspections-nova-lost");
    const a = await create(boardDate(board));
    const now = new Date();
    await card(board, "Boiler room", localDay(now, 5));
    await s.su.query(
      "delete from app.conversation_members where conversation_id = $1 and member_kind = 'user' and member_id = $2",
      [board, s.samId],
    );
    const runId = await fireAt(a.id, now);
    expect(await runOf(runId)).toMatchObject({ status: "skipped", reason: "board_not_readable" });
    expect(await chatsOf(a.id)).toEqual([]);
    expect(await itemsOf(a.id)).toEqual([]);
    expect(await drainItems()).toBe(0);
    const notices = await runFailedNotices(s.samId, runId);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      organization_id: s.orgA,
      agent_id: novaId,
      dedupe_key: `run:${runId}:failed`,
      link_kind: "scheduled",
      link_ref_id: a.id,
      source_ref_type: "automation_run",
    });

    // Settling the same run again writes no second notice.
    await s.su.query("update app.automation_runs set status = 'queued', reason = null where id = $1", [
      runId,
    ]);
    await refire(runId);
    expect(await runOf(runId)).toMatchObject({ status: "skipped", reason: "board_not_readable" });
    expect(await runFailedNotices(s.samId, runId)).toHaveLength(1);
  });

  it("a team bot's board_date run whose creator lost access writes the same notice for its creator", async () => {
    const board = await newBoard("inspections-atlas-lost", { atlas: true });
    const a = await create(boardDate(board, atlasId));
    const now = new Date();
    await card(board, "Boiler room", localDay(now, 5));
    await s.su.query(
      "delete from app.conversation_members where conversation_id = $1 and member_kind = 'user' and member_id = $2",
      [board, s.samId],
    );
    const runId = await fireAt(a.id, now);
    expect(await runOf(runId)).toMatchObject({ status: "skipped", reason: "board_not_readable" });
    expect(await itemsOf(a.id)).toEqual([]);
    const notices = await runFailedNotices(s.samId, runId);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      agent_id: atlasId,
      dedupe_key: `run:${runId}:failed`,
      link_kind: "automation",
      link_ref_id: a.id,
    });
  });

  it("delivery stays in the owner's chats: another person's agent chat, or Sam's chat with another bot, is skipped target_not_postable", async () => {
    // Alex's chat with his own agent Pip, and Sam's chat with his second agent Sage.
    const pipId = (
      await ok(s.alex.request("POST", "/api/v1/agents/personal", { name: "Pip" }) as Promise<Res>)
    ).agent.id as string;
    const sageId = (
      await ok(s.sam.request("POST", "/api/v1/agents/personal", { name: "Sage" }) as Promise<Res>)
    ).agent.id as string;
    const chatWith = async (as: typeof s.sam, agentId: string) => {
      const r = await ok(
        as.request("POST", `/api/v1/agents/${agentId}/chats`, {
          clientMessageId: randomUUID(),
          body: "Hello",
        }) as Promise<Res>,
      );
      return { conversationId: r.chat.id as string, messageId: r.message.id as string };
    };
    const alexChat = await chatWith(s.alex, pipId);
    const sageChat = await chatWith(s.sam, sageId);

    const board = await newBoard("inspections-nova-guard");
    const a = await create(boardDate(board));
    const now = new Date();
    await card(board, "Boiler room", localDay(now, 5));
    await card(board, "Roof access", localDay(now, 5));
    await drainItems();
    await fireAt(a.id, now);
    const [first, second] = await itemsOf(a.id);
    expect(second).toBeDefined();
    // Superuser fixture: each item pointed at a chat that is not Nova's with Sam (its root that chat's message).
    await s.su.query(
      "update app.automation_conversations set conversation_id = $2, root_message_id = $3 where id = $1",
      [first!.id, alexChat.conversationId, alexChat.messageId],
    );
    await s.su.query(
      "update app.automation_conversations set conversation_id = $2, root_message_id = $3 where id = $1",
      [second!.id, sageChat.conversationId, sageChat.messageId],
    );
    expect(await drainItems()).toBe(2);
    for (const i of [first!, second!]) {
      expect((await itemsOf(a.id)).find((r) => r.id === i.id)).toMatchObject({
        status: "skipped",
        reason: "target_not_postable",
        agent_event_id: null,
      });
      expect(await itemEvents(i.id as string)).toEqual([]);
    }
    expect(
      await count(
        "select count(*)::int as n from app.agent_turns where origin_kind = 'automation_item' and origin_ref = $1",
        [a.id],
      ),
    ).toBe(0);
  });

  it("cross-tenant: deliverAutomationItem in org B with org A's item delivers nothing; Eve's personal run opens chats only in org B", async () => {
    const board = await newBoard("inspections-nova-tenant");
    const a = await create(boardDate(board));
    const now = new Date();
    await card(board, "Boiler room", localDay(now, 5));
    await drainItems();
    await fireAt(a.id, now);
    const [item] = await itemsOf(a.id);
    expect(item).toMatchObject({ status: "queued" });

    const { deliverAutomationItem } = await import("../agent-channel");
    const { itemEventId } = await import("./index");
    const { createPermissionService } = await import("../organization");
    const out = await core().db.withTenant({ organizationId: s.orgB, userId: s.eveId }, (tx) =>
      deliverAutomationItem(
        tx,
        { core: core(), perms: createPermissionService(core()) },
        { itemId: item!.id as string, eventId: itemEventId(item!.id as string) },
      ),
    );
    expect(out).toEqual({ delivered: false });
    expect((await itemsOf(a.id))[0]).toMatchObject({ status: "queued", agent_event_id: null });
    expect(await itemEvents(item!.id as string)).toEqual([]);
    expect(await itemEvents(item!.id as string, s.orgB)).toEqual([]);
    expect(await drainItems()).toBe(1);

    // Eve's own board, card and personal agent in org B: her run opens her chat in org B and reads no org A card.
    const evesTemplate = await newTemplate(s.eve);
    const evesBoard = (
      await ok(
        s.eve.request("POST", "/api/v1/channels", {
          name: "inspections-b",
          layout: "board",
          visibility: "private",
          templateId: evesTemplate,
        }) as Promise<Res>,
      )
    ).id as string;
    await card(evesBoard, "Harbour crane", localDay(now, 5), s.eve, "Muelle 1");
    const quillId = (
      await ok(s.eve.request("POST", "/api/v1/agents/personal", { name: "Quill" }) as Promise<Res>)
    ).agent.id as string;
    const b = await create(boardDate(evesBoard, quillId), s.eve);
    const runId = await fireAt(b.id, now, s.orgB);
    expect(await runOf(runId)).toMatchObject({ status: "answered" });
    const chats = await chatsOf(b.id);
    expect(chats).toHaveLength(1);
    expect(chats[0]).toMatchObject({
      organization_id: s.orgB,
      owner_user_id: s.eveId,
      agent_id: quillId,
      title: "Harbour crane",
    });
    const body = (await chatMessages(chats[0]!.conversation_id as string))[0]!.body as string;
    expect(body).toContain("Site: Muelle 1");
    expect(body).not.toContain("Boiler room");
    expect(
      await count(
        "select count(*)::int as n from app.agent_chats where agent_id = $1 and organization_id = $2",
        [quillId, s.orgA],
      ),
    ).toBe(0);
    const items = await itemsOf(b.id);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ organization_id: s.orgB, conversation_id: chats[0]!.conversation_id });
    expect(await drainItems()).toBe(1);
    expect(await itemEvents(items[0]!.id as string, s.orgB)).toHaveLength(1);
    expect(await itemEvents(items[0]!.id as string, s.orgA)).toEqual([]);
  });
});
