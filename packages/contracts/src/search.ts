import { z } from "zod";
import { MemoryToolScope } from "./agent-channel";
import { AgentChatSummary } from "./agent-chats";
import { AiChatSummary } from "./ai-chat";
import { ConversationKind, ConversationRef, MessageAuthor, Visibility } from "./chat";
import { Id, IsoDateTime, MemberKind } from "./common";
import { SharedFileRef } from "./file-sharing";
import { FileRef } from "./files";
import { MemoryPath } from "./memory";

/**
 * Full-text search (CHAT-11, D-04): PostgreSQL tsvector over messages and trigram matching for people and
 * channels, always restricted to the conversations the resolver lets the caller read (P-03).
 */

/**
 * Snippet highlight markers: private-use code points U+E000 / U+E001 (never valid user text in practice). The
 * API returns plain text with these around matches; clients render marked runs as `<mark>`, never as HTML.
 */
export const SNIPPET_MARK_START = "";
export const SNIPPET_MARK_END = "";

/** Splits a snippet into plain and marked runs (unbalanced markers are dropped). */
export function splitSnippet(s: string): Array<{ text: string; mark: boolean }> {
  const out: Array<{ text: string; mark: boolean }> = [];
  let mark = false;
  let buf = "";
  const flush = () => {
    if (buf) out.push({ text: buf, mark });
    buf = "";
  };
  for (const ch of s) {
    if (ch === SNIPPET_MARK_START) {
      flush();
      mark = true;
    } else if (ch === SNIPPET_MARK_END) {
      flush();
      mark = false;
    } else buf += ch;
  }
  flush();
  return out;
}

export const SearchQuery = z.object({
  q: z.string().trim().min(1).max(200),
  /** Only this conversation. */
  in: Id.optional(),
  /** Only messages by this user or bot. */
  from: Id.optional(),
  after: z.iso.date().optional(),
  before: z.iso.date().optional(),
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
export type SearchQuery = z.infer<typeof SearchQuery>;

export const SearchMessageHit = z.object({
  messageId: Id,
  conversation: ConversationRef,
  threadRootId: Id.nullable(),
  seq: z.number().int().nonnegative(),
  author: MessageAuthor,
  createdAt: IsoDateTime,
  /** Plain text with SNIPPET_MARK_START / SNIPPET_MARK_END around matches. */
  snippet: z.string().max(400),
});
export type SearchMessageHit = z.infer<typeof SearchMessageHit>;

export const SearchMessagesResult = z.object({
  hits: z.array(SearchMessageHit),
  nextCursor: z.string().nullable(),
  meaning: z.boolean().optional(),
});
export type SearchMessagesResult = z.infer<typeof SearchMessagesResult>;

export const SearchPerson = z.object({
  kind: MemberKind,
  id: Id,
  displayName: z.string(),
  handle: z.string(),
  avatarUrl: z.string().nullable(),
  subtitle: z.string().nullable(),
});
export type SearchPerson = z.infer<typeof SearchPerson>;

export const SearchChannel = z.object({
  id: Id,
  name: z.string(),
  topic: z.string().nullable(),
  visibility: Visibility,
  isMember: z.boolean(),
  archived: z.boolean(),
  memberCount: z.number().int().nonnegative(),
});
export type SearchChannel = z.infer<typeof SearchChannel>;

/** One agent chat in the ⌘K overview: the chat and the name of its agent (the caller's personal agent). */
export const SearchAgentChat = z.object({ chat: AgentChatSummary, agentName: z.string() });
export type SearchAgentChat = z.infer<typeof SearchAgentChat>;

export const INTERNAL_SEARCH_LIMITS = {
  perSection: 5,
  pageSize: 20,
  bestMatches: 3,
  botLimit: 10,
  searchCallsPerTurn: 10,
  recallSnippets: 3,
  textCandidates: 50,
  meaningCandidates: 50,
  rerankTop: 30,
  rrfK: 60,
  chunkChars: 2048,
  documentBodyChars: 64_000,
  indexFileMaxBytes: 5 * 1024 * 1024,
} as const;

export const SEARCH_DOCUMENT_KINDS = ["attachment", "saved_file", "card"] as const;
export const SEARCH_CHUNK_KINDS = ["message", "document", "memory_file"] as const;
const snippet = SearchMessageHit.shape.snippet;
const label = z.string().max(1024);
export const CardHit = z.object({
  id: Id,
  rootId: Id,
  boardId: Id,
  boardName: label,
  column: label.optional(),
  title: label,
  snippet,
  createdAt: IsoDateTime,
});
export type CardHit = z.infer<typeof CardHit>;
export const FileHit = z.object({
  id: Id,
  source: z.enum(["attachment", "saved"]),
  name: label,
  type: label,
  conversation: z.object({ id: Id, kind: ConversationKind, label }).optional(),
  messageId: Id.optional(),
  threadRootId: Id.optional(),
  agentId: Id.optional(),
  ref: FileRef.optional(),
  snippet: snippet.optional(),
  createdAt: IsoDateTime,
});
export type FileHit = z.infer<typeof FileHit>;
export const SharedSearchHit = z.strictObject({
  ref: SharedFileRef,
  name: label,
  type: label,
  snippet: snippet.optional(),
  updatedAt: IsoDateTime,
});
export type SharedSearchHit = z.infer<typeof SharedSearchHit>;
export const MemoryHit = z.object({
  scopeId: Id,
  scopeLabel: label,
  path: MemoryPath,
  snippet: snippet.optional(),
  updatedAt: IsoDateTime,
});
export type MemoryHit = z.infer<typeof MemoryHit>;
export const AiChatHit = AiChatSummary;
export type AiChatHit = z.infer<typeof AiChatHit>;
export const BestMatch = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("message"), hit: SearchMessageHit }),
  z.object({ kind: z.literal("file"), hit: FileHit }),
  z.object({ kind: z.literal("shared"), hit: SharedSearchHit }),
  z.object({ kind: z.literal("card"), hit: CardHit }),
  z.object({ kind: z.literal("memory"), hit: MemoryHit }),
]);
export type BestMatch = z.infer<typeof BestMatch>;

export const SearchOverview = z.object({
  sharedFiles: z.array(SharedSearchHit).max(INTERNAL_SEARCH_LIMITS.perSection).optional(),
  cards: z.array(CardHit).max(INTERNAL_SEARCH_LIMITS.perSection).optional(),
  files: z.array(FileHit).max(INTERNAL_SEARCH_LIMITS.perSection).optional(),
  memory: z.array(MemoryHit).max(INTERNAL_SEARCH_LIMITS.perSection).optional(),
  bestMatches: z.array(BestMatch).max(INTERNAL_SEARCH_LIMITS.bestMatches).optional(),
  meaning: z.boolean().optional(),
  messages: z.array(SearchMessageHit).max(8),
  people: z.array(SearchPerson).max(8),
  channels: z.array(SearchChannel).max(8),
  /** The caller's own AI chats whose title matches (05-10, AICHAT-04): owner only, archived ones flagged. */
  aiChats: z.array(AiChatSummary).max(8).optional(),
  /**
   * 07.23 (D-05, R15): the caller's own agent chats whose title matches, with the agent's name (owner only, archived
   * ones flagged). Absent from older servers.
   */
  agentChats: z.array(SearchAgentChat).max(8).optional(),
});
export type SearchOverview = z.infer<typeof SearchOverview>;

/** `?q=` of the overview, people and channels routes. */
export const SearchTextQuery = z.object({ q: SearchQuery.shape.q });
export type SearchTextQuery = z.infer<typeof SearchTextQuery>;

const optionalPage = { nextCursor: z.string().nullable().optional(), meaning: z.boolean().optional() };
export const SearchPeopleResult = z.object({ people: z.array(SearchPerson), ...optionalPage });
export type SearchPeopleResult = z.infer<typeof SearchPeopleResult>;

export const SearchChannelsResult = z.object({ channels: z.array(SearchChannel), ...optionalPage });
export type SearchChannelsResult = z.infer<typeof SearchChannelsResult>;

function ordered(start?: string, end?: string): boolean {
  return !start || !end || start <= end;
}
export const SearchKindQuery = SearchQuery.refine((q) => ordered(q.after, q.before), {
  message: "Invalid date range.",
});
export type SearchKindQuery = z.infer<typeof SearchKindQuery>;
export interface SearchKindResult<T> {
  hits: T[];
  nextCursor: string | null;
  meaning: boolean;
}
function pageOf<T extends z.ZodType>(hit: T) {
  return z.object({ hits: z.array(hit).max(50), nextCursor: z.string().nullable(), meaning: z.boolean() });
}
export const SearchCardsResult = pageOf(CardHit);
export type SearchCardsResult = z.infer<typeof SearchCardsResult>;
export const SearchFilesResult = pageOf(FileHit).extend({
  sharedFiles: z.array(SharedSearchHit).max(50).optional(),
});
export type SearchFilesResult = z.infer<typeof SearchFilesResult>;
export const SearchMemoryResult = pageOf(MemoryHit);
export type SearchMemoryResult = z.infer<typeof SearchMemoryResult>;
export const SearchAiChatsResult = pageOf(AiChatHit);
export type SearchAiChatsResult = z.infer<typeof SearchAiChatsResult>;

export const SEARCH_CORPORA = ["messages", "cards", "files", "memory"] as const;
export const SearchMeaningState = z.enum(["working", "not_set_up", "unreachable"]);
export type SearchMeaningState = z.infer<typeof SearchMeaningState>;
const count = z.number().int().nonnegative();
export const SearchSettingsView = z.object({
  meaning: z.object({
    state: SearchMeaningState,
    checkedAt: IsoDateTime.optional(),
    since: IsoDateTime.optional(),
    embeddingsModel: label.optional(),
    rerankerModel: label.optional(),
  }),
  corpora: z
    .array(
      z.object({
        id: z.enum(SEARCH_CORPORA),
        words: count,
        meaning: z.object({ indexed: count, total: count }).nullable(),
      }),
    )
    .max(SEARCH_CORPORA.length),
  backfill: z.object({ done: count, total: count, paused: z.boolean() }).nullable(),
  rateLimitPerMinute: count,
});
export type SearchSettingsView = z.infer<typeof SearchSettingsView>;
export const SearchReindexResponse = z.object({ started: z.literal(true) });
export type SearchReindexResponse = z.infer<typeof SearchReindexResponse>;

export const BOT_SEARCH_KINDS = ["message", "card", "file", "memory"] as const;
export type BotSearchKind = (typeof BOT_SEARCH_KINDS)[number];
const turn = { eventId: Id, agentId: Id };
const dates = { from: z.iso.date().optional(), to: z.iso.date().optional() };
const query = SearchQuery.shape.q;
const limit = count.min(1).max(INTERNAL_SEARCH_LIMITS.botLimit).default(INTERNAL_SEARCH_LIMITS.botLimit);
const block = z.string().max(40_000);
export const AgentChannelSearch = z
  .strictObject({
    ...turn,
    ...dates,
    query,
    kinds: z.array(z.enum(BOT_SEARCH_KINDS)).min(1).max(BOT_SEARCH_KINDS.length).optional(),
    limit,
  })
  .refine((q) => ordered(q.from, q.to), { message: "Invalid date range." });
export type AgentChannelSearch = z.infer<typeof AgentChannelSearch>;
export const BotSearchHit = z
  .object({
    kind: z.enum(BOT_SEARCH_KINDS),
    id: Id,
    title: label,
    snippet,
    where: label,
    at: IsoDateTime,
    sharedRef: SharedFileRef.optional(),
  })
  .refine((h) => !h.sharedRef || (h.kind === "file" && h.id === h.sharedRef.itemId));
export type BotSearchHit = z.infer<typeof BotSearchHit>;
export const AgentChannelSearchResponse = z.strictObject({
  block,
  hits: z.array(BotSearchHit).max(INTERNAL_SEARCH_LIMITS.botLimit),
  hidden: count,
});
export type AgentChannelSearchResponse = z.infer<typeof AgentChannelSearchResponse>;
export const AgentChannelRecall = z
  .strictObject({
    ...turn,
    ...dates,
    query: query.optional(),
    scope: z.enum(["this_agent", "all"]).default("this_agent"),
  })
  .refine((q) => !!(q.query || q.from || q.to) && ordered(q.from, q.to), {
    message: "Enter search words or a valid date range.",
  });
export type AgentChannelRecall = z.infer<typeof AgentChannelRecall>;
export const RecallConversation = z.object({
  conversationId: Id,
  title: label,
  at: IsoDateTime,
  snippets: z.array(snippet).max(INTERNAL_SEARCH_LIMITS.recallSnippets),
});
export type RecallConversation = z.infer<typeof RecallConversation>;
export const AgentChannelRecallResponse = z.strictObject({
  block,
  conversations: z.array(RecallConversation).max(INTERNAL_SEARCH_LIMITS.botLimit),
  hidden: count,
});
export type AgentChannelRecallResponse = z.infer<typeof AgentChannelRecallResponse>;
export const AgentChannelMemorySearch = z.strictObject({
  ...turn,
  query,
  scopes: z.array(MemoryToolScope).min(1).max(50).optional(),
  limit,
});
export type AgentChannelMemorySearch = z.infer<typeof AgentChannelMemorySearch>;
export const AgentChannelMemorySearchResponse = z.strictObject({
  block,
  hits: z
    .array(z.strictObject({ scope: Id, path: MemoryPath, snippet, updatedAt: IsoDateTime }))
    .max(INTERNAL_SEARCH_LIMITS.botLimit),
});
export type AgentChannelMemorySearchResponse = z.infer<typeof AgentChannelMemorySearchResponse>;
export function searchHiddenSentence(n: number): string {
  return n > 0 ? `${n} hidden because not everyone here can read them` : "";
}
export const SEARCH_REFUSAL_CODES = ["search_limit"] as const;
export const SEARCH_REFUSAL_SENTENCES = {
  search_limit: "The workspace search limit for this turn has been reached.",
} as const;
