import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { seedDictationSettings, wavBytes } from "../../testing-dictation";
import { meetingAudio } from "../../testing-meeting-audio";
import { type MeetingWorld, startMeetingWorld } from "../../testing-meetings";

let w: MeetingWorld;
beforeAll(async () => {
  w = await startMeetingWorld();
}, 240000);
afterAll(async () => {
  await w?.stop();
});
it("opens only after confirmation, rejects malformed or unordered audio and accounts for 301 seconds once", async () => {
  const { open, status, upload } = meetingAudio(w);
  const req = { engine: "self_hosted", totalFrames: 301 * 16000, confirm: true };
  for (const bad of [
    { confirm: false },
    { totalFrames: 115200001 },
    { totalFrames: 0 },
    { durationMs: 1000 },
    { url: "http://other.invalid" },
  ])
    expect((await w.invoke("POST", "/audio", { ...req, ...bad })).status).toBe(400);
  const id = await open(301);
  for (const as of [w.alex, w.victor, w.eve]) {
    expect((await as.request("GET", "/api/v1/me/meetings/audio/" + id)).status).toBe(404);
    expect((await upload(id, 0, 1, { as })).status).toBe(404);
  }
  expect((await upload(id, 1, 1)).status).toBe(409);
  expect((await upload(id, 0, 1, { type: "audio/webm" })).status).toBe(415);
  expect((await upload(id, 0, 1, { body: Buffer.from(wavBytes({ sampleRate: 8000 })) })).status).toBe(415);
  expect((await upload(id, 0, 301)).status).toBe(413);
  expect((await w.control()).transcriptions).toBe(0);
  const requestKey = randomUUID();
  const a = await upload(id, 0, 300, { requestKey });
  expect(a.status).toBe(200);
  expect(a.body).toMatchObject({ requestKey, part: 0, frames: 4800000, text: "Synthetic meeting decision." });
  expect(a.headers.get("cache-control")).toContain("no-store");
  expect((await upload(id, 0, 1, { requestKey })).status).toBe(409);
  expect((await upload(id, 1, 2)).status).toBe(409);
  const b = await upload(id, 1, 1);
  expect(b.status).toBe(200);
  expect((await upload(id, 2, 1)).status).toBe(409);
  const view = await status(id);
  expect(view).toMatchObject({
    id,
    frames: 4816000,
    totalFrames: 4816000,
    segments: [
      { requestKey, state: "accepted" },
      { requestKey: b.requestKey, state: "accepted" },
    ],
  });
  expect(JSON.stringify(view)).not.toMatch(/Synthetic|decision|FAKE/u);
  expect((await w.control()).transcriptions).toBe(2);
});
it("retries a failed middle segment only after explicit replacement without resending its neighbors", async () => {
  const { open, status, upload } = meetingAudio(w);
  const n = (await w.control()).transcriptions;
  const id = await open(3);
  const a = await upload(id, 0, 1);
  const b = await upload(id, 1, 1, { marker: "FAKE:MEETING_RETRY" });
  expect(b.status).toBeGreaterThanOrEqual(500);
  expect(await status(id)).toMatchObject({
    frames: 16000,
    segments: [
      { requestKey: a.requestKey, state: "accepted" },
      { state: "failed", requestKey: b.requestKey },
    ],
  });
  for (const replace of [undefined, randomUUID()])
    expect((await upload(id, 1, 1, { replace })).status).toBe(409);
  expect((await upload(id, 2, 1)).status).toBe(409);
  expect((await upload(id, 1, 1, { requestKey: b.requestKey, replace: b.requestKey })).status).toBe(409);
  const c = await upload(id, 1, 1, { replace: b.requestKey, marker: "FAKE:MEETING_RETRY" });
  expect(c.status).toBe(200);
  expect((await upload(id, 2, 1)).status).toBe(200);
  expect((await w.control()).transcriptions - n).toBe(4);
  const { rows } = await w.su.query("select receipt_id from app.meeting_segments where intake_id=$1", [id]);
  expect(new Set(rows.map((r) => r.receipt_id)).size).toBe(4);
  expect(rows.every((r) => r.receipt_id)).toBe(true);
});
it("returns numeric status for a lost response and never automatically retries a charged frame", async () => {
  const { open, status, upload } = meetingAudio(w);
  const id = await open(1);
  const before = (await w.control()).transcriptions;
  const key = randomUUID();
  const results = await Promise.all([
    upload(id, 0, 1, { requestKey: key }),
    upload(id, 0, 1, { requestKey: key }),
  ]);
  expect(results.filter((r) => r.status === 200)).toHaveLength(1);
  expect((await status(id)).segments).toMatchObject([{ requestKey: key, state: "accepted" }]);
  expect((await upload(id, 0, 1)).status).toBe(409);
  expect((await w.control()).transcriptions - before).toBe(1);
  const explicit = await upload(id, 0, 1, { replace: key });
  expect(explicit.status).toBe(200);
  expect(await status(id)).toMatchObject({
    frames: 16000,
    segments: [{ requestKey: explicit.requestKey, state: "accepted" }],
  });
  expect((await w.control()).transcriptions - before).toBe(2);
});
it("releases a preflight denial for safe retry and enforces expiry, cancellation, daily budget and engine drift", async () => {
  const { open, status, upload } = meetingAudio(w);
  const id = await open(1);
  const n = (await w.control()).transcriptions;
  await seedDictationSettings(w.su, w.orgA, { engine: null });
  const blocked = await upload(id, 0, 1);
  expect(blocked.status).toBeGreaterThanOrEqual(400);
  expect((await status(id)).segments).toEqual([]);
  await seedDictationSettings(w.su, w.orgA, { engine: "self_hosted", dailyMinutesCap: 1 });
  expect((await upload(id, 0, 1)).status).toBeGreaterThanOrEqual(400);
  await seedDictationSettings(w.su, w.orgA, { engine: "self_hosted" });
  expect((await upload(id, 0, 1, { requestKey: blocked.requestKey })).status).toBe(200);
  const expired = await open(1);
  await w.su.query("update app.meeting_intakes set expires_at=now() where id=$1", [expired]);
  expect((await upload(expired, 0, 1)).status).toBe(404);
  expect((await w.invoke("DELETE", "/audio/" + id)).status).toBe(204);
  expect((await w.invoke("GET", "/audio/" + id)).status).toBe(404);
  expect((await w.control()).transcriptions - n).toBe(1);
});
