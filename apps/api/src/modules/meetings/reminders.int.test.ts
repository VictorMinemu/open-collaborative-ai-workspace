import { afterAll, beforeAll, expect, it } from "vitest";
import { meetingCalendar } from "../../testing-meeting-calendar";
import { type MeetingWorld, startMeetingWorld } from "../../testing-meetings";
import { deliverReminder } from "./reminders";

let w: MeetingWorld;
beforeAll(async () => {
  w = await startMeetingWorld();
}, 240000);
afterAll(async () => {
  await w?.stop();
});
const seen = async () =>
  (
    await w.su.query("select id,body,title,silent from app.notices where user_id=$1 and kind='meeting.due'", [
      w.samId,
    ])
  ).rows;
const tick = (id: string, at: number) => deliverReminder(w.core, w.viewer, id, new Date(at));
it("claims exactly once from due inclusive to start exclusive, even after a metadata edit", async () => {
  const a = await meetingCalendar(w);
  const due = Date.parse(a.event.startsAt!) - 600000;
  expect(await tick(a.event.id, due)).toBe(false);
  await a.settings({ remind: true });
  expect(await tick(a.event.id, due - 1)).toBe(false);
  await Promise.all([tick(a.event.id, due), tick(a.event.id, due)]);
  expect(await tick(a.event.id, due + 1)).toBe(false);
  expect(await seen()).toMatchObject([{ title: "Your meeting starts soon", silent: false }]);
  expect(JSON.stringify(await seen())).not.toMatch(/Design review|Riley|Alex/u);
  await w.control({ revision: 2 });
  const changed = (await a.list()).items[0]!;
  expect(await tick(changed.id, due + 1)).toBe(false);
  await w.control({ moveMinutes: 60 });
  const moved = (await a.list()).items[0]!;
  expect(await tick(moved.id, due)).toBe(false);
  expect(await tick(moved.id, due + 3600000 + 1000)).toBe(true);
  expect(await seen()).toHaveLength(2);
  expect((await w.control()).inferences).toBe(0);
});
it("never makes up a missed start, repeats a muted reminder or overlaps a stale occurrence", async () => {
  const a = await meetingCalendar(w);
  const n = (await seen()).length;
  const move = async (minutes: number) => {
    await w.control({ moveMinutes: minutes });
    const event = (await a.list()).items[0]!;
    return { id: event.id, due: Date.parse(event.startsAt!) - 600000 };
  };
  const late = await move(65);
  expect(await tick(late.id, late.due + 600000)).toBe(false);
  expect(await tick(late.id, late.due + 600001)).toBe(false);
  const muted = await move(70);
  expect(
    (await w.sam.request("POST", "/api/v1/me/notice-mutes", { kind: "meeting.due" })).status,
  ).toBeLessThan(300);
  expect(await tick(muted.id, muted.due)).toBe(false);
  expect((await w.sam.request("DELETE", "/api/v1/me/notice-mutes/meeting.due")).status).toBeLessThan(300);
  expect(await tick(muted.id, muted.due + 1)).toBe(false);
  expect(await seen()).toHaveLength(n);
  expect((await w.sam.request("PUT", "/api/v1/me/notice-preferences", { digestEnabled: true })).status).toBe(
    200,
  );
  const digest = await move(75);
  expect(await tick(digest.id, digest.due + 10000)).toBe(true);
  expect((await seen()).filter((row) => row.silent)).toHaveLength(1);
  const removed = await move(80);
  await w.control({ cancelled: true });
  expect(await tick(removed.id, removed.due)).toBe(false);
  expect(await seen()).toHaveLength(n + 1);
});
