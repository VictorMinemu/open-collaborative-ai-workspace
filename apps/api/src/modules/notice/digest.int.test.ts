import {
  type ComposableNoticeKind,
  composeNoticeTitle,
  NOTICE_LIMITS,
  NoticeCount,
  NoticeList,
  NoticePreferences,
} from "@ocw/contracts";
import Fastify from "fastify";
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from "fastify-type-provider-zod";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { JOB_QUEUES } from "../../lib/jobs";
import type { TestClient } from "../../testing";
import { codeOf, type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import { runDigestSweep, runPurge } from "./digest";
import { createNoticeModule } from "./index";
import { registerNoticeJobs } from "./jobs";

/**
 * 07.24-29 (AGS2-02; D-07, D-08, D-09, D-33; T-0724-29-*): the person's control over her notices (mute a kind, a daily
 * summary at her local time) and the housekeeping that keeps notices small (done ones purged after 30 days). The
 * summary is deterministic text, never a model call. Real PostgreSQL + Redis.
 *
 * Cast (organization A): Sam Lee and Alex Kim (standard members), Víctor (the organization's admin). Organization B: Eve.
 */

let s: SandboxStack;
let appRole: pg.Client;

const core = () => s.stack.built.core;

/** One notice of `kind` for `userId` in `organizationId`, written user-less through the one writer (as a producer). */
async function writeFor(
  userId: string,
  kind: ComposableNoticeKind,
  title: string,
  organizationId = s.orgA,
): Promise<{ id: string; silent: boolean } | null> {
  const writer = core().notices;
  if (!writer) throw new Error("core.notices is wired in app.ts");
  return core().db.withTenant({ organizationId, userId: null }, (tx) =>
    writer.write(tx, { userId, kind, title }),
  );
}

const prefsOf = async (who: TestClient): Promise<NoticePreferences> =>
  NoticePreferences.parse(await ok(who.request("GET", "/api/v1/me/notice-preferences") as Promise<Res>));
const putPrefs = (who: TestClient, body: Json) =>
  who.request("PUT", "/api/v1/me/notice-preferences", body) as Promise<Res>;
const mute = (who: TestClient, kind: string) =>
  who.request("POST", "/api/v1/me/notice-mutes", { kind }) as Promise<Res>;
const unmute = (who: TestClient, kind: string) =>
  who.request("DELETE", `/api/v1/me/notice-mutes/${kind}`) as Promise<Res>;
const setZone = (who: TestClient, timeZone: string) =>
  ok(who.request("PUT", "/api/v1/me/time-zone", { timeZone }) as Promise<Res>);

const audits = async (action: string, userId: string) =>
  (
    await s.su.query(
      "select organization_id, actor_kind, actor_id, user_id, resource_type, resource_id, metadata from app.audit_events where action = $1 and user_id = $2 order by occurred_at",
      [action, userId],
    )
  ).rows as Json[];

/** Runs `sql` as the app role (no RLS bypass) in `organizationId` with `userId` as the session's person. */
async function asApp(organizationId: string, userId: string, sql: string, params: unknown[] = []) {
  await appRole.query("begin");
  try {
    await appRole.query(
      "select set_config('app.organization_id', $1, true), set_config('app.user_id', $2, true)",
      [organizationId, userId],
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
}, 240_000);

afterAll(async () => {
  await appRole?.end();
  await s?.stop();
});

// ================================================================ Task 1

describe("Sam mutes a kind (D-07, D-09, T-0724-29-E)", () => {
  const done = () => composeNoticeTitle("automation.done", { automation: "Weekly report" });

  it("POST /me/notice-mutes {kind:'automation.done'} → the next automation.done for Sam is not created; DELETE /me/notice-mutes/automation.done restores it", async () => {
    expect((await mute(s.sam, "automation.done")).status).toBe(204);
    expect(await writeFor(s.samId, "automation.done", done())).toBeNull();
    // Alex muted nothing: his notice of that kind is still created.
    expect(await writeFor(s.alexId, "automation.done", done())).not.toBeNull();
    // Another kind still reaches Sam.
    expect(await writeFor(s.samId, "task.finished", composeNoticeTitle("task.finished", {}))).not.toBeNull();

    expect((await unmute(s.sam, "automation.done")).status).toBe(204);
    expect(await writeFor(s.samId, "automation.done", done())).not.toBeNull();
  });

  it("muting twice is idempotent: one row, one notice.muted; unmuting what is not muted changes nothing", async () => {
    expect((await mute(s.sam, "agent.notice")).status).toBe(204);
    expect((await mute(s.sam, "agent.notice")).status).toBe(204);
    const rows = await s.su.query(
      "select kind from app.notice_mutes where user_id = $1 and kind = 'agent.notice'",
      [s.samId],
    );
    expect(rows.rowCount).toBe(1);
    expect(
      (await audits("notice.muted", s.samId)).filter((a) => a.metadata.kind === "agent.notice"),
    ).toHaveLength(1);

    expect((await unmute(s.sam, "agent.notice")).status).toBe(204);
    expect((await unmute(s.sam, "agent.notice")).status).toBe(204);
    expect(
      (await audits("notice.unmuted", s.samId)).filter((a) => a.metadata.kind === "agent.notice"),
    ).toHaveLength(1);
  });

  it.each([
    "reminder",
    "system.account_needs_sign_in",
    "system.setup_token_expiring",
    "digest.daily",
    "follow_up.due",
  ])("muting %s → 409 notice_kind_not_mutable, and unmuting it too; nothing stored", async (kind) => {
    const m = await mute(s.sam, kind);
    expect(m.status).toBe(409);
    expect(codeOf(m)).toBe("notice_kind_not_mutable");
    const u = await unmute(s.sam, kind);
    expect(u.status).toBe(409);
    expect(codeOf(u)).toBe("notice_kind_not_mutable");
    const rows = await s.su.query("select 1 from app.notice_mutes where user_id = $1 and kind = $2", [
      s.samId,
      kind,
    ]);
    expect(rows.rowCount).toBe(0);
  });

  it("a reminder still reaches Sam (it cannot be muted); an unknown kind is 400", async () => {
    expect(
      await writeFor(s.samId, "reminder", composeNoticeTitle("reminder", { name: "Call" })),
    ).not.toBeNull();
    expect((await mute(s.sam, "nope.kind")).status).toBe(400);
    expect((await unmute(s.sam, "nope.kind")).status).toBe(400);
    expect((await mute(s.sam, "automation.done")).status).toBe(204);
    expect(
      (await s.sam.request("POST", "/api/v1/me/notice-mutes", { kind: "automation.done", x: 1 })).status,
    ).toBe(400);
  });
});

describe("Sam's notice preferences (D-08, D-32)", () => {
  it("GET /me/notice-preferences defaults to digest off, '09:00', no mutes and Sam's zone (null until set)", async () => {
    expect(await prefsOf(s.alex)).toEqual({
      digestEnabled: false,
      digestTime: "09:00",
      mutedKinds: [],
      timeZone: null,
    });
    await setZone(s.alex, "Europe/Madrid");
    expect(await prefsOf(s.alex)).toEqual({
      digestEnabled: false,
      digestTime: "09:00",
      mutedKinds: [],
      timeZone: "Europe/Madrid",
    });
  });

  it("PUT changes the digest on/off and time; the next GET returns them with the muted kinds; the zone is never changed", async () => {
    await setZone(s.sam, "Europe/Madrid");
    // Sam muted automation.done above; add another.
    expect((await mute(s.sam, "task.stopped")).status).toBe(204);
    const put = NoticePreferences.parse(
      await ok(putPrefs(s.sam, { digestEnabled: true, digestTime: "08:30" })),
    );
    expect(put).toEqual({
      digestEnabled: true,
      digestTime: "08:30",
      mutedKinds: ["automation.done", "task.stopped"],
      timeZone: "Europe/Madrid",
    });
    expect(await prefsOf(s.sam)).toEqual(put);

    // One setting at a time keeps the other.
    expect(NoticePreferences.parse(await ok(putPrefs(s.sam, { digestTime: "07:15" })))).toMatchObject({
      digestEnabled: true,
      digestTime: "07:15",
    });
    expect(NoticePreferences.parse(await ok(putPrefs(s.sam, { digestEnabled: false })))).toMatchObject({
      digestEnabled: false,
      digestTime: "07:15",
      timeZone: "Europe/Madrid",
    });
    const stored = await s.su.query(
      "select time_zone, last_digest_on from app.person_preferences where user_id = $1",
      [s.samId],
    );
    expect(stored.rows[0]).toEqual({ time_zone: "Europe/Madrid", last_digest_on: null });
  });

  it("PUT refuses a bad time, an empty change and unknown fields (400); a member with no row gets one with no zone", async () => {
    expect((await putPrefs(s.sam, { digestTime: "25:00" })).status).toBe(400);
    expect((await putPrefs(s.sam, { digestTime: "9:00" })).status).toBe(400);
    expect((await putPrefs(s.sam, {})).status).toBe(400);
    expect((await putPrefs(s.sam, { digestEnabled: true, timeZone: "Asia/Tokyo" })).status).toBe(400);
    expect((await prefsOf(s.sam)).timeZone).toBe("Europe/Madrid");

    expect(await prefsOf(s.victor)).toMatchObject({ digestEnabled: false, timeZone: null });
    expect(NoticePreferences.parse(await ok(putPrefs(s.victor, { digestEnabled: true })))).toEqual({
      digestEnabled: true,
      digestTime: "09:00",
      mutedKinds: [],
      timeZone: null,
    });
    await ok(putPrefs(s.victor, { digestEnabled: false }));
  });

  it("audit notice.muted, notice.unmuted and notice.digest_settings_updated carry ids and kinds only, never a time or a zone (D-09, T-0724-29-I2)", async () => {
    const muted = await audits("notice.muted", s.samId);
    const unmuted = await audits("notice.unmuted", s.samId);
    const settings = await audits("notice.digest_settings_updated", s.samId);
    expect(muted.length).toBeGreaterThan(0);
    expect(unmuted.length).toBeGreaterThan(0);
    expect(settings.length).toBeGreaterThan(0);
    for (const a of [...muted, ...unmuted]) {
      expect(Object.keys(a.metadata)).toEqual(["kind"]);
      expect(a).toMatchObject({
        organization_id: s.orgA,
        actor_kind: "user",
        actor_id: s.samId,
        user_id: s.samId,
      });
    }
    for (const a of settings) {
      expect(Object.keys(a.metadata)).toEqual(["digestEnabled"]);
      expect(typeof a.metadata.digestEnabled).toBe("boolean");
      expect(a).toMatchObject({
        organization_id: s.orgA,
        actor_kind: "user",
        actor_id: s.samId,
        user_id: s.samId,
      });
    }
    const text = JSON.stringify([...muted, ...unmuted, ...settings]);
    for (const leak of ["08:30", "07:15", "Madrid", "Europe"]) expect(text).not.toContain(leak);
    // A PUT that changes nothing records nothing.
    const before = settings.length;
    await ok(putPrefs(s.sam, { digestEnabled: false }));
    expect(await audits("notice.digest_settings_updated", s.samId)).toHaveLength(before);
  });

  it("another member never reads Sam's mutes or preferences; another organization reads 0 (T-0724-29-I)", async () => {
    const asAlex = (sql: string) => asApp(s.orgA, s.alexId, sql, [s.samId]);
    expect((await asAlex("select 1 from app.person_preferences where user_id = $1")).rowCount).toBe(0);
    expect((await asAlex("select 1 from app.notice_mutes where user_id = $1")).rowCount).toBe(0);
    const asEve = (sql: string) => asApp(s.orgB, s.eveId, sql, [s.samId]);
    expect((await asEve("select 1 from app.person_preferences where user_id = $1")).rowCount).toBe(0);
    expect((await asEve("select 1 from app.notice_mutes where user_id = $1")).rowCount).toBe(0);
    // Sam reads his own (the backstop is not the only filter, but it holds).
    expect(
      (await asApp(s.orgA, s.samId, "select 1 from app.notice_mutes where user_id = $1", [s.samId])).rowCount,
    ).toBe(2);
    // Alex's and Eve's own answers never show Sam's settings.
    expect((await prefsOf(s.alex)).mutedKinds).toEqual([]);
    expect(await prefsOf(s.eve)).toEqual({
      digestEnabled: false,
      digestTime: "09:00",
      mutedKinds: [],
      timeZone: null,
    });
  });
});

// ================================================================ Task 2

/** `zone`'s wall clock `offsetMin` minutes from now, as `HH:MM`. */
function clockIn(zone: string, offsetMin = 0): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(Date.now() + offsetMin * 60_000));
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? "00";
  return `${part("hour")}:${part("minute")}`;
}

/** Today's date (`YYYY-MM-DD`) in `zone`. */
const dateIn = (zone: string) =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());

const minutesOf = (clock: string) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3));

/**
 * The digest's clock is PostgreSQL's `now()` in the person's zone, which a test cannot move: the cases "09:05 with the
 * summary at 09:00" and "08:50" are a summary time five minutes behind and ten minutes ahead of her local clock. Madrid,
 * unless Madrid is within 20 minutes of midnight (where "ahead" or "behind" would cross the date): then Tokyo.
 */
const ZONE = (() => {
  const m = minutesOf(clockIn("Europe/Madrid"));
  return m >= 20 && m < 23 * 60 + 40 ? "Europe/Madrid" : "Asia/Tokyo";
})();

const countOf = async (who: TestClient) =>
  NoticeCount.parse(await ok(who.request("GET", "/api/v1/me/notices/count") as Promise<Res>)).unseen;

const digestsOf = async (userId: string) =>
  (
    await s.su.query(
      "select id, title, body, silent, source, agent_id, link_kind, dedupe_key, state from app.notices where user_id = $1 and kind = 'digest.daily' order by created_at",
      [userId],
    )
  ).rows as Json[];

const lastDigestOn = async (userId: string) =>
  (
    await s.su.query("select last_digest_on::text as d from app.person_preferences where user_id = $1", [
      userId,
    ])
  ).rows[0]?.d as string | null | undefined;

/** `n` silent-eligible agent notes for `userId`, oldest first, `minutes` apart (newest one minute ago). */
async function notesFor(userId: string, titles: string[], organizationId = s.orgA): Promise<string[]> {
  const ids: string[] = [];
  for (const title of titles) {
    const written = await writeFor(userId, "agent.notice", title, organizationId);
    if (!written) throw new Error("the writer wrote nothing");
    ids.push(written.id);
  }
  // Distinct instants, the last written the newest.
  for (const [i, id] of ids.entries()) {
    await s.su.query("update app.notices set created_at = now() - make_interval(mins => $2) where id = $1", [
      id,
      ids.length - i,
    ]);
  }
  return ids;
}

describe("The daily summary gathers the quiet notices once a day at the person's time (D-08, D-33)", () => {
  beforeAll(async () => {
    await s.su.query("delete from app.notices where user_id = any($1)", [[s.samId, s.alexId]]);
    await s.su.query("delete from app.notice_mutes where user_id = $1", [s.samId]);
    await setZone(s.sam, ZONE);
    await setZone(s.alex, ZONE);
    await ok(putPrefs(s.sam, { digestEnabled: true, digestTime: clockIn(ZONE, 10) }));
  });

  it("with the summary on, digestible notices arrive silent (notice.created silent, not counted, still in Open); reminders still arrive live", async () => {
    const before = await countOf(s.sam);
    const ids = await notesFor(s.samId, ["Note one", "Note two", "Note three"]);
    for (const id of ids) {
      const ev = await s.su.query(
        "select stream_id, payload from app.stream_events where type = 'notice.created' and payload->>'noticeId' = $1",
        [id],
      );
      expect(ev.rows).toEqual([
        { stream_id: `user:${s.samId}`, payload: { noticeId: id, kind: "agent.notice", silent: true } },
      ]);
    }
    expect(await countOf(s.sam)).toBe(before);
    const open = NoticeList.parse(
      await ok(s.sam.request("GET", "/api/v1/me/notices?tab=open") as Promise<Res>),
    );
    expect(open.items.filter((n) => ids.includes(n.id)).every((n) => n.silent)).toBe(true);

    const reminder = await writeFor(s.samId, "reminder", composeNoticeTitle("reminder", { name: "Call" }));
    expect(reminder).toMatchObject({ silent: false });
    expect(await countOf(s.sam)).toBe(before + 1);
  });

  it("before the summary time (08:50 for 09:00) the sweep writes nothing", async () => {
    await runDigestSweep(core());
    expect(await digestsOf(s.samId)).toEqual([]);
    expect(await lastDigestOn(s.samId)).toBeNull();
  });

  it("after the time, one non-silent digest.daily 'Daily summary: 7 notices': five '• {title}' lines newest first, 'and 2 more', within 500 characters, only Sam's", async () => {
    await s.su.query("delete from app.notices where user_id = $1", [s.samId]);
    const long = (i: number) =>
      `Note ${i} ${"y".repeat(NOTICE_LIMITS.titleMax)}`.slice(0, NOTICE_LIMITS.titleMax);
    await notesFor(
      s.samId,
      [0, 1, 2, 3, 4, 5, 6].map((i) => long(i)),
    );
    await ok(putPrefs(s.alex, { digestEnabled: true, digestTime: clockIn(ZONE, -5) }));
    await notesFor(s.alexId, ["Alex private 0", "Alex private 1"]);
    await ok(putPrefs(s.sam, { digestTime: clockIn(ZONE, -5) }));
    const before = await countOf(s.sam);

    await runDigestSweep(core());

    const [digest, ...more] = await digestsOf(s.samId);
    expect(more).toEqual([]);
    expect(digest).toMatchObject({
      title: "Daily summary: 7 notices",
      silent: false,
      source: "system",
      agent_id: null,
      link_kind: null,
      state: "open",
      dedupe_key: `digest:${dateIn(ZONE)}`,
    });
    const body = digest?.body as string;
    expect(body.length).toBeLessThanOrEqual(NOTICE_LIMITS.bodyMax);
    const lines = body.split("\n");
    expect(lines).toHaveLength(6);
    [6, 5, 4, 3, 2].forEach((i, k) => {
      expect(lines[k]?.startsWith(`• Note ${i} yyy`)).toBe(true);
      expect(lines[k]?.endsWith("…")).toBe(true);
    });
    expect(lines[5]).toBe("and 2 more");
    expect(body).not.toContain("Alex");
    expect(await lastDigestOn(s.samId)).toBe(dateIn(ZONE));

    // It is announced live on Sam's stream only, and counts as one new notice.
    const ev = await s.su.query(
      "select stream_id, payload from app.stream_events where type = 'notice.created' and payload->>'noticeId' = $1",
      [digest?.id],
    );
    expect(ev.rows).toEqual([
      {
        stream_id: `user:${s.samId}`,
        payload: { noticeId: digest?.id, kind: "digest.daily", silent: false },
      },
    ]);
    expect(await countOf(s.sam)).toBe(before + 1);

    // Alex's summary has only Alex's notices, newest first, and no "more" line.
    const [alexDigest] = await digestsOf(s.alexId);
    expect(alexDigest).toMatchObject({
      title: "Daily summary: 2 notices",
      body: "• Alex private 1\n• Alex private 0",
    });
  });

  it("a second sweep the same local date writes nothing, even with new quiet notices", async () => {
    await notesFor(s.samId, ["Later the same day"]);
    await runDigestSweep(core());
    expect(await digestsOf(s.samId)).toHaveLength(1);
    expect(await lastDigestOn(s.samId)).toBe(dateIn(ZONE));
  });

  it("nothing quiet since the last summary → no summary, and the day is still recorded so the sweep stops asking", async () => {
    // Víctor has no zone: UTC. His summary time is midnight, always past.
    await ok(putPrefs(s.victor, { digestEnabled: true, digestTime: "00:00" }));
    await runDigestSweep(core());
    expect(await digestsOf(s.victorId)).toEqual([]);
    expect(await lastDigestOn(s.victorId)).toBe(dateIn("UTC"));
    await ok(putPrefs(s.victor, { digestEnabled: false }));
  });

  it("one quiet notice → 'Daily summary: 1 notice'; done ones and ones from before the window are left out", async () => {
    // A fresh day for Sam: no summary yet, everything so far done, one quiet notice from 25 hours ago still open.
    await s.su.query("delete from app.notices where user_id = $1 and kind = 'digest.daily'", [s.samId]);
    await s.su.query("update app.person_preferences set last_digest_on = null where user_id = $1", [s.samId]);
    await s.su.query("update app.notices set state = 'done', done_at = now() where user_id = $1", [s.samId]);
    const [old] = await notesFor(s.samId, ["Too old"]);
    await s.su.query("update app.notices set created_at = now() - interval '25 hours' where id = $1", [old]);
    await notesFor(s.samId, ["Only one"]);

    await runDigestSweep(core());

    const [digest, ...more] = await digestsOf(s.samId);
    expect(more).toEqual([]);
    expect(digest).toMatchObject({ title: "Daily summary: 1 notice", body: "• Only one", silent: false });
  });

  it("the notice.digest (every 15 minutes) and notice.purge (daily) crons carry empty payloads; the digest worker is the sweep (D-33)", async () => {
    const schedules: [string, string][] = [];
    const workers = new Map<string, (data: unknown) => Promise<void>>();
    registerNoticeJobs({
      ...core(),
      jobs: {
        ...core().jobs,
        schedule: (queue: string, cron: string) => void schedules.push([queue, cron]),
        work: (queue: string, handler: (data: unknown) => Promise<void>) => void workers.set(queue, handler),
      } as unknown as ReturnType<typeof core>["jobs"],
    });
    expect(schedules).toEqual(
      expect.arrayContaining([
        ["notice.digest", "*/15 * * * *"],
        ["notice.purge", "17 3 * * *"],
      ]),
    );
    expect([...workers.keys()].sort()).toEqual(["notice.digest", "notice.purge", "notice.unsnooze"]);
    expect(JOB_QUEUES["notice.digest"].parse({})).toEqual({});
    expect(() => JOB_QUEUES["notice.digest"].parse({ userId: s.samId })).toThrow();
    expect(JOB_QUEUES["notice.purge"].parse({})).toEqual({});
    expect(() => JOB_QUEUES["notice.purge"].parse({ organizationId: s.orgA })).toThrow();

    // The worker is the sweep: Alex's next day, simulated by forgetting today's summary.
    await s.su.query("delete from app.notices where user_id = $1 and kind = 'digest.daily'", [s.alexId]);
    await s.su.query("update app.person_preferences set last_digest_on = null where user_id = $1", [
      s.alexId,
    ]);
    await workers.get("notice.digest")?.({});
    expect(await digestsOf(s.alexId)).toHaveLength(1);
  });
});

// ================================================================ Task 3

describe("Old done notices are purged (D-07, T-0724-29-D)", () => {
  const exists = async (id: string) =>
    ((await s.su.query("select 1 from app.notices where id = $1", [id])).rowCount ?? 0) > 0;
  const reminder = async (userId: string, organizationId = s.orgA) => {
    const written = await writeFor(
      userId,
      "reminder",
      composeNoticeTitle("reminder", { name: "Old" }),
      organizationId,
    );
    if (!written) throw new Error("the writer wrote nothing");
    return written.id;
  };

  it("runPurge deletes done notices older than 30 days in every organization and keeps recent done, open, seen and snoozed ones", async () => {
    const done31 = await reminder(s.samId);
    const done29 = await reminder(s.samId);
    const open90 = await reminder(s.samId);
    const seen = await reminder(s.samId);
    const snoozed = await reminder(s.samId);
    const eveDone31 = await reminder(s.eveId, s.orgB);
    await s.su.query(
      "update app.notices set state = 'done', done_at = now() - interval '31 days' where id = any($1)",
      [[done31, eveDone31]],
    );
    await s.su.query(
      "update app.notices set state = 'done', done_at = now() - interval '29 days' where id = $1",
      [done29],
    );
    await s.su.query("update app.notices set created_at = now() - interval '90 days' where id = $1", [
      open90,
    ]);
    await s.su.query(
      "update app.notices set state = 'seen', seen_at = now() - interval '60 days' where id = $1",
      [seen],
    );
    await s.su.query(
      "update app.notices set state = 'snoozed', snoozed_until = now() + interval '1 day', created_at = now() - interval '60 days' where id = $1",
      [snoozed],
    );

    expect(await runPurge(core())).toBeGreaterThanOrEqual(2);

    expect(await exists(done31)).toBe(false);
    expect(await exists(eveDone31)).toBe(false);
    for (const kept of [done29, open90, seen, snoozed]) expect(await exists(kept)).toBe(true);
  });

  it("a backlog larger than one page is purged in bounded rounds", async () => {
    await s.su.query(
      `insert into app.notices (organization_id, user_id, kind, source, title, state, done_at)
       select $1, $2, 'reminder', 'reminder', 'Old reminder', 'done', now() - interval '40 days'
       from generate_series(1, 1500)`,
      [s.orgA, s.samId],
    );
    expect(await runPurge(core())).toBe(1500);
    const left = await s.su.query(
      "select count(*)::int as n from app.notices where state = 'done' and done_at < now() - interval '30 days'",
    );
    expect(left.rows[0].n).toBe(0);
  });
});

describe("Tests can ask for the summary now (POST /test/notices/digest-now, T-0724-29-E2)", () => {
  const digestNow = (who: TestClient) =>
    who.request("POST", "/api/v1/test/notices/digest-now") as Promise<Res>;

  it("composes the caller's summary now, whatever the time and the summary setting, and only hers", async () => {
    // Alex: everything so far done and no summary today; one quiet note; then the summary time ahead and turned off.
    await s.su.query("delete from app.notices where user_id = $1 and kind = 'digest.daily'", [s.alexId]);
    await s.su.query("update app.notices set state = 'done', done_at = now() where user_id = $1", [s.alexId]);
    await ok(putPrefs(s.alex, { digestEnabled: true, digestTime: clockIn(ZONE, 10) }));
    await notesFor(s.alexId, ["Ready for review"]);
    await ok(putPrefs(s.alex, { digestEnabled: false }));

    const body = await ok(digestNow(s.alex));
    expect(Object.keys(body)).toEqual(["noticeId"]);
    const [digest, ...more] = await digestsOf(s.alexId);
    expect(more).toEqual([]);
    expect(digest).toMatchObject({
      id: body.noticeId,
      title: "Daily summary: 1 notice",
      body: "• Ready for review",
    });

    // Sam's call composes only Sam's: he has nothing quiet since his summary, so nothing; Alex's stay as they were.
    expect(await ok(digestNow(s.sam))).toEqual({ noticeId: null });
    expect(await digestsOf(s.alexId)).toHaveLength(1);
    expect(await digestsOf(s.samId)).toHaveLength(1);
  });

  it("needs a signed-in member", async () => {
    const res = (await s.sam.request("POST", "/api/v1/test/notices/digest-now", undefined, {
      noCookies: true,
    })) as Res;
    expect(res.status).toBe(401);
  });

  it("exists only where OCW_TEST_ROUTES is on (default only under NODE_ENV=test; the e2e stack turns it on, 07.24-42)", async () => {
    const routeIn = async (nodeEnv: "test" | "production" | "development", testRoutes: "on" | "off") => {
      const app = Fastify().withTypeProvider<ZodTypeProvider>();
      app.setValidatorCompiler(validatorCompiler);
      app.setSerializerCompiler(serializerCompiler);
      const stubJobs = { ...core().jobs, work: () => {}, schedule: () => {} };
      const module = createNoticeModule({
        ...core(),
        env: { ...core().env, NODE_ENV: nodeEnv, OCW_TEST_ROUTES: testRoutes },
        jobs: stubJobs as unknown as ReturnType<typeof core>["jobs"],
      });
      module.register(app as unknown as Parameters<typeof module.register>[0]);
      await app.ready();
      try {
        const has = app.hasRoute({ method: "POST", url: "/test/notices/digest-now" });
        const res = await app.inject({ method: "POST", url: "/test/notices/digest-now" });
        return { has, status: res.statusCode };
      } finally {
        await app.close();
      }
    };
    // loadEnv defaults OCW_TEST_ROUTES to off outside NODE_ENV=test and refuses on in production.
    expect(await routeIn("production", "off")).toEqual({ has: false, status: 404 });
    expect(await routeIn("development", "off")).toEqual({ has: false, status: 404 });
    expect(await routeIn("test", "off")).toEqual({ has: false, status: 404 });
    expect((await routeIn("test", "on")).has).toBe(true);
    // The e2e stack runs a development process with the flag on (scripts/e2e-isolated.sh).
    expect((await routeIn("development", "on")).has).toBe(true);
  });
});
