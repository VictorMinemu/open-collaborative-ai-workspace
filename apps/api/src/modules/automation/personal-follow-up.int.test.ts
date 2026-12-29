import { randomBytes } from "node:crypto";
import { CHAT_CONSENT_HEADER, FOLLOW_UP_NOT_WATCH } from "@ocw/contracts";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  type Json,
  ok,
  type Res,
  SANDBOX_CELL_TOKEN,
  type SandboxStack,
  startSandboxStack,
} from "../../testing-sandbox";
import { itemEventId } from "./fan-out";

/**
 * Phase 34 (D-04, PWA-08): WhatsApp follow-ups ("seguimientos") on the existing automations. The member's own personal
 * agent proposes one (`automation.create` with `source: personal_whatsapp`) in the member's own turn; the member
 * confirms it on the card; its runs check the member's allowed chats every 5 to 15 minutes, and a database pre-check
 * starts no turn while nothing is new or the source is unavailable. The rule is the member's own words: nothing here
 * names a person. Real PostgreSQL + Redis + pg-boss and the API's own routes; personal rows seeded as the superuser.
 */

let s: SandboxStack;
let personalId: string;
let personalName: string;
let victorDm: string;
let linkId: string;
let allowedChat: string;
let otherChat: string;
let delivered: { runId: string; eventId: string };
const core = () => s.stack.built.core;
const drain = () => core().jobs.drain("automation.fire", { max: 50 });
const hex = () => randomBytes(32).toString("hex");

const RULE =
  "When someone asks me for a feature, open a chat with research on how to build it and how others do it.";
const FOLLOW_UP = {
  name: "Feature requests",
  instructions: RULE,
  schedule: { cron: "*/10 * * * *", timeZone: "Europe/Madrid" },
  target: { kind: "dm" },
  source: "personal_whatsapp",
};

const propose = (eventId: string, agentId: string, extra: Json = {}) =>
  s.cell("/automations/propose", { eventId, agentId, ...FOLLOW_UP, ...extra });

const draftsOf = async (eventId: string) =>
  (await s.su.query("select * from app.automation_drafts where event_id = $1", [eventId])).rows as Json[];

async function seedLink(owner: string): Promise<string> {
  await s.su.query(
    `insert into app.messaging_org_settings(organization_id, personal_whatsapp) values ($1, true)
     on conflict (organization_id) do update set personal_whatsapp = true`,
    [s.orgA],
  );
  const { rows } = await s.su.query(
    `insert into app.messaging_links(organization_id,created_by,owner_user_id,provider,mode,label,retention_days,retention_by,
       retention_revision,retention_at,risk_by,risk_at,epoch,writer,lease_until,status,enabled,claimed,key_revision)
     values ($1,$2,$2,'whatsapp','personal','WhatsApp',14,$2,1,now(),$2,now(),1,uuidv7(),now()+interval '80 seconds',
       'syncing',false,false,1) returning id`,
    [s.orgA, owner],
  );
  const id = rows[0].id as string;
  await s.su.query(
    `insert into app.messaging_personal(organization_id,link_id,owner_user_id,scope,history_days,retention_days)
     values ($1,$2,$3,'chosen',14,14)`,
    [s.orgA, id, owner],
  );
  return id;
}

async function seedChat(allowed: boolean): Promise<string> {
  return (
    await s.su.query(
      `insert into app.messaging_personal_chats(organization_id,link_id,owner_user_id,handle,is_group,name,allowed,allowed_at,last_at)
       values ($1,$2,$3,$4,false,'Work',$5,case when $5 then now() end,now()) returning id`,
      [s.orgA, linkId, s.victorId, hex(), allowed],
    )
  ).rows[0].id as string;
}

/** One incoming message (`fromMe` false) in `chat`, sent now. */
async function seedMessage(chat: string, body = "Could you add an export to CSV?"): Promise<string> {
  return (
    await s.su.query(
      `insert into app.messaging_personal_messages(organization_id,link_id,chat_id,owner_user_id,provider_key,from_me,
         sender_name,kind,body,sent_at,source,expires_at)
       values ($1,$2,$3,$4,$5,false,null,'text',$6,now(),'live',now()+interval '14 days') returning id`,
      [s.orgA, linkId, chat, s.victorId, hex(), body],
    )
  ).rows[0].id as string;
}

const runNow = async (automationId: string) =>
  (await ok(s.victor.request("POST", `/api/v1/automations/${automationId}/run`) as Promise<Res>, 202))
    .runId as string;
const runRow = async (runId: string) =>
  (await s.su.query("select * from app.automation_runs where id = $1", [runId])).rows[0] as Json;
const turnCount = async () =>
  Number(
    (await s.su.query("select count(*)::int as n from app.agent_turns where agent_id = $1", [personalId]))
      .rows[0].n,
  );
const usageCount = async () =>
  Number((await s.su.query("select count(*)::int as n from app.agent_usage_daily")).rows[0].n);

beforeAll(async () => {
  s = await startSandboxStack();
  await s.su.query(
    `insert into app.bot_policies (organization_id, max_automations_per_user) values ($1, 1000)
     on conflict (organization_id) do update set max_automations_per_user = 1000`,
    [s.orgA],
  );
  const personal = await ok(s.victor.request("POST", "/api/v1/agents/personal", {}) as Promise<Res>);
  personalId = personal.agent.id as string;
  personalName = personal.agent.name as string;
  victorDm = personal.dmId as string;
  await s.su.query("update app.agents set status = 'ready' where id = $1", [personalId]);
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

afterEach(async () => {
  await s.su.query("delete from app.agent_usage_daily");
});

describe("a follow-up is proposed by the member's own personal agent and confirmed by them (D-04)", () => {
  it("is refused with a closed code before the member has a personal link", async () => {
    const ev = await s.turnOf(s.victor, victorDm, personalId);
    const res = await propose(ev.eventId as string, personalId);
    // A refusal answers with the REST create's status and the model-facing sentence.
    expect(res.body, JSON.stringify(res.body)).toMatchObject({ ok: false, code: "follow_up_unavailable" });
    expect(await draftsOf(ev.eventId as string)).toEqual([]);
    linkId = await seedLink(s.victorId);
    allowedChat = await seedChat(true);
    otherChat = await seedChat(false);
  });

  it("is refused from a team bot and from a turn whose human is not the agent's owner", async () => {
    const team = await s.turnOf(s.sam, s.samDm, s.scoutId);
    const fromTeam = await propose(team.eventId as string, s.scoutId);
    expect(fromTeam.body).toMatchObject({ ok: false, code: "follow_up_not_personal" });
    expect(await draftsOf(team.eventId as string)).toEqual([]);

    const ev = await s.turnOf(s.victor, victorDm, personalId);
    await s.su.query("update app.agent_turns set user_id = $2 where event_id = $1", [ev.eventId, s.samId]);
    const foreign = await propose(ev.eventId as string, personalId);
    expect(foreign.status).not.toBe(200);
    expect(await draftsOf(ev.eventId as string)).toEqual([]);
  });

  it("is refused on a cadence outside 5 to 15 minutes, or to this conversation", async () => {
    const ev = await s.turnOf(s.victor, victorDm, personalId);
    expect(
      (await propose(ev.eventId as string, personalId, { schedule: { cron: "0 * * * *", timeZone: "UTC" } }))
        .status,
    ).toBe(400);
    expect((await propose(ev.eventId as string, personalId, { target: { kind: "here" } })).status).toBe(400);
    expect(await draftsOf(ev.eventId as string)).toEqual([]);
  });

  let automationId: string;
  it("posts the card with the source, the schedule and the target lines; confirming creates the follow-up", async () => {
    const ev = await s.turnOf(s.victor, victorDm, personalId);
    const res = await propose(ev.eventId as string, personalId, { language: "es" });
    expect(res.body, JSON.stringify(res.body)).toMatchObject({ ok: true });
    const approvalId = res.body?.approvalId as string;
    const [draft] = (await draftsOf(ev.eventId as string)) as [Json];
    expect(draft).toMatchObject({
      source_kind: "personal_whatsapp",
      source_language: "es",
      target_kind: "dm",
    });
    const request = (await s.su.query("select * from app.approval_requests where id = $1", [approvalId]))
      .rows[0] as Json;
    const card = await ok(
      s.victor.request("GET", `/api/v1/cards/${request.card_message_id}`) as Promise<Res>,
    );
    const field = (label: string) => (card.fields as Json[]).find((f) => f.label === label)?.value;
    expect(field("Lee")).toBe("tus chats de WhatsApp permitidos");
    expect(field("When")).toBe("Cada 10 min · Europe/Madrid");
    expect(field("Deliver to")).toBe(`Un chat nuevo con ${personalName} por cada mensaje que encaje`);
    // The rule is the member's own words, shown as they said it.
    expect(field("Instructions")).toBe(RULE);

    // A form cannot create a follow-up, with or without the proposal it came from.
    const form = {
      name: "Feature requests",
      agentId: personalId,
      instructions: RULE,
      trigger: { kind: "schedule", schedule: FOLLOW_UP.schedule },
      target: { kind: "dm" },
      dmDelivery: "new_chat",
      fanOut: { enabled: true },
      source: "personal_whatsapp",
    };
    const direct = (await s.victor.request("POST", "/api/v1/automations", form)) as Res;
    expect(direct.status).toBe(400);
    expect(direct.body).toMatchObject({ error: { code: "follow_up_needs_proposal" } });
    const edited = (await s.victor.request("POST", "/api/v1/automations", {
      ...form,
      fromApprovalId: approvalId,
    })) as Res;
    expect(edited.status).toBe(400);

    const decided = await ok(
      s.victor.request("POST", `/api/v1/approvals/${approvalId}/decision`, {
        outcome: "approved",
        actionHash: request.action_hash,
      }) as Promise<Res>,
    );
    expect(decided.status).toBe("applied");
    const row = (
      await s.su.query(
        "select * from app.automations where run_as_user_id = $1 and source_kind is not null",
        [s.victorId],
      )
    ).rows[0] as Json;
    expect(row).toMatchObject({
      source_kind: "personal_whatsapp",
      target_kind: "dm",
      dm_delivery: "new_chat",
      fan_out_enabled: true,
      agent_id: personalId,
      schedule_cron: "*/10 * * * *",
      max_runs_per_day: 144,
      instructions: RULE,
    });
    automationId = row.id as string;
    const view = await ok(s.victor.request("GET", `/api/v1/automations/${automationId}`) as Promise<Res>);
    expect(view.source).toBe("personal_whatsapp");
    // It stays a follow-up: an hourly schedule is refused.
    const hourly = (await s.victor.request("PATCH", `/api/v1/automations/${automationId}`, {
      expectedVersion: view.version,
      trigger: { kind: "schedule", schedule: { cron: "0 * * * *", timeZone: "Europe/Madrid" } },
    })) as Res;
    expect(hourly.status).toBe(400);
    expect(hourly.body).toMatchObject({ error: { code: "follow_up_shape" } });
  });

  it("an English conversation gets the English lines", async () => {
    const ev = await s.turnOf(s.victor, victorDm, personalId);
    const res = await propose(ev.eventId as string, personalId, { name: "English follow-up" });
    const request = (
      await s.su.query("select * from app.approval_requests where id = $1", [res.body?.approvalId])
    ).rows[0] as Json;
    const card = await ok(
      s.victor.request("GET", `/api/v1/cards/${request.card_message_id}`) as Promise<Res>,
    );
    const field = (label: string) => (card.fields as Json[]).find((f) => f.label === label)?.value;
    expect(field("Reads")).toBe("your allowed WhatsApp chats");
    expect(field("When")).toBe("Every 10 min · Europe/Madrid");
    expect(field("Deliver to")).toBe(`A new chat with ${personalName} for each matching message`);
  });

  it("a yes in words closes the identical waiting follow-up, never one in another language or without the source (ADR-0150)", async () => {
    await s.su.query("update app.approval_requests set expires_at = now() where status = 'pending'");
    const same = { name: "Twin follow-up", maxRunsPerDay: 144 };
    const ask = async (extra: Json) => {
      const ev = await s.turnOf(s.victor, victorDm, personalId);
      const res = await propose(ev.eventId as string, personalId, { ...same, ...extra });
      expect(res.body, JSON.stringify(res.body)).toMatchObject({ ok: true });
      return res.body?.approvalId as string;
    };
    const twin = await ask({ language: "en" });
    const spanish = await ask({ language: "es" });
    // JSON drops `undefined`: the same schedule, rule and chat, as an ordinary automation.
    const plain = await ask({ source: undefined });
    const drafts = (
      await s.su.query(
        `select d.name, d.instructions, d.schedule_cron, d.time_zone, d.target_kind, d.max_runs_per_day,
                d.action_kind, d.source_kind, d.source_language
           from app.approval_requests r join app.automation_drafts d on d.id = r.resource_id
          where r.id = any($1::uuid[]) order by array_position($1::uuid[], r.id)`,
        [[twin, spanish, plain]],
      )
    ).rows as Json[];
    const action = ({ source_kind: _k, source_language: _l, ...rest }: Json) => rest;
    expect(drafts.map(action)).toEqual([action(drafts[0]!), action(drafts[0]!), action(drafts[0]!)]);
    expect(drafts.map((d) => [d.source_kind, d.source_language])).toEqual([
      ["personal_whatsapp", "en"],
      ["personal_whatsapp", "es"],
      [null, null],
    ]);

    const yes = await s.turnOf(s.victor, victorDm, personalId, { body: `sí, créalo: ${RULE}` });
    const res = await fetch(`${s.stack.baseUrl}/agent-channel/v1/automations/propose`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${SANDBOX_CELL_TOKEN}`,
        "content-type": "application/json",
        [CHAT_CONSENT_HEADER]: `${yes.eventId};current;once`,
      },
      body: JSON.stringify({
        eventId: yes.eventId,
        agentId: personalId,
        ...FOLLOW_UP,
        ...same,
        language: "en",
      }),
    });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(res.headers.get(CHAT_CONSENT_HEADER)).toMatch(/^applied;/u);
    const status = async (id: string) =>
      (await s.su.query("select status, result_code from app.approval_requests where id = $1", [id]))
        .rows[0] as Json;
    expect(await status(twin)).toEqual({ status: "failed", result_code: "answered_in_chat" });
    expect(await status(spanish)).toEqual({ status: "pending", result_code: null });
    expect(await status(plain)).toEqual({ status: "pending", result_code: null });
    await s.su.query("update app.approval_requests set expires_at = now() where status = 'pending'");
  });

  it("a follow-up is never a watch: the proposal and an edit either way are refused by the API", async () => {
    const ev = await s.turnOf(s.victor, victorDm, personalId);
    const both = await propose(ev.eventId as string, personalId, {
      name: "Watching follow-up",
      watch: { alertsPerDay: 3 },
    });
    expect(both.status).toBe(400);
    expect(JSON.stringify(both.body)).toContain(FOLLOW_UP_NOT_WATCH);
    expect(await draftsOf(ev.eventId as string)).toEqual([]);

    const view = await ok(s.victor.request("GET", `/api/v1/automations/${automationId}`) as Promise<Res>);
    const edit = (body: Json) =>
      s.victor.request("PATCH", `/api/v1/automations/${automationId}`, {
        expectedVersion: view.version,
        ...body,
      }) as Promise<Res>;
    const watched = await edit({ watch: { alertsPerDay: 3 } });
    expect(watched.status).toBe(400);
    expect(watched.body).toMatchObject({ error: { code: "follow_up_shape" } });
    // The source is fixed at creation: an edit carrying one (a watch gaining it, or any other) is refused, not dropped.
    const sourced = await edit({ source: "personal_whatsapp" });
    expect(sourced.status).toBe(400);
    expect(sourced.body).toMatchObject({ error: { code: "validation_error" } });
    const [row] = (
      await s.su.query("select watch, version from app.automations where id = $1", [automationId])
    ).rows as [Json];
    expect(row).toEqual({ watch: null, version: view.version });
  });

  describe("the pre-check before any turn (no model while nothing is new)", () => {
    const skippedAudit = async (runId: string) =>
      (
        await s.su.query(
          "select metadata from app.audit_events where action = 'automation.run_skipped' and resource_id = $1",
          [runId],
        )
      ).rows.map((r) => r.metadata as Json);

    it("nothing new: skipped nothing_new, no turn, no usage, audited with ids only", async () => {
      // A message in a chat that is not allowed, and the member's own message, wake nothing.
      await seedMessage(otherChat);
      await s.su.query(
        `insert into app.messaging_personal_messages(organization_id,link_id,chat_id,owner_user_id,provider_key,from_me,
           kind,body,sent_at,source,expires_at)
         values ($1,$2,$3,$4,$5,true,'text','Sure, on it',now(),'live',now()+interval '14 days')`,
        [s.orgA, linkId, allowedChat, s.victorId, hex()],
      );
      const turns = await turnCount();
      const usage = await usageCount();
      const runId = await runNow(automationId);
      expect(await drain()).toBe(1);
      expect(await runRow(runId)).toMatchObject({
        status: "skipped",
        reason: "nothing_new",
        agent_event_id: null,
      });
      expect(await turnCount()).toBe(turns);
      expect(await usageCount()).toBe(usage);
      const [audit] = (await skippedAudit(runId)) as [Json];
      expect(audit).toEqual({ automationId, runId, trigger: "manual", reason: "nothing_new" });
    });

    it("the switch off, the grain denied or the link disconnected: skipped source_unavailable", async () => {
      await seedMessage(allowedChat);
      const turns = await turnCount();
      const expectUnavailable = async () => {
        const runId = await runNow(automationId);
        expect(await drain()).toBe(1);
        expect(await runRow(runId)).toMatchObject({ status: "skipped", reason: "source_unavailable" });
        expect(await turnCount()).toBe(turns);
      };
      await s.su.query(
        "update app.messaging_org_settings set personal_whatsapp = false where organization_id = $1",
        [s.orgA],
      );
      await expectUnavailable();
      await s.su.query(
        "update app.messaging_org_settings set personal_whatsapp = true where organization_id = $1",
        [s.orgA],
      );
      const { rows } = await s.su.query(
        `insert into app.permission_rules (organization_id, scope_unit_id, subject_kind, subject_id, permission, effect)
         values ($1, null, 'user', $2, 'messaging.personal', 'deny') returning id`,
        [s.orgA, s.victorId],
      );
      await expectUnavailable();
      await s.su.query("delete from app.permission_rules where id = $1", [rows[0].id]);
      await s.su.query("update app.messaging_links set status = 'disconnected' where id = $1", [linkId]);
      await expectUnavailable();
      await s.su.query("update app.messaging_links set status = 'syncing' where id = $1", [linkId]);
    });

    it("one new incoming message in an allowed chat: one unattended run turn as the member", async () => {
      const turns = await turnCount();
      const runId = await runNow(automationId);
      expect(await drain()).toBe(1);
      const run = await runRow(runId);
      expect(run.status).toBe("delivered");
      expect(run.agent_event_id).toBeTruthy();
      const [turn] = (
        await s.su.query("select user_id, agent_id from app.agent_turns where event_id = $1", [
          run.agent_event_id,
        ])
      ).rows as [Json];
      expect(turn).toEqual({ user_id: s.victorId, agent_id: personalId });
      expect(await turnCount()).toBe(turns + 1);
      delivered = { runId, eventId: run.agent_event_id as string };
    });
  });

  describe("one new agent chat per matching message, through the fan-out path", () => {
    const open = (eventId: string, items: Json[]) =>
      s.cell("/conversations/open", { eventId, agentId: personalId, items });
    const item = (ref: string) => ({
      externalKey: `wa:${ref}`,
      title: "CSV export",
      body: "Could you add CSV?",
    });
    const itemRows = async () =>
      (
        await s.su.query(
          "select * from app.automation_conversations where automation_id = $1 order by created_at",
          [automationId],
        )
      ).rows as Json[];
    const itemChats = async () =>
      (
        await s.su.query(
          "select * from app.agent_chats where origin_ref = $1 and open_key like 'followup:%' order by created_at",
          [automationId],
        )
      ).rows as Json[];
    /** A new incoming message, then a run that becomes its turn: the run and its event. */
    const nextRun = async () => {
      await seedMessage(allowedChat, "Another feature, please");
      const runId = await runNow(automationId);
      expect(await drain()).toBe(1);
      const run = await runRow(runId);
      expect(run.status).toBe("delivered");
      return { runId, eventId: run.agent_event_id as string };
    };

    it("opens one chat with the member, the item first with origin automation, and a tainted item turn", async () => {
      const res = await open(delivered.eventId, [item("m1")]);
      expect(res.body, JSON.stringify(res.body)).toMatchObject({ ok: true });
      const [result] = (res.body?.results ?? []) as [Json];
      expect(result).toMatchObject({ externalKey: "wa:m1", opened: true, refused: null });
      const chatId = result.conversationId as string;
      const [chat] = (await itemChats()) as [Json];
      expect(chat).toMatchObject({
        conversation_id: chatId,
        agent_id: personalId,
        owner_user_id: s.victorId,
        origin_kind: "automation",
        origin_ref: automationId,
        tainted: true,
        title: "CSV export",
      });
      expect(chat.open_key).not.toContain("m1");
      const [first] = (
        await s.su.query(
          "select id, origin_kind, origin_ref, author_kind from app.messages where conversation_id = $1 order by seq limit 1",
          [chatId],
        )
      ).rows as [Json];
      expect(first).toEqual({
        id: result.threadRootMessageId,
        origin_kind: "automation",
        origin_ref: automationId,
        author_kind: "agent",
      });
      // The run's log records the opened chat by id.
      const [row] = (await itemRows()) as [Json];
      expect(row).toMatchObject({
        run_id: delivered.runId,
        conversation_id: chatId,
        root_message_id: first.id,
      });
      expect(row.external_key_hash).toMatch(/^[0-9a-f]{64}$/);

      expect(await core().jobs.drain("automation.item", { max: 10 })).toBe(1);
      const [turn] = (
        await s.su.query(
          "select user_id, agent_id, conversation_id, tainted, origin_kind from app.agent_turns where event_id = $1",
          [itemEventId(row.id as string)],
        )
      ).rows as [Json];
      expect(turn).toEqual({
        user_id: s.victorId,
        agent_id: personalId,
        conversation_id: chatId,
        tainted: true,
        origin_kind: "automation_item",
      });
    });

    it("the same message in the next run opens nothing; every run of the follow-up shares one log chat", async () => {
      const next = await nextRun();
      const again = await open(next.eventId, [item("m1")]);
      const [result] = (again.body?.results ?? []) as [Json];
      expect(result).toMatchObject({ opened: false, refused: null });
      expect(result.conversationId).toBe((await itemChats())[0]?.conversation_id);
      expect(await itemChats()).toHaveLength(1);
      expect(await itemRows()).toHaveLength(1);
      const anchors = (
        await s.su.query(
          "select distinct conversation_id from app.messages where client_message_id in ($1, $2, $3, $4)",
          [
            `run:${delivered.runId}`,
            `run:${next.runId}`,
            `card:run:${delivered.runId}`,
            `card:run:${next.runId}`,
          ],
        )
      ).rows as Json[];
      expect(anchors).toHaveLength(1);
    });

    it("the per-run and per-day caps apply", async () => {
      await s.su.query("update app.automations set fan_out_per_run = 1, fan_out_per_day = 3 where id = $1", [
        automationId,
      ]);
      const run = await nextRun();
      const capped = await open(run.eventId, [item("m2"), item("m3")]);
      expect(((capped.body?.results ?? []) as Json[]).map((r) => [r.opened, r.refused])).toEqual([
        [true, null],
        [false, "run_cap"],
      ]);
      const later = await nextRun();
      // One opened today before this run (m1), one in the last run (m2): the day's third, then the daily cap.
      const day = await open(later.eventId, [item("m4"), item("m5")]);
      expect(((day.body?.results ?? []) as Json[]).map((r) => [r.opened, r.refused])).toEqual([
        [true, null],
        [false, "day_cap"],
      ]);
      expect(await itemChats()).toHaveLength(3);
    });
  });
});
