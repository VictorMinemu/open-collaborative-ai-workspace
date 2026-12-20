import { hkdfSync } from "node:crypto";
import {
  canonicalJson,
  Id,
  isAiWorkLaunchSource,
  WorkLaunchDraft,
  WorkLaunchReviewRef,
  workLaunchPrompt,
} from "@ocw/contracts";
import { type Tx, tenantOf, type workPrompts } from "@ocw/db";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { decodeKey } from "../../config/env";
import type { Core } from "../../core";
import { open, seal } from "../../lib/crypto";
import { HttpError, notFound } from "../../lib/errors";
import { convTopic, lockNextSeq } from "../chat";
import { CommandUndeliverableError, type DeviceCommandRow, type DeviceHub } from "../device";
import type { CommandAdmission } from "./admission";
import { storedSettings } from "./controls";
import { reviewLaunchAudience } from "./launch-audience";
import type { LaunchReview } from "./launch-review";
import type { SessionRow } from "./service";

// This is the only first-turn text in the queue, notifications and command
// ledger. The device receives the reviewed text on the authorized copy only.
export const launchLabel = "Reviewed AI chat handoff";
const sealed = z.strictObject({ ciphertext: z.string(), iv: z.string(), tag: z.string() });
const contextSchema = WorkLaunchReviewRef.extend({
  conversationId: Id,
  promptId: Id,
  requesterId: Id,
  authority: sealed,
  input: sealed,
}).strict();
type Context = z.infer<typeof contextSchema>;
const proofSchema = z.strictObject({
  draft: WorkLaunchDraft,
  authority: z.string().regex(/^[a-f0-9]{64}$/),
  originDeviceId: Id.nullable(),
});
type Scope = { organizationId: string; deviceId: string; workSessionId: string };

function protect<T>(
  core: Core,
  scope: Scope,
  ref: Omit<Context, "authority" | "input">,
  use: (key: Buffer, aad: string) => T,
) {
  const master = decodeKey(core.env.OCW_ENCRYPTION_KEY);
  if (!master) throw new Error("Missing launch encryption key");
  const key = Buffer.from(hkdfSync("sha256", master, Buffer.alloc(0), "ocw.work-launch-delivery.v1", 32));
  master.fill(0);
  try {
    const { organizationId, deviceId, workSessionId } = scope;
    return use(key, canonicalJson({ organizationId, deviceId, workSessionId, ...ref }));
  } finally {
    key.fill(0);
  }
}

export function protectLaunch(core: Core, s: SessionRow, review: LaunchReview, promptId: string) {
  if (!review.tainted || !isAiWorkLaunchSource(review.source) || !review.summary || !s.createdBy)
    throw notFound();
  const ref = {
    ...review.ref,
    conversationId: review.source.conversationId,
    promptId,
    requesterId: s.createdBy,
  };
  const draft = WorkLaunchDraft.parse({
    source: review.source,
    operationId: review.operationId,
    projectId: review.projectId,
    deviceId: review.deviceId,
    runtime: review.runtime,
    settings: review.settings,
    readerIds: review.readers.map((r) => r.userId),
    task: launchLabel,
  });
  const proof = proofSchema.parse({
    draft,
    authority: review.authority,
    originDeviceId: review.originDeviceId,
  });
  return protect(core, { ...s, workSessionId: s.id }, ref, (key, aad) => ({
    ...ref,
    authority: seal(key, JSON.stringify(proof), `${aad}-authority`),
    input: seal(key, workLaunchPrompt(review.task, review.summary), `${aad}-input`),
  }));
}

/** Join the queues used by the source, its grants, team changes and policy
 * writers. A new message or grant cannot enter between the final comparison
 * and the synchronous write to the current signed connection. */
export async function lockLaunchSource(tx: Tx, conversationId: string) {
  const { organizationId } = tenantOf(tx);
  await tx.execute(
    sql`select pg_advisory_xact_lock_shared(hashtextextended(${`delegation:${organizationId}`},0))`,
  );
  await tx.execute(
    sql`select pg_advisory_xact_lock_shared(hashtextextended(${`org_units:${organizationId}`},0))`,
  );
  await tx.execute(sql`select pg_advisory_xact_lock_shared(hashtext(${`ai-grants:${conversationId}`}))`);
  await lockNextSeq(tx, convTopic(conversationId));
  await tx.execute(
    sql`select 1 from app.ai_chat_grants where conversation_id=${conversationId} and revoked_at is null for share`,
  );
}

async function stored(tx: Tx, sessionId: string) {
  const { rows } = await tx.execute<{ context: unknown }>(sql`
    select payload->'launchContext' as context from app.device_commands
     where work_session_id=${sessionId} and kind='session.start' and payload ? 'launchContext'`);
  if (rows.length > 1) throw notFound();
  return rows[0]?.context;
}

/** The marker survives to prevent an uncertain attempt, a new owner, a
 * restart or a retry from treating this prompt as an ordinary queued body. */
export async function closeLaunch(tx: Tx, sessionId: string) {
  await tx.execute(sql`update app.device_commands set payload=
     (payload #- '{launchContext,input}') #- '{launchContext,authority}'
    where work_session_id=${sessionId} and kind='session.start' and payload ? 'launchContext'
      and payload #> '{launchContext,input}' is not null`);
}

/** The session-specific launch receipt is readable only after the ordinary
 * user visibility decision. Retiring a card never releases this restriction. */
export async function reviewedHandoff(tx: Tx, sessionId: string) {
  return (
    (
      await tx.execute(sql`select 1 from app.work_launch_origins where work_session_id=${sessionId}
    and source_kind='ai_chat'`)
    ).rows.length !== 0
  );
}

export async function awaitingHandoff(tx: Tx, sessionId: string) {
  const { rows } = await tx.execute<{ id: string }>(sql`select payload #>> '{launchContext,promptId}' as id
    from app.device_commands where work_session_id=${sessionId} and kind='session.start'
      and payload #> '{launchContext,input}' is not null`);
  return rows[0]?.id;
}

export async function launchTurnAllowed(
  tx: Tx,
  s: SessionRow,
  p: typeof workPrompts.$inferSelect,
  steer: boolean,
) {
  if (!s.taintedAt && !p.tainted) return true;
  const raw = await stored(tx, s.id);
  if (raw === undefined) return true;
  const parsed = contextSchema.safeParse(raw);
  if (!parsed.success) return z.object({ promptId: Id }).safeParse(raw).data?.promptId !== p.id;
  return (
    p.tainted &&
    !p.authorAgentId &&
    !p.proposedByAgentId &&
    !steer &&
    p.id === parsed.data.promptId &&
    p.authorUserId === s.createdBy &&
    p.authorUserId === parsed.data.requesterId &&
    p.operationId === parsed.data.operationId &&
    p.version === 1 &&
    !p.steeredInto &&
    p.body === launchLabel &&
    p.requestedMode === "queue" &&
    (p.status !== "queued" || !p.permissionMode) &&
    s.permissionMode !== "fullAccess"
  );
}

function scope(cmd: DeviceCommandRow) {
  if (!cmd.workSessionId) throw notFound();
  return { organizationId: cmd.organizationId, deviceId: cmd.deviceId, workSessionId: cmd.workSessionId };
}

export function createLaunchContext(core: Core, deviceHub: DeviceHub) {
  async function current(tx: Tx, cmd: DeviceCommandRow, context: Context, admission?: CommandAdmission) {
    const { workSessionId: sessionId } = scope(cmd);
    const { authority, input: _, ...ref } = context;
    const { requesterId, conversationId, promptId, operationId } = ref;
    const { userId, organizationId } = tenantOf(tx);
    if (
      organizationId !== cmd.organizationId ||
      (userId !== null && userId !== requesterId) ||
      cmd.status !== "pending" ||
      (cmd.kind === "prompt" &&
        (cmd.payload.promptId !== promptId ||
          cmd.payload.text !== launchLabel ||
          cmd.payload.delivery === "steer" ||
          cmd.payload.files ||
          cmd.payload.imageAttachmentIds))
    )
      return false;
    const proof = protect(core, scope(cmd), ref, (key, aad) => {
      try {
        return proofSchema.parse(JSON.parse(open(key, authority, `${aad}-authority`)));
      } catch {
        return null;
      }
    });
    if (!proof) return false;
    const { draft, originDeviceId } = proof;
    await lockLaunchSource(tx, conversationId);
    const locked = await tx.execute(sql`select 1 from app.work_sessions s
      join app.work_prompts p on p.work_session_id=s.id and p.organization_id=s.organization_id
      where s.id=${sessionId} and s.organization_id=${organizationId} and s.created_by=${requesterId}
        and s.device_id=${cmd.deviceId} and s.project_id=${draft.projectId} and s.runtime=${draft.runtime}
        and s.model=${draft.settings.model} and s.permission_mode=${draft.settings.permissionMode}
        and s.settings=${JSON.stringify(storedSettings(draft.settings))}::jsonb and s.tainted_at is not null
        and p.id=${promptId} and p.operation_id=${operationId} and p.author_user_id=${requesterId}
        and p.version=1 and p.tainted and p.steered_into is null and p.body=${launchLabel}
        and p.status=${cmd.kind === "prompt" ? "dispatched" : "queued"}
        and p.origin_device_id is not distinct from ${originDeviceId}::uuid
      for share of s,p`);
    if (
      locked.rows.length !== 1 ||
      canonicalJson((await stored(tx, sessionId)) ?? null) !== canonicalJson(context)
    )
      return false;
    if (
      originDeviceId &&
      !(
        await tx.execute(sql`select 1 from app.devices where id=${originDeviceId} and
       owner_user_id=${requesterId} and identity_state='bound' and revoked_at is null for share`)
      ).rows.length
    )
      return false;
    await tx.execute(
      sql`select 1 from app.unit_memberships where user_id=any(string_to_array(${draft.readerIds.join(",")}, ',')::uuid[]) for share`,
    );
    if (userId) {
      const receipt = await tx.execute(sql`select 1 from app.work_launch_reviews r
        join app.work_launch_origins o on o.review_id=r.id and o.work_session_id=r.session_id
        join app.work_prompt_operations a on a.work_session_id=r.session_id and a.operation_id=r.operation_id
        where r.session_id=${sessionId} and r.id=${ref.reviewId} and r.fingerprint=${ref.fingerprint}
          and r.operation_id=${operationId} and r.state='consumed' and o.retired_at is null
          and o.conversation_id=${conversationId} and o.initiator_id=${requesterId}
          and a.actor_id=${requesterId} and a.prompt_id=${promptId} and a.actor_kind='user' and a.verb='start'`);
      if (receipt.rows.length !== 1) return false;
    }
    const grant =
      admission?.grant_id && admission.grant_revision
        ? { id: admission.grant_id, revision: admission.grant_revision }
        : null;
    const live = await reviewLaunchAudience(
      { core, deviceHub },
      tx,
      draft,
      userId ? undefined : { sessionId, promptId, operationId, grant },
    );
    return live.authority === proof.authority;
  }

  async function authorized(tx: Tx, cmd: DeviceCommandRow, context: Context, admission?: CommandAdmission) {
    try {
      return await current(tx, cmd, context, admission);
    } catch (error) {
      if (error instanceof HttpError && [400, 403, 404, 409, 410].includes(error.statusCode)) return false;
      throw error;
    }
  }
  return {
    async prepare(tx: Tx, cmd: DeviceCommandRow, admission?: CommandAdmission) {
      if (
        !cmd.workSessionId ||
        !(
          (cmd.kind === "session.start" && cmd.payload.launchContext) ||
          (cmd.kind === "prompt" && cmd.payload.text === launchLabel)
        )
      )
        return;
      const raw = await stored(tx, cmd.workSessionId);
      if (raw === undefined && cmd.kind === "prompt") return;
      const context = contextSchema.safeParse(raw);
      if (!context.success || !(await authorized(tx, cmd, context.data, admission))) return null;
      return context.data;
    },
    async hydrate(cmd: DeviceCommandRow, context: Context) {
      const ok = await core.db.withTenant(
        { organizationId: cmd.organizationId, userId: context.requesterId },
        (tx) => authorized(tx, cmd, context),
      );
      if (!ok) throw new CommandUndeliverableError("access_revoked");
      const { launchContext: _, ...payload } = cmd.payload;
      if (cmd.kind === "session.start") return payload;
      const { authority: __, input, ...ref } = context;
      try {
        const text = protect(core, scope(cmd), ref, (key, aad) => open(key, input, `${aad}-input`));
        return { ...payload, text };
      } catch {
        throw new CommandUndeliverableError("access_revoked");
      }
    },
    async claim(tx: Tx, cmd: DeviceCommandRow, context: Context, admission?: CommandAdmission) {
      if (!(await authorized(tx, cmd, context, admission))) return false;
      if (cmd.kind === "prompt") await closeLaunch(tx, scope(cmd).workSessionId);
      return true;
    },
  };
}
export type LaunchContext = ReturnType<typeof createLaunchContext>;
export type LaunchDelivery = Context;
