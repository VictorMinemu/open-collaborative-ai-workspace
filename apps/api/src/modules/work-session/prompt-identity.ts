import { createHash, createHmac, randomUUID } from "node:crypto";
import { ClientKind, canonicalJson, Id } from "@ocw/contracts";
import {
  workPromptOperations as operations,
  type Tx,
  tenantOf,
  workPrompts,
  workSessionAdmissions,
} from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import { safeEqual } from "../../lib/crypto";
import { badRequest, conflict } from "../../lib/errors";
import type { AuditService } from "../audit";
import type { WorkSessionActor, WorkSessionStartDeps } from "./start";

type StoredPrompt = typeof workPrompts.$inferSelect;

/** This private command commitment survives retries. No selected names or text are needed in the outbox. */
export function referenceIdentity(p: StoredPrompt, audience: string[]) {
  return createHash("sha256")
    .update(
      canonicalJson({
        organizationId: p.organizationId,
        sessionId: p.workSessionId,
        promptId: p.id,
        author: p.authorUserId,
        operationId: p.operationId,
        version: p.version,
        body: p.body,
        refs: p.hostFileRefs,
        audience,
      }),
    )
    .digest("hex");
}

/** The queue identity is immutable. Never project prompt text, grant details,
 * command payloads, filenames or raw provider diagnostics into the audit log. */
export function promptIdentity(p: StoredPrompt) {
  return {
    promptId: p.id,
    authorUserId: p.authorUserId,
    ...(p.authorAgentId ? { authorAgentId: p.authorAgentId } : {}),
    ...(p.proposedByAgentId ? { proposedByAgentId: p.proposedByAgentId } : {}),
    operationId: p.operationId,
    clientKind: p.clientKind,
    originSource: p.originSource,
    originDeviceId: p.originSource === "verified_device" ? p.originDeviceId : null,
    executionDeviceId: p.executionDeviceId,
    createdAt: new Date(p.createdAt).toISOString(),
    requestedMode: p.requestedMode,
    executionMode: p.executionMode,
    status: p.status,
    workSessionId: p.workSessionId,
  };
}

export function attempt(p: StoredPrompt) {
  const g = p.executionGrant;
  if (
    !g ||
    g.organizationId !== p.organizationId ||
    g.sessionId !== p.workSessionId ||
    g.promptId !== p.id ||
    g.payerId !== p.authorUserId ||
    g.actorId !== (p.authorAgentId ?? p.authorUserId) ||
    (p.executionDeviceId !== null && p.executionDeviceId !== g.deviceId)
  )
    return null;
  return Id.safeParse(g.id).data ?? null;
}

/** On existing dispatch records requestedMode denotes the permission cap.
 * Preserve it there and name the requested delivery separately. */
export function transitionIdentity(p: StoredPrompt) {
  return {
    ...promptIdentity(p),
    ...(p.authorAgentId ? { sponsorUserId: p.authorUserId } : {}),
    requestedDelivery: p.requestedMode,
    version: p.version,
    attemptId: p.steeredInto ? null : attempt(p),
  };
}

type Transition =
  | {
      action: "cancelled";
      cause:
        | "archive"
        | "owner_changed"
        | "folder_closed"
        | "checkout_cancelled"
        | "child_ended"
        | "stopped_waiting";
      byAgentId?: string | undefined;
    }
  | {
      action: "requeued";
      reason:
        | "account_replaced"
        | "account_unavailable"
        | "restart"
        | "skipped"
        | "unjoined"
        | "paused_usage"
        | "paused_account"
        | "paused_access"
        | "paused_restart";
    }
  | { action: "failed"; reason: "command_failed" | "turn_lost" }
  | { action: "started" | "joined" | "completed" | "failed" | "cancelled"; device: true };

/** The database update which returns these rows is the transition's claim.
 * A duplicate or stale result returning no row cannot record a second outcome. */
export async function recordPromptTransition(
  tx: Tx,
  audit: AuditService,
  p: StoredPrompt,
  deviceId: string | null,
  event: Transition,
) {
  const controller = "cause" in event ? tenantOf(tx).userId : null;
  const agent = "byAgentId" in event ? event.byAgentId : undefined;
  const source =
    "device" in event && deviceId
      ? { actorKind: "device" as const, actorId: deviceId }
      : agent
        ? { actorKind: "agent" as const, actorId: agent, agentId: agent }
        : controller
          ? { actorKind: "user" as const, actorId: controller }
          : { actorKind: "system" as const, actorId: null };
  const identity = transitionIdentity(p);
  // Joined instructions use the executing turn's grant. They do not own a
  // second billable attempt, even when they finish after the parent.
  if (p.steeredInto) {
    const [parent] = await tx
      .select()
      .from(workPrompts)
      .where(
        and(
          eq(workPrompts.organizationId, p.organizationId),
          eq(workPrompts.workSessionId, p.workSessionId),
          eq(workPrompts.id, p.steeredInto),
        ),
      );
    if (parent && parent.executionDeviceId === deviceId) identity.attemptId = attempt(parent);
  }
  await audit.record(tx, {
    action: `work_prompt.${event.action}`,
    ...source,
    userId: controller ?? p.authorUserId,
    resourceType: "work_prompt",
    resourceId: p.id,
    sessionId: p.workSessionId,
    deviceId,
    result: event.action === "failed" ? "error" : "success",
    metadata: {
      ...identity,
      ...(p.steeredInto ? { intoPromptId: p.steeredInto } : {}),
      ...("cause" in event ? { cause: event.cause, cancelledBy: controller } : {}),
      ...("reason" in event ? { reason: event.reason } : {}),
    },
  });
  if (
    p.requestedMode === "interrupt" &&
    ["started", "cancelled", "completed", "failed"].includes(event.action)
  )
    await settleInterrupts(tx, audit, p.workSessionId);
}

/** The session row is already locked. The durable command scopes the
 * original target and decision. It is also the serialization point for an
 * acknowledgement racing the replacement's start or cancellation. */
export async function settleInterrupts(tx: Tx, audit: AuditService, sessionId: string) {
  const { organizationId } = tenantOf(tx);
  const pending = await tx.execute<{
    command_id: string;
    device_id: string;
    operation_id: string;
    actor_id: string;
    replacement_id: string;
    prompt_id: string;
    attempt_id: string;
    stop_status: string;
    original_status: string;
    replacement_status: string;
    ran: boolean;
    mode: string | null;
  }>(sql`select c.id as command_id,c.device_id,p.operation_id,p.author_user_id as actor_id,
       p.id as replacement_id,original.id as prompt_id,
       c.payload #>> '{controlTarget,attemptId}' as attempt_id,
       c.status as stop_status,original.status as original_status,p.status as replacement_status,
       p.execution_mode as mode,
       exists(select 1 from app.audit_events e where e.organization_id=c.organization_id and e.session_id=c.work_session_id::text
            and e.resource_id=p.id::text and e.action='work_prompt.started' and e.result='success') as ran
   from app.device_commands c
   join app.work_prompts original on original.organization_id=c.organization_id and original.work_session_id=c.work_session_id
     and original.id::text=c.payload #>> '{controlTarget,promptId}'
     and original.execution_grant->>'id'=c.payload #>> '{controlTarget,attemptId}'
   join app.work_prompts p on p.organization_id=c.organization_id and p.work_session_id=c.work_session_id
     and p.id::text=c.payload->>'replacementPromptId' and p.operation_id::text=c.payload->>'operationId'
     and p.author_user_id::text=c.payload->>'interruptActorId' and p.requested_mode='interrupt'
   where c.organization_id=${organizationId} and c.work_session_id=${sessionId} and c.kind='interrupt'
     and c.status in ('acked','failed') and c.acked_at is not null and c.device_id=p.execution_device_id
     and original.status in ('completed','failed','cancelled') and p.status in ('running','completed','failed','cancelled')
     and not exists(select 1 from app.work_prompts joined where joined.organization_id=c.organization_id
       and joined.work_session_id=c.work_session_id and joined.steered_into=original.id and joined.status in ('running','dispatched'))
     and not exists(select 1 from app.device_commands prior where prior.organization_id=c.organization_id
       and prior.work_session_id=c.work_session_id and prior.device_id=c.device_id and prior.kind='prompt'
       and prior.payload->>'promptId'=original.id::text and prior.created_at=original.dispatched_at and prior.acked_at is null)
     and not exists(select 1 from app.audit_events e where e.organization_id=c.organization_id
       and e.session_id=c.work_session_id::text and e.action='work_session.interrupt_outcome'
       and e.metadata->>'commandId'=c.id::text)
   for update of c`);
  for (const r of pending.rows)
    await audit.record(tx, {
      action: "work_session.interrupt_outcome",
      resourceType: "work_session",
      resourceId: sessionId,
      sessionId,
      deviceId: r.device_id,
      userId: r.actor_id,
      actorKind: "system",
      actorId: null,
      result: r.ran ? "success" : "error",
      metadata: {
        operationId: r.operation_id,
        commandId: r.command_id,
        promptId: r.prompt_id,
        attemptId: r.attempt_id,
        replacementPromptId: r.replacement_id,
        requestedMode: "interrupt",
        originalStatus: r.original_status,
        stopStatus: r.stop_status,
        replacementStatus: r.replacement_status,
        replacementRan: r.ran,
        executionMode: r.ran ? r.mode : null,
      },
    });
}

type Receipt = typeof operations.$inferInsert;
type Operation = Pick<
  Receipt,
  "organizationId" | "userId" | "actorKind" | "actorId" | "operationId" | "verb" | "targetId" | "fingerprint"
>;
type Intent = {
  verb: "start" | "submit" | "steer" | "interrupt" | "edit" | "cancel" | "reorder" | "priority" | "run_next";
  targetId: string;
  operationId?: string | undefined;
  authorAgentId?: string | undefined;
  payload: unknown;
};

function changed() {
  return conflict("The operation was already used for a different request.", "prompt_operation_changed");
}

/** Human requests share the admission namespace across verbs and targets.
 * Acquire after consuming origin evidence and before taking a session row lock. */
export async function lockPromptOperation(tx: Tx, id: string, agentId?: string) {
  const { organizationId, userId } = tenantOf(tx);
  if (!userId) throw new Error("Missing operation principal");
  const operation = id.toLowerCase();
  const lock = agentId
    ? `work-prompt:${organizationId}:${userId}:${agentId}:${operation}`
    : `work-admission:${organizationId}:${userId}:${operation}`;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lock},0))`);
}

/** Never key a sponsored operation on its containing conversation turn. A single turn can
 * make multiple calls. A missing action ID always creates a separate operation. */
export async function promptOperation(
  tx: Tx,
  core: WorkSessionStartDeps["core"],
  actor: WorkSessionActor,
  input: Intent,
) {
  const { organizationId, userId } = tenantOf(tx);
  if (userId !== actor.userId || organizationId !== actor.organizationId)
    throw new Error("Expected the prompt author's tenant transaction");
  const key = {
    organizationId,
    userId,
    actorKind: input.authorAgentId ? ("agent" as const) : ("user" as const),
    actorId: input.authorAgentId ?? userId,
    operationId: input.operationId?.toLowerCase() ?? randomUUID(),
  };
  const scope = { ...key, verb: input.verb, targetId: input.targetId.toLowerCase() };
  let canonical: string;
  try {
    canonical = canonicalJson({ ...scope, request: input.payload });
  } catch {
    throw badRequest("Invalid prompt request");
  }
  const fingerprint = createHmac("sha256", core.env.OCW_ENCRYPTION_KEY)
    .update("ocw.work-prompt.v1\0")
    .update(canonical)
    .digest("hex");
  const operation: Operation = { ...scope, fingerprint };
  if (!input.operationId) return { operation, prior: null };
  // The HTTP submitter already holds its key before locking the session.
  // Other callers may enter through the internal start or sponsor path.
  if (input.verb === "start" || input.authorAgentId)
    await lockPromptOperation(tx, key.operationId, input.authorAgentId);
  if (input.verb !== "start" && key.actorKind === "user") {
    const [reserved] = await tx
      .select({ id: workSessionAdmissions.id })
      .from(workSessionAdmissions)
      .where(
        and(
          eq(workSessionAdmissions.organizationId, organizationId),
          eq(workSessionAdmissions.requesterId, userId),
          eq(workSessionAdmissions.operationId, key.operationId),
        ),
      );
    if (reserved) throw changed();
  }
  const [prior] = await tx
    .select()
    .from(operations)
    .where(
      and(
        eq(operations.organizationId, organizationId),
        eq(operations.userId, userId),
        eq(operations.actorKind, key.actorKind),
        eq(operations.actorId, key.actorId),
        eq(operations.operationId, key.operationId),
      ),
    );
  if (
    prior &&
    (prior.verb !== operation.verb ||
      prior.targetId !== operation.targetId ||
      !safeEqual(prior.fingerprint, fingerprint))
  )
    throw changed();
  return { operation, prior: prior ?? null };
}

/** Save only the keyed fingerprint and IDs. A conflicting receipt hidden by current
 * row policy must roll everything back just like a visible conflicting operation. */
export async function recordPromptOperation(
  tx: Tx,
  operation: Operation,
  workSessionId: string,
  promptId: string,
) {
  const [receipt] = await tx
    .insert(operations)
    .values({ ...operation, workSessionId, promptId })
    .onConflictDoNothing()
    .returning({ id: operations.promptId });
  if (!receipt) throw changed();
}

export type PromptOperation = Operation;

/** Client labels are descriptive. Only a verified binding can name a device. */
export type PromptSource = ReturnType<typeof promptSource>;
export function promptSource(tx: Tx, actor: WorkSessionActor, authorAgentId?: string) {
  if (!authorAgentId && actor.verifiedOriginDeviceId) {
    return {
      clientKind: "desktop" as const,
      originSource: "verified_device" as const,
      originDeviceId: actor.verifiedOriginDeviceId,
    };
  }
  const kind = ClientKind.parse(
    authorAgentId ? "agent" : (actor.clientKind ?? tenantOf(tx).clientKind ?? "system"),
  );
  return {
    clientKind: kind,
    originSource: kind === "desktop" ? ("unpaired" as const) : kind,
    originDeviceId: null,
  };
}
