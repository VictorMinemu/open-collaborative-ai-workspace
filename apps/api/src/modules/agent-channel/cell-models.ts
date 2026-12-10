import { MODEL_PER_AUTOMATION_ENABLED, ModelProviderKind } from "@ocw/contracts";
import { agents, automations, type Tx } from "@ocw/db";
import { and, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import type { Core } from "../../core";
import { botModels, modelRef, personalModels } from "../agent";

/** The contract's cap on one agent's `extraModelRefs` (`CellAgent.extraModelRefs`). */
const MAX_EXTRA_MODEL_REFS = 20;

/**
 * 07.24-26 (D-15, D-24; T-0724-26-E): per bot, the other models its automations may run on, as `extraModelRefs` of the
 * `GET /cell` snapshot (`<provider id>/<model id>`, like `modelRef`). The plugin declares them on their providers, puts
 * them on the bot's OpenClaw allowlist with its own model and switches a run's session to one only when the run names
 * it. Only agent-turn automations that are active and not ended count, and only a model the bot catalog allows now
 * (`botModels`, what `isModelAllowed` reads), narrowed for a personal bot by its policy (`personalModels`), the same
 * decision `checkAutomationModel` makes at save and at every fire. The bot's own model is never an extra. Empty while
 * `MODEL_PER_AUTOMATION_ENABLED` is off. Read in the cell's tenant transaction (RLS scopes every row).
 */
export async function cellExtraModelRefs(core: Core, tx: Tx): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (!MODEL_PER_AUTOMATION_ENABLED) return out;
  const rows = await tx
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
      ),
    );
  if (rows.length === 0) return out;
  const bots = await tx
    .select({
      id: agents.id,
      scope: agents.scope,
      modelProvider: agents.modelProvider,
      modelId: agents.modelId,
    })
    .from(agents)
    .where(and(inArray(agents.id, [...new Set(rows.map((r) => r.agentId))]), isNull(agents.deletedAt)));
  const botsById = new Map(bots.map((b) => [b.id, b]));
  const key = (provider: string, modelId: string) => `${provider}\n${modelId}`;
  const catalog = new Set((await botModels(core, tx)).map((m) => key(m.provider, m.modelId)));
  const personal = bots.some((b) => b.scope === "personal")
    ? new Set((await personalModels(core, tx)).map((m) => key(m.provider, m.modelId)))
    : new Set<string>();
  for (const r of rows) {
    const bot = botsById.get(r.agentId);
    const provider = ModelProviderKind.safeParse(r.provider);
    if (!bot || !provider.success || r.modelId === null) continue;
    const k = key(provider.data, r.modelId);
    if (!catalog.has(k) || (bot.scope === "personal" && !personal.has(k))) continue;
    const ref = modelRef(provider.data, r.modelId);
    if (ref === modelRef(bot.modelProvider, bot.modelId)) continue;
    const list = out.get(bot.id) ?? [];
    if (!list.includes(ref)) list.push(ref);
    out.set(bot.id, list);
  }
  // Stable order (the cell compares allowlists as sets; a stable snapshot keeps its log quiet) within the contract's cap.
  for (const [id, refs] of out) out.set(id, refs.sort().slice(0, MAX_EXTRA_MODEL_REFS));
  return out;
}
