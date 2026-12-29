import {
  BUILTIN_TOOLS,
  CheckoutAdmission,
  WORK_SESSION_GRAINS as G,
  type Permission,
  promptFilePath,
  SessionFileReadPayload,
  SessionFileWritePayload,
  workSessionFilePathRefusal,
} from "@ocw/contracts";
import {
  attachments,
  deviceCommands,
  orgMembers,
  type Tx,
  tenantOf,
  workPrompts,
  workSessions,
} from "@ocw/db";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  AuthzDeniedError,
  decidePermission,
  loadPrincipalFacts,
  loadPrincipalFactsMany,
  loadRules,
  type PermissionService,
  type PrincipalFacts,
  type ResourceFacts,
  type RuleFact,
} from "../organization";
import { sessionAdmission } from "./admission";
import type { TransferDirection, TransferRow } from "./bot-files";
import { loadBotProfile, profileScopeRefusal, profileStatus } from "./bot-profile";
import { ownBotSession } from "./bot-sessions";
import { sessionFacts, sessionFactsForUsers } from "./facts";
import { lockFollowAccess } from "./follow";
import { loadBotFileLimit } from "./policy";
import { isProjectArchived } from "./projects";
import { canDeliverResults } from "./results";
import type { SessionRow } from "./service";
import { audienceTarget, projectAccessDenial } from "./visibility";

/**
 * ADR-0172: attaching your own file is input to your own prompt, so it needs what sending the prompt needs plus the
 * right to upload at all, never `files_share` (handing the session's files to other people). The upload, its
 * completion, the queued prompt and its dispatch all ask exactly this.
 */
export const ATTACH_RIGHTS = [G.VIEW, G.PROMPT, "attachment.upload"] as const;
type FileAction = typeof G.FILES_VIEW | typeof G.FILES_DOWNLOAD | "attach";
type Member = { kind: "user"; userId: string };

/** Supply provenance for the resolver. Its own checks still apply every deny and prerequisite. */
function fileTarget(
  who: PrincipalFacts,
  facts: ResourceFacts,
  rules: readonly RuleFact[],
  fileId: string,
  access: "owner" | "share",
): ResourceFacts {
  if (!facts.sessionId || (who.kind !== "user" && who.kind !== "agent")) return facts;
  const download = rules.find(
    (rule) =>
      rule.effect === "allow" &&
      rule.permission === G.FILES_DOWNLOAD &&
      rule.subjectKind === who.kind &&
      rule.subjectId === who.id &&
      rule.pathPrefix === null &&
      (rule.tool === null || rule.tool === facts.tool) &&
      (rule.scopeUnitId === null || facts.unitPath.includes(rule.scopeUnitId)),
  );
  return {
    ...facts,
    fileId,
    sessionFile: {
      fileId,
      sessionId: facts.sessionId,
      principalKind: who.kind,
      principalId: who.id,
      activeMember: !who.deactivated,
      access,
      downloadRuleId: download?.id ?? null,
    },
  };
}

/**
 * Resolve a single viewer's current sources in one batch. A share is the live link to a prompt
 * in this exact session, made by the uploader. An unlinked draft belongs only to its uploader.
 * Whoever may prompt still sees the files they attached themselves, without `files_view` (ADR-0172).
 * Never use a message attachment, a caller-supplied rule id or another viewer's previous result.
 */
export async function allowedPromptFiles(
  tx: Tx,
  principal: Member,
  action: FileAction,
  sessionId: string,
  fileIds: readonly string[],
): Promise<Set<string>> {
  const allowed = new Set<string>();
  if (!fileIds.length) return allowed;
  const [session] = await tx
    .select({
      id: workSessions.id,
      createdBy: workSessions.createdBy,
      deviceId: workSessions.deviceId,
      conversationId: workSessions.conversationId,
      status: workSessions.status,
    })
    .from(workSessions)
    .where(and(eq(workSessions.id, sessionId), isNull(workSessions.folderPreparationId)));
  if (!session) return allowed;
  const who = await loadPrincipalFacts(tx, principal);
  if (who.deactivated) return allowed;
  const facts = await sessionFacts(tx, principal.userId, session);
  const rules = await loadRules(tx);
  const can = (permission: Permission) => decidePermission(who, facts, rules, permission).allowed;
  const attaching = action === "attach";
  if (attaching && (session.status === "archived" || !ATTACH_RIGHTS.every(can))) return allowed;
  const ownOnly = attaching || !can(G.FILES_VIEW);
  // Without the file rights, only one's own input remains, and only to look at.
  if (!attaching && ownOnly && (action !== G.FILES_VIEW || !can(G.VIEW) || !can(G.PROMPT))) return allowed;
  const rows = await tx
    .select({
      id: attachments.id,
      uploader: attachments.uploaderId,
      prompt: attachments.workPromptId,
      result: attachments.workResult,
      linked: workPrompts.id,
    })
    .from(attachments)
    .leftJoin(
      workPrompts,
      and(
        eq(workPrompts.id, attachments.workPromptId),
        eq(workPrompts.workSessionId, session.id),
        eq(workPrompts.authorUserId, attachments.uploaderId),
        eq(workPrompts.organizationId, attachments.organizationId),
      ),
    )
    .where(
      and(
        inArray(attachments.id, [...fileIds]),
        eq(attachments.conversationId, session.conversationId),
        eq(attachments.status, "ready"),
        isNull(attachments.messageId),
        isNull(attachments.purgedAt),
      ),
    );
  for (const row of rows) {
    const owned = row.uploader === principal.userId;
    if (row.prompt && !row.linked) continue;
    if (ownOnly ? !owned || row.result : !owned && !row.linked) continue;
    if (
      action === G.FILES_DOWNLOAD &&
      !decidePermission(who, fileTarget(who, facts, rules, row.id, owned ? "owner" : "share"), rules, action)
        .allowed
    )
      continue;
    allowed.add(row.id);
  }
  return allowed;
}

type ArtifactSource = {
  kind: "artifact";
  perms: PermissionService;
  artifactId?: string;
  recipientId?: string;
  mutation?: boolean;
  roster?: (session: SessionRow) => Promise<string[]>;
};
type Publication = {
  artifact_id: string;
  version: number;
  actor_id: string;
  filename: string;
  content_type: "text/plain" | "text/markdown";
  size_bytes: number;
  published_at: Date;
  share_id: string;
  generation: number;
  policy_revision: number;
  retire_at: Date;
};

// The caller holds the organization policy lock. Resolve both sides of the
// publication in one tenant, for this request only. A checkout or an attachment
// with a matching filename cannot substitute for this publication.
async function artifactFiles(tx: Tx, principal: Member, sessionId: string, source: ArtifactSource) {
  const viewer = principal.userId;
  if (tenantOf(tx).userId !== viewer) return null;
  const [session] = await tx
    .select()
    .from(workSessions)
    .where(eq(workSessions.id, sessionId))
    .for(source.mutation ? "update" : "share");
  if (!session) return null;
  const { rows } = await tx.execute<Publication>(sql`
    select a.id as artifact_id,a.version,a.actor_id,a.filename,a.content_type,a.size_bytes,a.published_at,
      b.share_id,b.generation,b.policy_revision,b.retire_at
      from app.session_artifacts a
      cross join lateral app.session_artifact_binding(a.work_session_id,a.id,a.version) b
      where a.work_session_id=${sessionId} ${source.artifactId ? sql`and a.id=${source.artifactId}` : sql``}
      order by a.published_at desc,a.id desc`);
  const members = [
    ...new Set([
      viewer,
      session.createdBy,
      ...rows.map((row) => row.actor_id),
      ...(source.recipientId ? [source.recipientId] : []),
    ]),
  ];
  await tx
    .select({ id: orgMembers.userId })
    .from(orgMembers)
    .where(inArray(orgMembers.userId, members))
    .orderBy(orgMembers.userId)
    .for("share");
  await lockFollowAccess(tx);
  if ((await sessionAdmission(tx, source.perms, session)) !== "allowed") return null;
  const principals = await loadPrincipalFactsMany(tx, members);
  const resources = await sessionFactsForUsers(tx, session, members);
  const rules = await loadRules(tx);
  function reader(id: string, users = principals, sessions = resources) {
    const who = users.get(id);
    const facts = sessions.get(id);
    if (
      !who ||
      who.deactivated ||
      !facts ||
      !decidePermission(who, facts, rules, G.VIEW).allowed ||
      !decidePermission(who, facts, rules, G.FILES_VIEW).allowed
    )
      return null;
    return { who, facts };
  }
  const current = reader(viewer);
  if (!current) return null;
  const { who, facts } = current;
  const manager =
    session.status !== "archived" &&
    decidePermission(who, facts, rules, G.FILES_SHARE).allowed &&
    decidePermission(who, facts, rules, "work_session.visibility").allowed &&
    decidePermission(who, facts, rules, G.FULL_CONTROL).allowed;
  function eligible(id: string, users = principals, sessions = resources) {
    const grantTo = id !== viewer ? reader(id, users, sessions) : null;
    return (
      !!grantTo &&
      (["creator", "viewer", "device_owner"] as const).some((r) => grantTo.facts.relations.has(r))
    );
  }
  const recipientEligible = !!source.recipientId && eligible(source.recipientId);
  const items = rows.flatMap((row) => {
    const publisher = reader(row.actor_id);
    if (!publisher || !decidePermission(publisher.who, publisher.facts, rules, G.FILES_SHARE).allowed)
      return [];
    const own = row.actor_id === viewer;
    const resource = fileTarget(who, facts, rules, row.artifact_id, own ? "owner" : "share");
    return [
      {
        ...row,
        canShare: own && manager,
        downloadRuleId: resource.sessionFile?.downloadRuleId ?? null,
        canDownload: decidePermission(who, resource, rules, G.FILES_DOWNLOAD).allowed,
      },
    ];
  });
  // Sharing offers are private to the publisher. Resolve only the visible roster and
  // apply the very same participant ceilings and live reader check as a grant.
  const canPublish =
    session.status !== "archived" &&
    ([G.FILES_SHARE, G.FILES_REQUEST, G.PROMPT, "attachment.upload"] as const).every(
      (action) => decidePermission(who, facts, rules, action).allowed,
    );
  if (!source.roster || session.folderPreparationId || (!canPublish && !items.some((item) => item.canShare)))
    return { items, recipientEligible };
  const ids = await source.roster(session);
  const users = await loadPrincipalFactsMany(tx, ids);
  const sessions = await sessionFactsForUsers(tx, session, ids);
  const recipientIds = ids.filter((id) => eligible(id, users, sessions));
  // A private copy can be the only permitted publication on a reviewed launch.
  // It uses the owner's existing read decision, never a grant to oneself.
  if (!recipientIds.length && canPublish && viewer === session.createdBy && ids.includes(viewer))
    recipientIds.push(viewer);
  return { items, recipientEligible, offer: { canPublish, recipientIds } };
}

type CheckoutSource = { kind: "checkout"; perms: PermissionService };
type CheckoutAccess = { deviceId: string; projectId: string; sessionId: string; canPrompt: boolean };

/** A decision for this request only. A live checkout can supply names, never original bytes. */
export function decideWorkSessionFileAccess(
  tx: Tx,
  principal: Member,
  action: typeof G.FILES_VIEW,
  sessionId: string,
  source: ArtifactSource,
): ReturnType<typeof artifactFiles>;
export function decideWorkSessionFileAccess(
  tx: Tx,
  principal: Member,
  action: typeof G.FILES_VIEW,
  sessionId: string,
  source: CheckoutSource,
): Promise<CheckoutAccess | null>;
export function decideWorkSessionFileAccess(
  tx: Tx,
  principal: Member,
  action: FileAction,
  sessionId: string,
  fileId: string,
): Promise<boolean>;
export async function decideWorkSessionFileAccess(
  tx: Tx,
  principal: Member,
  action: FileAction,
  sessionId: string,
  source: string | CheckoutSource | ArtifactSource,
): Promise<CheckoutAccess | null | boolean | Awaited<ReturnType<typeof artifactFiles>>> {
  if (typeof source === "string")
    return (await allowedPromptFiles(tx, principal, action, sessionId, [source])).has(source.toLowerCase());
  if (action !== G.FILES_VIEW || tenantOf(tx).userId !== principal.userId) return null;
  if (source.kind === "artifact") return artifactFiles(tx, principal, sessionId, source);
  const [session] = await tx
    .select()
    .from(workSessions)
    .where(
      and(
        eq(workSessions.id, sessionId),
        isNull(workSessions.folderPreparationId),
        isNull(workSessions.checkoutConflict),
        inArray(workSessions.status, ["idle", "running", "waiting_approval"]),
      ),
    );
  if (!session || !CheckoutAdmission.safeParse(session.checkoutAdmission).success) return null;
  const target = await audienceTarget(tx, session.projectId);
  if (
    !target ||
    target.removed ||
    target.scratch ||
    target.device.id !== session.deviceId ||
    target.device.status !== "online" ||
    target.device.revokedAt ||
    !target.device.currentConnectionId
  )
    return null;
  const { perms } = source;
  if (
    target.unit &&
    ((await projectAccessDenial(tx, perms, principal.userId, target.unit)) ||
      (await isProjectArchived(tx, target.unit.id)))
  )
    return null;
  if ((await sessionAdmission(tx, perms, session)) !== "allowed") return null;
  const who = await loadPrincipalFacts(tx, principal);
  const facts = await sessionFacts(tx, principal.userId, session);
  const rules = await loadRules(tx);
  if (
    who.deactivated ||
    !decidePermission(who, facts, rules, "work_session.read").allowed ||
    !decidePermission(who, facts, rules, G.FILES_VIEW).allowed
  )
    return null;
  return {
    sessionId: session.id,
    deviceId: session.deviceId,
    projectId: session.projectId,
    canPrompt: decidePermission(who, facts, rules, G.PROMPT).allowed,
  };
}

export async function assertPromptPublication(
  tx: Tx,
  userId: string,
  sessionId: string,
  ids: readonly string[],
) {
  if (!ids.length) return;
  const allowed = await allowedPromptFiles(tx, { kind: "user", userId }, "attach", sessionId, ids);
  if (ids.some((id) => !allowed.has(id.toLowerCase())))
    throw new AuthzDeniedError({
      permission: "attachment.upload",
      layer: "resource",
      reason: "file_unavailable",
    });
}

/** Resolve both actors afresh on the same concrete transfer. A sponsor cannot lend a grant to an agent. */
export async function canMoveBotFile(
  tx: Tx,
  session: SessionRow,
  agentId: string,
  userId: string,
  direction: TransferDirection,
  attachmentId: string,
): Promise<boolean> {
  if (session.createdBy !== userId || session.startedByAgentId !== agentId) return false;
  const tool =
    direction === "to_device" ? BUILTIN_TOOLS.workSessionUpload : BUILTIN_TOOLS.workSessionDownload;
  const sponsor = await loadPrincipalFacts(tx, { kind: "user", userId });
  const agent = await loadPrincipalFacts(tx, { kind: "agent", agentId, onBehalfOfUserId: userId });
  if (sponsor.deactivated || agent.deactivated) return false;
  const rules = await loadRules(tx);
  const resource = fileTarget(
    agent,
    await sessionFacts(tx, userId, session, tool, { agentId }),
    rules,
    attachmentId,
    "share",
  );
  const forSponsor = {
    principal: sponsor,
    resource: fileTarget(
      sponsor,
      await sessionFacts(tx, userId, session, tool),
      rules,
      attachmentId,
      "share",
    ),
  };
  return [G.FILES_DOWNLOAD, G.FILES_SHARE, direction === "from_device" ? G.FILES_REQUEST : G.PROMPT].every(
    (action) => decidePermission(agent, resource, rules, action, forSponsor).allowed,
  );
}

/** The Agent Channel owns the turn, its source thread and the asker's continuing access. */
export type TransferOrigin = (
  tx: Tx,
  transfer: {
    agentId: string;
    eventId: string;
    conversationId: string;
    workSessionId: string;
    attachmentId: string;
    direction: TransferDirection;
    sizeBytes: number | null;
    sha256: string | null;
    actOnOutsideContent: boolean;
  },
) => Promise<boolean>;

export type CheckTransfer = (tx: Tx, row: TransferRow, sizeBytes: number | null) => Promise<boolean>;

async function promptTransfer(tx: Tx, row: TransferRow): Promise<boolean> {
  if (row.direction !== "to_device" || !row.workPromptId || row.agentId || row.eventId) return false;
  const [source] = await tx
    .select({
      author: workPrompts.authorUserId,
      name: attachments.filename,
      size: attachments.sizeBytes,
      sha: attachments.sha256,
    })
    .from(workPrompts)
    .innerJoin(workSessions, eq(workSessions.id, workPrompts.workSessionId))
    .innerJoin(
      attachments,
      and(eq(attachments.workPromptId, workPrompts.id), eq(attachments.uploaderId, workPrompts.authorUserId)),
    )
    .where(
      and(
        eq(workPrompts.id, row.workPromptId),
        eq(workSessions.id, row.workSessionId),
        inArray(workPrompts.status, ["dispatched", "running"]),
        eq(workSessions.deviceId, row.deviceId),
        eq(workSessions.conversationId, row.conversationId),
        eq(attachments.id, row.attachmentId),
      ),
    );
  if (
    !source?.author ||
    source.size !== row.sizeBytes ||
    source.sha !== row.sha256 ||
    workSessionFilePathRefusal(promptFilePath(source.name)) !== null
  )
    return false;
  // A human sends their own prompt's file to its host, never a download right for a different reader.
  return decideWorkSessionFileAccess(
    tx,
    { kind: "user", userId: source.author },
    "attach",
    row.workSessionId,
    row.attachmentId,
  );
}

/** Work Zone results (`0103-work-zone-results`): a server-requested read of the author's own turn output, rechecked like its request. */
async function resultTransfer(tx: Tx, perms: PermissionService, row: TransferRow): Promise<boolean> {
  if (!row.workPromptId || row.agentId || row.eventId) return false;
  const [command] = await tx
    .select({ payload: deviceCommands.payload })
    .from(deviceCommands)
    .where(
      and(
        eq(deviceCommands.id, row.id),
        eq(deviceCommands.deviceId, row.deviceId),
        eq(deviceCommands.workSessionId, row.workSessionId),
        eq(deviceCommands.kind, "session.file.read"),
        inArray(deviceCommands.status, ["pending", "sent", "acked"]),
      ),
    );
  const payload = SessionFileReadPayload.safeParse(command?.payload);
  if (
    !payload.success ||
    workSessionFilePathRefusal(payload.data.path) !== null ||
    payload.data.path.length !== row.pathLength ||
    payload.data.maxBytes !== row.maxBytes
  )
    return false;
  const [session] = await tx.select().from(workSessions).where(eq(workSessions.id, row.workSessionId));
  const [prompt] = await tx
    .select()
    .from(workPrompts)
    .where(and(eq(workPrompts.id, row.workPromptId), eq(workPrompts.workSessionId, row.workSessionId)));
  if (
    !session ||
    !prompt ||
    session.deviceId !== row.deviceId ||
    session.conversationId !== row.conversationId ||
    session.folderPreparationId
  )
    return false;
  return canDeliverResults(tx, perms, session, prompt);
}

/** Recheck the stored, single-use transfer at claim, after external I/O and before answering the caller. */
export function transferAuthority(
  perms: PermissionService,
  serverMaxBytes: number,
  origin?: TransferOrigin,
): CheckTransfer {
  return async (tx, row, bytes) => {
    if (bytes !== null && (bytes > row.maxBytes || bytes < 0)) return false;
    if (row.workPromptId) {
      if (row.direction === "from_device") {
        return (
          (bytes === null || bytes <= (await loadBotFileLimit(tx, null, serverMaxBytes)).bytes) &&
          resultTransfer(tx, perms, row)
        );
      }
      return (
        bytes !== null &&
        bytes <= (await loadBotFileLimit(tx, null, serverMaxBytes)).bytes &&
        promptTransfer(tx, row)
      );
    }
    const { agentId, eventId, workSessionId, direction, attachmentId } = row;
    if (!agentId || !eventId || !origin) return false;
    const [command] = await tx
      .select({ payload: deviceCommands.payload })
      .from(deviceCommands)
      .where(
        and(
          eq(deviceCommands.id, row.id),
          eq(deviceCommands.deviceId, row.deviceId),
          eq(deviceCommands.workSessionId, workSessionId),
          eq(deviceCommands.kind, direction === "to_device" ? "session.file.write" : "session.file.read"),
          inArray(deviceCommands.status, ["pending", "sent", "acked"]),
        ),
      );
    const payload =
      direction === "to_device"
        ? SessionFileWritePayload.safeParse(command?.payload)
        : SessionFileReadPayload.safeParse(command?.payload);
    if (
      !payload.success ||
      workSessionFilePathRefusal(payload.data.path) !== null ||
      payload.data.path.length !== row.pathLength
    )
      return false;
    if (
      "maxBytes" in payload.data
        ? payload.data.maxBytes !== row.maxBytes
        : payload.data.sizeBytes !== row.sizeBytes || payload.data.sha256 !== row.sha256
    )
      return false;
    const own = await ownBotSession(tx, { agentId, workSessionId });
    if (!own || own.bot.originConversationId !== row.conversationId) return false;
    const { session, bot } = own;
    const { userId } = tenantOf(tx);
    if (
      (userId !== null && userId !== bot.sponsorUserId) ||
      session.deviceId !== row.deviceId ||
      session.folderPreparationId ||
      (session.mcpBound && direction === "from_device") ||
      ["archived", "completed", "failed", "host_offline", "provisioning"].includes(session.status) ||
      (direction === "to_device" && session.status !== "idle")
    )
      return false;
    const profile = await loadBotProfile(tx, agentId);
    if (!profile?.enabled || profile.id !== bot.profileId || profile.sponsorUserId !== bot.sponsorUserId)
      return false;
    const status = await profileStatus(tx, perms, profile);
    if (!status.active || profileScopeRefusal(profile, status, session)) return false;
    if (bytes !== null && bytes > (await loadBotFileLimit(tx, profile, serverMaxBytes)).bytes) return false;
    if (
      !(await origin(tx, {
        agentId,
        eventId,
        workSessionId,
        attachmentId,
        direction,
        conversationId: row.conversationId,
        sizeBytes: row.sizeBytes,
        sha256: row.sha256,
        actOnOutsideContent: profile.actOnOutsideContent,
      }))
    )
      return false;
    return canMoveBotFile(tx, session, agentId, bot.sponsorUserId, direction, attachmentId);
  };
}
