import {
  miniAppLimits as limits,
  type MiniAppChange,
  MiniAppConfirmation,
  type MiniAppReceipt,
} from "@ocw/contracts";
import { miniAppReceipts as receipts, type Tx, tenantOf } from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import type { MiniAppAccess } from "./access";
import { stale, unavailable } from "./context";
import { appHash } from "./mini-app-version";

/** Look up only after access to this exact operation has been resolved. Identity excludes
 * the release, so a reused key cannot create a second effect after a publication. */
export async function mutationTicket(
  tx: Tx,
  access: MiniAppAccess,
  collectionId: string,
  call: MiniAppChange,
  raw: MiniAppConfirmation,
) {
  const proof = MiniAppConfirmation.safeParse(raw);
  if (!proof.success) throw unavailable();
  const { id: requestId, issuedAt } = proof.data;
  const { appId, releaseId } = access.scope;
  const organizationId = tenantOf(tx).organizationId;
  const { userId, agentId } = access.actor;
  const actorHash = appHash("actor", [organizationId, userId, agentId ?? null]);
  const operationHash = appHash("operation", {
    scope: access.scope,
    access: access.accessHash,
    actorHash,
    collectionId,
    call,
    issuedAt,
  });
  const [clock] = (
    await tx.execute<{ ms: string }>(sql`select floor(extract(epoch from clock_timestamp())*1000)::text ms`)
  ).rows;
  const now = Number(clock?.ms);
  const start = Date.parse(issuedAt),
    end = start + limits.receiptMs;
  if (!Number.isFinite(now) || !Number.isFinite(start) || start > now + 5000 || end <= now) throw stale();
  const [existing] = await tx
    .select()
    .from(receipts)
    .where(
      and(
        eq(receipts.appId, appId),
        eq(receipts.actorHash, actorHash),
        eq(receipts.requestId, requestId),
        eq(receipts.userId, userId),
      ),
    );
  let replay: MiniAppReceipt | null = null;
  if (existing) {
    if (
      existing.operationHash !== operationHash ||
      existing.releaseId !== releaseId ||
      existing.collectionId !== collectionId ||
      Date.parse(existing.expiresAt) <= now
    )
      throw stale();
    replay = { kind: "saved", id: existing.rowId, version: existing.version };
  }
  return {
    replay,
    record: async (result: MiniAppReceipt) => {
      await tx.insert(receipts).values({
        appId,
        organizationId,
        releaseId,
        userId,
        actorHash,
        operationHash,
        requestId,
        collectionId,
        rowId: result.id,
        version: result.version,
        createdAt: new Date(Math.max(start, now)).toISOString(),
        expiresAt: new Date(end).toISOString(),
      });
    },
  };
}
