import type { MemoryToolScope } from "@ocw/contracts";
import { memoryFiles, type Tx } from "@ocw/db";
import { and, isNull, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { BOT_TURN_KINDS, createConversationAccess } from "../chat";
import type { MemoryService } from "../memory";
import { type ReadableSet, readableSet, type SearchHit } from "../search";
import type { AgentTurnRow } from "./claim";
import { conversationAudience, isOneHumanDm } from "./memory-files";

type Turn = Pick<AgentTurnRow, "conversationId" | "userId" | "agentId">;
const ids = (values: readonly string[]) => sql`${`{${values.join(",")}}`}::uuid[]`;

/** Produce two disjoint sets before any ranking. Only a count may be taken over the audience difference. */
export async function audienceFilter(
  tx: Tx,
  core: Core,
  memory: MemoryService,
  turn: Turn,
  options: { includeMemory: boolean; scopes?: readonly MemoryToolScope[] },
): Promise<{ readable: ReadableSet; hidden: ReadableSet }> {
  const { userId, agentId } = turn;
  const own = await readableSet(tx, core, { userId, memory, includeMemory: options.includeMemory });
  const solo = await isOneHumanDm(tx, turn.conversationId, userId);
  const audience = solo ? { userIds: [userId], unbounded: false } : await conversationAudience(tx, turn);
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
    readable: { ...own, conversationIds, memoryFileIds: permitted, ownerUserId: solo ? userId : null },
    hidden: { ...own, conversationIds: excluded, memoryFileIds: withheld, ownerUserId: solo ? null : userId },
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
    where m.id=any(${ids(messages)}) and (m.origin_kind in ('automation_item','import') or t.tainted)
    limit 1`);
  return rows.rows.length > 0;
}
