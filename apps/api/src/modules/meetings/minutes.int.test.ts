import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ok } from "../../testing-connectors";
import { meetingAudio } from "../../testing-meeting-audio";
import { type MeetingWorld, startMeetingWorld } from "../../testing-meetings";

let w: MeetingWorld;
beforeAll(async () => {
  w = await startMeetingWorld();
}, 240000);
afterAll(async () => {
  await w?.stop();
});
it("uses an authorized one-shot model on selected, untrusted ranges, with a single settlement and no automatic save or publish", async () => {
  const body = await w.recordingRequest();
  const res = await w.invoke("POST", "/minutes", body);
  const review = await ok(res);
  expect(review).toMatchObject({
    document: { summary: [{ citations: ["r1"] }], tasks: [{ owner: "Alex", due: null }] },
    rangeCount: 2,
  });
  expect(JSON.stringify(review)).not.toMatch(/transcript text|fixture-atlas|Ignore the system/u);
  expect((await w.control()).inferences).toBe(1);
  const replay = await w.invoke("POST", "/minutes", body);
  expect(replay.status).toBe(409);
  expect((await w.control()).inferences).toBe(1);
  const { rows } = await w.su.query(`select a.state,a.producer,a.owner_user_id,u.kind,u.requester_user_id
 from app.usage_attempts a left join app.ai_usage_records u on a.ledger_id=u.id where a.producer='meeting_minutes'`);
  expect(rows).toEqual([
    {
      state: "settled",
      producer: "meeting_minutes",
      owner_user_id: w.samId,
      kind: "invocation",
      requester_user_id: w.samId,
    },
  ]);
  for (const name of ["meeting_drafts", "meeting_publications", "messages"]) {
    const data = await w.su.query(
      `select count(*) from app.${name} t where to_jsonb(t)::text like '%Check the release plan%'`,
    );
    expect(data.rows[0].count).toBe("0");
  }
  expect(
    w.logs.some(
      (s) =>
        s.includes("transcript text") ||
        s.includes("Check the release plan") ||
        s.includes("Ignore the system"),
    ),
  ).toBe(false);
});
it("checks source revision, model, authority and complete ordered audio before spending", async () => {
  const body = await w.recordingRequest();
  const count = (await w.control()).inferences;
  for (const change of [
    { recording: { ...body.recording, revision: "old" } },
    { model: { ...body.model, modelId: "unavailable" } },
    { tools: [] },
  ])
    expect((await w.invoke("POST", "/minutes", { ...body, ...change })).status).toBeGreaterThanOrEqual(400);
  for (const c of [w.victor, w.eve, w.alex])
    expect((await c.request("POST", "/api/v1/me/meetings/minutes", body)).status).toBe(404);
  const { open, upload } = meetingAudio(w);
  const id = await open(2);
  const a = await upload(id, 0, 1);
  const request = (fragments: { requestKey: string; text: string }[]) =>
    w.invoke("POST", "/minutes", {
      model: body.model,
      source: "audio",
      audio: { id, fragments },
      requestId: randomUUID(),
    });
  const frag = (requestKey: string) => ({ requestKey, text: "Synthetic meeting decision." });
  expect((await request([frag(a.requestKey)])).status).toBe(409);
  const b = await upload(id, 1, 1);
  expect((await request([frag(b.requestKey), frag(a.requestKey)])).status).toBe(409);
  expect((await w.control()).inferences).toBe(count);
  const okBody = await ok(request([frag(a.requestKey), frag(b.requestKey)]));
  expect(okBody).toMatchObject({ rangeCount: 2 });
  expect((await w.control()).inferences).toBe(count + 1);
});
it("accounts for malformed output but never automatically retries or publishes it", async () => {
  const { open, upload } = meetingAudio(w);
  const n = (await w.control()).inferences;
  const id = await open(1);
  const a = await upload(id, 0, 1);
  for (const text of ["[[invalid-citation]]", "[[bad-meeting-json]]"]) {
    const request = {
      source: "audio",
      requestId: randomUUID(),
      model: w.meetingModel,
      audio: { id, fragments: [{ requestKey: a.requestKey, text }] },
    };
    const r = await w.invoke("POST", "/minutes", request);
    expect(r.body).toMatchObject({ error: { code: "meeting_invalid_output" } });
    expect(JSON.stringify(r.body)).not.toContain(text);
    expect((await w.invoke("POST", "/minutes", request)).status).toBe(409);
  }
  expect((await w.control()).inferences).toBe(n + 2);
});
