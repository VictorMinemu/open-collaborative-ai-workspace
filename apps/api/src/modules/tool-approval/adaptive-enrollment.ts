import { randomUUID } from "node:crypto";
import {
  type AdaptiveCandidate,
  AdaptiveDisclosure,
  type AdaptiveEnrollmentRequest,
  type AdaptiveNomination,
  adaptiveEnrollmentChoices,
  privateAction,
} from "@ocw/contracts";
import {
  adaptiveActivations,
  adaptiveFamilies as families,
  adaptiveNominations as invitations,
  adaptiveReviewers as roster,
  adaptiveRules as rules,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import type { Core } from "../../core";
import { reviewEvent } from "../../lib/delegation-boundary";
import { HttpError } from "../../lib/errors";
import { confirmPrivateAction } from "../identity";
import {
  type AdaptiveRuleRow,
  adaptiveAdmin,
  adaptiveChanged,
  adaptiveIdentity,
  adaptivePool,
  currentAdaptiveRule,
  digest,
  lockAdaptiveSources,
  noLookup,
  projectCandidate,
} from "./adaptive-identity";

const liveInvitation = and(
  isNull(invitations.endedAt),
  sql`${invitations.createdAt}>clock_timestamp()-interval '24 hours'`,
);
export async function nominateLookup(
  core: Core,
  tx: Tx,
  userId: string,
  body: AdaptiveNomination,
  id: string,
) {
  const { organizationId } = tenantOf(tx);
  await lockAdaptiveSources(tx, [userId]);
  const scope = {
    requesterId: userId,
    agentId: body.agentId,
    installationId: body.installationId,
    recordId: body.arguments.id,
  };
  const source = await adaptiveIdentity(core, tx, scope);
  if (source.mandatory) throw adaptiveChanged();
  const [prior] = await tx
    .select()
    .from(rules)
    .where(and(eq(rules.requesterId, userId), eq(rules.agentId, body.agentId), isNull(rules.endedAt)));
  if (prior) throw adaptiveChanged();
  await tx
    .update(invitations)
    .set({ endedAt: sql`clock_timestamp()` })
    .where(
      and(
        eq(invitations.requesterId, userId),
        eq(invitations.agentId, body.agentId),
        isNull(invitations.endedAt),
      ),
    );
  const [created] = await tx
    .insert(invitations)
    .values({ id, organizationId, ...scope })
    .returning();
  if (!created) throw adaptiveChanged();
  await core.audit.record(
    tx,
    reviewEvent("adaptive.enroll", {
      resourceId: id,
      requesterId: userId,
      agentId: body.agentId,
      targetId: body.installationId,
    }),
  );
  return projectCandidate(core, tx, created);
}
export async function invitationList(core: Core, tx: Tx, admin: boolean, viewer: string) {
  if (admin) await adaptiveAdmin(tx, viewer);
  const pending = await tx
    .select()
    .from(invitations)
    .where(and(liveInvitation, admin ? undefined : eq(invitations.requesterId, viewer)))
    .orderBy(asc(invitations.createdAt), asc(invitations.id))
    .limit(100);
  const items: AdaptiveCandidate[] = [];
  for (const row of pending) {
    try {
      items.push(await projectCandidate(core, tx, row));
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
    }
  }
  return { items };
}
export async function withdrawInvitation(core: Core, tx: Tx, user: string, id: string) {
  await lockAdaptiveSources(tx, [user]);
  const [removed] = await tx
    .update(invitations)
    .set({ endedAt: sql`clock_timestamp()` })
    .where(and(eq(invitations.id, id), eq(invitations.requesterId, user), isNull(invitations.endedAt)))
    .returning();
  if (!removed) throw noLookup();
  await core.audit.record(tx, reviewEvent("adaptive.revoke", { resourceId: id, requesterId: user }));
  return { ok: true as const };
}

function exactSelection(input: AdaptiveEnrollmentRequest, view: AdaptiveCandidate) {
  return (
    view.requester.id === input.requesterId &&
    view.agent.id === input.agentId &&
    view.installationId === input.installationId &&
    view.arguments.id === input.arguments.id &&
    view.revision === input.revision &&
    view.commitment === input.commitment
  );
}
export async function adaptiveEnrollment(
  core: Core,
  tx: Tx,
  req: FastifyRequest,
  input: AdaptiveEnrollmentRequest,
) {
  const { organizationId, userId } = tenantOf(tx);
  if (!userId) throw noLookup();
  await adaptiveAdmin(tx, userId);
  await lockAdaptiveSources(tx, [userId, input.requesterId, ...input.reviewers]);
  await adaptiveAdmin(tx, userId);
  const [n] = await tx
    .select()
    .from(invitations)
    .where(and(eq(invitations.id, input.nominationId), liveInvitation))
    .for("update");
  if (!n || !exactSelection(input, await projectCandidate(core, tx, n))) throw adaptiveChanged();
  const reviewers = await adaptivePool(tx, n.requesterId, input.reviewers);
  const choice = await adaptiveIdentity(core, tx, n);
  if (choice.mandatory) throw adaptiveChanged();
  const { requesterId, agentId } = n;
  // The policy and membership guards already serialize this pair. The app role
  // can read the family, but only the incident transition may advance its epoch.
  const [prior] = await tx
    .select()
    .from(families)
    .where(and(eq(families.requesterId, requesterId), eq(families.agentId, agentId)));
  const [last] = prior
    ? await tx
        .select()
        .from(rules)
        .where(eq(rules.familyId, prior.id))
        .orderBy(desc(rules.version))
        .limit(1)
        .for("update")
    : [];
  if (last && !last.endedAt) throw adaptiveChanged();
  const version = (last?.version ?? 0) + 1;
  const familyId = prior?.id ?? randomUUID(),
    ruleId = randomUUID();
  const reviewerDigest = digest(reviewers);
  const partitionDigest = digest([
    "adaptive.evidence",
    1,
    organizationId,
    familyId,
    prior?.epoch ?? 1,
    version,
    ruleId,
    n.id,
    input.revision,
    choice.atoms,
    reviewerDigest,
  ]);
  const disclosureDigest = digest([
    "adaptive.disclosure",
    1,
    partitionDigest,
    choice.public,
    choice.requester,
    choice.agent,
    reviewers,
    n.recordId,
  ]);
  const expected = await privateAction(
    "adaptive.enroll",
    organizationId,
    input.revision,
    adaptiveEnrollmentChoices(input),
  );
  await confirmPrivateAction(core, req, expected);
  const [claimed] = await tx
    .update(invitations)
    .set({ endedAt: sql`clock_timestamp()` })
    .where(and(eq(invitations.id, n.id), liveInvitation))
    .returning({ id: invitations.id });
  if (!claimed) throw adaptiveChanged();
  if (!prior) await tx.insert(families).values({ organizationId, id: familyId, requesterId, agentId });
  const [saved] = await tx
    .insert(rules)
    .values({
      organizationId,
      id: ruleId,
      requesterId,
      agentId,
      familyId,
      version,
      recordId: n.recordId,
      policyRevision: input.revision,
      enrolledBy: userId,
      ...choice.atoms,
      reviewerDigest,
      partitionDigest,
      disclosureDigest,
    })
    .returning();
  if (!saved) throw adaptiveChanged();
  await tx
    .insert(roster)
    .values(
      reviewers.map((person, i) => ({ organizationId, ruleId, reviewerId: person.id, position: i + 1 })),
    );
  await core.audit.record(
    tx,
    reviewEvent("adaptive.enroll", {
      resourceId: ruleId,
      requesterId,
      agentId,
      reviewerId: userId,
      revision: saved.revision,
    }),
  );
  return disclosure(saved, { ...choice, reviewers });
}

export function disclosure(row: AdaptiveRuleRow, identity: Awaited<ReturnType<typeof currentAdaptiveRule>>) {
  const { installation, operation, destination } = identity.public;
  return AdaptiveDisclosure.parse({
    ruleId: row.id,
    revision: row.revision,
    requester: identity.requester,
    agent: identity.agent,
    reviewers: identity.reviewers,
    installation,
    operation,
    destination,
    arguments: { id: row.recordId },
    commitment: row.disclosureDigest,
  });
}

export async function acceptDisclosure(
  core: Core,
  tx: Tx,
  body: Pick<AdaptiveDisclosure, "ruleId" | "revision" | "commitment">,
) {
  const { userId, sessionId } = tenantOf(tx);
  if (!userId || !sessionId) throw noLookup();
  await lockAdaptiveSources(tx, [userId]);
  const [row] = await tx
    .select()
    .from(rules)
    .where(and(eq(rules.id, body.ruleId), eq(rules.requesterId, userId)))
    .for("update");
  if (!row) throw noLookup();
  if (row.enrolledAt || row.revision !== body.revision || row.disclosureDigest !== body.commitment)
    throw adaptiveChanged();
  const live = await currentAdaptiveRule(core, tx, row);
  if (live.mandatory) throw adaptiveChanged();
  const [saved] = await tx
    .update(rules)
    .set({ enrolledAt: sql`clock_timestamp()`, ownerSessionId: sessionId, revision: row.revision + 1 })
    .where(
      and(eq(rules.id, row.id), isNull(rules.enrolledAt), isNull(rules.endedAt), isNull(rules.suspendedAt)),
    )
    .returning();
  if (!saved) throw adaptiveChanged();
  await core.audit.record(
    tx,
    reviewEvent("adaptive.enroll", {
      resourceId: row.id,
      requesterId: userId,
      agentId: row.agentId,
      revision: saved.revision,
    }),
  );
  return disclosure(saved, live);
}

export async function endAdaptiveRule(
  core: Core,
  tx: Tx,
  body: { ruleId: string; revision: number; activationId?: string },
) {
  const { userId } = tenantOf(tx);
  if (!userId) throw noLookup();
  await lockAdaptiveSources(tx, [userId]);
  const [row] = await tx.select().from(rules).where(eq(rules.id, body.ruleId)).for("update");
  if (!row) throw noLookup();
  if (userId !== row.requesterId) await adaptiveAdmin(tx, userId);
  if (row.endedAt || row.revision !== body.revision) throw adaptiveChanged();
  const [active] = await tx
    .select({ id: adaptiveActivations.id })
    .from(adaptiveActivations)
    .where(and(eq(adaptiveActivations.ruleId, row.id), isNull(adaptiveActivations.endedAt)));
  if (body.activationId && body.activationId !== active?.id) throw adaptiveChanged();
  if (active) {
    const result = await tx.execute(
      sql`select app.undo_adaptive(${row.id},${row.revision},${active.id}) as undone`,
    );
    if (result.rows[0]?.undone !== true) throw adaptiveChanged();
  }
  if (body.activationId) {
    await core.audit.record(
      tx,
      reviewEvent("adaptive.revoke", {
        resourceId: body.activationId,
        requesterId: row.requesterId,
        agentId: row.agentId,
        targetId: row.id,
        revision: row.revision,
      }),
    );
    return { ok: true as const };
  }
  await tx
    .update(rules)
    .set({ endedAt: sql`clock_timestamp()`, revision: row.revision + 1 })
    .where(eq(rules.id, row.id));
  await core.audit.record(
    tx,
    reviewEvent("adaptive.revoke", {
      resourceId: row.id,
      requesterId: row.requesterId,
      agentId: row.agentId,
      revision: body.revision + 1,
    }),
  );
  return { ok: true as const };
}
