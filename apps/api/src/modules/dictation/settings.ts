import {
  DEFAULT_DICTATION_DAILY_MINUTES,
  DEFAULT_DICTATION_LANGUAGE,
  DICTATION_CLOUD_MODELS,
  DICTATION_ERRORS,
  type DictationEngine,
  type DictationErrorCode,
  type DictationKeySource,
  type DictationLanguageCode,
  type DictationSettings,
  defaultDictationModel,
  type UpdateDictationSettingsRequest,
} from "@ocw/contracts";
import { dictationSettings, type Tx, tenantOf } from "@ocw/db";
import { sql } from "drizzle-orm";
import type { Env } from "../../config/env";
import type { Core } from "../../core";
import { HttpError } from "../../lib/errors";
import { MissingSecretError, type SecretReference } from "../../lib/secret-store";
import type { ModelGateway, TranscriptionChoice } from "../model-gateway";

/**
 * 07.13.1.1.5 (D-01, D-02): the organization's dictation settings, one row per organization (RLS keeps it to the
 * tenant). No row, or a null engine, means dictation is off. A cloud engine's key is either the admin's own, sealed in
 * the secret store as a `SecretReference` (kind `provider_api_key`, named by `SEALED_KEY_NAME`, which plan 01's rollback
 * recipe deletes by exactly those names), or the key already in Settings › Models. A key value is never
 * returned, logged or audited; only its last 4 characters are kept, for display.
 */

export type DictationSettingsRow = typeof dictationSettings.$inferSelect;
/** A stored key reference (`db`, or an operator's `env` / `file`), as the column types it. */
type StoredRef = NonNullable<DictationSettingsRow["groqSecretRef"]>;
type CloudEngine = Exclude<DictationEngine, "self_hosted">;
type ModelsKeys = { groq: boolean; openai: boolean };

const SEALED_KEY_NAME: Record<CloudEngine, string> = {
  groq: "Groq dictation key",
  openai: "OpenAI dictation key",
};

const isCloud = (engine: DictationEngine | null | undefined): engine is CloudEngine =>
  engine === "groq" || engine === "openai";

/** Every refusal answers the contract's fixed sentence (D-05), with its status and code. */
export function dictationError(code: DictationErrorCode): HttpError {
  const { status, message } = DICTATION_ERRORS[code];
  return new HttpError(status, code, message);
}

export async function loadDictationSettingsRow(tx: Tx): Promise<DictationSettingsRow | null> {
  const [row] = await tx.select().from(dictationSettings).limit(1);
  return row ?? null;
}

/** The model an engine runs: the operator's for self-hosted, else the saved one when it is still the engine's own. */
function modelOf(row: DictationSettingsRow, env: Pick<Env, "OCW_WHISPER_MODEL">): string | null {
  if (!row.engine) return null;
  if (row.engine === "self_hosted") return env.OCW_WHISPER_MODEL;
  const ids = DICTATION_CLOUD_MODELS[row.engine].map((m) => m.id);
  return row.model && ids.includes(row.model)
    ? row.model
    : defaultDictationModel(row.engine, env.OCW_WHISPER_MODEL);
}

const keyOf = (row: DictationSettingsRow, engine: CloudEngine) =>
  engine === "groq"
    ? { source: row.groqKeySource, ref: row.groqSecretRef ?? null, hint: row.groqKeyHint ?? null }
    : { source: row.openaiKeySource, ref: row.openaiSecretRef ?? null, hint: row.openaiKeyHint ?? null };

/**
 * What the gateway should build for this organization right now, or null when dictation is off or not ready: no
 * engine; the self-hosted engine without `OCW_WHISPER_URL` (always the operator's model); a cloud engine without its
 * own sealed key, or set to the Settings › Models key while that key is not usable.
 */
export function dictationChoice(
  row: DictationSettingsRow | null,
  env: Pick<Env, "OCW_WHISPER_URL" | "OCW_WHISPER_MODEL">,
  modelsKeys: ModelsKeys,
): TranscriptionChoice | null {
  if (!row?.engine) return null;
  const modelId = modelOf(row, env);
  if (!modelId) return null;
  if (row.engine === "self_hosted") {
    if (!env.OCW_WHISPER_URL) return null;
    return { engine: "self_hosted", modelId, key: { source: "own", ref: null } };
  }
  const key = keyOf(row, row.engine);
  if (key.source === "models") {
    return modelsKeys[row.engine] ? { engine: row.engine, modelId, key: { source: "models" } } : null;
  }
  return key.ref ? { engine: row.engine, modelId, key: { source: "own", ref: key.ref } } : null;
}

function toView(
  row: DictationSettingsRow | null,
  env: Pick<Env, "OCW_WHISPER_MODEL">,
  modelsKeys: ModelsKeys,
  selfHostedAvailable: boolean,
): DictationSettings {
  const keyState = (engine: CloudEngine) => {
    const key = row ? keyOf(row, engine) : { source: "own" as const, hint: null };
    return { source: key.source, hint: key.hint, modelsKeyAvailable: modelsKeys[engine] };
  };
  return {
    engine: row?.engine ?? null,
    model: row ? modelOf(row, env) : null,
    defaultLanguage: (row?.defaultLanguage ?? DEFAULT_DICTATION_LANGUAGE) as DictationLanguageCode,
    dailyMinutesCap: row?.dailyMinutesCap ?? DEFAULT_DICTATION_DAILY_MINUTES,
    keys: { groq: keyState("groq"), openai: keyState("openai") },
    selfHosted: { available: selfHostedAvailable, model: env.OCW_WHISPER_MODEL },
  };
}

/** The admin's view (`GET /dictation/settings`); never a key value. */
export async function dictationSettingsView(
  tx: Tx,
  gateway: ModelGateway,
  env: Pick<Env, "OCW_WHISPER_MODEL">,
  health: { reachable(): Promise<boolean> },
): Promise<DictationSettings> {
  const row = await loadDictationSettingsRow(tx);
  return toView(row, env, await gateway.transcriptionModelsKeys(tx), await health.reachable());
}

const CHANGEABLE = [
  "engine",
  "model",
  "defaultLanguage",
  "dailyMinutesCap",
  "groqKeySource",
  "openaiKeySource",
] as const;
type Snapshot = {
  engine: DictationEngine | null;
  model: string | null;
  defaultLanguage: string;
  dailyMinutesCap: number;
  groqKeySource: DictationKeySource;
  openaiKeySource: DictationKeySource;
};

/** Last 4 characters, for display (`keyHint`'s rule in the agent module). Never more of the key leaves the server. */
const keyHint = (key: string) => key.trim().slice(-4);

async function sealedValueIs(
  core: Core,
  tx: Tx,
  ref: SecretReference | null,
  value: string,
): Promise<boolean> {
  if (!ref) return false;
  try {
    return (await core.secrets.resolve(tx, ref)) === value;
  } catch (err) {
    if (err instanceof MissingSecretError) return false;
    throw err;
  }
}

/**
 * `PUT /dictation/settings`, in the admin's tenant transaction, with these rules in order: the target engine is the
 * body's when it sets one, else the saved one; `apiKey` / `keySource` apply to the target engine, which must be Groq or
 * OpenAI; `keySource: "models"` needs that engine's Settings › Models key; `model` must be one of the target engine's
 * (the operator's for self-hosted) and an engine change without one takes the engine's default; a Groq or OpenAI target
 * must end with a usable key whenever the engine or its key is part of the change. A new key is sealed, the replaced
 * sealed row removed; switching to `models` removes the engine's own sealed row. The same key again is no change.
 * Nothing changed and no key changed = no write (the caller then audits nothing).
 */
export async function saveDictationSettings(
  tx: Tx,
  core: Core,
  gateway: ModelGateway,
  patch: UpdateDictationSettingsRequest,
  auth: { userId: string },
  health: { reachable(): Promise<boolean> },
): Promise<{ view: DictationSettings; changed: string[]; keyChanged: boolean }> {
  const env = core.env;
  // Review IN-08: `FOR UPDATE` locks nothing while the organization has no row yet, so two first saves would both seal
  // a key and one would be left unreferenced. One save per organization at a time, row or not.
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`dictation_settings:${tenantOf(tx).organizationId}`}, 0))`,
  );
  const [row] = await tx.select().from(dictationSettings).for("update").limit(1);
  const modelsKeys = await gateway.transcriptionModelsKeys(tx);
  const current: Snapshot = {
    engine: row?.engine ?? null,
    model: row ? modelOf(row, env) : null,
    defaultLanguage: row?.defaultLanguage ?? DEFAULT_DICTATION_LANGUAGE,
    dailyMinutesCap: row?.dailyMinutesCap ?? DEFAULT_DICTATION_DAILY_MINUTES,
    groqKeySource: row?.groqKeySource ?? "own",
    openaiKeySource: row?.openaiKeySource ?? "own",
  };
  const engine = patch.engine !== undefined ? patch.engine : current.engine;
  const keyTouched = patch.apiKey !== undefined || patch.keySource !== undefined;

  // 1. A key belongs to a cloud engine.
  if (keyTouched && !isCloud(engine)) throw dictationError("dictation_key_not_applicable");
  // 2. The Settings › Models key must exist for that engine.
  if (patch.keySource === "models" && isCloud(engine) && !modelsKeys[engine])
    throw dictationError("dictation_models_key_unavailable");

  // 3. The model is one of the target engine's.
  let model: string | null;
  if (engine === null) {
    if (patch.model !== undefined) throw dictationError("dictation_model_invalid");
    model = null;
  } else if (engine === "self_hosted") {
    if (patch.model !== undefined && patch.model !== env.OCW_WHISPER_MODEL)
      throw dictationError("dictation_model_invalid");
    model = env.OCW_WHISPER_MODEL;
  } else {
    const ids = DICTATION_CLOUD_MODELS[engine].map((m) => m.id);
    if (patch.model !== undefined) {
      if (!ids.includes(patch.model)) throw dictationError("dictation_model_invalid");
      model = patch.model;
    } else if (engine === current.engine && current.model && ids.includes(current.model)) {
      model = current.model;
    } else {
      model = defaultDictationModel(engine, env.OCW_WHISPER_MODEL);
    }
  }

  // 4. The keys, per engine (switching engines never loses the other one's key).
  const keys = {
    groq: row ? keyOf(row, "groq") : { source: "own" as DictationKeySource, ref: null, hint: null },
    openai: row ? keyOf(row, "openai") : { source: "own" as DictationKeySource, ref: null, hint: null },
  } as Record<CloudEngine, { source: DictationKeySource; ref: StoredRef | null; hint: string | null }>;
  const staleSecretIds: string[] = [];
  let keyChanged = false;
  if (isCloud(engine) && keyTouched) {
    const key = keys[engine];
    const dropOwn = () => {
      if (key.ref?.provider === "db") staleSecretIds.push(key.ref.secretId);
      if (key.ref) keyChanged = true;
      key.ref = null;
      key.hint = null;
    };
    if (patch.apiKey !== undefined) {
      if (!(key.source === "own" && (await sealedValueIs(core, tx, key.ref, patch.apiKey)))) {
        const secretId = await core.secrets.put(tx, {
          name: SEALED_KEY_NAME[engine],
          kind: "provider_api_key",
          provider: engine,
          value: patch.apiKey,
        });
        dropOwn();
        key.ref = { provider: "db", secretId, organizationId: tenantOf(tx).organizationId };
        key.hint = keyHint(patch.apiKey);
        keyChanged = true;
      }
      key.source = "own";
    } else if (patch.keySource === "models") {
      dropOwn();
      key.source = "models";
    } else if (patch.keySource === "own") {
      key.source = "own";
    }
  }
  // 5. A cloud engine being set up ends with a usable key.
  if (isCloud(engine) && (patch.engine !== undefined || keyTouched)) {
    const key = keys[engine];
    if (key.source === "models" && !modelsKeys[engine])
      throw dictationError("dictation_models_key_unavailable");
    if (key.source === "own" && !key.ref) throw dictationError("dictation_key_required");
  }

  const after: Snapshot = {
    engine,
    model,
    defaultLanguage: patch.defaultLanguage ?? current.defaultLanguage,
    dailyMinutesCap: patch.dailyMinutesCap ?? current.dailyMinutesCap,
    groqKeySource: keys.groq.source,
    openaiKeySource: keys.openai.source,
  };
  const changed = CHANGEABLE.filter((k) => after[k] !== current[k]).sort();
  if (changed.length === 0 && !keyChanged) {
    return { view: toView(row ?? null, env, modelsKeys, await health.reachable()), changed: [], keyChanged };
  }

  const values = {
    engine: after.engine,
    model: after.model,
    defaultLanguage: after.defaultLanguage,
    dailyMinutesCap: after.dailyMinutesCap,
    groqKeySource: keys.groq.source,
    openaiKeySource: keys.openai.source,
    groqSecretRef: keys.groq.ref,
    openaiSecretRef: keys.openai.ref,
    groqKeyHint: keys.groq.hint,
    openaiKeyHint: keys.openai.hint,
    updatedBy: auth.userId,
    updatedAt: new Date().toISOString(),
  };
  const [saved] = await tx
    .insert(dictationSettings)
    .values({ organizationId: tenantOf(tx).organizationId, ...values })
    .onConflictDoUpdate({ target: dictationSettings.organizationId, set: values })
    .returning();
  if (!saved) throw new Error("dictation settings upsert failed");
  // A replaced or abandoned sealed key goes away with the change.
  for (const secretId of new Set(staleSecretIds)) await core.secrets.remove(tx, secretId);
  return { view: toView(saved, env, modelsKeys, await health.reachable()), changed, keyChanged };
}
