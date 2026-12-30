export { retainsTask, taskForMember, taskSource } from "./task-routes";

import { handleKeyDecision } from "./key-use-return";

// 07.42-14 (ADR-0117 §6): `ocw_connect` and `ocw_connections` for a Work Zone prompt, as its author.
export { type ConnectAnswer, type ConnectInput, startConnect } from "./connect";
export type { ConnectOrigin, WorkPromptOrigin } from "./connect-origin";
export { type ConnectionsAnswer, type ConnectionsInput, startConnections } from "./connections";
export { resumeKeyUse } from "./key-use-return";

export type { PrivateTurnGuard } from "./private-guard";

import {
  AGENT_CHANNEL_BASE_PATH,
  AGENT_CHANNEL_PROTOCOL_VERSION,
  Agent,
  AgentCellStatus,
  AgentChannelPoolHealthReport,
  AgentChannelPostMessage,
  AgentChannelPostMessageResponse,
  AgentChannelProviderAuthReport,
  AgentChannelRuntimeHealReport,
  AgentChannelRuntimeReport,
  AgentChannelStatusReport,
  AgentChannelSubscriptionModels,
  AgentChannelTyping,
  BotPoolSignIn,
  CellSnapshot,
  cellTopic,
  IdParams,
  type ModelRef,
  Ok,
  ProviderAuthStatus,
  RotateCellTokenResponse,
  SubscriptionProviderParams,
} from "@ocw/contracts";
import { agentCredentials, agentTurns, conversationMembers, conversations, orgUnits, type Tx } from "@ocw/db";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import { type ApiModule, type App, authOf, type Core, tenant } from "../../core";
import { randomToken, sha256Hex } from "../../lib/crypto";
import { HttpError, notFound } from "../../lib/errors";
import { ANTHROPIC_UPSTREAM, sameServer } from "../../lib/provider-address";
import {
  applyCellStatus,
  cellAgents,
  cellPoolClaudeProvider,
  cellProviders,
  cellSubscriptions,
  findAgent,
  modelCheckPorts,
} from "../agent";
import type { AgentSettings } from "../agent-settings";
import type { PickJudge, StartJudge } from "../ai-chat";
import { type ApprovalService, registerChatConsent } from "../approval";
import type { AppTools } from "../apps";
import { linkTurnAttachments, type ObjectStorage } from "../artifact";
import type {
  AutomationFanOut,
  AutomationProposals,
  AutomationReminders,
  AutomationScheduled,
  AutomationWatches,
  ManageAutomation,
} from "../automation";
import { cellAgentCapabilities, loadPolicy } from "../bot-capabilities";
import type { ConnectorProposals } from "../connectors";
import type { HrAgentService } from "../hr";
import { cellMcpServers } from "../mcp";
import type { MemoryService } from "../memory";
import type { MessagingService } from "../messaging";
import type { MiniApps } from "../mini-apps";
import { channelResource, createPermissionService, type ResourceFacts } from "../organization";
import { cellApprovedPlugins } from "../plugins";
import { applySubscriptionModels } from "../provider-models";
import type { SandboxdClient, SandboxEventsConsumer } from "../sandbox";
import type { SkillsModule } from "../skills";
// Types only: the watched module reaches modules that import this one (a value import would be a cycle).
import type { RecordWrites } from "../watched";
import type { WebAccess } from "../web-research";
import type { WorkSessionControl, WorkSessionModule, WorkZoneProposalService } from "../work-session";
import { finishActivity } from "./activity";
import { registerActivityRoute } from "./activity-report";
import { registerApiDraftRoutes } from "./api-draft";
import { registerAttachmentRoutes } from "./attachments";
import { cellOf, createCellAuth } from "./auth";
import { registerAutomationProposalRoutes } from "./automation-proposals";
import { registerBoardAgentRoutes } from "./board";
import { type BrowserBudgets, registerBrowserRoutes } from "./browser";
import {
  postForTurn,
  registerCardActionHandler,
  registerCardRoutes,
  replyTargetOrThrow,
  resolveReplyTarget,
} from "./cards";
import { cellExtraModelRefs } from "./cell-models";
import { applyCellTokenHealth, cellAccountPool } from "./cell-pool";
import { registerChainUserRoutes } from "./chain-routes";
import { recordChainReply, registerChainCellRoutes } from "./chains";
import { registerChatTitleRoute } from "./chat-title";
import { registerChatOpenRoute } from "./chats-open";
import { registerCompactRoutes, registerConversationCompactRoutes } from "./compact";
import { registerComputerCard, registerComputerCardRoutes } from "./computer-card";
import { registerComputerRoutes } from "./computers";
import { registerConnectRoutes } from "./connect";
import { registerConnectCards } from "./connect-complete";
import { registerConnectUserRoutes } from "./connect-routes";
import { registerConnectCardView } from "./connect-view";
import { registerConnectionsRoutes } from "./connections";
import { registerConnectorCardRoutes, registerConnectorCards } from "./connector-cards";
import { registerConnectorFindRoutes, registerConnectorFindUserRoutes } from "./connector-find";
import { registerConnectorRoutes } from "./connectors";
import { registerConsultRoutes } from "./consult";
import { registerConsultTick } from "./consult-tick";
import { registerContextReadRoutes } from "./context-read";
import { registerConversationSkillRoutes } from "./conversation-skills";
import { registerConversationOpenRoute } from "./conversations-open";
import { registerDelegationRoute } from "./delegation";
import { ExternalConnections, registerExternal } from "./external";
import { registerFileSendRoutes } from "./file-send";
import { registerCellGateway } from "./gateway";
import { registerHrRoutes } from "./hr";
import { registerHttpRequestRoutes } from "./http-requests";
import { registerImportTurns } from "./import-turns";
import { registerLocalFolderRoutes } from "./local-folders";
import { registerMcpCellRoutes } from "./mcp";
import { registerMemoryRoutes } from "./memories";
import { registerMemoryFileRoutes } from "./memory-files";
import { registerMentionHandler } from "./mentions";
import { registerMiniAppToolRoutes } from "./mini-apps";
import { registerMissionTools } from "./mission-tools";
import { registerNoticeRoutes } from "./notices";
import { registerOnboardingTurns } from "./onboarding-turns";
import { registerPersonalWhatsAppRoutes } from "./personal-whatsapp";
import { registerPluginCellRoutes } from "./plugins";
import { createCellPresence } from "./presence";
import { registerPrivateRoutes } from "./private-routes";
import { registerProfileProposeRoutes } from "./profile-propose";
import { createProviderAuth } from "./provider-auth";
import { registerQuestionRoutes } from "./questions";
import { registerReactionTool } from "./react";
import { registerRecordRoutes } from "./records";
import { registerReminderRoutes } from "./reminders";
import { registerResearchRoutes } from "./research";
import { registerSandboxRoutes, type SandboxBudgets } from "./sandbox";
import { registerSearchToolRoutes } from "./search-tools";
import { registerSkillDraftRoutes } from "./skill-draft";
import { registerSkillFindRoutes } from "./skill-find";
import { registerSkillSuggestionCardRoutes, registerSkillSuggestionCardView } from "./skill-suggestion-card";
import { registerSkillRoutes } from "./skills";
import { onProcessEvent } from "./task-process-wakes";
import { registerWhatsAppCardRoutes, registerWhatsAppCardView } from "./whatsapp-card";

export { type BackgroundSubject, lockBackgroundSubject, revokeBackgroundTasks } from "./background-revoke";
export { cancelPrivateEvents, deliverPrivateReview } from "./background-turn";
export { selectPrivateConnection } from "./private-capabilities";
export { dispatchHelper } from "./subagent-dispatch";
export { recoverHelper } from "./subagent-recovery";

import { registerSubagentRoutes } from "./subagent-routes";
import { registerTaskRoutes, registerTaskUserRoutes } from "./task-routes";

export { deliverReviewedMission, startReviewedMission } from "./mission-start";
export type { TaskWakesDeps } from "./task-wakes";
export { activeTaskIn, lockOrganizationTasks } from "./tasks";

import { registerTaskWakes } from "./task-wakes";
import { registerTeammateRoute } from "./teammate";
import { registerToolCallRoutes, type ToolApprovalGate } from "./tool-calls";
import { registerLostTurns, turnAlive } from "./turn-lost";
import { registerTurnSteerRoutes, registerTurnSteerUserRoute } from "./turn-steer";
import { registerTurnStopUserRoute } from "./turn-stop";
import { registerWatchReportRoute } from "./watch-reports";
import { registerWebToolRoutes } from "./web-tools";
import { registerWorkProjectToolRoutes } from "./work-projects";
import { registerBotWorkSessionFileRoutes } from "./work-session-files";
import { registerWorkSessionReadRoute } from "./work-session-read";
import { registerWorkSessionWakes } from "./work-session-wakes";
import { registerBotWorkSessionRoutes } from "./work-sessions";
import { registerWorkZoneRoutes } from "./work-zone";

export { currentPhrase } from "./activity";
export { consultTargets, decideAgentMessage } from "./agent-message";
export {
  type DeliverAutomationItemDeps,
  type DeliverAutomationItemInput,
  type DeliverAutomationItemResult,
  deliverAutomationItem,
  requeueAfterSession,
  requeueAutomationItem,
  skipAutomationItem,
  waitAutomationItem,
  waitItemForTurn,
} from "./automation-items";
export {
  type DeliverAutomationRunInput,
  type DeliverAutomationRunResult,
  deliverAutomationRun,
  inboundRooted,
  lockRunAndAutomation,
  markRunAnswered,
  runAnchorTrigger,
  runSentence,
} from "./automation-runs";
export type { BrowserBudgets } from "./browser";
export { notifyCardFollowers, updatePlatformCardNotified } from "./card-followers";
export { emitCardAction } from "./cards";
export { cancelChain, deliverConsultReply, noAnswerSentence, recordChainReply } from "./chains";
export { CONSULT_SENTENCES, deliverConsultQuestion } from "./consult";
export { conversationAudience, isOneHumanDm } from "./memory-files";
export { buildMentionEvents } from "./mentions";
export type { SandboxBudgets } from "./sandbox";
export { currentTransferOrigin } from "./work-session-files";

const tags = ["agent-channel"];
const bearer = [{ cellToken: [] as string[] }];

async function getConversation(tx: Tx, conversationId: string) {
  const [conv] = await tx.select().from(conversations).where(eq(conversations.id, conversationId));
  if (!conv) throw notFound("Conversation not found", "conversation_not_found");
  return conv;
}

/**
 * The bot's view of a conversation as resolver facts: a thread is judged by its parent channel (visibility,
 * archived, the bot's membership in it or in the thread). Data only; the decision is the resolver's.
 */
async function botChannelResource(
  tx: Tx,
  conv: typeof conversations.$inferSelect,
  agentId: string,
): Promise<ResourceFacts> {
  let channel = conv;
  if (conv.kind === "thread" && conv.parentConversationId) {
    const [parent] = await tx
      .select()
      .from(conversations)
      .where(eq(conversations.id, conv.parentConversationId));
    if (parent) channel = parent;
  }
  const [m] = await tx
    .select({ role: conversationMembers.role })
    .from(conversationMembers)
    .where(
      and(
        inArray(conversationMembers.conversationId, [...new Set([conv.id, channel.id])]),
        eq(conversationMembers.memberKind, "agent"),
        eq(conversationMembers.memberId, agentId),
      ),
    )
    .limit(1);
  // Unit-scoped rules apply to a unit's channels for bots too (CHAT-02, principle 6).
  const [unit] = channel.unitId
    ? await tx.select({ path: orgUnits.path }).from(orgUnits).where(eq(orgUnits.id, channel.unitId)).limit(1)
    : [];
  return channelResource({
    visibility: channel.visibility,
    archived: channel.archivedAt !== null,
    viewerRole: m?.role ?? null,
    unitPath: unit?.path ?? [],
  });
}

/**
 * The turn a typing ping names (07.23 D-09, R7), by its event id (the primary key, one read): `stopped` when a person
 * stopped that turn of this bot (its typing is dropped); the turn and who started it when it is this bot's turn in this
 * conversation; null otherwise (unknown, another bot's or another conversation's: published as an older plugin's ping).
 */
async function typingTurn(
  tx: Tx,
  eventId: string,
  agentId: string,
  conversationId: string,
): Promise<"stopped" | { eventId: string; requesterUserId: string; lost: boolean } | null> {
  const [turn] = await tx
    .select({
      agentId: agentTurns.agentId,
      conversationId: agentTurns.conversationId,
      userId: agentTurns.userId,
      privateKind: agentTurns.privateKind,
      stoppedAt: agentTurns.stoppedAt,
      lostAt: agentTurns.lostAt,
    })
    .from(agentTurns)
    .where(eq(agentTurns.eventId, eventId))
    .limit(1);
  if (!turn || turn.agentId !== agentId) return null;
  if (turn.stoppedAt || turn.privateKind) return "stopped";
  return turn.conversationId === conversationId
    ? { eventId, requesterUserId: turn.userId, lost: turn.lostAt !== null }
    : null;
}

/**
 * agent-channel module — the Agent Channel API v1 consumed ONLY by the OpenClaw channel plugin (bearer cell
 * token, `/agent-channel/v1/*`), plus the admin cell controls under `/api/v1/agent-cell*` (cookie session).
 * Contract: `.planning/phases/01-mvp-0-multiplayer-ai-chat-slice/01-AGENT-CHANNEL-API.md`.
 */
export function createAgentChannelModule(
  core: Core,
  opts: {
    /** The chat model's display label (06-10: a persona's AI chat history names it "AI assistant (<model>)"). */
    modelLabel?: (ref: ModelRef) => string;
    messaging?: MessagingService;
    /** Memory files (07.2-11): the memory routes, the legacy notes and the memory a turn carries. */
    memory: MemoryService;
    /** Work Zone proposals (07.5-08): the work-session module's service; absent = the two routes are not served. */
    workZone?: WorkZoneProposalService | null;
    /** ADR-0181: the separate model that reads a person's words after outside content; absent = the card decides. */
    startJudge?: StartJudge;
    /** ADR-0202: the second question about a send to a chat others share a word with; absent = the card decides. */
    sendPick?: PickJudge;
    projectTools?: import("../work-session").ProjectToolService | null;
    /**
     * A bot's own Work Zone sessions (07.16-15, PD-03): the work-session module, whose `bots` start sessions in the bot's
     * sponsor's name; absent = the `/work-sessions/*` routes are not served.
     */
    workSession?:
      | (Pick<WorkSessionModule, "bots" | "botRead" | "botFiles"> &
          Partial<Pick<WorkSessionModule, "computers">>)
      | null;
    /**
     * Attachment object storage (07.17.1.1 review IN-04): the artifact module's one instance, the same the bytes go
     * through; absent or null = the file moves answer `storage_unavailable`.
     */
    storage?: ObjectStorage | null;
    /**
     * Natural-language automations (07.6-12): the automation module's proposal entry point; absent = the
     * `/automations/propose` route is not served.
     */
    automations?: AutomationProposals | null;
    /**
     * Automation fan-out (07.17, PD-07): the automation module's open call; absent = the `/conversations/open` route is
     * not served.
     */
    fanOut?: AutomationFanOut | null;
    /** ADR-0157: the automation module's report of a watch run; absent = `/watch-reports` is not served. */
    watches?: AutomationWatches | null;
    /**
     * The reminder tools (07.24-31, D-16, D-19): the automation module's reminder create and the owner's Scheduled list
     * and Cancel; absent (or without `automations`) = the `/reminders*` routes are not served.
     */
    reminders?: {
      manage: ManageAutomation;
      readWorkStatus: typeof import("../background").readWorkStatus;
      /** ADR-0129: absent = the `/work-zone/sessions` and `/work-zone/control` routes are not served. */
      sessions?: WorkSessionControl | null;
      /** ADR-0161: absent = the `/settings` route is not served. */
      settings?: AgentSettings;
      /** ADR-0173: the owner's mini apps; absent = their route is not served. */
      apps?: AppTools;
      create: AutomationReminders["create"];
      list: AutomationScheduled["list"];
      cancel: AutomationScheduled["cancel"];
    } | null;
    /**
     * Watched-record writes (07.6-14): the watched module's compare-and-set; absent = the `/records/update` route is not
     * served.
     */
    records?: RecordWrites | null;
    /**
     * The HR agent's tools (07.19-15, D-30): the hr module's agent service; absent = the `ocw_hr_*` tools are never
     * offered and the `/hr/*` routes are not served.
     */
    hr?: HrAgentService | null;
    /**
     * Per-tool approvals (07.5-11, D-04): the tool-approval service's one decision, asked by every agent-action route
     * (`/tool-calls`, `/connectors/call`, `/http-requests`) inside its claim transaction.
     */
    toolApproval: ToolApprovalGate;
    delegation?: Pick<ApprovalService, "request" | "answerWaiting" | "prepareAnswer">;
    /**
     * Bot sandboxes (07.8-05, D-02 (b)): the sandboxd client of the sandbox module, null when `OCW_SANDBOX_URL` is not
     * configured (every sandbox call then answers `service_unavailable` after its decision).
     */
    sandbox?: { client: SandboxdClient | null } | null;
    /**
     * sandboxd's event feed (07.17.1.1.2-11, PD-13): the sandbox module's consumer, whose `process` events wake the
     * long task waiting on a background command; null or absent without sandboxd (no process event ever comes).
     */
    events?: SandboxEventsConsumer | null;
    /**
     * Connector proposals (07.26, D-27): the connectors module's service, which the connector cards offer to readers;
     * absent or null = no proposal is offered from a card.
     */
    connectorProposals?: ConnectorProposals | null;
    /**
     * The skills module (07.27-06, D-21, D-22): the bots' skill reads and drafts, `/compact` and the conversation `/`
     * menu go through it (filled by 07.27-10, -18, -29, -30).
     */
    skills: SkillsModule;
    miniApps: MiniApps;
    webResearch: WebAccess;
    /** Test hook: shorter browser call deadlines (contracts BROWSER_TIMEOUTS_MS otherwise); never read from the environment. */
    browserBudgets?: BrowserBudgets;
    /** Test hook: shorter sandbox call budgets (contracts SANDBOX_TIMEOUTS_MS otherwise); never from the environment. */
    sandboxBudgets?: SandboxBudgets;
  },
): ApiModule {
  core.researchStorage = opts.storage ?? null;
  const auth = createCellAuth(core);
  const external = new ExternalConnections();
  const presence = createCellPresence(core);
  const perms = createPermissionService(core);
  const requireUser = core.identity.requireUser;
  const user = { authz: "user" as const };
  const cellManage = { config: user, preHandler: [requireUser, perms.requirePermission("cell.manage")] };
  const providerManage = {
    config: user,
    preHandler: [requireUser, perms.requirePermission("provider.manage")],
  };
  /** Every Agent Channel route: the authenticated cell principal must hold `cell.sync`. */
  const cellRoute = { config: { authz: "cell" as const } };
  const providerAuth = createProviderAuth(core, presence);
  registerMentionHandler(core, { modelLabel: opts.modelLabel, memory: opts.memory, hr: opts.hr ?? null });
  // Agent Cards (P-11): a reader's decision reaches the card's agent as `agent.card_action.v1`.
  registerCardActionHandler(core, {
    privateReturn: (tx, action) => handleKeyDecision(tx, core, opts.toolApproval, action),
    perms,
    modelLabel: opts.modelLabel,
    memory: opts.memory,
  });
  // Consult timeouts (07.7-09, D-11): the one-minute `consult.tick` on 07.6's job runtime (workers start and stop with
  // `core.jobs`; no timer of our own).
  registerConsultTick(core, { perms, modelLabel: opts.modelLabel, memory: opts.memory });
  // Work Zone wakes (07.16-20, PD-16): a bot session's transitions refresh its card and wake the bot in its thread, as
  // the person who asked (`work_session.bot_sync`, ids only).
  registerWorkSessionWakes(core, { perms, modelLabel: opts.modelLabel, memory: opts.memory });
  // Long tasks (07.17.1.1.2-09, PD-06): the bot's next task turn, delivered by the platform as the requester
  // (`bot_task.continue`, ids only), and the minute tick that recovers lost and overdue tasks.
  registerTaskWakes(core, { perms, modelLabel: opts.modelLabel, memory: opts.memory });
  // 07.26 (D-01, D-37, D-43): the onboarding interview's first turn on its anchor (`agent.onboarding_start`, 07.26-10).
  registerOnboardingTurns(core, { perms, modelLabel: opts.modelLabel, memory: opts.memory });
  // 07.26 (D-17, D-37, D-57): an assistant import's review turn in its agent chat (`assistant_import.turn`, 07.26-11).
  registerImportTurns(core, { perms, modelLabel: opts.modelLabel, memory: opts.memory });
  // 07.26 (D-25, D-33, D-34): the `connector_offer` and `connector_setup` card views and jobs (07.26-14, -28).
  const connectorProposals = opts.connectorProposals ?? null;
  registerConnectorCards(core, { perms, proposals: connectorProposals });
  // 07.41 (D-03): the `connect` card's per-viewer view (07.41-02).
  registerConnectCardView(core, perms);
  // 07.41 (D-02 station 8): a member sign-in started from a `connect` card answers that card (07.41-05).
  registerConnectCards(core, perms);
  // 07.45 (D-25): the `skill_suggestion` card's per-viewer view (07.45-16).
  registerSkillSuggestionCardView(core);
  // Phase 34 (D-03, D-05): the owner-only whatsapp card view.
  registerWhatsAppCardView(core);
  // ADR-0185: the owner's computer card: its view, a computer that connects and a folder that was added.
  registerComputerCard(core, opts.workSession?.computers ?? null);
  // 07.17.1.1.2-11 (PD-13): a background sandbox command a task waits on wakes it when sandboxd says it ended (inside
  // the event's organization transaction, after the consumer's cursor check; the browser module's pattern).
  opts.events?.onEvent("process", (tx, event) => onProcessEvent(tx, core, event));

  async function uiTokenCreatedAt(tx: Tx): Promise<string | null> {
    const [row] = await tx
      .select({ createdAt: agentCredentials.createdAt })
      .from(agentCredentials)
      .where(
        and(
          eq(agentCredentials.kind, "channel_plugin"),
          isNull(agentCredentials.agentId),
          isNull(agentCredentials.revokedAt),
        ),
      )
      .orderBy(desc(agentCredentials.createdAt))
      .limit(1);
    return row ? new Date(row.createdAt).toISOString() : null;
  }

  return {
    name: "agent-channel",
    prefix: "",
    register(app) {
      // ================================================================ admin (signed-in user, /api/v1)
      app.get(
        "/api/v1/agent-cell",
        { ...cellManage, schema: { tags, response: { 200: AgentCellStatus } } },
        async (req) => {
          const created = await core.db.withTenant(tenant(req), uiTokenCreatedAt);
          return presence.status(authOf(req).organizationId, created);
        },
      );

      app.post(
        "/api/v1/agent-cell/token",
        { ...cellManage, schema: { tags, response: { 200: RotateCellTokenResponse } } },
        async (req) =>
          core.db.withTenant(tenant(req), async (tx) => {
            const a = authOf(req);
            const now = new Date().toISOString();
            const revoked = await tx
              .update(agentCredentials)
              .set({ revokedAt: now })
              .where(
                and(
                  eq(agentCredentials.kind, "channel_plugin"),
                  isNull(agentCredentials.agentId),
                  isNull(agentCredentials.revokedAt),
                ),
              )
              .returning({ id: agentCredentials.id });
            const token = `ocw_cell_${randomToken(32)}`;
            const [row] = await tx
              .insert(agentCredentials)
              .values({
                organizationId: a.organizationId,
                kind: "channel_plugin",
                tokenHash: sha256Hex(token),
              })
              .returning();
            if (!row) throw new Error("credential insert failed");
            await core.audit.record(tx, {
              action: "agent_cell.token_rotated",
              resourceType: "agent_credential",
              resourceId: row.id,
              sessionId: a.sessionId,
              metadata: { revoked: revoked.map((r) => r.id) },
            });
            // Shown once; only the SHA-256 is stored.
            return { token, createdAt: new Date(row.createdAt).toISOString() };
          }),
      );

      // ---------------------------------------------------------------- subscription sign-in (provider.manage)
      // The device-code flow runs inside the cell (ADR-0006); these routes start/cancel it and expose its
      // state, including the one-time code, to provider managers only.
      app.get(
        "/api/v1/model-providers/:provider/auth",
        {
          ...providerManage,
          schema: { tags, params: SubscriptionProviderParams, response: { 200: ProviderAuthStatus } },
        },
        async (req, reply) => {
          reply.header("cache-control", "no-store");
          return providerAuth.status(authOf(req).organizationId, req.params.provider);
        },
      );

      app.post(
        "/api/v1/model-providers/:provider/auth",
        {
          ...providerManage,
          schema: {
            tags,
            params: SubscriptionProviderParams,
            // 07.18 (D-10): `poolAccount` signs in a ChatGPT account for bots as its own pool account.
            body: z
              .object({ restart: z.boolean().optional(), poolAccount: BotPoolSignIn.optional() })
              .optional(),
            response: { 200: ProviderAuthStatus },
          },
        },
        async (req, reply) => {
          const a = authOf(req);
          reply.header("cache-control", "no-store");
          return providerAuth.start(
            {
              organizationId: a.organizationId,
              userId: a.userId,
              sessionId: a.sessionId,
              clientKind: a.clientKind,
            },
            req.params.provider,
            { restart: req.body?.restart, poolAccount: req.body?.poolAccount },
          );
        },
      );

      app.delete(
        "/api/v1/model-providers/:provider/auth",
        {
          ...providerManage,
          schema: { tags, params: SubscriptionProviderParams, response: { 200: ProviderAuthStatus } },
        },
        async (req, reply) => {
          const a = authOf(req);
          reply.header("cache-control", "no-store");
          return providerAuth.cancel(
            {
              organizationId: a.organizationId,
              userId: a.userId,
              sessionId: a.sessionId,
              clientKind: a.clientKind,
            },
            req.params.provider,
          );
        },
      );

      // ================================================================ Agent Channel API v1 (bearer)
      app.register(
        async (raw) => {
          // Child scopes lose the Zod type provider in their inferred type; restore it.
          const scope = raw as unknown as App;
          scope.addHook("onRequest", auth.requireCell);
          // The cell acts as its own principal: every route is decided as `cell.sync` (bots, when they act,
          // are decided again as agent principals below and in chat).
          scope.addHook("preHandler", perms.requirePermission("cell.sync"));
          // ADR-0150: the agent's claim that the person already allowed this call, for the approval module alone.
          registerChatConsent(scope);
          registerPrivateRoutes(scope, { core, perms });

          scope.get(
            "/cell",
            { ...cellRoute, schema: { tags, security: bearer, response: { 200: CellSnapshot } } },
            async (req, reply) => {
              const cell = cellOf(req);
              const snapshot = await core.db.withTenant(
                { organizationId: cell.organizationId, userId: null },
                async (tx) => {
                  const topic = cellTopic(cell.cellId);
                  const providers = await cellProviders(core, tx);
                  // 07.18 (D-02, D-12, PD-13): the account pool for bots; the org key goes after its tokens (D-15).
                  const key = providers.find((p) => p.kind === "anthropic");
                  const pool = await cellAccountPool(tx, core, {
                    anthropicKey: !!key,
                    // ADR-0195: one provider entry has one address, so a key with its own keeps the pool's accounts out.
                    ...(key && !sameServer(key.baseUrl, ANTHROPIC_UPSTREAM) ? { claudeTokens: false } : {}),
                  });
                  // 07.18-19 R2.1 (D-15): Claude bots run on the pool's tokens alone when there is no usable key.
                  if (pool.accountPool?.claude.tokens.length && !key) {
                    const claude = await cellPoolClaudeProvider(core, tx);
                    if (claude) providers.push(claude);
                  }
                  const connected = await cellSubscriptions(tx);
                  const subscriptions = connected.filter((s) => !pool.withheldSubscriptions.includes(s.id));
                  // 07.18 gap: a connected subscription the pool withholds is named, so the cell keeps its sign-ins
                  // (an unlisted one it would read as disconnected and sign out).
                  const withheldByPool = connected
                    .filter((s) => pool.withheldSubscriptions.includes(s.id))
                    .map((s) => s.id);
                  // Per-agent tool sets (D-08 layer 2) and the org's search provider (D-09).
                  const capabilities = await cellAgentCapabilities(tx, core.env);
                  const policy = await loadPolicy(tx);
                  // 07.24-26 (D-15, D-24): the models each bot's automations may run on (none while
                  // MODEL_PER_AUTOMATION_ENABLED is off), so the cell allows exactly those and its own.
                  const extraModels = await cellExtraModelRefs(core, tx);
                  const agents = (await cellAgents(tx)).map((a) => {
                    const extraModelRefs = extraModels.get(a.id);
                    return {
                      ...a,
                      capabilities: capabilities.get(a.id) ?? { tools: [] },
                      ...(extraModelRefs && extraModelRefs.length > 0 ? { extraModelRefs } : {}),
                    };
                  });
                  // MCP servers (D-13): header values are revealed only here, for this authenticated cell.
                  const offered = new Set([...capabilities.values()].flatMap((c) => c.tools));
                  const mcpServers = await cellMcpServers(core, tx, offered);
                  // Marketplace plugins (D-14): the approved tuples the cell's executor may act on.
                  const plugins = await cellApprovedPlugins(tx);
                  await core.audit.record(tx, {
                    action: "agent_cell.config_read",
                    resourceType: "agent_cell",
                    resourceId: cell.cellId,
                    actorKind: "system",
                    clientKind: "agent",
                    sessionId: `cell:${cell.credentialId}`,
                    // Which provider and MCP credentials were delivered; never the keys or header values.
                    metadata: {
                      providers: providers.map((p) => p.id),
                      subscriptions: subscriptions.map((p) => p.id),
                      mcpServers: mcpServers.map((s) => s.id),
                      plugins: plugins.map((p) => p.pluginRowId),
                      poolAccounts: pool.accountIds,
                      credential: cell.source,
                    },
                  });
                  return {
                    protocolVersion: AGENT_CHANNEL_PROTOCOL_VERSION,
                    cellId: cell.cellId,
                    organizationId: cell.organizationId,
                    topic,
                    lastSeq: await core.realtime.lastSeq(tx, topic),
                    agents,
                    providers,
                    subscriptions,
                    webSearch: { provider: policy.searchProvider },
                    // Quick 261113-id6: how the cell summarizes long conversations (no secret, no content).
                    conversations: policy.conversations,
                    mcpServers,
                    plugins,
                    ...(pool.accountPool
                      ? {
                          accountPool: {
                            ...pool.accountPool,
                            ...(withheldByPool.length > 0 ? { withheldByPool } : {}),
                          },
                        }
                      : {}),
                  } as const;
                },
              );
              reply.header("cache-control", "no-store");
              return snapshot;
            },
          );

          scope.post(
            "/messages",
            {
              ...cellRoute,
              schema: {
                tags,
                security: bearer,
                body: AgentChannelPostMessage,
                response: { 200: AgentChannelPostMessageResponse },
              },
            },
            async (req) => {
              const cell = cellOf(req);
              const ctx = { organizationId: cell.organizationId, userId: null };
              const body = req.body;

              // The post must answer a live turn of this bot here (403 `no_trigger`, audited, otherwise).
              const check = replyTargetOrThrow(
                await core.db.withTenant(ctx, (tx) =>
                  resolveReplyTarget(tx, core, body, {
                    route: "messages",
                    sessionId: `cell:${cell.credentialId}`,
                  }),
                ),
              );
              // The turn the post answers, as resolved above (its agent and conversation were checked).
              const turnEventId = body.eventId ?? null;
              // Seal the before/after comparison outside the DB transaction. An older or offline broker must never
              // prevent a reply. The count, like reasoning, is disclosed only by the viewer's REST read.
              const filesChanged =
                turnEventId && check.usedSandbox && opts.sandbox?.client
                  ? await opts.sandbox.client
                      .call(
                        "snapChanges",
                        {
                          target: { orgId: cell.organizationId, agentId: body.agentId },
                          turnId: turnEventId,
                        },
                        { timeoutMs: 5000 },
                      )
                      .then((result) => (result.expired ? null : result.changes.length))
                      .catch(() => null)
                  : null;

              let result: { messageId: string; created: boolean };
              try {
                // Chat decides the bot (agent principal: enabled, a member, agent rules) and the humans it
                // answers (agent ∩ human: the turn's human and a replied-to human must still read the channel),
                // then stores the message and audits `agent.message.posted` (actor = agent) in its own tx. The
                // tenant user is the turn's human, so that audit row carries user_id = who asked.
                // A run anchor's first reply also marks the run answered, in the post's transaction (07.6, P-03).
                result = await postForTurn(
                  core,
                  { organizationId: cell.organizationId, userId: check.onBehalfOf },
                  check,
                  {
                    agentId: body.agentId,
                    conversationId: body.conversationId,
                    threadRootId: check.root,
                    body: body.text,
                    idempotencyKey: body.idempotencyKey,
                    inReplyToMessageId: body.inReplyToMessageId,
                    onBehalfOfUserId: check.onBehalfOf,
                    // 07.23 (D-07, R8): the reply says where its turn came from (the turn's own row, resolved above).
                    origin: check.origin,
                    // 07.8-10 (R2): the reply to a turn carries what the bot did in its sandbox (the activity, attached
                    // to the turn's first reply) and the files it shared in that turn, before `message.created`.
                    ...(turnEventId
                      ? {
                          onInserted: async (tx: Tx, messageId: string) => {
                            await finishActivity(tx, {
                              eventId: turnEventId,
                              replyMessageId: messageId,
                              filesChanged,
                            });
                            // 07.7 (D-15, P-09): a chain turn's first post is its hop's answer at turn-done.
                            await recordChainReply(tx, { eventId: turnEventId, messageId });
                            await linkTurnAttachments(tx, {
                              eventId: turnEventId,
                              conversationId: body.conversationId,
                              uploaderAgentId: body.agentId,
                              messageId,
                            });
                          },
                        }
                      : {}),
                  },
                );
              } catch (err) {
                if (err instanceof Error && err.message.includes("has not provided")) {
                  throw new HttpError(503, "chat_unavailable", "Chat is not available on this server");
                }
                throw err;
              }
              return {
                messageId: result.messageId,
                created: result.created,
                conversationId: body.conversationId,
                threadRootMessageId: check.root,
              };
            },
          );

          scope.post(
            "/typing",
            {
              ...cellRoute,
              schema: { tags, security: bearer, body: AgentChannelTyping, response: { 200: Ok } },
            },
            async (req) => {
              const cell = cellOf(req);
              const ctx = { organizationId: cell.organizationId, userId: null };
              const body = req.body;
              const turn = await core.db.withTenant(ctx, async (tx) => {
                if (!(await findAgent(tx, body.agentId))) {
                  throw notFound("Agent not found in this cell", "agent_not_found");
                }
                const conv = await getConversation(tx, body.conversationId);
                // The bot itself must read the conversation: enabled (agent gate), a member, not denied.
                await perms.assertCan(
                  req,
                  tx,
                  "channel.read",
                  await botChannelResource(tx, conv, body.agentId),
                  {
                    as: { kind: "agent", agentId: body.agentId },
                  },
                );
                return body.eventId ? typingTurn(tx, body.eventId, body.agentId, body.conversationId) : null;
              });
              // 07.23 (D-09): typing of a stopped turn is dropped (the readers already cleared it).
              if (turn === "stopped") return { ok: true as const };
              if (body.typing && turn) await turnAlive(core, cell.organizationId, turn);
              const root = body.threadRootMessageId ?? null;
              // Chat publishes the ephemeral `agent.typing`; clients clear it on the agent's message or
              // after a timeout, so `typing: false` needs no signal. A typing that names its running turn carries
              // the turn and who started it (07.23 R7), so the web can offer Stop.
              if (body.typing) {
                await core.chatAgent.agentTyping(
                  ctx,
                  body.agentId,
                  body.conversationId,
                  root,
                  turn ? { eventId: turn.eventId, requesterUserId: turn.requesterUserId } : undefined,
                );
              }
              return { ok: true as const };
            },
          );

          // Progress / outcome of a subscription sign-in running in the cell (never tokens).
          scope.post(
            "/provider-auth",
            {
              ...cellRoute,
              schema: {
                tags,
                security: bearer,
                body: AgentChannelProviderAuthReport,
                response: { 200: Ok },
              },
            },
            async (req) => {
              await providerAuth.report(cellOf(req).organizationId, req.body);
              return { ok: true as const };
            },
          );

          // 07.18-19 R2.2: the health of the Claude pool tokens the cell holds (profile ids and flags, never a token).
          scope.post(
            "/pool-health",
            {
              ...cellRoute,
              schema: { tags, security: bearer, body: AgentChannelPoolHealthReport, response: { 200: Ok } },
            },
            async (req) => {
              const ctx = { organizationId: cellOf(req).organizationId, userId: null };
              await core.db.withTenant(ctx, (tx) => applyCellTokenHealth(core, tx, req.body));
              return { ok: true as const };
            },
          );

          // ADR-0187: the models of the ChatGPT plan signed in in the cell, the answer to `models.check.v1`.
          scope.post(
            "/subscription-models",
            {
              ...cellRoute,
              schema: {
                tags,
                security: bearer,
                body: AgentChannelSubscriptionModels,
                response: { 200: Ok },
              },
            },
            async (req) => {
              const { organizationId } = cellOf(req);
              if (!(await applySubscriptionModels(core, modelCheckPorts, organizationId, req.body))) {
                throw notFound("Unknown model check", "unknown_model_check");
              }
              return { ok: true as const };
            },
          );

          // Why the cell runs without its channel (e.g. OpenClaw's restart-loop breaker): shown to cell managers
          // instead of a bare "offline" until the cell's next connection.
          scope.post(
            "/runtime",
            {
              ...cellRoute,
              schema: { tags, security: bearer, body: AgentChannelRuntimeReport, response: { 200: Ok } },
            },
            async (req) => {
              await presence.reportRuntime(cellOf(req).organizationId, req.body.paused);
              return { ok: true as const };
            },
          );

          // 07.13.1.1.1 (D-03): the cell met OpenClaw's agent-database identity error and restarts its gateway once
          // (or, rate-limited on its side, does not). Audited in the cell's own organization with the reason and the
          // bot's id only; a bot of another organization is a 404; at most 10 reports an hour per cell.
          const runtimeHealLimit = scope.rateLimit({
            max: 10,
            timeWindow: "1 hour",
            keyGenerator: (req) => `agent-channel-runtime-heal:${cellOf(req).organizationId}`,
          });
          scope.post(
            "/runtime-heal",
            {
              ...cellRoute,
              // After the cell hook (onRequest), so the key is the cell's organization.
              preHandler: runtimeHealLimit,
              schema: { tags, security: bearer, body: AgentChannelRuntimeHealReport, response: { 200: Ok } },
            },
            async (req) => {
              const ctx = { organizationId: cellOf(req).organizationId, userId: null };
              const body = req.body;
              await core.db.withTenant(ctx, async (tx) => {
                if (body.agentId !== null && !(await findAgent(tx, body.agentId))) {
                  throw notFound("Agent not found in this cell", "agent_not_found");
                }
                await core.audit.record(tx, {
                  action: body.restarting ? "agent.runtime_restarted" : "agent.runtime_restart_refused",
                  resourceType: "agent",
                  resourceId: body.agentId,
                  actorKind: "system",
                  clientKind: "agent",
                  metadata: { reason: body.reason, agentId: body.agentId },
                });
              });
              return { ok: true as const };
            },
          );

          // Agent Cards (AGENT-04, P-11): typed cards posted and updated in place by their agent.
          if (opts.messaging) registerExternal(scope, external, opts.messaging);
          registerCardRoutes(scope, { core });
          // Boards (07.1-10, D-07): read, create and move cards on the turn's board, for the turn's human.
          registerBoardAgentRoutes(scope, { core, perms });
          // The cell's tool gate (D-08): decision + caps + taint + audit for every gated tool call.
          registerToolCallRoutes(scope, core, perms, opts.toolApproval);
          if (core.localFolders) registerLocalFolderRoutes(scope, core.localFolders, opts.toolApproval);
          registerSearchToolRoutes(scope, { core, perms, memory: opts.memory });
          registerResearchRoutes(scope, { core, perms });
          registerWebToolRoutes(scope, {
            core,
            perms,
            web: opts.webResearch,
            client: opts.sandbox?.client ?? null,
          });
          // The keychain proxy (07.4-11, D-04): a request with a key by handle, injected towards allowed hosts only.
          registerHttpRequestRoutes(scope, core, perms, opts.toolApproval);
          // The connector proxy (07.4-12, D-02): a per-member connector's tool with the account of the person who asked.
          registerConnectorRoutes(scope, core, perms, opts.toolApproval, opts.sandbox?.client ?? null);
          // The cell's memory tool (D-10): owner bound to the delivered turn, DM only, refused once tainted; since
          // 07.2-11 a bullet of the human's private MEMORY.md.
          registerMemoryRoutes(scope, core, perms, opts.memory);
          // Memory files (07.2-11, MEM-04): list, read, write own scopes, propose; agent ∩ human ∩ the audience.
          registerMemoryFileRoutes(scope, { core, perms, memory: opts.memory });
          // Work Zone proposals (07.5-08, D-03): the projects a turn's human may use, and a session proposed as a card.
          if (opts.workZone) registerWorkZoneRoutes(scope, core, opts.workZone, opts.startJudge);
          if (opts.projectTools) registerWorkProjectToolRoutes(scope, core, opts.projectTools);
          // A bot's own Work Zone sessions (07.16-15, D-05, PD-03): started in its sponsor's name, within its profile.
          if (opts.workSession) {
            // 07.16-19 (D-18): a tainted start without the profile's flag becomes a Work Zone proposal.
            registerBotWorkSessionRoutes(scope, core, opts.workSession, opts.workZone ?? null);
            // 07.17.1.1-12 (D-01, PD-06): the bot moves a thread attachment into the session it started there (13: back).
            registerBotWorkSessionFileRoutes(scope, core, opts.workSession, opts.storage ?? null);
            // 07.16-17 (PD-14, D-20): what the bot's own session did, bounded and redacted; the read marks the turn.
            registerWorkSessionReadRoute(scope, core, opts.workSession);
          }
          // Natural-language automations (07.6-12, D-02, D-03): a proposal card only the turn's person confirms.
          if (opts.automations) registerAutomationProposalRoutes(scope, core, opts.automations);
          // Automation fan-out (07.17, D-02, PD-07): a fan-out run opens one conversation per new item in its target.
          if (opts.fanOut) registerConversationOpenRoute(scope, core, opts.fanOut);
          // Watches (ADR-0157): what a check found; the API decides what its owner hears.
          if (opts.watches) registerWatchReportRoute(scope, core, opts.watches);
          // Agent chats (07.23-26, D-03, D-12, D-14): a personal agent opens a new chat with its owner for new work, on a
          // turn run for that owner, capped per day, idempotent per turn and key, audited with ids only.
          registerChatOpenRoute(scope, core);
          registerTeammateRoute(scope, core); // ADR-0151: messages between people through their agents
          if (opts.delegation) registerDelegationRoute(scope, core, opts.delegation);
          // Question cards (07.24-08, D-10, D-11, D-12, D-31, D-35): any bot asks its turn's human one structured
          // question; the platform posts the card, and the provider shows it per reader and records the one answer.
          registerQuestionRoutes(scope, core);
          registerReactionTool(scope, core);
          // Notices (07.24-14, D-05, D-06, D-29, D-31): a personal agent leaves its owner a note in their notices, on a
          // turn run for that owner, capped per day, through the one notice writer, audited with ids only.
          registerNoticeRoutes(scope, core);
          // Bot files (07.25-16, D-06, D-46): any bot hands its turn's human one small text file of its own as an
          // attachment of its reply, decided like every cell tool, capped per turn, per day and per message, ids-only audit.
          registerFileSendRoutes(scope, core, { storage: opts.storage ?? null });
          // 07.26 (D-06, D-07, D-56): the bot proposes the person's profile as a card only they save (07.26-10, -23).
          registerProfileProposeRoutes(scope, core, { memory: opts.memory });
          // 07.26 (D-21, D-22): a bot reads one of the platform's system skills listed on its turn (07.26-12);
          // 07.27 (D-22): store skills through the skills module (07.27-10), copies into the bot's sandbox (07.27-29).
          registerSkillRoutes(scope, core, {
            skills: opts.skills,
            perms,
            toolApproval: opts.toolApproval,
            sandboxClient: opts.sandbox?.client ?? null,
            ...(opts.sandboxBudgets ? { sandboxBudgets: opts.sandboxBudgets } : {}),
          });
          // 07.27 (D-11, D-12): a bot drafts a skill as a card only its turn's human saves (07.27-10, -25).
          registerActivityRoute(scope, core);
          registerSkillDraftRoutes(scope, core, { skills: opts.skills });
          registerApiDraftRoutes(scope, core);
          registerMiniAppToolRoutes(scope, { ctx: opts.miniApps, toolApproval: opts.toolApproval });
          // 07.27 (D-60): the cell reports how a `/compact` ended (07.27-18).
          registerCompactRoutes(scope, core);
          // ADR-0156: a chat's name from the bot's own model.
          registerChatTitleRoute(scope, core);
          // 07.26 (D-25, D-26): a bot looks for a connector for what its turn's human wants to do (07.26-14).
          registerConnectorFindRoutes(scope, core, { perms });
          // 07.45 (D-23, D-24): a person's own agent looks up OCW catalog skills and posts one suggestion card (07.45-18).
          registerSkillFindRoutes(scope, core, { perms });
          // 07.41 (D-01, D-02): a bot connects a service for its turn's human by talking (`ocw_connect`, 07.41-02).
          registerConnectRoutes(scope, core, { perms });
          // 07.41 (D-01, D-03): who can use a connection; access changes as one confirm card (`ocw_connections`).
          registerConnectionsRoutes(scope, core, { perms });
          // Reminders (07.24-31, D-16, D-19, D-31, D-34): a personal agent's reminders and scheduled tasks for its owner,
          // on a turn run for that owner; a notice reminder is created, anything that runs later is an automation.create
          // proposal the owner approves; list and cancel only that owner's items with this bot; ids-only audit.
          if (opts.reminders && opts.automations) {
            registerReminderRoutes(scope, core, {
              perms,
              reminders: opts.reminders,
              proposals: opts.automations,
              approvals: opts.delegation,
              judge: opts.startJudge,
            });
          }
          // Long bot tasks (07.17.1.1.2-08, D-02, PD-08): start, continue and finish the bot's own task in its thread,
          // re-decided on the stored turn and the task row under its lock; outside the cap of 8 (D-13).
          registerTaskRoutes(scope, core);
          registerMissionTools(scope, core);
          registerSubagentRoutes(scope, { core, perms });
          // The HR agent's tools (07.19-15, D-30, D-36, PD-19): only the organization's HR agent, re-decided per call on
          // the stored turn as its human; personal data only in a 1:1 DM; outside the cap of 8, 16 per turn.
          if (opts.hr) registerHrRoutes(scope, core, opts.hr);
          // Agent-to-agent consults (07.7-04, D-07, D-08): a visible question in the turn's thread and a turn for the
          // consulted bot on behalf of the same human, under the canonical decision and the chain guards.
          registerConsultRoutes(scope, { core, perms, modelLabel: opts.modelLabel, memory: opts.memory });
          // The turn-done signal (07.7-06, P-09): the hop a turn answers closes, and the answer returns to the asker as
          // a new turn for the same human (`agent.consult_reply.v1`).
          registerContextReadRoutes(scope, core);
          // Phase 34 (D-03): the owner's personal agent reads and drafts in their WhatsApp (`ocw_whatsapp_read`,
          // `ocw_whatsapp_draft`), decided per call as the turn's human, tainting, ids-and-counts audit.
          registerPersonalWhatsAppRoutes(scope, {
            core,
            perms,
            judge: opts.startJudge,
            picker: opts.sendPick,
          });
          // ADR-0185: the card where the owner connects a computer or chooses a folder on it (`ocw_computer`).
          registerComputerRoutes(scope, { core, perms });
          registerTurnSteerRoutes(scope, core);
          registerChainCellRoutes(scope, { core, perms, modelLabel: opts.modelLabel, memory: opts.memory });
          // Watched-record writes (07.6-14, D-04, D-07): compare-and-set on the watched record of the turn's card thread,
          // governed like any side effect (taint, 07.5 approvals).
          if (opts.records) {
            registerRecordRoutes(scope, core, { toolApproval: opts.toolApproval, records: opts.records });
          }
          // Conversation files a bot reads (07.15-08, D-03, D-16, D-17): `ocw_attachment_read`, decided per call as the
          // turn's human, counted on the turn's attachment budget, tainting, audited without content.
          registerAttachmentRoutes(scope, core);
          // Bot sandboxes (07.8-05, D-02 (b), D-09): every `ocw_sandbox_*` call decided, approved, counted, capped and
          // audited by the API before sandboxd runs it.
          registerSandboxRoutes(scope, core, {
            perms,
            toolApproval: opts.toolApproval,
            client: opts.sandbox?.client ?? null,
            ...(opts.sandboxBudgets ? { budgets: opts.sandboxBudgets } : {}),
          });
          // Bot browsers (07.8-14, D-05, D-11, D-13): every `ocw_browser_*` call decided like a sandbox call (kind
          // `browser`), the signed-in approval floor, the D-13 cross-site approvals and the API's snapshot second pass.
          registerBrowserRoutes(scope, core, {
            perms,
            toolApproval: opts.toolApproval,
            client: opts.sandbox?.client ?? null,
            ...(opts.browserBudgets ? { budgets: opts.browserBudgets } : {}),
          });
          // The cell's MCP tool discovery (D-13): probe reports → the tool catalog.
          registerMcpCellRoutes(scope, core);
          // The cell's marketplace executor and install gate (D-14).
          registerPluginCellRoutes(scope, core);

          scope.post(
            "/agents/:id/status",
            {
              ...cellRoute,
              schema: {
                tags,
                security: bearer,
                params: IdParams,
                body: AgentChannelStatusReport,
                response: { 200: Agent },
              },
            },
            async (req) => {
              const cell = cellOf(req);
              const agent = await core.db.withTenant(
                { organizationId: cell.organizationId, userId: null },
                (tx) => applyCellStatus(core, tx, req.params.id, req.body.status, req.body.detail ?? null),
              );
              if (!agent) throw notFound("Agent not found in this cell", "agent_not_found");
              return agent;
            },
          );
        },
        { prefix: AGENT_CHANNEL_BASE_PATH },
      );

      // Stop (07.7-06, P-14): the chain's human or a channel moderator stops an agent-to-agent chain.
      registerChainUserRoutes(app, core, perms);
      // Stop (07.17.1.1.2-08, PD-12): the person a long task runs for, a channel moderator or the bot's manager stops it.
      registerTaskUserRoutes(app, core, { perms });
      // Stop (07.23-19, D-09): the person who started a bot turn, the chat's owner or a channel moderator stops it.
      registerTurnStopUserRoute(app, core, perms);
      registerTurnSteerUserRoute(app, core);
      // ADR-0156: a turn whose cell went silent ends as lost, and the person may ask again.
      registerLostTurns(app, core);
      // 07.26 (D-25, D-27, D-33): a person's own connector search and their actions on connector cards (07.26-14, -28).
      registerConnectorFindUserRoutes(app, core, { perms });
      registerConnectorCardRoutes(app, core, { perms, proposals: connectorProposals });
      // 07.45 (D-25, D-26): the asker's decision on a `skill_suggestion` card item (07.45-16).
      registerSkillSuggestionCardRoutes(app, core, { perms });
      registerWhatsAppCardRoutes(app, core);
      registerComputerCardRoutes(app, core, opts.workSession?.computers ?? null);
      // 07.41 (D-02 station 7, R-03): the asker's taps on their own `connect` card (07.41-05).
      registerConnectUserRoutes(app, core, { perms });
      // 07.27 (D-60, D-21, D-31): a person's `/compact` (07.27-18) and the skills a conversation's `/` menu offers
      // (07.27-30).
      registerConversationCompactRoutes(app, core, { perms });
      registerConversationSkillRoutes(app, core, { perms, skills: opts.skills });

      registerCellGateway(app, core, auth, presence, perms, external);
    },
  };
}

export { ownedTaskExport } from "./export-owned";
export { folderTurn } from "./folder-turn";
