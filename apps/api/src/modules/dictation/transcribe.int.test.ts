import { DEFAULT_SELF_HOSTED_WHISPER_MODEL, DICTATION_ERRORS, DICTATION_MAX_BYTES } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type TestClient, WEB_ORIGIN } from "../../testing";
import {
  clearDictationSettings,
  type DictationStack,
  FAKE_DICTATION_TEXT,
  m4aBytes,
  moveToNewOrganization,
  mp3Bytes,
  oggOpusBytes,
  postAudio,
  seedDictationSettings,
  setupAdmin,
  startDictationStack,
  wavBytes,
  webmBytes,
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
  await su.query("truncate app.meeting_segments, app.dictation_usage_records");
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

/** The contract's exact refusal body. */
function expectContract(
  res: { status: number; body: Record<string, unknown> | null },
  code: keyof typeof DICTATION_ERRORS,
) {
  expect(res.status, JSON.stringify(res.body)).toBe(DICTATION_ERRORS[code].status);
  expect(res.body).toEqual({ error: { code, message: DICTATION_ERRORS[code].message } });
}

const seedUsage = (userId: string, audioMs: number, at = "now()") =>
  su.query(
    `insert into app.dictation_usage_records (organization_id, user_id, engine, model, audio_ms, metered, created_at)
     values ($1, $2, 'self_hosted', 'm', $3, false, ${at})`,
    [orgId, userId, audioMs],
  );

describe("refusals that cost nothing come before the body (D-05)", () => {
  it("a declared duration over 5 minutes", async () => {
    expectContract(
      await postAudio(stack.baseUrl, sam, wavBytes(), { contentType: "audio/wav", durationMs: 300_001 }),
      "dictation_too_long",
    );
    expect(transcriptions()).toHaveLength(0);
  });

  it("a content type that is not one of the five", async () => {
    for (const contentType of ["text/plain", "audio/flac", null]) {
      expectContract(
        await postAudio(stack.baseUrl, sam, wavBytes(), { contentType }),
        "dictation_unsupported_audio",
      );
    }
    expect(transcriptions()).toHaveLength(0);
  });

  it("a body over 10 MB", async () => {
    const big = new Uint8Array(DICTATION_MAX_BYTES + 1);
    big.set(wavBytes({ seconds: 0.1 }));
    expectContract(
      await postAudio(stack.baseUrl, sam, big, { contentType: "audio/wav" }),
      "dictation_too_large",
    );
    expect(transcriptions()).toHaveLength(0);
  });

  it("a missing duration", async () => {
    const res = await postAudio(stack.baseUrl, sam, wavBytes(), {
      contentType: "audio/wav",
      durationMs: null,
    });
    expect(res.status).toBe(400);
    expect(transcriptions()).toHaveLength(0);
  });

  it("the daily cap: yesterday does not count, the clip that crosses it is kept, then 429", async () => {
    await seedUsage(samId, 10 * 3_600_000, "now() - interval '1 day'");
    await seedUsage(samId, 3_599_000);
    const crossing = await postAudio(stack.baseUrl, sam, wavBytes(), {
      contentType: "audio/wav",
      durationMs: 5000,
    });
    expect(crossing.status, JSON.stringify(crossing.body)).toBe(200);
    stack.fake.reset();
    expectContract(
      await postAudio(stack.baseUrl, sam, wavBytes(), { contentType: "audio/wav" }),
      "dictation_cap",
    );
    expect(transcriptions()).toHaveLength(0);
    const me = await sam.request("GET", "/api/v1/me/dictation");
    expect(me.body?.secondsUsedToday).toBe(3604);
  });
});

describe("one dictation in flight per member, so the cap holds under a burst (review WR-01)", () => {
  it("at 59:50 of 60 minutes, a second clip during the first is refused; after it, the cap is reached", async () => {
    await seedUsage(samId, 3_590_000);
    const slow = postAudio(stack.baseUrl, sam, wavBytes({ seconds: 1, marker: "FAKE:SLOW=1.5" }), {
      contentType: "audio/wav",
      durationMs: 60_000,
    });
    // Let the first one take its slot before the burst.
    await new Promise((r) => setTimeout(r, 300));
    const burst = await Promise.all(
      [1, 2, 3].map(() => postAudio(stack.baseUrl, sam, wavBytes(), { contentType: "audio/wav" })),
    );
    for (const res of burst) expectContract(res, "dictation_in_progress");
    // Another member is not held up by Sam's dictation.
    const other = await postAudio(stack.baseUrl, victor, wavBytes(), { contentType: "audio/wav" });
    expect(other.status, JSON.stringify(other.body)).toBe(200);
    const first = await slow;
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(transcriptions()).toHaveLength(2);
    expect(await usageOf(samId)).toHaveLength(2);
    // The slot is free again, and the cap now refuses.
    expectContract(
      await postAudio(stack.baseUrl, sam, wavBytes(), { contentType: "audio/wav" }),
      "dictation_cap",
    );
  });

  it("a refused request gives its slot back at once", async () => {
    expectContract(
      await postAudio(stack.baseUrl, sam, wavBytes(), { contentType: "audio/webm" }),
      "dictation_unsupported_audio",
    );
    const res = await postAudio(stack.baseUrl, sam, wavBytes(), { contentType: "audio/wav" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  });
});

describe("the audio itself (D-05)", () => {
  it("bytes that are not the declared format are refused before any engine call", async () => {
    expectContract(
      await postAudio(stack.baseUrl, sam, wavBytes(), { contentType: "audio/webm" }),
      "dictation_unsupported_audio",
    );
    expect(transcriptions()).toHaveLength(0);
  });

  it("every recorder format is accepted", async () => {
    const cases: Array<[string, Uint8Array]> = [
      ["audio/webm;codecs=opus", webmBytes()],
      ["audio/webm", webmBytes()],
      ["audio/ogg", oggOpusBytes()],
      ["audio/mp4", m4aBytes()],
      ["audio/mpeg", mp3Bytes()],
      ["audio/wav", wavBytes()],
    ];
    for (const [contentType, bytes] of cases) {
      const res = await postAudio(stack.baseUrl, sam, bytes, { contentType });
      expect(res.status, `${contentType}: ${JSON.stringify(res.body)}`).toBe(200);
    }
    expect(transcriptions()).toHaveLength(cases.length);
  });
});

describe("the server measures the clip, never the client's durationMs (review CR-01)", () => {
  const OPENAI_KEY = "test-openai-key-not-real-measure-4242";
  /** `bytes` of webm: an EBML header and zeros (the fake engine reads none of it). */
  const webmOf = (bytes: number) => {
    const body = new Uint8Array(bytes);
    body.set(webmBytes());
    return body;
  };

  it("OpenAI (no engine duration), 1 s declared, 1.5 MB of webm: counted as the 250 s the bytes last", async () => {
    const put = await victor.request("PUT", "/api/v1/dictation/settings", {
      engine: "openai",
      apiKey: OPENAI_KEY,
    });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    const res = await postAudio(stack.baseUrl, sam, webmOf(1_500_000), {
      contentType: "audio/webm;codecs=opus",
      durationMs: 1000,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body?.durationMs).toBe(250_000);
    expect(transcriptions()).toHaveLength(1);
    expect((await usageOf(samId))[0]).toMatchObject({ engine: "openai", audio_ms: 250_000 });
    const last = (await auditsOf("dictation.transcribed")).at(-1);
    expect(last?.metadata).toMatchObject({ engine: "openai", seconds: 250 });
  });

  it("webm over its type's cap (more than 5 minutes even at 48 kbps): 413 before any engine call", async () => {
    expectContract(
      await postAudio(stack.baseUrl, sam, webmOf(2_000_000), {
        contentType: "audio/webm",
        durationMs: 1000,
      }),
      "dictation_too_large",
    );
    expect(transcriptions()).toHaveLength(0);
    expect(await usageOf(samId)).toHaveLength(0);
  });

  it("the same body streamed without a content-length is cut while it streams", async () => {
    const big = webmOf(2_000_000);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let at = 0; at < big.byteLength; at += 64 * 1024)
          controller.enqueue(big.subarray(at, at + 64 * 1024));
        controller.close();
      },
    });
    const res = await fetch(`${stack.baseUrl}/api/v1/me/dictation?durationMs=1000`, {
      method: "POST",
      headers: { origin: WEB_ORIGIN, cookie: sam.cookieHeader, "content-type": "audio/webm" },
      body: stream,
      duplex: "half",
    } as RequestInit);
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    expectContract({ status: res.status, body }, "dictation_too_large");
    expect(transcriptions()).toHaveLength(0);
  });

  it("WAV is measured from its header: 400 s of 8 kHz 8-bit with 1 s declared is too long, no engine call", async () => {
    expectContract(
      await postAudio(stack.baseUrl, sam, wavBytes({ seconds: 400, sampleRate: 8_000, bitsPerSample: 8 }), {
        contentType: "audio/wav",
        durationMs: 1000,
      }),
      "dictation_too_long",
    );
    expect(transcriptions()).toHaveLength(0);
    expect(await usageOf(samId)).toHaveLength(0);
  });

  it("a WAV of 10 s declared as 1 s is counted 10 s", async () => {
    const res = await postAudio(stack.baseUrl, sam, wavBytes({ seconds: 10 }), {
      contentType: "audio/wav",
      durationMs: 1000,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await usageOf(samId))[0]?.audio_ms).toBe(10_000);
  });
});

describe("engine outcomes answer the contract's sentences (D-05)", () => {
  const lastAudit = async () => (await auditsOf("dictation.transcribed")).at(-1)?.metadata;

  it("engine down: 502, audited, no usage", async () => {
    expectContract(
      await postAudio(stack.baseUrl, sam, wavBytes({ marker: "FAKE:STATUS=503" }), {
        contentType: "audio/wav",
      }),
      "dictation_engine_down",
    );
    expect(await lastAudit()).toMatchObject({ engine: "self_hosted", result: "engine_down" });
    expect(await usageOf(samId)).toHaveLength(0);
  });

  it("engine refused: 502", async () => {
    expectContract(
      await postAudio(stack.baseUrl, sam, wavBytes({ marker: "FAKE:STATUS=401" }), {
        contentType: "audio/wav",
      }),
      "dictation_engine_refused",
    );
    expect(await lastAudit()).toMatchObject({ result: "engine_refused" });
  });

  it("the engine's own size refusal: 413", async () => {
    expectContract(
      await postAudio(stack.baseUrl, sam, wavBytes({ marker: "FAKE:STATUS=413" }), {
        contentType: "audio/wav",
      }),
      "dictation_too_long",
    );
  });

  it("silence: 422, audited, and counted (the engine processed it)", async () => {
    expectContract(
      await postAudio(stack.baseUrl, sam, wavBytes({ marker: "FAKE:SILENCE" }), { contentType: "audio/wav" }),
      "dictation_no_speech",
    );
    expect(await lastAudit()).toMatchObject({ result: "no_speech", seconds: 3 });
    expect(await usageOf(samId)).toHaveLength(1);
  });
});

describe("language and spelling prompt (D-03)", () => {
  const CHAT_SECRET = "chat-body-never-in-a-prompt-91c2";
  const setLanguage = (language: string | null) =>
    sam.request("PUT", "/api/v1/me/dictation-preferences", { language });

  beforeAll(async () => {
    const department = await victor.request("POST", "/api/v1/units", {
      kind: "department",
      name: "Ingeniería",
      parentId: null,
    });
    expect([200, 201], JSON.stringify(department.body)).toContain(department.status);
    const unit = await victor.request("POST", "/api/v1/units", {
      kind: "project",
      name: "Proyecto Cañón",
      parentId: department.body?.id,
    });
    expect([200, 201], JSON.stringify(unit.body)).toContain(unit.status);
    const channel = await victor.request("POST", "/api/v1/channels", { name: "general-dictation" });
    expect([200, 201], JSON.stringify(channel.body)).toContain(channel.status);
    const msg = await victor.request("POST", `/api/v1/conversations/${channel.body?.id as string}/messages`, {
      body: CHAT_SECRET,
    });
    expect([200, 201], JSON.stringify(msg.body)).toContain(msg.status);
  });
  afterAll(async () => {
    await setLanguage(null);
  });

  it("the organization's default: Spanish, its sentence and the names; never a chat message", async () => {
    await setLanguage(null);
    const res = await postAudio(stack.baseUrl, sam, wavBytes(), { contentType: "audio/wav" });
    expect(res.status).toBe(200);
    const body = transcriptions()[0]?.body as Record<string, string | null>;
    expect(body.language).toBe("es");
    // Review WR-03: the names only, never a sentence the engine could echo as if it had been said.
    expect(body.prompt).toMatch(/^Nombres: /);
    expect(body.prompt).not.toMatch(/Hola|qué tal/);
    expect(body.prompt).toContain("Autofy Labs");
    expect(body.prompt).toContain("Proyecto Cañón");
    expect(body.prompt).not.toContain(CHAT_SECRET);
  });

  it("the engine echoing the prompt back on silence is no speech: 422, nothing inserted, counted", async () => {
    await setLanguage(null);
    expectContract(
      await postAudio(stack.baseUrl, sam, wavBytes({ marker: "FAKE:ECHO" }), { contentType: "audio/wav" }),
      "dictation_no_speech",
    );
    expect(transcriptions()).toHaveLength(1);
    expect((await auditsOf("dictation.transcribed")).at(-1)?.metadata).toMatchObject({ result: "no_speech" });
    expect(await usageOf(samId)).toHaveLength(1);
  });

  it("review IN-01: the member's own units come before the rest, even past 40 project units", async () => {
    await setLanguage(null);
    const parent = await victor.request("POST", "/api/v1/units", {
      kind: "department",
      name: "Relleno",
      parentId: null,
    });
    expect([200, 201], JSON.stringify(parent.body)).toContain(parent.status);
    for (let i = 0; i < 41; i++) {
      const filler = await victor.request("POST", "/api/v1/units", {
        kind: "project",
        name: `Relleno ${i}`,
        parentId: parent.body?.id,
      });
      expect([200, 201], JSON.stringify(filler.body)).toContain(filler.status);
    }
    const team = await victor.request("POST", "/api/v1/units", {
      kind: "team",
      name: "Equipo Sam",
      parentId: parent.body?.id,
    });
    expect([200, 201], JSON.stringify(team.body)).toContain(team.status);
    const added = await victor.request("POST", `/api/v1/units/${team.body?.id as string}/members`, {
      userId: samId,
    });
    expect([200, 201], JSON.stringify(added.body)).toContain(added.status);
    const own = await victor.request("POST", "/api/v1/units", {
      kind: "project",
      name: "Proyecto Ñandú",
      parentId: team.body?.id,
    });
    expect([200, 201], JSON.stringify(own.body)).toContain(own.status);

    const res = await postAudio(stack.baseUrl, sam, wavBytes(), { contentType: "audio/wav" });
    expect(res.status).toBe(200);
    const prompt = String((transcriptions()[0]?.body as Record<string, string> | undefined)?.prompt ?? "");
    expect(prompt).toContain("Proyecto Ñandú");
    expect(prompt.indexOf("Proyecto Ñandú")).toBeLessThan(prompt.indexOf("Relleno"));
  });

  it("the member's English", async () => {
    await setLanguage("en");
    const res = await postAudio(stack.baseUrl, sam, wavBytes(), { contentType: "audio/wav" });
    expect(res.body).toMatchObject({ text: FAKE_DICTATION_TEXT.en, language: "en" });
    const body = transcriptions()[0]?.body as Record<string, string | null>;
    expect(body.language).toBe("en");
    expect(body.prompt).toMatch(/^Names: /);
  });

  it("automatic: no language sent, the engine's detection answered", async () => {
    await setLanguage("auto");
    const res = await postAudio(stack.baseUrl, sam, wavBytes(), { contentType: "audio/wav" });
    expect(res.body).toMatchObject({ language: "es" });
    const body = transcriptions()[0]?.body as Record<string, string | null>;
    expect(body.language).toBeNull();
    expect(body.prompt).not.toMatch(/Hola|Hello/);
    expect(body.prompt).toContain("Autofy Labs");
  });
});

describe("another organization (T-06)", () => {
  it("a member of an organization without dictation gets 409 while this one's engine is on; usage never crosses", async () => {
    await seedUsage(samId, 60_000);
    const { client: eve, userId: eveId } = await invite(stack, victor, "eve@example.test", "Eve", "standard");
    await moveToNewOrganization(su, eveId, "standard");
    const res = await postAudio(stack.baseUrl, eve, wavBytes(), { contentType: "audio/wav" });
    expectContract(res, "dictation_not_configured");
    expect(transcriptions()).toHaveLength(0);
    const me = await eve.request("GET", "/api/v1/me/dictation");
    expect(me.body).toMatchObject({ available: false, secondsUsedToday: 0 });
  });
});

describe("nothing leaks (T-01)", () => {
  it("no transcript, marker or prompt in any log line", () => {
    const logs = stack.logs.join("\n");
    for (const text of [
      FAKE_DICTATION_TEXT.es,
      FAKE_DICTATION_TEXT.en,
      "Nombres: Autofy Labs",
      "Names: Autofy Labs",
      "Proyecto Cañón",
      ...MARKERS,
    ]) {
      expect(logs).not.toContain(text);
    }
  });
});

describe("the per-member rate limit (D-05)", () => {
  let limited: DictationStack;
  let lsu: pg.Client;
  let first: TestClient;
  let second: TestClient;

  beforeAll(async () => {
    limited = await startDictationStack({ OCW_DICTATION_RATE_LIMIT_PER_MINUTE: "3" });
    lsu = new pg.Client({ connectionString: limited.db.superuserUrl });
    await lsu.connect();
    const admin = await setupAdmin(limited);
    ({ client: first } = await invite(limited, admin.client, "sam@example.test", "Sam Rivera", "standard"));
    ({ client: second } = await invite(limited, admin.client, "alex@example.test", "Alex Kim", "standard"));
    await seedDictationSettings(lsu, admin.organizationId, { engine: "self_hosted" });
  }, 180_000);
  afterAll(async () => {
    await lsu?.end();
    await limited?.stop();
  });

  it("the fourth dictation within a minute is refused, per member", async () => {
    for (let i = 0; i < 3; i++) {
      const res = await postAudio(limited.baseUrl, first, wavBytes(), { contentType: "audio/wav" });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    }
    limited.fake.reset();
    expectContract(
      await postAudio(limited.baseUrl, first, wavBytes(), { contentType: "audio/wav" }),
      "dictation_rate_limited",
    );
    expect(limited.fake.requests("transcription")).toHaveLength(0);
    expect((await postAudio(limited.baseUrl, second, wavBytes(), { contentType: "audio/wav" })).status).toBe(
      200,
    );
  });
});

describe("the self-hosted engine down (review IN-05)", () => {
  let down: DictationStack;
  let dsu: pg.Client;
  let member: TestClient;

  beforeAll(async () => {
    // Nothing listens on the discard port: the health probe fails.
    down = await startDictationStack({ OCW_WHISPER_URL: "http://127.0.0.1:9" });
    dsu = new pg.Client({ connectionString: down.db.superuserUrl });
    await dsu.connect();
    const admin = await setupAdmin(down);
    ({ client: member } = await invite(down, admin.client, "sam@example.test", "Sam Rivera", "standard"));
    await seedDictationSettings(dsu, admin.organizationId, { engine: "self_hosted" });
  }, 180_000);
  afterAll(async () => {
    await dsu?.end();
    await down?.stop();
  });

  it("members see no microphone, and an upload is refused before its body: 502 engine down", async () => {
    const me = await member.request("GET", "/api/v1/me/dictation");
    expect(me.status, JSON.stringify(me.body)).toBe(200);
    expect(me.body).toMatchObject({ available: false, engine: "self_hosted" });
    expectContract(
      await postAudio(down.baseUrl, member, wavBytes(), { contentType: "audio/wav" }),
      "dictation_engine_down",
    );
    expect(down.fake.requests("transcription")).toHaveLength(0);
  });
});
