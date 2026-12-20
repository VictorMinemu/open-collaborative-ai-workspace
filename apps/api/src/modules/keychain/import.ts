import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import {
  canonicalJson,
  KEY_IMPORT_LIMITS as cap,
  KeyImportPreview,
  type KeyImportResult,
  keyImportAction,
} from "@ocw/contracts";
import { orgMembers, keyImportReceipts as receipts, type Tx } from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { authOf, type Core, tenant } from "../../core";
import { badRequest, conflict, HttpError, notFound } from "../../lib/errors";
import { privatePerson, withPrivateSession } from "../identity";
import { previewImport, withSelectedLogins } from "./import-parser";
import type { SelectedLogin } from "./import-schema";

export interface ImportDeps {
  profileMaxDays(tx: Tx): Promise<number>;
  storeImportedSignIns(
    core: Core,
    tx: Tx,
    receiptId: string,
    sessionId: string,
    entries: readonly SelectedLogin[],
  ): Promise<void>;
}
type Receipt = typeof receipts.$inferSelect;
const stale = () => conflict("Select the export and review it again.", "key_import_changed");
const iso = (value: string) => new Date(value).toISOString();
function publicReceipt(row: Pick<Receipt, "id" | "expiresAt" | "profileExpiresAt">) {
  return { receiptId: row.id, expiresAt: iso(row.expiresAt), profileExpiresAt: iso(row.profileExpiresAt) };
}

// The selection is an ordinal-indexed array of random identifiers. Ineligible ordinals
// are blank. All destinations are committed by the complete, versioned input bytes.
function digest(core: Core, row: Omit<Receipt, "status" | "digest">, bytes: Uint8Array) {
  return createHmac("sha256", core.env.OCW_ENCRYPTION_KEY)
    .update("ocw-key-import-v1\0")
    .update(
      canonicalJson([
        row.organizationId,
        row.userId,
        row.sessionId,
        row.parserRevision,
        iso(row.createdAt),
        publicReceipt(row),
        row.selection,
      ]),
    )
    .update("\0")
    .update(bytes)
    .digest();
}
function current(req: FastifyRequest) {
  const { organizationId, userId, sessionId } = authOf(req);
  return and(
    eq(receipts.organizationId, organizationId),
    eq(receipts.userId, userId),
    eq(receipts.sessionId, sessionId),
    eq(receipts.status, "pending"),
  );
}
async function lockOwner(tx: Tx, req: FastifyRequest) {
  const [owner] = await tx
    .select({ userId: orgMembers.userId })
    .from(orgMembers)
    .where(and(eq(orgMembers.userId, authOf(req).userId), isNull(orgMembers.deactivatedAt)))
    .for("share");
  if (!owner) throw stale();
}
async function now(tx: Tx) {
  const [clock] = (
    await tx.execute<{ ms: string }>(
      sql`select floor(extract(epoch from clock_timestamp())*1000)::bigint as ms`,
    )
  ).rows;
  if (!clock) throw stale();
  return Number(clock.ms);
}

export async function previewKeyImport(core: Core, req: FastifyRequest, deps: ImportDeps, bytes: Uint8Array) {
  const { organizationId, userId, sessionId } = authOf(req);
  const rows = (await previewImport(userId, bytes)).map((r) =>
    "origin" in r ? { ...r, id: randomUUID() } : r,
  );
  await privatePerson(core, req);
  return core.db.withTenant(tenant(req), async (tx) => {
    await lockOwner(tx, req);
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`key-import:${sessionId}`},0))`);
    const ms = await now(tx);
    const days = Math.min(30, await deps.profileMaxDays(tx));
    if (!Number.isInteger(days) || days < 1) throw stale();
    const values = {
      organizationId,
      userId,
      sessionId,
      id: randomUUID(),
      parserRevision: cap.parserRevision,
      createdAt: new Date(ms).toISOString(),
      expiresAt: new Date(ms + cap.receiptSeconds * 1000).toISOString(),
      profileExpiresAt: new Date(ms + days * 86400000).toISOString(),
      selection: rows.map((r) => ("id" in r ? r.id : "")),
    };
    const preview = KeyImportPreview.parse({ ...publicReceipt(values), rows });
    if (Buffer.byteLength(JSON.stringify(preview)) > cap.previewBytes)
      throw badRequest("The preview is too large.", "key_import_invalid");
    await tx
      .update(receipts)
      .set({ status: sql`case when expires_at<=clock_timestamp() then 'expired' else 'cancelled' end` })
      .where(current(req));
    await tx.insert(receipts).values({ ...values, digest: digest(core, values, bytes).toString("hex") });
    await core.audit.record(tx, {
      action: "key_import.previewed",
      resourceType: "key_import",
      resourceId: values.id,
      metadata: { count: rows.length },
    });
    return preview;
  });
}

export async function cancelKeyImport(core: Core, req: FastifyRequest, id: string) {
  return core.db.withTenant(tenant(req), async (tx) => {
    const [cancelled] = await tx
      .update(receipts)
      .set({ status: "cancelled" })
      .where(and(current(req), eq(receipts.id, id)))
      .returning({ id: receipts.id });
    if (!cancelled) throw notFound();
    await core.audit.record(tx, {
      action: "key_import.cancelled",
      resourceType: "key_import",
      resourceId: id,
    });
    return { ok: true as const };
  });
}

// Give a duplicate confirmation in this process the same conflict as a
// competing database writer. The locked pending row remains authoritative.
const confirming = new Set<string>();
export async function confirmKeyImport(
  core: Core,
  req: FastifyRequest,
  deps: ImportDeps,
  bytes: Uint8Array,
  id: string,
  selected: string[],
): Promise<KeyImportResult> {
  const { userId, sessionId } = authOf(req);
  async function validated(tx: Tx, lock: boolean) {
    const q = tx
      .select()
      .from(receipts)
      .where(and(current(req), eq(receipts.id, id)));
    const [row] = await (lock ? q.for("update") : q);
    if (
      !row ||
      row.parserRevision !== cap.parserRevision ||
      Date.parse(row.expiresAt) <= (await now(tx)) ||
      !timingSafeEqual(Buffer.from(row.digest, "hex"), digest(core, row, bytes))
    )
      throw stale();
    const ordinals = selected.map((key) => row.selection.indexOf(key) + 1).sort((a, b) => a - b);
    if (ordinals.includes(0)) throw stale();
    return { row, ordinals };
  }
  const before = await core.db.withTenant(tenant(req), (tx) => validated(tx, false));
  if (confirming.has(id)) throw stale();
  confirming.add(id);
  // No row lock while the restricted parser runs. A concurrent cancellation or
  // sign-out must be able to finish and win against the final live check.
  try {
    return await withSelectedLogins(userId, bytes, before.ordinals, (entries) =>
      withPrivateSession(core, req, (confirm) =>
        core.db.withTenant(tenant(req), async (tx) => {
          await lockOwner(tx, req);
          const { row, ordinals } = await validated(tx, true);
          if (
            ordinals.length !== entries.length ||
            entries.some((e, i) => e.ordinal !== ordinals[i]) ||
            Date.parse(row.profileExpiresAt) >
              Date.parse(row.createdAt) + (await deps.profileMaxDays(tx)) * 86400000
          )
            throw stale();
          await confirm(await keyImportAction(publicReceipt(row), selected));
          await deps.storeImportedSignIns(core, tx, id, sessionId, entries);
          const result = { created: entries.length, skipped: row.selection.length - entries.length };
          await core.audit.record(tx, {
            action: "key_import.confirmed",
            resourceType: "key_import",
            resourceId: id,
            metadata: result,
          });
          return result;
        }),
      ),
    );
  } catch (error) {
    if (error instanceof HttpError && [400, 403, 429].includes(error.statusCode)) throw error;
    // A database or seal failure might include protected parameters. Map it
    // locally after rollback, before handing any error to the request logger.
    throw stale();
  } finally {
    confirming.delete(id);
  }
}
