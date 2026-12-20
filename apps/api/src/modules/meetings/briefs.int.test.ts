import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { runProbes } from "../../../../../scripts/chmu-probes";
import { ok } from "../../testing-connectors";
import { meetingCalendar } from "../../testing-meeting-calendar";
import { projectChat } from "../../testing-meeting-review";
import { type MeetingWorld, meetingsPath, startMeetingWorld } from "../../testing-meetings";

let w: MeetingWorld;
beforeAll(async () => {
  w = await startMeetingWorld();
}, 240000);
afterAll(async () => {
  await w?.stop();
});
it("prepares manually with scheduling off, stores only validated citations and drops derived text after a source edit", async () => {
  const a = await meetingCalendar(w);
  const room = await projectChat(w);
  const reference = runProbes().event;
  const msg = await ok(
    w.victor.request("POST", `/api/v1/conversations/${room.id}/messages`, {
      body: "Design review. Check the emerald budget. " + reference,
    }),
  );
  expect(msg.body.includes(reference)).toBe(true);
  const request = {
    requestId: randomUUID(),
    model: w.meetingModel,
    revision: a.event.revision,
    conversationIds: [room.id],
  };
  for (const actor of [w.alex, w.victor, w.eve])
    expect((await actor.request("POST", meetingsPath + a.path + "/brief", request)).status).toBe(404);
  expect((await w.control()).inferences).toBe(0);
  const answer = await ok(w.invoke("POST", a.path + "/brief", request));
  expect(answer).toMatchObject({
    effective: { prepare: false, remind: false },
    brief: { state: "available", document: { questions: [{ citations: ["r1"] }] } },
  });
  expect(answer.brief.sources).toHaveLength(2);
  expect((await w.invoke("POST", a.path + "/brief", request)).status).toBe(409);
  expect((await w.control()).inferences).toBe(1);
  const data = await w.su.query(
    "select brief,source_refs,brief_until,starts_at from app.meeting_occurrences where id=$1",
    [a.event.id],
  );
  const row = data.rows[0];
  expect(row.brief_until.getTime() - row.starts_at.getTime()).toBe(86400000);
  expect(JSON.stringify(row).includes(reference)).toBe(false);
  expect(JSON.stringify(row)).not.toMatch(/Alex|Riley|emerald|Design review/u);
  expect((await a.detail()).brief.state).toBe("available");
  await ok(w.victor.request("PATCH", "/api/v1/messages/" + msg.id, { body: "Design review. Postponed." }));
  const stale = await a.detail();
  expect(stale.brief.state).not.toBe("available");
  expect(JSON.stringify(stale)).not.toContain("Confirm outstanding");
  expect(
    (await w.su.query("select brief from app.meeting_occurrences where id=$1", [a.event.id])).rows[0].brief,
  ).toBeNull();
  expect((await w.control()).inferences).toBe(1);
});
it("fails closed after calendar authority changes and cannot substitute another selected account", async () => {
  const a = await meetingCalendar(w);
  const n = (await w.control()).inferences;
  const req = { requestId: randomUUID(), model: w.meetingModel, revision: a.event.revision };
  await w.setDefault(w.summit);
  await w.control({ hidden: true });
  expect((await w.invoke("POST", a.path + "/brief", req)).status).toBe(404);
  expect((await w.control()).inferences).toBe(n);
  await w.control({ hidden: false, revision: 2 });
  expect((await w.invoke("POST", a.path + "/brief", req)).status).toBe(409);
  expect((await w.control()).inferences).toBe(n);
});

it("retains a short event's brief only until its end and refuses a completed event before inference", async () => {
  const clock = Date.now();
  const until = clock + 22 * 60000;
  await w.control({
    now: clock,
    revision: 21,
    moveMinutes: 0,
    durationMinutes: 10,
    cancelled: false,
    revoked: false,
  });
  const a = await meetingCalendar(w);
  const generate = (path: string, revision: string) =>
    w.invoke("POST", path + "/brief", {
      revision,
      requestId: randomUUID(),
      model: w.meetingModel,
      conversationIds: [],
    });
  const answer = await ok(generate(a.path, a.event.revision));
  expect(Date.parse(answer.brief.expiresAt)).toBe(until);
  const row = await w.su.query("select brief_until from app.meeting_occurrences where id=$1", [a.event.id]);
  expect(row.rows[0].brief_until.getTime()).toBe(until);
  const invocations = (await w.control()).inferences;
  await w.control({ revision: 22, moveMinutes: -30 });
  const moved = await a.detail();
  expect(moved.brief.state).not.toBe("available");
  expect((await generate(a.path, moved.revision)).status).toBe(409);
  expect((await w.control()).inferences).toBe(invocations);
});
