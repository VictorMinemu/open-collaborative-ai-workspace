/** Private bot chats (ADR-0069). The API and all clients share these limits and pure decisions. */
import { z } from "zod";
import { Id, IsoDateTime } from "./common";
import { costMicrosOf, MODEL_PRICES } from "./model-prices";

export const BOT_QUEUE_MAX = 10;
export const BOT_STEER_MAX = 5;
export const BOT_QUEUE_EXPIRY_HOURS = 24;
export const BOT_STEER_TIMEOUT_SECONDS = 120;
export const BOT_QUEUE_LISTED_DAYS = 7;
export const BotQueueState = z.enum(["queued", "dispatched", "steering", "steered", "removed", "expired"]);
export type BotQueueState = z.infer<typeof BotQueueState>;
export const BOT_QUEUE_LIVE_STATES = ["queued", "steering"] as const satisfies readonly BotQueueState[];
export const BOT_HISTORY_EXCLUDED_STATES = [
  ...BOT_QUEUE_LIVE_STATES,
  "removed",
  "expired",
] as const satisfies readonly BotQueueState[];
export const MessageBotQueue = z.strictObject({
  state: BotQueueState,
  position: z.int().nonnegative(),
  hasContext: z.boolean(),
});
export type MessageBotQueue = z.infer<typeof MessageBotQueue>;
export const BotQueueItem = MessageBotQueue.extend({
  messageId: Id,
  steerRequestedAt: IsoDateTime.nullable(),
  intoEventId: Id.nullable(),
});
export type BotQueueItem = z.infer<typeof BotQueueItem>;
/** ADR-0156: a turn that ended without an answer because its connection was lost, and the message it was for. */
export const LostTurn = z.strictObject({ eventId: Id, messageId: Id });
export type LostTurn = z.infer<typeof LostTurn>;
export const BotQueueView = z.strictObject({
  steerable: z.boolean(),
  running: z.boolean(),
  runningEventId: Id.nullable(),
  items: z.array(BotQueueItem),
  /** Sent only while there is one, so a client from before it reads every other view as it always did. */
  lostTurn: LostTurn.optional(),
});
export type BotQueueView = z.infer<typeof BotQueueView>;
export const BotSteerRefusal = z.enum([
  "not_queued",
  "not_running",
  "steer_unsupported",
  "has_context",
  "steer_limit",
]);
export type BotSteerRefusal = z.infer<typeof BotSteerRefusal>;
export const SteerOutcome = z.enum(["steered", "declined"]);
export type SteerOutcome = z.infer<typeof SteerOutcome>;
export const BotQueueRefusal = z.enum(["queue_full", "not_queued"]);
export type BotQueueRefusal = z.infer<typeof BotQueueRefusal>;
export const LOST_TURN_TEXT = "The connection was lost while the agent was working.";
export const BOT_QUEUE_FULL_TEXT =
  "The queue is full (10 messages). Wait for the current answer or remove a queued message.";
/** Fixed refusals name no member, item, path or message text. */
export const BOT_STEER_REFUSAL_TEXT: Readonly<Record<BotSteerRefusal, string>> = {
  not_queued: "Only a queued message can be steered.",
  not_running: "Nothing is running to steer into. Your message runs next.",
  steer_unsupported: "This agent can't take a message mid-answer yet. Your message stays in the queue.",
  has_context: "Files and context wait for their own turn. Your message stays in the queue.",
  steer_limit: "You've added 5 messages to this answer. Your message stays in the queue and runs next.",
};

export const CONTEXT_REFS_MAX = 3;
export const CONTEXT_LABEL_MAX = 120;
export const CONTEXT_READ_MAX_BYTES = 32768;
export const CONTEXT_CHANNEL_MESSAGES_MAX = 50;
export const CONTEXT_THREAD_REPLIES_MAX = 100;
export const CONTEXT_SESSION_ITEMS_MAX = 30;
export const CONTEXT_READS_PER_TURN_MAX = 10;
export const ContextRefKind = z.enum(["channel", "thread", "work_session"]);
export type ContextRefKind = z.infer<typeof ContextRefKind>;
export const ContextRef = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("channel"), conversationId: Id }),
  z.strictObject({ kind: z.literal("thread"), conversationId: Id, rootMessageId: Id }),
  z.strictObject({ kind: z.literal("work_session"), sessionId: Id }),
]);
export type ContextRef = z.infer<typeof ContextRef>;
export const ContextRefs = z.array(ContextRef).max(CONTEXT_REFS_MAX);
export type ContextRefs = z.infer<typeof ContextRefs>;
export const AboutContext = z.strictObject({
  ordinal: z.int().min(1).max(CONTEXT_REFS_MAX),
  kind: ContextRefKind,
  label: z.string().trim().min(1).max(CONTEXT_LABEL_MAX),
});
export type AboutContext = z.infer<typeof AboutContext>;
export const MessageContextRefView = AboutContext.extend({
  label: AboutContext.shape.label.nullable(),
  readable: z.boolean(),
  href: z
    .string()
    .regex(/^\/(?:chat|work-zone)\//)
    .max(512)
    .nullable(),
});
export type MessageContextRefView = z.infer<typeof MessageContextRefView>;
export const ContextPostRefusal = z.enum(["context_unreadable", "context_refs_not_allowed"]);
export type ContextPostRefusal = z.infer<typeof ContextPostRefusal>;
export const CONTEXT_UNREADABLE_TEXT =
  "One of the things you attached isn't available to you any more. Remove it and send again.";
export const ContextReadRefusal = z.enum(["context_unreadable", "context_ref_unknown", "context_read_limit"]);
export type ContextReadRefusal = z.infer<typeof ContextReadRefusal>;
export const CONTEXT_READ_REFUSAL_TEXT: Readonly<Record<ContextReadRefusal, string>> = {
  context_unreadable: "That context isn't available to the person who asked.",
  context_ref_unknown: "There is no attached context with that number.",
  context_read_limit: "You've read attached context 10 times in this turn.",
};

export const ModelTier = z.enum(["fast", "balanced", "frontier"]);
export type ModelTier = z.infer<typeof ModelTier>;
export const MODEL_TIERS: Readonly<Record<string, ModelTier>> = Object.freeze({
  "anthropic/claude-opus-5-5": "frontier",
  "anthropic/claude-sonnet-5-5": "balanced",
  "anthropic/claude-haiku-4-5": "fast",
  "openai/gpt-5": "frontier",
  "openai/gpt-5-mini": "fast",
  "openai/gpt-4.1": "balanced",
  "openrouter/anthropic/claude-sonnet-5.5": "balanced",
  "openrouter/openai/gpt-5": "frontier",
  "mock/mock-1": "fast",
});
export function modelTierOf(ref: string): ModelTier {
  return MODEL_TIERS[ref] ?? "balanced";
}
export const REASONING_MODELS: ReadonlySet<string> = new Set(
  Object.keys(MODEL_TIERS).filter((ref) => ref !== "openai/gpt-4.1" && ref !== "mock/mock-1"),
);
export function isReasoningModel(ref: string) {
  return REASONING_MODELS.has(ref);
}
export const BotEffort = z.enum(["low", "medium", "high"]);
export type BotEffort = z.infer<typeof BotEffort>;
export const BOT_EFFORT_ENABLED = true;
export const ChatModelMode = z.enum(["auto", "fixed"]);
export type ChatModelMode = z.infer<typeof ChatModelMode>;
export const AutoPreference = z.enum(["cost", "balanced", "smartest"]);
export type AutoPreference = z.infer<typeof AutoPreference>;
export const AUTO_EFFORT: Readonly<Record<AutoPreference, BotEffort>> = {
  cost: "low",
  balanced: "medium",
  smartest: "high",
};
export const AUTO_PREFERENCE_LABEL: Readonly<Record<AutoPreference, string>> = {
  cost: "Cheapest",
  balanced: "Balanced",
  smartest: "Smartest",
};
export const CHAT_MODELS_MAX = 20;
export const HARD_TURN_CHARS = 1500;
export interface HardTurnFacts {
  chars: number;
  attachments: number;
  fileRef: boolean;
  contextRefs: number;
  skillInvoked: boolean;
  taskContinuation: boolean;
}
export function isHardTurn(facts: HardTurnFacts) {
  return (
    facts.chars > HARD_TURN_CHARS ||
    facts.attachments > 0 ||
    facts.fileRef ||
    facts.contextRefs > 0 ||
    facts.skillInvoked ||
    facts.taskContinuation
  );
}
export function effectiveEffort({
  mode,
  preference,
  ref,
  pinned,
}: {
  mode: ChatModelMode;
  preference: AutoPreference;
  ref: string;
  pinned: BotEffort | null;
}): BotEffort | null {
  if (!BOT_EFFORT_ENABLED || !isReasoningModel(ref)) return null;
  return pinned ?? (mode === "auto" ? AUTO_EFFORT[preference] : null);
}
export const PRICE_MIX = { inputTokens: 4000, outputTokens: 1000 } as const;
function mixCost(ref: string) {
  const price = MODEL_PRICES[ref];
  return price ? costMicrosOf(price, { ...PRICE_MIX, cachedInputTokens: 0 }) : null;
}
const tierRank = (ref: string) => ModelTier.options.indexOf(modelTierOf(ref));
/** The server supplies the allowed catalog and hard-turn facts. Selection consumes no model calls. */
export function pickAutoModel({
  preference,
  catalog,
  defaultRef,
  hard,
}: {
  preference: AutoPreference;
  catalog: readonly string[];
  defaultRef: string;
  hard: boolean;
}): string {
  const byPrice = [...catalog].sort(
    (a, b) => (mixCost(a) ?? Infinity) - (mixCost(b) ?? Infinity) || a.localeCompare(b),
  );
  const fallback = catalog.includes(defaultRef) ? defaultRef : (byPrice[0] ?? defaultRef);
  if (preference === "cost")
    return byPrice.find((ref) => modelTierOf(ref) === "fast") ?? byPrice[0] ?? fallback;
  if (preference === "smartest")
    return (
      byPrice.sort((a, b) => tierRank(b) - tierRank(a) || (mixCost(b) ?? -1) - (mixCost(a) ?? -1))[0] ??
      fallback
    );
  return hard ? (byPrice.find((ref) => tierRank(ref) === tierRank(fallback) + 1) ?? fallback) : fallback;
}

export const CostFactor = z.strictObject({
  value: z.number().nonnegative(),
  basis: z.enum(["usage", "prices"]),
});
export type CostFactor = z.infer<typeof CostFactor>;
export const COST_FACTOR_WINDOW_DAYS = 30;
export const USAGE_FACTOR_MIN_ROWS = 20;
export function priceFactor(ref: string, defaultRef: string) {
  const current = mixCost(ref),
    base = mixCost(defaultRef);
  return current === null || !base ? null : current / base;
}
export function roundFactor(n: number) {
  return n < 10 ? Math.round(n * 10) / 10 : Math.round(n);
}
export function costFactorFrom({
  medians,
  counts,
  ref,
  defaultRef,
}: {
  medians: Readonly<Record<string, number>>;
  counts: Readonly<Record<string, number>>;
  ref: string;
  defaultRef: string;
}): CostFactor | null {
  const current = medians[ref],
    base = medians[defaultRef];
  if (
    current !== undefined &&
    base &&
    base > 0 &&
    (counts[ref] ?? 0) >= USAGE_FACTOR_MIN_ROWS &&
    (counts[defaultRef] ?? 0) >= USAGE_FACTOR_MIN_ROWS
  )
    return { value: roundFactor(current / base), basis: "usage" };
  const estimate = priceFactor(ref, defaultRef);
  return estimate === null ? null : { value: roundFactor(estimate), basis: "prices" };
}
export const ChatModelRef = z
  .string()
  .min(3)
  .max(260)
  .regex(/^[a-z0-9-]+\/[^\s\p{Cc}]+$/u);
export type ChatModelRef = z.infer<typeof ChatModelRef>;
export const BotChatSettings = z.strictObject({
  modelMode: ChatModelMode,
  autoPreference: AutoPreference,
  modelRef: ChatModelRef.nullable(),
  effort: BotEffort.nullable(),
});
export type BotChatSettings = z.infer<typeof BotChatSettings>;
export const UpdateBotChatSettingsRequest = BotChatSettings.partial({
  autoPreference: true,
  modelRef: true,
  effort: true,
}).refine((v) => v.modelMode !== "fixed" || !!v.modelRef, { path: ["modelRef"], message: "Choose a model." });
export type UpdateBotChatSettingsRequest = z.infer<typeof UpdateBotChatSettingsRequest>;
export const ChatCatalogEntry = z.strictObject({
  ref: ChatModelRef,
  label: z.string(),
  providerLabel: z.string(),
  isDefault: z.boolean(),
  reasoning: z.boolean(),
  allowed: z.boolean(),
  costFactor: CostFactor.nullable(),
});
export type ChatCatalogEntry = z.infer<typeof ChatCatalogEntry>;
export const BotChatSettingsView = z.strictObject({
  agentId: Id,
  defaultRef: ChatModelRef,
  defaultLabel: z.string(),
  setting: BotChatSettings.nullable(),
  catalog: z.array(ChatCatalogEntry).max(CHAT_MODELS_MAX + 1),
  auto: z.strictObject({
    cost: CostFactor.nullable(),
    balanced: CostFactor.nullable(),
    smartest: CostFactor.nullable(),
  }),
  current: z.strictObject({ factor: CostFactor.nullable(), notAllowed: z.boolean() }),
  effortEnabled: z.boolean(),
});
export type BotChatSettingsView = z.infer<typeof BotChatSettingsView>;
export const TurnModelView = z.strictObject({
  auto: z.boolean(),
  label: z.string(),
  fallback: z.boolean(),
  defaultLabel: z.string().optional(),
});
export type TurnModelView = z.infer<typeof TurnModelView>;
export const BotChatSettingsRefusal = z.enum(["model_not_allowed", "effort_not_supported"]);
export type BotChatSettingsRefusal = z.infer<typeof BotChatSettingsRefusal>;
