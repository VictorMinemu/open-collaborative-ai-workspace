import { afterAll, beforeAll, expect, it } from "vitest";
import { runProbes } from "../../../../../scripts/chmu-probes";
import { ok } from "../../testing-connectors";
import { reviewMeeting } from "../../testing-meeting-review";
import { type MeetingWorld, meetingsPath, startMeetingWorld } from "../../testing-meetings";

let w: MeetingWorld;
beforeAll(async () => {
  w = await startMeetingWorld();
}, 240000);
afterAll(async () => {
  await w?.stop();
});
it("binds a transient proof to one authorized review, even across duplicate saves", async () => {
  const { review, save } = await reviewMeeting(w);
  const editedNote = runProbes().meeting;
  save.document.summary[0]!.text += " " + editedNote;
  expect((await ok(w.invoke("GET", "/drafts"))).items).toEqual([]);
  for (const as of [w.alex, w.victor, w.eve]) {
    expect((await as.request("POST", meetingsPath + "/drafts", save)).status).toBe(404);
  }
  for (const bad of [
    { confirm: false },
    { attendees: ["Alex"] },
    { document: { ...save.document, summary: [{ text: "Hello", citations: ["r9"] }] } },
  ])
    expect((await w.invoke("POST", "/drafts", { ...save, ...bad })).status).toBe(400);
  const results = await Promise.all([w.invoke("POST", "/drafts", save), w.invoke("POST", "/drafts", save)]);
  expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
  const draft = await ok(results.find((r) => r.status === 201)!, 201);
  expect(draft).toMatchObject({ revision: 1, rangeCount: review.rangeCount });
  expect(JSON.stringify(draft.document).includes(editedNote)).toBe(true);
  const { rows } = await w.su.query(
    "select document,expires_at from app.meeting_drafts where owner_user_id=$1",
    [w.samId],
  );
  expect(rows).toHaveLength(1);
  expect(rows[0].document).toEqual(save.document);
  expect(draft.document).toEqual(save.document);
  expect(new Date(rows[0].expires_at).getTime() - Date.now()).toBeGreaterThan(29 * 86400000);
  expect(
    w.logs.some((x) => x.includes(save.document.summary[0]!.text) || x.includes("transcript text")),
  ).toBe(false);
  const path = "/drafts/" + draft.id;
  for (const as of [w.alex, w.victor, w.eve]) {
    expect((await as.request("GET", meetingsPath + path)).status).toBe(404);
    expect((await ok(as.request("GET", meetingsPath + "/drafts"))).items).toEqual([]);
    expect((await as.request("DELETE", meetingsPath + path + "?revision=1")).status).toBe(404);
  }
  const document = { ...save.document, tasks: [] };
  const edit = { document, revision: 1 };
  const update = await ok(w.invoke("PATCH", path, edit));
  expect(update).toMatchObject({ document, revision: 2 });
  const stale = await w.invoke("PATCH", path, edit);
  expect(stale.status).toBe(409);
  expect(JSON.stringify(stale.body)).not.toContain("Reviewed");
  expect((await w.invoke("DELETE", path + "?revision=1")).status).toBe(409);
  expect((await w.invoke("DELETE", path + "?revision=2")).status).toBe(204);
  expect((await w.invoke("GET", path)).status).toBe(404);
});
it("hides a draft and invalidates an unsaved proof on a source change", async () => {
  const saved = await (await reviewMeeting(w)).commit();
  const { save } = await reviewMeeting(w);
  await w.control({ revision: 2 });
  expect((await w.invoke("POST", "/drafts", save)).status).toBe(409);
  expect((await w.invoke("GET", "/drafts/" + saved.id)).status).toBe(404);
  expect((await ok(w.invoke("GET", "/drafts"))).items).toEqual([]);
});
