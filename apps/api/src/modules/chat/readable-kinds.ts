import { isDirectKind, isFlatKind } from "@ocw/contracts";

/**
 * The conversation kinds the readable set (`access.ts`, P-03) serves, and the named subsets the chat surfaces ask for
 * (Phase 07.23, D-02, D-16). A leaf module (it imports only `@ocw/contracts`), so modules that `chat` itself imports
 * (`artifact`, `notification`) may read these lists at load time without an import cycle.
 *
 * Each subset is chosen with the `@ocw/contracts` kind predicates, never by naming kinds again: a new kind is decided
 * once in `CONVERSATION_KIND_TRAITS` and follows here.
 */
export const READABLE_KINDS = ["channel", "dm", "group", "ai_chat", "agent_chat"] as const;
export type ReadableKind = (typeof READABLE_KINDS)[number];

/**
 * Every kind a bot's turn is delivered in (07.23-09, D-02): every readable kind, the opt-in AI chats and agent chats
 * included. The bot's tools (the live-turn check of every cell route, card decisions, the sandbox, the browser,
 * member-account shares) judge a turn's conversation readable in any of them; what each kind allows is still decided
 * per kind (the resolver's facts, `capabilityKindOf`, `isPrivateBotChat`).
 */
export const BOT_TURN_KINDS: readonly ReadableKind[] = READABLE_KINDS;

/**
 * Where a person acts on messages through the generic chat routes (edit, delete, reactions, pins, saves, a
 * conversation's notification settings): channels and the direct kinds (`isDirectKind`: DMs, group DMs and, 07.23 D-02,
 * agent chats, read by their owner alone and decided like the DM). AI chats keep their own routes (P-10).
 */
export const MESSAGE_ACTION_KINDS: readonly ReadableKind[] = Object.freeze(
  READABLE_KINDS.filter((k) => k === "channel" || isDirectKind(k)),
);

/**
 * Wherever an agent may post (P-10), so Agent Cards and files live there too: channels and the flat kinds
 * (`isFlatKind`: DMs, group DMs, AI chats and agent chats).
 */
export const AGENT_POSTABLE_KINDS: readonly ReadableKind[] = Object.freeze(
  READABLE_KINDS.filter((k) => k === "channel" || isFlatKind(k)),
);
