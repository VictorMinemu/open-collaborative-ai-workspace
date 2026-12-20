import { randomUUID } from "node:crypto";
import { type MeetingRange, type ModelRef, modelRefKey } from "@ocw/contracts";
import { type Tx, usageAttempts } from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { conflict, HttpError, notFound } from "../../lib/errors";
import {
  backendClassOf,
  buildMeetingMessages,
  cancelAttempt,
  capOr429,
  consumeGeneration,
  doubtAttempt,
  prepareAttempt,
  runOneShot,
} from "../ai-chat";
import type { MemoryService } from "../memory";
import { loadAiChatPolicy, type ModelGateway } from "../model-gateway";
import { orgResource, type PermissionService } from "../organization";

export type MeetingInference = {
  core: Core;
  memory: MemoryService;
  gateway: ModelGateway;
  perms: PermissionService;
};
export type Owner = { organizationId: string; userId: string; sessionId?: string };
export type Purpose = "meeting_minutes" | "meeting_brief";
type Intake = {
  owner: Owner;
  purpose: Purpose;
  model: ModelRef;
  grantId: string;
  requestId: string;
  ranges: MeetingRange[];
  authorize: (tx: Tx) => Promise<void>;
};
export async function currentPrincipal({ core, perms }: MeetingInference, tx: Tx, owner: Owner) {
  if (
    (owner.sessionId !== undefined && !(await core.identity.isSessionActive(owner.sessionId, owner))) ||
    !(await perms.decide(tx, { kind: "user", userId: owner.userId }, "ai_chat.use", orgResource())).allowed
  )
    throw notFound();
}

const unavailable = () =>
  new HttpError(
    409,
    "meeting_model_unavailable",
    "Choose an available model before generating meeting notes.",
  );
export async function claimMeetingCall(ctx: MeetingInference, tx: Tx, input: Intake) {
  const { core, gateway } = ctx;
  const { owner, purpose, model, requestId, grantId } = input;
  const { userId, organizationId } = owner;
  const available = async (tx: Tx) => {
    await currentPrincipal(ctx, tx, owner);
    const list = await gateway.listModels(tx, userId);
    if (!list.models.some((item) => item.available && modelRefKey(item.ref) === modelRefKey(model)))
      throw unavailable();
  };
  await available(tx);
  const policy = await loadAiChatPolicy(tx);
  try {
    buildMeetingMessages({ purpose, ranges: input.ranges, maxContextTokens: policy.maxContextTokens });
  } catch {
    throw new HttpError(413, "meeting_too_large", "Choose a shorter source for this model.");
  }
  await capOr429(tx, userId, policy.concurrentGenerationsPerUser);
  // All clients, calendar workers and replicas serialize admission on this same per-requester lock.
  const [duplicate] = await tx
    .select({ id: usageAttempts.id })
    .from(usageAttempts)
    .where(
      and(
        eq(usageAttempts.ownerUserId, userId),
        eq(usageAttempts.producer, purpose),
        eq(usageAttempts.requestKey, requestId),
      ),
    )
    .limit(1);
  if (duplicate) throw conflict("The request was already received.", "meeting_duplicate");
  const resolved = await gateway.resolve(tx, model, userId).catch(() => {
    throw unavailable();
  });
  const executionKey = randomUUID();
  const now = await tx.execute<{ now: Date | string }>(sql`select clock_timestamp() as now`);
  const admission = new Date(now.rows[0]!.now);
  const first = await prepareAttempt(tx, {
    producer: purpose,
    executionKey,
    grantId,
    ordinal: 1,
    model: resolved.ref,
    at: admission,
    requestKey: requestId,
  });
  if (!first.created) throw conflict("The request was already received.", "meeting_duplicate");
  const counted = await consumeGeneration(tx, {
    notices: core.notices,
    userId,
    policy,
    now: admission,
    backendClass: backendClassOf(model.backend),
  });
  if (!counted.ok) throw new HttpError(429, "meeting_limit", "The daily model limit has been reached.");
  await core.audit.record(tx, {
    action: "meeting.generation_requested",
    resourceId: first.id,
    resourceType: "usage_attempt",
    metadata: { purpose },
  });
  const billing = {
    core,
    userId,
    organizationId,
    producer: purpose,
    admission,
    first,
    executionKey,
    authorize: async (tx: Tx) => {
      await available(tx);
      await input.authorize(tx);
    },
  };
  return { billing, resolved, maxContextTokens: policy.maxContextTokens };
}

export type MeetingCall = Awaited<ReturnType<typeof claimMeetingCall>>;
export async function abandonMeetingCall(core: Core, call: MeetingCall) {
  const { userId, organizationId, first } = call.billing;
  await core.db.withTenant({ userId, organizationId }, async (tx) => {
    if (!(await cancelAttempt(tx, first))) await doubtAttempt(tx, first);
  });
}

export async function runMeetingCall(call: MeetingCall, ranges: MeetingRange[], signal?: AbortSignal) {
  const { resolved, billing, maxContextTokens } = call;
  const response = await runOneShot(
    resolved,
    { purpose: billing.producer, ranges, maxContextTokens },
    {
      timeoutMs: 60000,
      ...(signal ? { signal } : {}),
      billing,
    },
  );
  return response.text;
}
