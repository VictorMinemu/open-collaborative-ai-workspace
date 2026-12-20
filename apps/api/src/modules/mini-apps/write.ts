import {
  changeAppRow,
  checkedAppRow,
  MiniAppChange,
  type MiniAppConfirmation,
  type MiniAppReceipt,
  type MiniAppScope,
} from "@ocw/contracts";
import { miniAppDocuments as documents, type Tx, tenantOf } from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import { HttpError } from "../../lib/errors";
import { type BoardBroadcastClaim, writeMiniAppBoard } from "../chat";
import { activeCollection, lockApp, lockAppSources, resolveMiniAppAccess } from "./access";
import type { MiniAppActor } from "./authority";
import { boardContext, boardOf } from "./board";
import { appAudit, appFailure, type MiniApps, unavailable } from "./context";
import { documentBytes } from "./quota";
import { mutationTicket } from "./receipts";
import { notifyDocumentChange } from "./streams";

export const rowConflict = () =>
  new HttpError(409, "mini_app_conflict", "This entry changed. Open it again.");
const invalid = () => new HttpError(400, "mini_app_invalid", "Check your entries.");

/** The only member document writer. The row, immutable authorship, quota delta,
 * revision, audit and replay receipt all commit or all roll back. */
export async function mutateMiniApp(
  tx: Tx,
  ctx: MiniApps,
  actor: MiniAppActor,
  scope: MiniAppScope,
  raw: MiniAppChange,
  confirmation: MiniAppConfirmation,
  broadcast?: BoardBroadcastClaim,
): Promise<MiniAppReceipt> {
  const parsed = MiniAppChange.safeParse(raw);
  if (!parsed.success) throw invalid();
  const call = parsed.data;
  const before = await lockAppSources(tx, ctx, actor, scope, call.alias);
  await lockApp(tx, scope.appId);
  const access = await resolveMiniAppAccess(tx, ctx, actor, scope);
  if (before && before !== access.accessHash) throw unavailable();
  const operation =
    call.op === "ocw.db.create" ? "create" : call.op === "ocw.db.delete" ? "delete" : "update";
  const c = activeCollection(access, call.alias, operation);
  if (c.source.kind === "submissions") throw unavailable();
  const ticket = await mutationTicket(tx, access, c.id, call, confirmation);
  if (ticket.replay) return ticket.replay;
  const { appId, releaseId } = scope;
  const key = { organizationId: tenantOf(tx).organizationId, appId, collectionId: c.id };
  const returning = { id: documents.id, version: documents.version };
  try {
    let result: { id: string; version: number } | undefined;
    if (c.source.kind === "board") {
      const { original, expected } = boardOf(access, c.alias);
      result = await writeMiniAppBoard(
        tx,
        boardContext(ctx),
        actor,
        original,
        expected,
        call,
        confirmation.id,
        broadcast,
      );
    } else if (call.op === "ocw.db.create") {
      if (Object.keys(call.values).some((k) => !c.fields.some((f) => f.id === k && f.writable)))
        throw invalid();
      const body = checkedAppRow(c, call.values, true);
      if (!body) throw invalid();
      [result] = await tx
        .insert(documents)
        .values({ ...key, authorId: actor.userId, body, bytes: documentBytes(body) })
        .returning(returning);
    } else {
      const match = and(
        eq(documents.appId, appId),
        eq(documents.collectionId, c.id),
        eq(documents.id, call.id),
        c.mode === "shared" ? undefined : eq(documents.authorId, actor.userId),
      );
      const [old] = await tx.select().from(documents).where(match).for("update");
      if (!old) throw unavailable();
      if (old.version !== call.version) throw rowConflict();
      const exact = and(match, eq(documents.version, call.version));
      if (call.op === "ocw.db.delete") {
        [result] = await tx.delete(documents).where(exact).returning(returning);
      } else {
        const current = checkedAppRow(c, old.body);
        if (!current) throw unavailable();
        const body = changeAppRow(c, current, call.values, call.unset);
        if (!body) throw invalid();
        [result] = await tx
          .update(documents)
          .set({
            version: old.version + 1,
            body,
            bytes: documentBytes(body),
            updatedAt: sql`clock_timestamp()`,
          })
          .where(exact)
          .returning(returning);
      }
    }
    if (!result) throw unavailable();
    const receipt: MiniAppReceipt = { kind: "saved", ...result };
    await ticket.record(receipt);
    if (c.source.kind === "documents") await notifyDocumentChange(tx, ctx, appId, c);
    await appAudit(tx, ctx, actor, "row_" + operation, appId, {
      releaseId,
      collectionId: c.id,
      rowId: receipt.id,
      requestId: confirmation.id,
    });
    return receipt;
  } catch (error) {
    appFailure(error);
  }
}
