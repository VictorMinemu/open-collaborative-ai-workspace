import { browserContexts as pages, browserSigninRequests as requests, type Tx } from "@ocw/db";
import { and, asc, eq, isNotNull, isNull, lte } from "drizzle-orm";
import type { Core } from "../../core";
import type { SandboxdClient } from "../sandbox";
import { auditClosed, closeContext } from "./contexts";
import { deliverPrivateClose } from "./private-close";

export async function endPrivatePage(
  tx: Tx,
  core: Core,
  client: SandboxdClient | null,
  contextId: string,
  generation: string,
  handedBack = false,
) {
  const [row] = await tx
    .select({ id: pages.id })
    .from(pages)
    .where(and(eq(pages.id, contextId), eq(pages.privateGeneration, generation), isNull(pages.closedAt)))
    .for("update");
  if (!row) return false;
  const reason = handedBack ? "closed_by_bot" : "access_lost";
  const ended = await closeContext(tx, contextId, reason);
  if (!ended) return false;
  await auditClosed(tx, core, ended, reason, handedBack ? { replaced: true } : {});
  await deliverPrivateClose(tx, core, client, ended);
  return true;
}

export async function stopPrivateSignIns(tx: Tx, core: Core, client: SandboxdClient | null, eventId: string) {
  const rows = await tx
    .select({ contextId: pages.id, generation: pages.privateGeneration })
    .from(pages)
    .innerJoin(requests, eq(requests.contextId, pages.id))
    .where(and(eq(requests.eventId, eventId), isNotNull(pages.privateGeneration), isNull(pages.closedAt)))
    .orderBy(asc(pages.id));
  for (const row of rows)
    if (row.generation) await endPrivatePage(tx, core, client, row.contextId, row.generation);
}

export async function expirePrivateLeases(tx: Tx, core: Core, client: SandboxdClient | null, now: number) {
  const rows = await tx
    .select({ contextId: pages.id, generation: pages.privateGeneration })
    .from(pages)
    .where(
      and(
        isNotNull(pages.privateGeneration),
        isNull(pages.closedAt),
        lte(pages.leaseExpiresAt, new Date(now).toISOString()),
      ),
    )
    .orderBy(asc(pages.id))
    .limit(200)
    .for("update");
  let count = 0;
  for (const row of rows)
    if (row.generation && (await endPrivatePage(tx, core, client, row.contextId, row.generation))) count++;
  return count;
}
