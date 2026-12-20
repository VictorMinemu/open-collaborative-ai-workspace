import { afterAll, beforeAll, expect, it } from "vitest";
import { ok } from "../../testing-connectors";
import { meetingCalendar } from "../../testing-meeting-calendar";
import { type MeetingWorld, startMeetingWorld } from "../../testing-meetings";

let w: MeetingWorld;
beforeAll(async () => {
  w = await startMeetingWorld();
}, 240000);
afterAll(async () => {
  await w?.stop();
});
async function tick() {
  const { core, viewer } = w;
  await core.db.withTenant(viewer, (tx) => core.jobs.sendInTx(tx, "meeting.due", {}));
  expect(await core.jobs.drain("meeting.due")).toBeGreaterThan(0);
}
const count = async (operation: string) =>
  Number(
    (
      await w.su.query("select count(*) from app.meeting_claims where operation=$1 and owner_user_id=$2", [
        operation,
        w.samId,
      ])
    ).rows[0].count,
  );
const drain = async () => {
  await w.core.jobs.drain("meeting.refresh");
  await w.core.jobs.drain("meeting.prepare");
  await w.core.jobs.drain("meeting.notify");
};
it("delivers independent due work once through the registered tick and committed PostgreSQL workers", async () => {
  await w.control({ moveMinutes: -3 });
  const a = await meetingCalendar(w);
  await tick();
  await drain();
  expect((await w.control()).inferences).toBe(0);
  await Promise.all([a.settings({ prepare: true }), a.override({ remind: true })]);
  await tick();
  await tick();
  const work = await w.su.query(
    "select name,data from pgboss.job where name in ('meeting.prepare','meeting.notify') and data->>'occurrenceId'=$1",
    [a.event.id],
  );
  expect(new Set(work.rows.map((r) => r.name))).toEqual(new Set(["meeting.prepare", "meeting.notify"]));
  for (const job of work.rows) {
    expect(
      Object.keys(job.data).every((k) =>
        ["organizationId", "ownerUserId", "calendarId", "occurrenceId", "generation", "revision"].includes(k),
      ),
    ).toBe(true);
    expect(JSON.stringify(job.data)).not.toMatch(/Design|Alex|primary|transcript|Bearer/u);
  }
  await drain();
  await tick();
  await drain();
  expect(await count("prepare")).toBe(1);
  expect(await count("notify")).toBe(1);
  expect((await w.control()).inferences).toBe(1);
  expect((await a.detail()).brief.state).toBe("available");
  const ledger = await w.su.query(
    "select owner_user_id,state from app.usage_attempts where producer='meeting_brief'",
  );
  expect(ledger.rows).toEqual([{ owner_user_id: w.samId, state: "settled" }]);
});
it("makes a queued generation and reminder harmless on a move, revoked opt-in or account withdrawal", async () => {
  await w.control({ revision: 2, moveMinutes: -4 });
  const a = await meetingCalendar(w);
  const before = await w.control();
  const prepared = await count("prepare"),
    notified = await count("notify");
  await tick();
  await a.settings({ prepare: false, remind: false });
  await a.override({ prepare: false, remind: false });
  await drain();
  expect(await count("prepare")).toBe(prepared);
  expect(await count("notify")).toBe(notified);
  await a.override({ prepare: true, remind: true });
  await tick();
  await w.control({ revision: 3, moveMinutes: 150 });
  await drain();
  expect(await count("prepare")).toBe(prepared);
  expect(await count("notify")).toBe(notified);
  await w.control({ revision: 4, moveMinutes: -5 });
  await a.list();
  await tick();
  await ok(w.sam.request("DELETE", w.path + "/" + w.atlas));
  await drain();
  expect((await w.control()).inferences).toBe(before.inferences);
  expect(await count("notify")).toBeLessThanOrEqual(notified);
});
it("never delivers at or after start even on restart", async () => {
  await w.control({ moveMinutes: -15 });
  const a = await meetingCalendar(w, w.summit);
  const start = new Date(Date.parse(a.event.startsAt!) - 1200000).toISOString();
  // Stale local clock data cannot authorize an acting worker if a direct provider refresh disagrees.
  await w.su.query(
    `update app.meeting_occurrences set starts_at=$2::timestamptz,notify_at=null,prepare_at=null where id=$1`,
    [a.event.id, start],
  );
  await tick();
  await drain();
  expect(
    (await w.su.query("select id from app.meeting_claims where occurrence_id=$1", [a.event.id])).rowCount,
  ).toBe(0);
});
