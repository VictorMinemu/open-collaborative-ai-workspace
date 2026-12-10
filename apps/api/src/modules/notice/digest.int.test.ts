import { type ComposableNoticeKind, composeNoticeTitle, NoticePreferences } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { codeOf, type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";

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
