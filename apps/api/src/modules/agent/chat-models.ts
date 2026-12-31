import {
  type AllowedModel,
  CHAT_MODELS_MAX,
  type DeclaredPrices,
  MODEL_PER_AUTOMATION_ENABLED,
  type ModelFacts,
  ModelTier,
  modelTierOf,
} from "@ocw/contracts";
import { agents, automations, type Tx } from "@ocw/db";
import { and, eq, isNotNull, isNull } from "drizzle-orm";
import type { Core } from "../../core";
import { loadKnownModels } from "../provider-models";
import { personalModels } from "./personal";
import { modelRef } from "./providers";
import { botModels } from "./service";

/** `facts` is what is known about the model (ADR-0187); null when nobody describes it. */
export type ChatModel = AllowedModel & { ref: string; facts: ModelFacts | null };
export interface ChatModels {
  defaultModel: ChatModel;
  choices: ChatModel[];
  cellRefs: string[];
  /** Prices declared for the models no table of ours has. */
  prices: DeclaredPrices;
}
const refOf = (m: Pick<AllowedModel, "provider" | "modelId">) => `${m.provider}/${m.modelId}`;
const tier = (m: ChatModel, prices: DeclaredPrices) =>
  ModelTier.options.indexOf(modelTierOf(m.ref, prices[m.ref]));

/** One snapshot rule for both the picker and the cell. Automation refs get the first slots, never new chat rights. */
export async function chatModelsFor(core: Core, tx: Tx, agentId?: string): Promise<Map<string, ChatModels>> {
  const result = new Map<string, ChatModels>();
  const bots = await tx
    .select({
      id: agents.id,
      scope: agents.scope,
      modelProvider: agents.modelProvider,
      modelId: agents.modelId,
      chatModels: agents.chatModels,
    })
    .from(agents)
    .where(and(isNull(agents.deletedAt), agentId ? eq(agents.id, agentId) : undefined));
  if (!bots.length) return result;
  const runs = MODEL_PER_AUTOMATION_ENABLED
    ? await tx
        .selectDistinct({
          agentId: automations.agentId,
          provider: automations.modelProvider,
          modelId: automations.modelId,
        })
        .from(automations)
        .where(
          and(
            eq(automations.actionKind, "agent_turn"),
            eq(automations.status, "active"),
            isNull(automations.endedAt),
            isNotNull(automations.modelProvider),
            isNotNull(automations.modelId),
            agentId ? eq(automations.agentId, agentId) : undefined,
          ),
        )
    : [];
  const reservations = new Map<string, Set<string>>();
  for (const r of runs) {
    const set = reservations.get(r.agentId) ?? new Set<string>();
    set.add(`${r.provider}/${r.modelId}`);
    reservations.set(r.agentId, set);
  }
  const catalog = await botModels(core, tx);
  const known = await loadKnownModels(tx);
  const prices = known.prices();
  const personal = bots.some((b) => b.scope === "personal")
    ? new Set((await personalModels(core, tx)).map(refOf))
    : new Set<string>();
  for (const bot of bots) {
    const provider = bot.modelProvider,
      modelId = bot.modelId;
    const defaultModel = {
      provider,
      modelId,
      label: known.label(provider, modelId),
      isDefault: true,
      ref: refOf({ provider, modelId }),
      facts: known.facts(provider, modelId),
    };
    const allowed = catalog
      .map((m) => ({ ...m, ref: refOf(m), isDefault: false, facts: known.facts(m.provider, m.modelId) }))
      .filter((m) => m.ref !== defaultModel.ref && (bot.scope !== "personal" || personal.has(m.ref)));
    const reserved = reservations.get(bot.id);
    const cell = new Set(
      allowed
        .filter((m) => reserved?.has(m.ref))
        .map((m) => modelRef(m.provider, m.modelId))
        .sort()
        .slice(0, CHAT_MODELS_MAX),
    );
    const choices: ChatModel[] = [defaultModel];
    // The new ones go last: past the limit, what came by itself never takes the place of what was there.
    const order = (a: ChatModel, b: ChatModel) =>
      Number(!!a.isNew) - Number(!!b.isNew) ||
      tier(a, prices) - tier(b, prices) ||
      a.ref.localeCompare(b.ref);
    for (const model of allowed.sort(order)) {
      if (choices.length >= CHAT_MODELS_MAX) break;
      if (bot.scope === "team" && !bot.chatModels.includes(model.ref)) continue;
      const ref = modelRef(model.provider, model.modelId);
      if (cell.size >= CHAT_MODELS_MAX && !cell.has(ref)) continue;
      if (choices.some((m) => m.ref === model.ref)) continue;
      cell.add(ref);
      choices.push(model);
    }
    result.set(bot.id, { defaultModel, choices, cellRefs: [...cell].sort(), prices });
  }
  return result;
}
