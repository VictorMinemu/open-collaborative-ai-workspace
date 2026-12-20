import { afterAll, beforeAll, expect, it } from "vitest";
import { seedDictationSettings, wavBytes } from "../../testing-dictation";
import { type MeetingWorld, startMeetingWorld } from "../../testing-meetings";
import { createModelGateway } from "../model-gateway";
import { createDictationModule } from "./index";

let w: MeetingWorld;
let service: ReturnType<typeof createDictationModule>["service"];
let viewer: { organizationId: string; userId: string; sessionId: string };
beforeAll(async () => {
  w = await startMeetingWorld();
  const session = await w.su.query(
    "select id from auth.session where user_id=$1 and expires_at>now() limit 1",
    [w.samId],
  );
  viewer = { ...w.viewer, sessionId: String(session.rows[0].id) };
  service = createDictationModule(w.core, { gateway: createModelGateway(w.core) }).service;
}, 240000);
afterAll(async () => {
  await w?.stop();
});
const run = (seconds: number, marker = "FAKE:MEETING") => {
  const audio = Buffer.from(wavBytes({ seconds }));
  audio.write(marker, 44);
  return service.transcribeMeasured(viewer, { audio, engine: "self_hosted" });
};
it("validates duration and available daily capacity before dispatch and charges one real receipt", async () => {
  await seedDictationSettings(w.su, w.orgA, { engine: "self_hosted", dailyMinutesCap: 1 });
  await expect(run(301)).rejects.toThrow();
  await expect(run(61)).rejects.toMatchObject({ code: "dictation_cap" });
  expect((await w.control()).transcriptions).toBe(0);
  const a = await run(13);
  expect(a).toMatchObject({
    durationMs: 13000,
    frames: 208000,
    metered: false,
    text: "Synthetic meeting decision.",
  });
  const { rows } = await w.su.query(
    "select id,user_id,audio_ms,engine,metered from app.dictation_usage_records where user_id=$1",
    [w.samId],
  );
  expect(rows).toEqual([
    { id: a.receiptId, user_id: w.samId, audio_ms: 13000, engine: "self_hosted", metered: false },
  ]);
  expect((await w.control()).transcriptions).toBe(1);
  await expect(run(48)).rejects.toMatchObject({ code: "dictation_cap" });
  expect((await w.control()).transcriptions).toBe(1);
});
it("keeps distinct charges for explicit retries, releases busy slots and isolates the authenticated principal", async () => {
  const wrong = { ...viewer, userId: w.eveId, organizationId: w.orgB };
  await expect(
    service.transcribeMeasured(wrong, { audio: Buffer.from(wavBytes()), engine: "self_hosted" }),
  ).rejects.toThrow();
  await expect(run(1, "FAKE:MEETING_RETRY")).rejects.toMatchObject({ code: "dictation_engine_down" });
  const next = await run(1, "FAKE:MEETING_RETRY");
  const { rows } = await w.su.query(
    "select id,audio_ms from app.dictation_usage_records where user_id=$1 order by created_at",
    [w.samId],
  );
  expect(rows).toHaveLength(3);
  expect(rows.at(-1)?.id).toBe(next.receiptId);
  expect(rows.slice(-2).map((r) => r.audio_ms)).toEqual([1000, 1000]);
  expect((await w.control()).transcriptions).toBe(3);
  expect(w.logs.join("")).not.toMatch(/FAKE:MEETING|Synthetic meeting decision/u);
});
