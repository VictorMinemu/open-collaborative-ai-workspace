import { PULSE_DEFAULTS } from "@ocw/contracts";
import { beforeEach, expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { isAway } from "../hr";
import { lookPulse } from "./pulse-look";
import { stopPulse } from "./pulse-own";
import { lockPulse } from "./pulse-wakes";
import { queuePulse } from "./pulse-worker";
import { humanPulse } from "./testing-human-pulse";

const f = useBackground({ bounded: true });
const at = (value: unknown) => new Date(value as string).toISOString();
const look = () => humanPulse(f).look();
const finish = async () => {
  await humanPulse(f).s.su.query(
    "update app.pulse_wakes set state='done',finished_at=now() where finished_at is null",
  );
};
beforeEach(async () => {
  const p = humanPulse(f);
  await p.reset();
  await p.company(true);
  await p.tick();
});

it("queues each due look once, with ids only", async () => {
  const p = humanPulse(f);
  const { id } = await p.row();
  const jobs = async () =>
    (await p.s.su.query("select data from pgboss.job where name='pulse.look' and data->>'pulseId'=$1", [id]))
      .rows;
  const queued = (await jobs()).length;
  p.clock.advance(20 * 60_000);
  await Promise.all([p.tick(), p.tick()]);
  expect(await jobs()).toHaveLength(queued + 1);
  expect((await jobs())[0].data).toEqual({ organizationId: p.s.orgA, pulseId: id });
});

it("a look with nothing to do leaves no trace and asks no model", async () => {
  const p = humanPulse(f);
  await p.s.su.query("update app.pulse_people set wake_at='2027-01-04T13:00Z'");
  const trace = async () =>
    (
      await p.s.su.query(
        "select (select count(*) from app.pulse_wakes) wakes,(select count(*) from app.audit_events) audits,(select count(*) from app.agent_turns) turns,(select count(*) from app.messages) messages,(select count(*) from app.usage_attempts) asked",
      )
    ).rows;
  const before = await trace();
  await look();
  expect(await trace()).toEqual(before);
});

it("two looks at once open one wake, and the next planned one is later that day", async () => {
  const p = humanPulse(f);
  await Promise.all([look(), look()]);
  expect(await p.wakes()).toMatchObject([
    { cause: "introduction", state: "running", agent_id: p.actor.agentId, pulse_id: (await p.row()).id },
  ]);
  expect(at((await p.row()).wake_at)).toBe("2027-01-04T13:00:00.000Z");
});

it("wakes again only when the last one ended, and gives up on one that was lost", async () => {
  const p = humanPulse(f);
  await look();
  await p.s.su.query("update app.pulse_people set state='on',wake_at='2027-01-04T09:05Z'");
  p.clock.advance(10 * 60_000);
  await look();
  expect(await p.wakes()).toHaveLength(1);
  p.clock.advance(60 * 60_000);
  await look();
  expect(await p.wakes()).toMatchObject([{ state: "failed", reason: "lost" }]);
  await look();
  expect(await p.wakes()).toMatchObject([{ state: "failed" }, { state: "running", cause: "planned" }]);
});

it("does not wake outside the person's hours, and after a night without a server wakes once", async () => {
  const p = humanPulse(f);
  p.clock.set("2027-01-04T19:00:00Z");
  await look();
  expect(await p.wakes()).toEqual([]);
  expect(at((await p.row()).look_at)).toBe("2027-01-05T09:00:00.000Z");
  p.clock.set("2027-01-08T10:00:00Z");
  await look();
  await finish();
  await look();
  expect(await p.wakes()).toHaveLength(1);
  expect(at((await p.row()).wake_at)).toBe("2027-01-08T13:00:00.000Z");
});

it("stops at the day's wakes and starts again the next day", async () => {
  const p = humanPulse(f);
  await p.s.su.query("update app.pulse_people set plan=jsonb_set(plan,'{wakesPerDay}','1')");
  await look();
  await finish();
  p.clock.set("2027-01-04T13:00:00Z");
  await look();
  expect(await p.wakes()).toHaveLength(1);
  expect(at((await p.row()).wake_at)).toBe("2027-01-05T09:00:00.000Z");
  p.clock.set("2027-01-05T09:00:00Z");
  await look();
  expect(await p.wakes()).toHaveLength(2);
});

it("respects a day off", async () => {
  const p = humanPulse(f);
  const away = async (_tx: unknown, _userId: string, day: string) => day <= "2027-01-05";
  await lookPulse({ ...p.deps, away }, p.actor, (await p.row()).id, p.clock.now());
  expect(await p.wakes()).toEqual([]);
  // It looks again when the next day opens, and finds out then whether that one is free too.
  expect(at((await p.row()).look_at)).toBe("2027-01-05T09:00:00.000Z");
});

it("HR tells approved time off and holidays from half days and requests", async () => {
  const p = humanPulse(f);
  const { rows } = await p.s.su.query(
    "insert into app.hr_people(organization_id,user_id,display_name,start_date) values ($1,$2,'Sam','2026-01-01') returning id",
    [p.s.orgA, p.s.samId],
  );
  const absence = (from: string, to: string, status: string, halves = [false, false]) =>
    p.s.su.query(
      `insert into app.hr_absences(organization_id,person_id,type_key,from_date,to_date,status,via,half_start,half_end)
       values ($1,$2,'vacation',$3,$4,$5,'panel',$6,$7)`,
      [p.s.orgA, rows[0].id, from, to, status, ...halves],
    );
  await absence("2027-02-01", "2027-02-03", "approved", [true, false]);
  await absence("2027-02-08", "2027-02-08", "requested");
  const calendar = await p.s.su.query(
    "insert into app.hr_calendars(organization_id,name) values ($1,'Example') returning id",
    [p.s.orgA],
  );
  await p.s.su.query(
    "insert into app.hr_holidays(organization_id,calendar_id,date,name) values ($1,$2,'2027-02-10','Example')",
    [p.s.orgA, calendar.rows[0].id],
  );
  await p.s.su.query("insert into app.hr_settings(organization_id,calendar_id) values ($1,$2)", [
    p.s.orgA,
    calendar.rows[0].id,
  ]);
  const away = (day: string, who = p.actor) => p.core.db.withTenant(who, (tx) => isAway(tx, who.userId, day));
  const days = ["2027-02-01", "2027-02-02", "2027-02-03", "2027-02-04", "2027-02-08", "2027-02-10"];
  const answers: boolean[] = [];
  for (const day of days) answers.push(await away(day));
  expect(answers).toEqual([false, true, true, false, false, true]);
  // Nobody in HR, or another company: no days off known.
  expect(await away("2027-02-02", { ...p.actor, userId: p.s.alexId })).toBe(false);
  expect(await away("2027-02-02", { ...p.actor, organizationId: p.s.orgB, userId: p.s.eveId })).toBe(false);
});

it("does nothing once the company, the person or the agent stopped it after the look was queued", async () => {
  const p = humanPulse(f);
  await p.company(false);
  await look();
  await p.company(true);
  await p.s.su.query("update app.agents set status='error' where id=$1", [p.actor.agentId]);
  await look();
  await p.s.su.query("update app.agents set status='ready' where id=$1", [p.actor.agentId]);
  const { id } = await p.row();
  await lookPulse(p.deps, { ...p.actor, userId: p.s.alexId }, id, p.clock.now());
  await lookPulse(p.deps, { ...p.actor, organizationId: p.s.orgB, userId: p.s.eveId }, id, p.clock.now());
  await p.s.su.query("update app.pulse_people set state='off',decided_by='person',look_at=null,wake_at=null");
  await look();
  expect(await p.wakes()).toEqual([]);
});

/** An older Pulse (ADR-0068) of Sam's that is on, and what its clock does when it is due. */
async function olderPulse() {
  const p = humanPulse(f);
  const { dailyMicros, ...hours } = PULSE_DEFAULTS;
  await p.s.su.query(
    "insert into app.pulse_limits(organization_id,user_id,daily_micros) values ($1,$2,$3) on conflict do nothing",
    [p.s.orgA, p.s.samId, dailyMicros],
  );
  const { rows } = await p.s.su.query(
    "insert into app.pulse_enrollments(organization_id,user_id,agent_id,settings,enabled,next_due_at,last_result) values ($1,$2,$3,$4,true,$5,'checked') returning id",
    [p.s.orgA, p.s.samId, p.actor.agentId, JSON.stringify({ ...hours, timeZone: "UTC" }), p.clock.now()],
  );
  return async () => {
    await queuePulse(p.deps, p.actor, rows[0].id, p.clock.now());
    const checks = await p.s.su.query("select 1 from app.background_occurrences where pulse_id=$1", [
      rows[0].id,
    ]);
    const [row] = (await p.s.su.query("select * from app.pulse_enrollments where id=$1", [rows[0].id])).rows;
    return {
      checks: checks.rows.length,
      enabled: row.enabled,
      last: row.last_result,
      next: row.next_due_at && at(row.next_due_at),
    };
  };
}

it("one Pulse at a time: the old one waits while this one runs and goes on when the company turns it off", async () => {
  const p = humanPulse(f);
  const old = await olderPulse();
  expect(await old()).toEqual({
    checks: 0,
    enabled: true,
    last: "checked",
    next: "2027-01-04T10:00:00.000Z",
  });
  await p.company(false);
  p.clock.set("2027-01-04T10:00:00Z");
  expect(await old()).toMatchObject({ checks: 1, enabled: true, next: "2027-01-04T11:00:00.000Z" });
});

it("a stop is a stop of both: the old one does not come back when the company turns this one off", async () => {
  const p = humanPulse(f);
  const old = await olderPulse();
  await p.core.db.withTenant(p.actor, async (tx) => {
    const person = await lockPulse(tx, { userId: p.actor.userId });
    if (person) await stopPulse(tx, p.deps, person, p.clock.now());
  });
  await p.company(false);
  p.clock.set("2027-01-04T10:00:00Z");
  expect(await old()).toMatchObject({ checks: 0, enabled: false, next: null });
});
