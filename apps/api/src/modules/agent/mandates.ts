import { randomUUID } from "node:crypto";
import {
  canonicalJson,
  DELEGATION_LIMITS,
  DelegationMandate,
  DelegationSelection,
  delegationConfirmationChoices,
  privateAction,
  type RequestDelegation,
  ReviewLabel,
} from "@ocw/contracts";
import { agents, delegatedMandates as mandates, orgMembers, orgUnits, type Tx, tenantOf } from "@ocw/db";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { authOf, type Core } from "../../core";
import { sha256Hex } from "../../lib/crypto";
import { reviewEvent } from "../../lib/delegation-boundary";
import { badRequest, conflict, forbidden, notFound } from "../../lib/errors";
import { confirmPrivateAction } from "../identity";
import {
  type DelegatedAuthority,
  delegationController,
  delegationPolicyRevision,
  resolveDelegatedAuthority,
} from "../organization";

type Row = typeof mandates.$inferSelect;
const stale = () => conflict("Review the current pairing before continuing.", "delegation_changed");
const label = (value: string | undefined, fallback: string) => ReviewLabel.safeParse(value).data ?? fallback;
const selection = (row: Row) =>
  DelegationSelection.parse(
    row.operation === "create"
      ? { operation: "create", unitId: row.unitId }
      : { operation: "configure", targetId: row.targetId },
  );

async function context(tx: Tx, row: Row) {
  const access = await resolveDelegatedAuthority(tx, {
    requesterId: row.requesterId,
    agentId: row.agentId,
    selection: selection(row),
  });
  const [locked] = await tx.select().from(mandates).where(eq(mandates.id, row.id)).for("update");
  if (!locked) throw notFound();
  if (row.revision !== locked.revision) throw stale();
  return { row: locked, access };
}
async function dbNow(tx: Tx) {
  const result = await tx.execute(
    sql`select floor(extract(epoch from clock_timestamp())*1000)::bigint as ms`,
  );
  return Number(result.rows[0]?.ms);
}

async function project(tx: Tx, row: Row, access: DelegatedAuthority, admin: boolean) {
  const [person] = await tx
    .select({ name: orgMembers.displayName })
    .from(orgMembers)
    .where(eq(orgMembers.userId, row.requesterId));
  const [actor] = await tx
    .select({ name: agents.name })
    .from(agents)
    .where(
      and(
        eq(agents.id, row.agentId),
        eq(agents.ownerUserId, row.requesterId),
        eq(agents.scope, "personal"),
        isNull(agents.deletedAt),
      ),
    );
  let scopeName = "This organization";
  if (!access.eligible || row.unitId !== access.unitId) scopeName = "Scope unavailable";
  else if (row.targetId) {
    const [target] = await tx
      .select({ name: agents.name })
      .from(agents)
      .where(and(eq(agents.id, row.targetId), eq(agents.scope, "team"), isNull(agents.deletedAt)));
    scopeName = label(target?.name, "Team bot");
  } else if (row.unitId) {
    const [unit] = await tx.select({ name: orgUnits.name }).from(orgUnits).where(eq(orgUnits.id, row.unitId));
    scopeName = label(unit?.name, "Team");
  }
  const [unit] =
    row.targetId && row.unitId && access.eligible && row.unitId === access.unitId
      ? await tx.select({ name: orgUnits.name }).from(orgUnits).where(eq(orgUnits.id, row.unitId))
      : [];
  const expired = !row.endedAt && new Date(row.expiresAt).getTime() <= (await dbNow(tx));
  const publicFacts = {
    id: row.id,
    revision: row.revision,
    requester: { id: row.requesterId, name: label(person?.name, "Member") },
    actor: { id: row.agentId, name: label(actor?.name, "Personal bot") },
    selection: selection(row),
    scopeName,
    ...(unit ? { unitName: label(unit.name, "Team") } : {}),
    unitId: row.unitId,
    fields: row.fields,
    expiresAt: new Date(row.expiresAt).toISOString(),
    status: expired ? "expired" : row.status,
    permissionsReady: !expired && !row.endedAt && access.canConfirm && row.unitId === access.unitId,
  };
  return DelegationMandate.parse({
    ...publicFacts,
    commitment: sha256Hex(
      canonicalJson(["delegation.review", 1, row.organizationId, publicFacts, access.digest]),
    ),
    permissions: admin ? access.permissions : [],
  });
}
export async function listMandates(tx: Tx, review: boolean) {
  const user = tenantOf(tx).userId;
  if (!user || (review && !(await delegationController(tx, user)))) throw forbidden();
  const visible = await tx
    .select()
    .from(mandates)
    .where(review ? undefined : eq(mandates.requesterId, user))
    .orderBy(sql`${mandates.endedAt} is null desc`, desc(mandates.createdAt), desc(mandates.id))
    .limit(100);
  const items: DelegationMandate[] = [];
  for (const row of visible) {
    const access = await resolveDelegatedAuthority(tx, {
      requesterId: row.requesterId,
      agentId: row.agentId,
      selection: selection(row),
    });
    items.push(await project(tx, row, access, review));
  }
  return { items };
}

export async function requestMandate(
  core: Core,
  tx: Tx,
  req: FastifyRequest,
  body: RequestDelegation,
  id = randomUUID(),
) {
  const { userId: requesterId, organizationId, sessionId } = authOf(req);
  const { agentId, selection: requested, fields } = body;
  const access = await resolveDelegatedAuthority(tx, { requesterId, agentId, selection: requested });
  if (!access.eligible) throw notFound();
  const now = await dbNow(tx),
    until = new Date(body.expiresAt).getTime();
  if (!(until > now && until <= now + DELEGATION_LIMITS.days * 86400000))
    throw badRequest("Choose an expiry within 30 days.", "invalid_expiry");
  const targetId = requested.operation === "configure" ? requested.targetId : null;
  const open = await tx
    .select()
    .from(mandates)
    .where(
      and(
        eq(mandates.requesterId, requesterId),
        eq(mandates.agentId, agentId),
        inArray(mandates.status, ["requested", "active"]),
        sql`${mandates.expiresAt}>clock_timestamp()`,
      ),
    );
  if (
    open.length >= DELEGATION_LIMITS.pending ||
    open.some(
      (m) => m.operation === requested.operation && m.unitId === access.unitId && m.targetId === targetId,
    )
  )
    throw stale();
  const [row] = await tx
    .insert(mandates)
    .values({
      id,
      organizationId,
      requesterId,
      agentId,
      operation: requested.operation,
      unitId: access.unitId,
      targetId,
      fields,
      sessionId,
      policyRevision: await delegationPolicyRevision(tx),
      expiresAt: new Date(until).toISOString(),
      createdAt: sql`clock_timestamp()`,
    })
    .returning();
  if (!row) throw stale();
  await core.audit.record(
    tx,
    reviewEvent("delegation.request", {
      resourceId: id,
      requesterId,
      agentId,
      revision: row.revision,
      targetId: targetId ?? access.unitId ?? organizationId,
    }),
  );
  return project(tx, row, access, false);
}

export async function decideMandate(
  core: Core,
  tx: Tx,
  req: FastifyRequest,
  input: {
    id: string;
    revision: number;
    operation: "confirm" | "decline" | "revoke";
    commitment?: string;
  },
) {
  const { userId } = authOf(req);
  const review = input.operation !== "revoke";
  const controller = await delegationController(tx, userId);
  if (review && !controller) throw forbidden();
  const [candidate] = await tx.select().from(mandates).where(eq(mandates.id, input.id));
  if (!candidate || (!controller && candidate.requesterId !== userId)) throw notFound();
  const { row, access } = await context(tx, candidate);
  if ((review || row.requesterId !== userId) && !(await delegationController(tx, userId))) throw forbidden();
  if (row.revision !== input.revision || row.endedAt || (review && row.status !== "requested")) throw stale();
  let changed: Partial<typeof mandates.$inferInsert>;
  if (input.operation === "confirm") {
    const current = await project(tx, row, access, true);
    if (!access.digest || !current.permissionsReady || current.commitment !== input.commitment) throw stale();
    const policyRevision = await delegationPolicyRevision(tx);
    const action = await privateAction(
      "delegation.confirm",
      row.id,
      row.revision,
      delegationConfirmationChoices(current),
    );
    await confirmPrivateAction(core, req, action);
    changed = { status: "active", confirmedBy: userId, authorityDigest: access.digest, policyRevision };
  } else {
    changed = { status: input.operation === "decline" ? "declined" : "revoked" };
  }
  const [updated] = await tx
    .update(mandates)
    .set({ ...changed, revision: row.revision + 1 })
    .where(
      and(
        eq(mandates.id, row.id),
        eq(mandates.revision, input.revision),
        isNull(mandates.endedAt),
        input.operation === "confirm" ? sql`${mandates.expiresAt}>clock_timestamp()` : undefined,
      ),
    )
    .returning();
  if (!updated) throw stale();
  await core.audit.record(
    tx,
    reviewEvent(input.operation === "confirm" ? "delegation.confirm" : "delegation.revoke", {
      resourceId: row.id,
      agentId: row.agentId,
      requesterId: row.requesterId,
      reviewerId: userId,
      revision: updated.revision,
      targetId: row.targetId ?? row.unitId ?? row.organizationId,
    }),
  );
  return project(tx, updated, access, controller && review);
}

/** A proposal never guesses a scope or inherits another pair's rights. Re-read the
 * exact mandate under the same authority locks on both sides of human review. */
export async function activeMandate(
  tx: Tx,
  requesterId: string,
  agentId: string,
  scope: DelegationSelection,
  id?: string,
) {
  const [candidate] = await tx
    .select()
    .from(mandates)
    .where(
      and(
        eq(mandates.requesterId, requesterId),
        eq(mandates.agentId, agentId),
        eq(mandates.status, "active"),
        eq(mandates.operation, scope.operation),
        scope.operation === "configure"
          ? eq(mandates.targetId, scope.targetId)
          : scope.unitId
            ? eq(mandates.unitId, scope.unitId)
            : isNull(mandates.unitId),
        sql`${mandates.expiresAt} > clock_timestamp()`,
        id ? eq(mandates.id, id) : undefined,
      ),
    );
  if (!candidate) throw stale();
  const access = await resolveDelegatedAuthority(tx, {
    requesterId,
    agentId,
    selection: scope,
    mandateId: candidate.id,
  });
  if (
    !access.allowed ||
    !access.digest ||
    !candidate.authorityDigest ||
    candidate.authorityDigest !== access.digest
  )
    throw stale();
  const mandate = await project(tx, candidate, access, false);
  if (!mandate.permissionsReady || mandate.status !== "active") throw stale();
  return { mandate, policyRevision: await delegationPolicyRevision(tx), now: await dbNow(tx) };
}
