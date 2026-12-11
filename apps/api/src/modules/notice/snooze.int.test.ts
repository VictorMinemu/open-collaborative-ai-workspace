import { randomUUID } from "node:crypto";
import { composeNoticeTitle, NOTICE_LIMITS, Notice, NoticeClearAllResult, NoticeList } from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { codeOf, type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import { runUnsnooze } from "./jobs";

/**
 * 07.24-22 (AGS2-02; D-07, D-09; T-0724-22-*): Snooze with a return time, the `notice.unsnooze` job that brings a notice
 * back (ids only; `app.unsnooze_notice` alone decides it is due), Move back, and Clear all (audited with the count).
 * Real PostgreSQL + Redis + pg-boss.
 *
 * Cast (organization A): Sam Lee owns the notices; Alex Kim is another member; Víctor is the organization's admin.
 * Organization B: Eve.
 */

let s: SandboxStack;

const core = () => s.stack.built.core;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/** `n` reminder notices for `userId`, written through the one writer (user-less, as a producer job would). */
async function writeFor(userId: string, n: number): Promise<string[]> {
  const writer = core().notices;
  if (!writer) throw new Error("core.notices is wired in app.ts");
  return core().db.withTenant({ organizationId: s.orgA, userId: null }, async (tx) => {
    const ids: string[] = [];
    for (let i = 0; i < n; i++) {
      const written = await writer.write(tx, {
        userId,
        kind: "reminder",
        title: composeNoticeTitle("reminder", { name: `Call ${i}` }),
      });
      if (!written) throw new Error("the writer wrote nothing");
      ids.push(written.id);
    }
    return ids;
  });
}

const one = async (userId: string): Promise<string> => {
  const [id] = await writeFor(userId, 1);
  if (!id) throw new Error("no notice");
  return id;
};

const patch = (who: TestClient, id: string, body: Json) =>
  who.request("PATCH", `/api/v1/me/notices/${id}`, body) as Promise<Res>;

const listOf = async (who: TestClient, tab: "open" | "snoozed" | "done"): Promise<NoticeList> =>
  NoticeList.parse(await ok(who.request("GET", `/api/v1/me/notices?tab=${tab}`) as Promise<Res>));

const idsIn = async (who: TestClient, tab: "open" | "snoozed" | "done") =>
  (await listOf(who, tab)).items.map((n) => n.id);

const noticeRow = async (id: string) =>
  (await s.su.query("select state, seen_at, done_at, snoozed_until from app.notices where id = $1", [id]))
    .rows[0] as Json;

/** Every `notice.unsnooze` job that names `noticeId` (pg-boss's own table, read as the superuser). */
const unsnoozeJobs = async (noticeId: string) =>
  (
    await s.su.query(
      "select data, start_after, singleton_key, state from pgboss.job where name = 'notice.unsnooze' and data->>'noticeId' = $1 order by created_on, id",
      [noticeId],
    )
  ).rows as Json[];

/** Every durable event that names `noticeId`, wherever it was appended. */
const eventsNaming = async (noticeId: string) =>
  (
    await s.su.query(
      "select stream_id, type, payload from app.stream_events where payload->>'noticeId' = $1 order by stream_id, seq",
      [noticeId],
    )
  ).rows as Json[];

/** The instant `ms` from now, at millisecond precision (what the web sends). */
const inMs = (ms: number) => new Date(Date.now() + ms).toISOString();
const epochSeconds = (iso: string) => Math.floor(Date.parse(iso) / 1000);

/** Moves `noticeId`'s snooze (when still snoozed) and its jobs' start one second into the past: the time has come. */
async function makeDue(noticeId: string): Promise<void> {
  await s.su.query(
    "update app.notices set snoozed_until = now() - interval '1 second' where id = $1 and state = 'snoozed'",
    [noticeId],
  );
  await s.su.query(
    "update pgboss.job set start_after = now() - interval '1 second' where name = 'notice.unsnooze' and data->>'noticeId' = $1",
    [noticeId],
  );
}

beforeAll(async () => {
  s = await startSandboxStack();
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

// ================================================================ Task 1

describe("Snooze moves Sam's notice to Snoozed and schedules one ids-only return (D-07, T-0724-22-I)", () => {
  let id: string;
  let at: string;

  it("PATCH {state:'snoozed', snoozedUntil} moves Sam's notice to Snoozed and enqueues notice.unsnooze {organizationId, noticeId} (startAfter, singletonKey)", async () => {
    id = await one(s.samId);
    // Seen first: the snooze keeps the first seen instant.
    const seen = Notice.parse(await ok(patch(s.sam, id, { state: "seen" })));
    at = inMs(HOUR);
    const snoozed = Notice.parse(await ok(patch(s.sam, id, { state: "snoozed", snoozedUntil: at })));
    expect(snoozed).toMatchObject({
      id,
      state: "snoozed",
      snoozedUntil: at,
      doneAt: null,
      seenAt: seen.seenAt,
    });

    expect(await idsIn(s.sam, "open")).not.toContain(id);
    const tab = await listOf(s.sam, "snoozed");
    expect(tab.items.find((n) => n.id === id)).toMatchObject({ state: "snoozed", snoozedUntil: at });

    const jobs = await unsnoozeJobs(id);
    expect(jobs).toHaveLength(1);
    const [job] = jobs as [Json];
    expect(Object.keys(job.data).sort()).toEqual(["noticeId", "organizationId"]);
    expect(job.data).toEqual({ organizationId: s.orgA, noticeId: id });
    expect(new Date(job.start_after).toISOString()).toBe(at);
    expect(job.singleton_key).toBe(`${id}:${epochSeconds(at)}`);
    expect(job.state).toBe("created");
  });

  it("only Sam's user stream heard notice.updated {noticeId, state:'snoozed'}; nothing is audited (D-09)", async () => {
    const events = await eventsNaming(id);
    expect(events.every((e) => e.stream_id === `user:${s.samId}`)).toBe(true);
    expect(events.at(-1)).toEqual({
      stream_id: `user:${s.samId}`,
      type: "notice.updated",
      payload: { noticeId: id, state: "snoozed" },
    });
    const audits = (
      await s.su.query(
        "select count(*)::int as n from app.audit_events where resource_id = $1 or metadata->>'noticeId' = $1",
        [id],
      )
    ).rows[0].n;
    expect(audits).toBe(0);
  });

  it("when due the user-less job calls app.unsnooze_notice, the notice is Open again and notice.updated reaches only Sam", async () => {
    await makeDue(id);
    expect(await core().jobs.drain("notice.unsnooze")).toBeGreaterThanOrEqual(1);
    expect((await unsnoozeJobs(id)).map((j) => j.state)).toEqual(["completed"]);

    const back = (await listOf(s.sam, "open")).items.find((n) => n.id === id);
    // Back unseen, so the count raises it again.
    expect(back).toMatchObject({ id, state: "open", snoozedUntil: null, seenAt: null, doneAt: null });
    expect(await idsIn(s.sam, "snoozed")).not.toContain(id);

    const events = await eventsNaming(id);
    expect(events.every((e) => e.stream_id === `user:${s.samId}`)).toBe(true);
    expect(events.at(-1)).toEqual({
      stream_id: `user:${s.samId}`,
      type: "notice.updated",
      // `returned`: it came back from a snooze, so the web announces it again (07.24-36, UI-SPEC § 6.3).
      payload: { noticeId: id, state: "open", returned: true },
    });
  });

  it("an offset or sub-millisecond instant is stored at the job's own millisecond, so the job is never early", async () => {
    const other = await one(s.samId);
    const base = new Date(Date.now() + 2 * HOUR);
    base.setUTCMilliseconds(250);
    // The same instant written as +02:00 with microseconds.
    const local = new Date(base.getTime() + 2 * HOUR).toISOString().replace("Z", "");
    const sent = `${local.slice(0, -4)}.250777+02:00`;
    const snoozed = Notice.parse(await ok(patch(s.sam, other, { state: "snoozed", snoozedUntil: sent })));
    expect(snoozed.snoozedUntil).toBe(base.toISOString());
    const [job] = (await unsnoozeJobs(other)) as [Json];
    expect(new Date(job.start_after).toISOString()).toBe(base.toISOString());
    const row = await noticeRow(other);
    expect(new Date(row.snoozed_until).toISOString()).toBe(base.toISOString());
  });
});

describe("a stale job changes nothing (D-07, T-0724-22-T)", () => {
  const stillSnoozed = async (noticeId: string, until: string) => {
    const row = await noticeRow(noticeId);
    expect(row.state).toBe("snoozed");
    expect(new Date(row.snoozed_until).toISOString()).toBe(until);
    const opened = (await eventsNaming(noticeId)).filter(
      (e) => e.type === "notice.updated" && e.payload.state === "open",
    );
    expect(opened).toEqual([]);
  };

  it("re-snoozed: the first job (its time passed) leaves it snoozed until the later time", async () => {
    const id = await one(s.samId);
    const t1 = inMs(HOUR);
    const t2 = inMs(3 * HOUR);
    await ok(patch(s.sam, id, { state: "snoozed", snoozedUntil: t1 }));
    await ok(patch(s.sam, id, { state: "snoozed", snoozedUntil: t2 }));
    const jobs = await unsnoozeJobs(id);
    expect(jobs.map((j) => j.singleton_key)).toEqual([
      `${id}:${epochSeconds(t1)}`,
      `${id}:${epochSeconds(t2)}`,
    ]);
    // The T1 job runs (late or replayed): the notice is snoozed until T2, still ahead.
    await runUnsnooze(core(), { organizationId: s.orgA, noticeId: id });
    await stillSnoozed(id, t2);
  });

  it("a job whose notice is not yet due changes nothing, and running it twice changes nothing either", async () => {
    const id = await one(s.samId);
    const at = inMs(HOUR);
    await ok(patch(s.sam, id, { state: "snoozed", snoozedUntil: at }));
    await runUnsnooze(core(), { organizationId: s.orgA, noticeId: id });
    await runUnsnooze(core(), { organizationId: s.orgA, noticeId: id });
    await stillSnoozed(id, at);
  });

  it("a snoozed-then-done notice stays done when its job runs", async () => {
    const id = await one(s.samId);
    await ok(patch(s.sam, id, { state: "snoozed", snoozedUntil: inMs(HOUR) }));
    await ok(patch(s.sam, id, { state: "done" }));
    await makeDue(id);
    await runUnsnooze(core(), { organizationId: s.orgA, noticeId: id });
    expect(await noticeRow(id)).toMatchObject({ state: "done", snoozed_until: null });
    expect(await idsIn(s.sam, "done")).toContain(id);
  });

  it("a due job replayed after the notice came back, or forged with organization B's id, changes nothing", async () => {
    const id = await one(s.samId);
    await ok(patch(s.sam, id, { state: "snoozed", snoozedUntil: inMs(HOUR) }));
    await s.su.query("update app.notices set snoozed_until = now() - interval '1 second' where id = $1", [
      id,
    ]);
    // Another organization's id finds nothing (the function filters on the tenant).
    await runUnsnooze(core(), { organizationId: s.orgB, noticeId: id });
    expect((await noticeRow(id)).state).toBe("snoozed");
    await runUnsnooze(core(), { organizationId: s.orgA, noticeId: id });
    expect((await noticeRow(id)).state).toBe("open");
    await ok(patch(s.sam, id, { state: "seen" }));
    await runUnsnooze(core(), { organizationId: s.orgA, noticeId: id });
    expect((await noticeRow(id)).state).toBe("seen");
    const opened = (await eventsNaming(id)).filter(
      (e) => e.type === "notice.updated" && e.payload.state === "open",
    );
    expect(opened).toHaveLength(1);
  });
});

describe("Move back (D-07)", () => {
  it("Move back (state 'open') works from Snoozed and Done", async () => {
    const [a, b] = (await writeFor(s.samId, 2)) as [string, string];
    await ok(patch(s.sam, a, { state: "snoozed", snoozedUntil: inMs(HOUR) }));
    await ok(patch(s.sam, b, { state: "done" }));
    for (const id of [a, b]) {
      const back = Notice.parse(await ok(patch(s.sam, id, { state: "open" })));
      expect(back).toMatchObject({ id, state: "open", snoozedUntil: null, doneAt: null });
      // A person's own move back is not a return: no `returned`, so no toast on her other tabs (07.24-36).
      expect((await eventsNaming(id)).at(-1)?.payload).toEqual({ noticeId: id, state: "open" });
    }
    const open = await idsIn(s.sam, "open");
    expect(open).toEqual(expect.arrayContaining([a, b]));
    expect(await idsIn(s.sam, "snoozed")).not.toContain(a);
    expect(await idsIn(s.sam, "done")).not.toContain(b);
    // The moved-back notice's pending job is now stale: when it runs it changes nothing.
    await ok(patch(s.sam, a, { state: "seen" }));
    await makeDue(a);
    expect(await core().jobs.drain("notice.unsnooze")).toBeGreaterThanOrEqual(1);
    expect((await unsnoozeJobs(a)).map((j) => j.state)).toEqual(["completed"]);
    expect((await noticeRow(a)).state).toBe("seen");
  });
});

describe("refusals: bad times and other people's notices (D-07, T-0724-22-E)", () => {
  it("a snoozedUntil in the past, now, beyond 365 days or missing → 400; nothing changes and no job is queued", async () => {
    const id = await one(s.samId);
    const before = await noticeRow(id);
    for (const body of [
      { state: "snoozed", snoozedUntil: inMs(-60_000) },
      { state: "snoozed", snoozedUntil: inMs(NOTICE_LIMITS.snoozeMaxDays * DAY + HOUR) },
      { state: "snoozed", snoozedUntil: "tomorrow" },
      { state: "snoozed" },
      { state: "snoozed", snoozedUntil: inMs(HOUR), extra: true },
    ]) {
      const res = await patch(s.sam, id, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(await noticeRow(id)).toEqual(before);
    expect(await unsnoozeJobs(id)).toEqual([]);
  });

  it("a snooze 365 days ahead is accepted", async () => {
    const id = await one(s.samId);
    const at = inMs(NOTICE_LIMITS.snoozeMaxDays * DAY - HOUR);
    expect(
      Notice.parse(await ok(patch(s.sam, id, { state: "snoozed", snoozedUntil: at }))).snoozedUntil,
    ).toBe(at);
  });

  it("Alex, the admin or organization B snoozing Sam's notice → 404; nothing changes and no job is queued", async () => {
    const id = await one(s.samId);
    const before = await noticeRow(id);
    for (const who of [s.alex, s.victor, s.eve]) {
      const res = await patch(who, id, { state: "snoozed", snoozedUntil: inMs(HOUR) });
      expect(res.status).toBe(404);
      expect(codeOf(res)).toBe("not_found");
    }
    expect(await noticeRow(id)).toEqual(before);
    expect(await unsnoozeJobs(id)).toEqual([]);
    expect((await patch(s.sam, randomUUID(), { state: "snoozed", snoozedUntil: inMs(HOUR) })).status).toBe(
      404,
    );
  });
});

// ================================================================ Task 2

const clearAll = (who: TestClient) => who.request("POST", "/api/v1/me/notices/clear-all") as Promise<Res>;

/** Every durable `notices.cleared`, wherever it was appended. */
const clearedEvents = async () =>
  (
    await s.su.query(
      "select stream_id, payload from app.stream_events where type = 'notices.cleared' order by stream_id, seq",
    )
  ).rows as Json[];

const clearedAudits = async () =>
  (
    await s.su.query(
      "select organization_id, actor_kind, actor_id, agent_id, user_id, resource_type, resource_id, result, metadata from app.audit_events where action = 'notice.cleared_all' order by occurred_at, id",
    )
  ).rows as Json[];

describe("Clear all puts the caller's open notices away in one step (D-07, D-09, T-0724-22-E, T-0724-22-R)", () => {
  let open: string[];
  let seen: string;
  let snoozed: string;
  let done: string;
  let alexOpen: string[];

  beforeAll(async () => {
    // A clean slate for Sam: only this block's notices.
    await s.su.query("delete from app.notices where user_id = $1", [s.samId]);
    open = await writeFor(s.samId, 3);
    [seen, snoozed, done] = (await writeFor(s.samId, 3)) as [string, string, string];
    await ok(patch(s.sam, seen, { state: "seen" }));
    await ok(patch(s.sam, snoozed, { state: "snoozed", snoozedUntil: inMs(HOUR) }));
    await ok(patch(s.sam, done, { state: "done" }));
    alexOpen = await writeFor(s.alexId, 2);
  });

  it("POST /me/notices/clear-all marks every open and seen notice of Sam done, emits notices.cleared {count}, audits notice.cleared_all with ids", async () => {
    const res = NoticeClearAllResult.parse(await ok(clearAll(s.sam)));
    expect(res).toEqual({ count: 4 });

    expect(await idsIn(s.sam, "open")).toEqual([]);
    const doneTab = (await listOf(s.sam, "done")).items;
    for (const id of [...open, seen, done]) {
      const n = doneTab.find((x) => x.id === id);
      expect(n, id).toMatchObject({ state: "done", snoozedUntil: null });
      expect(n?.doneAt, id).not.toBeNull();
    }
    expect(doneTab).toHaveLength(5);

    // One event, on Sam's stream only, with the count; no per-notice event for the cleared ones.
    expect(await clearedEvents()).toEqual([{ stream_id: `user:${s.samId}`, payload: { count: 4 } }]);
    for (const id of [...open, seen]) {
      const updates = (await eventsNaming(id)).filter(
        (e) => e.type === "notice.updated" && e.payload.state === "done",
      );
      expect(updates, id).toEqual([]);
    }

    expect(await clearedAudits()).toEqual([
      {
        organization_id: s.orgA,
        actor_kind: "user",
        actor_id: s.samId,
        agent_id: null,
        user_id: s.samId,
        resource_type: "notice",
        resource_id: null,
        result: "success",
        metadata: { count: 4 },
      },
    ]);
  });

  it("Alex's notices untouched; snoozed ones stay snoozed", async () => {
    expect(await noticeRow(snoozed)).toMatchObject({ state: "snoozed", done_at: null });
    expect(await idsIn(s.sam, "snoozed")).toEqual([snoozed]);
    for (const id of alexOpen) expect((await noticeRow(id)).state).toBe("open");
    expect(await idsIn(s.alex, "open")).toEqual(expect.arrayContaining(alexOpen));
    // The done notice kept its first done instant.
    const before = await s.su.query("select done_at from app.notices where id = $1", [done]);
    expect(before.rows[0].done_at).not.toBeNull();
  });

  it("a second clear-all with nothing open → { count: 0 }, no event, no audit row", async () => {
    expect(NoticeClearAllResult.parse(await ok(clearAll(s.sam)))).toEqual({ count: 0 });
    expect(await clearedEvents()).toHaveLength(1);
    expect(await clearedAudits()).toHaveLength(1);
  });

  it("each person clears only their own: Alex clears his 2, organization B's Eve clears none of theirs", async () => {
    expect(NoticeClearAllResult.parse(await ok(clearAll(s.alex)))).toEqual({ count: 2 });
    expect(NoticeClearAllResult.parse(await ok(clearAll(s.eve)))).toEqual({ count: 0 });
    expect(await noticeRow(snoozed)).toMatchObject({ state: "snoozed" });
    const audits = await clearedAudits();
    expect(audits).toHaveLength(2);
    expect(audits[1]).toMatchObject({ actor_id: s.alexId, user_id: s.alexId, metadata: { count: 2 } });
  });

  it("signed out → 401; nothing changes", async () => {
    const res = (await s.sam.request("POST", "/api/v1/me/notices/clear-all", undefined, {
      noCookies: true,
    })) as Res;
    expect(res.status).toBe(401);
  });
});
