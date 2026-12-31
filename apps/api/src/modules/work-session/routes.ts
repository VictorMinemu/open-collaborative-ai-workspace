import { randomUUID } from "node:crypto";
import {
  CancelPromptRequest,
  CreatePromptRequest,
  CreateWorkSessionRequest,
  DecideWorkAdmission,
  EventTypes,
  FLAT_KINDS,
  Id,
  INSTALLED_WORKSPACE_ORIGIN,
  IssueWorkHostGrant,
  isDirectKind,
  Ok,
  PromptHostFileRefs,
  ResolveApprovalRequest,
  RevokeWorkHostGrant,
  RuntimeControls,
  RuntimeId,
  ScratchConvertRequest,
  SESSION_FILE_LOOKUP_LIMITS,
  ServerSessionAction,
  SessionCommandRequest,
  SessionCommandResult,
  SessionControls,
  type SessionSettingsPatch,
  SwitchSessionRuntimeRequest,
  UpdatePromptRequest,
  UpdateWorkSessionParticipantRequest,
  UpdateWorkSessionSettingsRequest,
  UpdateWorkZonePolicyRequest,
  WithdrawWorkAdmission,
  WorkAdmissionList,
  WorkAdmissionStatus,
  WorkApproval,
  WorkCheckoutDecision,
  WorkHostGrant,
  WorkHostGrantList,
  WorkLaunchAction,
  WorkLaunchOpen,
  WorkLaunchRefresh,
  WorkLaunchReview,
  WorkLaunchReviewRequest,
  WorkLaunchStatus,
  type WorkLearningInput,
  WorkProjectCreation,
  WorkPrompt,
  WorkSession,
  WorkSessionComment,
  WorkSessionCommentEvent,
  WorkSessionCommentResult,
  WorkSessionDetail,
  WorkSessionDetailQuery,
  WorkSessionDiff,
  WorkSessionDraft,
  WorkSessionEditorChallenge,
  WorkSessionEditorRequest,
  WorkSessionFileLookupRequest,
  WorkSessionFileLookupResult,
  WorkSessionFollow,
  WorkSessionList,
  type WorkSessionOrigin,
  WorkSessionParticipant,
  type WorkZonePolicy,
  WorkZonePolicyView,
  workspaceViewerKey,
} from "@ocw/contracts";
import {
  botWorkSessions,
  conversations,
  devices,
  projects,
  type Tx,
  tenantOf,
  workApprovals,
  workPrompts,
  workSessions,
} from "@ocw/db";
import { and, eq, ne, sql } from "drizzle-orm";
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { markDecided } from "../../authz";
import { type App, type AuthContext, authOf, type Core, tenant } from "../../core";
import { reviewRateLimit } from "../../lib/delegation-boundary";
import { badRequest, conflict, forbidden, HttpError, notFound } from "../../lib/errors";
import { sessionUsage } from "../ai-chat";
import { agentChatOf, createConversationAccess, listDms } from "../chat";
import {
  consumePromptOrigin,
  type DeviceAccess,
  type DeviceHub,
  deviceFacts,
  loadDeviceAccess,
} from "../device";
import { AuthzDeniedError, createPermissionService, type ResourceFacts } from "../organization";
import {
  acceptAdmission,
  admissionStatus,
  endAdmission,
  grandfatherSession,
  hostGrants,
  hostRequests,
  issueHostGrant,
  launchStatus,
  recoverLaunch,
  requestReattachment,
  revokeHostGrant,
  sessionAdmission,
} from "./admission";
import { decideAssign, registerAssignRoutes } from "./assign";
import { browserApproverRule, openBrowserPages } from "./browser-grant";
import { prepareChatLaunch, reviewChatLaunch } from "./chat-launch";
import { loadControlsContext } from "./context";
import { continueNow, dispatchWaiting, goOnNow, sendSkippedAgain, stopWaiting } from "./continuity";
import {
  archiveWorkSession,
  assertNotSlashCommand,
  type SubmitWorkPromptOptions,
  submitWorkPrompt,
  type WorkSessionControllerDeps,
} from "./controller";
import { buildRuntimeControls, buildSessionControls } from "./controls";
import { sessionFacts as sharedSessionFacts } from "./facts";
import { requireFolderOwner } from "./folder-gate";
import { following, setFollow } from "./follow";
import { announceMention, canMention } from "./follow-notices";
import { sessionNotFound } from "./hidden";
import { registerWorkHistory } from "./history";
import {
  currentOwnSelections,
  hostFileAccess,
  lookupHostFiles,
  requestSessionEditor,
  resolveHostFileSelection,
  resolveOwnSelections,
} from "./host-files";
import { checkedLaunch } from "./launch-card";
import { setParticipantTemplate } from "./participants";
import {
  artifactPolicyChannel,
  knownModels,
  loadBotFileLimit,
  loadWorkZonePolicy,
  saveWorkZonePolicy,
  serverFileMaxBytes,
  TERMINAL_POLICY_CHANNEL,
} from "./policy";
import { createWorkProject, creationError } from "./projects-create";
import { lockPromptOperation } from "./prompt-identity";
import { changePrompt, promptChoices, queueDenied, queuedPromptById, refreshRequired } from "./queue-order";
import { registerRenameRoutes } from "./rename";
import { cancelSwitch, requestSwitch, switchChoices } from "./runtime-switch";
import { assertConvertible, pendingConversion } from "./scratch";
import { type SessionRow, type WorkSessionService, wsTopic } from "./service";
import { changeSettings } from "./settings-change";
import { settingsDenied } from "./settings-denied";
import { registerSettleRoutes } from "./settle";
import { runSessionCommand } from "./slash";
import {
  checkoutOffer,
  createWorkSession,
  deviceUnusableMessage,
  releaseAdmission,
  type WorkSessionStartDeps,
  type WorkSessionStartFailure,
} from "./start";
import { registerSteerRoutes } from "./steer";
import { transcriptSnapshot } from "./transcript";
import {
  loadViewerFields,
  type ViewerFilter,
  withViewerFields,
  workspaceStatusForViewer,
} from "./viewer-fields";
import {
  assertDiffVisible,
  audienceError,
  publishRequestedChanges,
  registerVisibilityRoutes,
  viewerStateOf,
} from "./visibility";

const SessionParams = z.object({ id: z.uuid() });
const PromptParams = z.object({ id: z.uuid(), pid: z.uuid() });
const ApprovalParams = z.object({ id: z.uuid(), aid: z.uuid() });
const ListQuery = z.object({ archived: z.enum(["0", "1"]).optional() });
/** ADR-0127: with `projectId`, what the caller may use in that folder (a grant on it counts), else on the device. */
const WorkZoneControlsQuery = z.object({
  deviceId: z.uuid(),
  runtime: RuntimeId,
  projectId: z.uuid().optional(),
});

/** A session the caller may not know about reads exactly like a missing one (same status, code and message). */
const SESSION_NOT_FOUND = "Work session not found";

/**
 * The conversation kinds a bot session's origin may be read through (a thread is judged through its channel or DM): channels
 * and every flat kind (`FLAT_KINDS`: DMs, group DMs, AI chats and, 07.23 D-02, agent chats), the list the start reads.
 */
const ORIGIN_KINDS = ["channel", ...FLAT_KINDS] as const;
type OriginKind = (typeof ORIGIN_KINDS)[number];
const isOriginKind = (kind: string): kind is OriginKind => (ORIGIN_KINDS as readonly string[]).includes(kind);

/** An AI chat nobody titled reads like the AI chat list names it (ai-chat `DEFAULT_CHAT_TITLE`). */
const UNTITLED_AI_CHAT = "New chat";
/** An agent chat without its row (never expected: the row is written with the chat) still reads as a chat. */
const UNTITLED_AGENT_CHAT = "Agent chat";

/** Permissions a session view renders controls for (`WorkSessionDetail.viewerCan`). */
const SESSION_VIEWER_CAN = [
  "work_session.prompt",
  "work_session.queue",
  "work_session.reorder_queue",
  "work_session.cancel",
  "work_session.steer",
  "work_session.diff_view",
  "work_session.files_view",
  "work_session.files_request",
  "work_session.files_share",
  // ADR-0176: may attach files to their own prompts; reported only together with `work_session.prompt`.
  "attachment.upload",
  "work_session.terminal_view",
  "work_session.configure",
  "work_session.interrupt",
  "work_session.approve",
  "work_session.archive",
  // Phase 07.9 (R2): may change who can see the session (the creator, a project lead, an admin).
  "work_session.visibility",
] as const;

/** Decided again per queued message (`WorkSessionDetail.promptActions`). */
const QUEUED_PROMPT_CAN = [
  "work_session.queue",
  "work_session.reorder_queue",
  "work_session.cancel",
  "work_session.steer",
] as const;

export function registerWorkSessionRoutes(
  app: App,
  core: Core,
  hub: DeviceHub,
  svc: WorkSessionService,
): void {
  const requireUser = core.identity.requireUser;
  const user = { config: { authz: "user" as const }, preHandler: requireUser };
  const tags = ["work-session"];
  const perms = createPermissionService(core);
  registerWorkHistory(app, core, svc, perms);
  const fileDeps = { core, hub, perms };
  async function checkOwn(req: FastifyRequest, reply: FastifyReply, id: string, promptId?: string) {
    const cancel = new AbortController();
    const close = () => cancel.abort();
    reply.raw.once("close", close);
    try {
      const signal = AbortSignal.any([
        cancel.signal,
        AbortSignal.timeout(SESSION_FILE_LOOKUP_LIMITS.deadlineMs),
      ]);
      return await resolveOwnSelections(fileDeps, tenant(req), id, signal, promptId);
    } finally {
      reply.raw.off("close", close);
    }
  }
  const limitFileReads = app.rateLimit({
    max: core.env.OCW_SEARCH_RATE_LIMIT_PER_MINUTE,
    timeWindow: "1 minute",
    keyGenerator: (req: FastifyRequest) => `work-files:${req.auth?.userId ?? req.ip}`,
  });
  app.post(
    "/work-sessions/:id/files/lookup",
    {
      ...user,
      onRequest: async (_req, reply) => {
        reply.header("Cache-Control", "private, no-store");
      },
      preHandler: [requireUser, limitFileReads],
      bodyLimit: 8192,
      attachValidation: true,
      schema: {
        tags,
        params: SessionParams,
        querystring: z.strictObject({}),
        body: z.union([WorkSessionFileLookupRequest, WorkSessionEditorRequest]),
        response: { 200: z.union([WorkSessionFileLookupResult, WorkSessionEditorChallenge]) },
      },
      errorHandler: (err: unknown) => {
        // Neither parser errors nor validation details may reflect caller-controlled keys or values.
        if ((err as { statusCode?: number }).statusCode === 400) throw badRequest("Check the request.");
        throw err;
      },
    },
    async (req, reply) => {
      if (req.validationError) throw badRequest("Check the request.");
      const controller = new AbortController();
      const cancel = () => controller.abort();
      reply.raw.once("close", cancel);
      try {
        const body = req.body;
        const editor = body.kind === "editorAvailability" || body.kind === "editorOpen";
        if (
          editor &&
          (req.headers.origin !== INSTALLED_WORKSPACE_ORIGIN ||
            req.headers["x-ocw-workspace"] !== "installed" ||
            req.headers["x-ocw-viewer"] !== workspaceViewerKey(authOf(req)) ||
            req.headers["content-type"] !== "application/json")
        )
          throw forbidden();
        const result = editor
          ? await requestSessionEditor(fileDeps, tenant(req), req.params.id, body, controller.signal)
          : await lookupHostFiles(fileDeps, tenant(req), req.params.id, body, controller.signal);
        markDecided(req);
        if (!result) throw notFound(SESSION_NOT_FOUND);
        return result;
      } finally {
        reply.raw.off("close", cancel);
      }
    },
  );
  /** Session creation (07.5-05): the route and Work Zone proposals start sessions through `createWorkSession`. */
  const startDeps: WorkSessionStartDeps = { core, perms, svc, hub };
  /** 07.16 PD-13: the prompt and archive bodies people and bots share. */
  const controllerDeps: WorkSessionControllerDeps = { core, svc, startDeps };

  const conversationAccess = createConversationAccess(core);

  /**
   * 07.16 (D-13, PD-19; E14): where a bot-started session came from, as `viewerId` may know it. Only a session with a
   * `bot_work_sessions` row has one, and only a viewer who reads that conversation (a thread through its channel or
   * DM) gets it; everyone else gets null. The name is the one the chat already shows this viewer (the channel's name,
   * their DM list's name, the AI chat's title). The link points at the card (the asker's message once the card is
   * gone). Built from stored ids only: no client return URL exists (T-07.16-18-03). Per viewer, so only the detail
   * route answers it, never `ws:` or `user:` frames.
   */
  async function originFor(
    tx: Tx,
    viewerId: string,
    workSessionId: string,
  ): Promise<WorkSessionOrigin | null> {
    const [bot] = await tx
      .select({
        conversationId: botWorkSessions.originConversationId,
        threadRootId: botWorkSessions.originThreadRootId,
        messageId: botWorkSessions.originMessageId,
        cardMessageId: botWorkSessions.cardMessageId,
      })
      .from(botWorkSessions)
      .where(eq(botWorkSessions.workSessionId, workSessionId))
      .limit(1);
    if (!bot) return null;
    const convOf = async (id: string) =>
      (
        await tx
          .select({
            id: conversations.id,
            kind: conversations.kind,
            name: conversations.name,
            parent: conversations.parentConversationId,
          })
          .from(conversations)
          .where(eq(conversations.id, id))
          .limit(1)
      )[0];
    let conv = await convOf(bot.conversationId);
    if (conv?.kind === "thread") conv = conv.parent ? await convOf(conv.parent) : undefined;
    if (!conv || !isOriginKind(conv.kind)) return null;
    const kind = conv.kind;
    if (!(await conversationAccess.isReadable(tx, viewerId, conv.id, { kinds: ORIGIN_KINDS }))) return null;
    let name: string;
    if (kind === "agent_chat") {
      // 07.23 (D-02): the owner's agent chat is named by its chat row, as the Agent section shows it.
      name = (await agentChatOf(tx, conv.id))?.title ?? UNTITLED_AGENT_CHAT;
    } else if (isDirectKind(kind)) {
      const [dm] = await listDms(tx, viewerId, { ids: [conv.id] });
      name = dm?.counterpart.name ?? conv.name ?? (kind === "dm" ? "Direct message" : "Group");
    } else if (kind === "ai_chat") {
      name = conv.name ?? UNTITLED_AI_CHAT;
    } else {
      name = conv.name ?? "channel";
    }
    return {
      conversationId: conv.id,
      // An agent chat reads as its owner's DM, the kind it is decided as everywhere (D-02): the web links a DM origin
      // by its permalink, which opens an agent chat in the Agent section (plan 07.23-25).
      kind: kind === "agent_chat" ? "dm" : kind,
      name: name.slice(0, 200),
      threadRootId: bot.threadRootId,
      messageId: bot.cardMessageId ?? bot.messageId,
    };
  }

  /** The request's own resolver decisions for its viewer (the per-viewer session fields, Phase 07.10). */
  const filterFor =
    (req: FastifyRequest, tx: Tx): ViewerFilter =>
    (items, permission, toResource) =>
      perms.filter(req, tx, items, permission, toResource);

  /** Lock + load a session the caller may know about and assert `permission` on it (403 with the denial, else). */
  async function lockedFor(
    req: FastifyRequest,
    tx: Tx,
    id: string,
    permission: (typeof SESSION_VIEWER_CAN)[number] | readonly (typeof SESSION_VIEWER_CAN)[number][],
    /** The queued message the controls are for: one's own needs no rule of its own (ADR-0176). */
    promptId?: string,
  ): Promise<SessionRow> {
    const { s, facts } = await visible(req, tx, id);
    const [primary, ...controls] = typeof permission === "string" ? [permission] : permission;
    if (!primary) throw new Error("Missing session permission");
    const named = (err: unknown) => {
      throw err instanceof AuthzDeniedError && !err.hidden ? queueDenied(err.denial) : err;
    };
    await perms.assertCan(req, tx, primary, facts).catch(named);
    const { userId } = authOf(req);
    await svc.folderGeneration(tx, s, userId);
    const about = promptId
      ? { ...facts, queuedPrompt: await queuedPromptById(tx, s.id, promptId, userId) }
      : facts;
    for (const action of controls) await perms.assertCan(req, tx, action, about).catch(named);
    return s;
  }

  /**
   * Lock + load a session the caller may know about, or 404: missing in the caller's org (RLS), or outside the
   * session's audience (D-04, D-09: the resolver's `not_in_audience`, served as the same 404 as a missing session).
   * Other read denials (the role, deny rules) keep each route's own answer.
   */
  async function visible(
    req: FastifyRequest,
    tx: Tx,
    id: string,
  ): Promise<{ s: SessionRow; facts: ResourceFacts }> {
    const s = await svc.lock(tx, id);
    if (!s) return sessionNotFound(tx, id, SESSION_NOT_FOUND);
    const facts = await sessionFacts(tx, authOf(req), s);
    await assertInAudience(req, tx, facts);
    return { s, facts };
  }

  async function assertInAudience(req: FastifyRequest, tx: Tx, facts: ResourceFacts): Promise<void> {
    if (await perms.can(req, tx, "work_session.read", facts)) return;
    const { denial } = await perms.decide(
      tx,
      { kind: "user", userId: authOf(req).userId },
      "work_session.read",
      facts,
    );
    if (denial?.reason === "not_in_audience") {
      throw new AuthzDeniedError(denial, { hideAs404: true, message: SESSION_NOT_FOUND });
    }
  }

  /** `work_session.read` on a session, hidden as the 404 of a missing session (detail, controls, diff). */
  async function assertReadable(req: FastifyRequest, tx: Tx, facts: ResourceFacts): Promise<void> {
    await perms.assertCan(req, tx, "work_session.read", facts, { hideAs404: true }).catch((err) => {
      if (err instanceof AuthzDeniedError && err.hidden) {
        throw new AuthzDeniedError(err.denial, { hideAs404: true, message: SESSION_NOT_FOUND });
      }
      throw err;
    });
  }

  /**
   * Resolver facts for a session, from `facts.ts` (the one builder): the caller's relations (creator, device owner,
   * viewer), the audience states, the team project's path, the Device layer and, for approvals, the tool (Tool layer).
   */
  function sessionFacts(
    tx: Tx,
    auth: AuthContext,
    s: Pick<SessionRow, "id" | "createdBy" | "deviceId">,
    tool?: string,
  ): Promise<ResourceFacts> {
    return sharedSessionFacts(tx, auth.userId, s, tool);
  }

  /**
   * What the caller may pick on a device (context.ts): org policy ∩ device opt-in ∩ the caller's cap ∩ grain ∩
   * catalog ∩ inventory. Inside a session unlisted controllers get the device's floor (P-07); a 404 when the
   * device is not visible (never happens for a session of this tenant).
   */
  async function controlsFor(
    tx: Tx,
    auth: AuthContext,
    deviceId: string,
    runtime: RuntimeId,
    inSession: boolean,
    access?: DeviceAccess,
    projectId?: string,
  ) {
    const loaded = await loadControlsContext(tx, perms, {
      deviceId,
      runtime,
      userId: auth.userId,
      inSession,
      ...(access ? { access } : {}),
      ...(projectId ? { projectId } : {}),
    });
    if (!loaded) throw notFound("Device not found");
    return loaded.ctx;
  }

  /** Device layer for a new session: own, shared or granted (device_not_shared), never revoked (device_revoked). */
  async function assertDeviceUsable(
    req: FastifyRequest,
    tx: Tx,
    d: typeof devices.$inferSelect,
    access: DeviceAccess,
  ): Promise<void> {
    await perms.assertCan(req, tx, "device.use", deviceFacts(d, authOf(req).userId, access)).catch((err) => {
      if (!(err instanceof AuthzDeniedError)) throw err;
      throw new AuthzDeniedError(err.denial, { message: deviceUnusableMessage(err.denial, d.name) });
    });
  }

  // ---------------------------------------------------------------- organization Work Zone policy (D-02, D-11)

  const manage = {
    config: { authz: "user" as const },
    preHandler: [requireUser, perms.requirePermission("work_zone.manage")],
  };
  // 07.17.1.1 (D-07, PD-11): the ceiling of the organization's bot file limit, said in the view and enforced on save.
  const fileCeiling = serverFileMaxBytes(core.env);
  const policyView = async (tx: Tx, policy: WorkZonePolicy): Promise<WorkZonePolicyView> => ({
    ...policy,
    knownModels: await knownModels(tx),
    serverFileMaxBytes: fileCeiling,
  });

  app.get(
    "/work-zone-policy",
    { ...manage, schema: { tags, response: { 200: WorkZonePolicyView } } },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => policyView(tx, await loadWorkZonePolicy(tx))),
  );

  app.put(
    "/work-zone-policy",
    { ...manage, schema: { tags, body: UpdateWorkZonePolicyRequest, response: { 200: WorkZonePolicyView } } },
    async (req) => {
      const auth = authOf(req);
      const { view, changed, browserOff } = await core.db.withTenant(tenant(req), async (tx) => {
        const { policy, changed, cloneHosts } = await saveWorkZonePolicy(tx, req.body, auth.userId, {
          serverFileMaxBytes: fileCeiling,
          onArtifactPolicyChange: (change) =>
            core.bus
              .publish(artifactPolicyChannel(auth.organizationId), JSON.stringify(change))
              .catch(() => req.log.warn("Artifact policy notification failed")),
        });
        // 07.13 review MD-03 (D-10): the browser turned off closes every open page of the organization now; the
        // device's own `closed` event then ends each row (a device offline now closes it on its next turn's grant).
        const browserOff =
          changed.includes("allowBrowser") && !policy.allowBrowser ? await openBrowserPages(tx) : [];
        if (changed.length > 0) {
          await core.audit.record(tx, {
            action: "work_zone_policy.updated",
            resourceType: "work_zone_policy",
            resourceId: auth.organizationId,
            clientKind: auth.clientKind,
            // 07.22 (D-06): the Git sites added and removed, host names only.
            metadata: { changed, ...(cloneHosts ? { allowedCloneHosts: cloneHosts } : {}) },
          });
          // ADR-0012: a tighter policy reaches live sessions at once (downgrade, audited, device told). 07.13.1.1
          // (D-08): a naming rule clamps nothing, so a change of it alone re-decides no session; 07.22 (D-06): nor do
          // the Git sites, which only new project copies read. Both retention policies are read by their scans.
          if (
            changed.some(
              (key) =>
                key !== "sessionNamingRule" &&
                key !== "allowedCloneHosts" &&
                key !== "allowTerminals" &&
                key !== "scratchRetentionDays" &&
                key !== "completedArchiveDays" &&
                key !== "continueAfterRestart" &&
                key !== "artifactStorageMode" &&
                key !== "artifactRetentionDays",
            )
          )
            await svc.reauthorizeOrg(tx, "policy");
        }
        return { view: await policyView(tx, policy), changed, browserOff };
      });
      for (const page of browserOff) {
        await hub
          .sendBrowserFrame(page.deviceId, {
            type: "browser.close",
            sessionId: page.sessionId,
            reason: "policy",
          })
          .catch((err: unknown) =>
            req.log.warn({ error: (err as Error | undefined)?.name }, "browser close failed"),
          );
      }
      // ADR-0203: every connected computer hears it now and closes what it no longer allows.
      if (changed.includes("allowTerminals"))
        await core.bus
          .publish(TERMINAL_POLICY_CHANNEL, auth.organizationId)
          .catch(() => req.log.warn("terminal policy notification failed"));
      // 07.11 (D-02, PD-03): once committed, every online device of the org hears the new runtime updates level. A
      // failed push never turns the saved change into an error (07.11 review LO-03): devices also get the level on
      // their next hello.
      if (changed.includes("runtimeUpdates")) {
        await hub
          .pushRuntimeConfig(auth.organizationId)
          .catch((err: unknown) => req.log.error({ err }, "runtime config push failed"));
      }
      return view;
    },
  );

  app.get(
    "/work-sessions",
    {
      config: { authz: "user" },
      preHandler: [requireUser, perms.requirePermission("work_session.read")],
      schema: { tags, querystring: ListQuery, response: { 200: WorkSessionList } },
    },
    async (req) => ({
      sessions: await core.db.withTenant(tenant(req), async (tx) => {
        // D-09: the same facts and the same decision as GET /work-sessions/:id, per session: the audience, a unit or
        // device deny rule, the Work Zone module on the project's path or a revoked host hide it from the list.
        const viewerId = authOf(req).userId;
        const rows = await svc.readableSessions(
          tx,
          viewerId,
          req.query.archived === "1" ? undefined : ne(workSessions.status, "archived"),
        );
        const readable = await perms.filter(req, tx, rows, "work_session.read", (r) => r.facts);
        // Phase 07.10 (PD-04): each row as this viewer reads it (the team project named only to who may open it).
        const fields = await loadViewerFields(tx, {
          viewerId,
          sessions: readable,
          filter: filterFor(req, tx),
        });
        return readable.map((r) => withViewerFields(r.dto, fields.get(r.dto.id)!));
      }),
    }),
  );

  const limitReviews = reviewRateLimit(app, "preview");
  app.post(
    "/work-sessions/launch-review",
    {
      ...user,
      onRequest: async (_req, reply) => {
        reply.header("Cache-Control", "private, no-store");
      },
      bodyLimit: 262144,
      attachValidation: true,
      schema: {
        tags,
        querystring: z.strictObject({}),
        body: WorkLaunchReviewRequest,
        response: { 200: WorkLaunchReview },
      },
      errorHandler: (error: unknown) => {
        if ((error as { statusCode?: number }).statusCode === 400)
          throw badRequest("Check the review request.");
        throw error;
      },
    },
    async (req) => {
      if (req.validationError) throw badRequest("Check the review request.");
      await limitReviews(req);
      const result = await core.db.withTenant(tenant(req), async (tx) => {
        const verifiedOriginDeviceId = await consumePromptOrigin(req, tx);
        return reviewChatLaunch(
          { core, deviceHub: hub },
          tx,
          { ...authOf(req), verifiedOriginDeviceId },
          req.body,
        );
      });
      markDecided(req);
      if (!result) throw notFound();
      return result;
    },
  );

  app.post(
    "/work-sessions",
    {
      ...user,
      onRequest: async (_req, reply) => {
        reply.header("Cache-Control", "private, no-store");
      },
      schema: { tags, body: CreateWorkSessionRequest, response: { 200: WorkSession, 202: WorkSessionDraft } },
    },
    async (req, reply) => {
      const started = await core.db.withTenant(tenant(req), async (tx) => {
        const verifiedOriginDeviceId = await consumePromptOrigin(req, tx);
        const actor = { ...authOf(req), verifiedOriginDeviceId };
        const result = await createWorkSession(tx, startDeps, actor, req.body, { allowDraft: true });
        markDecided(req);
        if (!result.ok && result.code === "launch_unavailable") return null;
        if (!result.ok) throw startError(result);
        return { result, actor };
      });
      // Commit retirement of a stale review before returning the private miss.
      if (!started) throw notFound();
      const { result, actor } = started;
      if ("draft" in result) {
        if (result.draft.state === "accepted" || result.draft.state === "promoting") {
          const { organizationId, userId } = authOf(req);
          await releaseAdmission(core.db, startDeps, {
            organizationId,
            requesterId: userId,
            requestId: result.draft.requestId,
          });
          const resumed = await core.db.withTenant(tenant(req), async (tx) => {
            if (!req.body.origin) return recoverLaunch(tx, startDeps, req.body);
            // Retain this request's verified device and recheck both resources
            // after the independently committed requester continuation.
            const current = await prepareChatLaunch(startDeps, tx, actor, req.body);
            return current && !("review" in current) ? current : null;
          });
          if (resumed && "session" in resumed && resumed.session)
            return reply.code(200).send(resumed.session);
          if (resumed && "draft" in resumed && resumed.draft) return reply.code(202).send(resumed.draft);
          throw notFound("Request not found");
        }
        return reply.code(202).send(result.draft);
      }
      return reply.code(200).send(result.session);
    },
  );

  const hostParams = z.strictObject({ id: Id });
  const grantsPath = "/devices/:id/work-host-grants";
  app.get(
    grantsPath,
    {
      ...user,
      schema: { tags, params: hostParams, response: { 200: WorkHostGrantList } },
    },
    (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const grants = await hostGrants(tx, perms, req.params.id);
        markDecided(req);
        return grants;
      }),
  );
  app.post(
    grantsPath,
    {
      ...user,
      schema: { tags, params: hostParams, body: IssueWorkHostGrant, response: { 200: WorkHostGrant } },
    },
    (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const grant = await issueHostGrant(tx, startDeps, req.params.id, req.body);
        markDecided(req);
        return grant;
      }),
  );
  app.delete(
    `${grantsPath}/:grantId`,
    {
      ...user,
      schema: {
        tags,
        params: hostParams.extend({ grantId: Id }),
        body: RevokeWorkHostGrant,
        response: { 200: Ok },
      },
    },
    (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        await revokeHostGrant(tx, startDeps, req.params.id, req.params.grantId, req.body);
        markDecided(req);
        return { ok: true as const };
      }),
  );

  const admissionId = z.strictObject({ id: Id });
  const admissionLookup = <T>(req: FastifyRequest, lookup: (tx: Tx) => Promise<T | null>) =>
    core.db.withTenant(tenant(req), async (tx) => {
      const receipt = await lookup(tx);
      // The tenant, active membership and exact requester decide this private read.
      markDecided(req);
      if (!receipt) throw notFound("Request not found");
      return receipt;
    });
  app.get(
    "/work-admissions/by-operation/:operationId",
    {
      ...user,
      onRequest: async (_req, reply) => {
        reply.header("Cache-Control", "private, no-store");
      },
      schema: {
        tags,
        params: z.strictObject({ operationId: Id }),
        querystring: z.strictObject({}),
        response: { 200: WorkLaunchStatus },
      },
    },
    (req) => admissionLookup(req, (tx) => launchStatus(tx, perms, req.params.operationId)),
  );
  app.get(
    "/work-admissions/:id",
    { ...user, schema: { tags, params: admissionId, response: { 200: WorkAdmissionStatus } } },
    (req) => admissionLookup(req, (tx) => admissionStatus(tx, perms, { requestId: req.params.id })),
  );
  app.get("/work-admissions", { ...user, schema: { tags, response: { 200: WorkAdmissionList } } }, (req) =>
    core.db.withTenant(tenant(req), async (tx) => {
      const requests = await hostRequests(tx, perms);
      markDecided(req);
      return { requests };
    }),
  );
  async function finishAdmission(
    req: FastifyRequest,
    id: string,
    revision: number,
    action: "reject" | "withdraw",
  ) {
    const state = await core.db.withTenant(tenant(req), (tx) =>
      endAdmission(tx, startDeps, id, revision, action),
    );
    markDecided(req);
    // Commit the erasure and audit even when the caller lost to the deadline.
    if (state === "expired") throw conflict("The request expired.", "admission_expired");
    return { ok: true as const };
  }
  app.post(
    "/work-admissions/:id/decision",
    { ...user, schema: { tags, params: admissionId, body: DecideWorkAdmission, response: { 200: Ok } } },
    async (req) => {
      if (req.body.decision === "reject")
        return finishAdmission(req, req.params.id, req.body.expectedRevision, "reject");
      const accepted = await core.db.withTenant(tenant(req), (tx) =>
        acceptAdmission(tx, startDeps, req.params.id, req.body.expectedRevision),
      );
      markDecided(req);
      if (accepted.state === "expired") throw conflict("The request expired.", "admission_expired");
      if (accepted.state === "accepted" || accepted.state === "promoting")
        await releaseAdmission(core.db, startDeps, accepted.target);
      return { ok: true as const };
    },
  );
  app.delete(
    "/work-admissions/:id",
    { ...user, schema: { tags, params: admissionId, body: WithdrawWorkAdmission, response: { 200: Ok } } },
    (req) => finishAdmission(req, req.params.id, req.body.expectedRevision, "withdraw"),
  );

  app.post(
    "/work-sessions/:id/convert",
    {
      ...user,
      schema: {
        tags,
        params: SessionParams,
        body: ScratchConvertRequest,
        response: { 200: WorkProjectCreation },
      },
    },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const actor = authOf(req);
        const s = await lockedFor(req, tx, req.params.id, "work_session.configure");
        await assertConvertible(tx, s, actor.userId);
        const result = await createWorkProject(
          tx,
          { core, perms, hub },
          actor,
          {
            name: req.body.name,
            deviceId: s.deviceId,
            parentId: req.body.teamUnitId,
            source: { kind: "empty" },
          },
          { sessionId: s.id, projectId: s.projectId, git: req.body.git },
        );
        if (!result.ok) throw creationError(result);
        return result.creation;
      }),
  );

  /** The one settings path (`settings-change.ts`), as the caller. */
  function applySettingsChange(
    req: FastifyRequest,
    tx: Tx,
    s: SessionRow,
    patch: SessionSettingsPatch,
    source: "user" | "slash_command",
  ) {
    const { userId, clientKind } = authOf(req);
    return changeSettings(tx, { core, perms, svc, hub }, { userId, clientKind }, s, patch, source);
  }

  /**
   * Queue a prompt from the caller and dispatch it (or restart a finished session). Call with the session LOCKED
   * and `work_session.prompt` asserted. The body is `submitWorkPrompt`, shared with the bot's routes (07.16 PD-13).
   */
  function submitPrompt(
    req: FastifyRequest,
    tx: Tx,
    s: SessionRow,
    body: string,
    attachmentIds: readonly string[] = [],
    learningInput?: WorkLearningInput,
    requestedMode?: CreatePromptRequest["requestedMode"],
    operationId?: string,
    verifiedOriginDeviceId: string | null = null,
    control?: SubmitWorkPromptOptions["control"],
    checked?: { refs: NonNullable<SubmitWorkPromptOptions["hostFileRefs"]>; proof: string },
  ): Promise<WorkPrompt> {
    return submitWorkPrompt(tx, controllerDeps, { ...authOf(req), verifiedOriginDeviceId }, s, body, {
      attachmentIds,
      ...(operationId ? { operationId } : {}),
      ...(requestedMode === "queue" ? { requestedMode } : {}),
      ...(control ? { control } : {}),
      ...(checked ? { hostFileRefs: checked.refs, hostFileProof: checked.proof } : {}),
      ...(learningInput ? { learningInput } : {}),
    });
  }

  app.get(
    "/work-sessions/:id",
    {
      ...user,
      schema: {
        tags,
        params: SessionParams,
        querystring: WorkSessionDetailQuery,
        response: { 200: WorkSessionDetail },
      },
    },
    async (req, reply) => {
      const checked = await checkOwn(req, reply, req.params.id);
      return core.db.withTenant(tenant(req), async (tx) => {
        const first = await svc.sessionSource(tx, req.params.id);
        if (!first) return sessionNotFound(tx, req.params.id, SESSION_NOT_FOUND);
        // Keep the request resolver cache cold until the slow transcript read
        // finishes. Every page gets current audience, rules and principal facts.
        const actor = authOf(req);
        const viewerId = actor.userId;
        const verifyRead = async (source: WorkSession) => {
          const resource = await sessionFacts(tx, actor, source);
          const result = await perms.decide(
            tx,
            { kind: "user", userId: viewerId },
            "work_session.read",
            resource,
          );
          if (!result.allowed) {
            markDecided(req);
            if (!result.denial) throw notFound(SESSION_NOT_FOUND);
            throw new AuthzDeniedError(result.denial, { hideAs404: true, message: SESSION_NOT_FOUND });
          }
        };
        await verifyRead(first.dto);
        markDecided(req);
        const head = await core.realtime.lastSeq(tx, wsTopic(first.dto.id));
        const snapshot = await transcriptSnapshot(tx, first.dto.id, head, req.query.checkpointCursor);
        const source = await svc.sessionSource(tx, first.dto.id);
        if (!source) return sessionNotFound(tx, first.dto.id, SESSION_NOT_FOUND);
        const found = source.dto;
        const facts = await sessionFacts(tx, actor, found);
        await assertReadable(req, tx, facts);
        const held = await perms.viewerCan(req, tx, facts, SESSION_VIEWER_CAN);
        const rights = held.includes("work_session.prompt")
          ? held
          : held.filter((right) => right !== "attachment.upload");
        const viewerCan = source.folderReserved
          ? rights.filter(
              (right) =>
                found.createdBy === authOf(req).userId &&
                right !== "work_session.diff_view" &&
                right !== "work_session.files_view" &&
                right !== "work_session.files_request" &&
                right !== "work_session.files_share" &&
                right !== "attachment.upload" &&
                right !== "work_session.visibility" &&
                right !== "work_session.archive",
            )
          : rights;
        const viewerState = await viewerStateOf(perms, tx, authOf(req).userId, facts);
        // D-13, P-13: the read was allowed with none of the audience's relations, so only the admin rule let the
        // caller in (the precondition admits no one else): one audit row per open, ids only. Lists, streams and the
        // other readers never write it.
        if (
          !facts.relations.has("viewer") &&
          !facts.relations.has("creator") &&
          !facts.relations.has("device_owner")
        ) {
          await core.audit.record(tx, {
            action: "work_session.viewed_as_admin",
            resourceType: "work_session",
            resourceId: found.id,
            sessionId: found.id,
            deviceId: found.deviceId,
            clientKind: authOf(req).clientKind,
          });
        }
        const fields = await loadViewerFields(tx, {
          viewerId,
          sessions: [{ ...source, facts }],
          filter: filterFor(req, tx),
        });
        const session = withViewerFields(source.dto, fields.get(source.dto.id)!);
        const prompts = await svc.prompts(
          tx,
          session.id,
          viewerId,
          viewerCan.includes("work_session.steer") || viewerCan.includes("work_session.interrupt"),
        );
        const approvals = await svc.approvals(tx, session.id, viewerId);
        const origin = await originFor(tx, viewerId, session.id);
        // 07.13.1.1 (PD-14): per viewer, the cheap decision only (the preview route runs the transfer).
        const [row] = await tx.select().from(workSessions).where(eq(workSessions.id, found.id));
        const assign = await decideAssign(
          tx,
          perms,
          req,
          {
            ...found,
            startedByAgentId: row?.startedByAgentId ?? null,
            folderPreparationId: row?.folderPreparationId ?? null,
            checkoutConflict: row?.checkoutConflict ?? null,
          },
          facts,
        );
        const workspaceMcpStatus = await workspaceStatusForViewer(tx, { perms, service: svc }, hub, session);
        const offer = row?.checkoutConflict ? await checkoutOffer(tx, startDeps, authOf(req), row) : null;
        const promptActions = await promptChoices(tx, session, prompts, viewerId, viewerCan, {
          own: await perms.viewerCan(req, tx, { ...facts, queuedPrompt: "own" }, QUEUED_PROMPT_CAN),
          other: await perms.viewerCan(req, tx, { ...facts, queuedPrompt: "other" }, QUEUED_PROMPT_CAN),
        });
        const subscribed = await following(tx, found.id, viewerId);
        const usage = await sessionUsage(tx, found.id);
        const fileAccess =
          source.folderReserved || session.teamProjectHidden
            ? undefined
            : await hostFileAccess(tx, fileDeps, found.id);
        if (fileAccess?.promptFileRefs && checked.size) {
          const current = await currentOwnSelections(tx, fileDeps, found.id, checked);
          for (const prompt of prompts) {
            const projection = current.get(prompt.id);
            if (
              projection &&
              prompt.status === "queued" &&
              prompt.authorUserId === viewerId &&
              projection.checkoutGeneration === fileAccess.checkoutGeneration &&
              checked.get(prompt.id)?.version === prompt.version
            )
              prompt.hostFileRefs = projection;
          }
        }
        await verifyRead(found);
        if (fileAccess) reply.header("Cache-Control", "private, no-store");
        return {
          ...(fileAccess ? { fileAccess } : {}),
          following: subscribed,
          sessionUsage: usage,
          session: offer ? { ...session, checkoutConflict: offer } : session,
          prompts,
          promptActions,
          approvals,
          ...snapshot,
          // Keep existing detail-only controls alongside the assigned participant's session actions.
          viewerCan: session.viewerCan ? [...new Set([...viewerCan, ...session.viewerCan])] : viewerCan,
          viewerState,
          origin,
          assign,
          workspaceMcpStatus,
        };
      });
    },
  );

  const launchParams = z.strictObject({ messageId: Id.toLowerCase() });
  const privateRead = async (_req: FastifyRequest, reply: FastifyReply) => {
    reply.header("Cache-Control", "private, no-store");
  };
  app.get(
    "/work-sessions/origins/:messageId",
    {
      ...user,
      onRequest: privateRead,
      schema: {
        tags,
        params: launchParams,
        querystring: z.strictObject({}),
        response: { 200: WorkLaunchRefresh },
      },
    },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const { origin, card } = await checkedLaunch({ core, svc, perms }, tx, req.params.messageId);
        markDecided(req);
        return { origin, card };
      }),
  );
  app.post(
    "/work-sessions/origins/:messageId/open",
    {
      ...user,
      onRequest: privateRead,
      schema: {
        tags,
        params: launchParams,
        querystring: z.strictObject({}),
        body: WorkLaunchAction,
        response: { 200: WorkLaunchOpen },
      },
    },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const { binding } = await checkedLaunch(
          { core, svc, perms },
          tx,
          req.params.messageId,
          req.body.origin,
        );
        markDecided(req);
        const sessionId = binding.workSessionId;
        await core.audit.record(tx, {
          action: "work_card.open",
          resourceType: "message",
          resourceId: binding.messageId,
          sessionId,
          clientKind: authOf(req).clientKind,
        });
        return WorkLaunchOpen.parse({ sessionId, target: `/work-zone/${sessionId}` });
      }),
  );

  /** A follow belongs to one reader. Session state, presence and participant roles are unchanged. */
  async function changeFollow(req: FastifyRequest, id: string, enabled: boolean) {
    const action = WorkLaunchAction.optional().safeParse(req.body);
    if (!action.success) throw badRequest("Check the follow request.");
    const origin = action.data?.origin;
    const actor = authOf(req);
    const { organizationId, userId } = actor;
    return core.db.withTenant(tenant(req), async (tx) => {
      const session = await svc.lock(tx, id);
      if (!session) {
        if (origin) throw notFound();
        return sessionNotFound(tx, id, SESSION_NOT_FOUND);
      }
      const sessionId = session.id;
      const changed = await setFollow(
        tx,
        sessionId,
        enabled,
        async () => assertReadable(req, tx, await sessionFacts(tx, actor, session)),
        origin
          ? async () => {
              const { binding } = await checkedLaunch({ core, svc, perms }, tx, origin.messageId, origin);
              if (binding.workSessionId !== sessionId) throw notFound();
              return binding;
            }
          : undefined,
      );
      if (changed) {
        await core.audit.record(tx, {
          action: enabled ? "work_session.followed" : "work_session.unfollowed",
          resourceType: "work_session",
          resourceId: sessionId,
          sessionId,
          deviceId: session.deviceId,
        });
        const topic = `user:${userId}`;
        if (enabled) {
          // appendEvent queues delivery after commit. Never emit the subscriber on ws: or org:.
          const event = ServerSessionAction.parse({ type: EventTypes.sessionFollowed, sessionId, userId });
          await core.realtime.appendEvent(tx, topic, EventTypes.sessionFollowed, event);
        }
        tenantOf(tx).afterCommit(async () => {
          const allowed = await core.db.withTenant({ organizationId, userId }, async (read) => {
            const source = await svc.sessionSource(read, sessionId);
            return (
              source &&
              (
                await perms.decide(
                  read,
                  { kind: "user", userId },
                  "work_session.read",
                  await sessionFacts(read, actor, source.dto),
                )
              ).allowed
            );
          });
          if (allowed)
            await core.realtime.publishEphemeral(topic, EventTypes.workSessionAccessChanged, { sessionId });
        });
      }
      return { sessionId, following: enabled };
    });
  }
  const followOptions = {
    ...user,
    onRequest: privateRead,
    schema: {
      tags,
      params: SessionParams,
      querystring: z.strictObject({}),
      response: { 200: WorkSessionFollow },
    },
  };
  app.put("/work-sessions/:id/follow", followOptions, async (req) => changeFollow(req, req.params.id, true));
  app.delete("/work-sessions/:id/follow", followOptions, async (req) =>
    changeFollow(req, req.params.id, false),
  );

  app.post(
    "/work-sessions/:id/comments",
    {
      ...user,
      schema: {
        tags,
        params: SessionParams,
        querystring: z.strictObject({}),
        body: WorkSessionComment,
        response: { 200: WorkSessionCommentResult },
      },
    },
    async (req) => {
      const { organizationId, userId } = authOf(req);
      const { operationId, text, mentionUserIds } = req.body;
      const result = await core.db.withTenant(tenant(req), async (tx) => {
        // One session lock serializes state, access, and concurrent retries of this operation.
        const { s, facts } = await visible(req, tx, req.params.id);
        await assertReadable(req, tx, facts);
        await perms.assertCan(req, tx, "work_session.comment", facts);
        await svc.folderGeneration(tx, s, userId);
        if (s.status === "archived") throw conflict("The session is archived.");
        if (!(await canMention(tx, perms, s, mentionUserIds))) throw badRequest("A mention is unavailable.");
        const sessionId = s.id;
        const topic = wsTopic(sessionId);
        const previous = await tx.execute<{ seq: string; payload: unknown }>(sql`
          select seq,payload from app.stream_events
          where organization_id=${organizationId} and stream_id=${topic}
            and type=${EventTypes.sessionComment} and actor_user_id=${userId}
            and payload->>'operationId'=${operationId} limit 1`);
        const prior = previous.rows[0];
        if (prior) {
          const event = WorkSessionCommentEvent.parse(prior.payload);
          if (event.text !== text || event.mentionUserIds.join() !== mentionUserIds.join())
            throw conflict("This operation already registered another comment.", "operation_conflict");
          return { sessionId, commentId: event.commentId, seq: Number(prior.seq) };
        }
        const commentId = randomUUID();
        const event = WorkSessionCommentEvent.parse({
          type: EventTypes.sessionComment,
          commentId,
          sessionId,
          userId,
          operationId,
          text,
          mentionUserIds,
          at: new Date().toISOString(),
        });
        const seq = await core.realtime.appendEvent(tx, topic, EventTypes.sessionComment, event);
        await core.audit.record(tx, {
          action: "work_session.commented",
          resourceType: "work_session_comment",
          resourceId: commentId,
          deviceId: s.deviceId,
          sessionId,
          metadata: { operationId, mentionUserIds },
        });
        return { sessionId, commentId, seq };
      });
      // The actor transaction cannot enumerate other people's subscriptions.
      // A lost reply can retry this exact committed occurrence without posting again.
      if (mentionUserIds.length)
        await core.db.withTenant({ organizationId, userId: null }, async (tx) => {
          const s = await svc.lock(tx, result.sessionId);
          if (s) await announceMention(tx, { perms, notices: core.notices }, result, userId);
        });
      return result;
    },
  );

  app.post(
    "/work-sessions/:id/checkout",
    {
      ...user,
      schema: { tags, params: SessionParams, body: WorkCheckoutDecision, response: { 200: WorkSession } },
    },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const actor = authOf(req);
        const id = req.params.id;
        const stale = () => conflict("This checkout choice is no longer available.", "checkout_unavailable");
        const [initial] = await tx
          .select({
            id: workSessions.id,
            createdBy: workSessions.createdBy,
            deviceId: workSessions.deviceId,
            projectId: workSessions.projectId,
          })
          .from(workSessions)
          .where(eq(workSessions.id, id));
        if (!initial) return sessionNotFound(tx, id, SESSION_NOT_FOUND);
        await assertReadable(req, tx, await sessionFacts(tx, actor, initial));
        if (initial.createdBy !== actor.userId) throw notFound(SESSION_NOT_FOUND);
        // Match the device/session lock order. A separate actor may be checking the same project.
        const connection = hub.checkoutConnection(initial.deviceId);
        if (!connection || !(await connection.check(tx))) throw stale();
        const [project] = await tx
          .select({ id: projects.id })
          .from(projects)
          .where(and(eq(projects.id, initial.projectId), eq(projects.deviceId, initial.deviceId)))
          .for("update");
        const s = await svc.lock(tx, id);
        if (
          !s ||
          !project ||
          s.projectId !== project.id ||
          s.deviceId !== initial.deviceId ||
          !s.checkoutConflict
        )
          throw stale();
        const { attemptId, choice } = req.body;
        // This is also used after command preparation. Never trust permission facts cached on the HTTP request.
        const allowed = async () => {
          const offer = await checkoutOffer(tx, startDeps, actor, s);
          return (
            offer?.attemptId === attemptId &&
            offer.choices.some((value) => value === choice) &&
            connection.current()
          );
        };
        if (!(await allowed())) throw stale();
        if (choice === "retry" && (await svc.checkoutWriter(tx, s.projectId, s.deviceId))) throw stale();
        if (choice !== "cancel" && !(await svc.checkoutQueueReady(tx, s))) throw stale();
        if (!(await svc.consumeCheckout(tx, s, choice))) throw stale();
        await core.audit.record(tx, {
          action: "work_session.checkout_decided",
          resourceType: "work_session",
          resourceId: s.id,
          sessionId: s.id,
          deviceId: s.deviceId,
          clientKind: actor.clientKind,
          metadata: { choice },
        });
        const dto = await svc.session(tx, id);
        // Losing a grant while preparing a command rolls the command, queue, audit and marker change back together.
        if (!dto || (choice !== "cancel" && !(await svc.checkoutQueueReady(tx, s))) || !(await allowed()))
          throw stale();
        return dto;
      }),
  );

  app.post(
    "/work-sessions/:id/prompts",
    {
      ...user,
      schema: {
        tags,
        params: SessionParams,
        // A missing precondition gets the same typed response on direct controls.
        // A malformed target, extra field or attachment is still a validation error.
        body: CreatePromptRequest.or(
          z
            .strictObject(CreatePromptRequest.shape)
            .refine(
              (p) =>
                (p.requestedMode === "steer" || p.requestedMode === "interrupt") &&
                !!p.expectedActivePromptId &&
                !!p.expectedAttemptId &&
                !p.attachmentIds?.length &&
                !p.hostFileRefs &&
                (!p.operationId || !p.expectedQueueRevision),
            ),
        ),
        response: { 200: WorkPrompt },
      },
    },
    async (req, reply) => {
      const requested = req.body.hostFileRefs;
      const unavailable = () => conflict("A selected file is unavailable.", "file_unavailable");
      let checked: { refs: NonNullable<SubmitWorkPromptOptions["hostFileRefs"]>; proof: string } | undefined;
      if (requested) {
        const cancel = new AbortController();
        const close = () => cancel.abort();
        reply.raw.once("close", close);
        const signal = AbortSignal.any([
          cancel.signal,
          AbortSignal.timeout(SESSION_FILE_LOOKUP_LIMITS.deadlineMs),
        ]);
        try {
          const { checkoutGeneration, handles } = requested;
          const files = [];
          let proof: string | undefined;
          for (const handle of handles) {
            const resolved = await resolveHostFileSelection(
              fileDeps,
              tenant(req),
              req.params.id,
              { checkoutGeneration, handle },
              { requirePrompt: true, signal },
            );
            markDecided(req);
            if (!resolved || (proof && proof !== resolved.target.proof.h)) throw unavailable();
            proof = resolved.target.proof.h;
            files.push(resolved.selection);
          }
          const parsed = PromptHostFileRefs.safeParse(files);
          if (!parsed.success || !proof || signal.aborted) throw unavailable();
          checked = { refs: { checkoutGeneration, hostFileRefs: parsed.data }, proof };
        } finally {
          reply.raw.off("close", close);
        }
      }
      const pending = await core.db.withTenant(tenant(req), async (tx) => {
        const verifiedOriginDeviceId = await consumePromptOrigin(req, tx);
        if (req.body.operationId) await lockPromptOperation(tx, req.body.operationId);
        const mode = req.body.requestedMode;
        const control =
          mode === "steer" || mode === "interrupt"
            ? {
                requestedMode: mode,
                expectedActivePromptId: req.body.expectedActivePromptId!.toLowerCase(),
                expectedAttemptId: req.body.expectedAttemptId!.toLowerCase(),
                expectedQueueRevision: req.body.expectedQueueRevision!,
              }
            : undefined;
        const s = await lockedFor(
          req,
          tx,
          req.params.id,
          mode === "interrupt"
            ? [
                "work_session.prompt",
                "work_session.interrupt",
                "work_session.queue",
                "work_session.reorder_queue",
              ]
            : control
              ? ["work_session.prompt", "work_session.steer"]
              : "work_session.prompt",
        );
        if (!req.body.operationId || (control && !req.body.expectedQueueRevision)) throw refreshRequired();
        if (checked) {
          const current = await hostFileAccess(tx, fileDeps, s.id);
          const target = await hub.sessionFileTarget(tx, perms, {
            deviceId: s.deviceId,
            projectId: s.projectId,
            sessionId: s.id,
          });
          if (
            !current?.promptFileRefs ||
            current.checkoutGeneration !== checked.refs.checkoutGeneration ||
            target?.proof.h !== checked.proof ||
            checked.refs.hostFileRefs.some((file) => Date.parse(file.expiresAt) <= Date.now())
          )
            throw unavailable();
        }
        // A completed historical session has no reconnect to request an owner
        // decision. Persist just the request, never this attempted instruction.
        // ADR-0140: one older than its device's first signed identity is admitted instead, unasked.
        if (s.createdBy === authOf(req).userId && s.status !== "archived") {
          const consent = await sessionAdmission(tx, perms, s);
          if (
            consent !== "allowed" &&
            (await grandfatherSession(tx, { audit: core.audit, perms }, s, "prompt")) === "uncovered" &&
            consent === "legacy"
          ) {
            await requestReattachment(tx, core, s);
            return null;
          }
        }
        return submitPrompt(
          req,
          tx,
          s,
          req.body.body,
          req.body.attachmentIds ?? [],
          req.body.learningInput,
          req.body.requestedMode,
          req.body.operationId,
          verifiedOriginDeviceId,
          control,
          checked,
        );
      });
      if (!pending) throw conflict("The host must authorize this session.", "host_admission_required");
      return pending;
    },
  );

  app.post(
    "/work-sessions/:id/commands",
    {
      ...user,
      schema: {
        tags,
        params: SessionParams,
        body: SessionCommandRequest,
        response: { 200: SessionCommandResult },
      },
    },
    async (req) =>
      core.db.withTenant(tenant(req), (tx) =>
        runSessionCommand(
          req,
          tx,
          {
            core,
            locked: async (t, id) => (await visible(req, t, id)).s,
            lockedFor,
            applySettingsChange,
            submitPrompt,
          },
          req.params.id,
          req.body.text,
        ),
      ),
  );

  async function updatePrompt(
    req: FastifyRequest,
    tx: Tx,
    sessionId: string,
    promptId: string,
    change: z.infer<typeof UpdatePromptRequest>,
    checked?: Awaited<ReturnType<typeof checkOwn>>,
  ) {
    // Match submission lock order. An unrecognized mixed patch must still
    // pass each original grain before receiving a validation error.
    if (change.operationId) await lockPromptOperation(tx, change.operationId);
    const actions: (typeof SESSION_VIEWER_CAN)[number][] = ["work_session.prompt", "work_session.queue"];
    if (change.index !== undefined || change.priority !== undefined || change.runNext !== undefined)
      actions.push("work_session.reorder_queue");
    if (change.status === "cancelled") actions.push("work_session.cancel");
    const s = await lockedFor(req, tx, sessionId, actions, promptId);
    const parsed = UpdatePromptRequest.safeParse(change);
    if (
      !parsed.success &&
      [change.body, change.status, change.index, change.priority, change.runNext].filter(
        (v) => v !== undefined,
      ).length !== 1
    )
      throw badRequest("Supply one queue action and both versions for an operation.");
    if (parsed.success && change.body !== undefined) {
      const [row] = await tx
        .select({
          refs: workPrompts.hostFileRefs,
          author: workPrompts.authorUserId,
          status: workPrompts.status,
        })
        .from(workPrompts)
        .where(and(eq(workPrompts.id, promptId), eq(workPrompts.workSessionId, s.id)));
      if (row?.refs && row.author === authOf(req).userId && row.status === "queued") {
        if (change.body.trimStart().startsWith("/")) throw badRequest("A command cannot use selected files.");
        if (!checked || !(await currentOwnSelections(tx, fileDeps, s.id, checked)).has(promptId))
          throw conflict("A selected file is unavailable.", "file_unavailable");
      }
    }
    return changePrompt(tx, controllerDeps, authOf(req), s, promptId, change, assertNotSlashCommand);
  }

  app.patch(
    "/work-sessions/:id/prompts/:pid",
    {
      ...user,
      schema: {
        tags,
        params: PromptParams,
        // Validate the field types first. Legacy mixed actions still go through the
        // original permissions. A partial key must never become an unversioned write.
        body: UpdatePromptRequest.or(
          z
            .strictObject(UpdatePromptRequest.shape)
            .refine(
              (change) => !change.operationId || !change.expectedVersion || !change.expectedQueueRevision,
            ),
        ),
        response: { 200: Ok },
      },
    },
    async (req, reply) => {
      const checked =
        req.body.body !== undefined &&
        !req.body.body.trimStart().startsWith("/") &&
        UpdatePromptRequest.safeParse(req.body).success
          ? await checkOwn(req, reply, req.params.id, req.params.pid)
          : undefined;
      return core.db.withTenant(tenant(req), async (tx) => {
        await updatePrompt(req, tx, req.params.id, req.params.pid, req.body, checked);
        return { ok: true as const };
      });
    },
  );

  app.delete(
    "/work-sessions/:id/prompts/:pid",
    { ...user, schema: { tags, params: PromptParams, response: { 200: Ok } } },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        // A bodyless DELETE is an earlier caller. Explicit malformed JSON
        // must never silently discard a precondition.
        const key = req.body === undefined ? undefined : CancelPromptRequest.partial().safeParse(req.body);
        if (key && !key.success) throw badRequest("Supply the operation ID and both versions.");
        await updatePrompt(req, tx, req.params.id, req.params.pid, { ...key?.data, status: "cancelled" });
        return { ok: true as const };
      }),
  );

  app.post(
    "/work-sessions/:id/interrupt",
    { ...user, schema: { tags, params: SessionParams, response: { 200: Ok } } },
    async (req) => {
      const freed = await core.db.withTenant(tenant(req), async (tx) => {
        const s = await lockedFor(req, tx, req.params.id, "work_session.interrupt");
        const parsed = z
          .union([
            z.strictObject({ expectedActivePromptId: z.uuid(), expectedAttemptId: z.uuid() }),
            z.strictObject({}),
          ])
          .safeParse(req.body === undefined ? {} : req.body);
        if (!parsed.success) throw badRequest("Supply both identifiers of the running turn.");
        // With nothing running, Stop ends the wait of a paused turn (ADR-0178), or takes back the message that a
        // starting session would be sent (ADR-0207). The queue goes on without it.
        if (!parsed.data.expectedAttemptId && (await stopWaiting(tx, core, svc, s)))
          return { organizationId: s.organizationId, id: s.id };
        await svc.interrupt(
          tx,
          s,
          authOf(req).userId,
          parsed.data.expectedAttemptId
            ? {
                expectedActivePromptId: parsed.data.expectedActivePromptId,
                expectedAttemptId: parsed.data.expectedAttemptId,
              }
            : undefined,
        );
        return null;
      });
      if (freed) await dispatchWaiting(core, svc, freed.organizationId, freed.id);
      return { ok: true as const };
    },
  );

  // ADR-0178: a waiting turn is tried now. The arbiter decides every right again, outside the caller's own transaction.
  // ADR-0200: so is a session that waits for its process, and one whose start failed for good starts again.
  // ADR-0207: a message that the runtime dropped is sent again.
  app.post(
    "/work-sessions/:id/continue",
    { ...user, schema: { tags, params: SessionParams, response: { 200: Ok } } },
    async (req) => {
      const waiting = await core.db.withTenant(tenant(req), async (tx) => {
        const s = await lockedFor(req, tx, req.params.id, "work_session.prompt");
        // What a message asks of its author: it may start a process on the computer, and never in a folder on the move.
        if ((await sessionAdmission(tx, perms, s, authOf(req).userId)) !== "allowed")
          throw conflict("The host must authorize this session.", "host_admission_required");
        if (await pendingConversion(tx, s.id)) throw conflict("The folder is being moved.", "session_busy");
        const waits = (await sendSkippedAgain(tx, core, svc, s)) || (await continueNow(tx, s));
        if (s.status === "failed") {
          await svc.assertMayStart(tx, s);
          await svc.restart(tx, s, "reopen");
        } else if (!waits) return null;
        await core.audit.record(tx, {
          action: "work_session.continued",
          resourceType: "work_session",
          resourceId: s.id,
          sessionId: s.id,
          deviceId: s.deviceId,
          userId: authOf(req).userId,
        });
        return s;
      });
      if (waiting) await goOnNow(core, svc, waiting.organizationId, waiting.id);
      return { ok: true as const };
    },
  );

  app.post(
    "/work-sessions/:id/approvals/:aid",
    {
      ...user,
      schema: { tags, params: ApprovalParams, body: ResolveApprovalRequest, response: { 200: WorkApproval } },
    },
    async (req) => {
      const result = await core.db.withTenant(tenant(req), async (tx) => {
        const auth = authOf(req);
        const { s, facts } = await visible(req, tx, req.params.id);
        await assertReadable(req, tx, facts);
        requireFolderOwner(s, auth.userId);
        const [approval] = await tx
          .select()
          .from(workApprovals)
          .where(
            and(
              eq(workApprovals.organizationId, s.organizationId),
              eq(workApprovals.id, req.params.aid),
              eq(workApprovals.workSessionId, s.id),
            ),
          )
          .for("update");
        if (!approval) throw notFound("Approval not found");
        // Creator, device owner or admin; a Tool-layer rule on the requested tool still wins.
        await perms.assertCan(
          req,
          tx,
          "work_session.approve",
          await sessionFacts(tx, auth, s, approval.request.tool),
        );
        // 07.13 (D-11, D-21, D-26, PD-10): a member's browser approval (a signed-in page, a sign-in) is answered only by
        // that member, decided from the API's own state; the device's `browser.kind` is a hint.
        const approver = await browserApproverRule(tx, s, approval.request);
        if (approver !== "approve_permission" && approver.only !== auth.userId) {
          throw forbidden("This approval is for the person the browser runs for", "approval_not_yours");
        }
        const { decision, comment } = req.body;
        if (decision !== "deny" && (await sessionAdmission(tx, perms, s, auth.userId)) !== "allowed")
          throw conflict("The host must authorize this session.", "host_admission_required");
        return svc.decideApproval(tx, s, approval, auth.userId, decision, comment);
      });
      // Commit deadline expiry and any retirement even when the caller lost the race.
      if (!result) throw conflict("This request was already decided", "approval_already_decided");
      return result;
    },
  );

  app.get(
    "/work-sessions/:id/diff",
    { ...user, schema: { tags, params: SessionParams, response: { 200: WorkSessionDiff } } },
    async (req) => {
      const requestId = randomUUID();
      const id = req.params.id;
      const auth = authOf(req);
      const unavailable = () => conflict("The working copy is unavailable", "checkout_unavailable");
      const answer = await hub.waitForDiff(requestId, id);
      try {
        const dispatch = await core.db.withTenant(tenant(req), async (tx) => {
          const [row] = await tx
            .select({
              s: workSessions,
              online: devices.status,
              projectLocalId: projects.localId,
              folder: projects.folderPreparationId,
            })
            .from(workSessions)
            .innerJoin(devices, eq(devices.id, workSessions.deviceId))
            .innerJoin(projects, eq(projects.id, workSessions.projectId))
            .where(eq(workSessions.id, id));
          if (!row) return sessionNotFound(tx, id, SESSION_NOT_FOUND);
          await assertDiffVisible(req, tx, svc, row.s);
          if (row.folder) throw notFound("Diff unavailable");
          const target = await hub.diffTarget(tx, perms, row.s.deviceId);
          if (!target || row.online !== "online") throw conflict("The device is offline", "device_offline");
          await hub.enqueue(tx, {
            id: requestId,
            deviceId: target.deviceId,
            workSessionId: id,
            kind: "diff.request",
            payload: {
              projectLocalId: row.projectLocalId,
              diffViewerId: auth.userId,
              diffProjectId: row.s.projectId,
              diffConnectionId: target.connectionId,
              diffGeneration: target.generation,
              diffOwnerId: target.ownerUserId,
              diffKeyId: target.keyId,
            },
          });
          return { target, projectId: row.s.projectId, projectLocalId: row.projectLocalId };
        });
        const answerFrame = await answer.wait();
        return await core.db.withTenant(tenant(req), async (tx) => {
          // Device before session, matching the socket handlers. No lock spans the network wait.
          const { target } = dispatch;
          const live = await hub.diffTarget(tx, perms, target.deviceId);
          const session = await svc.lock(tx, id);
          if (!session) return sessionNotFound(tx, id, SESSION_NOT_FOUND);
          await assertDiffVisible(req, tx, svc, session);
          if (
            !live ||
            live.ownerUserId !== target.ownerUserId ||
            live.connectionId !== target.connectionId ||
            live.generation !== target.generation ||
            live.keyId !== target.keyId ||
            session.deviceId !== target.deviceId ||
            session.projectId !== dispatch.projectId
          )
            throw unavailable();
          if (answerFrame === null)
            throw new HttpError(504, "device_timeout", "The device did not answer in time");
          if (answerFrame === "unavailable") throw unavailable();
          const project = await svc.diffProject(tx, session);
          if (!project || project.localId !== dispatch.projectLocalId) throw unavailable();
          const frame = svc.projectDiff(session, project.localId, answerFrame);
          if (!frame) throw unavailable();
          const changes = await svc.recordDiff(tx, session, frame, false);
          await core.audit.record(tx, {
            action: "work_session.diff_viewed",
            resourceType: "work_session",
            resourceId: id,
            sessionId: id,
            deviceId: target.deviceId,
            clientKind: auth.clientKind,
            metadata: { commandId: requestId },
          });
          // A session or stream lock above may have waited on a concurrent policy change.
          await assertDiffVisible(req, tx, svc, session);
          if (await core.realtime.isSessionRevoked(auth.sessionId)) throw notFound(SESSION_NOT_FOUND);
          publishRequestedChanges(core, tx, id, changes);
          return WorkSessionDiff.parse({ ...changes, patch: frame.patch, generatedAt: changes.at });
        });
      } finally {
        await answer.close();
      }
    },
  );

  app.get(
    "/work-sessions/:id/controls",
    { ...user, schema: { tags, params: SessionParams, response: { 200: SessionControls } } },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const auth = authOf(req);
        const source = await svc.sessionSource(tx, req.params.id);
        const session = source?.dto;
        if (!session) return sessionNotFound(tx, req.params.id, SESSION_NOT_FOUND);
        await assertReadable(req, tx, await sessionFacts(tx, auth, session));
        const controls = buildSessionControls(
          session,
          await controlsFor(tx, auth, session.deviceId, session.runtime, true, undefined, session.projectId),
        );
        // ADR-0045: whether the device takes prompt files, and the per-file limit the composer checks first.
        const [d] = await tx
          .select({ promptFilesVersion: devices.promptFilesVersion })
          .from(devices)
          .where(eq(devices.id, session.deviceId))
          .limit(1);
        const limit = await loadBotFileLimit(tx, null, fileCeiling);
        return {
          ...controls,
          switchTo: await switchChoices(tx, svc.runtimeSwitch, session.id, auth.userId),
          files: {
            supported: !source?.folderReserved && d?.promptFilesVersion != null,
            maxBytes: limit.bytes,
          },
        };
      }),
  );

  app.patch(
    "/work-sessions/:id/settings",
    {
      ...user,
      schema: {
        tags,
        params: SessionParams,
        body: UpdateWorkSessionSettingsRequest,
        response: { 200: WorkSession },
      },
    },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const s = await lockedFor(req, tx, req.params.id, "work_session.configure");
        return (await applySettingsChange(req, tx, s, req.body, "user")).session;
      }),
  );

  // ADR-0158: continue the session on another agent of its computer, between turns.
  app.put(
    "/work-sessions/:id/runtime",
    {
      ...user,
      schema: {
        tags,
        params: SessionParams,
        body: SwitchSessionRuntimeRequest,
        response: { 200: WorkSession },
      },
    },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const s = await lockedFor(req, tx, req.params.id, "work_session.configure");
        const { runtime, model, effort } = req.body;
        if (runtime !== s.runtime) return requestSwitch(tx, svc.runtimeSwitch, svc, authOf(req), s, req.body);
        const cancelled = await cancelSwitch(tx, svc.runtimeSwitch, s);
        const patch = { model, ...(effort !== undefined ? { effort } : {}) };
        const { session, changed } = await applySettingsChange(req, tx, s, patch, "user");
        return cancelled && !changed ? (await svc.emitSession(tx, s.id))! : session;
      }),
  );

  app.get(
    "/work-zone/controls",
    { ...user, schema: { tags, querystring: WorkZoneControlsQuery, response: { 200: RuntimeControls } } },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const auth = authOf(req);
        const [d] = await tx.select().from(devices).where(eq(devices.id, req.query.deviceId));
        if (!d) throw notFound("Device not found");
        const onDevice = await loadDeviceAccess(tx, auth.userId);
        const access = req.query.projectId ? onDevice.onProject(req.query.projectId) : onDevice;
        await assertDeviceUsable(req, tx, d, access);
        return buildRuntimeControls(
          req.query.runtime,
          await controlsFor(tx, auth, d.id, req.query.runtime, false, access),
        );
      }),
  );

  app.post(
    "/work-sessions/:id/archive",
    { ...user, schema: { tags, params: SessionParams, response: { 200: Ok } } },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const { s, facts } = await visible(req, tx, req.params.id);
        await perms.assertCan(req, tx, "work_session.archive", facts);
        requireFolderOwner(s, authOf(req).userId);
        await archiveWorkSession(tx, controllerDeps, s);
        return { ok: true as const };
      }),
  );

  // Phase 07.9-06 (D-04): who can see a session, its people search and the new-session draft preview.
  registerVisibilityRoutes(app, core, { perms, svc });
  // A witnessed participant change shares the session lock and the existing private audience check.
  app.put(
    "/work-sessions/:id/participants/:userId/template",
    {
      ...user,
      schema: {
        tags,
        params: SessionParams.extend({ userId: Id }),
        body: UpdateWorkSessionParticipantRequest,
        response: { 200: WorkSessionParticipant },
      },
    },
    async (req) => {
      const result = await core.db.withTenant(tenant(req), async (tx) => {
        const { s, facts } = await visible(req, tx, req.params.id);
        await assertReadable(req, tx, facts);
        return setParticipantTemplate(
          req,
          tx,
          { core, perms, svc },
          s,
          facts,
          req.params.userId.toLowerCase(),
          req.body,
        );
      });
      // Commit the denial audit too. Failures during a write still roll back the entire replacement.
      if (result instanceof HttpError) throw result;
      return result;
    },
  );

  // Phase 07.13.1.1 (D-03, D-04, D-05): Assign to me on a server, with this route family's audience 404 and device denial.
  registerAssignRoutes(app, core, { perms, svc, visible, assertDeviceUsable });
  // 07.13.1.1 (D-06, PD-07): people rename a session; the same grain as its settings.
  registerRenameRoutes(app, core, { svc, lockedFor });
  // 07.13.1.1.2 (D-04): people settle a session and move it back to active; the rename's grain.
  registerSettleRoutes(app, core, { svc, lockedFor });
  // 07.13.1.1.4 (D-01): people steer a queued prompt into the running turn; the queue's own grain.
  registerSteerRoutes(app, core, { svc, hub, lockedFor });
}

/** A refused start as the error `POST /work-sessions` has always answered with (status, code, message, denial). */
function startError(r: WorkSessionStartFailure): HttpError {
  switch (r.code) {
    case "not_allowed":
      return new AuthzDeniedError(r.denial);
    case "device_not_shared":
    case "not_in_project":
      return new AuthzDeniedError(r.denial, { message: r.message });
    case "audience_outside_project":
    case "team_not_assigned":
      return audienceError(r);
    case "project_not_found":
      return r.reason === "other_device" ? conflict(r.message) : notFound(r.message);
    case "device_offline":
    case "runtime_unavailable":
    case "no_account":
    case "project_archived":
      return conflict(r.message, r.code);
    case "settings_denied":
      return settingsDenied(r.field, r.reason);
    case "prompt_not_allowed":
      return new HttpError(400, "slash_command", r.message);
  }
}
