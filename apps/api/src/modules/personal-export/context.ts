import { type Tx, tenantOf } from "@ocw/db";
import { sql } from "drizzle-orm";
import type { Core } from "../../core";
import { conflict, forbidden, HttpError } from "../../lib/errors";
import type { ObjectStorage } from "../artifact";
import { createConversationAccess } from "../chat";
import type { MemoryService } from "../memory";
import { createPermissionService, userResource } from "../organization";

export const changed = () => conflict("The selection has changed. Choose the items again.", "export_changed");
export const unavailable = () =>
  new HttpError(503, "export_unavailable", "Personal exports are unavailable.");
export const tooLarge = () =>
  new HttpError(413, "export_too_large", "Choose fewer or smaller items for your export.");
export type ExportDeps = { memory: MemoryService; storage: ObjectStorage | null };
export function exportContext(core: Core, deps: ExportDeps) {
  const { storage, memory } = deps;
  // The worker installs the recovery and deletion sweep together with the
  // build queue. Integration fixtures drive both through Jobs.drain directly.
  if (!storage || (core.env.OCW_JOBS_WORKER !== "on" && core.env.NODE_ENV !== "test")) throw unavailable();
  return {
    core,
    storage,
    memory,
    access: createConversationAccess(core),
    perms: createPermissionService(core),
  };
}
export type ExportContext = ReturnType<typeof exportContext>;
export async function requireLiveOwner(ctx: Pick<ExportContext, "perms">, tx: Tx, worker = false) {
  const { userId, sessionId } = tenantOf(tx);
  if (
    !userId ||
    (!worker &&
      (!sessionId ||
        (await tx.execute(sql`select app.lock_review_session() as live`)).rows[0]?.live !== true))
  )
    throw forbidden();
  const decision = await ctx.perms.decide(
    tx,
    { kind: "user", userId },
    "account.manage",
    userResource(userId, userId),
  );
  if (!decision.allowed) throw forbidden();
  return userId;
}
