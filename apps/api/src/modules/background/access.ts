import type { ModelRef } from "@ocw/contracts";
import { type Tx, tenantOf } from "@ocw/db";
import type { FastifyRequest } from "fastify";
import type { Core } from "../../core";
import { notFound } from "../../lib/errors";
import { agentFacts, findAgent } from "../agent";
import type { PulseJudge } from "../ai-chat";
import type { InboxService } from "../approvals-inbox";
import { canCreate } from "../automation";
import type { MemoryService } from "../memory";
import { agentResource, type PermissionService } from "../organization";

export type BackgroundDeps = {
  core: Core;
  perms: PermissionService;
  req?: FastifyRequest;
  /** ADR-0198: whether the person has that whole day off (`YYYY-MM-DD`). HR answers, as that person. */
  away?: (tx: Tx, userId: string, day: string) => Promise<boolean>;
  /** ADR-0198: what waits for the person. Absent = a wake is told that it could not be read. */
  inbox?: InboxService;
  /** ADR-0198: the two small questions. Absent = nobody could be asked. */
  judgePulse?: PulseJudge;
  memory?: MemoryService | undefined;
  modelLabel?: ((ref: ModelRef) => string) | undefined;
};
/** Impersonation is unavailable, even for workspace managers. This is the same
 * personal bot and resolver used for scheduling. Jobs supply no request. */
export async function personalOwner(
  tx: Tx,
  { perms }: BackgroundDeps,
  agentId: string,
  req?: FastifyRequest,
) {
  const { organizationId, userId } = tenantOf(tx);
  if (!userId) return null;
  const bot = await findAgent(tx, agentId);
  if (bot?.scope !== "personal" || bot.ownerUserId !== userId || bot.status === "disabled") return null;
  const resource = agentResource(agentFacts(bot), userId);
  const allowed = req
    ? await perms.can(req, tx, "bot.read", resource)
    : (await perms.decide(tx, { kind: "user", userId }, "bot.read", resource)).allowed;
  if (!allowed || !(await canCreate(perms, tx, { userId, ...(req ? { req } : {}) }))) return null;
  return { organizationId, userId, agentId, bot };
}
export async function requireOwner(tx: Tx, deps: BackgroundDeps, agentId: string, req?: FastifyRequest) {
  const actor = await personalOwner(tx, deps, agentId, req);
  if (!actor) throw notFound();
  return actor;
}
