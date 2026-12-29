import { MessagingKey as Key, MessagingKeyBatch as KeyBatch } from "@ocw/contracts";
import {
  messagingLinks,
  messagingKeyReceipts as receipts,
  messagingCredentials as records,
  type Tx,
} from "@ocw/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import type { Core } from "../../core";
import { opaque, openRecord, putRecord } from "./credentials";
import { fence, type Lease, type Link, liveLease, lockLease, lockLink } from "./leases";

/**
 * A personal phone ratchets keys on most incoming messages, so its link keeps only the newest receipts. Dedupe needs
 * only the latest operations (a worker replays the batch whose acknowledgement it lost), and the per-batch audit is
 * replaced by one audit per sync window (plan 34-10). Org links keep every receipt and audit row.
 */
export const PERSONAL_RECEIPTS_KEPT = 64;

function slot(core: Core, l: Link, key: Key) {
  return {
    organizationId: l.organizationId,
    linkId: l.id,
    provider: l.provider,
    generation: l.generation,
    kind: key.kind,
    handle: opaque(core, "key", l.organizationId, l.id, l.generation, key.kind, key.id),
  };
}
async function slots(tx: Tx, core: Core, l: Link, keys: Key[]) {
  const bindings = keys.map((key) => slot(core, l, key));
  const handles = bindings.map((b) => b.handle);
  if (new Set(handles).size !== handles.length) throw new Error("Repeated slot");
  const found = await tx
    .select()
    .from(records)
    .where(
      and(eq(records.linkId, l.id), eq(records.generation, l.generation), inArray(records.handle, handles)),
    );
  const ids = new Map(found.map((r) => [r.handle, r.secretId]));
  return bindings.map((b) => ({ b, id: ids.get(b.handle) }));
}

async function guarded<T>(core: Core, lease: Lease, fn: (tx: Tx, l: Link) => Promise<T>) {
  try {
    return await core.db.withTenant(lease, async (tx) => fn(tx, await lockLease(tx, lease)));
  } catch {
    // A rejected or unconfirmed batch cannot be skipped. Never disable a newer writer.
    await core.db
      .withTenant(lease, async (tx) => {
        const l = await lockLink(tx, lease.linkId);
        if (liveLease(l, lease)) {
          await tx
            .update(messagingLinks)
            .set({ ...fence(l), status: "attention", reason: "key_state" })
            .where(eq(messagingLinks.id, l.id));
          await core.audit.record(tx, {
            action: "messaging.keys_refused",
            resourceType: "messaging_link",
            resourceId: l.id,
            result: "error",
          });
        }
      })
      .catch(() => {});
    throw new Error("Messaging key state is unavailable");
  }
}
export function readKeys(core: Core, lease: Lease, keys: Key[]) {
  return guarded(core, lease, async (tx, l) => {
    const values: (string | null)[] = [];
    for (const { b, id } of await slots(tx, core, l, z.array(Key).max(1024).parse(keys)))
      values.push(id ? await openRecord(tx, core, b, id) : null);
    return values;
  });
}
export function writeKeys(core: Core, lease: Lease, batch: z.infer<typeof KeyBatch>) {
  return guarded(core, lease, async (tx, l) => {
    const { revision, changes, operation } = KeyBatch.parse(batch);
    const encoded = JSON.stringify(changes);
    if (Buffer.byteLength(encoded) > 1024 * 1024) throw new Error("Key batch too large");
    const digest = opaque(core, "batch", l.organizationId, l.id, l.generation, revision, encoded);
    const [seen] = await tx
      .select()
      .from(receipts)
      .where(
        and(
          eq(receipts.linkId, l.id),
          eq(receipts.generation, l.generation),
          eq(receipts.operation, operation),
        ),
      );
    if (seen && seen.digest === digest && seen.revision === revision) return revision;
    if (seen || revision !== l.keyRevision + 1) throw new Error("Unexpected key revision");
    const refs = await slots(tx, core, l, changes);
    for (const [i, { b, id }] of refs.entries()) {
      const change = changes[i];
      if (!change) throw new Error("Invalid key change");
      if (change.value === null) {
        if (id) await core.secrets.remove(tx, id);
        continue;
      }
      const secretId = await putRecord(tx, core, b, change.value, id);
      if (!id)
        await tx.insert(records).values({
          organizationId: l.organizationId,
          linkId: l.id,
          generation: l.generation,
          kind: b.kind,
          handle: b.handle,
          secretId,
        });
    }
    await tx.insert(receipts).values({
      organizationId: l.organizationId,
      linkId: l.id,
      generation: l.generation,
      revision,
      digest,
      operation,
    });
    await tx.update(messagingLinks).set({ keyRevision: revision }).where(eq(messagingLinks.id, l.id));
    if (l.mode === "personal") {
      await tx.execute(
        sql`select app.prune_messaging_key_receipts(${l.id}::uuid, ${PERSONAL_RECEIPTS_KEPT})`,
      );
      return revision;
    }
    await core.audit.record(tx, {
      action: "messaging.keys_committed",
      resourceType: "messaging_link",
      resourceId: l.id,
    });
    return revision;
  });
}
