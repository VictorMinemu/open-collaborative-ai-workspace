import { z } from "zod";
import { AgentStatus } from "./agent";
import { AgentColor } from "./agent-colors";
import {
  EMPTY_MESSAGE_ISSUE,
  hasMessageContent,
  Message,
  MessageBody,
  MessageOrigin,
  PostMessageFields,
} from "./chat";
import { Id, IsoDateTime } from "./common";
import { BRIEF_REQUEST } from "./coordination";
import { ChatIdsFilter } from "./sidebar";

export { AGENT_COLOR_LABELS, AGENT_COLORS, AgentColor, defaultAgentColor } from "./agent-colors";

/**
 * The Agent section (Phase 07.23, AGS-02 … AGS-07): a person's personal agents, each with several chats
 * (`conversations.kind = 'agent_chat'`, D-02), titled with an emoji from a closed list (D-04), pinned, archived and
 * searched (D-05), and opened by the agent itself through `ocw_chat_open` (D-03, D-12). The bot's original DM stays
 * and shows as its agent's first chat (R6).
 *
 * Every shape the API, the OpenClaw plugin and the web share for the section lives here once (AGENTS.md "Contracts
 * first"). Realtime payloads are ids only (Pitfall 10): a client refetches what it shows.
 */

// ---------------------------------------------------------------- limits

/** A chat title, in characters after trimming (the AI chat title limit). */
export const AGENT_CHAT_TITLE_MAX = 80;
/** Chats per list page; also the most chats and messages one search answers. */
export const AGENT_CHAT_PAGE_SIZE = 50;
/** Chats one agent may open with `ocw_chat_open` per day (D-03). */
export const AGENT_CHAT_OPEN_DAILY_CAP = 20;
/** Messages one origin lookup resolves (`GET /api/v1/origins?ids=`). */
export const ORIGINS_LOOKUP_MAX = 50;
/** A search query, in characters after trimming. */
export const AGENT_CHAT_SEARCH_MAX = 200;
/** A search snippet, in characters (plain text, never HTML; the web bolds `ranges`). */
export const AGENT_CHAT_SNIPPET_MAX = 400;

// ---------------------------------------------------------------- emoji (D-04, UI-SPEC § 6, R10)

/**
 * The closed list of chat emoji: 25 keys in display order (6 per row; 07.26's `inbox` starts a fifth row). Chats store
 * the key; the titler answers with a key (never `inbox`). Every glyph is one code point with default emoji presentation
 * (no variation selector), so it renders the same everywhere.
 */
export const AGENT_CHAT_EMOJI = [
  { key: "chat", glyph: "💬", label: "Chat" },
  { key: "sparkles", glyph: "✨", label: "Sparkles" },
  { key: "calendar", glyph: "📅", label: "Calendar" },
  { key: "alarm", glyph: "⏰", label: "Alarm clock" },
  { key: "target", glyph: "🎯", label: "Target" },
  { key: "laptop", glyph: "💻", label: "Laptop" },
  { key: "bell", glyph: "🔔", label: "Bell" },
  { key: "rocket", glyph: "🚀", label: "Rocket" },
  { key: "idea", glyph: "💡", label: "Idea" },
  { key: "memo", glyph: "📝", label: "Memo" },
  { key: "books", glyph: "📚", label: "Books" },
  { key: "check", glyph: "✅", label: "Check" },
  { key: "chart", glyph: "📈", label: "Chart" },
  { key: "money", glyph: "💰", label: "Money" },
  { key: "email", glyph: "📧", label: "Email" },
  { key: "search", glyph: "🔎", label: "Search" },
  { key: "wrench", glyph: "🔧", label: "Wrench" },
  { key: "bug", glyph: "🐛", label: "Bug" },
  { key: "globe", glyph: "🌍", label: "Globe" },
  { key: "people", glyph: "👥", label: "People" },
  { key: "handshake", glyph: "🤝", label: "Handshake" },
  { key: "package", glyph: "📦", label: "Package" },
  { key: "brain", glyph: "🧠", label: "Brain" },
  { key: "art", glyph: "🎨", label: "Palette" },
  // 07.26 (D-52): the import chat's emoji, last; the titler never offers it.
  { key: "inbox", glyph: "📥", label: "Inbox" },
] as const;

type EmojiKey = (typeof AGENT_CHAT_EMOJI)[number]["key"];

/** A chat emoji as stored and sent: a key of `AGENT_CHAT_EMOJI`, never a glyph. */
export const AgentChatEmojiKey = z.enum(AGENT_CHAT_EMOJI.map((e) => e.key) as [EmojiKey, ...EmojiKey[]]);
export type AgentChatEmojiKey = z.infer<typeof AgentChatEmojiKey>;

const GLYPHS: ReadonlyMap<string, string> = new Map(AGENT_CHAT_EMOJI.map((e) => [e.key, e.glyph]));

/** The glyph of a stored key; a value that is not a key (a raw row) shows the chat glyph. */
export function agentChatEmojiGlyph(key: string): string {
  return GLYPHS.get(key) ?? AGENT_CHAT_EMOJI[0].glyph;
}

/**
 * The emoji a chat gets when nobody chose one (R10): by what opened it. `human` = a person-started chat before the
 * titler answers, `dm` = the agent's first chat (its DM), `automation` = a scheduled run, `task` = a long task (ADR-0042),
 * `work_session` = a Work Zone wake-up, `notice` = a platform notice, `chat_open` = the agent opened it without naming
 * one, `import` = an assistant import's chat (07.26 D-52).
 */
export const ORIGIN_DEFAULT_EMOJI = {
  human: "chat",
  dm: "chat",
  automation: "calendar",
  task: "target",
  work_session: "laptop",
  notice: "bell",
  chat_open: "sparkles",
  import: "inbox",
  person: "people",
} as const satisfies Record<string, AgentChatEmojiKey>;

// ---------------------------------------------------------------- chats (R3, D-04, D-05)

/**
 * Where a chat's title came from (D-04, ADR-0113). `pending`: a chat waiting for the person's first message to name it
 * (a person-started chat shows "New chat"; the agent's DM keeps showing "First chat"); `auto`: the titler or its
 * fallback; `agent`: the agent (`ocw_chat_open`) or an automation named it; `user`: the owner renamed it, and nothing
 * automatic overwrites it again.
 */
export const AgentChatTitleSource = z.enum(["pending", "auto", "agent", "user"]);
export type AgentChatTitleSource = z.infer<typeof AgentChatTitleSource>;

/**
 * What opened a chat: `human` (the owner's "New chat"), `dm` (the agent's original DM, shown as its first chat),
 * `chat_open` (the agent, D-03) or `automation` (a personal automation delivering "a new chat each run", D-15).
 */
export const AgentChatOriginKind = z.enum([
  "human",
  "dm",
  "chat_open",
  "automation",
  // 07.26 (D-52): an assistant import's chat (ref = the import id); the chat is created tainted.
  "import",
  // ADR-0151: the standing chat with this agent about one colleague (ref = their user id); created tainted.
  "person",
]);
export type AgentChatOriginKind = z.infer<typeof AgentChatOriginKind>;

/** One row of the chat list, with all its state (R3); the viewer is always the chat's owner. */
export const AgentChatSummary = z.object({
  /** The conversation id (an `agent_chat`, or the agent's DM when `isFirstChat`). */
  id: Id,
  agentId: Id,
  title: z.string(),
  titleSource: AgentChatTitleSource,
  emoji: AgentChatEmojiKey,
  /** Pinned to the top of the list by the viewer (`conversation_members.pinned_at`); null = not pinned. */
  pinnedAt: IsoDateTime.nullable(),
  canTransfer: z.literal(true).optional(),
  archived: z.boolean(),
  lastActivityAt: IsoDateTime,
  /** Something the viewer has not read (or marked unread). */
  unread: z.boolean(),
  /** A bot turn is running in the chat right now. */
  running: z.boolean(),
  /** The agent opened it (`ocw_chat_open` or an automation), not the owner. */
  openedByAgent: z.boolean(),
  /** The agent's original DM (R6): never deleted, always reachable. */
  isFirstChat: z.boolean(),
  /** Server-created private case briefing. The opening prompt is a platform instruction. */
  privateBrief: z.literal(true).optional(),
});
export type AgentChatSummary = z.infer<typeof AgentChatSummary>;

/** `?archived=true` from a query string; absent = the active chats. */
const ArchivedFlag = z
  .enum(["false", "true"])
  .default("false")
  .transform((v) => v === "true");

/** `GET /api/v1/agents/:id/chats?archived=&cursor=`: newest activity first. */
export const AgentChatListQuery = z.object({
  archived: ArchivedFlag,
  cursor: z.string().max(200).optional(),
  /** ADR-0159: only these chats (a personal group's), unpaged, in `chats`. */
  ids: ChatIdsFilter.optional(),
});
export type AgentChatListQuery = z.infer<typeof AgentChatListQuery>;

/** Pinned chats come in their own array (first page only), the rest by activity, paged by `nextCursor`. */
export const AgentChatListResponse = z.object({
  pinned: z.array(AgentChatSummary),
  chats: z.array(AgentChatSummary),
  nextCursor: z.string().nullable(),
});
export type AgentChatListResponse = z.infer<typeof AgentChatListResponse>;

/**
 * `POST /api/v1/agents/:id/chats`: a chat is created by its first message (UI-SPEC § 5.8: no empty chats), delivered
 * to the agent exactly like a DM message (D-02). The fields of a post without `threadRootId` (agent chats are flat), and
 * strict so a thread reply is refused rather than silently dropped. `fileRef` (07.25 D-30) comes from there too.
 */
export const CreateAgentChatRequest = z
  .strictObject({
    ...PostMessageFields.omit({ threadRootId: true, quotedMessageId: true }).shape,
    // A proactive turn additionally requires a live grant that already contains this revision.
    caseRef: z.strictObject({ id: Id, version: z.int().positive(), preparationId: Id.optional() }).optional(),
  })
  .refine(
    (b) =>
      !b.caseRef ||
      (b.body === BRIEF_REQUEST &&
        !b.fileRef &&
        !b.attachmentIds?.length &&
        !b.contextRefs?.length &&
        !b.mentions.length &&
        !b.learningInput),
    "A private brief must be requested separately",
  )
  .refine(hasMessageContent, EMPTY_MESSAGE_ISSUE);
export type CreateAgentChatRequest = z.infer<typeof CreateAgentChatRequest>;

export const CreateAgentChatResponse = z.object({ chat: AgentChatSummary, message: Message });
export type CreateAgentChatResponse = z.infer<typeof CreateAgentChatResponse>;

const ChatTitle = z.string().trim().min(1).max(AGENT_CHAT_TITLE_MAX);

/**
 * `PATCH /api/v1/agent-chats/:id` (owner only): rename (sets `titleSource = user`), change the emoji, pin or unpin,
 * archive or unarchive. At least one field.
 */
export const UpdateAgentChatRequest = z
  .strictObject({
    title: ChatTitle.optional(),
    emoji: AgentChatEmojiKey.optional(),
    pinned: z.boolean().optional(),
    archived: z.boolean().optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: "Nothing to change" });
export type UpdateAgentChatRequest = z.infer<typeof UpdateAgentChatRequest>;

// ---------------------------------------------------------------- search (R15)

/** `GET /api/v1/agents/:id/chats/search?q=&archived=`: titles and content of the viewer's chats with that agent. */
export const AgentChatSearchQuery = z.object({
  q: z.string().trim().min(1).max(AGENT_CHAT_SEARCH_MAX),
  archived: ArchivedFlag,
});
export type AgentChatSearchQuery = z.infer<typeof AgentChatSearchQuery>;

/** A `[start, end)` match inside a snippet, in UTF-16 code units. */
export const SnippetRange = z
  .tuple([z.number().int().nonnegative(), z.number().int().nonnegative()])
  .refine(([start, end]) => start < end, { message: "empty or reversed range" });
export type SnippetRange = z.infer<typeof SnippetRange>;

/** A message that matched: a plain-text snippet and its match ranges (the web bolds them; never HTML, R15). */
export const AgentChatMessageHit = z
  .object({
    chatId: Id,
    messageId: Id,
    snippet: z.string().max(AGENT_CHAT_SNIPPET_MAX),
    ranges: z.array(SnippetRange).max(20),
    createdAt: IsoDateTime,
  })
  .refine((h) => h.ranges.every(([, end]) => end <= h.snippet.length), {
    message: "range outside the snippet",
    path: ["ranges"],
  });
export type AgentChatMessageHit = z.infer<typeof AgentChatMessageHit>;

export const AgentChatSearchResponse = z.object({
  /** Chats whose title matches. */
  chats: z.array(AgentChatSummary).max(AGENT_CHAT_PAGE_SIZE),
  /** Messages whose content matches, newest first. */
  messages: z.array(AgentChatMessageHit).max(AGENT_CHAT_PAGE_SIZE),
});
export type AgentChatSearchResponse = z.infer<typeof AgentChatSearchResponse>;

// ---------------------------------------------------------------- personal agents (R1, R2, D-08)

/** One of the viewer's personal agents, as the switcher shows it (R2). */
export const PersonalAgent = z.object({
  id: Id,
  name: z.string(),
  /** Emoji or image URL (null → initials). */
  avatarUrl: z.string().nullable(),
  /** The stored colour, or the one derived from the id. */
  color: AgentColor,
  status: AgentStatus,
  /** The agent's DM (its first chat); null before it exists. */
  dmId: Id.nullable(),
  /** Chats with something unread. */
  unreadChats: z.number().int().nonnegative(),
});
export type PersonalAgent = z.infer<typeof PersonalAgent>;

/** `GET /api/v1/agents/personal`: the viewer's personal agents, the organization's cap and whether one more fits. */
export const PersonalAgentsResponse = z.object({
  bots: z.array(PersonalAgent),
  max: z.number().int().nonnegative(),
  canCreate: z.boolean(),
});
export type PersonalAgentsResponse = z.infer<typeof PersonalAgentsResponse>;

/**
 * `me.personalAgents` (R1): enough for the navigation entry without a flash (visible when `max > 0 || count > 0`) and
 * its unread badge.
 */
export const PersonalAgentsSummary = z.object({
  count: z.number().int().nonnegative(),
  max: z.number().int().nonnegative(),
  canCreate: z.boolean(),
  unreadChats: z.number().int().nonnegative(),
});
export type PersonalAgentsSummary = z.infer<typeof PersonalAgentsSummary>;

// ---------------------------------------------------------------- origins (R8, D-07)

/**
 * `GET /api/v1/origins?ids=`: message ids whose origin names the client needs (a live message carries only the kind and
 * ids). Repeated `ids` or one comma-separated value; duplicates collapse; 1 … 50.
 */
export const OriginsQuery = z.object({
  ids: z
    .preprocess(
      (v) => (typeof v === "string" ? (v.trim() === "" ? [] : v.split(",").map((s) => s.trim())) : v),
      z.array(Id).min(1),
    )
    .transform((ids) => [...new Set(ids)])
    .pipe(z.array(Id).min(1).max(ORIGINS_LOOKUP_MAX)),
});
export type OriginsQuery = z.infer<typeof OriginsQuery>;

/**
 * The origin name per message id, decided for the viewer by the resolver: `name` only when the viewer reads the source
 * (the automation, task or session); null otherwise, so the chip shows the kind only (D-07). 07.23-33: plus how an
 * automation ran (`trigger`, kind-level like on REST), which a live frame does not carry, so a live chip says "From
 * scheduled task" rather than "From automation".
 */
export const OriginsResponse = z.object({
  origins: z.record(Id, z.object({ name: z.string().nullable(), trigger: MessageOrigin.shape.trigger })),
});
export type OriginsResponse = z.infer<typeof OriginsResponse>;

// ---------------------------------------------------------------- stop (D-09)

/**
 * `POST /api/v1/agent-turns/:eventId/stop`. `alreadyStopped` when someone stopped it first; a turn that already
 * finished is a 409 `turn_done`, not this response.
 */
export const AgentTurnStopResponse = z.object({ stopped: z.literal(true), alreadyStopped: z.boolean() });
export type AgentTurnStopResponse = z.infer<typeof AgentTurnStopResponse>;

// ---------------------------------------------------------------- ocw_chat_open (D-03, D-12, D-14)

/**
 * `POST /agent-channel/v1/chats/open` (`ocw_chat_open`), personal agents only: opens a new chat with the owner and posts
 * the agent's first message there. It starts no turn in the new chat (D-12): the owner's reply continues the work.
 * Allowed only on a turn run for the owner; one audited decision; at most `AGENT_CHAT_OPEN_DAILY_CAP` a day per agent;
 * idempotent per turn and `key` (the same call answers the same chat with `created: false`). The target is never named:
 * the owner comes from the turn. A tainted turn's taint carries into the new chat (D-14).
 */
export const AgentChannelChatOpen = z.strictObject({
  eventId: Id,
  agentId: Id,
  /** The bot's own key for this chat within the turn (idempotency). */
  key: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, "1-64 letters, digits, - or _"),
  title: ChatTitle,
  emoji: AgentChatEmojiKey.optional(),
  /** The first message (the same limit as any agent message). */
  message: MessageBody,
});
export type AgentChannelChatOpen = z.infer<typeof AgentChannelChatOpen>;

export const ChatOpenRefusal = z.enum([
  "not_personal",
  "not_owner_turn",
  "not_in_turn",
  "cap_reached",
  "agent_off",
]);
export type ChatOpenRefusal = z.infer<typeof ChatOpenRefusal>;

/** The one fixed sentence per refusal the model reads (never the API's own text): no placeholders, no ids. */
export const CHAT_OPEN_SENTENCES: Readonly<Record<ChatOpenRefusal, string>> = {
  not_personal: "Only a personal agent can open a new chat. Reply in this conversation instead.",
  not_owner_turn:
    "You can open a new chat only while working for your owner. Reply in this conversation instead.",
  not_in_turn: "Opening a chat is not available on this turn.",
  cap_reached: `You already opened ${AGENT_CHAT_OPEN_DAILY_CAP} chats today. Continue in this chat instead.`,
  agent_off: "This agent is turned off, so it can't open a new chat now.",
};

export const AgentChannelChatOpenResponse = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), conversationId: Id, created: z.boolean() }),
  z.object({ ok: z.literal(false), code: ChatOpenRefusal, sentence: z.string().max(300) }),
]);
export type AgentChannelChatOpenResponse = z.infer<typeof AgentChannelChatOpenResponse>;

// ---------------------------------------------------------------- realtime (D-05, Pitfall 10)

/**
 * Durable `agent_chat.updated` on `user:<owner>`: a chat of the agent changed (created, renamed, emoji, pin, archive,
 * read state, running). Ids only: the client refetches the list and `me.personalAgents`.
 */
export const AgentChatUpdatedEvent = z.object({ conversationId: Id, agentId: Id });
export type AgentChatUpdatedEvent = z.infer<typeof AgentChatUpdatedEvent>;
