import { randomUUID } from "node:crypto";
import {
  CreatePromptRequest,
  CreateWorkSessionRequest,
  FLAT_KINDS,
  isDirectKind,
  Ok,
  onlyRelativePaths,
  ResolveApprovalRequest,
  RuntimeControls,
  RuntimeId,
  SessionCommandRequest,
  SessionCommandResult,
  SessionControls,
  type SessionSettingsPatch,
  UpdatePromptRequest,
  UpdateWorkSessionSettingsRequest,
  UpdateWorkZonePolicyRequest,
  WorkApproval,
  WorkPrompt,
  WorkSession,
  WorkSessionDetail,
  WorkSessionDiff,
  WorkSessionEventPayload,
  WorkSessionList,
  type WorkSessionOrigin,
  type WorkZonePolicy,
  WorkZonePolicyView,
} from "@ocw/contracts";
import {
  botWorkSessions,
  conversations,
  devices,
  projects,
  streamEvents,
  type Tx,
  workApprovals,
  workPrompts,
  workSessions,
} from "@ocw/db";
import { and, asc, desc, eq, lte, ne, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { markDecided } from "../../authz";
import { type App, type AuthContext, authOf, type Core, tenant } from "../../core";
import { conflict, forbidden, HttpError, notFound } from "../../lib/errors";
import { agentChatOf, createConversationAccess, listDms } from "../chat";
import { type DeviceAccess, type DeviceHub, deviceFacts, loadDeviceAccess } from "../device";
import { AuthzDeniedError, createPermissionService, type ResourceFacts } from "../organization";
import { decideAssign, registerAssignRoutes } from "./assign";
import { browserApproverRule, openBrowserPages } from "./browser-grant";
import { loadControlsContext } from "./context";
import {
  archiveWorkSession,
  assertNotSlashCommand,
  submitWorkPrompt,
  type WorkSessionControllerDeps,
} from "./controller";
import {
  buildRuntimeControls,
  buildSessionControls,
  type ControlsContext,
  decideSettings,
  pickSettings,
  requestedSettings,
  storedSettings,
} from "./controls";
import { sessionFacts as sharedSessionFacts } from "./facts";
import { sessionNotFound } from "./hidden";
import {
  knownModels,
  loadBotFileLimit,
  loadWorkZonePolicy,
  saveWorkZonePolicy,
  serverFileMaxBytes,
} from "./policy";
import { recordLastPermissionMode } from "./preferences";
import { registerRenameRoutes } from "./rename";
import { type SessionRow, type WorkSessionService, wsTopic } from "./service";
import { registerSettleRoutes } from "./settle";
import { runSessionCommand } from "./slash";
import {
  createWorkSession,
  deviceUnusableMessage,
  settingsDenied,
  type WorkSessionStartDeps,
  type WorkSessionStartFailure,
} from "./start";
import { registerSteerRoutes } from "./steer";
import { loadViewerFields, type ViewerFilter, withViewerFields } from "./viewer-fields";
import { audienceError, registerVisibilityRoutes, viewerStateOf } from "./visibility";

const SessionParams = z.object({ id: z.uuid() });
const PromptParams = z.object({ id: z.uuid(), pid: z.uuid() });
const ApprovalParams = z.object({ id: z.uuid(), aid: z.uuid() });
const ListQuery = z.object({ archived: z.enum(["0", "1"]).optional() });
const WorkZoneControlsQuery = z.object({ deviceId: z.uuid(), runtime: RuntimeId });

const EVENT_WINDOW = 1500;
const DIFF_TIMEOUT_MS = 20_000;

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
  "work_session.configure",
  "work_session.interrupt",
  "work_session.approve",
  "work_session.archive",
  // Phase 07.9 (R2): may change who can see the session (the creator, a project lead, an admin).
  "work_session.visibility",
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
    permission: "work_session.prompt" | "work_session.interrupt" | "work_session.configure",
  ): Promise<SessionRow> {
    const { s, facts } = await visible(req, tx, id);
    await perms.assertCan(req, tx, permission, facts);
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
  ) {
    const loaded = await loadControlsContext(tx, perms, {
      deviceId,
      runtime,
      userId: auth.userId,
      inSession,
      ...(access ? { access } : {}),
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
          // the Git sites, which only new project copies read.
          if (changed.some((key) => key !== "sessionNamingRule" && key !== "allowedCloneHosts"))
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

  app.post(
    "/work-sessions",
    { ...user, schema: { tags, body: CreateWorkSessionRequest, response: { 200: WorkSession } } },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const result = await createWorkSession(tx, startDeps, authOf(req), req.body);
        // The resolver decided `work_session.create` (and `device.use`) inside createWorkSession.
        markDecided(req);
        if (!result.ok) throw startError(result);
        return result.session;
      }),
  );

  /**
   * The one settings path (D-07, D-13, ADR-0012): `PATCH /settings` and settings slash commands. Call with the
   * session LOCKED and `work_session.configure` asserted. Policy ∩ opt-in ∩ cap ∩ grain ∩ catalog decide; the
   * change is stored, sent to the device as `session.configure`, audited (with its `source`) and emitted live.
   */
  async function applySettingsChange(
    req: FastifyRequest,
    tx: Tx,
    s: SessionRow,
    patch: SessionSettingsPatch,
    source: "user" | "slash_command",
  ): Promise<{ session: WorkSession; ctx: ControlsContext; changed: boolean }> {
    const auth = authOf(req);
    if (s.status === "archived") throw conflict("This session is archived", "session_archived");
    const current = requestedSettings(s);
    const ctx = await controlsFor(tx, auth, s.deviceId, s.runtime, true);
    const decision = decideSettings(current, patch, s.runtime, ctx);
    if (!decision.ok) throw settingsDenied(decision.field, decision.reason);
    const keys = [...decision.changed, ...decision.adjusted];
    if (keys.length === 0) return { session: (await svc.session(tx, s.id))!, ctx, changed: false };
    const next = decision.next;
    await tx
      .update(workSessions)
      .set({
        model: next.model ?? null,
        permissionMode: next.permissionMode ?? s.permissionMode,
        settings: storedSettings(next),
        settingsPending: true,
        updatedAt: sql`now()`,
      })
      .where(eq(workSessions.id, s.id));
    // D-14: the device holds the change until the running turn ends and applies it before the next one.
    await hub.enqueue(tx, {
      deviceId: s.deviceId,
      workSessionId: s.id,
      kind: "session.configure",
      payload: { settings: pickSettings(next, keys), reason: source },
    });
    await core.audit.record(tx, {
      action: "work_session.settings_changed",
      resourceType: "work_session",
      resourceId: s.id,
      sessionId: s.id,
      deviceId: s.deviceId,
      clientKind: auth.clientKind,
      metadata: {
        changed: decision.changed,
        from: pickSettings(current, keys),
        to: pickSettings(next, keys),
        adjusted: decision.adjusted,
        source,
      },
    });
    // D-04: entering and leaving Full access are audited on their own (actor, device, session, org).
    const from = current.permissionMode;
    const to = next.permissionMode ?? from;
    if ((from === "fullAccess") !== (to === "fullAccess")) {
      await core.audit.record(tx, {
        action: to === "fullAccess" ? "work_session.full_access_entered" : "work_session.full_access_left",
        resourceType: "work_session",
        resourceId: s.id,
        sessionId: s.id,
        deviceId: s.deviceId,
        clientKind: auth.clientKind,
        metadata: { from, to, source },
      });
    }
    // 07.13.1.1.3 (D-03): the caller's own accepted mode change (`source` user or slash command) is their last used
    // mode. A refused change threw above, and `decideSettings` never adjusts the mode, so this is the mode they picked.
    if (decision.changed.includes("permissionMode")) {
      await recordLastPermissionMode(tx, next.permissionMode ?? s.permissionMode);
    }
    // 07.16 code review WR-07: a bot's session shows its mode and model on its live card; the card follows the change.
    await svc.syncBotCard(tx, s);
    return { session: (await svc.emitSession(tx, s.id))!, ctx, changed: true };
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
  ): Promise<WorkPrompt> {
    return submitWorkPrompt(tx, controllerDeps, authOf(req), s, body, { attachmentIds });
  }

  app.get(
    "/work-sessions/:id",
    { ...user, schema: { tags, params: SessionParams, response: { 200: WorkSessionDetail } } },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const first = await svc.sessionSource(tx, req.params.id);
        if (!first) return sessionNotFound(tx, req.params.id, SESSION_NOT_FOUND);
        const found = first.dto;
        const facts = await sessionFacts(tx, authOf(req), found);
        await assertReadable(req, tx, facts);
        const viewerCan = await perms.viewerCan(req, tx, facts, SESSION_VIEWER_CAN);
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
        const topic = wsTopic(found.id);
        // Snapshot cut: read lastSeq FIRST, then state and only events up to it. Each statement sees its own
        // snapshot, so an event committed in between would otherwise be both in `events` and replayed after
        // `lastSeq` (rendered twice); anything newer than the cut arrives through the topic replay instead.
        const lastSeq = await core.realtime.lastSeq(tx, topic);
        const source = (await svc.sessionSource(tx, found.id)) ?? first;
        // Phase 07.10 (PD-04, PD-05): the session as this viewer reads it (its project, what waits on them).
        const viewerId = authOf(req).userId;
        const fields = await loadViewerFields(tx, {
          viewerId,
          sessions: [{ ...source, facts }],
          filter: filterFor(req, tx),
        });
        const session = withViewerFields(source.dto, fields.get(source.dto.id)!);
        const prompts = await svc.prompts(tx, session.id);
        const approvals = await svc.approvals(tx, session.id);
        const rows = await tx
          .select({ seq: streamEvents.seq, payload: streamEvents.payload })
          .from(streamEvents)
          .where(
            and(
              eq(streamEvents.streamId, topic),
              eq(streamEvents.type, "work_session.event"),
              lte(streamEvents.seq, lastSeq),
            ),
          )
          .orderBy(desc(streamEvents.seq))
          .limit(EVENT_WINDOW);
        const events = rows
          .reverse()
          .map((r) => {
            const parsed = WorkSessionEventPayload.safeParse(r.payload);
            return parsed.success ? { seq: r.seq, at: parsed.data.at, event: parsed.data.event } : null;
          })
          .filter((e) => e !== null);
        const origin = await originFor(tx, viewerId, session.id);
        // 07.13.1.1 (PD-14): per viewer, the cheap decision only (the preview route runs the transfer).
        const [row] = await tx
          .select({ startedByAgentId: workSessions.startedByAgentId })
          .from(workSessions)
          .where(eq(workSessions.id, found.id));
        const assign = await decideAssign(
          tx,
          perms,
          req,
          { ...found, startedByAgentId: row?.startedByAgentId ?? null },
          facts,
        );
        return { session, prompts, approvals, events, lastSeq, viewerCan, viewerState, origin, assign };
      }),
  );

  app.post(
    "/work-sessions/:id/prompts",
    {
      ...user,
      schema: { tags, params: SessionParams, body: CreatePromptRequest, response: { 200: WorkPrompt } },
    },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const s = await lockedFor(req, tx, req.params.id, "work_session.prompt");
        return submitPrompt(req, tx, s, req.body.body, req.body.attachmentIds ?? []);
      }),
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
  ) {
    const auth = authOf(req);
    const s = await lockedFor(req, tx, sessionId, "work_session.prompt");
    const [p] = await tx
      .select()
      .from(workPrompts)
      .where(and(eq(workPrompts.id, promptId), eq(workPrompts.workSessionId, s.id)));
    if (!p) throw notFound("Prompt not found");
    if (p.status !== "queued") throw conflict("Only queued prompts can be changed", "prompt_not_queued");
    if (change.status === "cancelled") {
      const [row] = await tx
        .update(workPrompts)
        .set({ status: "cancelled", completedAt: sql`now()` })
        .where(eq(workPrompts.id, p.id))
        .returning();
      await svc.emitPrompt(tx, row!);
      await core.audit.record(tx, {
        action: "work_prompt.cancelled",
        resourceType: "work_prompt",
        resourceId: p.id,
        sessionId: s.id,
        metadata: { promptId: p.id, authorUserId: p.authorUserId, cancelledBy: auth.userId },
      });
      await svc.emitSession(tx, s.id);
      return;
    }
    if (change.body !== undefined && change.body !== p.body) {
      assertNotSlashCommand(change.body, s.runtime);
      const [row] = await tx
        .update(workPrompts)
        .set({ body: change.body })
        .where(eq(workPrompts.id, p.id))
        .returning();
      await svc.emitPrompt(tx, row!);
      await core.audit.record(tx, {
        action: "work_prompt.edited",
        resourceType: "work_prompt",
        resourceId: p.id,
        sessionId: s.id,
        metadata: { promptId: p.id, authorUserId: p.authorUserId, editedBy: auth.userId },
      });
    }
    if (change.index !== undefined) {
      const queued = await tx
        .select()
        .from(workPrompts)
        .where(and(eq(workPrompts.workSessionId, s.id), eq(workPrompts.status, "queued")))
        .orderBy(asc(workPrompts.position), asc(workPrompts.createdAt));
      const order = queued.filter((q) => q.id !== p.id);
      order.splice(Math.min(change.index, order.length), 0, p);
      const base = Math.min(...queued.map((q) => q.position));
      for (const [i, q] of order.entries()) {
        if (q.position === base + i) continue;
        const [row] = await tx
          .update(workPrompts)
          .set({ position: base + i })
          .where(eq(workPrompts.id, q.id))
          .returning();
        await svc.emitPrompt(tx, row!);
      }
    }
  }

  app.patch(
    "/work-sessions/:id/prompts/:pid",
    { ...user, schema: { tags, params: PromptParams, body: UpdatePromptRequest, response: { 200: Ok } } },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        await updatePrompt(req, tx, req.params.id, req.params.pid, req.body);
        return { ok: true as const };
      }),
  );

  app.delete(
    "/work-sessions/:id/prompts/:pid",
    { ...user, schema: { tags, params: PromptParams, response: { 200: Ok } } },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        await updatePrompt(req, tx, req.params.id, req.params.pid, { status: "cancelled" });
        return { ok: true as const };
      }),
  );

  app.post(
    "/work-sessions/:id/interrupt",
    { ...user, schema: { tags, params: SessionParams, response: { 200: Ok } } },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const s = await lockedFor(req, tx, req.params.id, "work_session.interrupt");
        if (s.status !== "running" && s.status !== "waiting_approval") {
          throw conflict("Nothing is running", "not_running");
        }
        await hub.enqueue(tx, { deviceId: s.deviceId, workSessionId: s.id, kind: "interrupt", payload: {} });
        await core.audit.record(tx, {
          action: "work_session.interrupted",
          resourceType: "work_session",
          resourceId: s.id,
          sessionId: s.id,
          deviceId: s.deviceId,
        });
        return { ok: true as const };
      }),
  );

  app.post(
    "/work-sessions/:id/approvals/:aid",
    {
      ...user,
      schema: { tags, params: ApprovalParams, body: ResolveApprovalRequest, response: { 200: WorkApproval } },
    },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const auth = authOf(req);
        const { s } = await visible(req, tx, req.params.id);
        const [approval] = await tx
          .select({ request: workApprovals.request })
          .from(workApprovals)
          .where(and(eq(workApprovals.id, req.params.aid), eq(workApprovals.workSessionId, s.id)));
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
        // Decided exactly once: the conditional update is the arbiter between concurrent deciders.
        const [row] = await tx
          .update(workApprovals)
          .set({
            status: decision === "deny" ? "denied" : "approved",
            decision,
            decidedBy: auth.userId,
            comment: comment || null,
            decidedAt: sql`now()`,
          })
          .where(
            and(
              eq(workApprovals.id, req.params.aid),
              eq(workApprovals.workSessionId, s.id),
              eq(workApprovals.status, "pending"),
            ),
          )
          .returning();
        if (!row) {
          const [exists] = await tx
            .select({ id: workApprovals.id })
            .from(workApprovals)
            .where(and(eq(workApprovals.id, req.params.aid), eq(workApprovals.workSessionId, s.id)));
          if (!exists) throw notFound("Approval not found");
          throw conflict("This request was already decided", "approval_already_decided");
        }
        await hub.enqueue(tx, {
          deviceId: s.deviceId,
          workSessionId: s.id,
          kind: "approval.resolve",
          payload: { approvalId: row.id, decision, ...(comment ? { comment } : {}) },
        });
        await core.audit.record(tx, {
          action: "work_approval.resolved",
          resourceType: "work_approval",
          resourceId: row.id,
          sessionId: s.id,
          deviceId: s.deviceId,
          result: decision === "deny" ? "denied" : "success",
          metadata: { decision, tool: row.request.tool, paths: row.request.paths, comment: comment ?? null },
        });
        await svc.emitApproval(tx, row);
        await svc.emitSession(tx, s.id);
        return (await svc.approvals(tx, s.id)).find((a) => a.id === row.id)!;
      }),
  );

  app.get(
    "/work-sessions/:id/diff",
    { ...user, schema: { tags, params: SessionParams, response: { 200: WorkSessionDiff } } },
    async (req) => {
      const requestId = randomUUID();
      // Subscribe before the command can reach the device so the answer is never missed.
      const answer = hub.waitForDiff(requestId, DIFF_TIMEOUT_MS);
      await core.db
        .withTenant(tenant(req), async (tx) => {
          const [row] = await tx
            .select({ s: workSessions, d: devices, p: projects })
            .from(workSessions)
            .innerJoin(devices, eq(devices.id, workSessions.deviceId))
            .innerJoin(projects, eq(projects.id, workSessions.projectId))
            .where(eq(workSessions.id, req.params.id));
          if (!row) return sessionNotFound(tx, req.params.id, SESSION_NOT_FOUND);
          await assertReadable(req, tx, await sessionFacts(tx, authOf(req), row.s));
          if (row.d.status !== "online" || row.d.revokedAt) {
            throw conflict(`${row.d.name} is offline`, "device_offline");
          }
          await hub.enqueue(tx, {
            id: requestId,
            deviceId: row.d.id,
            workSessionId: row.s.id,
            kind: "diff.request",
            payload: { projectLocalId: row.p.localId },
          });
        })
        .catch(async (err) => {
          void answer.catch(() => null);
          throw err;
        });
      const result = await answer;
      if (!result) throw new HttpError(504, "device_timeout", "The device did not answer in time");
      return {
        files: result.files.filter((f) => onlyRelativePaths([f.path]).length === 1),
        patch: result.patch,
        truncated: result.truncated ?? false,
        branch: result.branch ?? null,
        headSha: result.headSha ?? null,
        generatedAt: new Date().toISOString(),
        // A project without git (absent from older devices): nothing to compare.
        ...(result.git === false ? { git: false } : {}),
      };
    },
  );

  app.get(
    "/work-sessions/:id/controls",
    { ...user, schema: { tags, params: SessionParams, response: { 200: SessionControls } } },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const auth = authOf(req);
        const session = await svc.session(tx, req.params.id);
        if (!session) return sessionNotFound(tx, req.params.id, SESSION_NOT_FOUND);
        await assertReadable(req, tx, await sessionFacts(tx, auth, session));
        const controls = buildSessionControls(
          session,
          await controlsFor(tx, auth, session.deviceId, session.runtime, true),
        );
        // ADR-0045: whether the device takes prompt files, and the per-file limit the composer checks first.
        const [d] = await tx
          .select({ promptFilesVersion: devices.promptFilesVersion })
          .from(devices)
          .where(eq(devices.id, session.deviceId))
          .limit(1);
        const limit = await loadBotFileLimit(tx, null, fileCeiling);
        return { ...controls, files: { supported: d?.promptFilesVersion != null, maxBytes: limit.bytes } };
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

  app.get(
    "/work-zone/controls",
    { ...user, schema: { tags, querystring: WorkZoneControlsQuery, response: { 200: RuntimeControls } } },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const auth = authOf(req);
        const [d] = await tx.select().from(devices).where(eq(devices.id, req.query.deviceId));
        if (!d) throw notFound("Device not found");
        const access = await loadDeviceAccess(tx, auth.userId);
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
        await archiveWorkSession(tx, controllerDeps, s);
        return { ok: true as const };
      }),
  );

  // Phase 07.9-06 (D-04): who can see a session, its people search and the new-session draft preview.
  registerVisibilityRoutes(app, core, { perms, svc });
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
