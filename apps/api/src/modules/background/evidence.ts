import { CheckedReference, type EvidenceView, type FollowUpSource } from "@ocw/contracts";
import { type Tx, tenantOf } from "@ocw/db";
import { canonicalHash } from "../../lib/canonical-json";
import { conversationAudience, isOneHumanDm } from "../agent-channel";
import { type EvidenceReaders, evidenceConversation, evidenceMessages, followUpCard } from "../chat";
import { evidenceFile } from "../files";
import { checkedEvidence } from "../web-research";
import type { BackgroundDeps } from "./access";
import { resolveSource } from "./sources";

/** All scope fields come from the stored work or authenticated turn.
 * The user remains the transaction's active owner. */
export type EvidenceScope = {
  agentId: string;
  conversationId: string;
  eventId?: string;
  taskId?: string;
  allowed?: CheckedReference[];
  followUp?: { id: string; revision: number; source: FollowUpSource; since: string };
};
type MessageFacts = Awaited<ReturnType<typeof evidenceMessages>>;

async function verifyOne(
  tx: Tx,
  deps: BackgroundDeps,
  scope: EvidenceScope,
  readers: EvidenceReaders,
  messages: MessageFacts,
  ref: CheckedReference,
): Promise<EvidenceView | null> {
  const { core } = deps;
  const { userId } = tenantOf(tx);
  if (!userId) return null;
  const privateOwner =
    !readers.unbounded &&
    readers.userIds.length === 1 &&
    readers.userIds[0] === userId &&
    (ref.kind === "file" || Boolean(scope.followUp)) &&
    (await isOneHumanDm(tx, scope.conversationId, userId));
  if (scope.allowed && !scope.allowed.some((a) => canonicalHash(a) === canonicalHash(ref))) return null;
  if (scope.followUp) {
    const { id, revision, source, since } = scope.followUp;
    if (!privateOwner || source.kind !== ref.kind || ref.id !== (source.kind === "date" ? id : source.id))
      return null;
    const fact = await resolveSource(tx, deps, scope.agentId, source, {
      followUpId: id,
      revision,
      since,
      // A later verified arrival supersedes the earlier fact for closure.
      // Resolve the live cursor first, then compare the full reference.
      lock: true,
    });
    return fact?.reference && canonicalHash(fact.reference) === canonicalHash(ref)
      ? { label: fact.label, link: fact.link }
      : null;
  }
  switch (ref.kind) {
    case "message": {
      const message = messages.get(ref.id);
      if (message?.version !== ref.version) return null;
      return {
        label: "Conversation message",
        link: {
          kind: "message",
          conversationId: message.conversationId,
          messageId: ref.id,
          conversationKind: message.conversationKind,
          threadRootId: message.threadRootId,
        },
      };
    }
    case "board": {
      const card = await followUpCard(tx, core, ref.id, true);
      if (
        card?.version !== ref.version ||
        !(await evidenceConversation(tx, core, readers, card.conversationId))
      )
        return null;
      return {
        label: card.label,
        link: {
          kind: "message",
          conversationId: card.conversationId,
          messageId: card.id,
          conversationKind: "channel",
          threadRootId: null,
        },
      };
    }
    case "file":
      return evidenceFile(tx, core, {
        id: ref.id,
        version: ref.version,
        conversationId: scope.conversationId,
        privateOwner,
      });
    case "web": {
      // On submission require this exact event. Historical views can only
      // re-resolve persisted events linked to the same ordinary task.
      if (scope.eventId ? ref.id !== scope.eventId : !scope.taskId) return null;
      return checkedEvidence(tx, {
        agentId: scope.agentId,
        conversationId: scope.conversationId,
        taskId: scope.taskId,
        eventId: ref.id,
        sourceId: ref.version,
        quote: ref.quote,
      });
    }
    default:
      return null;
  }
}

/** Resolve all references in a view together. One withheld reference
 * withholds the whole dependent claim, including its previous labels. */
export async function evidenceForGroups(
  tx: Tx,
  deps: BackgroundDeps,
  scope: EvidenceScope,
  groups: readonly (readonly unknown[])[],
) {
  const denied = () => groups.map(() => null);
  if (groups.length > 8 || groups.some((g) => g.length > 5)) return denied();
  const actor = tenantOf(tx).userId;
  if (!actor) return denied();
  const audience = await conversationAudience(tx, scope);
  if (!audience.unbounded && (!audience.userIds.includes(actor) || audience.userIds.length > 200))
    return denied();
  const readers: EvidenceReaders = {
    ...audience,
    agentId: scope.agentId,
    conversationId: scope.conversationId,
  };
  if (!(await evidenceConversation(tx, deps.core, readers, scope.conversationId))) return denied();
  const refs = new Map<string, CheckedReference>();
  const groupKeys = groups.map((group) =>
    group.map((item) => {
      const parsed = CheckedReference.safeParse(item);
      if (!parsed.success) return null;
      const key = canonicalHash(parsed.data);
      refs.set(key, parsed.data);
      return key;
    }),
  );
  const messages = await evidenceMessages(
    tx,
    deps.core,
    readers,
    [...refs.values()].filter((r) => r.kind === "message").map((r) => r.id),
  );
  const evidence = new Map<string, EvidenceView | null>();
  for (const [key, ref] of refs) evidence.set(key, await verifyOne(tx, deps, scope, readers, messages, ref));
  return groupKeys.map((keys) => {
    if (!keys.length || new Set(keys).size !== keys.length) return null;
    const items: EvidenceView[] = [];
    for (const key of keys) {
      const item = key && evidence.get(key);
      if (!item) return null;
      items.push(item);
    }
    return items;
  });
}

export async function verifyEvidence(
  tx: Tx,
  deps: BackgroundDeps,
  scope: EvidenceScope,
  inputs: readonly unknown[],
) {
  return (await evidenceForGroups(tx, deps, scope, [inputs]))[0] ?? null;
}
