// node --test infra/fake-model/
// The fake OpenAI-compatible transcription engine (07.13.1.1.5 D-10): `POST /v1/audio/transcriptions` the way the AI
// SDK's OpenAI transcription model, Groq and speaches speak it. Never a real provider, never real audio.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { FAKE_DICTATION_TEXT } from "./fake-transcription.mjs";
import { createFakeModelServer } from "./server.mjs";

let server;
let base;
const seen = [];

before(async () => {
  server = createFakeModelServer({ onRequest: (r) => seen.push(r) });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((resolve) => server.close(resolve)));
beforeEach(() => {
  seen.length = 0;
});

/** 64 bytes of "audio" unless `bytes` is given; `marker` (ASCII) is written at the start of the file. */
function audio(marker = "", size = 64) {
  const bytes = new Uint8Array(size).fill(0x11);
  bytes.set(Buffer.from(marker, "latin1"), 0);
  return bytes;
}

async function transcribe({
  fields = {},
  file = audio(),
  withFile = true,
  auth = "Bearer test-key",
  type = "audio/webm",
} = {}) {
  const form = new FormData();
  const all = { model: "whisper-large-v3-turbo", ...fields };
  for (const [key, value] of Object.entries(all)) if (value !== undefined) form.append(key, value);
  if (withFile) form.append("file", new File([new Blob([file])], "audio", { type }), "audio.webm");
  const headers = auth === null ? {} : { authorization: auth };
  return fetch(`${base}/v1/audio/transcriptions`, { method: "POST", body: form, headers });
}

const SEGMENT_FIELDS = [
  "id",
  "seek",
  "start",
  "end",
  "text",
  "tokens",
  "temperature",
  "avg_logprob",
  "compression_ratio",
  "no_speech_prob",
];

describe("fake transcription engine", () => {
  it("answers verbose_json in Spanish with a full segment and reports fields, never the audio", async () => {
    const res = await transcribe({
      fields: { language: "es", temperature: "0", response_format: "verbose_json", prompt: "Proyecto OCW." },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.task, "transcribe");
    assert.equal(body.text, "Hola, esto es un dictado de prueba.");
    assert.equal(body.text, FAKE_DICTATION_TEXT.es);
    assert.equal(body.language, "spanish");
    assert.equal(body.duration, 2.5);
    assert.equal(body.segments.length, 1);
    const [segment] = body.segments;
    assert.deepEqual(Object.keys(segment).sort(), [...SEGMENT_FIELDS].sort());
    assert.equal(segment.id, 0);
    assert.equal(segment.start, 0);
    assert.equal(segment.end, 2.5);
    assert.equal(segment.temperature, 0);
    assert.ok(segment.tokens.every((t) => typeof t === "number"));
    for (const key of ["seek", "avg_logprob", "compression_ratio", "no_speech_prob"])
      assert.equal(typeof segment[key], "number");

    assert.equal(seen.length, 1);
    const [report] = seen;
    assert.equal(report.kind, "transcription");
    assert.equal(report.path, "/v1/audio/transcriptions");
    assert.equal(report.headers.authorization, "Bearer test-key");
    assert.deepEqual(report.body, {
      model: "whisper-large-v3-turbo",
      language: "es",
      prompt: "Proyecto OCW.",
      temperature: "0",
      response_format: "verbose_json",
      filename: "audio.webm",
      fileType: "audio/webm",
      fileBytes: 64,
    });
    assert.ok(!JSON.stringify(report.body).includes("\u0011"), "the report never carries file bytes");
  });

  it("speaks English for `en`, Spanish when no language is sent, and a generic line for any other code", async () => {
    const en = await (
      await transcribe({ fields: { language: "en", response_format: "verbose_json" } })
    ).json();
    assert.equal(en.text, "Hello, this is a test dictation.");
    assert.equal(en.text, FAKE_DICTATION_TEXT.en);
    assert.equal(en.language, "english");

    const none = await (await transcribe({ fields: { response_format: "verbose_json" } })).json();
    assert.equal(none.text, FAKE_DICTATION_TEXT.es);
    assert.equal(none.language, "spanish");
    assert.equal(none.segments[0].temperature, 0, "the segment temperature defaults to 0");

    const fr = await (
      await transcribe({ fields: { language: "fr", response_format: "verbose_json" } })
    ).json();
    assert.equal(fr.text, "Test dictation (fr).");
    assert.equal(fr.language, "fr");
  });

  it("answers exactly { text } without response_format (or json) and plain text for `text`", async () => {
    const plain = await transcribe({ fields: { language: "es" } });
    assert.equal(plain.status, 200);
    assert.deepEqual(await plain.json(), { text: FAKE_DICTATION_TEXT.es });

    const json = await transcribe({ fields: { language: "en", response_format: "json" } });
    assert.deepEqual(await json.json(), { text: FAKE_DICTATION_TEXT.en });

    const text = await transcribe({ fields: { language: "es", response_format: "text" } });
    assert.equal(text.status, 200);
    assert.match(text.headers.get("content-type") ?? "", /^text\/plain/u);
    assert.equal(await text.text(), FAKE_DICTATION_TEXT.es);
  });

  it("honours byte directives: duration, silence, status and slowness", async () => {
    const dur = await (
      await transcribe({ file: audio("FAKE:DUR=12.5"), fields: { response_format: "verbose_json" } })
    ).json();
    assert.equal(dur.duration, 12.5);
    assert.equal(dur.segments[0].end, 12.5);

    const silence = await (
      await transcribe({ file: audio("FAKE:SILENCE"), fields: { response_format: "verbose_json" } })
    ).json();
    assert.equal(silence.text, "");
    assert.deepEqual(silence.segments, []);

    // Whisper's echo of its prompt on silence (07.13.1.1.5 review WR-03).
    const echo = await (
      await transcribe({ file: audio("FAKE:ECHO"), fields: { prompt: "Nombres: Autofy Labs, OCW." } })
    ).json();
    assert.equal(echo.text, "Nombres: Autofy Labs, OCW.");

    // The directive may sit anywhere in the bytes, not only at the start.
    const middle = audio("", 128);
    middle.set(Buffer.from("FAKE:STATUS=503", "latin1"), 40);
    const unavailable = await transcribe({ file: middle });
    assert.equal(unavailable.status, 503);
    const error = (await unavailable.json()).error;
    assert.equal(typeof error.message, "string");
    assert.equal(typeof error.type, "string");

    const unauthorized = await transcribe({ file: audio("FAKE:STATUS=401") });
    assert.equal(unauthorized.status, 401);
    await unauthorized.arrayBuffer();

    const started = Date.now();
    const slow = await transcribe({ file: audio("FAKE:SLOW=1") });
    assert.equal(slow.status, 200);
    await slow.json();
    assert.ok(Date.now() - started >= 1_000, "a slow directive delays the answer");
  });

  it("requires a non-empty bearer, a model and a file, and refuses bodies over 26 MB", async () => {
    const noAuth = await transcribe({ auth: null });
    assert.equal(noAuth.status, 401);
    assert.equal(typeof (await noAuth.json()).error.message, "string");

    const emptyBearer = await transcribe({ auth: "Bearer " });
    assert.equal(emptyBearer.status, 401);
    await emptyBearer.arrayBuffer();

    const noModel = await transcribe({ fields: { model: undefined } });
    assert.equal(noModel.status, 400);
    await noModel.arrayBuffer();

    const noFile = await transcribe({ withFile: false });
    assert.equal(noFile.status, 400);
    await noFile.arrayBuffer();

    const tooBig = await transcribe({ file: new Uint8Array(27 * 1024 * 1024) });
    assert.equal(tooBig.status, 413);
    await tooBig.arrayBuffer();
    assert.equal(seen.length, 0, "refused requests are never reported as transcriptions");
  });

  it("leaves other methods and paths to the rest of the server", async () => {
    const get = await fetch(`${base}/v1/audio/transcriptions`);
    assert.equal(get.status, 404);
    await get.arrayBuffer();
    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
    await health.arrayBuffer();
  });
});
