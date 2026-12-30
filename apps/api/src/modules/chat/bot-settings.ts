import {
  BOT_EFFORT_ENABLED,
  type BotChatSettings,
  BotChatSettingsView,
  effectiveEffort,
  type HardTurnFacts,
  IdParams,
  isHardTurn,
  isReasoningModel,
  type Message,
  ModelProviderKind,
  pickAutoModel,
  providerShortLabel,
  UpdateBotChatSettingsRequest,
} from "@ocw/contracts";
import { agents, agentTurns, messages, botChatSettings as settings, type Tx } from "@ocw/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import { type App, authOf, type Core, tenant } from "../../core";
import { HttpError, notFound } from "../../lib/errors";
import { type ChatModels, chatModelsFor } from "../agent";
import { loadKnownModels } from "../provider-models";
import { botChatKey, type QueueKey } from "./bot-queue";
import { autoChatFactor, catalogFactors, orgCostMedians } from "./cost-factor";

type Owner = QueueKey & { authorUserId: string };
async function readSetting(tx: Tx, p: Owner): Promise<BotChatSettings | null> {
  const [row] = await tx
    .select()
    .from(settings)
    .where(
      and(
        eq(settings.conversationId, p.conversationId),
        eq(settings.userId, p.authorUserId),
        eq(settings.agentId, p.agentId),
      ),
    );
  return row
    ? {
        modelMode: row.modelMode,
        autoPreference: row.autoPreference,
        modelRef: row.modelProvider && row.modelId ? `${row.modelProvider}/${row.modelId}` : null,
        effort: row.effort,
      }
    : null;
}
async function catalogOf(core: Core, tx: Tx, p: QueueKey) {
  const models = (await chatModelsFor(core, tx, p.agentId)).get(p.agentId);
  if (!models) throw notFound("Conversation not found");
  return models;
}
function choose(models: ChatModels, setting: BotChatSettings, hard: boolean) {
  const { defaultModel, choices } = models;
  const ref =
    setting.modelMode === "auto"
      ? pickAutoModel({
          // A model that came by itself is offered, never picked for anyone (ADR-0187).
          catalog: choices.filter((m) => !m.isNew).map((m) => m.ref),
          defaultRef: defaultModel.ref,
          prices: models.prices,
          hard,
          preference: setting.autoPreference,
        })
      : setting.modelRef;
  const found = choices.find((m) => m.ref === ref);
  return { model: found ?? defaultModel, fallback: !found };
}

/** Read the live catalog at dispatch, even when a human sent a message hours before. */
export async function resolveChatTurnModel(core: Core, tx: Tx, p: Owner, facts: HardTurnFacts) {
  const setting = await readSetting(tx, p);
  if (!setting) return null;
  const models = await catalogOf(core, tx, p);
  const { model, fallback } = choose(models, setting, isHardTurn(facts));
  const effort = effectiveEffort({
    ref: model.ref,
    facts: model.facts,
    mode: setting.modelMode,
    preference: setting.autoPreference,
    pinned: setting.effort,
  });
  const modelChoice = fallback ? ("fallback" as const) : setting.modelMode;
  return {
    model: { provider: model.provider, modelId: model.modelId },
    effort,
    ledger: { modelRef: model.ref, modelChoice, effort },
  };
}

async function botChatSettingsView(
  core: Core,
  tx: Tx,
  p: Owner,
  models: ChatModels,
): Promise<BotChatSettingsView> {
  const setting = await readSetting(tx, p);
  const data = await orgCostMedians(core, tx);
  const defaultRef = models.defaultModel.ref;
  const factor = (ref: string) => catalogFactors(data, defaultRef, ref, models.prices);
  const selected = setting ? choose(models, setting, false) : { model: models.defaultModel, fallback: false };
  const recent =
    setting?.modelMode === "auto"
      ? await autoChatFactor(tx, p.conversationId, defaultRef, data, models.prices)
      : null;
  const autoFactor = (preference: BotChatSettings["autoPreference"]) => {
    if (recent && setting?.autoPreference === preference) return recent;
    // The router's pick is only an estimate for this chat, even when the model itself has ample history.
    const pick = choose(
      models,
      { modelMode: "auto", modelRef: null, effort: null, autoPreference: preference },
      false,
    );
    const estimate = factor(pick.model.ref);
    return estimate ? { ...estimate, basis: "prices" as const } : null;
  };
  const auto = {
    cost: autoFactor("cost"),
    balanced: autoFactor("balanced"),
    smartest: autoFactor("smartest"),
  };
  return {
    agentId: p.agentId,
    defaultRef,
    defaultLabel: models.defaultModel.label,
    setting,
    effortEnabled: BOT_EFFORT_ENABLED,
    catalog: models.choices.map((m) => ({
      ref: m.ref,
      label: m.label,
      providerLabel: providerShortLabel(m.provider),
      isDefault: m.isDefault,
      reasoning: isReasoningModel(m.ref, m.facts),
      allowed: true,
      costFactor: factor(m.ref),
    })),
    auto,
    current: {
      factor: setting?.modelMode === "auto" ? auto[setting.autoPreference] : factor(selected.model.ref),
      notAllowed: selected.fallback,
    },
  };
}

/** The display label comes from the turn ledger, never from a cell-reported provider name or the current selection. */
export async function withTurnModel(tx: Tx, list: Message[]): Promise<Message[]> {
  if (!list.length) return list;
  const rows = await tx
    .select({
      messageId: messages.id,
      ref: agentTurns.modelRef,
      choice: agentTurns.modelChoice,
      provider: agents.modelProvider,
      modelId: agents.modelId,
    })
    .from(messages)
    .innerJoin(
      agentTurns,
      and(
        eq(agentTurns.eventId, messages.turnEventId),
        eq(agentTurns.conversationId, messages.conversationId),
        eq(agentTurns.agentId, messages.authorId),
      ),
    )
    .innerJoin(agents, eq(agents.id, agentTurns.agentId))
    .where(
      and(
        inArray(
          messages.id,
          list.map((m) => m.id),
        ),
        eq(messages.authorKind, "agent"),
      ),
    );
  const known = await loadKnownModels(tx);
  const byMessage = new Map(rows.map((r) => [r.messageId, r]));
  return list.map((m) => {
    const r = byMessage.get(m.id);
    if (!r?.ref || !r.choice || m.deletedAt) return m;
    const slash = r.ref.indexOf("/");
    const provider = ModelProviderKind.safeParse(r.ref.slice(0, slash));
    if (!provider.success) return m;
    const label = known.label(provider.data, r.ref.slice(slash + 1));
    return {
      ...m,
      turnModel: {
        auto: r.choice === "auto",
        fallback: r.choice === "fallback",
        label,
        defaultLabel: r.choice === "fallback" ? label : known.label(r.provider, r.modelId),
      },
    };
  });
}

export function registerBotSettingsRoutes(app: App, core: Core) {
  const route = "/conversations/:id/bot-settings";
  const user = { config: { authz: "user" as const }, preHandler: core.identity.requireUser };
  const schema = { tags: ["chat"], params: IdParams, response: { 200: BotChatSettingsView } };
  app.get(route, { ...user, schema }, async (req) =>
    core.db.withTenant(tenant(req), async (tx) => {
      const p = await botChatKey(tx, core, req.params.id, authOf(req).userId, false, req);
      return botChatSettingsView(core, tx, p, await catalogOf(core, tx, p));
    }),
  );
  app.put(route, { ...user, schema: { ...schema, body: UpdateBotChatSettingsRequest } }, async (req) =>
    core.db.withTenant(tenant(req), async (tx) => {
      const p = await botChatKey(tx, core, req.params.id, authOf(req).userId, true, req);
      const models = await catalogOf(core, tx, p);
      const { modelMode, autoPreference = "balanced", effort = null } = req.body;
      const model =
        modelMode === "fixed" ? models.choices.find((m) => m.ref === req.body.modelRef) : undefined;
      if (modelMode === "fixed" && !model)
        throw new HttpError(422, "model_not_allowed", "Choose a model allowed for this agent.");
      if (effort && (!BOT_EFFORT_ENABLED || (model && !isReasoningModel(model.ref, model.facts))))
        throw new HttpError(422, "effort_not_supported", "This model does not support a thinking level.");
      const { organizationId, conversationId, agentId, authorUserId: userId } = p;
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`chat_settings:${conversationId}`},0))`,
      );
      const old = await readSetting(tx, p);
      const next = {
        modelMode,
        autoPreference,
        effort,
        modelProvider: model?.provider ?? null,
        modelId: model?.modelId ?? null,
        updatedAt: sql`now()`,
      };
      await tx
        .insert(settings)
        .values({ organizationId, conversationId, agentId, userId, ...next })
        .onConflictDoUpdate({ target: settings.conversationId, set: next });
      await core.audit.record(tx, {
        action: "bot_chat.settings_changed",
        actorKind: "user",
        actorId: userId,
        userId,
        agentId,
        sessionId: authOf(req).sessionId,
        resourceType: "conversation",
        resourceId: conversationId,
        result: "success",
        metadata: {
          conversationId,
          agentId,
          modelMode,
          modelRefChanged: (old?.modelRef ?? null) !== (model?.ref ?? null),
          effort,
        },
      });
      return botChatSettingsView(core, tx, p, models);
    }),
  );
}
