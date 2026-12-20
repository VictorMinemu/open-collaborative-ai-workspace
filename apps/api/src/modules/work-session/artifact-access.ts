import {
  EventTypes,
  WORK_SESSION_GRAINS as G,
  type SessionArtifactGrantRequest,
  SessionArtifactItem,
  SessionArtifactList,
  type SessionArtifactRevokeRequest,
  SessionArtifactShare,
  SessionSettings,
  SessionSettingsPatch,
  WorkCardInvalidation,
  WorkSessionAccessChanged,
} from "@ocw/contracts";
import { orgMembers, projects, type Tx, tenantOf, workResultCards, workSessions } from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { conflict, HttpError, notFound } from "../../lib/errors";
import { resolveAiWorkOrigin } from "../ai-chat";
import { createSessionArtifactKeys, createSessionArtifactStorage } from "../artifact";
import { convTopic } from "../chat";
import type { DeviceHub } from "../device";
import type { PermissionService } from "../organization";
import { decideWorkSessionFileAccess } from "./file-authority";
import { launchLabel } from "./launch-context";
import { decideArtifactStorage, loadWorkZonePolicy, lockArtifactPolicy, serverFileMaxBytes } from "./policy";
import type { SessionRow } from "./service";

type Deps = { core: Core; perms: PermissionService };
type SharingOptions = { hub: DeviceHub; roster: (session: SessionRow) => Promise<string[]> };
const unavailable = () => notFound("Session artifact unavailable");

// The platform currently persists only these requested controls. Treat any
// additional mode, including a relay-only or sensitive setting, as restricted.
const ordinarySettings = SessionSettingsPatch.pick({
  effort: true,
  contextWindow: true,
  fastMode: true,
}).strict();

// A human-reviewed AI handoff keeps its taint. Only the original creator can
// rely on this receipt, after dispatch has consumed the protected input. An
// unrelated, unclaimed or retired launch never qualifies.
async function activeAiHandoff(tx: Tx, sessionId: string) {
  const { organizationId, userId } = tenantOf(tx);
  if (!userId) return null;
  const { rows } = await tx.execute<NonNullable<SessionArtifactItem["aiOrigin"]>>(sql`
    select o.conversation_id as "conversationId",o.message_id as "messageId",o.generation
      from app.work_sessions s
      join app.work_launch_origins o on (o.organization_id,o.work_session_id,o.initiator_id)
        =(s.organization_id,s.id,s.created_by)
      join app.messages m on (m.organization_id,m.conversation_id,m.id)
        =(o.organization_id,o.conversation_id,o.message_id)
      join app.work_launch_reviews r on (r.organization_id,r.id,r.session_id,r.requester_id,r.operation_id,
        r.conversation_id,r.source_kind,r.device_id,r.project_id,r.runtime)
        =(o.organization_id,o.review_id,s.id,s.created_by,o.operation_id,
          o.conversation_id,o.source_kind,s.device_id,s.project_id,s.runtime)
      join app.work_prompt_operations a on (a.organization_id,a.work_session_id,a.operation_id,a.user_id,a.actor_id)
        =(s.organization_id,s.id,o.operation_id,s.created_by,s.created_by)
      join app.work_prompts p on (p.organization_id,p.work_session_id,p.id,p.operation_id,p.author_user_id)
        =(s.organization_id,s.id,a.prompt_id,o.operation_id,s.created_by)
      join app.device_commands c on (c.organization_id,c.work_session_id,c.device_id)
        =(s.organization_id,s.id,s.device_id)
      join app.devices d on (d.organization_id,d.id)=(s.organization_id,s.device_id)
      left join app.work_session_admissions h on (h.organization_id,h.session_id)=(s.organization_id,s.id)
      where s.organization_id=${organizationId} and s.id=${sessionId} and s.created_by=${userId}
        and s.tainted_at is not null and s.permission_mode<>'fullAccess'
        and o.source_kind='ai_chat' and o.retired_at is null
        and m.deleted_at is null and m.thread_id is null and m.status='sent'
        and m.author_kind='system' and m.author_id is null and m.body='Work Zone update'
        and r.state='consumed' and r.protected_input is null
        and d.revoked_at is null and
          ((h.id is null and d.owner_user_id=s.created_by) or
            (h.state='activated' and h.activated_session_id=s.id and h.device_id=d.id
              and h.owner_user_id=d.owner_user_id and h.requester_id=s.created_by
              and h.operation_id=o.operation_id and h.first_prompt_id=p.id and h.project_id=s.project_id))
        and a.verb='start' and a.actor_kind='user'
        and p.tainted and p.learning_input='excluded' and p.body=${launchLabel} and p.version=1
        and p.dispatched_at is not null and p.steered_into is null
        and p.author_agent_id is null and p.proposed_by_agent_id is null
        and c.kind='session.start' and c.payload->'launchContext'=jsonb_build_object(
          'reviewId',r.id,'operationId',r.operation_id,'revision',r.revision,'fingerprint',r.fingerprint,
          'conversationId',o.conversation_id,'requesterId',s.created_by,'promptId',p.id)`);
  return rows.length === 1 ? rows[0] : null;
}

// Availability is a fresh destination decision, independent of file access.
export async function aiResultOrigin(tx: Tx, core: Core, sessionId: string) {
  const origin = await activeAiHandoff(tx, sessionId);
  if (!origin) return null;
  const source = { kind: "ai_chat", conversationId: origin.conversationId } as const;
  try {
    const message = await resolveAiWorkOrigin(core, tx, source, {
      kind: "read",
      messageId: origin.messageId,
    });
    if (message.messageId !== origin.messageId) return null;
    await resolveAiWorkOrigin(core, tx, source, { kind: "post" });
    return origin;
  } catch (error) {
    if (error instanceof HttpError && (error.statusCode === 403 || error.statusCode === 404)) return null;
    throw error;
  }
}

// Only persisted, ordinary human checkouts are eligible. Neither a request field
// nor a device assertion can certify a protected upload or lift a restriction.
export async function artifactStoragePolicy(tx: Tx, core: Core, sessionId: string, revision?: number) {
  const { userId } = tenantOf(tx);
  if (!userId) return null;
  const [session] = await tx
    .select({
      settings: workSessions.settings,
      access: workSessions.permissionMode,
      taintedAt: workSessions.taintedAt,
    })
    .from(workSessions)
    .innerJoin(
      projects,
      and(
        eq(projects.id, workSessions.projectId),
        eq(projects.deviceId, workSessions.deviceId),
        eq(projects.organizationId, workSessions.organizationId),
      ),
    )
    .innerJoin(
      orgMembers,
      and(
        eq(orgMembers.userId, workSessions.createdBy),
        eq(orgMembers.organizationId, workSessions.organizationId),
      ),
    )
    .where(
      and(
        eq(workSessions.id, sessionId),
        isNull(orgMembers.deactivatedAt),
        isNull(workSessions.startedByAgentId),
        isNull(workSessions.folderPreparationId),
        eq(workSessions.mcpBound, false),
        eq(workSessions.mcpTainted, false),
        isNull(workSessions.mcpGeneration),
        eq(projects.kind, "folder"),
        isNull(projects.removedAt),
        isNull(projects.folderPreparationId),
        isNull(projects.expiresAt),
      ),
    );
  if (!session || (session.taintedAt && !(await activeAiHandoff(tx, sessionId)))) return null;
  const policy = await loadWorkZonePolicy(tx);
  if (policy.artifactStorageMode !== "enabled" && policy.artifactStorageMode !== "encrypted_only")
    return null;
  const sensitive =
    !ordinarySettings.safeParse(session.settings).success ||
    !SessionSettings.shape.permissionMode.safeParse(session.access).success;
  const protectedStorage = !!createSessionArtifactStorage(core.env, core.secretStore, {
    mode: policy.artifactStorageMode,
    maxBytes: serverFileMaxBytes(core.env),
    keys: createSessionArtifactKeys(tx, core.secrets, userId),
  });
  const decision = await decideArtifactStorage(tx, {
    sensitive,
    protectedStorage,
    ...(revision === undefined
      ? { kind: "reserve" as const }
      : { kind: "pending" as const, policyRevision: revision }),
  });
  if (!decision.allowed || decision.revision !== policy.artifactPolicyRevision) return null;
  return { sensitive, protectedStorage, policyRevision: decision.revision, mode: decision.mode };
}

export type ArtifactAccess = {
  sessionId: string;
  publisherId: string;
  shareId: string;
  generation: number;
  downloadRuleId: string | null;
  item: SessionArtifactItem;
};

async function readable(
  tx: Tx,
  deps: Deps,
  sessionId: string,
  scope: { artifactId?: string; recipientId?: string; mutation?: boolean; roster?: SharingOptions["roster"] },
) {
  const { userId } = tenantOf(tx);
  if (!userId) throw unavailable();
  await lockArtifactPolicy(tx, "read");
  const files = await decideWorkSessionFileAccess(tx, { kind: "user", userId }, G.FILES_VIEW, sessionId, {
    kind: "artifact",
    perms: deps.perms,
    ...scope,
  });
  if (!files) throw unavailable();
  const storage = await artifactStoragePolicy(tx, deps.core, sessionId);
  const items: ArtifactAccess[] = [];
  if (storage)
    for (const row of files.items) {
      const decision = await decideArtifactStorage(tx, {
        kind: "stored",
        protectedStorage: storage.protectedStorage,
        sensitive: storage.sensitive,
        policyRevision: row.policy_revision,
        publishedAt: new Date(row.published_at),
        expiresAt: new Date(row.retire_at),
        // session_artifact_binding verified the exact envelope receipt and live sealed key.
        formatVerified: true,
        keyVerified: true,
      });
      if (!decision.allowed || !("expiresAt" in decision)) continue;
      const item = SessionArtifactItem.parse({
        artifactId: row.artifact_id,
        version: row.version,
        filename: row.filename,
        contentType: row.content_type,
        sizeBytes: row.size_bytes,
        publishedAt: new Date(row.published_at).toISOString(),
        expiresAt: decision.expiresAt.toISOString(),
        canDownload: row.canDownload,
        canShare: row.canShare,
      });
      items.push({
        sessionId,
        publisherId: row.actor_id,
        shareId: row.share_id,
        generation: row.generation,
        downloadRuleId: row.downloadRuleId,
        item,
      });
    }
  return { items, recipientEligible: files.recipientEligible, storage, offer: files.offer };
}

export async function currentArtifactAccess(
  tx: Tx,
  deps: Deps,
  sessionId: string,
  artifactId: string,
  version: number,
) {
  const { items } = await readable(tx, deps, sessionId, { artifactId });
  return items.find((x) => x.item.version === version) ?? null;
}

export async function listSessionArtifacts(tx: Tx, deps: Deps, sessionId: string, options?: SharingOptions) {
  const { items, offer, storage } = await readable(
    tx,
    deps,
    sessionId,
    options ? { roster: options.roster } : {},
  );
  const { userId } = tenantOf(tx);
  if (!userId) throw unavailable();
  const own = items.filter(({ publisherId }) => publisherId === userId);
  if (own.length) {
    // Even a retired notice occupies this revision. A publisher who loses
    // management can still see its posted state while the file is readable.
    const posted = await tx
      .select({ id: workResultCards.artifactId, version: workResultCards.artifactVersion })
      .from(workResultCards)
      .where(and(eq(workResultCards.workSessionId, sessionId), eq(workResultCards.initiatorId, userId)));
    const revisions = new Set(posted.map(({ id, version }) => `${id}:${version}`));
    for (const { item } of own) item.resultPosted = revisions.has(`${item.artifactId}:${item.version}`);
  }
  const managed = new Map(own.filter((x) => x.item.canShare).map(({ item }) => [item.artifactId, item]));
  if (managed.size) {
    const { rows } = await tx.execute<{
      artifact_id: string;
      version: number;
      share_id: string;
      recipient_id: string;
      generation: number;
      state: string;
    }>(sql`
      select distinct on (artifact_id,version,recipient_id) artifact_id,version,id as share_id,recipient_id,generation,state
        from app.session_artifact_shares
        where work_session_id=${sessionId} and actor_id=${userId} and recipient_id<>actor_id
          and published_id=artifact_id and state in ('active','revoked')
        order by artifact_id,version,recipient_id,generation desc`);
    const origin = await aiResultOrigin(tx, deps.core, sessionId);
    for (const item of managed.values()) {
      item.shares = [];
      if (origin && !item.resultPosted) item.aiOrigin = origin;
    }
    for (const row of rows) {
      const item = managed.get(row.artifact_id);
      if (item?.version === row.version)
        item.shares?.push(
          SessionArtifactShare.parse({
            shareId: row.share_id,
            recipientId: row.recipient_id,
            generation: row.generation,
            state: row.state,
          }),
        );
    }
  }
  const list = { items: items.map((x) => x.item) };
  if (!offer || !options) return SessionArtifactList.parse(list);
  const policy = await loadWorkZonePolicy(tx);
  if (!storage)
    return SessionArtifactList.parse({
      ...list,
      sharing: { mode: policy.artifactStorageMode === "disabled" ? "disabled" : "unavailable" },
    });
  const checkout = offer.canPublish
    ? await decideWorkSessionFileAccess(tx, { kind: "user", userId }, G.FILES_VIEW, sessionId, {
        kind: "checkout",
        perms: deps.perms,
      })
    : null;
  const target = checkout?.canPrompt ? await options.hub.sessionFileTarget(tx, deps.perms, checkout) : null;
  return SessionArtifactList.parse({
    ...list,
    sharing: {
      mode: storage.mode,
      retentionDays: policy.artifactRetentionDays,
      policyRevision: storage.policyRevision,
      checkoutGeneration: target?.sessionArtifacts ? target.checkoutGeneration : null,
      recipientIds: offer.recipientIds,
    },
  });
}

export async function changeArtifactShare(
  tx: Tx,
  deps: Deps,
  sessionId: string,
  artifactId: string,
  input: SessionArtifactGrantRequest | SessionArtifactRevokeRequest,
) {
  const grant = "recipientId" in input;
  const { items, recipientEligible } = await readable(tx, deps, sessionId, {
    artifactId,
    mutation: true,
    ...(grant ? { recipientId: input.recipientId } : {}),
  });
  const access = items.find((x) => x.item.version === input.version);
  if (!access?.item.canShare || (grant && !recipientEligible)) throw unavailable();
  const recipientId = grant
    ? input.recipientId
    : (
        await tx.execute<{ recipient_id: string }>(sql`
    select recipient_id from app.session_artifact_shares where actor_id=${tenantOf(tx).userId}
      and work_session_id=${sessionId} and artifact_id=${artifactId} and version=${input.version} and id=${input.shareId}
  `)
      ).rows[0]?.recipient_id;
  const row =
    recipientId &&
    (
      await tx.execute(sql`
    select share_id as "shareId",recipient_id as "recipientId",generation,state
      from app.change_session_artifact_share(${sessionId},${artifactId},${input.version},${recipientId},
        ${input.shareId},${input.expectedGeneration},${grant ? "grant" : "revoke"})`)
    ).rows[0];
  if (!row) throw conflict("This share changed. Review current access.", "artifact_share_changed");
  // An unshared result is just a neutral notice. Its readers may have no session
  // subscription, so notify the conversation without revealing the file or actor.
  const [notice] = await tx
    .select({ conversationId: workResultCards.conversationId, messageId: workResultCards.messageId })
    .from(workResultCards)
    .where(
      and(
        eq(workResultCards.workSessionId, sessionId),
        eq(workResultCards.initiatorId, access.publisherId),
        eq(workResultCards.artifactId, artifactId),
        eq(workResultCards.artifactVersion, input.version),
        isNull(workResultCards.retiredAt),
      ),
    );
  const topic = `ws:${sessionId}`;
  await deps.core.realtime.lockStreams(tx, notice ? [topic, convTopic(notice.conversationId)] : [topic]);
  await deps.core.realtime.appendEvent(
    tx,
    topic,
    EventTypes.workSessionAccessChanged,
    WorkSessionAccessChanged.parse({ sessionId }),
  );
  if (notice) {
    await deps.core.realtime.appendEvent(tx, convTopic(notice.conversationId), EventTypes.messageUpdated, {
      workCard: WorkCardInvalidation.parse({ messageId: notice.messageId }),
    });
  }
  return SessionArtifactShare.parse(row);
}
