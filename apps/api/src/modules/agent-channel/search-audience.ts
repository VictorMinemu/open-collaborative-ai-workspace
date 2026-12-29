import { BUILTIN_TOOLS, FILE_SHARE_LIMITS, type MemoryToolScope, type SharedFile } from "@ocw/contracts";
import { memoryFiles, type Tx, tenantOf } from "@ocw/db";
import { and, isNull, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { agentFactsOf, BOT_TURN_KINDS, createConversationAccess, loadDirectory } from "../chat";
import type { MemoryService } from "../memory";
import { agentResource, createPermissionService } from "../organization";
import { projectReadable, type ReadableSet, readableSet, readableShared, type SearchHit } from "../search";
import type { AgentTurnRow } from "./claim";
import { conversationAudience, isOneHumanDm } from "./memory-files";

type Turn = Pick<AgentTurnRow, "conversationId" | "userId" | "agentId" | "originKind" | "originRef">;
const ids = (values: readonly string[]) => sql`${`{${values.join(",")}}`}::uuid[]`;

type Readers = { userIds: string[]; unbounded: boolean };
/**
 * ADR-0151: who a turn's findings may reach. The answer of a run about a colleague's request goes to that colleague, so
 * it finds only what both people can read, whatever chat it runs in. An unknown colleague is an open audience.
 */
async function answerAudience(tx: Tx, core: Core, turn: Turn): Promise<Readers | null> {
  if (turn.originKind !== "person_request") return null;
  const sender = turn.originRef ? await core.personRequests?.sender(tx, turn.originRef) : null;
  return sender
    ? { userIds: [turn.userId, sender], unbounded: false }
    : { userIds: [turn.userId], unbounded: true };
}
/** Search is the sole bot tool allowed to receive the approved Saved projection.
 * Keep attachments (including a saved upload) on their original thread and memory
 * on its own scope and folder path. A user's Editor role never authorizes a bot. */
async function sharedForSearch(
  tx: Tx,
  core: Core,
  turn: Turn,
  audience: Readers,
  just?: readonly SharedFile[],
) {
  const { organizationId, userId } = tenantOf(tx);
  const { agentId } = turn;
  const resolve = core.fileRefs?.resolveSharedItem;
  const readers = new Set(audience.userIds);
  if (
    !resolve ||
    !userId ||
    turn.userId !== userId ||
    audience.unbounded ||
    !readers.has(userId) ||
    readers.size > FILE_SHARE_LIMITS.people ||
    just?.length === 0
  )
    return [];
  const bot = (await loadDirectory(tx)).agents.get(agentId);
  if (bot?.status !== "ready") return [];
  const perms = createPermissionService(core);
  for (const id of readers) {
    const resource = agentResource(agentFactsOf(bot), id);
    if (
      !(await perms.decide(tx, { kind: "user", userId: id }, "bot.read", resource)).allowed ||
      !(
        await perms.decide(tx, { kind: "agent", agentId, onBehalfOfUserId: id }, "bot.tool.use", {
          ...resource,
          tool: BUILTIN_TOOLS.search,
        })
      ).allowed
    )
      return [];
  }
  const approved: SharedFile[] = [];
  const candidates = just ?? (await readableShared(tx, core, userId, { authoredOnly: true }));
  files: for (const file of candidates) {
    for (const id of readers) {
      const item = await resolve({ organizationId, userId: id }, file.ref, id === userId ? tx : undefined);
      if (item?.root !== "saved") continue files;
    }
    approved.push(file);
  }
  return approved;
}
export async function checkSharedResults(
  tx: Tx,
  core: Core,
  turn: Turn,
  readable: ReadableSet,
  hits: SearchHit[],
) {
  const returned = new Set(hits.flatMap((h) => (h.details.sharedRef ? [h.details.sharedRef.itemId] : [])));
  if (!returned.size) return hits;
  const allowed = await sharedForSearch(
    tx,
    core,
    turn,
    (await answerAudience(tx, core, turn)) ?? (await conversationAudience(tx, turn)),
    (readable.sharedFiles ?? []).filter((f) => returned.has(f.ref.itemId)),
  );
  const ids = new Set(allowed.map((f) => f.ref.itemId));
  return hits.filter((hit) => !hit.details.sharedRef || ids.has(hit.id));
}

/** Produce two disjoint sets before any ranking. Only a count may be taken over the audience difference. */
export async function audienceFilter(
  tx: Tx,
  core: Core,
  memory: MemoryService,
  turn: Turn,
  options: { includeShared?: boolean; includeMemory: boolean; scopes?: readonly MemoryToolScope[] },
): Promise<{ readable: ReadableSet; hidden: ReadableSet }> {
  const { userId, agentId } = turn;
  const includeMemory = options.includeMemory && turn.originKind !== "person_request";
  const own = await readableSet(tx, core, { userId, memory, includeMemory });
  const colleague = await answerAudience(tx, core, turn);
  const solo = !colleague && (await isOneHumanDm(tx, turn.conversationId, userId));
  const audience =
    colleague ?? (solo ? { userIds: [userId], unbounded: false } : await conversationAudience(tx, turn));
  let conversationIds = own.conversationIds;
  if (audience.unbounded || !audience.userIds.length) {
    // For an open audience, reading the answer proves access only to that very conversation.
    conversationIds = conversationIds.filter((id) => id === turn.conversationId);
  } else {
    const access = createConversationAccess(core);
    for (const reader of new Set(audience.userIds)) {
      if (reader === userId) continue;
      const allowed = new Set(
        await access.readableIds(tx, reader, { includeArchived: true, kinds: BOT_TURN_KINDS }),
      );
      conversationIds = conversationIds.filter((id) => allowed.has(id));
    }
  }
  const allowed = new Set(conversationIds);
  const excluded = own.conversationIds.filter((id) => !allowed.has(id));
  const permitted: string[] = [];
  const withheld: string[] = [];
  const resolve = (scope: string) =>
    memory.resolveToolScope(tx, { agentId, onBehalfOfUserId: userId, scope });
  const requested = new Set<string>();
  if (options.scopes) {
    for (const token of new Set(options.scopes)) {
      const scope = await resolve(token);
      if (scope?.id) requested.add(scope.id);
    }
  }
  if (own.memoryFileIds.length) {
    const files = await tx
      .select({ id: memoryFiles.id, scopeId: memoryFiles.scopeId, path: memoryFiles.path })
      .from(memoryFiles)
      .where(and(sql`${memoryFiles.id}=any(${ids(own.memoryFileIds)})`, isNull(memoryFiles.deletedAt)));
    const scopes = new Map<string, Awaited<ReturnType<typeof resolve>>>();
    for (const file of files) {
      if (options.scopes && !requested.has(file.scopeId)) continue;
      if (!scopes.has(file.scopeId)) scopes.set(file.scopeId, await resolve(file.scopeId));
      const scope = scopes.get(file.scopeId);
      if (!scope) continue;
      const verdict = await memory.decideAgentRead(tx, {
        agentId,
        onBehalfOfUserId: userId,
        audience,
        scope,
        path: file.path,
      });
      // A resource the bot cannot read even for its asker is absent from both sets.
      if (!verdict.allowed && verdict.reason === "denied") continue;
      if (verdict.allowed && (solo || !scope.personalLike)) permitted.push(file.id);
      else withheld.push(file.id);
    }
  }
  return {
    readable: {
      ...own,
      conversationIds,
      memoryFileIds: permitted,
      ownerUserId: solo ? userId : null,
      ...(options.includeShared ? projectReadable(await sharedForSearch(tx, core, turn, audience)) : {}),
    },
    // Not even how much was left out: that number would reach the colleague in the answer.
    hidden: colleague
      ? { ...own, conversationIds: [], memoryFileIds: [], ownerUserId: null }
      : { ...own, conversationIds: excluded, memoryFileIds: withheld, ownerUserId: solo ? null : userId },
  };
}

/** Match direct reads. Only the snippets actually returned affect this turn or a continuing return turn. */
export async function hitTaints(
  tx: Tx,
  hits: readonly Pick<SearchHit, "id" | "kind" | "details">[],
): Promise<boolean> {
  if (hits.some((h) => h.kind === "file" || h.details.outsideContent)) return true;
  // A turn that produced one of the selected replies can also become tainted after the read.
  const memories = hits.filter((h) => h.kind === "memory").map((h) => h.id);
  const messages = hits.filter((h) => h.kind === "message").map((h) => h.id);
  if (!memories.length && !messages.length) return false;
  const rows = await tx.execute(sql`
    select 1 from app.memory_files f
    where f.id=any(${ids(memories)}) and f.outside_content
    union all
    select 1 from app.messages m left join app.agent_turns t
      on t.organization_id=m.organization_id and t.event_id=m.turn_event_id
    where m.id=any(${ids(messages)}) and (m.origin_kind in ('automation_item','import') or t.tainted
      or app.transfer_untrusted(m.conversation_id,coalesce(m.thread_id,m.id)))
    limit 1`);
  return rows.rows.length > 0;
}
