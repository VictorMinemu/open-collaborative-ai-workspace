import { randomUUID } from "node:crypto";
import { AgentChannelEventTypes, automationItemSentence, REMINDER_TOOL_SENTENCES } from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import { tickOnce } from "./runner";

/**
 * 07.24-30 (AGS2-05; D-16, D-17, D-22, D-27, D-34): "N days before a date" on a board. Once a day at the creator's time,
 * each live card whose template date is today + N gets one tainted `automation_item` turn in its own thread (a team
 * bot) or, for a reminder, one notice; keyed per card and date in `automation_conversations`; readability and the
 * automation's daily run budget re-checked at every run; at most 50 cards a run. For a personal bot the board is only a
 * date source (D-34). Real PostgreSQL + Redis + pg-boss through the real tick, `automation.fire` and
 * `automation.item`. Organization A: Víctor Ruiz (admin) owns the "Inspection file" template and the private boards made
 * from it; Sam Lee (standard) reads them and creates the automations; the team bot Atlas is a member of each board;
 * Sam's personal agent Nova is not. Organization B: Eve (admin).
 */

let s: SandboxStack;
let atlasId: string;
let novaId: string;
let novaDm: string;
let templateId: string;

const ZONE = "Europe/Madrid";
const core = () => s.stack.built.core;
const drainFires = () => core().jobs.drain("automation.fire");
const drainItems = () => core().jobs.drain("automation.item");

/** The local wall time (`YYYY-MM-DDTHH:mm`) of `at` in `zone`. */
function localWall(at: Date, zone = ZONE): string {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: zone,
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

/** The local day (`YYYY-MM-DD`) `days` after `at`'s day in `zone`. */
function localDay(at: Date, days = 0, zone = ZONE): string {
  const day = localWall(at, zone).slice(0, 10);
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const q = async (text: string, values: unknown[] = []) => (await s.su.query(text, values)).rows as Json[];
const count = async (text: string, values: unknown[]) => Number((await q(text, values))[0]?.n ?? 0);

interface Board {
  id: string;
  columns: { backlog: string; started: string; done: string; cancelled: string };
}

/** A private board from the "Inspection file" template, read by Sam, with Atlas as a member (and `extraMembers`). */
async function newBoard(name: string, opts: { atlas?: boolean } = {}): Promise<Board> {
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
  if (opts.atlas !== false) members.push({ kind: "agent", id: atlasId });
  for (const member of members) {
    await ok(s.victor.request("POST", `/api/v1/channels/${id}/members`, member) as Promise<Res>);
  }
  const snap = await ok(s.victor.request("GET", `/api/v1/boards/${id}`) as Promise<Res>);
  const byName = (n: string) => (snap.columns as Json[]).find((c) => c.name === n)?.id as string;
  return {
    id,
    columns: {
      backlog: byName("To schedule"),
      started: byName("Scheduled"),
      done: byName("Done"),
      cancelled: byName("Dropped"),
    },
  };
}

/** Sam files a card on `board` with its inspection `date` (in `columnId`, default the first column). */
async function card(board: Board, title: string, date: string, columnId?: string): Promise<string> {
  return (
    await ok(
      s.sam.request("POST", `/api/v1/boards/${board.id}/cards`, {
        clientMessageId: randomUUID(),
        title,
        description: `${title}: check the fire extinguishers.`,
        fields: { inspection: date, site: "Plant 2" },
        ...(columnId ? { columnId } : {}),
      }) as Promise<Res>,
    )
  ).messageId as string;
}

/** An "N days before a date" automation body on `board` (Atlas, an agent turn, 08:00 Madrid, 5 days before). */
const boardDate = (board: Board, extra: Json = {}, schedule: Json = {}): Json => ({
  name: "Inspections soon",
  agentId: atlasId,
  instructions: "Prepare the inspection: confirm the visit and list what to bring.",
  trigger: {
    kind: "schedule",
    schedule: {
      kind: "board_date",
      fieldKey: "inspection",
      offsetDays: 5,
      time: "08:00",
      timeZone: ZONE,
      ...schedule,
    },
  },
  target: { kind: "board", conversationId: board.id },
  maxRunsPerDay: 5,
  ...extra,
});

const createRes = (body: Json, as = s.sam) => as.request("POST", "/api/v1/automations", body) as Promise<Res>;
async function create(body: Json, as = s.sam): Promise<Json> {
  return (await ok(createRes(body, as), 201)).automation as Json;
}

async function fails(res: Promise<Res>, status: number, code: string): Promise<Json> {
  const r = await res;
  expect(r.status, JSON.stringify(r.body)).toBe(status);
  expect((r.body as Json | null)?.error?.code, JSON.stringify(r.body)).toBe(code);
  return (r.body ?? {}) as Json;
}

const automationRow = async (id: string) =>
  (await q("select * from app.automations where id = $1", [id]))[0] as Json;
const runsOf = (automationId: string) =>
  q("select * from app.automation_runs where automation_id = $1 order by created_at, id", [automationId]);
const itemsOf = (automationId: string) =>
  q("select * from app.automation_conversations where automation_id = $1 order by created_at, id", [
    automationId,
  ]);
const boardMessages = (boardId: string) =>
  count("select count(*)::int as n from app.messages where conversation_id = $1", [boardId]);
/** The `agent.automation_item.v1` events of one item on organization A's cell stream. */
const itemEvents = async (itemId: string) =>
  (
    await q(
      "select payload from app.stream_events where stream_id = $1 and type = $2 and payload->'automationItem'->>'itemId' = $3 order by seq",
      [`cell:${s.orgA}`, AgentChannelEventTypes.automationItem, itemId],
    )
  ).map((r) => r.payload as Json);

/**
 * A run of `automationId` scheduled for `at` (a day the test picks), queued and fired through the real
 * `automation.fire` worker, as the tick would have queued it. Returns the run id.
 */
async function fireAt(automationId: string, at: Date): Promise<string> {
  const [run] = await q(
    `insert into app.automation_runs (organization_id, automation_id, trigger, scheduled_for, status)
     values ($1, $2, 'schedule', $3, 'queued') returning id`,
    [s.orgA, automationId, at.toISOString()],
  );
  const runId = run!.id as string;
  await core().db.withTenant({ organizationId: s.orgA }, (tx) =>
    core().jobs.sendInTx(tx, "automation.fire", { organizationId: s.orgA, runId }),
  );
  expect(await drainFires()).toBe(1);
  return runId;
}

const runOf = async (runId: string) =>
  (await q("select * from app.automation_runs where id = $1", [runId]))[0] as Json;

beforeAll(async () => {
  s = await startSandboxStack();
  await s.su.query(
    `insert into app.bot_policies (organization_id, max_automations_per_user) values ($1, 1000)
     on conflict (organization_id) do update set max_automations_per_user = 1000`,
    [s.orgA],
  );
  atlasId = (await s.newBot("Atlas")).id;
  const nova = await ok(s.sam.request("POST", "/api/v1/agents/personal", { name: "Nova" }) as Promise<Res>);
  novaId = nova.agent.id as string;
  novaDm = nova.dmId as string;
  templateId = (
    await ok(
      s.victor.request("POST", "/api/v1/record-templates", {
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
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

// ---------------------------------------------------------------- Task 1: the tracer

describe("five days before each inspection, the agent works on that card in its thread (D-17, D-27)", () => {
  it("Sam's Inspections board has a template date field 'inspection'; an agent_turn automation board_date offset 5 at 08:00 fires daily; each live card dated today + 5 gets one automation_item turn in its own thread, tainted as automation content", async () => {
    const board = await newBoard("inspections");
    const a = await create(boardDate(board));
    expect(a).toMatchObject({
      actionKind: "agent_turn",
      schedule: { kind: "board_date", fieldKey: "inspection", offsetDays: 5, time: "08:00", timeZone: ZONE },
      target: { kind: "board", conversationId: board.id },
    });
    expect(a.target.columnId).toBeUndefined();
    expect(await automationRow(a.id)).toMatchObject({
      schedule_kind: "board_date",
      schedule_cron: "0 8 * * *",
      board_date_field: "inspection",
      board_date_offset_days: 5,
      target_kind: "board",
      conversation_id: board.id,
      board_column_id: null,
      time_zone: ZONE,
    });
    // The next run is the next 08:00 in Madrid.
    const scheduledFor = new Date(a.nextRunAt as string);
    expect(localWall(scheduledFor).slice(11)).toBe("08:00");
    expect(scheduledFor.getTime()).toBeGreaterThan(Date.now());

    const due = localDay(scheduledFor, 5);
    const cardA = await card(board, "Boiler room", due);
    const cardB = await card(board, "Roof access", localDay(scheduledFor, 6));
    const cardC = await card(board, "Old warehouse", due, board.columns.done);
    const messagesBefore = await boardMessages(board.id);

    // The tick at 08:00 Madrid queues the run; its fire opens one item for A, in the board, on A's card.
    expect(await tickOnce(core(), scheduledFor)).toMatchObject({ fired: 1 });
    expect(await drainFires()).toBe(1);
    const [run, ...moreRuns] = await runsOf(a.id);
    expect(moreRuns).toEqual([]);
    expect(run).toMatchObject({ trigger: "schedule", status: "answered", reason: null });
    const items = await itemsOf(a.id);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      run_id: run!.id,
      conversation_id: board.id,
      root_message_id: cardA,
      status: "queued",
    });
    expect(items[0]!.external_key_hash).toMatch(/^[0-9a-f]{64}$/u);
    // Nothing for B (a day later) or C (done); the platform posted nothing in the board.
    expect(items.map((i) => i.root_message_id)).not.toContain(cardB);
    expect(items.map((i) => i.root_message_id)).not.toContain(cardC);
    expect(await boardMessages(board.id)).toBe(messagesBefore);

    // One ids-only job; its turn is Atlas's, in A's thread, tainted from its first call.
    expect(await drainItems()).toBe(1);
    const [ev, ...moreEvents] = await itemEvents(items[0]!.id as string);
    expect(moreEvents).toEqual([]);
    expect(ev!.conversation).toMatchObject({ id: board.id, kind: "channel" });
    expect(ev!.thread.rootMessageId).toBe(cardA);
    expect(ev!.message).toMatchObject({
      id: cardA,
      text: automationItemSentence("Inspections soon"),
      author: { kind: "user", id: s.samId },
    });
    const text = ev!.automationItem.item.text as string;
    expect(text.startsWith(`Inspection: ${due}`)).toBe(true);
    expect(text).toContain("Boiler room: check the fire extinguishers.");
    expect(ev!.automationItem.item.title).toBe("Boiler room");
    const [turn] = await q("select * from app.agent_turns where event_id = $1", [ev!.eventId]);
    expect(turn).toMatchObject({
      origin_kind: "automation_item",
      origin_ref: a.id,
      user_id: s.samId,
      agent_id: atlasId,
      conversation_id: board.id,
      message_id: cardA,
      tainted: true,
    });
    expect((await itemsOf(a.id))[0]).toMatchObject({ status: "delivered", agent_event_id: ev!.eventId });
    expect(await boardMessages(board.id)).toBe(messagesBefore);

    // The run's audit and the item's carry ids only.
    const audits = await q(
      "select metadata from app.audit_events where metadata->>'automationId' = $1 and action like 'automation.%'",
      [a.id],
    );
    expect(JSON.stringify(audits)).not.toContain("Boiler room");
    expect(JSON.stringify(audits)).not.toContain(due);
  });

  it("a re-run that day doubles nothing (automation_conversations key card:<cardMessageId>:<date>)", async () => {
    const board = await newBoard("inspections-rerun");
    const a = await create(boardDate(board));
    const now = new Date();
    await card(board, "Boiler room", localDay(now, 5));
    const runId = await fireAt(a.id, now);
    expect(await runOf(runId)).toMatchObject({ status: "answered" });
    expect(await itemsOf(a.id)).toHaveLength(1);
    expect(await drainItems()).toBe(1);

    // The same run fired again (a retried job after its row went back to queued): no row, no job.
    await s.su.query("update app.automation_runs set status = 'queued', answered_at = null where id = $1", [
      runId,
    ]);
    await core().db.withTenant({ organizationId: s.orgA }, (tx) =>
      core().jobs.sendInTx(tx, "automation.fire", { organizationId: s.orgA, runId }),
    );
    expect(await drainFires()).toBe(1);
    expect(await itemsOf(a.id)).toHaveLength(1);
    expect(await drainItems()).toBe(0);
    // A second run that same day (another instant) finds the same key: nothing new either.
    await fireAt(a.id, new Date(now.getTime() + 60_000));
    expect(await itemsOf(a.id)).toHaveLength(1);
    expect(await drainItems()).toBe(0);
  });

  it("a second run the same day is skipped runs_per_day; the next local day runs again", async () => {
    const board = await newBoard("inspections-budget");
    const a = await create(boardDate(board, { maxRunsPerDay: 1 }));
    const now = new Date();
    const first = await card(board, "Boiler room", localDay(now, 5));
    const firstRun = await fireAt(a.id, now);
    expect(await runOf(firstRun)).toMatchObject({ status: "answered" });
    expect(await itemsOf(a.id)).toHaveLength(1);
    await drainItems();

    // Run now that day: the service's own budget refuses it before any fire.
    const manual = await ok(s.sam.request("POST", `/api/v1/automations/${a.id}/run`) as Promise<Res>, 202);
    expect(await runOf(manual.runId as string)).toMatchObject({ status: "skipped", reason: "runs_per_day" });
    // A second scheduled run that same local day reaches the fire: decideBoardDate counts today's runs under the
    // automation's lock and skips it, reading no card (a new due card stays untouched).
    await card(board, "Roof access", localDay(now, 5));
    const second = await fireAt(a.id, new Date(now.getTime() + 60_000));
    expect(await runOf(second)).toMatchObject({ status: "skipped", reason: "runs_per_day" });
    expect((await itemsOf(a.id)).map((i) => i.root_message_id)).toEqual([first]);
    expect(await drainItems()).toBe(0);

    // The next local day: the day's runs are yesterday's, and the run goes through.
    await s.su.query(
      "update app.automation_runs set created_at = created_at - interval '1 day' where automation_id = $1",
      [a.id],
    );
    const next = await fireAt(a.id, new Date(now.getTime() + 24 * 3_600_000));
    expect(await runOf(next)).toMatchObject({ status: "answered" });
    expect(await itemsOf(a.id)).toHaveLength(2);
  });

  it("a card moved to a new date fires again for the new date", async () => {
    const board = await newBoard("inspections-moved");
    const a = await create(boardDate(board));
    const now = new Date();
    const moved = await card(board, "Boiler room", localDay(now, 5));
    await fireAt(a.id, now);
    expect((await itemsOf(a.id)).map((i) => i.root_message_id)).toEqual([moved]);

    // Sam moves the inspection one day later; tomorrow's run (tomorrow + 5) wakes Atlas on the card again.
    const [{ version } = {}] = await q("select version from app.board_cards where message_id = $1", [moved]);
    await ok(
      s.sam.request("PATCH", `/api/v1/boards/${board.id}/cards/${moved}`, {
        expectedVersion: version,
        fields: { inspection: localDay(now, 6), site: "Plant 2" },
      }) as Promise<Res>,
    );
    await fireAt(a.id, new Date(now.getTime() + 24 * 3_600_000));
    const items = await itemsOf(a.id);
    expect(items.map((i) => i.root_message_id)).toEqual([moved, moved]);
    expect(new Set(items.map((i) => i.external_key_hash)).size).toBe(2);
  });
});

// ---------------------------------------------------------------- Task 2: personal bots, reminders, limits

const NOTE = "Bring the extinguisher checklist.";

/** A reminder "N days before a date" body for Sam's Nova on `board`. */
const dateReminder = (board: Board, extra: Json = {}, schedule: Json = {}): Json => ({
  name: "Inspections soon",
  agentId: novaId,
  actionKind: "reminder",
  reminderNote: NOTE,
  trigger: {
    kind: "schedule",
    schedule: {
      kind: "board_date",
      fieldKey: "inspection",
      offsetDays: 5,
      time: "08:00",
      timeZone: ZONE,
      ...schedule,
    },
  },
  target: { kind: "board", conversationId: board.id },
  ...extra,
});

/** Sam's `reminder` notices written for the runs of `automationId`. */
const remindersOf = (automationId: string, userId = s.samId) =>
  q(
    `select n.* from app.notices n join app.automation_runs r on r.id = n.source_ref_id
      where n.user_id = $1 and n.kind = 'reminder' and r.automation_id = $2 order by n.created_at, n.id`,
    [userId, automationId],
  );
const turnsOf = (automationId: string) =>
  q("select * from app.agent_turns where origin_ref = $1", [automationId]);
const patch = (id: string, body: Json, as = s.sam) =>
  as.request("PATCH", `/api/v1/automations/${id}`, body) as Promise<Res>;

describe("a personal bot's board is only a date source; reminders per card (D-16, D-34)", () => {
  it("a reminder board_date writes one reminder notice per card (dedupe run:<runId>:card:<cardMessageId>)", async () => {
    const board = await newBoard("inspections-reminder", { atlas: false });
    const a = await create(dateReminder(board));
    expect(a).toMatchObject({ actionKind: "reminder", target: { kind: "board", conversationId: board.id } });
    const now = new Date();
    const due = localDay(now, 5);
    const first = await card(board, "Boiler room", due);
    const second = await card(board, "Roof access", due);
    const messagesBefore = await boardMessages(board.id);
    await drainItems(); // the earlier tests' pending items

    const runId = await fireAt(a.id, now);
    expect(await runOf(runId)).toMatchObject({ status: "answered", reason: null });
    const notices = await remindersOf(a.id);
    expect(notices).toHaveLength(2);
    expect(notices.map((n) => n.dedupe_key).sort()).toEqual(
      [`run:${runId}:card:${first}`, `run:${runId}:card:${second}`].sort(),
    );
    for (const n of notices) {
      expect(n.title).toBe("Reminder «Inspections soon»");
      expect(n.link_kind).toBeNull();
    }
    const bodies = notices.map((n) => n.body as string).sort();
    expect(bodies[0]!.startsWith(`Boiler room · Inspection: ${due}`)).toBe(true);
    expect(bodies[1]!.startsWith(`Roof access · Inspection: ${due}`)).toBe(true);
    for (const b of bodies) expect(b.endsWith(NOTE)).toBe(true);
    // No turn, no job, nothing in the board; the keyed rows are already delivered and carry no root.
    expect(await drainItems()).toBe(0);
    expect(await turnsOf(a.id)).toEqual([]);
    expect(await boardMessages(board.id)).toBe(messagesBefore);
    const items = await itemsOf(a.id);
    expect(items).toHaveLength(2);
    for (const i of items) expect(i).toMatchObject({ status: "delivered", root_message_id: null });

    // The same run retried writes none.
    await s.su.query("update app.automation_runs set status = 'queued', answered_at = null where id = $1", [
      runId,
    ]);
    await core().db.withTenant({ organizationId: s.orgA }, (tx) =>
      core().jobs.sendInTx(tx, "automation.fire", { organizationId: s.orgA, runId }),
    );
    expect(await drainFires()).toBe(1);
    expect(await remindersOf(a.id)).toHaveLength(2);
    expect(await itemsOf(a.id)).toHaveLength(2);
  });

  it("createReminder with boardId creates a board_date reminder; a board only with board_date", async () => {
    const board = await newBoard("inspections-create-reminder", { atlas: false });
    const schedule = {
      kind: "board_date",
      fieldKey: "inspection",
      offsetDays: 3,
      time: "09:00",
      timeZone: ZONE,
    };
    const make = (input: Json) =>
      core().db.withTenant({ organizationId: s.orgA, userId: s.samId }, (tx) =>
        s.stack.built.automation.reminders.create(tx, { userId: s.samId }, {
          agentId: novaId,
          name: "Inspection reminder",
          note: NOTE,
          ...input,
        } as never),
      );
    const out = await make({ schedule, boardId: board.id });
    expect(await automationRow(out.automationId)).toMatchObject({
      action_kind: "reminder",
      instructions: "",
      reminder_note: NOTE,
      schedule_kind: "board_date",
      board_date_field: "inspection",
      board_date_offset_days: 3,
      target_kind: "board",
      conversation_id: board.id,
      board_column_id: null,
    });
    await expect(
      make({ schedule: { kind: "cron", cron: "0 9 * * *", timeZone: ZONE }, boardId: board.id }),
    ).rejects.toMatchObject({ statusCode: 400, code: "reminder_not_allowed" });
    await expect(make({ schedule })).rejects.toMatchObject({ statusCode: 400, code: "reminder_not_allowed" });
  });

  it("the creator lost access to the board → the run is skipped board_not_readable", async () => {
    const board = await newBoard("inspections-lost", { atlas: false });
    const a = await create(dateReminder(board));
    const now = new Date();
    await card(board, "Boiler room", localDay(now, 5));
    await s.su.query(
      "delete from app.conversation_members where conversation_id = $1 and member_kind = 'user' and member_id = $2",
      [board.id, s.samId],
    );
    const runId = await fireAt(a.id, now);
    expect(await runOf(runId)).toMatchObject({ status: "skipped", reason: "board_not_readable" });
    expect(await itemsOf(a.id)).toEqual([]);
    expect(await remindersOf(a.id)).toEqual([]);
  });

  it("51 due cards → 50 handled (lowest ranks), the rest on the next day's run", async () => {
    const board = await newBoard("inspections-cap");
    const a = await create(boardDate(board));
    const now = new Date();
    const due = localDay(now, 5);
    for (let i = 0; i < 51; i += 1) await card(board, `Site ${i}`, due);
    const ranked = (
      await q(`select message_id from app.board_cards where conversation_id = $1 order by rank collate "C"`, [
        board.id,
      ])
    ).map((r) => r.message_id as string);
    expect(ranked).toHaveLength(51);

    await fireAt(a.id, now);
    const handled = (await itemsOf(a.id)).map((i) => i.root_message_id as string);
    expect(handled).toHaveLength(50);
    expect(new Set(handled)).toEqual(new Set(ranked.slice(0, 50)));
    expect(await drainItems()).toBe(50);

    const next = await fireAt(a.id, new Date(now.getTime() + 24 * 3_600_000));
    expect(await runOf(next)).toMatchObject({ status: "answered" });
    const all = (await itemsOf(a.id)).map((i) => i.root_message_id as string);
    expect(all).toHaveLength(51);
    expect(all[50]).toBe(ranked[50]);
  }, 120_000);

  it("an unknown field key → 400 board_date_field_unknown on create and update; an unreadable board → board_not_readable; offset 61 → 400", async () => {
    const board = await newBoard("inspections-validate");
    await fails(createRes(boardDate(board, {}, { fieldKey: "site" })), 400, "board_date_field_unknown");
    await fails(createRes(boardDate(board, {}, { fieldKey: "nope" })), 400, "board_date_field_unknown");
    await fails(createRes(dateReminder(board, {}, { fieldKey: "nope" })), 400, "board_date_field_unknown");
    const a = await create(boardDate(board));
    await fails(
      patch(a.id, {
        expectedVersion: a.version,
        trigger: {
          kind: "schedule",
          schedule: { kind: "board_date", fieldKey: "notes", offsetDays: 5, time: "08:00", timeZone: ZONE },
        },
      }),
      400,
      "board_date_field_unknown",
    );
    // A board Sam does not read (Víctor's own), and one that does not exist, answer the same.
    const hidden = (
      await ok(
        s.victor.request("POST", "/api/v1/channels", {
          name: "inspections-hidden",
          layout: "board",
          visibility: "private",
          templateId,
        }) as Promise<Res>,
      )
    ).id as string;
    const hiddenBoard: Board = { id: hidden, columns: board.columns };
    await fails(createRes(dateReminder(hiddenBoard)), 400, "board_not_readable");
    await fails(createRes(boardDate(hiddenBoard)), 400, "board_not_readable");
    await fails(
      createRes(dateReminder({ id: randomUUID(), columns: board.columns })),
      400,
      "board_not_readable",
    );
    const r = await createRes(boardDate(board, {}, { offsetDays: 61 }));
    expect(r.status, JSON.stringify(r.body)).toBe(400);
  });

  it("a personal bot's board_date agent_turn is created for its owner (the board is only the source, D-34)", async () => {
    const board = await newBoard("inspections-nova", { atlas: false });
    const body = boardDate(board, { agentId: novaId });
    const a = await create(body);
    expect(a).toMatchObject({
      actionKind: "agent_turn",
      target: { kind: "board", conversationId: board.id },
    });
    expect(a.target.columnId).toBeUndefined();
    expect(await automationRow(a.id)).toMatchObject({ dm_delivery: "same", board_column_id: null });
    // Nova is still not a member of the board.
    expect(
      await count(
        "select count(*)::int as n from app.conversation_members where conversation_id = $1 and member_kind = 'agent' and member_id = $2",
        [board.id, novaId],
      ),
    ).toBe(0);

    // Alex reads the board but not Sam's Nova.
    await ok(
      s.victor.request("POST", `/api/v1/channels/${board.id}/members`, {
        kind: "user",
        id: s.alexId,
      }) as Promise<Res>,
    );
    await fails(createRes(body, s.alex), 400, "agent_unavailable");
    // Nova with a board target on a cron schedule (a column) is still refused.
    await fails(
      createRes({
        ...body,
        trigger: { kind: "schedule", schedule: { kind: "cron", cron: "0 8 * * *", timeZone: ZONE } },
        target: { kind: "board", conversationId: board.id, columnId: board.columns.backlog },
      }),
      400,
      "personal_bot_target",
    );
    // A team bot's reminder stays refused; a team bot on a board it is not a member of stays agent_not_member.
    await fails(createRes(dateReminder(board, { agentId: atlasId })), 400, "reminder_not_allowed");
    await fails(createRes(boardDate(board)), 400, "agent_not_member");

    // Nova's run passes the decision and creates nothing in the board.
    const messagesBefore = await boardMessages(board.id);
    const now = new Date();
    await card(board, "Boiler room", localDay(now, 5));
    const runId = await fireAt(a.id, now);
    expect(await runOf(runId)).toMatchObject({ status: "answered", reason: null });
    expect(await boardMessages(board.id)).toBe(messagesBefore + 1); // only Sam's card
    expect(
      await count(
        "select count(*)::int as n from app.automation_conversations where automation_id = $1 and conversation_id = $2",
        [a.id, board.id],
      ),
    ).toBe(0);
  });

  it("cross-tenant: org A's board id from org B reads as board_not_readable; dueBoardCards in org B finds nothing", async () => {
    const board = await newBoard("inspections-tenant");
    await card(board, "Boiler room", localDay(new Date(), 5));
    const eveBot = (
      await ok(s.eve.request("POST", "/api/v1/agents/personal", { name: "Quill" }) as Promise<Res>)
    ).agent.id as string;
    await fails(createRes(dateReminder(board, { agentId: eveBot }), s.eve), 400, "board_not_readable");
    await fails(createRes(boardDate(board, { agentId: eveBot }), s.eve), 400, "board_not_readable");
    const { dueBoardCards } = await import("../chat");
    const rows = await core().db.withTenant({ organizationId: s.orgB }, (tx) =>
      dueBoardCards(tx, {
        boardId: board.id,
        fieldKey: "inspection",
        date: localDay(new Date(), 30),
        from: localDay(new Date()),
        limit: 50,
      }),
    );
    expect(rows).toEqual([]);
    // The same call in org A sees the card.
    const own = await core().db.withTenant({ organizationId: s.orgA }, (tx) =>
      dueBoardCards(tx, {
        boardId: board.id,
        fieldKey: "inspection",
        date: localDay(new Date(), 30),
        from: localDay(new Date()),
        limit: 50,
      }),
    );
    expect(own).toHaveLength(1);
  });
});

// ---------------------------------------------------------------- Task 3: target options and proposals

describe("target options list date fields; a personal agent's date proposal is decided by its owner (D-17, D-19, D-34)", () => {
  const options = (agentId: string, as = s.sam) =>
    ok(as.request("GET", `/api/v1/automations/target-options?agentId=${agentId}`) as Promise<Res>);

  it("target-options lists dateFields for readable boards", async () => {
    const board = await newBoard("inspections-options");
    const noAtlas = await newBoard("inspections-options-no-atlas", { atlas: false });
    const plain = (
      await ok(
        s.victor.request("POST", "/api/v1/channels", {
          name: "plain-board",
          layout: "board",
          visibility: "private",
        }) as Promise<Res>,
      )
    ).id as string;
    await ok(
      s.victor.request("POST", `/api/v1/channels/${plain}/members`, {
        kind: "user",
        id: s.samId,
      }) as Promise<Res>,
    );
    const hidden = (
      await ok(
        s.victor.request("POST", "/api/v1/channels", {
          name: "inspections-options-hidden",
          layout: "board",
          visibility: "private",
          templateId,
        }) as Promise<Res>,
      )
    ).id as string;

    const team = new Map(
      ((await options(atlasId)).conversations as Json[]).map((c) => [c.conversationId, c]),
    );
    expect(team.get(board.id)).toMatchObject({
      layout: "board",
      disabledReason: null,
      dateFields: [{ key: "inspection", label: "Inspection" }],
    });
    expect(team.get(noAtlas.id)?.disabledReason).toBe("agent_not_member");
    expect(team.get(plain)?.dateFields).toBeUndefined();
    expect(team.has(hidden)).toBe(false);

    const personal = (await options(novaId)).conversations as Json[];
    const byId = new Map(personal.map((c) => [c.conversationId, c]));
    for (const id of [board.id, noAtlas.id]) {
      expect(byId.get(id)).toMatchObject({
        layout: "board",
        disabledReason: null,
        columns: [],
        dateFields: [{ key: "inspection", label: "Inspection" }],
      });
    }
    expect(byId.has(plain)).toBe(false);
    expect(byId.has(hidden)).toBe(false);
    expect(personal.every((c) => c.layout === "board" && (c.dateFields as Json[]).length > 0)).toBe(true);
  });

  /** Sam writes to Nova in their DM; Nova's delivered turn, as the proposal entry point reads it. */
  async function novaTurn() {
    const ev = await s.turnOf(s.sam, novaDm, novaId);
    return {
      eventId: ev.eventId as string,
      agentId: novaId,
      userId: s.samId,
      conversationId: novaDm,
      messageId: ev.message.id as string,
    };
  }
  const proposeAs = (
    turn: Awaited<ReturnType<typeof novaTurn>>,
    input: Json,
    orgId = s.orgA,
    userId = s.samId,
  ) =>
    core().db.withTenant({ organizationId: orgId, userId }, (tx) =>
      s.stack.built.automation.proposals.propose(tx, {
        turn,
        input: { eventId: turn.eventId, agentId: turn.agentId, target: { kind: "dm" }, ...input } as never,
      }),
    );
  const dateProposal = (boardId: string, fieldKey = "inspection"): Json => ({
    name: "Prepare inspections",
    instructions: "List what to bring to each inspection.",
    action: "agent_turn",
    schedule: { kind: "board_date", fieldKey, offsetDays: 5, time: "08:00", timeZone: ZONE },
    boardId,
  });
  const refusals = (eventId: string) =>
    q(
      "select metadata from app.audit_events where action = 'automation.proposal_refused' and metadata->>'eventId' = $1",
      [eventId],
    );

  it("a personal bot's board_date agent_turn draft is proposed, decided by its owner and applied", async () => {
    const board = await newBoard("inspections-proposal", { atlas: false });
    const turn = await novaTurn();
    const out = (await proposeAs(turn, dateProposal(board.id))) as Json;
    expect(out).toMatchObject({ ok: true, approvalId: expect.any(String) });
    const [request] = await q("select * from app.approval_requests where id = $1", [out.approvalId]);
    // Only Sam decides it: Alex (who reads the board) cannot.
    await ok(
      s.victor.request("POST", `/api/v1/channels/${board.id}/members`, {
        kind: "user",
        id: s.alexId,
      }) as Promise<Res>,
    );
    const alexDecides = (await s.alex.request("POST", `/api/v1/approvals/${out.approvalId}/decision`, {
      outcome: "approved",
      actionHash: request!.action_hash,
    })) as Res;
    expect(alexDecides.status).toBeGreaterThanOrEqual(400);
    const decided = await ok(
      s.sam.request("POST", `/api/v1/approvals/${out.approvalId}/decision`, {
        outcome: "approved",
        actionHash: request!.action_hash,
      }) as Promise<Res>,
    );
    expect(decided.status).toBe("applied");
    const [draft] = await q(
      "select d.* from app.automation_drafts d join app.approval_requests r on r.resource_id = d.id where r.id = $1",
      [out.approvalId],
    );
    expect(await automationRow(draft!.automation_id as string)).toMatchObject({
      action_kind: "agent_turn",
      agent_id: novaId,
      run_as_user_id: s.samId,
      schedule_kind: "board_date",
      board_date_field: "inspection",
      target_kind: "board",
      conversation_id: board.id,
      board_column_id: null,
    });
    expect(
      await count(
        "select count(*)::int as n from app.conversation_members where conversation_id = $1 and member_kind = 'agent' and member_id = $2",
        [board.id, novaId],
      ),
    ).toBe(0);
  });

  it("proposal refusals: an unreadable board, an unknown field, another organization's board", async () => {
    const board = await newBoard("inspections-proposal-refused", { atlas: false });
    const hidden = (
      await ok(
        s.victor.request("POST", "/api/v1/channels", {
          name: "inspections-proposal-hidden",
          layout: "board",
          visibility: "private",
          templateId,
        }) as Promise<Res>,
      )
    ).id as string;
    const draftsBefore = await count(
      "select count(*)::int as n from app.automation_drafts where agent_id = $1",
      [novaId],
    );

    const t1 = await novaTurn();
    expect(await proposeAs(t1, dateProposal(hidden))).toMatchObject({
      ok: false,
      code: "board_not_readable",
      sentence: REMINDER_TOOL_SENTENCES.board_not_readable,
    });
    const t2 = await novaTurn();
    expect(await proposeAs(t2, dateProposal(board.id, "notes"))).toMatchObject({
      ok: false,
      code: "board_date_field_unknown",
      sentence: REMINDER_TOOL_SENTENCES.board_date_field_unknown,
    });
    const t3 = await novaTurn();
    expect(await proposeAs(t3, dateProposal(randomUUID()))).toMatchObject({
      ok: false,
      code: "board_not_readable",
    });
    expect(
      await count("select count(*)::int as n from app.automation_drafts where agent_id = $1", [novaId]),
    ).toBe(draftsBefore);
    for (const [t, reason] of [
      [t1, "board_not_readable"],
      [t2, "board_date_field_unknown"],
      [t3, "board_not_readable"],
    ] as const) {
      const [audit, ...more] = await refusals(t.eventId);
      expect(more).toEqual([]);
      expect(audit!.metadata).toMatchObject({ reason, eventId: t.eventId });
      expect(JSON.stringify(audit!.metadata)).not.toContain("inspection");
    }

    // Org B's personal agent proposing on org A's board reads the same as an unreadable board.
    const eve = await ok(s.eve.request("POST", "/api/v1/agents/personal", { name: "Wren" }) as Promise<Res>);
    // Org A's cell never carries org B's turns: the turn as the entry point reads it (the refusal reads no message).
    const eveTurn = {
      eventId: randomUUID(),
      agentId: eve.agent.id as string,
      userId: s.eveId,
      conversationId: eve.dmId as string,
      messageId: randomUUID(),
    };
    expect(await proposeAs(eveTurn, dateProposal(board.id), s.orgB, s.eveId)).toMatchObject({
      ok: false,
      code: "board_not_readable",
    });
  });
});
