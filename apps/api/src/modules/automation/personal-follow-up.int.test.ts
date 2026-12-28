import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";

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
    });
  });
});
