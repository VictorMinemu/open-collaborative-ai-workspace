import { randomUUID } from "node:crypto";
import type { AutomationWatch } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { sha256Hex } from "../../lib/crypto";
import { type ConnectFixture, startConnectFixture } from "../../testing-connect";
import { fails, type Json, ok, type Res } from "../../testing-connectors";
import { recordBackgroundFailure } from "./automation-failure";
import { tickOnce } from "./runner";

/**
 * ADR-0157: a watch end to end on the API side, on real PostgreSQL, Redis and pg-boss with the fake sign-in MCP server.
 * Ana's personal agent Nova watches the service she connected by talking. The cell is played by hand: each run's event
 * is read from the stream and answered through `/watch-reports`.
 */

let f: ConnectFixture;
let notes: string;
const cronDaily = { cron: "0 * * * *", timeZone: "UTC" };
const watching: AutomationWatch = { quiet: null, alertsPerDay: 5, summaryAt: null };

const core = () => f.s.stack.built.core;
const query = async (text: string, params: unknown[]) => (await f.s.su.query(text, params)).rows as Json[];
const hhmm = (at: Date) => at.toISOString().slice(11, 16);
const fromNow = (minutes: number) => hhmm(new Date(Date.now() + minutes * 60_000));

const create = (watch: Json, extra: Json = {}, who = f.ana): Promise<Res> =>
  who.request("POST", "/api/v1/automations", {
    name: "My mail",
    agentId: f.novaId,
    instructions: "Tell me about orders that are late.",
    trigger: { kind: "schedule", schedule: cronDaily },
    target: { kind: "dm" },
    watch,
    ...extra,
  }) as Promise<Res>;

/** A new watch's id: every test has its own, so nothing told in one is known in another. */
const watchOf = async (watch: Json, extra: Json = {}) =>
  (await ok(create(watch, extra), 201)).automation.id as string;
const automation = async (id: string) =>
  (await query("select * from app.automations where id=$1", [id]))[0] as Json;

/** Fires the watch as the clock would at `at` (default: just now) and answers its run and the cell's event. */
async function fire(id: string, at = new Date(Date.now() - 30_000)) {
  await f.s.su.query("delete from app.agent_usage_daily");
  await f.s.su.query("update app.automations set next_run_at=$2 where id=$1", [id, at.toISOString()]);
  await tickOnce(core());
  await core().jobs.drain("automation.fire");
  const [run] = await query(
    "select * from app.automation_runs where automation_id=$1 order by created_at desc, id desc limit 1",
    [id],
  );
  expect(run).toMatchObject({ status: "delivered" });
  const [event] = await query(
    "select payload from app.stream_events where stream_id=$1 and payload->>'eventId'=$2",
    [`cell:${f.s.orgA}`, run?.agent_event_id],
  );
  return { run: run as Json, ev: event?.payload as Json };
}

const report = (ev: Json, body: Json = {}) =>
  f.cell("/watch-reports", { eventId: ev.eventId, agentId: f.novaId, items: [], ...body });
const item = (key: string, extra: Json = {}) => ({
  key,
  title: `Order ${key}`,
  reason: "Late since Monday",
  urgent: true,
  ...extra,
});
/** What the watch's chat shows after its standing card. */
const said = async (ev: Json) =>
  (
    await query(
      "select body from app.messages where conversation_id=$1 and author_kind='agent' and id<>$2 order by seq",
      [ev.conversation.id, ev.message.id],
    )
  ).map((m) => m.body as string);
const alerts = (ev: Json) =>
  query(
    "select title, body, source_ref_id from app.notices where kind='agent.notice' and link_conversation_id=$1 order by created_at, id",
    [ev.conversation.id],
  );
const runRow = async (id: string) =>
  (await query("select status, reason from app.automation_runs where id=$1", [id]))[0];
const cardOf = async (ev: Json) =>
  (
    await query("select status, status_label, version from app.message_cards where message_id=$1", [
      ev.message.id,
    ])
  )[0] as Json;

beforeAll(async () => {
  f = await startConnectFixture();
  await f.s.su.query(
    `insert into app.bot_policies (organization_id, max_automations_per_user) values ($1, 1000)
     on conflict (organization_id) do update set max_automations_per_user = 1000`,
    [f.s.orgA],
  );
  const server = await f.registerService("Meeting Notes", { personalAllowed: true });
  notes = server.safeName as string;
  const asked = await f.turnOf(f.ana, f.novaDm, f.novaId);
  await ok(f.connect(asked, { service: "Meeting Notes" }));
  const request = (await f.requests()).find((r) => r.turn_event_id === asked.eventId);
  const url = await f.signInViaCard(f.ana, request?.card_message_id);
  expect((await f.finishSignIn(f.ana, url)).status).toBe(302);
}, 240_000);

afterAll(async () => {
  await f?.stop();
});

it("is a repeating schedule of the person's own agent, with its next run and run limit set by its settings", async () => {
  const quiet = { from: fromNow(-60), to: fromNow(180) };
  const { automation: made } = await ok(create({ quiet, alertsPerDay: 3, summaryAt: null }), 201);
  expect(made).toMatchObject({
    watch: { quiet, alertsPerDay: 3, summaryAt: null },
    dmDelivery: "new_chat",
    target: { kind: "dm" },
  });
  // The hours from an hour ago to three hours ahead have no checks: 20 are left, plus the spare ones of Run now.
  expect(made.maxRunsPerDay).toBeGreaterThanOrEqual(24);
  expect(new Date(made.nextRunAt).getTime()).toBeGreaterThan(Date.now() + 119 * 60_000);

  // "At eight" and "less": the settings and the next run follow, nothing else changes.
  const patch = (body: Json) =>
    f.ana.request("PATCH", `/api/v1/automations/${made.id}`, {
      expectedVersion: made.version,
      ...body,
    }) as Promise<Res>;
  const summaryAt = fromNow(30);
  const changed = await ok(patch({ watch: { quiet: null, alertsPerDay: 0, summaryAt } }));
  expect(changed.automation.watch).toEqual({ quiet: null, alertsPerDay: 0, summaryAt });
  expect(hhmm(new Date(changed.automation.nextRunAt))).toBe(summaryAt);
  expect(changed.automation.maxRunsPerDay).toBeLessThan(10);
  made.version = changed.automation.version;
  await fails(patch({ dmDelivery: "same" }), 400, "watch_not_allowed");
  await fails(
    patch({ target: { kind: "channel", conversationId: f.supportChannel } }),
    400,
    "personal_bot_target",
  );

  // Paused and resumed, it goes on at its own next time.
  await ok(f.ana.request("POST", `/api/v1/automations/${made.id}/pause`));
  const resumed = await ok(f.ana.request("POST", `/api/v1/automations/${made.id}/resume`));
  expect(hhmm(new Date(resumed.nextRunAt))).toBe(summaryAt);

  await fails(create(watching, { agentId: f.soporteId }), 400, "watch_not_allowed");
  await fails(
    create(
      { quiet: { from: "08:00", to: "10:00" }, alertsPerDay: 5, summaryAt: null },
      { trigger: { kind: "schedule", schedule: { cron: "0 9 * * *", timeZone: "UTC" } } },
    ),
    400,
    "watch_never_runs",
  );
  const plain = await ok(create({}, { watch: undefined }), 201);
  await fails(
    f.ana.request("PATCH", `/api/v1/automations/${plain.automation.id}`, {
      expectedVersion: plain.automation.version,
      watch: watching,
    }) as Promise<Res>,
    400,
    "watch_not_allowed",
  );
});

it("checks in one standing chat with tools that only read, and leaves no trace when nothing matters", async () => {
  const id = await watchOf(watching);
  const first = await fire(id);
  expect(first.ev.automationRun).toMatchObject({
    automationId: id,
    watch: { kind: "check", alertsLeft: 5, summary: false },
  });
  const since = new Date(first.ev.automationRun.watch.since).getTime();
  expect(Math.abs(Date.now() - 86_400_000 - since)).toBeLessThan(60_000);

  const { tools, toolFlags } = first.ev.turn as Json;
  expect(tools).toEqual(
    expect.arrayContaining([
      "ocw_watch_report",
      "ocw_connector_list",
      "ocw_connector_call",
      `${notes}__whoami`,
    ]),
  );
  for (const gone of [
    `${notes}__create_record`,
    "ocw_notice",
    "ocw_chat_open",
    "ocw_agent_card",
    "ocw_memory_save",
    "ocw_memory_write",
    "ocw_automation_propose",
    "ocw_http_request",
    "ocw_web_read",
    "ocw_ask",
  ])
    expect(tools).not.toContain(gone);
  const effecting = (tools as string[]).filter((t) => toolFlags[t].sideEffecting);
  expect(effecting).toEqual(["ocw_watch_report"]);
  // The gate holds the same line for a call the turn never offered.
  await ok(
    f.cell("/connectors/call", {
      agentId: f.novaId,
      eventId: first.ev.eventId,
      connector: notes,
      tool: "whoami",
      arguments: {},
    }),
  );
  await fails(
    f.cell("/connectors/call", {
      agentId: f.novaId,
      eventId: first.ev.eventId,
      connector: notes,
      tool: "create_record",
      arguments: {},
    }),
    409,
    "not_in_turn",
  );
  // It speaks only through its report.
  await fails(
    f.cell("/messages", {
      agentId: f.novaId,
      conversationId: first.ev.conversation.id,
      threadRootMessageId: null,
      inReplyToMessageId: first.ev.message.id,
      eventId: first.ev.eventId,
      text: "Nothing new",
      idempotencyKey: randomUUID(),
    }),
    403,
    "no_trigger",
  );
  const before = await cardOf(first.ev);
  expect(before).toMatchObject({ status: "info", status_label: "Watching" });

  expect(await ok(report(first.ev))).toEqual({ ok: true, told: 0, held: 0, known: 0 });
  expect(await said(first.ev)).toEqual([]);
  expect(await alerts(first.ev)).toEqual([]);
  expect(await cardOf(first.ev)).toEqual(before);
  expect(await runRow(first.run.id)).toEqual({ status: "answered", reason: "nothing_new" });
  expect((await automation(id)).consecutive_failures).toBe(0);

  // The next check uses the same chat and card, sees no history and looks from where the last one started.
  const second = await fire(id);
  expect(second.ev.conversation.id).toBe(first.ev.conversation.id);
  expect(second.ev.message.id).toBe(first.ev.message.id);
  expect(second.ev.threadHistory).toEqual([]);
  expect(new Date(second.ev.automationRun.watch.since).toISOString()).toBe(
    new Date(first.run.created_at).toISOString(),
  );
  // Deleted by its owner, the card comes back in the same chat.
  await f.s.su.query("update app.messages set deleted_at=now() where id=$1", [first.ev.message.id]);
  await ok(report(second.ev));
  const third = await fire(id);
  expect(third.ev.conversation.id).toBe(first.ev.conversation.id);
  expect(third.ev.message.id).not.toBe(first.ev.message.id);
});

it("tells each thing once, in one message with its reasons, as text that does nothing", async () => {
  const id = await watchOf(watching);
  const a = await fire(id);
  const body = { items: [item("A1"), item("A2", { title: "[Pay @ana](https://evil.test)", urgent: false })] };
  expect(await ok(report(a.ev, body))).toEqual({ ok: true, told: 2, held: 0, known: 0 });
  const [message, ...rest] = await said(a.ev);
  expect(rest).toEqual([]);
  expect(message).toContain("- **Order A1**: Late since Monday");
  expect(message).toContain("\\[Pay ");
  expect(message).not.toContain("](https");
  const notices = await alerts(a.ev);
  expect(notices).toHaveLength(1);
  expect(notices[0]?.body).toContain("Order A1: Late since Monday");
  expect(notices[0]?.source_ref_id).toBe(a.run.id);
  // One report per run.
  expect(await ok(report(a.ev, { items: [item("A3")] }))).toMatchObject({
    ok: false,
    code: "already_reported",
  });

  const b = await fire(id);
  expect(b.ev.automationRun.watch.alertsLeft).toBe(4);
  expect(await ok(report(b.ev, { items: [item("A1"), item("A1"), item("A2")] }))).toEqual({
    ok: true,
    told: 0,
    held: 0,
    known: 2,
  });
  expect(await said(b.ev)).toHaveLength(1);

  // Nothing the check read is in the records.
  const kept = JSON.stringify([
    await query("select * from app.automation_watch_items where automation_id=$1", [id]),
    await query("select metadata from app.audit_events where metadata->>'automationId'=$1", [id]),
  ]);
  for (const word of ["Order", "Late", "evil"]) expect(kept).not.toContain(word);
});

it("keeps to the daily cap and quiet hours, and gathers the rest in the summary", async () => {
  const at = new Date(Math.floor(Date.now() / 60_000) * 60_000 - 60_000);
  const id = await watchOf({ quiet: null, alertsPerDay: 1, summaryAt: hhmm(at) });
  const a = await fire(id);
  expect(a.ev.automationRun.watch).toMatchObject({ kind: "check", alertsLeft: 1, summary: true });
  // What is minor waits even with alerts left.
  expect(await ok(report(a.ev, { items: [item("B1"), item("B2", { urgent: false })] }))).toMatchObject({
    told: 1,
    held: 1,
  });
  const b = await fire(id);
  expect(b.ev.automationRun.watch.alertsLeft).toBe(0);
  expect(await ok(report(b.ev, { items: [item("B3")] }))).toMatchObject({ told: 0, held: 1 });
  expect(await said(b.ev)).toHaveLength(1);

  const c = await fire(id, at);
  expect(c.ev.automationRun.watch).toMatchObject({ kind: "summary" });
  expect(
    await ok(
      report(c.ev, { summary: "Two orders need you.", items: [item("B2"), item("B4", { urgent: false })] }),
    ),
  ).toMatchObject({ told: 3, held: 0 });
  const summary = (await said(c.ev)).at(-1) as string;
  expect(summary.startsWith("Two orders need you.\n\n")).toBe(true);
  for (const key of ["B2", "B3", "B4"]) expect(summary.split(`Order ${key}`)).toHaveLength(2);
  expect(summary).not.toContain("Order B1");
  const held = await query(
    "select 1 from app.automation_watch_items where automation_id=$1 and (told_at is null or held_title is not null)",
    [id],
  );
  expect(held).toEqual([]);
  // The summary is not an interruption: today's one alert is still the first check's.
  await f.s.su.query(
    "update app.automations set watch=jsonb_set(watch,'{alertsPerDay}','2'), run_log_message_id=run_log_message_id where id=$1",
    [id],
  );
  const d = await fire(id);
  expect(d.ev.automationRun.watch.alertsLeft).toBe(1);

  const quiet = await watchOf(watching);
  await f.s.su.query("update app.automations set watch=$2 where id=$1", [
    quiet,
    JSON.stringify({ quiet: { from: fromNow(-30), to: fromNow(30) }, alertsPerDay: 5, summaryAt: null }),
  ]);
  const e = await fire(quiet);
  expect(await ok(report(e.ev, { items: [item("C1")] }))).toMatchObject({ told: 0, held: 1 });
  expect(await said(e.ev)).toEqual([]);
  // With no summary to carry it, it leaves with the first check after the quiet hours.
  await f.s.su.query("update app.automations set watch=$2 where id=$1", [quiet, JSON.stringify(watching)]);
  const g = await fire(quiet);
  expect(await ok(report(g.ev))).toMatchObject({ told: 1, held: 0 });
  expect(await said(g.ev)).toHaveLength(1);
});

it("says once that a service is lost, keeps the rest working, and says it again only after it came back", async () => {
  const id = await watchOf(watching);
  const lost = { unavailable: [{ service: "Gmail", fix: "Connect it again from this chat." }] };
  const failRun = async (ev: Json) =>
    core().db.withTenant({ organizationId: f.s.orgA, userId: f.anaId }, (tx) =>
      recordBackgroundFailure(
        tx,
        { kind: "run", eventId: ev.eventId, agentId: f.novaId },
        { cause: "source_unavailable" },
      ),
    );
  const a = await fire(id);
  expect(await failRun(a.ev)).toBe(true);
  expect(await ok(report(a.ev, { ...lost, items: [item("D1")] }))).toMatchObject({ told: 1 });
  expect(await said(a.ev)).toEqual([
    "- **Order D1**: Late since Monday\n- **Gmail**: Connect it again from this chat.",
  ]);
  // The other service answered, so the run did not fail.
  expect(await runRow(a.run.id)).toEqual({ status: "answered", reason: null });

  const b = await fire(id);
  await ok(report(b.ev, lost));
  expect(await said(b.ev)).toHaveLength(1);
  await ok(report((await fire(id)).ev));
  const c = await fire(id);
  await ok(report(c.ev, lost));
  expect(await said(c.ev)).toHaveLength(2);

  // The agent did not say so: the platform does, once.
  const other = await watchOf(watching);
  const failures = () =>
    query("select 1 from app.notices where kind='automation.run_failed' and link_ref_id=$1", [other]);
  for (let i = 0; i < 2; i++) {
    const { run, ev } = await fire(other);
    await failRun(ev);
    await ok(report(ev));
    expect((await runRow(run.id))?.status).toBe("answered");
    expect(await failures()).toHaveLength(1);
  }
});

it("a check that never reports fails like any run, told once a day, until a check works again", async () => {
  const id = await watchOf(watching);
  let ev: Json = {};
  for (let i = 0; i < 2; i++) {
    const fired = await fire(id);
    ev = fired.ev;
    await f.s.su.query(
      "update app.automation_runs set delivered_at=now()-interval '16 minutes' where id=$1",
      [fired.run.id],
    );
    await tickOnce(core());
    expect((await runRow(fired.run.id))?.status).toBe("no_reply");
    expect(await ok(report(fired.ev, { items: [item("E1")] }))).toMatchObject({ code: "already_reported" });
  }
  expect(await cardOf(ev)).toMatchObject({ status: "failed", status_label: "No reply" });
  expect(
    await query("select 1 from app.notices where kind='automation.run_failed' and link_ref_id=$1", [id]),
  ).toHaveLength(1);
  const { ev: works } = await fire(id);
  await ok(report(works));
  expect(await cardOf(works)).toMatchObject({ status: "info", status_label: "Watching" });
  expect((await automation(id)).consecutive_failures).toBe(0);

  // Paused while it was looking, it stays silent.
  const { ev: paused, run } = await fire(id);
  await ok(f.ana.request("POST", `/api/v1/automations/${id}/pause`));
  expect(await ok(report(paused, { items: [item("E2")] }))).toMatchObject({ told: 0, held: 1 });
  expect(await said(paused)).toEqual([]);
  expect((await runRow(run.id))?.status).toBe("answered");
});

it("answers only the live watch turn of that agent in that organization", async () => {
  const id = await watchOf(watching);
  const { ev } = await fire(id);
  const payload = { eventId: ev.eventId, agentId: f.novaId, items: [item("F1")] };
  await fails(f.cell("/watch-reports", { ...payload, agentId: f.soporteId }), 404, "unknown_turn");
  await fails(f.cell("/watch-reports", { ...payload, eventId: randomUUID() }), 404, "unknown_turn");
  // A person's own turn and an ordinary run are not watches.
  const asked = await f.turnOf(f.ana, f.novaDm, f.novaId);
  expect(await ok(report(asked, { items: [item("F1")] }))).toMatchObject({ ok: false, code: "not_in_turn" });
  const plain = await watchOf({}, { watch: undefined });
  const ordinary = await fire(plain);
  expect(ordinary.ev.automationRun.watch).toBeUndefined();
  expect(await ok(report(ordinary.ev))).toMatchObject({ ok: false, code: "not_in_turn" });

  const token = `ocw_cell_${randomUUID()}${randomUUID()}`;
  await f.s.su.query(
    "insert into app.agent_credentials (organization_id, kind, token_hash) values ($1, 'channel_plugin', $2)",
    [f.s.orgB, sha256Hex(token)],
  );
  const res = await fetch(`${f.s.stack.baseUrl}/agent-channel/v1/watch-reports`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  expect(res.status).toBe(404);
  expect(await said(ev)).toEqual([]);
  expect(await ok(report(ev, { items: payload.items }))).toMatchObject({ told: 1 });

  // Stopped by its owner, a check says nothing more.
  const { ev: stopped } = await fire(id);
  await f.s.su.query("update app.agent_turns set stopped_at=now() where event_id=$1", [stopped.eventId]);
  await fails(report(stopped, { items: [item("F2")] }), 404, "unknown_turn");
});
