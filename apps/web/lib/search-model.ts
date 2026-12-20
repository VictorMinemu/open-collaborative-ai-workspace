import { type BestMatch, type ConversationKind, DIRECT_KINDS, type SearchOverview } from "@ocw/contracts";
import { filesPath } from "./file-refs";
import { memoryHref } from "./memory-tree";
import { permalinkPath } from "./permalink";
import type { SearchFilters } from "./search-queries";

export const SEARCH_KIND_ORDER = [
  "messages",
  "cards",
  "files",
  "memory",
  "people",
  "channels",
  "ai_chats",
] as const;
export type SearchKind = (typeof SEARCH_KIND_ORDER)[number];

export function kindFromParam(value: string | null | undefined): SearchKind {
  return SEARCH_KIND_ORDER.find((kind) => kind === value) ?? "messages";
}

export const kindWords = {
  messages: { label: "Messages", one: "message", many: "messages" },
  cards: { label: "Cards", one: "card", many: "cards" },
  files: { label: "Files", one: "file", many: "files" },
  memory: { label: "Memory", one: "memory file", many: "memory files" },
  people: { label: "People", one: "person", many: "people" },
  channels: { label: "Channels", one: "channel", many: "channels" },
  ai_chats: { label: "AI chats", one: "AI chat", many: "AI chats" },
} satisfies Record<SearchKind, { label: string; one: string; many: string }>;

export function filtersForKind(kind: SearchKind, filters: SearchFilters): SearchFilters {
  switch (kind) {
    case "people":
    case "channels":
      return { q: filters.q };
    case "memory":
    case "ai_chats": {
      const { in: _conversation, from: _author, ...dates } = filters;
      return dates;
    }
    default:
      return filters;
  }
}

export function messagePath(
  conversation: { id: string; kind: ConversationKind },
  messageId: string,
  thread?: string | null,
) {
  const { id, kind } = conversation;
  if (kind === "ai_chat") return `/chat/ai/${encodeURIComponent(id)}`;
  const target = kind === "channel" ? kind : DIRECT_KINDS.find((value) => value === kind);
  return target ? permalinkPath({ id, kind: target }, messageId, thread) : null;
}

/** Use only the destination attached to the hit. Never infer a conversation or a saved-file owner. */
export function hitPath({ kind, hit }: BestMatch): string | null {
  switch (kind) {
    case "message":
      return messagePath(hit.conversation, hit.messageId, hit.threadRootId);
    case "card":
      return permalinkPath({ kind: "channel", id: hit.boardId }, hit.rootId, hit.rootId);
    case "memory":
      return memoryHref(hit.scopeId, hit.path);
    case "shared":
      return `/agent/files/shared/${encodeURIComponent(hit.ref.itemId)}/${hit.ref.generation}/${hit.ref.version}`;
    case "file":
      if (hit.source === "saved")
        return hit.agentId && hit.ref?.root === "saved"
          ? filesPath(hit.agentId, "saved", hit.ref.savedFileId)
          : null;
      return hit.conversation && hit.messageId
        ? messagePath(hit.conversation, hit.messageId, hit.threadRootId)
        : null;
  }
}

export function kindCountText(kind: SearchKind, count: number, more = false): string {
  const { one, many } = kindWords[kind];
  return `${count.toLocaleString("en")}${more ? "+" : ""} ${count === 1 && !more ? one : many}`;
}

export function seeAllKind(data: SearchOverview | undefined): SearchKind {
  return (
    SEARCH_KIND_ORDER.find(
      (kind) =>
        data?.[kind === "ai_chats" ? "aiChats" : kind]?.length ||
        (kind === "files" && data?.sharedFiles?.length),
    ) ?? "messages"
  );
}
