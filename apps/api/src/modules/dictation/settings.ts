import { DICTATION_ERRORS, type DictationErrorCode } from "@ocw/contracts";
import { dictationSettings, type Tx } from "@ocw/db";
import type { Env } from "../../config/env";
import { HttpError } from "../../lib/errors";
import type { TranscriptionChoice } from "../model-gateway";

/**
 * 07.13.1.1.5 (D-01, D-02): the organization's dictation settings, one row per organization (RLS keeps it to the
 * tenant). No row, or a null engine, means dictation is off. Keys are `SecretReference`s or `models` only.
 */

export type DictationSettingsRow = typeof dictationSettings.$inferSelect;

/** Every refusal answers the contract's fixed sentence (D-05), with its status and code. */
export function dictationError(code: DictationErrorCode): HttpError {
  const { status, message } = DICTATION_ERRORS[code];
  return new HttpError(status, code, message);
}

export async function loadDictationSettingsRow(tx: Tx): Promise<DictationSettingsRow | null> {
  const [row] = await tx.select().from(dictationSettings).limit(1);
  return row ?? null;
}

/**
 * What the gateway should build for this organization right now, or null when dictation is off or not ready: no
 * engine; the self-hosted engine without `OCW_WHISPER_URL` (always the operator's model).
 */
export function dictationChoice(
  row: DictationSettingsRow | null,
  env: Pick<Env, "OCW_WHISPER_URL" | "OCW_WHISPER_MODEL">,
  _modelsKeys: { groq: boolean; openai: boolean },
): TranscriptionChoice | null {
  if (!row?.engine) return null;
  if (row.engine === "self_hosted") {
    if (!env.OCW_WHISPER_URL) return null;
    return { engine: "self_hosted", modelId: env.OCW_WHISPER_MODEL, key: { source: "own", ref: null } };
  }
  return null;
}
