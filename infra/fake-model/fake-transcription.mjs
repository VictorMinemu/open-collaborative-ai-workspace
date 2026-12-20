// Fake OpenAI-compatible transcription engine (07.13.1.1.5 D-10). A deterministic stand-in for the API's tests, the CI
// e2e and the compose tests: it speaks just enough of `POST /v1/audio/transcriptions` for the AI SDK's OpenAI
// transcription model, Groq's and speaches'. It never stores or logs audio, and nothing here talks to a real provider.
// No dependencies (the multipart body is parsed with the global `Request`).
//
//   POST /v1/audio/transcriptions   multipart/form-data: `file`, `model`, optional `language`, `prompt`,
//                                   `temperature`, `response_format`; `Authorization: Bearer <non-empty>` required
//
// Text: `language` `es` or absent → FAKE_DICTATION_TEXT.es; `en` → FAKE_DICTATION_TEXT.en; any other code →
// "Test dictation (<code>).". Directives, found as ASCII anywhere in the file bytes:
//   FAKE:STATUS=<nnn>     answer that status with an OpenAI-shaped error body
//   FAKE:SILENCE          empty text (and no segment)
//   FAKE:ECHO             the request's `prompt` as the text (Whisper's echo on silence, 07.13.1.1.5 review WR-03)
//   FAKE:DUR=<seconds>    the reported duration (else 2.5)
//   FAKE:SLOW=<seconds>   wait that long (at most 30) before answering
// `response_format` `json` or absent → `{ text }`; `verbose_json` → OpenAI's verbose shape with one full segment;
// `text` → the text as text/plain. Every accepted request is reported as `{ kind: "transcription", path, headers,
// body: { model, language, prompt, temperature, response_format, filename, fileType, fileBytes } }`, never the bytes.

export const FAKE_DICTATION_TEXT = Object.freeze({
  es: "Hola, esto es un dictado de prueba.",
  en: "Hello, this is a test dictation.",
});

const ROUTE = "/v1/audio/transcriptions";
const MAX_BODY_BYTES = 26 * 1024 * 1024;
const DEFAULT_DURATION = 2.5;
const MAX_SLOW_SECONDS = 30;
const LANGUAGE_NAMES = { es: "spanish", en: "english" };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function sendJson(res, status, body) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

function sendError(res, status, message, type) {
  sendJson(res, status, { error: { message, type, param: null, code: null } });
}

/** Reads the whole body; past `MAX_BODY_BYTES` it keeps draining (so the client can read the 413) but keeps nothing. */
async function readCapped(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size <= MAX_BODY_BYTES) chunks.push(chunk);
  }
  return size > MAX_BODY_BYTES ? null : Buffer.concat(chunks);
}

function directives(bytes) {
  const ascii = Buffer.from(bytes).toString("latin1");
  const number = (name) => {
    const match = ascii.match(new RegExp(`FAKE:${name}=(\\d+(?:\\.\\d+)?)`, "u"));
    return match ? Number(match[1]) : null;
  };
  const status = ascii.match(/FAKE:STATUS=(\d{3})/u);
  return {
    status: status ? Number(status[1]) : null,
    silence: ascii.includes("FAKE:SILENCE"),
    echo: ascii.includes("FAKE:ECHO"),
    duration: number("DUR"),
    slow: number("SLOW"),
  };
}

function textFor(language) {
  if (!language || language === "es") return FAKE_DICTATION_TEXT.es;
  if (language === "en") return FAKE_DICTATION_TEXT.en;
  return `Test dictation (${language}).`;
}

const field = (form, name) => {
  const value = form.get(name);
  return typeof value === "string" ? value : null;
};

/**
 * `report(kind, req, path, body)` is the fake model server's reporter. Returns a handler `(req, res, url)` that answers
 * false when the route does not match, else a promise that resolves to true once it has answered.
 */
export function createFakeTranscription({ report, meetingAudio } = {}) {
  async function handle(req, res, url) {
    const body = await readCapped(req);
    const bearer = /^Bearer\s+(\S.*)$/iu.exec(String(req.headers.authorization ?? ""));
    if (!bearer) return sendError(res, 401, "Missing or empty bearer token.", "invalid_request_error");
    if (body === null)
      return sendError(res, 413, "Request body is larger than 26 MB.", "invalid_request_error");

    let form;
    try {
      form = await new Request("http://fake.invalid/", {
        method: "POST",
        headers: { "content-type": String(req.headers["content-type"] ?? "") },
        body,
      }).formData();
    } catch {
      return sendError(res, 400, "Expected a multipart/form-data body.", "invalid_request_error");
    }
    const model = field(form, "model");
    const file = form.get("file");
    if (!model) return sendError(res, 400, "Missing required parameter: 'model'.", "invalid_request_error");
    if (!file || typeof file === "string")
      return sendError(res, 400, "Missing required parameter: 'file'.", "invalid_request_error");

    const bytes = new Uint8Array(await file.arrayBuffer());
    const meeting = meetingAudio?.(bytes);
    if (meeting?.failed) return sendError(res, 503, "Retry this segment.", "server_error");
    const fields = {
      model,
      language: field(form, "language"),
      prompt: field(form, "prompt"),
      temperature: field(form, "temperature"),
      response_format: field(form, "response_format"),
      filename: file.name ?? null,
      fileType: file.type || null,
      fileBytes: bytes.byteLength,
    };
    if (!meeting) report?.("transcription", req, url.pathname, fields);

    const flags = directives(bytes);
    if (flags.slow) await sleep(Math.min(flags.slow, MAX_SLOW_SECONDS) * 1_000);
    if (flags.status && flags.status >= 400) {
      const type = flags.status >= 500 ? "server_error" : "invalid_request_error";
      return sendError(res, flags.status, `fake-transcription: forced status ${flags.status}.`, type);
    }

    const text =
      meeting?.text ?? (flags.silence ? "" : flags.echo ? (fields.prompt ?? "") : textFor(fields.language));
    const format = fields.response_format ?? "json";
    if (format === "text") {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      return void res.end(text);
    }
    if (format !== "verbose_json") return sendJson(res, 200, { text });

    const duration = meeting?.duration ?? flags.duration ?? DEFAULT_DURATION;
    const temperature = fields.temperature === null ? 0 : Number(fields.temperature) || 0;
    const language = !fields.language ? "spanish" : (LANGUAGE_NAMES[fields.language] ?? fields.language);
    const segments = text
      ? [
          {
            id: 0,
            seek: 0,
            start: 0,
            end: duration,
            text,
            tokens: [50364, 400, 401, 402, 50489],
            temperature,
            avg_logprob: -0.21,
            compression_ratio: 1.05,
            no_speech_prob: 0.01,
          },
        ]
      : [];
    return sendJson(res, 200, { task: "transcribe", language, duration, text, segments });
  }

  return (req, res, url) => {
    if (req.method !== "POST" || url.pathname !== ROUTE) return false;
    return handle(req, res, url).then(() => true);
  };
}
