import { DEFAULT_SELF_HOSTED_WHISPER_MODEL, DICTATION_ERRORS } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import {
  type DictationStack,
  moveToNewOrganization,
  postAudio,
  setupAdmin,
  startDictationStack,
  wavBytes,
} from "../../testing-dictation";
import { errorCode, invite } from "../../testing-workzone";

/**
 * 07.13.1.1.5 (D-02 … D-04): Settings › Dictation (admins, `provider.manage`) and each member's own state and language
 * (`dictation.use`), on real PostgreSQL. A key enters the secret store and never leaves it: not in an answer, an audit
 * row, a secret's name or a log line. Members only ever read and write their own row; bots and devices are refused.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

const CELL_TOKEN = "cell-token-for-dictation-tests-0123456789";
const GROQ_KEY = "test-groq-key-not-real-1234";
const GROQ_KEY_2 = "test-groq-key-not-real-5678";
const OPENAI_KEY = "test-openai-key-not-real-9012";
const COMPAT_KEY = "test-compat-key-not-real-3456";
const KEYS = [GROQ_KEY, GROQ_KEY_2, OPENAI_KEY, COMPAT_KEY];

let stack: DictationStack;
let su: pg.Client;
let victor: TestClient;
let sam: TestClient;
let alex: TestClient;
let samId: string;
let alexId: string;
let orgId: string;

async function ok(res: Promise<{ status: number; body: Record<string, unknown> | null }>, status = 200) {
  const r = await res;
  if (r.status !== status) throw new Error(`expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body as Json;
}
async function refused(
  res: Promise<{ status: number; body: Record<string, unknown> | null }>,
  status: number,
) {
  const r = await res;
  expect(r.status, JSON.stringify(r.body)).toBe(status);
  return r.body as Json;
}
const getSettings = (as: TestClient) => as.request("GET", "/api/v1/dictation/settings");
const putSettings = (as: TestClient, body: Json) => as.request("PUT", "/api/v1/dictation/settings", body);
const mine = (as: TestClient) => as.request("GET", "/api/v1/me/dictation");
const putLanguage = (as: TestClient, body: Json) =>
  as.request("PUT", "/api/v1/me/dictation-preferences", body);

const settingsRow = async () =>
  (await su.query("select * from app.dictation_settings where organization_id = $1", [orgId])).rows[0] as
    | Json
    | undefined;
const dictationSecrets = async (name: string) =>
  (await su.query("select * from app.secrets where name = $1 order by created_at", [name])).rows as Json[];
const settingsAudits = async () =>
  (
    await su.query(
      "select * from app.audit_events where action = 'dictation.settings_updated' order by occurred_at, id",
    )
  ).rows as Json[];

/** A refusal answers the contract's own sentence. */
function expectContract(body: Json, code: keyof typeof DICTATION_ERRORS) {
  expect(body).toEqual({ error: { code, message: DICTATION_ERRORS[code].message } });
}

beforeAll(async () => {
  stack = await startDictationStack({ OCW_CELL_TOKEN: CELL_TOKEN });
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
  ({ client: alex, userId: alexId } = await invite(
    stack,
    victor,
    "alex@example.test",
    "Alex Kim",
    "developer",
  ));
}, 180_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("Settings › Dictation (admins)", () => {
  it("the first read is the off state with the defaults; a standard member is refused", async () => {
    expect(await ok(getSettings(victor))).toEqual({
      engine: null,
      model: null,
      defaultLanguage: "es",
      dailyMinutesCap: 60,
      keys: {
        groq: { source: "own", hint: null, modelsKeyAvailable: false },
        openai: { source: "own", hint: null, modelsKeyAvailable: false },
      },
      selfHosted: { available: true, model: DEFAULT_SELF_HOSTED_WHISPER_MODEL },
    });
    await refused(getSettings(sam), 403);
    await refused(putSettings(sam, { engine: "self_hosted" }), 403);
    expect(await settingsRow()).toBeUndefined();
  });

  it("the member's state while dictation is off", async () => {
    expect(await ok(mine(sam))).toEqual({
      available: false,
      engine: null,
      language: null,
      effectiveLanguage: "es",
      orgDefaultLanguage: "es",
      dailyMinutesCap: 60,
      secondsUsedToday: 0,
      maxSeconds: 300,
    });
  });

  it("Groq without a key is refused and writes nothing", async () => {
    expectContract(await refused(putSettings(victor, { engine: "groq" }), 400), "dictation_key_required");
    expect(await settingsRow()).toBeUndefined();
    expect(await dictationSecrets("Groq dictation key")).toHaveLength(0);
  });

  it("Groq with its own key: sealed as a db SecretReference, a 4-character hint, audited without the key", async () => {
    const view = await ok(putSettings(victor, { engine: "groq", apiKey: GROQ_KEY }));
    expect(view).toMatchObject({
      engine: "groq",
      model: "whisper-large-v3-turbo",
      keys: { groq: { source: "own", hint: "1234", modelsKeyAvailable: false } },
    });
    const secrets = await dictationSecrets("Groq dictation key");
    expect(secrets).toHaveLength(1);
    expect(secrets[0]).toMatchObject({ kind: "provider_api_key", provider: "groq", organization_id: orgId });
    const row = await settingsRow();
    expect(row?.groq_secret_ref).toEqual({ provider: "db", secretId: secrets[0]?.id, organizationId: orgId });
    expect(row?.groq_key_hint).toBe("1234");
    const audits = await settingsAudits();
    expect(audits).toHaveLength(1);
    expect(audits[0]?.metadata).toEqual({ changed: ["engine", "model"], keyChanged: true });
    expect(audits[0]?.resource_type).toBe("dictation_settings");
    expect(audits[0]?.resource_id).toBe(orgId);
  });

  it("the same body twice changes nothing and audits nothing", async () => {
    const before = await settingsAudits();
    const first = await ok(getSettings(victor));
    const again = await ok(putSettings(victor, { engine: "groq", apiKey: GROQ_KEY }));
    expect(again).toEqual(first);
    expect(await settingsAudits()).toHaveLength(before.length);
    expect(await dictationSecrets("Groq dictation key")).toHaveLength(1);
  });

  it("a new key replaces the sealed row (the old one is deleted)", async () => {
    const [old] = await dictationSecrets("Groq dictation key");
    const view = await ok(putSettings(victor, { apiKey: GROQ_KEY_2 }));
    expect(view.keys.groq.hint).toBe("5678");
    const now = await dictationSecrets("Groq dictation key");
    expect(now).toHaveLength(1);
    expect(now[0]?.id).not.toBe(old?.id);
    expect((await settingsAudits()).at(-1)?.metadata).toEqual({ changed: [], keyChanged: true });
  });

  it("models: one of the engine's own; the self-hosted model is the operator's", async () => {
    expect((await ok(putSettings(victor, { model: "whisper-large-v3" }))).model).toBe("whisper-large-v3");
    expectContract(
      await refused(putSettings(victor, { model: "gpt-4o-transcribe" }), 400),
      "dictation_model_invalid",
    );
    const selfHosted = await ok(putSettings(victor, { engine: "self_hosted" }));
    expect(selfHosted).toMatchObject({ engine: "self_hosted", model: DEFAULT_SELF_HOSTED_WHISPER_MODEL });
    // Switching engines keeps Groq's key.
    expect(selfHosted.keys.groq.hint).toBe("5678");
    expectContract(
      await refused(putSettings(victor, { engine: "self_hosted", model: "x" }), 400),
      "dictation_model_invalid",
    );
    expectContract(
      await refused(putSettings(victor, { keySource: "models" }), 400),
      "dictation_key_not_applicable",
    );
    expectContract(
      await refused(putSettings(victor, { apiKey: GROQ_KEY }), 400),
      "dictation_key_not_applicable",
    );
  });

  it("the key in Settings › Models: reused only when it is the engine's own host", async () => {
    await ok(
      victor.request("POST", "/api/v1/model-providers", {
        provider: "openai",
        apiKey: OPENAI_KEY,
        allowedModels: ["gpt-5.5"],
      }),
    );
    expect((await ok(getSettings(victor))).keys.openai.modelsKeyAvailable).toBe(true);
    const view = await ok(putSettings(victor, { engine: "openai", keySource: "models" }));
    expect(view).toMatchObject({
      engine: "openai",
      model: "gpt-4o-mini-transcribe",
      keys: { openai: { source: "models", hint: null, modelsKeyAvailable: true } },
    });
    expect(await dictationSecrets("OpenAI dictation key")).toHaveLength(0);

    await su.query(
      "update app.model_providers set base_url = 'https://proxy.example.com/v1' where provider = 'openai'",
    );
    expect((await ok(getSettings(victor))).keys.openai.modelsKeyAvailable).toBe(false);
    expectContract(
      await refused(putSettings(victor, { engine: "openai", keySource: "models" }), 400),
      "dictation_models_key_unavailable",
    );
    await su.query("update app.model_providers set base_url = null where provider = 'openai'");

    await ok(
      victor.request("POST", "/api/v1/model-providers", {
        provider: "openai-compatible",
        apiKey: COMPAT_KEY,
        baseUrl: "https://api.groq.com/openai/v1",
        allowedModels: ["llama-4"],
      }),
    );
    expect((await ok(getSettings(victor))).keys.groq.modelsKeyAvailable).toBe(true);
    const groq = await ok(putSettings(victor, { engine: "groq", keySource: "models" }));
    expect(groq.keys.groq).toEqual({ source: "models", hint: null, modelsKeyAvailable: true });
    expect(await dictationSecrets("Groq dictation key")).toHaveLength(0);
    expect((await settingsRow())?.groq_secret_ref).toBeNull();
    expect((await settingsAudits()).at(-1)?.metadata).toEqual({
      changed: ["engine", "groqKeySource", "model"],
      keyChanged: true,
    });
  });

  it("language and cap are saved; invalid values are refused", async () => {
    const view = await ok(putSettings(victor, { defaultLanguage: "en", dailyMinutesCap: 30 }));
    expect(view).toMatchObject({ defaultLanguage: "en", dailyMinutesCap: 30 });
    await refused(putSettings(victor, { defaultLanguage: "auto" }), 400);
    await refused(putSettings(victor, { dailyMinutesCap: 0 }), 400);
    await refused(putSettings(victor, {}), 400);
    expect(await settingsRow()).toMatchObject({ default_language: "en", daily_minutes_cap: 30 });
    await ok(putSettings(victor, { defaultLanguage: "es", dailyMinutesCap: 60 }));
  });

  it("no key ever reaches an answer, an audit row, a secret's name or a log line", async () => {
    const answers = JSON.stringify([await ok(getSettings(victor)), await ok(mine(sam))]);
    const audits = JSON.stringify((await su.query("select * from app.audit_events")).rows);
    const names = JSON.stringify((await su.query("select name from app.secrets")).rows);
    const logs = stack.logs.join("\n");
    for (const key of KEYS) {
      expect(answers).not.toContain(key);
      expect(audits).not.toContain(key);
      expect(names).not.toContain(key);
      expect(logs).not.toContain(key);
    }
  });
});

describe("the member's own dictation", () => {
  it("available with the organization's engine; the language is the member's own", async () => {
    expect(await ok(mine(sam))).toMatchObject({ available: true, engine: "groq", language: null });
    expect(await ok(putLanguage(sam, { language: "en" }))).toMatchObject({
      language: "en",
      effectiveLanguage: "en",
    });
    expect(await ok(putLanguage(sam, { language: "auto" }))).toMatchObject({
      language: "auto",
      effectiveLanguage: "auto",
    });
    expect(await ok(putLanguage(sam, { language: null }))).toMatchObject({
      language: null,
      effectiveLanguage: "es",
    });
    await refused(putLanguage(sam, { language: "xx" }), 400);
    await refused(putLanguage(sam, {}), 400);
  });

  it("one member's choice never touches another's", async () => {
    await ok(putLanguage(sam, { language: "en" }));
    expect(await ok(mine(alex))).toMatchObject({ language: null, effectiveLanguage: "es" });
    const rows = (await su.query("select user_id, language from app.dictation_user_preferences")).rows;
    expect(rows).toEqual([{ user_id: samId, language: "en" }]);
    expect(rows.some((r) => r.user_id === alexId)).toBe(false);
    await ok(putLanguage(sam, { language: null }));
  });

  it("with Dictation turned off for the member: 403 on all three; back on: 200", async () => {
    const access = (enabled: boolean) =>
      ok(
        victor.request("PUT", "/api/v1/module-access", {
          module: "dictation",
          scopeUnitId: null,
          subject: { kind: "user", userId: samId },
          enabled,
        }),
      );
    await access(false);
    await refused(mine(sam), 403);
    await refused(putLanguage(sam, { language: "en" }), 403);
    expect((await postAudio(stack.baseUrl, sam, wavBytes(), { contentType: "audio/wav" })).status).toBe(403);
    expect(stack.fake.requests("transcription")).toHaveLength(0);
    await access(true);
    expect((await mine(sam)).status).toBe(200);
    expect((await putLanguage(sam, { language: null })).status).toBe(200);
  });

  it("a bot (the cell's bearer token) is refused on every dictation route", async () => {
    const bearer = { headers: { authorization: `Bearer ${CELL_TOKEN}` }, noCookies: true };
    for (const res of [
      await victor.request("GET", "/api/v1/me/dictation", undefined, bearer),
      await victor.request("PUT", "/api/v1/me/dictation-preferences", { language: "en" }, bearer),
      await victor.request("GET", "/api/v1/dictation/settings", undefined, bearer),
      await postAudio(stack.baseUrl, null, wavBytes(), {
        contentType: "audio/wav",
        headers: { authorization: `Bearer ${CELL_TOKEN}` },
      }),
    ]) {
      expect([401, 403], JSON.stringify(res.body)).toContain(res.status);
    }
  });

  it("another organization's member never reads this organization's settings, language or usage", async () => {
    const { client: eve, userId: eveId } = await invite(stack, victor, "eve@example.test", "Eve", "standard");
    const orgB = await moveToNewOrganization(su, eveId, "admin");
    // A language row for a member of B, seeded as the superuser: Sam never reads it.
    await su.query(
      "insert into app.dictation_user_preferences (organization_id, user_id, language) values ($1, $2, 'fr')",
      [orgB, samId],
    );
    expect(await ok(mine(sam))).toMatchObject({ language: null, available: true, engine: "groq" });
    // B's admin sees B's own (off) settings, never A's engine or keys.
    expect(await ok(getSettings(eve))).toMatchObject({
      engine: null,
      keys: { groq: { hint: null, modelsKeyAvailable: false }, openai: { modelsKeyAvailable: false } },
    });
    expect(await ok(mine(eve))).toMatchObject({ available: false, engine: null });
    expect(await ok(putLanguage(eve, { language: "it" }))).toMatchObject({ language: "it" });
    // Eve's choice lives in B only: Sam's own language in A is untouched.
    expect(await ok(mine(sam))).toMatchObject({ language: null });
    const eveRows = (
      await su.query("select organization_id from app.dictation_user_preferences where user_id = $1", [eveId])
    ).rows;
    expect(eveRows).toEqual([{ organization_id: orgB }]);
    expect(errorCode(await putLanguage(eve, { language: "zz" }))).toBe("validation_error");
  });
});

describe("two first saves at once (review IN-08)", () => {
  it("leave exactly one sealed key, the one the settings reference", async () => {
    for (let round = 0; round < 5; round++) {
      await su.query("delete from app.dictation_settings where organization_id = $1", [orgId]);
      await su.query("delete from app.secrets where name = 'Groq dictation key'");
      const saves = await Promise.all(
        ["test-groq-key-not-real-race-a1", "test-groq-key-not-real-race-b2"].map((apiKey) =>
          putSettings(victor, { engine: "groq", apiKey }),
        ),
      );
      for (const res of saves) expect(res.status, JSON.stringify(res.body)).toBe(200);
      const secrets = await dictationSecrets("Groq dictation key");
      expect(secrets, `round ${round}`).toHaveLength(1);
      expect((await settingsRow())?.groq_secret_ref).toMatchObject({ secretId: secrets[0]?.id });
    }
  });
});
