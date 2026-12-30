export { contextSessionNames, readSessionForPerson } from "./bot-read";

import { randomUUID } from "node:crypto";
import type {
  ConnectorBridgeCapability,
  OcwMcpScope,
  WorkspaceMcpCapability,
  WorkspaceMcpGrant,
} from "@ocw/contracts";
import type { FastifyRequest } from "fastify";
import type { DeviceCommandRow } from "../device";
import { type TransferOrigin, transferAuthority } from "./file-authority";
import { retainMcpSources } from "./mcp-audience";
import { createSessionControl, type WorkSessionControl } from "./session-control";

export {
  type ArtifactSelection,
  recheckArtifactSelection,
  resolveArtifactSelection,
} from "./artifact-selection";
// 07.42 (ADR-0117 §1): the lease a device names in every connector call.
export type { ConnectorLease } from "./connector-principal";
export { decideWorkSessionFileAccess, type TransferOrigin } from "./file-authority";
export { resolveHostFileSelection } from "./host-files";
export { dependentMcpTopics } from "./mcp-audience";

import type { WorkspaceMcpLease } from "@ocw/contracts";
import {
  type BotWorkSessionReadModel,
  CreateWorkSessionRequest,
  EventTypes,
  WORK_SESSION_GRAINS as G,
  Id,
  WorkPermissionDenied,
  WorkProjectUpdatedEvent,
  WorkSessionAccessChanged,
} from "@ocw/contracts";
import { orgMembers, permissionRules, type Tx, workPrompts, workSessions } from "@ocw/db";
import { eq, sql } from "drizzle-orm";
import type { ApiModule, Core } from "../../core";
import type { WorkPromptPrincipal } from "../connectors";
import type { DeviceRef } from "../device";
import type { McpPrincipal, McpSource } from "../ocw-mcp";
import {
  type ConnectorLease,
  type ConnectorTurnView,
  connectorStartPrincipal,
  connectorTurnView,
  grantConnectorGeneration,
  resolveConnectorPrincipal,
  retireConnectorGeneration,
  taintConnectorSession,
} from "./connector-principal";
import { grantMcpCommand, resolveMcpPrincipal, retireMcpGeneration } from "./mcp-principal";

export { workApprovalRecipients } from "./approval-notices";
export { currentFollowSources } from "./follow-notices";

import type { HttpError } from "../../lib/errors";
import { createAccountPoolPort } from "../account-pool";
import type { ApprovalService } from "../approval";
import type { ObjectStorage } from "../artifact";
import type { DeviceHub } from "../device";
import { AuthzDeniedError, createPermissionService, recordAuthzDenial } from "../organization";
import type { SkillsModule } from "../skills";
import { expireAdmissions, sessionAdmission } from "./admission";
import { registerApprovalExpiry } from "./approval-expiry";
import { createArtifactRecovery } from "./artifact-commit";
import { registerArtifactRoutes } from "./artifact-routes";
import { registerArtifactRuntime } from "./artifact-runtime";
import { registerCompletedArchive } from "./auto-archive";
import { type BotFiles, createBotFiles } from "./bot-files";
import { registerBotProfileRoutes } from "./bot-profile";
import { type BotReadParams, readBotWorkSession } from "./bot-read";
import { type BotSessions, createBotSessions } from "./bot-sessions";
import type { CloneLookup } from "./clone-url";
import { addFolder, type ComputerService, type FolderAdded, type FolderFailed } from "./computers";
import { registerPauseScan } from "./continuity";
import { sessionFacts, sessionOriginNames } from "./facts";
import { registerFileTransferRoutes } from "./file-transfer-routes";
import { following } from "./follow";
import { createLaunchContext } from "./launch-context";
import { loadWorkZonePolicy, serverFileMaxBytes } from "./policy";
import { registerWorkZonePreferenceRoutes } from "./preferences";
import { finishProjectProposal, type ProjectToolService, registerWorkProjectKinds } from "./project-kinds";

export type { ComputerService } from "./computers";
export type { ProjectToolService } from "./project-kinds";

import type { WorkCardReader } from "../chat";
import { createSessionChildHandler, registerChildResults } from "./child-sessions";
import { registerDeviceFolderRoutes } from "./device-folders";
import { createLaunchCardReader, launchCardEvents } from "./launch-card";
import { registerProjectRoutes } from "./projects";
import { createDeviceProjectHandler, registerProjectCreationRoutes } from "./projects-create";
import { registerProjectRemovalRoutes } from "./projects-remove";
import { createProposalStarts } from "./proposal-starts";
import {
  listProposableProjects,
  prepareProposal,
  proposeFinding,
  proposeWorkZone,
  startProposal,
  type WorkZoneProposalService,
  workZoneStartKind,
} from "./proposals";
import { createModelProxySessionPort, type ModelProxySessionPort } from "./proxy-port";
import { createReadOnlySessions, type ReadOnlySessions } from "./read-only";
import { createSessionToolHandler } from "./rename";
import { revokeCauseOf } from "./revoke-cause";
import { registerWorkSessionRoutes } from "./routes";
import { registerScratchExpiry } from "./scratch-expiry";
import { WorkSessionService } from "./service";
import { createSessionSettleHandler } from "./settle";
import { registerSkillBundleRoutes } from "./skills-bundle-routes";
import { registerSessionSkillRoutes } from "./skills-view";
import {
  createWorkSession,
  type WorkSessionActor,
  type WorkSessionStartInput,
  type WorkSessionStartOptions,
  type WorkSessionStartResult,
} from "./start";
import { mayReadTranscript, replayPayload } from "./transcript";

// 07.16-20 (PD-12, PD-16): the wake handler refreshes the live card with the start's own composer.
export { composeWorkSessionCard } from "./bot-card";
// 07.17.1.1-11 (PD-06, PD-16): the file routes' service types (the service itself is `WorkSessionModule.botFiles`).
export type {
  BotFileAuditFacts,
  BotFileFinished,
  BotFilePrepared,
  BotFiles,
  BotFileUploadParams,
} from "./bot-files";
// 07.16-11 (PD-17): delivery asks whether a bot's turn is offered the Work Zone tools, and with which context.
export { workZoneOfferFor } from "./bot-offer";
// 07.16-07 (PD-04 … PD-06): the start route, the arbiter, the offer and the web read a bot's profile status.
export {
  type BotProfileRow,
  type BotProfileStatus,
  botLayerForSession,
  loadBotProfile,
  profileScopeRefusal,
  profileStatus,
} from "./bot-profile";
// 07.16-17 (PD-14, D-10): what a bot reads about its own session; 07.16-20's wake names the same deciders.
export { type BotReadParams, sessionDeciders } from "./bot-read";
// 07.16-15 (PD-03, PD-10 … PD-13): a bot's own start, its audience, its card and the one ownership rule; 07.16-16 its
// prompt and stop, and the one audit builder of the bot's Work Zone routes.
export {
  auditBotWorkSession,
  type BotSessions,
  type BotWorkSessionRow,
  botSessionAudience,
  type ConversationReaders,
  ownBotSession,
  refusedAnswer,
} from "./bot-sessions";
// 07.13 (D-10, D-19, D-32, PD-09, PD-10): the per-turn browser grant, the session's browser state and who answers a
// browser approval, for the work-browser module (08, 10, 17).
export {
  type BrowserApprover,
  type BrowserAsker,
  browserApproverRule,
  browserGrantFor,
  browserRequestOf,
  browserStateOf,
} from "./browser-grant";
// 07.22-12 (D-18): the resolver type a stack passes for clone checks (tests use a fixed table).
export type { CloneLookup } from "./clone-url";
export { activeSessionsByDevice } from "./device-sessions";
export { sessionFacts, sessionFactsForUsers } from "./facts";
export { loadWorkGrowthFeedback, type WorkGrowthFeedback } from "./growth-feedback";
export { sessionNotFound } from "./hidden";
export { createWorkSessionAttachmentScope } from "./images";
export type { OrgQueueOptions, OrgTask } from "./org-queue";
export { changeSessionDefaults, decideArtifactStorage, loadWorkZonePolicy } from "./policy";
export { projectFacts } from "./projects";
// The signed-in member and an approved personal agent proposal use the same creation path.
export {
  type CreateWorkProjectResult,
  createWorkProject,
  type WorkProjectCreationCode,
} from "./projects-create";
export {
  type ProposalStartOutcome,
  WORK_ZONE_PROPOSAL_RESOURCE,
  type WorkZoneProposalService,
} from "./proposals";
// 07.18.1-10 (D-05, D-09, ADR-0057): what the model proxy asks about a proxied session, inside its own transaction.
export {
  createModelProxySessionPort,
  MOVED_TO_DEVICE_LOGIN,
  type ModelProxySessionPort,
  type ProxyAccountVerdict,
  type ProxyEnsureResult,
  type ProxyLimitedInput,
  type ProxyRefusalReason,
  type ProxySession,
} from "./proxy-port";
export type { ReadOnlySessions } from "./read-only";
export { revokeCauseOf } from "./revoke-cause";
export {
  ACTIVE_STATES,
  BACKGROUND_DRAIN_MS,
  type ReauthorizeReason,
  WorkSessionService,
  wsTopic,
} from "./service";
export type {
  WorkSessionActor,
  WorkSessionStartCode,
  WorkSessionStartFailure,
  WorkSessionStartInput,
  WorkSessionStartOptions,
  WorkSessionStartResult,
} from "./start";
export { heuristicTitle } from "./title";
export { mayReadTranscript, transcriptEvent } from "./transcript";
// 07.6-13 (D-11): the digest names a session's team project with the same per-viewer decision (07.10, PD-04).
export { projectNamedFor, type SessionProject, type ViewerFilter } from "./viewer-fields";

/** The work-session module object: its routes, and session creation for other modules (07.5-08 proposals). */
export interface WorkSessionModule extends ApiModule {
  /** Per-viewer projection of a live system notice for Chat and AI Chat. */
  readWorkCard: WorkCardReader;
  /** Null leaves unrelated denials to the ordinary route auditor. */
  reportDenial(req: FastifyRequest, error: HttpError): Promise<{ denialId?: string } | null>;
  finishFolder: WorkSessionService["finishFolder"];
  /** The maintenance tick's end of private requests nobody answered (ADR-0085, ADR-0154). */
  expireAdmissions(): Promise<void>;
  commandPermit: WorkSessionService["commandExecution"];
  grantMcpCommand(
    tx: Tx,
    device: DeviceRef,
    cmd: DeviceCommandRow,
    capability: WorkspaceMcpCapability | undefined,
    supported: readonly OcwMcpScope[],
  ): Promise<WorkspaceMcpGrant | undefined>;
  retireMcpGeneration: typeof retireMcpGeneration;
  retainMcpSources(tx: Tx, principal: McpPrincipal, sources: readonly McpSource[]): Promise<boolean>;
  resolveMcpPrincipal(tx: Tx, device: DeviceRef, lease: WorkspaceMcpLease): Promise<McpPrincipal | null>;
  /** 07.42 (ADR-0117): whose accounts a connector call of this lease uses; null = nobody's, the call does not run. */
  resolveConnectorPrincipal(
    tx: Tx,
    device: DeviceRef,
    lease: ConnectorLease,
  ): Promise<WorkPromptPrincipal | null>;
  /** A new generation for a `prompt` command and the principal that holds it; null = no connector tools for it. */
  grantConnectorGeneration(
    tx: Tx,
    device: DeviceRef,
    cmd: DeviceCommandRow,
    capability: ConnectorBridgeCapability | undefined,
  ): Promise<WorkPromptPrincipal | null>;
  /** Whose tools a `session.start` shows; its generation is never stored, so no call can use it. */
  connectorStartPrincipal(
    tx: Tx,
    device: DeviceRef,
    cmd: DeviceCommandRow,
    capability: ConnectorBridgeCapability | undefined,
  ): Promise<WorkPromptPrincipal | null>;
  /** 07.42-13: the session and the turn of a call that waits for an approval, for whoever reads the session. */
  connectorTurnView(tx: Tx, lease: ConnectorLease): Promise<ConnectorTurnView | null>;
  retireConnectorGeneration: typeof retireConnectorGeneration;
  /** 07.42 (ADR-0117 §3): a connected service answered in this prompt; the session now holds outside content. */
  taintConnectorSession(tx: Tx, principal: WorkPromptPrincipal): Promise<void>;
  /**
   * Start a session for `actor` in their own tenant transaction, with the checks of `POST /work-sessions`. A Work
   * Zone proposal passes only projectId, deviceId, runtime and prompt (never a mode: it starts at `default` or lower).
   */
  start(
    tx: Tx,
    actor: WorkSessionActor,
    input: WorkSessionStartInput,
    opts?: WorkSessionStartOptions,
  ): Promise<WorkSessionStartResult>;
  /**
   * Work Zone proposals (07.5-08): the Agent Channel routes call these inside the turn's human's tenant transaction.
   * Null when the module was built without the approval service (no `work_zone.start` kind to request).
   */
  proposals: WorkZoneProposalService | null;
  /** ADR-0129: `ocw_work_zone_read` and `ocw_work_zone_control`. Null without the approval service. */
  sessionControl: WorkSessionControl | null;
  projectTools: ProjectToolService | null;
  /** ADR-0186: sessions that only look into a project, for the night review of a mini app. */
  readOnly: ReadOnlySessions;
  /** ADR-0185: the chat's computer card. */
  computers: ComputerService;
  /**
   * 07.16-15 (PD-03): a bot's own Work Zone sessions. The Agent Channel routes call these inside the bot's sponsor's
   * tenant transaction; every start goes through `start` above (`createWorkSession` with the agent layer).
   */
  bots: BotSessions;
  /**
   * 07.16-17 (PD-14): the bounded, redacted, repo-relative read of a bot's own session (`ocw_work_session_read`), in
   * the sponsor's tenant transaction, after the Agent Channel route found the session and claimed the call.
   */
  botRead(tx: Tx, p: BotReadParams): Promise<BotWorkSessionReadModel>;
  /**
   * 07.17.1.1-11 (D-02 … D-07, D-13): one file move between a bot's conversation and its own session. The Agent
   * Channel's file routes call `limitFor`, `prepare*` and `finish` inside their transactions and `deadlineFor` and
   * `waitForAck` between them (PD-06, PD-18).
   */
  botFiles: BotFiles;
  /**
   * 07.18.1-10 (D-05, D-09, D-11; ADR-0057): the model proxy's view of a proxied session (`resolve`, read-only) and the
   * one account rule when its sticky account cannot serve (`ensure`, the service's `ensureAccount` under the row lock).
   */
  proxyPort: ModelProxySessionPort;
}

/**
 * work-session module: Work Zone sessions on a paired device, the shared prompt queue with its server-side
 * arbiter (one execution authority), approvals, interrupt, diff relay, and ingestion of Unified Session
 * Event Protocol events from the Device Link (it is the device hub's session handler).
 */
export function createWorkSessionModule(
  core: Core,
  hub: DeviceHub,
  deps: {
    storage?: ObjectStorage | null;
    transferOrigin?: TransferOrigin;
    /** 07.5-08: the approve-and-apply primitive, where the `work_zone.start` kind is registered. */
    approvals?: ApprovalService | null;
    /**
     * 07.17.1.1 (PD-18), test hook: the bot file transfer deadline for a size. Absent in production
     * (`transferDeadlineMs`); a test stack sets it through `botFileDeadlineMs`, never through the environment.
     */
    botFileDeadlineMs?: (bytes: number) => number;
    /** 07.17.1.1 review WR-01, test hook: a shorter idle cut for a transfer stream (`BOT_FILE_LIMITS.transferIdleMs`). */
    botFileTransferIdleMs?: number;
    /**
     * 07.22-12 (D-18): how a Git site's host is resolved before a copy is sent to a device. Absent in production
     * (`dns.promises.lookup`); a test stack passes a fixed table through `cloneLookup`, never through the environment.
     */
    cloneLookup?: CloneLookup;
    /**
     * 07.27-06 (D-23, D-24): the skills module; a session's skill bundle (07.27-13) and its per-viewer skills view
     * (07.27-31) go through it. Absent = neither route is registered.
     */
    skills?: SkillsModule | null;
  } = {},
): WorkSessionModule {
  const perms = createPermissionService(core);
  const pool = createAccountPoolPort(core);
  const artifacts = { core, hub, perms };
  const recovery = createArtifactRecovery(artifacts);
  const service = new WorkSessionService({
    launch: createLaunchContext(core, hub),
    launchCards: launchCardEvents(core),
    artifacts,
    folders: () => core.localFolders,
    db: core.db,
    realtime: core.realtime,
    audit: core.audit,
    hub,
    log: core.log,
    perms,
    storage: deps.storage ?? null,
    // 07.6 (AUTO-06): a finished session enqueues its memory summary job.
    jobs: core.jobs,
    notices: core.notices,
    // 07.18 (D-02, D-05, PD-02): sessions on pool-capable devices start on, and switch between, pool accounts.
    pool,
    poolHealth: core.poolHealth,
    // 07.18.1 (D-02, D-04): a proxy account's per-session credential, minted for the frame actually sent.
    proxyTokens: core.identity,
    // ADR-0045: a prompt file's limit is the lower of this ceiling and the organization's.
    serverFileMaxBytes: serverFileMaxBytes(core.env),
    // 07.27-13 (D-23): sessions on skills-capable devices get a bundle only when its device route is served.
    skillBundles: Boolean(deps.skills),
  });
  hub.setSessionHandler(service);
  const children = { core, svc: service, startDeps: { core, perms, svc: service, hub } };
  // 07.13.1.1 (D-07, PD-09): the session agent's rename (`session.rename`) and 07.13.1.1.2 (D-06) settle
  // (`session.settle`) are decided here, each answered on its socket only.
  hub.setSessionToolHandler({
    ...createSessionToolHandler(core, service, perms),
    ...createSessionSettleHandler(core, service, perms),
    // ADR-0158: the child sessions a session's agent starts, and their answers' way back.
    ...createSessionChildHandler(core, children),
  });
  registerChildResults(core, children);
  // 07.22 (D-07, D-21): a device's `project.create.result` and the acks of `project.create` settle creations here; the
  // team project is created only on the device's success.
  let folderAdded: FolderAdded | null = null;
  let folderFailed: FolderFailed | null = null;
  const projectHandler = createDeviceProjectHandler({
    core,
    perms,
    hub,
    svc: service,
    afterCreation: (tx, creation, unitId, folderId) =>
      finishProjectProposal(tx, { core, perms, service }, start, creation, unitId, folderId),
    afterPersonal: async (tx, creation, projectId) => {
      if (!creation.cardMessageId) return;
      await folderAdded?.(tx, {
        creationId: creation.id,
        cardMessageId: creation.cardMessageId,
        userId: creation.requestedBy,
        deviceId: creation.deviceId,
        projectId,
      });
    },
    afterFailure: async (tx, creation) => {
      if (creation.cardMessageId)
        await folderFailed?.(tx, { creationId: creation.id, cardMessageId: creation.cardMessageId });
    },
  });
  hub.setProjectHandler(projectHandler);
  // 07.11 (D-02, PD-03): the org's runtime updates level reaches the device module only through this source.
  hub.setRuntimePolicySource(async (tx) => (await loadWorkZonePolicy(tx)).runtimeUpdates);

  // Following a session's stream is `work_session.read` on that session, with the facts of `sessionFacts` (the session's
  // audience, D-04/D-09; RLS scopes the lookup to the org). Nobody outside the audience subscribes `ws:<id>`. A refusal
  // carries why, as a code (D-13), for the `revoked` frame of a live re-decision.
  core.realtime.registerTopicAuthorizer("ws", async (auth, workSessionId) =>
    core.db.withTenant({ organizationId: auth.organizationId, userId: auth.userId }, async (tx) => {
      const [row] = await tx
        .select({ id: workSessions.id, createdBy: workSessions.createdBy, deviceId: workSessions.deviceId })
        .from(workSessions)
        .where(eq(workSessions.id, workSessionId));
      if (!row) {
        // 07.9-12: the audience backstop hides a session outside the person's relations, which is exactly the
        // resolver's `not_in_audience`. A live subscription the audience just removed is told so (`visibility`); a
        // first subscribe never shows the cause (`authorizeTopic` is a boolean), so no id is confirmed to anyone.
        const exists = await tx.execute(sql`select app.work_session_exists(${workSessionId}::uuid) as e`);
        if ((exists.rows[0] as { e: boolean } | undefined)?.e !== true) return false;
        // The backstop also hides every session from a member who is no longer active; the resolver would refuse them
        // as a principal before any audience check, so the cause is theirs (`role`), not the session's (07.9 ledger).
        const [member] = await tx
          .select({ deactivatedAt: orgMembers.deactivatedAt })
          .from(orgMembers)
          .where(eq(orgMembers.userId, auth.userId));
        return {
          allowed: false as const,
          cause:
            !member || member.deactivatedAt !== null
              ? revokeCauseOf({ layer: "user", reason: "deactivated" })
              : revokeCauseOf({ layer: "resource", reason: "not_in_audience" }),
        };
      }
      const { allowed, denial } = await perms.decide(
        tx,
        { kind: "user", userId: auth.userId },
        "work_session.read",
        await sessionFacts(tx, auth.userId, row),
      );
      if (allowed) return true;
      let rulePermission: string | null = null;
      if (denial?.ruleId) {
        const [rule] = await tx
          .select({ permission: permissionRules.permission })
          .from(permissionRules)
          .where(eq(permissionRules.id, denial.ruleId));
        rulePermission = rule?.permission ?? null;
      }
      return { allowed: false as const, cause: revokeCauseOf(denial, rulePermission) };
    }),
  );
  // Recompute the foreground member's rights in their own tenant and reader context. Only the
  // confirmed, unambiguous parent turn counts. A sponsor, steer author or queued writer does not.
  core.realtime.registerWorkActivity((organizationId, sessionId, userId) =>
    core.db.withTenant({ organizationId, userId }, async (tx) => {
      const [s] = await tx.select().from(workSessions).where(eq(workSessions.id, sessionId));
      if (!s) return null;
      const facts = await sessionFacts(tx, userId, s);
      const resolver = await perms.usersDecider(tx, [userId]);
      const allowed = (grain: typeof G.VIEW | typeof G.PROMPT | typeof G.DIFF_VIEW) =>
        resolver.allowed([userId], grain, () => facts).length === 1;
      if (!allowed(G.VIEW)) return null;
      const canViewDiff = !s.folderPreparationId && allowed(G.DIFF_VIEW);
      const canType =
        s.status !== "archived" &&
        (!s.folderPreparationId || s.createdBy === userId) &&
        allowed(G.PROMPT) &&
        (await sessionAdmission(tx, perms, s, userId)) === "allowed";
      const turn = canType && (await service.approvalTurn(tx, s));
      const [active] = turn
        ? await tx
            .select({
              author: workPrompts.authorUserId,
              agent: workPrompts.authorAgentId,
              status: workPrompts.status,
            })
            .from(workPrompts)
            .where(eq(workPrompts.id, turn.promptId))
        : [];
      return {
        canType,
        canViewDiff,
        controlling: active?.status === "running" && !active.agent && active.author === userId,
        following: await following(tx, sessionId, userId),
      };
    }),
  );
  core.realtime.registerReplayGuard("ws", (tx, ctx, id) => mayReadTranscript(tx, perms, id, ctx.userId));
  core.realtime.registerReplayMapper("ws", (type, payload) =>
    type === EventTypes.workSessionAccessChanged
      ? (WorkSessionAccessChanged.safeParse(payload).data ?? {})
      : replayPayload(type, payload),
  );
  // A team project's teams or repositories changed (P-09): who may see its sessions changed for anyone in the
  // organization, so every live subscription is re-decided (coalesced by the gateway queue), as for `units.updated`.
  core.realtime.registerSubscriptionInvalidator(EventTypes.workProjectUpdated, (topic, payload) =>
    topic.startsWith("org:") && WorkProjectUpdatedEvent.safeParse(payload).success ? {} : null,
  );

  const start: WorkSessionModule["start"] = (tx, actor, input, opts) =>
    createWorkSession(tx, { core, perms, svc: service, hub }, actor, input, opts);

  // 07.5-08 (D-03, P-08): Start on a bot's proposal is `createWorkSession` for the person who pressed it.
  let proposals: WorkZoneProposalService | null = null;
  let sessionControl: WorkSessionControl | null = null;
  if (deps.approvals) {
    const approvals = deps.approvals;
    approvals.register(
      workZoneStartKind({
        core,
        perms,
        // ADR-0154: on someone else's device a start may answer with a private request to its owner. Parsed like a
        // request's body: a start that waits is stored, and only that exact form can be read back.
        start: (tx, actor, input, opts) =>
          createWorkSession(
            tx,
            { core, perms, svc: service, hub },
            actor,
            CreateWorkSessionRequest.parse(input),
            {
              ...opts,
              allowDraft: true,
            },
          ),
      }),
    );
    // ADR-0129: the owner's existing sessions, read and governed by their personal agent (`work_zone.change`).
    sessionControl = createSessionControl({ core, perms, svc: service, hub, approvals });
    service.proposalStarts = createProposalStarts(core, approvals);
    const proposalDeps = { core, perms, approvals };
    proposals = {
      prepare: (tx, p) => prepareProposal(tx, proposalDeps, p),
      propose: (tx, p) => proposeWorkZone(tx, proposalDeps, p),
      proposeFinding: (tx, p) => proposeFinding(tx, proposalDeps, p),
      start: (tx, p) => startProposal(tx, approvals, p),
      listProjects: (tx, p) => listProposableProjects(tx, proposalDeps, p),
    };
  }

  // 07.16-15 (PD-03): a bot's start is `createWorkSession` for its sponsor, with the bot's caps as the agent layer.
  // 07.16-16 (PD-13): its follow-up prompts and its stop are the bodies people's routes use (`controller.ts`).
  const bots = createBotSessions({
    core,
    start,
    controller: { core, svc: service, startDeps: { core, perms, svc: service, hub } },
  });
  // 07.17.1.1-11 (PD-06 … PD-18): a bot's file moves, decided for its sponsor and bounded by the server's ceiling.
  const checkTransfer = transferAuthority(perms, serverFileMaxBytes(core.env), deps.transferOrigin);
  const botFiles = createBotFiles({
    checkTransfer,
    core,
    hub,
    svc: service,
    perms,
    storage: deps.storage ?? null,
    serverMaxBytes: serverFileMaxBytes(core.env),
    ...(deps.botFileDeadlineMs ? { deadlineMs: deps.botFileDeadlineMs } : {}),
  });

  const computers: ComputerService = {
    addFolder: (tx, actor, input) => addFolder(tx, { core, perms, hub }, actor, input),
    onFolderAdded(listener) {
      folderAdded = listener;
    },
    onFolderFailed(listener) {
      folderFailed = listener;
    },
    onConnected: (listener) => hub.onDeviceReady(listener),
  };

  return {
    name: "work-session",
    readOnly: createReadOnlySessions(children),
    computers,
    readWorkCard: createLaunchCardReader({ core, svc: service, perms }),
    async reportDenial(req, error) {
      const auth = req.auth;
      const route = req.routeOptions.url;
      if (!auth || !route || !/^\/api\/v1\/work-sessions\/:id(?:\/|$)/u.test(route)) return null;
      const sessionId = Id.safeParse((req.params as { id?: unknown })?.id).data;
      if (!sessionId) return null;
      // A typed participant refusal commits the assignment audit and is then
      // rethrown by its route. Use the same final handler as a rolled-back decision.
      const refusal =
        error instanceof AuthzDeniedError
          ? error
          : error.statusCode === 403 &&
              error.code === "participant_protected" &&
              route.endsWith("/participants/:userId/template")
            ? new AuthzDeniedError({
                permission: G.FULL_CONTROL,
                layer: "resource",
                reason: "participant_protected",
              })
            : error.statusCode === 403 && error.code === "approval_not_yours"
              ? new AuthzDeniedError({
                  permission: G.APPROVE,
                  layer: "resource",
                  reason: "approval_not_yours",
                })
              : null;
      if (!refusal) return null;
      const event = WorkPermissionDenied.safeParse({
        sessionId,
        denialId: randomUUID(),
        action: refusal.denial.permission,
        reason: "not_allowed",
      });
      if (!event.success) return null;
      const { denialId } = event.data;
      const actor = { organizationId: auth.organizationId, userId: auth.userId };
      const deviceId = await core.db
        .withTenant(actor, async (tx) => {
          const [row] = await tx
            .select({ deviceId: workSessions.deviceId })
            .from(workSessions)
            .where(eq(workSessions.id, sessionId));
          return row?.deviceId ?? null;
        })
        .catch(() => null);
      await recordAuthzDenial(core, req, refusal, { sessionId, denialId, deviceId });
      // A true hidden row is audited without revealing it, even if membership
      // is restored later. A protected diff can be refused to a current reader.
      if (!deviceId || event.data.action === G.VIEW) return {};
      try {
        const readable = await core.db.withTenant(actor, async (tx) => {
          const [row] = await tx
            .select({
              id: workSessions.id,
              createdBy: workSessions.createdBy,
              deviceId: workSessions.deviceId,
            })
            .from(workSessions)
            .where(eq(workSessions.id, sessionId));
          if (!row || row.deviceId !== deviceId) return false;
          const facts = await sessionFacts(tx, auth.userId, row);
          return (await perms.decide(tx, { kind: "user", userId: auth.userId }, G.VIEW, facts)).allowed;
        });
        if (!readable) return {};
        await core.realtime.publishEphemeral(`user:${auth.userId}`, EventTypes.permissionDenied, event.data);
        return refusal.hidden ? {} : { denialId };
      } catch {
        req.log.warn("Could not deliver a private work session decision");
        return {};
      }
    },
    finishFolder: (tx, row, reason) => service.finishFolder(tx, row, reason),
    expireAdmissions: () => expireAdmissions(core, service),
    commandPermit: (tx, cmd) => service.commandExecution(tx, cmd),
    grantMcpCommand: (tx, device, cmd, capability, supported) =>
      grantMcpCommand(tx, { perms, service }, device, cmd, capability, supported),
    retireMcpGeneration,
    retainMcpSources: (tx, principal, sources) =>
      retainMcpSources(tx, { perms, service }, principal, sources),
    resolveMcpPrincipal: (tx, device, lease) => resolveMcpPrincipal(tx, { perms, service }, device, lease),
    resolveConnectorPrincipal: (tx, device, lease) =>
      resolveConnectorPrincipal(tx, { perms, service }, device, lease),
    grantConnectorGeneration: (tx, device, cmd, capability) =>
      grantConnectorGeneration(tx, { perms, service }, device, cmd, capability),
    connectorStartPrincipal: (tx, device, cmd, capability) =>
      connectorStartPrincipal(tx, { perms, service }, device, cmd, capability),
    connectorTurnView: (tx, lease) => connectorTurnView(tx, { perms }, lease),
    retireConnectorGeneration,
    taintConnectorSession: (tx, principal) => taintConnectorSession(tx, { service }, principal),
    register(app) {
      registerWorkSessionRoutes(app, core, hub, service);
      registerArtifactRoutes(app, artifacts);
      registerArtifactRuntime(app, artifacts);
      app.addHook("onReady", recovery.start);
      registerProjectRoutes(app, core, perms, service);
      if (deps.approvals)
        registerProjectRemovalRoutes(
          app,
          core,
          perms,
          { core, svc: service, startDeps: { core, svc: service, hub, perms } },
          deps.approvals,
        );
      // 07.23-20 (D-07, R8): a Work Zone origin chip is named only for viewers who may read the session.
      core.originNames?.register("work_session", sessionOriginNames(perms));
      // 07.22 (D-07): `POST /work-projects/creations`, a creation's state, and where the viewer may create.
      // 07.22-12 (D-21, Pitfall 1): a creation its device never answered ends `expired` at its expiry, its command
      // closed. Registered with the routes (once per app), not when a module object is built.
      registerApprovalExpiry(core, service);
      registerPauseScan(core, service);
      registerCompletedArchive(core, { core, svc: service, startDeps: { core, svc: service, hub, perms } });
      registerScratchExpiry(core, { core, svc: service, startDeps: { core, svc: service, hub, perms } });
      core.jobs.work("work_project.creation_expire", (data) => projectHandler.expireCreation(data));
      registerDeviceFolderRoutes(app, core, perms, hub);
      registerProjectCreationRoutes(
        app,
        core,
        perms,
        hub,
        deps.cloneLookup ? { cloneLookup: deps.cloneLookup } : {},
      );
      // 07.13.1.1.3 (D-02): the caller's own Work Zone start preference, `GET` / `PUT /me/work-zone-preferences`.
      registerWorkZonePreferenceRoutes(app, core, perms);
      // 07.16 (D-01 … D-03): a bot's Work Zone profile and the per-bot device consent; changes sweep the device.
      registerBotProfileRoutes(app, core, perms, service);
      // 07.27 (D-23, D-24): the skills a session loaded, as the viewer may see them (07.27-31).
      if (deps.skills) registerSessionSkillRoutes(app, core, { perms, skills: deps.skills });
      // 07.17.1.1 (D-08, PD-05): the device side of a bot's file move, `GET /api/v1/runtime/files/:transferId`.
      registerFileTransferRoutes(app, core, {
        checkTransfer,
        service,
        storage: deps.storage ?? null,
        ...(deps.botFileTransferIdleMs ? { idleMs: deps.botFileTransferIdleMs } : {}),
      });
      // 07.27 (D-23, D-34): the device side of a session's skill bundle, `GET /api/v1/runtime/skills/:bundleId` (07.27-13).
      if (deps.skills) registerSkillBundleRoutes(app, core, { skills: deps.skills });
    },
    start,
    proposals,
    sessionControl,
    projectTools: deps.approvals
      ? registerWorkProjectKinds({
          core,
          perms,
          hub,
          service,
          approvals: deps.approvals,
          ...(deps.cloneLookup ? { cloneLookup: deps.cloneLookup } : {}),
        })
      : null,
    bots,
    botRead: (tx, p) => readBotWorkSession(tx, { core, perms }, p),
    botFiles,
    proxyPort: createModelProxySessionPort(service, pool, {
      audit: core.audit,
      realtime: core.realtime,
      poolHealth: core.poolHealth,
    }),
    // Shutdown (07.9 fan-out): the background queue drains for a bounded time, then what still waits is dropped.
    async close() {
      await recovery.close();
      await service.close();
    },
  };
}

export { folderModels, proxyPayerHash } from "./folder-models";
export type { ControlTurn, WorkSessionControl } from "./session-control";
export { createTransferSlots, guardTransferStream, sharedTransferSlots } from "./transfer-slots";
