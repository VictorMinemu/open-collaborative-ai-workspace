import { type AutomationModel, ModelProviderKind } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import type { Core } from "../../core";
import { findAgent, isModelAllowed, personalModels } from "../agent";
import type { AutomationRow } from "./actions";
import { type NoticeAutomation, writeAutomationNotice } from "./budget";

/**
 * Phase 07.24 (D-15, D-24; T-0724-17-E, T-0724-17-T): whether an automation may run on its own model. The model is the
 * bot catalog's `{provider, modelId}` (the bot form's picker data): the organization's bot models (`isModelAllowed`),
 * narrowed for a personal bot by `bot_policies.personal_allowed_models` (`personalModels`). Decided in the caller's
 * transaction, as the person it runs for: the creator at save, the run-as person at every fire. Nothing here resolves
 * the model to anything else: runs execute in OpenClaw, and `model-gateway` stays the only AI SDK resolver.
 */
export async function checkAutomationModel(
  core: Core,
  tx: Tx,
  p: { agentId: string; model: AutomationModel },
): Promise<{ ok: true } | { ok: false; code: "model_not_allowed" }> {
  const refused = { ok: false, code: "model_not_allowed" } as const;
  const provider = ModelProviderKind.safeParse(p.model.provider);
  if (!provider.success) return refused;
  const bot = await findAgent(tx, p.agentId);
  if (!bot) return refused;
  if (!(await isModelAllowed(core, tx, provider.data, p.model.modelId))) return refused;
  if (bot.scope === "personal") {
    const personal = await personalModels(core, tx);
    if (!personal.some((m) => m.provider === provider.data && m.modelId === p.model.modelId)) return refused;
  }
  return { ok: true };
}

/** The stored model of an automation (both columns, or none: the database check keeps them together). */
export function storedModel(row: Pick<AutomationRow, "modelProvider" | "modelId">): AutomationModel | null {
  return row.modelProvider !== null && row.modelId !== null
    ? { provider: row.modelProvider, modelId: row.modelId }
    : null;
}

/**
 * Phase 07.24 (D-06, D-15): the run-as person hears that a run did not start because its model is no longer allowed
 * (a model-refused notice, once per run), in the transaction that skipped it; nothing falls back to another model.
 */
export async function noticeModelRefused(
  tx: Tx,
  core: Pick<Core, "notices">,
  a: NoticeAutomation,
  runId: string,
): Promise<void> {
  await writeAutomationNotice(tx, core, a, {
    kind: "automation.model_refused",
    dedupeKey: `run:${runId}:model`,
    runId,
  });
}
