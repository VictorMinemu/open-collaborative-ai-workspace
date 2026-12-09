import type { Message, TurnOriginKind } from "@ocw/contracts";
import { botTasks, type Tx } from "@ocw/db";
import { inArray } from "drizzle-orm";
import type { Core } from "../../core";
import type { OriginNameResolver, OriginNameResult, OriginRef } from "../../lib/origin-names";
import { createConversationAccess } from "./access";
import { READABLE_KINDS } from "./readable-kinds";

/**
 * Origin chip names per viewer (07.23 D-07, R8; AGS-06). A bot message's `origin { kind, refId }` is viewer-agnostic
 * (07.23-16, on REST and realtime); its `name` is not. `withOrigin` adds it to REST snapshots only, asking the module
 * that owns each source through `core.originNames` (chat imports neither automation nor work-session): the name when
 * this viewer reads the source, else null (the chip shows its kind only). Names never ride a realtime frame
 * (Pitfall 10): `message.created` / `message.updated` are built without this.
 */

/** Kinds whose source has a name the owning module may show a reader. */
const NAMED_KINDS: ReadonlySet<TurnOriginKind> = new Set([
  "automation",
  "automation_item",
  "task",
  "work_session",
]);
/** Kinds whose chip is fixed text ("Asked by another agent"): resolved, never named. */
const UNNAMED_KINDS: ReadonlySet<TurnOriginKind> = new Set(["consult", "chat_open"]);

/**
 * Chat's own resolver, for `task` origins: a long task's goal when the viewer reads the task's conversation (the
 * readable set, every readable kind: channels, DMs, groups, AI chats, agent chats), else null. A task lives in its
 * conversation, so whoever reads that conversation may know what the task is for. One decision per conversation.
 */
export function taskOriginNames(core: Core): OriginNameResolver {
  const access = createConversationAccess(core);
  return async (tx, viewerUserId, refIds) => {
    const out = new Map<string, OriginNameResult>();
    const rows = await tx
      .select({ id: botTasks.id, conversationId: botTasks.conversationId, goal: botTasks.goal })
      .from(botTasks)
      .where(inArray(botTasks.id, refIds));
    const readable = new Map<string, boolean>();
    for (const r of rows) {
      let reads = readable.get(r.conversationId);
      if (reads === undefined) {
        reads = await access.isReadable(tx, viewerUserId, r.conversationId, { kinds: READABLE_KINDS });
        readable.set(r.conversationId, reads);
      }
      out.set(r.id, { name: reads ? r.goal : null });
    }
    return out;
  };
}

/** A message whose origin gets a per-viewer `name` (person-started origins and tombstones get none). */
const resolvable = (m: Message): boolean =>
  !m.deletedAt && !!m.origin && (NAMED_KINDS.has(m.origin.kind) || UNNAMED_KINDS.has(m.origin.kind));

/**
 * Adds `origin.name` (and an automation's `trigger`) to the messages of `list` whose origin names a source, for
 * `viewerId`: one batched resolver call per source kind. Messages without such an origin are returned as they are.
 */
export async function withOrigin(tx: Tx, core: Core, viewerId: string, list: Message[]): Promise<Message[]> {
  const targets = list.filter(resolvable);
  if (targets.length === 0) return list;
  const refs: OriginRef[] = [];
  for (const m of targets) {
    const o = m.origin;
    if (o?.refId && NAMED_KINDS.has(o.kind)) refs.push({ kind: o.kind, refId: o.refId });
  }
  const found: Map<TurnOriginKind, Map<string, OriginNameResult>> = refs.length > 0 && core.originNames
    ? await core.originNames.resolve(tx, viewerId, refs)
    : new Map();
  return list.map((m) => {
    if (!resolvable(m) || !m.origin) return m;
    const { kind, refId } = m.origin;
    const r = refId ? found.get(kind)?.get(refId) : undefined;
    return {
      ...m,
      origin: { ...m.origin, ...(r?.trigger ? { trigger: r.trigger } : {}), name: r?.name ?? null },
    };
  });
}
