import {
  type AgentChannelRecall,
  type AgentChannelRecallResponse,
  PRIVATE_BOT_CHAT_KINDS,
  type RecallConversation,
} from "@ocw/contracts";
import { agents, conversationMembers, conversations, type Tx } from "@ocw/db";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { loadDirectory } from "../chat";
import { conversationRefs, conversationSnippets, type ReadableSet } from "../search";
import type { AgentTurnRow } from "./claim";
import { searchBlock } from "./search-block";

/** A private bot chat requires the actual pair. Team recall defaults only to the channels the bot still belongs to. */
async function ownConversations(tx: Tx, agentId: string, candidates: readonly string[]) {
  if (!candidates.length) return new Set<string>();
  const rows = await tx
    .select({ id: conversations.id })
    .from(conversations)
    .innerJoin(
      conversationMembers,
      and(
        eq(conversationMembers.conversationId, conversations.id),
        eq(conversationMembers.memberKind, "agent"),
        eq(conversationMembers.memberId, agentId),
      ),
    )
    .innerJoin(agents, eq(agents.id, conversationMembers.memberId))
    .where(
      and(
        sql`${conversations.id}=any(${`{${candidates.join(",")}}`}::uuid[])`,
        or(
          and(eq(agents.scope, "personal"), inArray(conversations.kind, [...PRIVATE_BOT_CHAT_KINDS])),
          and(eq(agents.scope, "team"), eq(conversations.kind, "channel")),
        ),
      ),
    );
  return new Set(rows.map((r) => r.id));
}

export async function recallConversations(
  tx: Tx,
  turn: AgentTurnRow,
  body: AgentChannelRecall,
  audience: { readable: ReadableSet; hidden: ReadableSet },
) {
  let readable = audience.readable.conversationIds;
  let withheld = audience.hidden.conversationIds;
  if (body.scope === "this_agent") {
    const allowed = await ownConversations(tx, turn.agentId, [...readable, ...withheld]);
    readable = readable.filter((id) => allowed.has(id));
    withheld = withheld.filter((id) => allowed.has(id));
  }
  const { hidden, hits } = await conversationSnippets(tx, body, readable, withheld);
  const refs = await conversationRefs(
    tx,
    hits.map((h) => h.conversationId),
    turn.userId,
    await loadDirectory(tx),
  );
  const byId = new Map<string, RecallConversation>();
  const shown = hits.filter((h) => refs.has(h.conversationId));
  for (const hit of shown) {
    const id = hit.conversationId;
    const entry = byId.get(id) ?? {
      conversationId: id,
      title: refs.get(id)!.label.slice(0, 512),
      at: hit.at,
      snippets: [] as string[],
    };
    entry.snippets.push(hit.snippet);
    byId.set(id, entry);
  }
  const conversations = [...byId.values()];
  const block = searchBlock(conversations, hidden);
  const answer: AgentChannelRecallResponse = { conversations, hidden, block };
  return { answer, hits: shown, hidden, count: conversations.length };
}
