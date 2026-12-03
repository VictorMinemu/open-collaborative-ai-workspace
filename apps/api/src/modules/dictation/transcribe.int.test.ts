import { DEFAULT_SELF_HOSTED_WHISPER_MODEL, DICTATION_ERRORS } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import {
  clearDictationSettings,
  type DictationStack,
  FAKE_DICTATION_TEXT,
  postAudio,
  seedDictationSettings,
  setupAdmin,
  startDictationStack,
  wavBytes,
} from "../../testing-dictation";
import { errorCode, invite } from "../../testing-workzone";

/**
 * 07.13.1.1.5 (D-01, D-03, D-04, D-05): `POST /api/v1/me/dictation` on real PostgreSQL and Redis against the fake
 * engine. A member's recording becomes text through the organization's engine, counted once and audited without text;
 * nothing of the audio or the transcript reaches a log line or an audit row.
 */

let stack: DictationStack;
let su: pg.Client;
let victor: TestClient;
let sam: TestClient;
let samId: string;
let orgId: string;

/** ASCII markers placed in the audio: none may ever show up in a log line. */
const MARKERS: string[] = [];
const marker = (name: string) => {
  const m = `OCW-AUDIO-MARKER-${name}-7f3a`;
  MARKERS.push(m);
  return m;
};

const transcriptions = () => stack.fake.requests("transcription");
const usageOf = async (userId: string) =>
  (
    await su.query("select * from app.dictation_usage_records where user_id = $1 order by created_at", [
      userId,
    ])
  ).rows;
const auditsOf = async (action: string) =>
  (await su.query("select * from app.audit_events where action = $1 order by occurred_at, id", [action]))
    .rows;

beforeAll(async () => {
  stack = await startDictationStack();
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  ({ client: victor, organizationId: orgId } = await setupAdmin(stack));
  ({ client: sam, userId: samId } = await invite(
    stack,
    victor,
    "sam@example.test",
    "Sam Rivera",
    "standard",
  ));
}, 180_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

beforeEach(async () => {
  stack.fake.reset();
  await su.query("truncate app.dictation_usage_records");
  await seedDictationSettings(su, orgId, { engine: "self_hosted" });
});

describe("POST /api/v1/me/dictation through the self-hosted engine (tracer)", () => {
  it("a member's recording becomes text: one engine call, one usage row, one audit row without text", async () => {
    const res = await postAudio(stack.baseUrl, sam, wavBytes({ seconds: 1, marker: marker("ok") }), {
      contentType: "audio/wav",
      durationMs: 3000,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ text: FAKE_DICTATION_TEXT.es, language: "es", durationMs: 3000 });

    const [req, ...rest] = transcriptions();
    expect(rest).toHaveLength(0);
    expect(req?.body).toMatchObject({
      model: DEFAULT_SELF_HOSTED_WHISPER_MODEL,
      language: "es",
      temperature: "0",
    });

    const usage = await usageOf(samId);
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({
      organization_id: orgId,
      engine: "self_hosted",
      model: DEFAULT_SELF_HOSTED_WHISPER_MODEL,
      audio_ms: 3000,
      metered: false,
    });

    const audits = (await auditsOf("dictation.transcribed")).filter((a) => a.user_id === samId);
    const last = audits.at(-1);
    expect(last?.resource_type).toBe("dictation");
    expect(last?.resource_id).toBe(samId);
    expect(last?.metadata).toEqual({
      engine: "self_hosted",
      model: DEFAULT_SELF_HOSTED_WHISPER_MODEL,
      seconds: 3,
      result: "ok",
    });
  });

  it("the engine's longer measure wins over the declared one", async () => {
    const res = await postAudio(stack.baseUrl, sam, wavBytes({ seconds: 1, marker: "FAKE:DUR=12.5" }), {
      contentType: "audio/wav",
      durationMs: 3000,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body?.durationMs).toBe(12500);
    expect((await usageOf(samId))[0]?.audio_ms).toBe(12500);
  });

  it("with no settings row: 409 dictation_not_configured and no engine call", async () => {
    await clearDictationSettings(su, orgId);
    const res = await postAudio(stack.baseUrl, sam, wavBytes(), { contentType: "audio/wav" });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      error: {
        code: "dictation_not_configured",
        message: DICTATION_ERRORS.dictation_not_configured.message,
      },
    });
    expect(errorCode(res)).toBe("dictation_not_configured");
    expect(transcriptions()).toHaveLength(0);
    expect(await usageOf(samId)).toHaveLength(0);
  });

  it("nothing of the audio or the transcript is in a log line or an audit row", async () => {
    await postAudio(stack.baseUrl, sam, wavBytes({ marker: marker("logs") }), { contentType: "audio/wav" });
    const logs = stack.logs.join("\n");
    expect(stack.logs.length).toBeGreaterThan(0);
    expect(logs).not.toContain(FAKE_DICTATION_TEXT.es);
    expect(logs).not.toContain(FAKE_DICTATION_TEXT.en);
    for (const m of MARKERS) expect(logs).not.toContain(m);
    const audits = JSON.stringify((await su.query("select metadata from app.audit_events")).rows);
    expect(audits).not.toContain(FAKE_DICTATION_TEXT.es);
    for (const m of MARKERS) expect(audits).not.toContain(m);
  });
});

describe("cloud engines through the route (D-01, D-02)", () => {
  const GROQ_KEY = "test-groq-key-not-real-route-1234";
  const OPENAI_KEY = "test-openai-key-not-real-route-5678";

  it("Groq with its own key: the engine sees that key and Groq's default model; the usage is metered", async () => {
    const put = await victor.request("PUT", "/api/v1/dictation/settings", {
      engine: "groq",
      apiKey: GROQ_KEY,
    });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    const res = await postAudio(stack.baseUrl, sam, wavBytes(), {
      contentType: "audio/wav",
      durationMs: 4000,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const [req] = transcriptions();
    expect(req?.headers.authorization).toBe(`Bearer ${GROQ_KEY}`);
    expect(req?.body).toMatchObject({ model: "whisper-large-v3-turbo", response_format: "verbose_json" });
    expect((await usageOf(samId))[0]).toMatchObject({ engine: "groq", metered: true, audio_ms: 4000 });
  });

  it("OpenAI with the Settings › Models key: that key, the default model, the declared duration", async () => {
    const provider = await victor.request("POST", "/api/v1/model-providers", {
      provider: "openai",
      apiKey: OPENAI_KEY,
      allowedModels: ["gpt-5.5"],
    });
    expect(provider.status, JSON.stringify(provider.body)).toBe(200);
    const put = await victor.request("PUT", "/api/v1/dictation/settings", {
      engine: "openai",
      keySource: "models",
    });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    const res = await postAudio(stack.baseUrl, sam, wavBytes(), {
      contentType: "audio/wav",
      durationMs: 3000,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body?.durationMs).toBe(3000);
    const [req] = transcriptions();
    expect(req?.headers.authorization).toBe(`Bearer ${OPENAI_KEY}`);
    expect(req?.body).toMatchObject({ model: "gpt-4o-mini-transcribe", response_format: "json" });
    expect((await usageOf(samId))[0]).toMatchObject({ engine: "openai", metered: true, audio_ms: 3000 });

    // The Models key gone: dictation is off again, and nothing reaches an engine.
    const gone = await victor.request("DELETE", "/api/v1/model-providers/openai");
    expect([200, 204], JSON.stringify(gone.body)).toContain(gone.status);
    stack.fake.reset();
    const off = await postAudio(stack.baseUrl, sam, wavBytes(), { contentType: "audio/wav" });
    expect(off.status).toBe(409);
    expect(errorCode(off)).toBe("dictation_not_configured");
    expect(transcriptions()).toHaveLength(0);
  });

  it("no key reaches a log line", () => {
    const logs = stack.logs.join("\n");
    expect(logs).not.toContain(GROQ_KEY);
    expect(logs).not.toContain(OPENAI_KEY);
  });
});
