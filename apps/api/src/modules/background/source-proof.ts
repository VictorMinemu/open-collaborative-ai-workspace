import { Id, SourceProof, SourceProofCommand } from "@ocw/contracts";
import {
  coordinationCases as cases,
  orgMembers,
  coordinationSourceProofs as proofs,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, eq, isNull, or } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { type App, tenant } from "../../core";
import { conflict, notFound } from "../../lib/errors";
import { type BackgroundDeps, personalOwner } from "./access";
import { resolveSource } from "./sources";

const stale = () => conflict("The request or source changed. Review it again.");
async function check(
  tx: Tx,
  deps: BackgroundDeps,
  req: FastifyRequest,
  caseId: string,
  cmd?: SourceProofCommand,
): Promise<SourceProof> {
  const { organizationId, userId } = tenantOf(tx);
  if (!userId) throw notFound();
  await deps.perms.assertCan(req, tx, "member.read");
  await deps.perms.assertCan(req, tx, "channel.read");
  const writing = cmd && cmd.action !== "preview";
  if (writing && cmd.action === "bind") await deps.perms.assertCan(req, tx, "channel.post");
  // Serialize first binds with each other and case decisions, including when no proof exists yet.
  const query = tx
    .select()
    .from(cases)
    .where(
      and(
        eq(cases.id, caseId),
        eq(cases.kind, "request"),
        or(eq(cases.senderId, userId), eq(cases.recipientId, userId)),
      ),
    );
  const [item] = writing ? await query.for("update") : await query.for("share");
  if (!item) throw notFound();
  const caseVersion = item.version;
  const [prior] = await tx
    .select()
    .from(proofs)
    .where(and(eq(proofs.caseId, caseId), eq(proofs.userId, userId)));
  const version = prior?.version ?? 0;
  if (cmd && (cmd.caseVersion !== caseVersion || ("version" in cmd && cmd.version !== version)))
    throw stale();
  const audit = async (action: string) =>
    deps.core.audit.record(tx, {
      action: `coordination.source_${action}`,
      agentId: cmd && "agentId" in cmd ? cmd.agentId : (prior?.agentId ?? null),
      resourceType: "coordination_case",
      resourceId: caseId,
      metadata: { caseVersion, version: version + 1 },
    });
  if (cmd?.action === "withdraw") {
    // Forget the reference even if the agent, other participant or original grant is no longer live.
    if (!prior?.sourceId) throw stale();
    await tx
      .update(proofs)
      .set({
        sourceKind: null,
        sourceId: null,
        sourceVersion: null,
        caseVersion,
        version: version + 1,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(proofs.id, prior.id));
    await audit("withdrawn");
    return { status: "unbound", version: version + 1, caseVersion };
  }
  const source =
    cmd?.source ??
    (prior?.sourceKind && prior.sourceId ? { kind: prior.sourceKind, id: prior.sourceId } : null);
  const agentId = cmd?.agentId ?? prior?.agentId;
  if (!source || !agentId) return { status: "unbound", version, caseVersion };
  const other = item.senderId === userId ? item.recipientId : item.senderId;
  const [active] = await tx
    .select({ id: orgMembers.userId })
    .from(orgMembers)
    .where(and(eq(orgMembers.userId, other), isNull(orgMembers.deactivatedAt)))
    .for("share");
  const fact =
    active &&
    item.state !== "withdrawn" &&
    item.state !== "declined" &&
    (await personalOwner(tx, deps, agentId, req))
      ? await resolveSource(tx, deps, agentId, source, { lock: true })
      : null;
  if (!fact) {
    if (cmd) throw notFound();
    return { status: "unavailable", version, caseVersion };
  }
  // Never look up the old inbound event by id. That would keep returning a historic success
  // even after a newer event became authoritative. Resolve the live head on every request.
  const sourceVersion = fact.reference?.version ?? null;
  const observation = { source: { ...source, label: fact.label }, sourceVersion, caseVersion };
  const status = fact.matched ? "observed" : "pending";
  if (!cmd)
    return {
      ...observation,
      version,
      status:
        prior?.caseVersion === caseVersion && prior.sourceVersion === sourceVersion ? status : "changed",
    };
  if (cmd.action === "preview") return { ...observation, version, status };
  if (sourceVersion !== cmd.sourceVersion || fact.matched !== cmd.matched) throw stale();
  const values = {
    organizationId,
    userId,
    caseId,
    caseVersion,
    agentId,
    sourceKind: source.kind,
    sourceId: source.id,
    sourceVersion,
    version: version + 1,
    updatedAt: new Date().toISOString(),
  };
  if (prior) await tx.update(proofs).set(values).where(eq(proofs.id, prior.id));
  else await tx.insert(proofs).values(values);
  await audit("bound");
  return { ...observation, version: version + 1, status };
}
export function registerSourceProof(app: App, deps: BackgroundDeps) {
  const path = "/coordination/:id/source-proof";
  const user = { config: { authz: "user" as const }, preHandler: [deps.core.identity.requireUser] };
  const schema = { tags: ["background"], params: z.strictObject({ id: Id }), response: { 200: SourceProof } };
  app.get(path, { ...user, schema }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    return deps.core.db.withTenant(tenant(req), (tx) => check(tx, deps, req, req.params.id));
  });
  app.post(path, { ...user, schema: { ...schema, body: SourceProofCommand } }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    return deps.core.db.withTenant(tenant(req), (tx) => check(tx, deps, req, req.params.id, req.body));
  });
}
