import type { ConversationKind } from "./chat";

/**
 * How each conversation kind behaves (Phase 07.23, D-02, D-16): the one place that answers "is this kind flat?",
 * "is it a direct conversation?", "is it a person's private chat with their bot?" and "what do bot capability rules see?".
 *
 * Rule (D-16): code that branches on a conversation kind imports these helpers instead of carrying its own list of
 * kinds, so a new kind is decided once, here. `CONVERSATION_KIND_TRAITS` is keyed by `ConversationKind` and checked
 * with `satisfies` against every `ConversationKind`: a kind added to the enum without its traits fails `pnpm typecheck`.
 * The API guard test (plan 07.23-15) fails when new code switches on a kind without these helpers.
 *
 * The helpers take `string` (raw database values): a value that is not a kind answers `false` (and `capabilityKindOf`
 * returns it unchanged), so a caller never throws on an unexpected row.
 *
 * Leaf module: imports only the `ConversationKind` type from `chat.ts`, never a runtime value, so every package may
 * import it without a cycle.
 */
export type ConversationKindTraits = {
  /**
   * No threads: the whole conversation is one stream, and a bot's history is the whole conversation (not the thread
   * of the current message).
   */
  readonly flat: boolean;
  /**
   * Fixed membership, never moderated: policy state `dm` (`message.delete_any` and the fixed-membership rules apply
   * as for a DM).
   */
  readonly direct: boolean;
  /**
   * One person and one bot: the bot may write its personal memory, use the person's own connector accounts, and its
   * approval cards are the "alone" kind (the person is the only reader).
   */
  readonly privateBotChat: boolean;
  /** The kind bot capability rules decide for (D-02: an agent chat is decided exactly like the DM). */
  readonly capabilityKind: ConversationKind;
};

/** The traits of every kind, in `ConversationKind` order. */
export const CONVERSATION_KIND_TRAITS = {
  /** A team channel: threads, moderators, its own capability rules. */
  channel: { flat: false, direct: false, privateBotChat: false, capabilityKind: "channel" },
  /** A 1:1 DM (person-person or person-bot): flat, fixed members; a bot DM is the person's private bot chat. */
  dm: { flat: true, direct: true, privateBotChat: true, capabilityKind: "dm" },
  /** A group DM: flat and fixed, but several people read it, so never a private bot chat. */
  group: { flat: true, direct: true, privateBotChat: false, capabilityKind: "group" },
  /** A multiplayer AI chat (ADR-0019): flat, shared by grants (not direct), personal bots refused. */
  ai_chat: { flat: true, direct: false, privateBotChat: false, capabilityKind: "ai_chat" },
  /** A channel thread: belongs to its channel. */
  thread: { flat: false, direct: false, privateBotChat: false, capabilityKind: "thread" },
  /** A Work Zone session's conversation: governed by the session, not by chat rules. */
  work_session: { flat: false, direct: false, privateBotChat: false, capabilityKind: "work_session" },
  /**
   * One of several chats between a person and their personal bot (07.23 D-02): flat, fixed members (the owner and the
   * bot), the owner's private bot chat, and decided by capability rules exactly like the DM.
   */
  agent_chat: { flat: true, direct: true, privateBotChat: true, capabilityKind: "dm" },
} as const satisfies Record<ConversationKind, ConversationKindTraits>;

function traitsOf(kind: string): ConversationKindTraits | null {
  return Object.hasOwn(CONVERSATION_KIND_TRAITS, kind)
    ? CONVERSATION_KIND_TRAITS[kind as ConversationKind]
    : null;
}

/** AI chats use viewer grants and an attributed model response (ADR-0019). */
export function isAiChatKind(kind: string | undefined): kind is "ai_chat" {
  return kind === "ai_chat";
}

/** Only DMs and group DMs have a membership-derived key. An agent can have multiple chats with the same owner. */
export function hasDmKey(kind: string): kind is "dm" | "group" {
  return kind === "dm" || kind === "group";
}

/** No threads; a bot's history is the whole conversation. */
export function isFlatKind(kind: string): boolean {
  return traitsOf(kind)?.flat ?? false;
}

/** Fixed membership, never moderated (policy state `dm`). */
export function isDirectKind(kind: string): boolean {
  return traitsOf(kind)?.direct ?? false;
}

/** One person and their bot: memory writes, the person's own accounts, "alone" approval cards. */
export function isPrivateBotChat(kind: string): boolean {
  return traitsOf(kind)?.privateBotChat ?? false;
}

/** The kind bot capability rules see (`agent_chat` → `dm`); a value that is not a kind is returned unchanged. */
export function capabilityKindOf(kind: ConversationKind): ConversationKind;
export function capabilityKindOf(kind: string): string;
export function capabilityKindOf(kind: string): string {
  return traitsOf(kind)?.capabilityKind ?? kind;
}

type ListedTrait = "flat" | "direct" | "privateBotChat";

/**
 * The kinds whose `T` trait is true, as a type read from the traits map (so it follows the map): a list typed with it
 * can be passed where only those kinds are accepted (e.g. a resolver's readable kinds) without a cast (07.23-07).
 */
type KindsWith<T extends ListedTrait> = {
  [K in ConversationKind]: (typeof CONVERSATION_KIND_TRAITS)[K][T] extends true ? K : never;
}[ConversationKind];

/** A kind without threads (`dm`, `group`, `ai_chat`, `agent_chat`). */
export type FlatKind = KindsWith<"flat">;
/** A kind with fixed membership (`dm`, `group`, `agent_chat`). */
export type DirectKind = KindsWith<"direct">;
/** A kind that is a person's private chat with their bot (`dm`, `agent_chat`). */
export type PrivateBotChatKind = KindsWith<"privateBotChat">;

function kindsWhere<T extends ListedTrait>(trait: T): readonly KindsWith<T>[] {
  return Object.freeze(
    (Object.keys(CONVERSATION_KIND_TRAITS) as ConversationKind[]).filter(
      (k): k is KindsWith<T> => CONVERSATION_KIND_TRAITS[k][trait],
    ),
  );
}

/** Kinds without threads, in `ConversationKind` order. */
export const FLAT_KINDS: readonly FlatKind[] = kindsWhere("flat");
/** Kinds with fixed membership, in `ConversationKind` order. */
export const DIRECT_KINDS: readonly DirectKind[] = kindsWhere("direct");
/** Kinds that are a person's private chat with their bot, in `ConversationKind` order. */
export const PRIVATE_BOT_CHAT_KINDS: readonly PrivateBotChatKind[] = kindsWhere("privateBotChat");
