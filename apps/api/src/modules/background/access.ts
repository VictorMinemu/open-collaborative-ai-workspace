import { type Tx, tenantOf } from "@ocw/db";
import type { FastifyRequest } from "fastify";
import type { Core } from "../../core";
import { notFound } from "../../lib/errors";
import { agentFacts, findAgent } from "../agent";
import { canCreate } from "../automation";
import { agentResource, type PermissionService } from "../organization";

export type BackgroundDeps = {
  core: Core;
  perms: PermissionService;
  req?: FastifyRequest;
  /** ADR-0198: whether the person has that whole day off (`YYYY-MM-DD`). HR answers, as that person. */
  away?: (tx: Tx, userId: string, day: string) => Promise<boolean>;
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
