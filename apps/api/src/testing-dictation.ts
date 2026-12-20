import { randomUUID } from "node:crypto";
import type pg from "pg";
import { TEST_SETUP_TOKEN, TestClient, WEB_ORIGIN } from "./testing";
import { type AiStack, type FakeModel, startAiStack, startFakeModel } from "./testing-ai";

/**
 * Phase 07.13.1.1.5 test harness (D-10): an API stack whose dictation engines all point at the in-process fake model
 * server's `POST /v1/audio/transcriptions` (plan 02), the organization's settings seeded as the superuser, the smallest
 * audio files `file-type` recognizes (an ASCII marker or a fake directive appended) and a raw-body upload. No test ever
 * calls a real transcription provider.
 */

/** What the fake engine answers (mirrors `FAKE_DICTATION_TEXT` in infra/fake-model/fake-transcription.mjs). */
export const FAKE_DICTATION_TEXT = {
  es: "Hola, esto es un dictado de prueba.",
  en: "Hello, this is a test dictation.",
} as const;

export interface DictationStack extends AiStack {
  fake: FakeModel;
}

/**
 * `startAiStack` with the self-hosted engine at the fake (its `/health` answers), the Groq and OpenAI hosts replaced
 * by the fake (test-only override) and a generous per-member rate limit; `env` overrides any of them.
 */
export async function startDictationStack(env: Record<string, string> = {}): Promise<DictationStack> {
  const fake = await startFakeModel();
  let stack: AiStack;
  try {
    stack = await startAiStack({
      fake,
      env: {
        OCW_WHISPER_URL: fake.baseUrl,
        OCW_DICTATION_API_BASE_URL: `${fake.baseUrl}/v1`,
        OCW_DICTATION_RATE_LIMIT_PER_MINUTE: "600",
        ...env,
      },
    });
  } catch (err) {
    await fake.stop().catch(() => {});
    throw err;
  }
  const started = stack;
  return {
    ...started,
    fake,
    async stop() {
      try {
        await started.stop();
      } finally {
        await fake.stop();
      }
    },
  };
}

/** The first admin (setup) of a fresh stack; returns the client and the organization id. */
export async function setupAdmin(
  stack: { baseUrl: string },
  opts: { name?: string; email?: string; orgName?: string } = {},
): Promise<{ client: TestClient; organizationId: string; userId: string }> {
  const client = new TestClient(stack.baseUrl);
  const res = await client.request("POST", "/api/v1/setup", {
    token: TEST_SETUP_TOKEN,
    name: opts.name ?? "Víctor Ruiz",
    email: opts.email ?? "victor@example.test",
    password: "correct-horse-battery",
    orgName: opts.orgName ?? "Autofy Labs",
  });
  if (res.status !== 200) throw new Error(`setup failed: ${res.status} ${JSON.stringify(res.body)}`);
  const body = res.body as { organization: { id: string }; user: { id: string } };
  return { client, organizationId: body.organization.id, userId: body.user.id };
}

export interface SeedDictationSettings {
  engine?: "groq" | "openai" | "self_hosted" | null;
  model?: string | null;
  defaultLanguage?: string;
  dailyMinutesCap?: number;
}

/** Writes the organization's settings row as the superuser (no key: cloud engines are set up through the API). */
export async function seedDictationSettings(
  su: pg.Client,
  organizationId: string,
  values: SeedDictationSettings,
): Promise<void> {
  await su.query(
    `insert into app.dictation_settings (organization_id, engine, model, default_language, daily_minutes_cap)
     values ($1, $2, $3, coalesce($4, 'es'), coalesce($5, 60))
     on conflict (organization_id) do update set
       engine = excluded.engine, model = excluded.model,
       default_language = excluded.default_language, daily_minutes_cap = excluded.daily_minutes_cap`,
    [
      organizationId,
      values.engine ?? null,
      values.model ?? null,
      values.defaultLanguage ?? null,
      values.dailyMinutesCap ?? null,
    ],
  );
}

/** The better-auth membership role that goes with each org role a test moves someone in as. */
const BETTER_AUTH_ROLE = { admin: "owner", developer: "member", standard: "member" } as const;

/**
 * An invited member moved, as the superuser, into a fresh organization B (pattern of module-access.int.test.ts): their
 * session now acts in B with `role`. Cross-tenant cases read and write as this person.
 */
export async function moveToNewOrganization(
  su: pg.Client,
  userId: string,
  role: keyof typeof BETTER_AUTH_ROLE,
): Promise<string> {
  const orgB = randomUUID();
  await su.query("insert into auth.organization (id, name, slug) values ($1, 'Other Org', $2)", [
    orgB,
    `other-${orgB}`,
  ]);
  await su.query("delete from auth.member where user_id = $1", [userId]);
  await su.query("delete from app.org_members where user_id = $1", [userId]);
  await su.query("insert into auth.member (organization_id, user_id, role) values ($1, $2, $3)", [
    orgB,
    userId,
    BETTER_AUTH_ROLE[role],
  ]);
  await su.query(
    "insert into app.org_members (organization_id, user_id, display_name, role) values ($1, $2, 'Other', $3)",
    [orgB, userId, role],
  );
  await su.query("update auth.session set active_organization_id = $1 where user_id = $2", [orgB, userId]);
  return orgB;
}

/** Removes the organization's settings row (dictation off). */
export async function clearDictationSettings(su: pg.Client, organizationId: string): Promise<void> {
  await su.query("delete from app.dictation_settings where organization_id = $1", [organizationId]);
}

// ---------------------------------------------------------------- audio builders

const ascii = (text: string | undefined) => Buffer.from(text ?? "", "latin1");

/**
 * A valid mono PCM WAV of `seconds` of silence (16-bit 16 kHz unless `sampleRate` / `bitsPerSample` say otherwise),
 * `marker` appended after the data chunk.
 */
export function wavBytes(
  opts: { seconds?: number; marker?: string; sampleRate?: number; bitsPerSample?: number } = {},
): Uint8Array {
  const rate = opts.sampleRate ?? 16_000;
  const bytesPerSample = (opts.bitsPerSample ?? 16) / 8;
  const dataBytes = Math.round((opts.seconds ?? 1) * rate) * bytesPerSample;
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * bytesPerSample, 28);
  header.writeUInt16LE(bytesPerSample, 32);
  header.writeUInt16LE(bytesPerSample * 8, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(dataBytes, 40);
  return new Uint8Array(Buffer.concat([header, Buffer.alloc(dataBytes), ascii(opts.marker)]));
}

/** An EBML header with DocType `webm` (what MediaRecorder writes first). */
export function webmBytes(marker?: string): Uint8Array {
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x87, 0x42, 0x82, 0x84]),
      Buffer.from("webm", "ascii"),
      Buffer.alloc(64),
      ascii(marker),
    ]),
  );
}

/** An Ogg page whose first packet is `OpusHead`. */
export function oggOpusBytes(marker?: string): Uint8Array {
  return new Uint8Array(
    Buffer.concat([
      Buffer.from("OggS", "ascii"),
      Buffer.from([0, 2]),
      Buffer.alloc(20),
      Buffer.from([1, 19]),
      Buffer.from("OpusHead", "ascii"),
      Buffer.from([1, 1, 0x38, 1, 0x80, 0xbb, 0, 0, 0, 0, 0]),
      Buffer.alloc(32),
      ascii(marker),
    ]),
  );
}

/** An MP4 `ftyp` box with the `M4A ` brand (Safari's MediaRecorder writes `audio/mp4`). */
export function m4aBytes(marker?: string): Uint8Array {
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0, 0, 0, 0x18]),
      Buffer.from("ftypM4A ", "ascii"),
      Buffer.from([0, 0, 2, 0]),
      Buffer.from("M4A isom", "ascii"),
      Buffer.alloc(32),
      ascii(marker),
    ]),
  );
}

/** One MPEG-1 Layer III frame header and its body. */
export function mp3Bytes(marker?: string): Uint8Array {
  return new Uint8Array(
    Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x64]), Buffer.alloc(413), ascii(marker)]),
  );
}

/** PNG's signature: not audio. */
export function pngBytes(): Uint8Array {
  return new Uint8Array(
    Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64)]),
  );
}

// ---------------------------------------------------------------- the upload

/**
 * `POST /api/v1/me/dictation` with the raw bytes, the client's cookies and the web origin. `durationMs` null leaves the
 * query out; `headers` adds or replaces headers (e.g. a bearer token with `noCookies`).
 */
export async function postAudio(
  baseUrl: string,
  client: TestClient | null,
  bytes: Uint8Array,
  opts: {
    contentType: string | null;
    durationMs?: number | null;
    headers?: Record<string, string>;
  },
): Promise<{ status: number; body: Record<string, unknown> | null }> {
  const headers: Record<string, string> = { origin: WEB_ORIGIN };
  if (opts.contentType !== null) headers["content-type"] = opts.contentType;
  if (client?.cookies.size) headers.cookie = client.cookieHeader;
  Object.assign(headers, opts.headers);
  const durationMs = opts.durationMs === undefined ? 3000 : opts.durationMs;
  const query = durationMs === null ? "" : `?durationMs=${durationMs}`;
  const res = await fetch(`${baseUrl}/api/v1/me/dictation${query}`, {
    method: "POST",
    headers,
    body: Buffer.from(bytes),
  });
  const text = await res.text();
  let body: Record<string, unknown> | null = null;
  try {
    body = text ? (JSON.parse(text) as Record<string, unknown>) : null;
  } catch {
    body = { raw: text };
  }
  return { status: res.status, body };
}

// The shared fixture exercises the actual project hint query in folder lifecycle tests.
export { dictationTerms } from "./modules/dictation/prompt";
