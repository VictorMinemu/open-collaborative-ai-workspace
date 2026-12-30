import { randomUUID } from "node:crypto";
import { PULSE_DEFAULTS, PULSE_PLAN_DEFAULTS } from "@ocw/contracts";
import { beforeEach, expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { ok, type Res } from "../../testing-sandbox";
import { humanPulse } from "./testing-human-pulse";

const f = useBackground();
beforeEach(async () => {
  const p = humanPulse(f);
  await p.reset();
  await p.company(false);
});

const at = (value: unknown) => new Date(value as string).toISOString();
/** The old Pulse of `agentId`, through its own screen. */
async function oldPulse(agentId: string, hours: object = {}) {
  const { s } = humanPulse(f);
  const path = `/api/v1/background/${agentId}/pulse`;
  const review = {
    settings: { ...PULSE_DEFAULTS, timeZone: "UTC", ...hours },
    expectedVersion: 0,
    expectedLimitVersion: Number(
      (await s.su.query("select version from app.pulse_limits where user_id=$1", [s.samId])).rows[0]
        ?.version ?? 0,
    ),
  };
  const { actionHash } = await ok(s.sam.request("POST", `${path}/preview`, review) as Promise<Res>);
  await ok(
    s.sam.request("PUT", path, {
      ...review,
      action: "enable",
      actionHash,
      requestId: randomUUID(),
    }) as Promise<Res>,
  );
  return {
    stop: () =>
      ok(
        s.sam.request("PUT", path, {
          action: "disable",
          expectedVersion: 1,
          requestId: randomUUID(),
        }) as Promise<Res>,
      ),
  };
}

it("signs nobody up until an administrator turns Pulse on, and only that company", async () => {
  const p = humanPulse(f);
  await p.tick();
  expect(await p.row()).toBeUndefined();
  const refused = await p.s.sam.request("PUT", "/api/v1/bot-policy", { pulseEnabled: true });
  expect(refused.status).toBe(403);

  expect((await p.company(true)).pulseEnabled).toBe(true);
  await Promise.all([p.tick(), p.tick()]);
  const row = await p.row();
  expect(row).toMatchObject({
    organization_id: p.s.orgA,
    agent_id: p.actor.agentId,
    state: "waiting",
    decided_by: "default",
    plan: { ...PULSE_PLAN_DEFAULTS, timeZone: "UTC" },
  });
  // Turned on at nine on a working day: it introduces itself today.
  expect(at(row.wake_at)).toBe("2027-01-04T09:00:00.000Z");
  const others = await p.s.su.query("select 1 from app.pulse_people where organization_id<>$1", [p.s.orgA]);
  expect(others.rows).toEqual([]);
  const audit = await p.s.su.query(
    "select actor_kind,user_id,agent_id,metadata from app.audit_events where action='background.pulse_signed_up' and resource_id=$1",
    [row.id],
  );
  expect(audit.rows).toEqual([
    { actor_kind: "system", user_id: p.s.samId, agent_id: p.actor.agentId, metadata: { state: "waiting" } },
  ]);
});

it("waits for the next working day when there is no time left today", async () => {
  const p = humanPulse(f);
  await p.company(true);
  p.clock.set("2027-01-08T16:30:00Z"); // Friday
  await p.tick();
  expect(at((await p.row()).wake_at)).toBe("2027-01-11T09:00:00.000Z");
});

it("signs nobody up without a time zone or during the interview", async () => {
  const p = humanPulse(f);
  await p.company(true);
  await p.s.su.query("update app.person_preferences set time_zone=null where user_id=$1", [p.s.samId]);
  await p.tick();
  expect(await p.row()).toBeUndefined();
  await p.s.su.query("update app.person_preferences set time_zone='UTC' where user_id=$1", [p.s.samId]);
  await p.s.su.query(
    "insert into app.agent_onboarding(organization_id,agent_id,owner_user_id,status,conversation_id) values ($1,$2,$3,'running',uuidv7())",
    [p.s.orgA, p.actor.agentId, p.s.samId],
  );
  await p.tick();
  expect(await p.row()).toBeUndefined();
});

it("keeps the agent, days and hours of an old Pulse that is on", async () => {
  const p = humanPulse(f);
  const second = await p.secondAgent("Vega");
  await oldPulse(second, { days: [1, 2], start: "08:00", end: "14:00", timeZone: "Europe/Madrid" });
  await p.company(true);
  await p.tick();
  expect(await p.row()).toMatchObject({
    agent_id: second,
    plan: { ...PULSE_PLAN_DEFAULTS, days: [1, 2], start: "08:00", end: "14:00", timeZone: "Europe/Madrid" },
  });
  await p.s.su.query("update app.agents set deleted_at=now() where id=$1", [second]);
});

it("takes an old stop as a no, also after that agent is deleted", async () => {
  const p = humanPulse(f);
  const second = await p.secondAgent("Rigel");
  await (await oldPulse(second)).stop();
  await p.s.su.query("update app.agents set deleted_at=now() where id=$1", [second]);
  await p.company(true);
  await p.tick();
  expect(await p.row()).toMatchObject({ state: "off", decided_by: "person", look_at: null, wake_at: null });
  await p.company(false);
  await p.company(true);
  await p.tick();
  expect((await p.row()).state).toBe("off");
});

it("does not take a suspension as a no", async () => {
  const p = humanPulse(f);
  await oldPulse(p.actor.agentId);
  const member = (action: string) =>
    ok(p.s.victor.request("POST", `/api/v1/members/${p.s.samId}/${action}`) as Promise<Res>);
  await member("deactivate");
  await member("reactivate");
  const old = await p.s.su.query("select enabled,stopped_at,last_result from app.pulse_enrollments");
  expect(old.rows).toEqual([{ enabled: false, stopped_at: null, last_result: "interrupted" }]);
  await p.company(true);
  await p.tick();
  expect((await p.row()).state).toBe("waiting");
});

it("moves to the person's other agent when theirs is gone, and introduces itself again", async () => {
  const p = humanPulse(f);
  await p.company(true);
  await p.tick();
  const before = await p.row();
  await p.s.su.query("update app.pulse_people set state='on',conversation_id=uuidv7() where id=$1", [
    before.id,
  ]);
  const second = await p.secondAgent("Lyra");
  await p.s.su.query("update app.agents set deleted_at=now() where id=$1", [p.actor.agentId]);
  await p.tick();
  expect(await p.row()).toMatchObject({
    id: before.id,
    agent_id: second,
    state: "waiting",
    conversation_id: null,
  });
  await p.s.su.query("update app.agents set deleted_at=now() where id=$1", [second]);
});
