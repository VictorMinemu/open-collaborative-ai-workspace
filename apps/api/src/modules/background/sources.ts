import {
  type CheckedReference,
  type EvidenceView,
  type FollowUpSource,
  type FollowUpSourceQuery,
  type FollowUpSources,
  FollowUpTerms,
  Id,
  type SourceOption,
} from "@ocw/contracts";
import { followUps as F, followUpRevisions as R, type Tx } from "@ocw/db";
import { and, eq, isNotNull } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { selectPrivateConnection } from "../agent-channel";
import { canWebhook, decideTarget, followUpFeed, followUpFeeds, localWallTime } from "../automation";
import { followUpCard, followUpCards } from "../chat";
import { type BackgroundDeps, personalOwner, requireOwner } from "./access";
import type { OccurrenceLease } from "./occurrences";

export type SourceFact = {
  kind: FollowUpSource["kind"];
  label: string;
  reference: CheckedReference | null;
  link: EvidenceView["link"];
  matched: boolean;
  outside: boolean;
};
type Check = {
  version?: string | undefined;
  followUpId?: string;
  revision?: number;
  now?: Date;
  since?: string;
  lock?: boolean;
};
export async function resolveSource(
  tx: Tx,
  deps: BackgroundDeps,
  agentId: string,
  source: FollowUpSource,
  opts: Check = {},
): Promise<SourceFact | null> {
  const actor = await personalOwner(tx, deps, agentId);
  if (!actor) return null;
  const { version } = opts;
  if (source.kind === "date") {
    // A date becomes evidence only on an immutable, accepted agreement.
    if (!opts.followUpId || !opts.revision || (version && version !== String(opts.revision))) return null;
    const [row] = await tx
      .select({ terms: R.terms })
      .from(F)
      .innerJoin(R, and(eq(R.followUpId, F.id), eq(R.revision, F.revision)))
      .where(
        and(
          eq(F.id, opts.followUpId),
          eq(F.agentId, agentId),
          eq(F.revision, opts.revision),
          eq(F.sourceKind, "date"),
          isNotNull(F.confirmedAt),
        ),
      );
    const terms = FollowUpTerms.safeParse(row?.terms);
    if (!terms.success || terms.data.source.kind !== "date" || terms.data.source.date !== source.date)
      return null;
    return {
      kind: "date",
      label: source.date,
      reference: { kind: "date", id: opts.followUpId, version: String(opts.revision) },
      link: { kind: "follow_up", agentId, id: opts.followUpId },
      matched: localWallTime(opts.now ?? new Date(), terms.data.timeZone).slice(0, 10) >= source.date,
      outside: false,
    };
  }
  if (source.kind === "board") {
    const card = await followUpCard(tx, deps.core, source.id, opts.lock);
    if (!card || (version && card.version !== version)) return null;
    const decision = await decideTarget(tx, deps.perms, {
      agentId,
      userId: actor.userId,
      target: { kind: "board", conversationId: card.conversationId },
      boardDateSource: true,
    });
    if (!decision.ok || !decision.personal) return null;
    return {
      kind: "board",
      label: card.label,
      reference: { kind: "board", id: card.id, version: card.version },
      link: {
        kind: "message",
        messageId: card.id,
        conversationId: card.conversationId,
        conversationKind: "channel",
        threadRootId: null,
      },
      matched: card.done,
      outside: true,
    };
  }
  if (version && !Id.safeParse(version).success) return null;
  const feed = await followUpFeed(tx, deps.perms, { kind: source.kind, id: source.id }, version, opts.lock);
  if (!feed) return null;
  const event =
    feed.event && (!opts.since || new Date(feed.event.receivedAt) >= new Date(opts.since))
      ? feed.event
      : null;
  if (version && !event) return null;
  return {
    kind: feed.kind,
    label: feed.label,
    reference: event ? { kind: feed.kind, id: feed.id, version: event.id } : null,
    link: { kind: "automation", id: feed.id },
    matched: !!event,
    outside: true,
  };
}

/** Resolve the accepted, immutable revision. An event is only a wake-up.
 * The current source decides the facts, including whether anything changed. */
export async function reviewSource(tx: Tx, deps: BackgroundDeps, lease: OccurrenceLease, now: Date) {
  if (!lease.followUpId) return null;
  const [row] = await tx
    .select({ terms: R.terms, confirmedAt: F.confirmedAt, status: F.status })
    .from(F)
    .innerJoin(R, and(eq(R.followUpId, F.id), eq(R.revision, F.revision)))
    .where(and(eq(F.id, lease.followUpId), eq(F.agentId, lease.agentId), eq(F.revision, lease.revision)))
    .for("update", { of: F });
  if (!row?.confirmedAt || !(row.status === "active" || row.status === "ready")) return null;
  const terms = FollowUpTerms.safeParse(row.terms);
  const fact = terms.success
    ? await resolveSource(tx, deps, lease.agentId, terms.data.source, {
        followUpId: lease.followUpId,
        revision: lease.revision,
        since: row.confirmedAt,
        now,
        lock: true,
      })
    : null;
  if (!fact)
    await deps.core.automationFailures?.record(
      tx,
      { kind: "follow_up", occurrenceId: lease.id, agentId: lease.agentId },
      { cause: "source_unavailable" },
    );
  return fact;
}
export async function listSources(
  tx: Tx,
  deps: BackgroundDeps,
  agentId: string,
  { limit, cursor }: FollowUpSourceQuery,
  req: FastifyRequest,
): Promise<FollowUpSources> {
  const { userId } = await requireOwner(tx, deps, agentId, req);
  const items: SourceOption[] = (await followUpCards(tx, deps.core, limit + 1, cursor)).map(
    ({ kind, id, label }) => ({ kind, id, label }),
  );
  items.push(...(await followUpFeeds(tx, deps.perms, limit + 1, cursor)));
  items.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return {
    items: items.slice(0, limit),
    nextCursor: items.length > limit ? (items[limit - 1]?.id ?? null) : null,
    privateReviewAvailable: !!(await selectPrivateConnection(tx, deps, "review")),
    canSetUpFeed: await canWebhook(deps.perms, tx, { userId, req }),
  };
}
