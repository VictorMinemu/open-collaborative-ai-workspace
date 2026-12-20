import { DirectText } from "@ocw/contracts";
import {
  messagingAliases as aliases,
  messagingMessages as messages,
  messagingReceipts as receipts,
  type Tx,
  messagingThreads as threads,
} from "@ocw/db";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import type { Core } from "../../core";
import { conflict } from "../../lib/errors";
import { createPermissionService } from "../organization";
import type { Deps } from "./access";
import { applyControl, changeThread, controlOf, holdForHuman } from "./contact-controls";
import { opaque, putRecord } from "./credentials";
import { decideExternalReply } from "./decision";
import { hasInbound } from "./delivery-review";
import { invalidate } from "./invalidate";
import { type Lease, type Link, lockLease } from "./leases";
import { notifyAssignment } from "./notices";
import { chooseProfile, type Thread } from "./routing";

const DirectBatch = z.array(DirectText).max(256);
const phone = /^[1-9]\d{3,17}@s\.whatsapp\.net$/;
const lid = /^[1-9]\d{0,19}@lid$/;
export function addressBinding(l: Link, t: Thread) {
  // Address identity survives a transport key rotation. Disconnect destroys the seal separately.
  return {
    organizationId: l.organizationId,
    linkId: l.id,
    provider: l.provider,
    generation: 0,
    kind: "address",
    handle: t.peer,
  };
}
function validPeer(l: Link, { peer, alias }: DirectText) {
  if (l.provider === "telegram")
    return !alias && /^[1-9]\d{0,15}$/.test(peer) && Number.isSafeInteger(Number(peer));
  return phone.test(peer) ? !alias || lid.test(alias) : lid.test(peer) && (!alias || phone.test(alias));
}
async function canonical(
  tx: Tx,
  core: Core,
  l: Link,
  item: Pick<DirectText, "peer" | "alias">,
  existingOnly = false,
) {
  const parent = { organizationId: l.organizationId, linkId: l.id };
  const handles = [item.peer, ...(item.alias ? [item.alias] : [])].map(
    (value) => (lid.test(value) ? "l" : "p") + opaque(core, "peer", l.organizationId, l.id, value),
  );
  const rows = await tx
    .select()
    .from(aliases)
    .where(and(eq(aliases.linkId, l.id), inArray(aliases.handle, handles)));
  // A mapping notification cannot create a conversation or authorize a send.
  if (!rows.length && existingOnly) return { contacts: [], ambiguous: false, resolved: false };
  const ids = [...new Set(rows.map((a) => a.threadId))];
  let contacts: Thread[] = [];
  if (ids.length)
    contacts = await tx
      .select()
      .from(threads)
      .where(and(eq(threads.linkId, l.id), inArray(threads.id, ids)))
      .orderBy(threads.id)
      .for("update");
  else
    contacts = await tx
      .insert(threads)
      .values({ ...parent, peer: handles.find((h) => h.startsWith("p")) ?? handles[0] ?? "" })
      .returning();
  const first = contacts[0];
  if (!first) throw new Error("No canonical contact");
  const prior = await tx.select().from(aliases).where(eq(aliases.threadId, first.id));
  const missing = handles.filter((h) => !rows.some((r) => r.handle === h));
  const ambiguous = contacts.length > 1 || missing.some((h) => prior.some((r) => r.handle[0] === h[0]));
  if (missing.length)
    await tx.insert(aliases).values(missing.map((handle) => ({ ...parent, threadId: first.id, handle })));
  const resolved = !ambiguous && [...handles, ...prior.map((r) => r.handle)].some((h) => h.startsWith("p"));
  return { contacts, ambiguous, resolved };
}
async function quarantine(tx: Tx, core: Core, t: Thread, stoppedAt?: string) {
  if (t.disputed && (!stoppedAt || t.suppressed) && !t.addressId) return t;

  await invalidate(tx, core, t.linkId, t.id);
  await core.audit.record(tx, {
    action: "messaging.identity_disputed",
    resourceType: "messaging_thread",
    resourceId: t.id,
    result: "denied",
  });
  const updated = await changeThread(tx, t, {
    addressId: null,
    ...(stoppedAt
      ? {
          suppressed: true,
          stoppedAt: t.stoppedAt && Date.parse(t.stoppedAt) > Date.parse(stoppedAt) ? t.stoppedAt : stoppedAt,
        }
      : {}),
    disputed: true,
    waiting: true,
    fresh: false,
    reason: "disputed",
    revision: t.revision + 1,
  });
  if (t.addressId) await core.secrets.remove(tx, t.addressId);
  return updated;
}
function latestRefusal(contacts: Thread[]) {
  return contacts
    .filter((t) => t.suppressed && t.stoppedAt)
    .map((t) => t.stoppedAt)
    .filter((at): at is string => !!at)
    .sort((a, b) => Date.parse(b) - Date.parse(a))[0];
}
export async function reconcileMapping(core: Core, lease: Lease, peer: string, alias: string) {
  if (!phone.test(peer) || !lid.test(alias)) throw conflict("Invalid peer mapping.");
  await core.db.withTenant(lease, async (tx) => {
    const l = await lockLease(tx, lease);
    if (l.provider !== "whatsapp" || !l.claimed || !l.verifiedAt || !l.fingerprint)
      throw conflict("Verify the account first.");
    const { contacts, ambiguous } = await canonical(tx, core, l, { peer, alias }, true);
    if (!ambiguous) return;
    // Two existing threads cannot be merged safely. Freeze both and carry any
    // confirmed suppression to both without moving history or granting access.
    const stop = latestRefusal(contacts);
    for (const contact of contacts) await quarantine(tx, core, contact, stop);
  });
}
function hasRetention(l: Link) {
  return !!(
    l.enabled &&
    l.retentionBy &&
    l.retentionAt &&
    l.retentionRevision &&
    l.retentionRevision <= l.revision &&
    l.retentionDays
  );
}
// A single provider event may span several bounded wire frames. Persist each
// refusal immediately. Only opaque internal IDs survive between acknowledgements.
export type PartialBatch = {
  count: number;
  stops: ReadonlySet<string>;
  candidates: ReadonlyMap<string, string>;
};
export async function acceptInTx(
  tx: Tx,
  d: Deps,
  l: Link,
  input: readonly DirectText[],
  previous?: PartialBatch,
  more = false,
) {
  if (!l.claimed || !l.fingerprint || !l.verifiedAt) throw conflict("Verify the account first.");
  const { core } = d,
    parent = { organizationId: l.organizationId, linkId: l.id };
  const batch = DirectBatch.parse(input).filter((item) => validPeer(l, item));
  // Establish identities first. Ambiguous ordering must never let ALTA clear a BAJA in this drain.
  const count = (previous?.count ?? 0) + input.length;
  if (count > 4096 || (more && count === 4096)) throw conflict("Provider update too large.");
  const stops = new Set(previous?.stops);
  const candidates = new Map(previous?.candidates);
  const ordered = batch.sort((a, b) => priority(a) - priority(b));
  for (const item of ordered) {
    const { contacts, ambiguous, resolved } = await canonical(tx, core, l, item);
    const control = controlOf(item.text);
    for (let t of contacts) {
      const providerKey = opaque(core, "input", l.id, t.peer, item.id),
        digest = opaque(core, "contents", l.id, t.peer, item.id, item.at, item.text);
      const [receipt] = await tx
        .insert(receipts)
        .values({
          ...parent,
          threadId: t.id,
          providerKey,
          digest,
          disposition: control ?? (hasRetention(l) ? "input" : "discarded"),
        })
        .onConflictDoNothing()
        .returning();
      const [prior] = receipt
        ? []
        : await tx
            .select()
            .from(receipts)
            .where(and(eq(receipts.linkId, l.id), eq(receipts.providerKey, providerKey)));
      const mismatch = !receipt && prior?.digest !== digest;
      if (ambiguous || mismatch) t = await quarantine(tx, core, t, latestRefusal(contacts));
      if (control === "baja") stops.add(t.id);
      if (!receipt && !mismatch) continue;
      if (control) {
        if (!mismatch || control !== "alta") {
          const updated = await applyControl(
            tx,
            core,
            t,
            item,
            resolved && l.drained && l.enabled && !stops.has(t.id),
          );
          if (control === "persona" && !t.person) await notifyAssignment(tx, d, updated);
        }
        continue;
      }
      if (!receipt || !hasRetention(l) || !l.retentionDays || t.suppressed || t.disputed) continue;
      const expiresAt = new Date(Math.min(Date.now(), item.at) + l.retentionDays * 86400000);
      if (expiresAt.getTime() <= Date.now()) continue;
      if (t.fresh && !(await hasInbound(tx, t))) {
        await invalidate(tx, core, l.id, t.id);
        t = await changeThread(tx, t, { fresh: false, revision: t.revision + 1 });
      }
      const [message] = await tx
        .insert(messages)
        .values({
          ...parent,
          threadId: t.id,
          id: receipt.id,
          direction: "in",
          body: item.text,
          expiresAt: expiresAt.toISOString(),
        })
        .returning({ id: messages.id });
      if (!message) throw new Error("Input unavailable");
      const fresh =
        item.source === "live" &&
        resolved &&
        l.drained &&
        l.status === "connected" &&
        item.at <= Date.now() + 60000 &&
        item.at >= Date.now() - 86400000 &&
        (!t.resumeAfter || item.at > Date.parse(t.resumeAfter)) &&
        (!t.lastInboundAt || item.at >= Date.parse(t.lastInboundAt));
      const latest = Math.max(item.at, t.lastInboundAt ? Date.parse(t.lastInboundAt) : 0);
      const addressId =
        t.addressId ?? (resolved ? await putRecord(tx, core, addressBinding(l, t), item.peer) : null);
      t = await changeThread(tx, t, {
        addressId,
        lastInboundAt: new Date(latest).toISOString(),
        fresh: fresh || t.fresh,
      });
      if (!fresh) {
        if (!t.assignee && !t.fresh && !t.person && !t.waiting)
          await notifyAssignment(tx, d, await holdForHuman(tx, core, t, "history"));
        continue;
      }
      if (!t.route && !t.assignee) {
        const selection = await chooseProfile(tx, d, l, t.id, item.text);
        t = await changeThread(tx, t, {
          route: selection.kind,
          profileId: selection.profileId,
          revision: t.revision + 1,
        });
      }
      candidates.set(t.id, message.id);
    }
  }
  if (more) return { count, stops, candidates };
  for (const [id, inputId] of candidates) {
    const [t] = await tx.select().from(threads).where(eq(threads.id, id)).for("update");
    if (!t || t.person || t.suppressed || t.disputed || t.assignee || t.waiting || !t.fresh) continue;
    await decideExternalReply(tx, d, l, t, inputId);
  }
  return null;
}
function priority(item: DirectText) {
  switch (controlOf(item.text)) {
    case "baja":
      return 0;
    case "persona":
      return 1;
    case "alta":
      return 2;
    default:
      return 3;
  }
}
export function acceptDirectBatch(
  core: Core,
  lease: Lease,
  batch: readonly DirectText[],
  previous?: PartialBatch,
  more = false,
) {
  const d = { core, perms: createPermissionService(core) };
  return core.db.withTenant(lease, async (tx) =>
    acceptInTx(tx, d, await lockLease(tx, lease), batch, previous, more),
  );
}
