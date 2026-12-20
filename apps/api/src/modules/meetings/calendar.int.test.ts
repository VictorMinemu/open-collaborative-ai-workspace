import { afterAll, beforeAll, expect, it } from "vitest";
import { ok } from "../../testing-connectors";
import { meetingCalendar } from "../../testing-meeting-calendar";
import { type MeetingWorld, meetingsPath, startMeetingWorld } from "../../testing-meetings";

let w: MeetingWorld;
beforeAll(async () => {
  w = await startMeetingWorld();
}, 240000);
afterAll(async () => {
  await w?.stop();
});
it("selects one exact calendar, keeps manual access separate and scopes pagination to its owner and connection", async () => {
  const a = await meetingCalendar(w);
  expect(a.calendar).toMatchObject({ prepare: false, remind: false, calendarId: "primary" });
  expect(a.event).toMatchObject({
    prepare: null,
    remind: null,
    effective: { prepare: false, remind: false },
    notifyAt: null,
    prepareAt: null,
  });
  expect(a.first.next).toBeTruthy();
  await w.setDefault(w.summit);
  const page = await a.list(a.first.next!);
  expect(page.items[0]).toMatchObject({
    date: "2026-12-21",
    startsAt: null,
    notifyAt: null,
    prepareAt: null,
  });
  const b = await meetingCalendar(w, w.summit);
  expect(b.event.id).not.toBe(a.event.id);
  const before = await w.count();
  expect((await w.invoke("POST", "/calendar", { ...b.choice, cursor: a.first.next })).status).toBe(409);
  for (const actor of [w.victor, w.eve, w.alex]) {
    expect((await actor.request("GET", meetingsPath + a.path)).status).toBe(404);
    expect((await actor.request("POST", meetingsPath + "/calendar", a.choice)).status).toBe(404);
    expect(
      (
        await actor.request("PATCH", meetingsPath + a.root, {
          sourceVersion: a.binding.version,
          prepare: true,
        })
      ).status,
    ).toBe(404);
  }
  expect(await w.count()).toBe(before);
  expect((await w.control()).inferences).toBe(0);
  const { rows } = await w.su.query("select to_jsonb(o) as data from app.meeting_occurrences o where id=$1", [
    a.event.id,
  ]);
  expect(JSON.stringify(rows[0])).not.toMatch(/Design review|Alex|Riley|fixture-atlas/u);
});
it("independently inherits or overrides each opt-in and makes unlink immediately neutral", async () => {
  const a = await meetingCalendar(w);
  await a.settings({ prepare: true });
  expect(await a.detail()).toMatchObject({
    effective: { prepare: true, remind: false },
    prepareAt: expect.any(String),
    notifyAt: null,
  });
  await a.override({ prepare: false, remind: true });
  expect(await a.detail()).toMatchObject({
    effective: { prepare: false, remind: true },
    prepareAt: null,
    notifyAt: expect.any(String),
  });
  await a.settings({ remind: true, prepare: false });
  await a.override({ prepare: true, remind: false });
  expect(await a.detail()).toMatchObject({ effective: { prepare: true, remind: false } });
  await a.override({ prepare: null, remind: null });
  expect(await a.detail()).toMatchObject({ effective: { prepare: false, remind: true } });
  expect((await w.invoke("PATCH", a.path, { revision: "b".repeat(64), prepare: true })).status).toBe(409);
  expect((await w.invoke("DELETE", a.root)).status).toBe(204);
  const next = await a.list();
  expect(next.items[0]).toMatchObject({
    prepare: null,
    remind: null,
    effective: { prepare: false, remind: false },
  });
  expect((await w.control()).inferences).toBe(0);
  await ok(w.sam.request("DELETE", w.path + "/" + w.atlas));
  expect((await w.invoke("GET", a.path)).status).toBe(404);
});
