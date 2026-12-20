import type { UpdateWorkSessionParticipantRequest, WorkSessionParticipant } from "@ocw/contracts";
import { type Tx, workSessionParticipants } from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { authOf, type Core } from "../../core";
import { conflict, forbidden, HttpError, notFound } from "../../lib/errors";
import type { PermissionService, ResourceFacts } from "../organization";
import { sessionFacts } from "./facts";
import { awaitingHandoff, reviewedHandoff } from "./launch-context";
import type { SessionRow, WorkSessionService } from "./service";

/**
 * The route holds the same session lock as transfer, visibility and dispatch. The principal is
 * the named member of this session, never a conversation member, role or client-selected kind.
 */
export async function setParticipantTemplate(
  req: FastifyRequest,
  tx: Tx,
  deps: { core: Core; perms: PermissionService; svc: WorkSessionService },
  s: SessionRow,
  facts: ResourceFacts,
  userId: string,
  input: UpdateWorkSessionParticipantRequest,
): Promise<WorkSessionParticipant | HttpError> {
  const { core, perms, svc } = deps;
  const actor = authOf(req);
  // Read was asserted under the lock. Full control is an exact grant on this resource (ADR-0079).
  await perms.assertCan(req, tx, "work_session.visibility", facts);
  await perms.assertCan(req, tx, "work_session.full_control", facts);
  if (s.folderPreparationId) throw forbidden("This folder has a fixed audience.", "folder_private");

  const target = await sessionFacts(tx, userId, s);
  const read = await perms.decide(tx, { kind: "user", userId }, "work_session.read", target);
  if (!read.allowed) throw notFound("Participant not found");

  const audit = (result: "success" | "denied", revision?: number) =>
    core.audit.record(tx, {
      action: "work_session.participant_template_changed",
      actorKind: "user",
      actorId: actor.userId,
      userId,
      resourceType: "work_session",
      resourceId: s.id,
      sessionId: s.id,
      deviceId: s.deviceId,
      clientKind: actor.clientKind,
      result,
      metadata: revision === undefined ? {} : { revision },
    });
  if (
    facts.sessionSourcePermissions &&
    (await reviewedHandoff(tx, s.id)) &&
    (input.template !== "viewer" || (await awaitingHandoff(tx, s.id)))
  ) {
    await audit("denied");
    return forbidden("This session has reviewed participant permissions.", "launch_bound");
  }
  if (userId === actor.userId.toLowerCase() || target.relations.has("device_owner")) {
    await audit("denied");
    return forbidden("This participant is protected.", "participant_protected");
  }
  // An administrator's exceptional read is not participation in the session.
  if (!target.relations.has("viewer") && !target.relations.has("creator"))
    throw notFound("Participant not found");

  const p = workSessionParticipants;
  const current = and(
    eq(p.organizationId, s.organizationId),
    eq(p.workSessionId, s.id),
    eq(p.principalKind, "user"),
    eq(p.principalId, userId),
    isNull(p.retiredAt),
  );
  const [prior] = await tx.select({ revision: p.revision }).from(p).where(current);
  const currentRevision = prior?.revision ?? 0;
  if (currentRevision !== input.expectedRevision) {
    await audit("denied", currentRevision);
    return new HttpError(
      409,
      "participant_changed",
      "This assignment changed. Review the current revision.",
      {
        currentRevision,
      },
    );
  }
  if (prior) {
    const retired = await tx
      .update(p)
      .set({ retiredAt: sql`clock_timestamp()` })
      .where(and(current, eq(p.revision, prior.revision)));
    if (retired.rowCount !== 1) throw conflict("This assignment changed.", "participant_changed");
  }
  const revision = currentRevision + 1;
  // Only these columns are insertable. The database owns both timestamps and the typed foreign keys.
  await tx.execute(sql`
    insert into app.work_session_participants
      (organization_id, work_session_id, principal_kind, principal_id, template, assigned_by, revision)
    values (${s.organizationId}, ${s.id}, 'user', ${userId}, ${input.template}, ${actor.userId}, ${revision})`);
  await audit("success", revision);
  // The shared invalidation carries only the session ID. Delivery reloads each reader after commit.
  await svc.emitAccessChange(tx, s.id);
  return { sessionId: s.id, userId, template: input.template, revision };
}
