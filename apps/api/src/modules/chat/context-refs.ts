import {
  type AboutContext,
  BOT_HISTORY_EXCLUDED_STATES,
  CONTEXT_CHANNEL_MESSAGES_MAX,
  CONTEXT_LABEL_MAX,
  CONTEXT_THREAD_REPLIES_MAX,
  CONTEXT_UNREADABLE_TEXT,
  type ContextRef,
  isDirectKind,
  isPrivateBotChat,
  type Message,
  type MessageContextRefView,
  redactSecrets,
  scrubHostPaths,
} from "@ocw/contracts";
import {
  agents,
  botChatQueue,
  conversationMembers,
  conversations,
  messages,
  messageContextRefs as refs,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, asc, desc, eq, inArray, isNull, lt, notExists } from "drizzle-orm";
import type { Core } from "../../core";
import { contextPage } from "../../lib/context-page";
import { badRequest, HttpError } from "../../lib/errors";
import { contextSessionNames } from "../work-session";
import { createConversationAccess } from "./access";
import { authorOf, loadDirectory } from "./directory";
import { dmAgentOf } from "./dm";
import type { ConversationRow, MessageRow } from "./service";

export type ContextRow = typeof refs.$inferSelect;
type Link = { label: string; href: string };
type Target = Pick<ContextRow, "kind" | "conversationId" | "rootMessageId" | "workSessionId">;
const sources = ["channel", "dm", "group"] as const;
const key = (r: Target) => `${r.kind}/${r.workSessionId ?? r.conversationId}/${r.rootMessageId ?? ""}`;
function targetOf(ref: ContextRef): Target {
  return {
    kind: ref.kind,
    conversationId: "conversationId" in ref ? ref.conversationId : null,
    rootMessageId: "rootMessageId" in ref ? ref.rootMessageId : null,
    workSessionId: "sessionId" in ref ? ref.sessionId : null,
  };
}
const labelOf = (text: string) =>
  scrubHostPaths(redactSecrets(text))
    .replace(/[\r\n\t]/gu, " ")
    .trim()
    .slice(0, CONTEXT_LABEL_MAX) || "Not available";
const missing = () => new HttpError(403, "context_unreadable", CONTEXT_UNREADABLE_TEXT);

/** Resolve an entire page at once. The caller's current membership and policy decide both the label and the link. */
async function resolveTargets(tx: Tx, core: Core, viewerId: string, targets: readonly Target[]) {
  const result = new Map<string, Link>();
  if (!targets.length) return result;
  const sessions = targets.flatMap((t) => (t.workSessionId ? [t.workSessionId] : []));
  if (sessions.length) {
    const labels = await contextSessionNames(tx, core, viewerId, [...new Set(sessions)]);
    for (const t of targets) {
      if (!t.workSessionId) continue;
      const name = labels.get(t.workSessionId)?.name;
      if (name) result.set(key(t), { label: labelOf(name), href: `/work-zone/${t.workSessionId}` });
    }
  }
  const ids = [...new Set(targets.flatMap((t) => (t.conversationId ? [t.conversationId] : [])))];
  if (!ids.length) return result;
  const access = createConversationAccess(core);
  const allowed =
    ids.length === 1 && ids[0]
      ? (await access.isReadable(tx, viewerId, ids[0], { kinds: sources }))
        ? ids
        : []
      : await access.readableIds(tx, viewerId, { kinds: sources, includeArchived: true });
  const visible = ids.filter((id) => allowed.includes(id));
  if (!visible.length) return result;
  const convs = await tx
    .select({ id: conversations.id, name: conversations.name, kind: conversations.kind })
    .from(conversations)
    .where(inArray(conversations.id, visible));
  const roots = targets.flatMap((t) => (t.rootMessageId ? [t.rootMessageId] : []));
  const rootRows = roots.length
    ? await tx
        .select({ id: messages.id, conversationId: messages.conversationId })
        .from(messages)
        .where(
          and(
            inArray(messages.id, roots),
            inArray(messages.conversationId, visible),
            isNull(messages.threadId),
            isNull(messages.deletedAt),
          ),
        )
    : [];
  const directs = convs.filter((c) => isDirectKind(c.kind)).map((c) => c.id);
  const members = directs.length
    ? await tx
        .select({
          id: conversationMembers.memberId,
          kind: conversationMembers.memberKind,
          conversationId: conversationMembers.conversationId,
        })
        .from(conversationMembers)
        .where(inArray(conversationMembers.conversationId, directs))
    : [];
  const directory = directs.length ? await loadDirectory(tx) : null;
  for (const t of targets) {
    const conv = convs.find((c) => c.id === t.conversationId);
    if (!conv) continue;
    if (t.rootMessageId && !rootRows.some((r) => r.id === t.rootMessageId && r.conversationId === conv.id))
      continue;
    const direct = isDirectKind(conv.kind);
    let label = `#${conv.name}`;
    if (direct && directory) {
      const people = members.filter((m) => m.conversationId === conv.id);
      const other = people.find((m) => m.id !== viewerId);
      label =
        other && people.length === 2
          ? `Chat with ${authorOf(directory, other.kind, other.id).displayName}`
          : `Chat with ${people.length} people`;
    }
    result.set(key(t), {
      label: labelOf(t.rootMessageId ? `Thread in ${label}` : label),
      href: `/chat/${direct ? "dm/" : ""}${conv.id}${t.rootMessageId ? `?thread=${t.rootMessageId}` : ""}`,
    });
  }
  return result;
}

export async function prepareContextRefs(
  tx: Tx,
  core: Core,
  conv: ConversationRow,
  authorId: string,
  requested: readonly ContextRef[],
) {
  if (!requested.length) return [];
  const bot = isPrivateBotChat(conv.kind) ? await dmAgentOf(tx, conv.id) : null;
  const [owned] = bot
    ? await tx
        .select({ id: agents.id })
        .from(agents)
        .where(
          and(
            eq(agents.id, bot),
            eq(agents.scope, "personal"),
            eq(agents.ownerUserId, authorId),
            isNull(agents.deletedAt),
          ),
        )
    : [];
  if (!owned)
    throw badRequest(
      "Attach context only in a private chat with your personal agent.",
      "context_refs_not_allowed",
    );
  const targets = requested.map(targetOf);
  const allowed = await resolveTargets(tx, core, authorId, targets);
  if (targets.some((t) => !allowed.has(key(t)))) throw missing();
  return targets;
}
export async function writeMessageContextRefs(
  tx: Tx,
  messageId: string,
  authorUserId: string,
  targets: Target[],
) {
  if (targets.length)
    await tx.insert(refs).values(
      targets.map((t, index) => ({
        ...t,
        organizationId: tenantOf(tx).organizationId,
        messageId,
        authorUserId,
        ordinal: index + 1,
      })),
    );
}
export function contextRefsFor(tx: Tx, messageId: string) {
  return tx.select().from(refs).where(eq(refs.messageId, messageId)).orderBy(asc(refs.ordinal));
}
export async function aboutContextFor(
  tx: Tx,
  core: Core,
  messageId: string,
  viewerId: string,
): Promise<AboutContext[]> {
  const rows = (await contextRefsFor(tx, messageId)).filter((r) => r.authorUserId === viewerId);
  const links = await resolveTargets(tx, core, viewerId, rows);
  return rows.map((r) => ({
    ordinal: r.ordinal,
    kind: r.kind,
    label: links.get(key(r))?.label ?? "Not available",
  }));
}
export async function withContextRefs(
  tx: Tx,
  core: Core,
  viewerId: string,
  list: Message[],
): Promise<Message[]> {
  if (!list.length) return list;
  const rows = await tx
    .select()
    .from(refs)
    .where(
      and(
        eq(refs.authorUserId, viewerId),
        inArray(
          refs.messageId,
          list.map((m) => m.id),
        ),
      ),
    )
    .orderBy(asc(refs.ordinal));
  const links = await resolveTargets(tx, core, viewerId, rows);
  const grouped = new Map<string, MessageContextRefView[]>();
  for (const r of rows) {
    const link = links.get(key(r));
    const items = grouped.get(r.messageId) ?? [];
    items.push({
      ordinal: r.ordinal,
      kind: r.kind,
      label: link?.label ?? null,
      href: link?.href ?? null,
      readable: !!link,
    });
    grouped.set(r.messageId, items);
  }
  return list.map((m) => {
    const contextRefs = grouped.get(m.id);
    return contextRefs && !m.deletedAt ? { ...m, contextRefs } : m;
  });
}

/** A thread repeats its root on each page. No replies in channel reads, tombstones or unsent drafts. */
export async function readChannelContext(
  tx: Tx,
  core: Core,
  viewerId: string,
  target: ContextRow,
  before?: number,
) {
  const { conversationId, rootMessageId } = target;
  if (!conversationId) return null;
  const link = (await resolveTargets(tx, core, viewerId, [target])).get(key(target));
  if (!link) return null;
  const allowed = and(
    eq(messages.conversationId, conversationId),
    isNull(messages.deletedAt),
    notExists(
      tx
        .select({ id: botChatQueue.id })
        .from(botChatQueue)
        .where(
          and(
            eq(botChatQueue.messageId, messages.id),
            inArray(botChatQueue.state, [...BOT_HISTORY_EXCLUDED_STATES]),
          ),
        ),
    ),
  );
  const [root] = rootMessageId
    ? await tx
        .select()
        .from(messages)
        .where(and(allowed, eq(messages.id, rootMessageId), isNull(messages.threadId)))
    : [];
  if (rootMessageId && !root) return null;
  const max = rootMessageId ? CONTEXT_THREAD_REPLIES_MAX : CONTEXT_CHANNEL_MESSAGES_MAX;
  const rows = await tx
    .select()
    .from(messages)
    .where(
      and(
        allowed,
        rootMessageId ? eq(messages.threadId, rootMessageId) : isNull(messages.threadId),
        before === undefined ? undefined : lt(messages.seq, before),
      ),
    )
    .orderBy(desc(messages.seq))
    .limit(max + 1);
  const dir = await loadDirectory(tx);
  const render = (row: MessageRow) => {
    const name =
      row.authorKind !== "system" && row.authorId
        ? authorOf(dir, row.authorKind, row.authorId).displayName
        : "System";
    return scrubHostPaths(redactSecrets(`${name} — ${row.body}`));
  };
  const page = contextPage(
    rows.map((row) => ({ seq: row.seq, text: render(row) })),
    max,
    root ? render(root) : undefined,
    !!root,
  );
  return { label: link.label, ...page };
}
