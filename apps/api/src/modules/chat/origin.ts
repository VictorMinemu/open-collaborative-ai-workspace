import {
  type Message,
  type MessageOrigin,
  OriginsQuery,
  OriginsResponse,
  type TurnOriginKind,
} from "@ocw/contracts";
import { botTasks, messages, type Tx } from "@ocw/db";
import { and, inArray, isNull } from "drizzle-orm";
import { markDecided } from "../../authz";
import { type App, authOf, type Core, tenant } from "../../core";
import type { OriginNameResolver, OriginNameResult, OriginRef } from "../../lib/origin-names";
import { type ConversationAccess, createConversationAccess } from "./access";
import { READABLE_KINDS } from "./readable-kinds";

/**
 * Origin chip names per viewer (07.23 D-07, R8; AGS-06). A bot message's `origin { kind, refId }` is viewer-agnostic
 * (07.23-16, on REST and realtime); its `name` is not. `withOrigin` adds it to REST snapshots only, asking the module
 * that owns each source through `core.originNames` (chat imports neither automation nor work-session): the name when
 * this viewer reads the source, else null (the chip shows its kind only). Names never ride a realtime frame
 * (Pitfall 10): `message.created` / `message.updated` are built without this.
 */

/**
 * Kinds whose source has a name the owning module may show a reader. 07.26 (D-37, UI-SPEC R3): `import` is named by the
 * assistant-import module (the source's label, "ChatGPT", for the import's owner only).
 */
const NAMED_KINDS: ReadonlySet<TurnOriginKind> = new Set([
  "automation",
  "automation_item",
  "task",
  "work_session",
  "import",
]);
/**
 * Kinds whose chip is fixed text ("Asked by another agent"): resolved, never named. 07.26 (D-37): `onboarding` chips
 * are fixed text too ("Interview"); no resolver is ever asked for them.
 */
const UNNAMED_KINDS: ReadonlySet<TurnOriginKind> = new Set([
  "consult",
  "chat_open",
  "onboarding",
  "workspace_mcp",
  // ADR-0151: a colleague's request and its answer; the message itself says whose.
  "person_request",
  "pulse",
]);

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

/** An origin that gets a per-viewer `name` (person-started origins get none). */
const namedOrigin = (o: Pick<MessageOrigin, "kind"> | null | undefined): boolean =>
  !!o && (NAMED_KINDS.has(o.kind) || UNNAMED_KINDS.has(o.kind));

/** A message whose origin gets a per-viewer `name` (person-started origins and tombstones get none). */
const resolvable = (m: Message): boolean => !m.deletedAt && namedOrigin(m.origin);

/**
 * The per-viewer result for each origin: one batched resolver call per source kind through `core.originNames`; a kind
 * with no source name (consult), a missing ref or an unanswered id resolves to `name: null`.
 */
async function resolveOrigins(
  tx: Tx,
  core: Core,
  viewerId: string,
  origins: ReadonlyArray<Pick<MessageOrigin, "kind" | "refId">>,
): Promise<(o: Pick<MessageOrigin, "kind" | "refId">) => OriginNameResult> {
  const refs: OriginRef[] = [];
  for (const o of origins) {
    if (o.refId && NAMED_KINDS.has(o.kind)) refs.push({ kind: o.kind, refId: o.refId });
  }
  const found: Map<TurnOriginKind, Map<string, OriginNameResult>> = refs.length > 0 && core.originNames
    ? await core.originNames.resolve(tx, viewerId, refs)
    : new Map();
  return (o) => {
    const r = o.refId ? found.get(o.kind)?.get(o.refId) : undefined;
    return { name: r?.name ?? null, ...(r?.trigger ? { trigger: r.trigger } : {}) };
  };
}

/**
 * Adds `origin.name` (and an automation's `trigger`) to the messages of `list` whose origin names a source, for
 * `viewerId`: one batched resolver call per source kind. Messages without such an origin are returned as they are.
 */
export async function withOrigin(tx: Tx, core: Core, viewerId: string, list: Message[]): Promise<Message[]> {
  const targets = list.filter(resolvable);
  if (targets.length === 0) return list;
  const named = await resolveOrigins(
    tx,
    core,
    viewerId,
    targets.flatMap((m) => (m.origin ? [m.origin] : [])),
  );
  return list.map((m) => {
    if (!resolvable(m) || !m.origin) return m;
    const r = named(m.origin);
    return {
      ...m,
      origin: { ...m.origin, ...(r.trigger ? { trigger: r.trigger } : {}), name: r.name },
    };
  });
}

/**
 * `GET /api/v1/origins?ids=` (R8, UI-SPEC § 5.6 "Realtime"): a message that arrived live carries only `{ kind, refId }`;
 * the client asks for the names (and an automation's trigger) of up to 50 of them at once. Only messages the viewer reads (the readable set, every
 * readable kind, agent chats included; RLS scopes the lookup to the tenant) with a non-person origin are answered, each
 * named by the same per-source decision as the REST reads; the rest (unknown, unreadable, people's, tombstones) are
 * omitted, so the answer never confirms a message the viewer cannot read.
 */
export function registerOriginRoutes(app: App, deps: { core: Core; access: ConversationAccess }): void {
  const { core, access } = deps;
  app.get(
    "/origins",
    {
      config: { authz: "user" },
      preHandler: core.identity.requireUser,
      schema: { tags: ["chat"], querystring: OriginsQuery, response: { 200: OriginsResponse } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return core.db.withTenant(tenant(req), async (tx) => {
        const me = authOf(req).userId;
        const rows = await tx
          .select({
            id: messages.id,
            conversationId: messages.conversationId,
            originKind: messages.originKind,
            originRef: messages.originRef,
          })
          .from(messages)
          .where(and(inArray(messages.id, req.query.ids), isNull(messages.deletedAt)));
        const withOriginRows = rows.flatMap((r) =>
          r.originKind && namedOrigin({ kind: r.originKind })
            ? [
                {
                  id: r.id,
                  conversationId: r.conversationId,
                  origin: { kind: r.originKind, refId: r.originRef },
                },
              ]
            : [],
        );
        // One readable decision per conversation (P-03: the resolver decides; hidden = missing).
        const readable = new Map<string, boolean>();
        for (const r of withOriginRows) {
          if (!readable.has(r.conversationId)) {
            readable.set(
              r.conversationId,
              await access.isReadable(tx, me, r.conversationId, { kinds: READABLE_KINDS }),
            );
          }
        }
        markDecided(req);
        const visible = withOriginRows.filter((r) => readable.get(r.conversationId));
        const named = await resolveOrigins(
          tx,
          core,
          me,
          visible.map((r) => r.origin),
        );
        const out: OriginsResponse["origins"] = {};
        // 07.23-33: with an automation's kind-level trigger (as on REST), which a live frame does not carry.
        for (const r of visible) {
          const { name, trigger } = named(r.origin);
          out[r.id] = { name, ...(trigger ? { trigger } : {}) };
        }
        return { origins: out };
      });
    },
  );
}
