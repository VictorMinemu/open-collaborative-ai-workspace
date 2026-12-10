import { Id } from "@ocw/contracts";

/**
 * Message permalinks (CHAT-13/14). Ids only, never names or slugs (P-06): a link survives renames and says
 * nothing about the conversation to someone who cannot open it.
 *   channel message → /chat/<convId>?m=<id>
 *   thread reply    → /chat/<convId>?thread=<rootId>&m=<id>
 *   DM / group DM   → /chat/dm/<convId>?m=<id>
 *   agent chat      → /agent/c/<convId>?m=<id> (07.23, D-01: the Agent section resolves the chat's agent)
 */
export function permalinkPath(
  conv: { id: string; kind: "channel" | "dm" | "group" | "agent_chat" },
  messageId: string,
  threadRootId?: string | null,
): string {
  const c = encodeURIComponent(conv.id);
  const m = encodeURIComponent(messageId);
  if (conv.kind === "agent_chat") return `/agent/c/${c}?m=${m}`;
  if (conv.kind !== "channel") return `/chat/dm/${c}?m=${m}`;
  if (threadRootId) return `/chat/${c}?thread=${encodeURIComponent(threadRootId)}&m=${m}`;
  return `/chat/${c}?m=${m}`;
}

/**
 * Where an old `/chat/dm/<id>` URL goes now that a personal agent lives in the Agent section (07.23, D-01,
 * UI-SPEC § 9.2), or null to stay on the DM view:
 *   a personal agent's DM                 → /agent/<botId>/c/<dmId>
 *   an agent chat (absent from `/dms`)    → /agent/c/<chatId>
 * Every query parameter (`?m=` above all) is kept. The path is built only from ids the API answered (the DM list, or
 * `GET /agent-chats/:id`), each encoded as one segment, so a crafted URL can never send anyone off-site
 * (T-07.23-25-01). Team bots, people and groups stay where they are.
 */
export function legacyDmRedirect(input: {
  dm: { id: string; counterpart: { kind: string; id?: string; scope?: string } } | undefined;
  agentChat: { id: string } | undefined;
  search: string;
}): string | null {
  const query = new URLSearchParams(input.search).toString();
  const suffix = query ? `?${query}` : "";
  const { dm, agentChat } = input;
  if (dm) {
    const c = dm.counterpart;
    if (c.kind !== "agent" || c.scope !== "personal" || !c.id) return null;
    return `/agent/${encodeURIComponent(c.id)}/c/${encodeURIComponent(dm.id)}${suffix}`;
  }
  return agentChat ? `/agent/c/${encodeURIComponent(agentChat.id)}${suffix}` : null;
}

/**
 * Reads `m` and `thread` from a chat URL. Values that are not ids are kept as given (the API answers 400/404 and
 * the view shows "This message isn't available"), so a mangled link never silently opens somewhere else.
 */
export function parsePermalink(search: Pick<URLSearchParams, "get">): {
  messageId: string | null;
  threadRootId: string | null;
} {
  const m = search.get("m")?.trim() || null;
  const thread = search.get("thread")?.trim() || null;
  return { messageId: m, threadRootId: thread };
}

/** True when `value` is a well-formed id (the only thing a permalink may carry). */
export const isPermalinkId = (value: string | null | undefined): value is string =>
  !!value && Id.safeParse(value).success;
