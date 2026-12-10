import { randomUUID } from "node:crypto";
import { Notice, NoticeList } from "@ocw/contracts";
import { automations } from "@ocw/db";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import { markRunAnswered } from "../agent-channel/automation-runs";
import type { AutomationRow } from "./actions";
import { writeAutomationNotice } from "./budget";
import { tickOnce } from "./runner";

/**
 * 07.24-24 (AGS2-02; D-06, D-15, D-26; T-0724-24-D, -I, -T): the automation producers of notices. A failed or missed
 * run, the breaker pausing an automation, its daily run limit and a refused model each tell the person it runs as,
 * once (one dedupe key per run, trip or local day), with a link to where it can be fixed: a personal agent's
 * schedule-triggered automation → its agent's Scheduled page, anything else → the automation. Nothing about the run
 * changes: statuses, reasons and audit rows stay those of runner.int.test.ts. Real PostgreSQL + Redis + pg-boss;
 * organization A: Víctor Ruiz (admin), Sam Lee (standard) with his personal agent, the team bot Ledger.
 */

let s: SandboxStack;
let samBot: string;
let ledgerId: string;

const core = () => s.stack.built.core;
const drain = () => core().jobs.drain("automation.fire", { max: 50 });

/** The organization's allowed Anthropic models (a fake key: nothing here calls a provider). */
const SONNET = { provider: "anthropic", modelId: "claude-sonnet-5-5" } as const;
const HAIKU = { provider: "anthropic", modelId: "claude-haiku-4-5" } as const;
const ALLOWED = [SONNET.modelId, HAIKU.modelId];

const weekly = (extra: Json = {}): Json => ({
  name: "Weekly report",
  agentId: samBot,
  instructions: "Summarise my week.",
  trigger: { kind: "schedule", schedule: { cron: "0 17 * * 5", timeZone: "Europe/Madrid" } },
  target: { kind: "dm" },
  dmDelivery: "same",
  maxRunsPerDay: 24,
  ...extra,
});

/** Sam creates an automation through REST (201) and gets its DTO. */
async function create(body: Json, as = s.sam): Promise<Json> {
  return (await ok(as.request("POST", "/api/v1/automations", body) as Promise<Res>, 201)).automation as Json;
}

/** Run now → the queued manual run's id. */
const runNow = async (automationId: string, as = s.sam) =>
  (await ok(as.request("POST", `/api/v1/automations/${automationId}/run`) as Promise<Res>, 202))
    .runId as string;

/** Makes the automation due `agoMs` ago (what a clock reaching its next instant does). */
const makeDue = (automationId: string, agoMs = 30_000) =>
  s.su.query("update app.automations set next_run_at = $2 where id = $1", [
    automationId,
    new Date(Date.now() - agoMs).toISOString(),
  ]);

const row = async (id: string) =>
  (await s.su.query("select * from app.automations where id = $1", [id])).rows[0] as Json;

const runRow = async (runId: string) =>
  (await s.su.query("select * from app.automation_runs where id = $1", [runId])).rows[0] as Json;

const runsOf = async (automationId: string) =>
  (
    await s.su.query("select * from app.automation_runs where automation_id = $1 order by created_at, id", [
      automationId,
    ])
  ).rows as Json[];

const auditOf = async (action: string, runId: string) =>
  (
    await s.su.query(
      "select user_id, metadata from app.audit_events where action = $1 and metadata->>'runId' = $2",
      [action, runId],
    )
  ).rows as Json[];

/** Every notice about one automation (both link kinds carry its id), as stored, oldest first. */
const noticesAbout = async (automationId: string) =>
  (
    await s.su.query(
      `select id, user_id, kind, title, agent_id, link_kind, link_ref_id, source_ref_type, source_ref_id, dedupe_key
         from app.notices where link_ref_id = $1 order by created_at, id`,
      [automationId],
    )
  ).rows as Json[];

/** The person's automation notices, every kind. */
const automationNoticesOf = async (userId: string) =>
  (await s.su.query("select id from app.notices where user_id = $1 and source = 'automation'", [userId]))
    .rows as Json[];

/** The bot's daily turn limit reached: its next delivery fails `agent_daily_limit` (cleared after each test). */
const exhaust = (agentId: string) =>
  s.su.query(
    `insert into app.agent_usage_daily (organization_id, agent_id, day, turns)
     values ($1, $2, (now() at time zone 'utc')::date, 100000)
     on conflict (organization_id, agent_id, day) do update set turns = 100000`,
    [s.orgA, agentId],
  );

const setAllowedModels = (models: string[]) =>
  s.su.query(
    "update app.model_providers set allowed_models = $2 where organization_id = $1 and provider = 'anthropic'",
    [s.orgA, models],
  );

/** The local date (`YYYY-MM-DD`) of `at` in `zone`. */
const localDate = (at: Date, zone: string) =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(at);

/** The local wall time (`YYYY-MM-DDTHH:mm`) of `at` in Madrid. */
function madridWall(at: Date): string {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/Madrid",
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    })
      .formatToParts(at)
      .map((x) => [x.type, x.value]),
  );
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

/** A run-once automation 10 minutes ahead (the save-time minimum), for Sam's personal agent. */
const once = (name: string, extra: Json = {}): Json => ({
  name,
  agentId: samBot,
  instructions: "Remind me to call the supplier back.",
  trigger: {
    kind: "schedule",
    schedule: {
      kind: "once",
      runAt: madridWall(new Date(Date.now() + 10 * 60_000)),
      timeZone: "Europe/Madrid",
    },
  },
  target: { kind: "dm" },
  dmDelivery: "same",
  maxRunsPerDay: 24,
  ...extra,
});

/** Sam's notices as his own API returns them (the link as the UI reads it). */
const samNotice = async (noticeId: string) =>
  Notice.parse(await ok(s.sam.request("GET", `/api/v1/me/notices/${noticeId}`) as Promise<Res>));

beforeAll(async () => {
  s = await startSandboxStack();
  // One person owns many automations across this file.
  await s.su.query(
    `insert into app.bot_policies (organization_id, max_automations_per_user) values ($1, 1000)
     on conflict (organization_id) do update set max_automations_per_user = 1000`,
    [s.orgA],
  );
  await ok(
    s.victor.request("POST", "/api/v1/model-providers", {
      provider: "anthropic",
      apiKey: "sk-ant-test-fake-key-not-real-000000",
      allowedModels: ALLOWED,
    }) as Promise<Res>,
  );
  samBot = (await ok(s.sam.request("POST", "/api/v1/agents/personal", {}) as Promise<Res>)).agent
    .id as string;
  ledgerId = (await s.newBot("Ledger")).id;
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

afterEach(async () => {
  // Each test sets the bots' daily limit it needs.
  await s.su.query("delete from app.agent_usage_daily");
});

// ---------------------------------------------------------------- Task 1: failed, missed, paused, budget, model

describe("a failed or missed run, the breaker, the daily limit and a refused model tell the run-as person once (D-06, D-15, D-26)", () => {
  it("a failed run → automation.run_failed (dedupe run:<runId>:failed), linked to the agent's Scheduled page", async () => {
    const a = await create(weekly());
    await exhaust(samBot);
    const failed = await runNow(a.id);
    expect(await drain()).toBe(1);
    // The run is settled exactly as before (runner.int.test.ts): failed, its reason, audited with ids and the code.
    expect(await runRow(failed)).toMatchObject({ status: "failed", reason: "agent_daily_limit" });
    const [audit] = (await auditOf("automation.run_failed", failed)) as [Json];
    expect(audit.metadata).toEqual({
      automationId: a.id,
      runId: failed,
      trigger: "manual",
      reason: "agent_daily_limit",
    });

    const [notice] = (await noticesAbout(a.id)) as [Json];
    expect(await noticesAbout(a.id)).toHaveLength(1);
    expect(notice).toMatchObject({
      user_id: s.samId,
      kind: "automation.run_failed",
      title: "«Weekly report» failed",
      agent_id: samBot,
      link_kind: "scheduled",
      link_ref_id: a.id,
      source_ref_type: "automation_run",
      source_ref_id: failed,
      dedupe_key: `run:${failed}:failed`,
    });
    expect((await samNotice(notice.id)).link).toEqual({
      kind: "scheduled",
      automationId: a.id,
      agentId: samBot,
    });

    // The same fact written again (a second settle of that run) writes nothing.
    const automation = await automationOf(a.id);
    const again = await core().db.withTenant({ organizationId: s.orgA }, (tx) =>
      writeAutomationNotice(tx, core(), automation, {
        kind: "automation.run_failed",
        dedupeKey: `run:${failed}:failed`,
        runId: failed,
      }),
    );
    expect(again).toBeNull();
    expect(await noticesAbout(a.id)).toHaveLength(1);

    // No reply within 15 minutes is a failed run too.
    const unanswered = await runNow(a.id);
    await s.su.query("delete from app.agent_usage_daily");
    expect(await drain()).toBe(1);
    expect((await runRow(unanswered)).status).toBe("delivered");
    await s.su.query(
      "update app.automation_runs set delivered_at = now() - interval '16 minutes' where id = $1",
      [unanswered],
    );
    expect((await tickOnce(core())).noReply).toBeGreaterThanOrEqual(1);
    expect(await runRow(unanswered)).toMatchObject({ status: "no_reply", reason: "no_reply" });
    expect(await auditOf("automation.run_no_reply", unanswered)).toHaveLength(1);
    const notices = await noticesAbout(a.id);
    expect(notices.map((n) => [n.kind, n.title, n.dedupe_key])).toEqual([
      ["automation.run_failed", "«Weekly report» failed", `run:${failed}:failed`],
      ["automation.run_failed", "«Weekly report» failed", `run:${unanswered}:failed`],
    ]);
    expect(notices.every((n) => n.user_id === s.samId)).toBe(true);
  });

  it("three failed runs → automation.paused once (automation:<id>:paused:<pausedAt>); resumed and tripped again → a second one", async () => {
    const a = await create(weekly({ name: "Daily digest" }));
    await exhaust(samBot);
    for (let i = 0; i < 3; i++) await runNow(a.id);
    expect(await drain()).toBe(3);
    const first = await row(a.id);
    expect(first).toMatchObject({
      status: "needs_attention",
      consecutive_failures: 3,
      paused_reason: "agent_daily_limit",
    });
    const firstEpoch = Math.floor(new Date(first.paused_at).getTime() / 1000);
    const afterFirst = await noticesAbout(a.id);
    expect(afterFirst.filter((n) => n.kind === "automation.run_failed")).toHaveLength(3);
    expect(afterFirst.filter((n) => n.kind === "automation.paused")).toEqual([
      expect.objectContaining({
        user_id: s.samId,
        title: "«Daily digest» was paused after 3 failed runs",
        link_kind: "scheduled",
        source_ref_type: "automation",
        source_ref_id: a.id,
        dedupe_key: `automation:${a.id}:paused:${firstEpoch}`,
      }),
    ]);
    // The breaker's own audit stays as it was.
    const tripped = (
      await s.su.query(
        "select metadata from app.audit_events where action = 'automation.needs_attention' and resource_id = $1",
        [a.id],
      )
    ).rows as Json[];
    expect(tripped).toHaveLength(1);

    await ok(s.sam.request("POST", `/api/v1/automations/${a.id}/resume`) as Promise<Res>);
    // A later trip (its own second): the dedupe key is per trip.
    await new Promise((r) => setTimeout(r, 1_100));
    for (let i = 0; i < 3; i++) await runNow(a.id);
    expect(await drain()).toBe(3);
    const second = await row(a.id);
    expect(second.status).toBe("needs_attention");
    const paused = (await noticesAbout(a.id)).filter((n) => n.kind === "automation.paused");
    expect(paused.map((n) => n.dedupe_key)).toEqual([
      `automation:${a.id}:paused:${firstEpoch}`,
      `automation:${a.id}:paused:${Math.floor(new Date(second.paused_at).getTime() / 1000)}`,
    ]);
  });

  it("the daily run limit → automation.budget_hit once per local day (automation:<id>:budget:<YYYY-MM-DD>)", async () => {
    const zone = "Pacific/Pago_Pago";
    const a = await create(
      weekly({
        name: "Inbox sweep",
        maxRunsPerDay: 1,
        trigger: { kind: "schedule", schedule: { cron: "0 17 * * 5", timeZone: zone } },
      }),
    );
    // Today's one run.
    await runNow(a.id);
    expect(await drain()).toBe(1);
    // Two scheduled instants the same local day: both skipped `runs_per_day`, one notice.
    for (const ago of [30_000, 60_000]) {
      await makeDue(a.id, ago);
      expect((await tickOnce(core())).fired).toBeGreaterThanOrEqual(1);
      expect(await drain()).toBe(1);
    }
    const skipped = (await runsOf(a.id)).filter((r) => r.trigger === "schedule");
    expect(skipped.map((r) => [r.status, r.reason])).toEqual([
      ["skipped", "runs_per_day"],
      ["skipped", "runs_per_day"],
    ]);
    expect(await noticesAbout(a.id)).toEqual([
      expect.objectContaining({
        user_id: s.samId,
        kind: "automation.budget_hit",
        title: "«Inbox sweep» reached its runs for today",
        link_kind: "scheduled",
        source_ref_type: "automation_run",
        source_ref_id: skipped[0]?.id,
        dedupe_key: `automation:${a.id}:budget:${localDate(new Date(), zone)}`,
      }),
    ]);

    // Another local day: Kiritimati is 25 hours ahead of Pago Pago, so its date today is never Pago Pago's.
    const ahead = "Pacific/Kiritimati";
    await s.su.query("update app.automations set time_zone = $2 where id = $1", [a.id, ahead]);
    await makeDue(a.id, 90_000);
    expect((await tickOnce(core())).fired).toBeGreaterThanOrEqual(1);
    expect(await drain()).toBe(1);
    expect((await noticesAbout(a.id)).map((n) => n.dedupe_key)).toEqual([
      `automation:${a.id}:budget:${localDate(new Date(), zone)}`,
      `automation:${a.id}:budget:${localDate(new Date(), ahead)}`,
    ]);
  });

  it("a model refused at fire → automation.model_refused (run:<runId>:model)", async () => {
    const a = await create(weekly({ name: "Morning summary", dmDelivery: "new_chat" }));
    await s.su.query("update app.automations set model_provider = $2, model_id = $3 where id = $1", [
      a.id,
      HAIKU.provider,
      HAIKU.modelId,
    ]);
    await setAllowedModels([SONNET.modelId]);
    try {
      const runId = await runNow(a.id);
      expect(await drain()).toBe(1);
      expect(await runRow(runId)).toMatchObject({ status: "skipped", reason: "model_not_allowed" });
      const [audit] = (await auditOf("automation.run_skipped", runId)) as [Json];
      expect(audit.metadata).toEqual({
        automationId: a.id,
        runId,
        trigger: "manual",
        reason: "model_not_allowed",
      });
      expect(await noticesAbout(a.id)).toEqual([
        expect.objectContaining({
          user_id: s.samId,
          kind: "automation.model_refused",
          title: "«Morning summary» didn't run: its model is no longer allowed",
          link_kind: "scheduled",
          source_ref_type: "automation_run",
          source_ref_id: runId,
          dedupe_key: `run:${runId}:model`,
        }),
      ]);
    } finally {
      await setAllowedModels(ALLOWED);
    }
  });

  it("a once missed by more than 6 h → automation.run_failed with the missed title (automation:<id>:missed)", async () => {
    const a = await create(once("Call back"));
    const lateBy = new Date(Date.now() - 7 * 3_600_000).toISOString();
    await s.su.query("update app.automations set run_once_at = $2, next_run_at = $2 where id = $1", [
      a.id,
      lateBy,
    ]);
    expect((await tickOnce(core())).skipped).toBeGreaterThanOrEqual(1);
    expect(await row(a.id)).toMatchObject({ end_reason: "missed", next_run_at: null, status: "active" });
    expect(await runsOf(a.id)).toEqual([]);
    expect(await noticesAbout(a.id)).toEqual([
      expect.objectContaining({
        user_id: s.samId,
        kind: "automation.run_failed",
        title: "«Call back» missed its time and won't run",
        agent_id: samBot,
        link_kind: "scheduled",
        source_ref_type: "automation",
        source_ref_id: a.id,
        dedupe_key: `automation:${a.id}:missed`,
      }),
    ]);
    await tickOnce(core());
    expect(await noticesAbout(a.id)).toHaveLength(1);
  });

  it("a team bot's automation links to the automation; nobody but the run-as person gets any of these", async () => {
    const a = await create(weekly({ name: `Ledger close ${randomUUID().slice(0, 4)}`, agentId: ledgerId }));
    await exhaust(ledgerId);
    const runId = await runNow(a.id);
    expect(await drain()).toBe(1);
    expect(await runRow(runId)).toMatchObject({ status: "failed", reason: "agent_daily_limit" });
    const [notice] = (await noticesAbout(a.id)) as [Json];
    expect(notice).toMatchObject({
      user_id: s.samId,
      kind: "automation.run_failed",
      agent_id: ledgerId,
      link_kind: "automation",
      link_ref_id: a.id,
    });
    expect((await samNotice(notice.id)).link).toEqual({ kind: "automation", automationId: a.id });

    // Víctor (an admin) and Alex hold none of Sam's automation notices, in the database or through their own API.
    expect(await automationNoticesOf(s.victorId)).toEqual([]);
    expect(await automationNoticesOf(s.alexId)).toEqual([]);
    const victorList = NoticeList.parse(
      await ok(s.victor.request("GET", "/api/v1/me/notices") as Promise<Res>),
    );
    expect(victorList.items.filter((n) => n.source === "automation")).toEqual([]);
    const res = await s.victor.request("GET", `/api/v1/me/notices/${notice.id}`);
    expect(res.status).toBe(404);
  });
});

// ---------------------------------------------------------------- Task 2: a finished one-off or end-dated automation

/** The cell events of a delivered run. */
const runEvents = async (runId: string) =>
  (
    await s.su.query(
      "select payload from app.stream_events where stream_id = $1 and type = 'agent.automation_run.v1' and payload->'automationRun'->>'runId' = $2 order by seq",
      [`cell:${s.orgA}`, runId],
    )
  ).rows.map((r) => r.payload as Json);

/** The cell's reply to a delivered run, like the real plugin: on the anchor, for the run's turn. */
async function answer(runId: string): Promise<void> {
  const [ev] = (await runEvents(runId)) as [Json];
  const res = await s.cell("/messages", {
    agentId: ev.agent.id,
    conversationId: ev.conversation.id,
    threadRootMessageId: ev.conversation.kind === "dm" ? null : ev.thread.rootMessageId,
    inReplyToMessageId: ev.message.id,
    eventId: ev.eventId,
    text: "Done.",
    idempotencyKey: `evt:${ev.eventId}:${randomUUID().slice(0, 6)}`,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect((await runRow(runId)).status).toBe("answered");
}

/** The clock reaching a one-off's instant: its time is now (the save-time minimum is 10 minutes ahead). */
const onceDueNow = (automationId: string) =>
  s.su.query("update app.automations set run_once_at = $2, next_run_at = $2 where id = $1", [
    automationId,
    new Date(Date.now() - 30_000).toISOString(),
  ]);

/** Fires the automation's one due scheduled run and delivers it; its id. */
async function fireDue(automationId: string): Promise<string> {
  expect((await tickOnce(core())).fired).toBeGreaterThanOrEqual(1);
  const run = (await runsOf(automationId)).find((r) => r.trigger === "schedule" && r.status === "queued");
  expect(run).toBeDefined();
  expect(await drain()).toBe(1);
  expect((await runRow(run?.id)).status).toBe("delivered");
  return run?.id as string;
}

const doneNotices = async (automationId: string) =>
  (await noticesAbout(automationId)).filter((n) => n.kind === "automation.done");

describe("a one-off or end-dated automation says it finished; recurring ones and reminders do not (D-26)", () => {
  it("a once fires (ended at the tick) and its run is answered → one automation.done (run:<runId>:done); later answers write none", async () => {
    const a = await create(once("Send the contract"));
    await onceDueNow(a.id);
    const runId = await fireDue(a.id);
    expect(await row(a.id)).toMatchObject({ end_reason: "once", status: "active" });
    expect(await doneNotices(a.id)).toEqual([]);

    await answer(runId);
    const [done] = (await doneNotices(a.id)) as [Json];
    expect(await doneNotices(a.id)).toHaveLength(1);
    expect(done).toMatchObject({
      user_id: s.samId,
      title: "«Send the contract» finished its last run",
      agent_id: samBot,
      link_kind: "scheduled",
      link_ref_id: a.id,
      source_ref_type: "automation_run",
      source_ref_id: runId,
      dedupe_key: `run:${runId}:done`,
    });
    expect((await samNotice(done.id)).link).toEqual({
      kind: "scheduled",
      automationId: a.id,
      agentId: samBot,
    });
    // The answer is settled as before: answered, audited once.
    expect(await auditOf("automation.run_answered", runId)).toHaveLength(1);

    // The same run answered again: nothing more.
    await core().db.withTenant({ organizationId: s.orgA }, (tx) =>
      markRunAnswered(tx, { core: core() }, runId),
    );
    expect(await doneNotices(a.id)).toHaveLength(1);
  });

  it("an end-dated daily automation's last run (ended `end_date` by its tick) answered → one automation.done", async () => {
    const madridDay = (days: number) => {
      const d = new Date(`${madridWall(new Date()).slice(0, 10)}T12:00:00Z`);
      d.setUTCDate(d.getUTCDate() + days);
      return d.toISOString().slice(0, 10);
    };
    const a = await create(
      weekly({
        name: "Quarter close",
        trigger: {
          kind: "schedule",
          schedule: { cron: "0 9 * * *", timeZone: "Europe/Madrid", endsOn: madridDay(2) },
        },
      }),
    );
    // The clock reaching the last instant: no instant is left before the end date.
    await s.su.query("update app.automations set ends_on = $2, next_run_at = $3 where id = $1", [
      a.id,
      madridDay(-1),
      new Date(Date.now() - 30_000).toISOString(),
    ]);
    const runId = await fireDue(a.id);
    expect(await row(a.id)).toMatchObject({ end_reason: "end_date", next_run_at: null });
    await answer(runId);
    expect((await doneNotices(a.id)).map((n) => [n.title, n.dedupe_key])).toEqual([
      ["«Quarter close» finished its last run", `run:${runId}:done`],
    ]);

    // Run now on the ended automation: that run did not end it, so it says nothing more.
    const manual = await runNow(a.id);
    expect(await drain()).toBe(1);
    await answer(manual);
    expect(await doneNotices(a.id)).toHaveLength(1);
  });

  it("a recurring automation that has not ended gets none", async () => {
    const a = await create(weekly({ name: "Standup notes" }));
    await makeDue(a.id);
    const runId = await fireDue(a.id);
    expect((await row(a.id)).ended_at).toBeNull();
    await answer(runId);
    const manual = await runNow(a.id);
    expect(await drain()).toBe(1);
    await answer(manual);
    expect(await noticesAbout(a.id)).toEqual([]);
  });

  it("a reminder action never gets automation.done", async () => {
    const a = await create(once("Pay the rent"));
    await onceDueNow(a.id);
    expect((await tickOnce(core())).fired).toBeGreaterThanOrEqual(1);
    const [run] = (await runsOf(a.id)) as [Json];
    expect(await row(a.id)).toMatchObject({ end_reason: "once" });
    // Plan 25's reminder kind, set directly (its own action never reaches the reply path).
    await s.su.query(
      "update app.automations set action_kind = 'reminder', instructions = '', dm_delivery = 'same' where id = $1",
      [a.id],
    );
    await core().db.withTenant({ organizationId: s.orgA }, (tx) =>
      markRunAnswered(tx, { core: core() }, run.id),
    );
    expect((await runRow(run.id)).status).toBe("answered");
    expect(await noticesAbout(a.id)).toEqual([]);
  });
});

/** The automation row in the shape the runner holds it (`AutomationRow`), read through the app's own tenant view. */
async function automationOf(id: string): Promise<AutomationRow> {
  return core().db.withTenant({ organizationId: s.orgA }, async (tx) => {
    const [a] = await tx.select().from(automations).where(eq(automations.id, id));
    if (!a) throw new Error("automation not found");
    return a;
  });
}
