import { randomUUID } from "node:crypto";
import { Id, ReviewRevision } from "@ocw/contracts";
import type { TenantCtx, Tx } from "@ocw/db";
import type { FastifyRequest } from "fastify";
import { type App, authOf, type Core } from "../core";
import type { AuditEventInput } from "../modules/audit";
import { HttpError } from "./errors";

type ReviewAction =
  | "delegation.rule"
  | "delegation.request"
  | "delegation.confirm"
  | "delegation.revoke"
  | "delegation.propose"
  | "delegation.apply"
  | "adaptive.preview"
  | "adaptive.enroll"
  | "adaptive.activate"
  | "adaptive.revoke"
  | "adaptive.claim"
  | "adaptive.hold"
  | "adaptive.report"
  | "adaptive.outcome"
  | "transfer.preview"
  | "transfer.confirm"
  | "transfer.cancel"
  | "file_share.preview"
  | "file_share.confirm"
  | "file_share.revoke"
  | "file_share.read"
  | "file_share.write"
  | "public_files.policy"
  | "public_files.preview"
  | "public_files.issue"
  | "public_files.revoke"
  | "public_files.read"
  | "personal_export.request"
  | "personal_export.cancel"
  | "personal_export.build"
  | "personal_export.issue"
  | "personal_export.download"
  | "personal_export.delete";

type ReviewIds = {
  resourceId: string;
  revision?: number;
  requesterId?: string;
  agentId?: string;
  reviewerId?: string;
  targetId?: string;
  eventId?: string;
  deviceId?: string;
  correlationId?: string;
};
const identifier = (value?: string) => (value === undefined ? null : Id.parse(value));

/** Allowlisted facts only. The transaction supplies the acting person, session and organization. */
export function reviewEvent(action: ReviewAction, ids: ReviewIds) {
  return {
    action,
    resourceType: action.split(".")[0] ?? "review",
    resourceId: Id.parse(ids.resourceId),
    agentId: identifier(ids.agentId),
    deviceId: identifier(ids.deviceId),
    metadata: {
      correlationId: Id.parse(ids.correlationId ?? randomUUID()),
      requesterId: identifier(ids.requesterId),
      reviewerId: identifier(ids.reviewerId),
      targetId: identifier(ids.targetId),
      eventId: identifier(ids.eventId),
      revision: ids.revision === undefined ? null : ReviewRevision.parse(ids.revision),
    },
  } satisfies AuditEventInput;
}

/** Success belongs to the owner's transaction. Failures use a new one after every write and callback rolled back. */
export async function auditedChange<T>(
  core: Pick<Core, "db" | "audit">,
  ctx: TenantCtx,
  event: ReturnType<typeof reviewEvent>,
  apply: (tx: Tx) => Promise<T>,
): Promise<T> {
  try {
    return await core.db.withTenant(ctx, apply);
  } catch (error) {
    const failed = !(error instanceof HttpError) || error.statusCode >= 500;
    const reason = failed ? "unavailable" : error.statusCode === 409 ? "changed" : "denied";
    await core.db.withTenant(ctx, (tx) =>
      core.audit.record(tx, {
        ...event,
        result: failed ? "error" : "denied",
        metadata: { ...event.metadata, reason },
      }),
    );
    throw error;
  }
}

/** Redis-backed per-person budgets are shared across all private review entry points.
 * Call after requireUser. Declines, cancellation and removal never need a new challenge. */
export function reviewRateLimit(app: App, kind: "preview" | "confirm") {
  const consume = app.createRateLimit({
    max: kind === "preview" ? 30 : 10,
    timeWindow: 60_000,
    keyGenerator: (req: FastifyRequest) => {
      const { organizationId, userId } = authOf(req);
      return `review:${kind}:${organizationId}:${userId}`;
    },
  });
  return async (req: FastifyRequest) => {
    const verdict = await consume(req);
    if (!verdict.isAllowed && verdict.isExceeded)
      throw new HttpError(429, "review_limit", "Wait a minute before trying again.");
  };
}
