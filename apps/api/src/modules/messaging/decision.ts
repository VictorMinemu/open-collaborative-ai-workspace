import { isDeepStrictEqual } from "node:util";
import {
  messagingGenerations as generations,
  messagingMessages as messages,
  messagingOutbox as outbox,
  type Tx,
} from "@ocw/db";
import { and, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import type { Deps } from "./access";
import { serviceWindow } from "./admission-policy";
import { type Generation, reserveGeneration, withinBudget } from "./budget";
import { holdForHuman } from "./contact-controls";
import { enqueueExternalTurn } from "./external-events";
import { canSend } from "./inbox";
import type { Link } from "./leases";
import { notifyAssignment } from "./notices";
import { resolvePublicProfile } from "./profile-access";
import { inPurpose } from "./purpose";
import type { Thread } from "./routing";

export async function permittedInput(tx: Tx, t: Thread, inputId: string) {
  const [input] = await tx
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.id, inputId),
        eq(messages.threadId, t.id),
        eq(messages.linkId, t.linkId),
        eq(messages.direction, "in"),
        gt(messages.expiresAt, sql`clock_timestamp()`),
      ),
    )
    .for("update");
  return input?.body ?? null;
}
export function automaticReady(l: Link, t: Thread, now: Date) {
  return l.automatic && canSend(l, t, now.getTime()) && !t.waiting && !t.person && !t.assignee;
}
export async function decideExternalReply(tx: Tx, d: Deps, l: Link, t: Thread, inputId: string) {
  const review = async (reason: string) => notifyAssignment(tx, d, await holdForHuman(tx, d.core, t, reason));
  const now = new Date();
  if (!t.profileId) return review("unassigned");
  if (!automaticReady(l, t, now)) return review("manual");
  const text = await permittedInput(tx, t, inputId);
  const p = await resolvePublicProfile(tx, d, l, t.profileId, now);
  if (!p || !text) return review("profile_changed");
  if (!inPurpose(p.scope, text)) return review("purpose");
  const { open, day } = serviceWindow(p.scope, now);
  if (!open) return review("closed");
  const [active] = await tx
    .select({ id: generations.id })
    .from(generations)
    .where(
      and(
        eq(generations.threadId, t.id),
        isNull(generations.stoppedAt),
        inArray(generations.state, ["reserved", "claimed", "attempted"]),
      ),
    )
    .limit(1);
  const [pending] = await tx
    .select({ id: outbox.id })
    .from(outbox)
    .where(
      and(
        eq(outbox.threadId, t.id),
        inArray(outbox.state, ["queued", "attempting", "unknown"]),
        isNull(outbox.acknowledgedAt),
      ),
    )
    .limit(1);
  if (active || pending || t.disclosureId) return review("pending_review");
  const g = await reserveGeneration(tx, l, t, inputId, p, day, now);
  if (!g) return review("budget");
  await enqueueExternalTurn(tx, d.core, g, p.revision);
}
// Used again after every asynchronous boundary, including the irreversible send.
export async function liveDecision(tx: Tx, d: Deps, l: Link, t: Thread, g: Generation, now = new Date()) {
  if (
    g.stoppedAt ||
    g.epoch !== l.epoch ||
    g.policyRevision !== l.revision ||
    g.assignment !== t.revision ||
    g.profileId !== t.profileId ||
    g.linkId !== l.id ||
    g.threadId !== t.id ||
    g.organizationId !== l.organizationId ||
    g.cellId !== l.organizationId ||
    Date.parse(g.expiresAt) <= now.getTime() ||
    !automaticReady(l, t, now)
  )
    return null;
  const p = await resolvePublicProfile(tx, d, l, t.profileId, now);
  if (!p || g.agentId !== p.agentId || !isDeepStrictEqual(g.quote, p.quote)) return null;
  const input = await permittedInput(tx, t, g.inputId);
  const { open, day } = serviceWindow(p.scope, now);
  if (!input || !open || !inPurpose(p.scope, input) || !(await withinBudget(tx, l, t, g, p, day, now)))
    return null;
  return p;
}
