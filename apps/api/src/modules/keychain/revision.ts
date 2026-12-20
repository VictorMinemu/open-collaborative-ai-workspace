import { keyUseGrants, keyUseRequests, type Tx, toolCallApprovals, vaultItems } from "@ocw/db";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { HttpError } from "../../lib/errors";
import { invalidateUnclaimedReviews } from "../approval";
import { appendKeyEvent } from "./use-history";

type Item = typeof vaultItems.$inferSelect;

/** Lock then re-read through the owning service, including the manager's current authority. */
export async function lockVaultItem(tx: Tx, id: string) {
  await tx.select({ id: vaultItems.id }).from(vaultItems).where(eq(vaultItems.id, id)).for("update");
}
export function assertVaultRevision(item: Item, expected: number | undefined) {
  if (item.revision !== expected)
    throw new HttpError(409, "vault_revision_changed", "This key changed. Review the latest version.", {
      currentRevision: item.revision,
    });
}

/** The caller writes this version (or removes the item) under the same row lock. No anachronistic grant survives. */
export async function bumpVaultRevision(core: Core, tx: Tx, item: Item): Promise<number> {
  const actions = await tx
    .select({ id: toolCallApprovals.id })
    .from(toolCallApprovals)
    .where(and(eq(toolCallApprovals.sourceKind, "vault"), eq(toolCallApprovals.sourceId, item.id)));
  await invalidateUnclaimedReviews(
    tx,
    actions.map((a) => a.id),
  );
  if (item.scope !== "personal") return item.revision + 1;
  const rows = await tx
    .select()
    .from(keyUseRequests)
    .where(
      and(eq(keyUseRequests.vaultItemId, item.id), inArray(keyUseRequests.status, ["pending", "granted"])),
    )
    .orderBy(asc(keyUseRequests.id))
    .for("update");
  const at = new Date().toISOString();
  for (const r of rows) {
    const [grant] = await tx
      .update(keyUseGrants)
      .set({ revokedAt: at })
      .where(
        and(
          eq(keyUseGrants.requestId, r.id),
          isNull(keyUseGrants.revokedAt),
          isNull(keyUseGrants.consumedAt),
        ),
      )
      .returning({ id: keyUseGrants.id });
    await tx
      .update(keyUseRequests)
      .set({ status: "revoked", decidedAt: r.decidedAt ?? at })
      .where(eq(keyUseRequests.id, r.id));
    await appendKeyEvent(tx, core, r, "revoked", grant?.id ?? null);
  }
  return item.revision + 1;
}

/** Revoke cross-owner rights only after the resource owner has retired the
 * identified row in this transaction. The database proves that precondition. */
export async function invalidateUseBindings(tx: Tx, source: { kind: "agent" | "device"; id: string }) {
  await tx.execute(sql`select app.invalidate_use_bindings(${source.kind},${source.id}::uuid)`);
}
