import {
  AgentChannelApprovalAnswer,
  AgentChannelApprovalAnswerResponse,
  AgentChannelApps,
  AgentChannelAutomationManage,
  AgentChannelAutomationManageResponse,
  AgentChannelPulse,
  AgentChannelPulseResponse,
  AgentChannelReminderCancel,
  AgentChannelReminderCancelResponse,
  AgentChannelReminderCreate,
  AgentChannelReminderCreateResponse,
  AgentChannelReminderList,
  AgentChannelReminderListResponse,
  AgentChannelSettings,
  AgentChannelSettingsResponse,
  AgentChannelWorkStatus,
  AgentChannelWorkStatusResponse,
  AgentChannelWorkZoneControl,
  AgentChannelWorkZoneControlResponse,
  AgentChannelWorkZoneSessions,
  AgentChannelWorkZoneSessionsResponse,
  APP_LIMITS,
  APP_TOOL_FLAGS,
  APP_TOOL_LIMITS,
  APP_TOOL_NAMES,
  APPROVAL_ANSWER_FLAGS,
  APPROVAL_ANSWER_SENTENCES,
  AppToolReply,
  AUTOMATION_MANAGE_FLAGS,
  BUILTIN_TOOLS,
  changesOnlyWatch,
  Id,
  PULSE_OWN_FLAGS,
  PULSE_OWN_SENTENCES,
  REMINDER_CANCEL_FLAGS,
  REMINDER_CAP_PER_BOT,
  REMINDER_CREATE_FLAGS,
  REMINDER_LIST_FLAGS,
  REMINDER_TOOL_SENTENCES,
  type ReminderListItem,
  type ReminderRefusal,
  SETTINGS_FLAGS,
  type TurnToolFlags,
  WORK_STATUS_FLAGS,
  WORK_ZONE_CONTROL_FLAGS,
  WORK_ZONE_SESSIONS_FLAGS,
} from "@ocw/contracts";
import { agents, agentToolCalls, agentTurns, automations, type Tx, withSavepoint } from "@ocw/db";
import { and, count, eq, inArray } from "drizzle-orm";
import type { App, Core } from "../../core";
import { HttpError, notFound } from "../../lib/errors";
import type { AgentSettings } from "../agent-settings";
// Types only: the automation module imports this module's index (run delivery), so a value import would be a cycle.
import type { StartJudge } from "../ai-chat";
import type { ApprovalService } from "../approval";
import type { AppTools } from "../apps";
import type {
  AutomationProposals,
  AutomationProposeInput,
  AutomationReminders,
  AutomationScheduled,
  ManageAutomation,
  ProposalRefusal,
} from "../automation";
import type { PermissionService } from "../organization";
import type { ControlTurn, WorkSessionControl } from "../work-session";
import { type CellPrincipal, cellOf } from "./auth";
import { proposeInTurn } from "./automation-proposals";
import {
  type AgentTurnRow,
  auditUnknownTurn,
  cellAuditBase,
  claimToolCall,
  liveTurn,
  markSessionOutputRead,
  taintReturnTurns,
} from "./claim";
import { isOneHumanDm } from "./memory-files";
import { checkStart } from "./start-check";

/**
 * Phase 07.24 (D-16, D-18, D-19, D-23, D-31, D-34; AGS2-05): `POST /agent-channel/v1/reminders`, `/reminders/list` and
 * `/reminders/cancel` (`ocw_reminder_create`, `ocw_reminder_list`, `ocw_reminder_cancel`): a personal agent sets, lists
 * and cancels its owner's reminders and scheduled tasks with it. The bodies name only the turn, the agent and the intent
 * (strict); the person is always the stored turn's human, checked against the agent's own `owner_user_id`.
 *
 * Order (the 07.23 chat-open two-transaction pattern), for all three:
 * - tx0, user-less: the delivered turn of THIS agent in the cell's organization (RLS hides another organization's;
 *   else 404 `unknown_turn`, recorded by `auditUnknownTurn`).
 * - tx1, AS the turn's human: the live turn (stopped or unreadable = 404) → the tool on the turn (`not_in_turn`) → a
 *   personal agent (`not_personal`) → a turn run for its owner (`not_owner_turn`) → an enabled agent (`agent_off`) →
 *   the claim with the tool's flags → the decision of the automation module, as the owner.
 *
 * Create: a `notice` (a reminder that only lands in Notices) is created now through `automation.reminders.create` (the
 * service's rules, the 100-per-person × bot cap under its lock, the schedule's time limits), also after outside content
 * (D-31: a note at a time for one's own owner acts on nothing; the audit says `outsideContent`). An `agent_run` (once,
 * repeating or N days before a board date) is never created here: it is an `automation.create` proposal the owner
 * approves (`proposeInTurn`, the `ocw_automation_propose` path), refused `tainted` after outside content (D-31). For a
 * personal bot a board is only the date source (D-34): the proposal's own rules decide it (`board_not_readable`,
 * `board_date_field_unknown`), this route adds no membership check. The server never parses natural language: `when`
 * is the contracts' local wall time plus an IANA zone, validated by the automation service (D-18).
 *
 * List: the owner's upcoming items with this bot (`automation.scheduled.list`, run-as = owner, agent = this bot), at
 * most `REMINDER_CAP_PER_BOT`; allowed after outside content (it reads the platform's own records). Cancel: one of
 * those items only (anything else, another bot's or person's included, reads `not_found`), ended through
 * `automation.scheduled.cancel` (`automation_ended` when it already ended); side-effecting, so never after outside
 * content.
 *
 * A refusal before the claim is a denied `agent_tool_calls` row (the turn is not counted) and its `bot.tool_call`
 * audit; a refusal after it is audited `agent.reminder.refused`. Every refusal answers 200 `{ ok: false, code, sentence }`
 * with the contracts' fixed sentence. Ids and flags only in every record and log line: never the name, the note, the
 * prompt, the schedule or the zone (T-0724-31-I2).
 */

const tags = ["agent-channel"];
const bearer = [{ cellToken: [] as string[] }];
const CREATE = BUILTIN_TOOLS.reminderCreate;
const LIST = BUILTIN_TOOLS.reminderList;
const CANCEL = BUILTIN_TOOLS.reminderCancel;
const UNKNOWN_TURN = "No delivered turn of this bot has that id";
const UNKNOWN: unique symbol = Symbol("unknown_turn");
/** The actions the owner's Scheduled page lists, so the only ones these tools see (07.24-18). */
const LISTED_ACTIONS = ["agent_turn", "reminder"] as const;

type Refused = { ok: false; code: ReminderRefusal; sentence: string };

const isWatch = async (tx: Tx, automationId: string): Promise<boolean> => {
  const [row] = await tx
    .select({ watch: automations.watch, appReview: automations.appReview })
    .from(automations)
    .where(eq(automations.id, automationId))
    .limit(1);
  return !!(row?.watch ?? row?.appReview);
};

const refusal = (code: ReminderRefusal): Refused => ({
  ok: false,
  code,
  sentence: REMINDER_TOOL_SENTENCES[code],
});

/** What the routes use of the automation module (wired in app.ts). */
export interface ReminderDeps {
  perms: PermissionService;
  reminders: {
    manage: ManageAutomation;
    readWorkStatus: typeof import("../background").readWorkStatus;
    /** ADR-0129: the owner's Work Zone sessions; absent = its two routes are not served. */
    sessions?: WorkSessionControl | null;
    /** ADR-0161: settings by chat; absent = its route is not served. */
    settings?: AgentSettings;
    /** ADR-0173: the owner's mini apps; absent = their route is not served. */
    apps?: AppTools;
    create: AutomationReminders["create"];
    list: AutomationScheduled["list"];
    cancel: AutomationScheduled["cancel"];
  };
  proposals: AutomationProposals;
  /** ADR-0150: absent = `/approvals/answer` is not served. */
  approvals?: Pick<ApprovalService, "answerWaiting" | "prepareAnswer"> | undefined;
  /** ADR-0181: reads whether a yes in words is for exactly the session the card shows. */
  judge?: StartJudge | undefined;
}

/**
 * The service's refusals of a reminder the model reads with a fixed sentence (the contracts' closed set): its schedule,
 * caps and board rules, and what the automation access decides about the bot and the target. Any other error is not a
 * refusal and keeps its HTTP error.
 */
const SERVICE_REFUSALS: Readonly<Record<string, ReminderRefusal>> = {
  reminder_cap: "reminder_cap",
  once_too_soon: "once_too_soon",
  once_too_far: "once_too_far",
  ends_before_first_run: "ends_before_first_run",
  board_not_readable: "board_not_readable",
  board_date_field_unknown: "board_date_field_unknown",
  not_allowed: "not_allowed",
  invalid_cron: "invalid_cron",
  invalid_time_zone: "invalid_cron",
  schedule_too_frequent: "schedule_too_frequent",
  agent_unavailable: "agent_unavailable",
  target_not_postable: "target_refused",
  agent_not_member: "target_refused",
  personal_bot_target: "target_refused",
  reminder_not_allowed: "not_personal",
};

/** Every refusal of an `automation.create` proposal as the reminder tools' closed set (D-19). */
const PROPOSAL_REFUSALS: Readonly<Record<ProposalRefusal, ReminderRefusal>> = {
  not_allowed: "not_allowed",
  target_refused: "target_refused",
  agent_unavailable: "agent_unavailable",
  invalid_cron: "invalid_cron",
  invalid_time_zone: "invalid_cron",
  schedule_too_frequent: "schedule_too_frequent",
  runs_per_day: "schedule_too_frequent",
  automation_cap: "automation_cap",
  routine_exists: "target_refused",
  reminder_not_allowed: "not_personal",
  reminder_cap: "reminder_cap",
  once_too_soon: "once_too_soon",
  once_too_far: "once_too_far",
  ends_before_first_run: "ends_before_first_run",
  board_not_readable: "board_not_readable",
  board_date_field_unknown: "board_date_field_unknown",
  // Phase 34: a reminder never carries a follow-up source, so these never reach the reminder tools.
  follow_up_not_personal: "not_personal",
  follow_up_unavailable: "not_allowed",
  // The reminder tools never carry a watch.
  watch_not_allowed: "not_personal",
  watch_never_runs: "invalid_cron",
  // Nor the review of an app.
  app_review_not_allowed: "not_personal",
  app_review_exists: "not_allowed",
};

const proposalRefusal = (code: string): ReminderRefusal =>
  PROPOSAL_REFUSALS[code as ProposalRefusal] ?? (code === "tainted" ? "tainted" : "not_allowed");

const controlTurn = (t: AgentTurnRow): ControlTurn => ({
  eventId: t.eventId,
  agentId: t.agentId,
  userId: t.userId,
  conversationId: t.conversationId,
  messageId: t.messageId,
});

interface OwnerTurn {
  tx: Tx;
  cell: CellPrincipal;
  turn: AgentTurnRow;
  metadata: Record<string, unknown>;
  /**
   * Claims the call with the tool's flags; null when allowed, else the answer: a stopped turn is gone (404), a turn that
   * read outside content is `tainted` (side-effecting tools only), the per-turn cap or a session read `not_in_turn`.
   * `outsideContent` lets a side-effecting call through on a tainted turn (and the audit says so); `reason` refuses it
   * before the claim (recorded, the turn not counted). `sessionOutputExempt` (ADR-0129) lets it through after a session
   * read.
   */
  claim(p?: {
    outsideContent?: boolean;
    sessionOutputExempt?: boolean;
    /** The route counts these calls itself. */
    ownTurnCap?: boolean;
    reason?: ReminderRefusal;
    /** The id the call is about (ADR-0150: the session it opened). */
    target?: string;
  }): Promise<Refused | typeof UNKNOWN | null>;
  /** A refusal decided after the claim: `agent.reminder.refused` with ids and the code only. */
  refusedAfterClaim(code: ReminderRefusal): Promise<Refused>;
}

export function registerReminderRoutes(scope: App, core: Core, deps: ReminderDeps): void {
  /**
   * The shared prelude of the three routes: the turn (tx0), then as its human the live turn, the offer, a personal
   * agent, the owner's turn and an enabled agent; `act` runs after those with the claim in hand.
   */
  async function inOwnerTurn<R>(
    cell: CellPrincipal,
    body: { eventId: string; agentId: string },
    tool: string,
    flags: TurnToolFlags,
    act: (t: OwnerTurn) => Promise<R | Refused | typeof UNKNOWN>,
  ): Promise<R | Refused> {
    // Ids only: never the name, the note, the prompt or the schedule.
    const metadata: Record<string, unknown> = { eventId: body.eventId };
    const unknownTurn = async (tx: Tx): Promise<typeof UNKNOWN> => {
      await auditUnknownTurn(tx, core, { cell, tool, reason: "unknown_turn", metadata });
      return UNKNOWN;
    };

    // tx0 (no user): the turn of this agent and its human.
    const found = await core.db.withTenant(
      { organizationId: cell.organizationId, userId: null },
      async (tx): Promise<typeof UNKNOWN | { userId: string }> => {
        const [turn] = await tx
          .select({ agentId: agentTurns.agentId, userId: agentTurns.userId })
          .from(agentTurns)
          .where(eq(agentTurns.eventId, body.eventId));
        if (!turn || turn.agentId !== body.agentId) return unknownTurn(tx);
        return { userId: turn.userId };
      },
    );
    if (found === UNKNOWN) throw notFound(UNKNOWN_TURN, "unknown_turn");

    // tx1, as the turn's human (the owner, once checked: every decision below is theirs).
    const out = await core.db.withTenant(
      { organizationId: cell.organizationId, userId: found.userId },
      async (tx): Promise<R | Refused | typeof UNKNOWN> => {
        const turn = await liveTurn(tx, core, body);
        if (!turn) return unknownTurn(tx);
        const claim: OwnerTurn["claim"] = async (p = {}) => {
          const claimed = await claimToolCall(tx, core, {
            cell,
            turn,
            tool,
            flags,
            web: false,
            sourceKind: "builtin",
            sourceId: null,
            target: p.target ?? null,
            reason: p.reason ?? null,
            metadata,
            ...(p.outsideContent ? { outsideContent: true } : {}),
            ...(p.sessionOutputExempt ? { sessionOutputExempt: true } : {}),
            ...(p.ownTurnCap ? { ownTurnCap: true } : {}),
          });
          if (claimed.allowed) return null;
          if (p.reason) return refusal(p.reason);
          // Stopped after `liveTurn` read it (plan 19): the turn is gone for every route.
          if (claimed.reason === "turn_stopped") return UNKNOWN;
          if (claimed.reason === "tainted") return refusal("tainted");
          // The per-turn cap or a Work Zone session read: the tool is not for this turn any more.
          return refusal("not_in_turn");
        };
        const refuse = async (code: ReminderRefusal) => (await claim({ reason: code })) ?? refusal(code);
        if (!turn.tools.includes(tool)) return refuse("not_in_turn");
        const [agent] = await tx
          .select({
            scope: agents.scope,
            ownerUserId: agents.ownerUserId,
            status: agents.status,
            deletedAt: agents.deletedAt,
          })
          .from(agents)
          .where(eq(agents.id, turn.agentId))
          .limit(1);
        if (!agent || agent.deletedAt !== null) return unknownTurn(tx);
        if (agent.scope !== "personal" || agent.ownerUserId === null) return refuse("not_personal");
        // T-0724-31-I: every item is the agent's owner's, so only a turn run for that owner may touch them.
        if (turn.userId !== agent.ownerUserId) return refuse("not_owner_turn");
        if (agent.status === "disabled") return refuse("agent_off");
        return act({
          tx,
          cell,
          turn,
          metadata,
          claim,
          async refusedAfterClaim(code) {
            await core.audit.record(tx, {
              ...cellAuditBase(cell),
              action: "agent.reminder.refused",
              actorKind: "agent",
              actorId: turn.agentId,
              agentId: turn.agentId,
              userId: turn.userId,
              resourceType: "tool",
              resourceId: tool,
              result: "denied",
              metadata: { agentId: turn.agentId, eventId: turn.eventId, reason: code },
            });
            return refusal(code);
          },
        });
      },
    );
    if (out === UNKNOWN) throw notFound(UNKNOWN_TURN, "unknown_turn");
    return out;
  }

  async function claimPrivate(
    t: OwnerTurn,
    exempt: {
      outsideContent?: boolean;
      sessionOutputExempt?: boolean;
      ownTurnCap?: boolean;
      target?: string;
    } = {},
  ) {
    const { turn, tx } = t;
    // ADR-0160: a wake reads the one session it is about.
    const woken =
      turn.originKind === "work_session" &&
      !!turn.originRef &&
      turn.originRef === exempt.target &&
      !turn.privateKind &&
      !turn.chainId &&
      (await isOneHumanDm(tx, turn.conversationId, turn.userId));
    if (woken) return t.claim(exempt);
    if (
      turn.privateKind ||
      turn.taskId ||
      turn.chainId ||
      (turn.originKind === "question_answer"
        ? !turn.originRef
        : !!turn.originRef || (turn.originKind !== "mention" && turn.originKind !== "reply_mode")) ||
      !(await isOneHumanDm(tx, turn.conversationId, turn.userId))
    )
      return (await t.claim({ reason: "not_in_turn" })) ?? refusal("not_in_turn");
    return t.claim(exempt);
  }

  /** The turn's taint as it stands, under its row lock (a concurrent read of outside content is seen or waits). */
  async function taintedNow({ tx, turn }: OwnerTurn): Promise<boolean> {
    const [fresh] = await tx
      .select({ tainted: agentTurns.tainted })
      .from(agentTurns)
      .where(eq(agentTurns.eventId, turn.eventId))
      .for("update");
    return fresh?.tainted === true;
  }

  scope.post(
    "/automations/manage",
    {
      config: { authz: "cell" as const },
      schema: {
        tags,
        security: bearer,
        body: AgentChannelAutomationManage,
        response: { 200: AgentChannelAutomationManageResponse },
      },
    },
    async (req): Promise<AgentChannelAutomationManageResponse> => {
      const body = req.body;
      return inOwnerTurn<AgentChannelAutomationManageResponse>(
        cellOf(req),
        body,
        BUILTIN_TOOLS.automationManage,
        AUTOMATION_MANAGE_FLAGS,
        async (t) => {
          // ADR-0157: a watch's (or an app review's) rhythm or pause may be proposed after outside content; everything else stays refused.
          const afterOutside =
            changesOnlyWatch(body) &&
            "automationId" in body &&
            (await taintedNow(t)) &&
            (await isWatch(t.tx, body.automationId));
          const claimed = await claimPrivate(t, afterOutside ? { outsideContent: true } : {});
          if (claimed) return claimed;
          return deps.reminders.manage(t.tx, t.turn, body);
        },
      );
    },
  );
  scope.post(
    "/work/status",
    {
      config: { authz: "cell" as const },
      schema: {
        tags,
        security: bearer,
        body: AgentChannelWorkStatus,
        response: { 200: AgentChannelWorkStatusResponse },
      },
    },
    async (req): Promise<AgentChannelWorkStatusResponse> => {
      const body = req.body;
      return inOwnerTurn<AgentChannelWorkStatusResponse>(
        cellOf(req),
        body,
        BUILTIN_TOOLS.workStatus,
        WORK_STATUS_FLAGS,
        async (t) => {
          const claimed = await claimPrivate(t);
          if (claimed) return claimed;
          return deps.reminders.readWorkStatus(t.tx, deps.perms, t.turn.agentId);
        },
      );
    },
  );

  // ADR-0150: "yes" in the chat decides the card that was waiting there.
  const approvals = deps.approvals;
  if (approvals)
    scope.post(
      "/approvals/answer",
      {
        config: { authz: "cell" as const },
        schema: {
          tags,
          security: bearer,
          body: AgentChannelApprovalAnswer,
          response: { 200: AgentChannelApprovalAnswerResponse },
        },
      },
      async (req): Promise<AgentChannelApprovalAnswerResponse> => {
        const body = req.body;
        const cell = cellOf(req);
        const checked = await checkStart(
          core,
          deps.judge,
          { cell, body, tool: BUILTIN_TOOLS.approvalAnswer },
          (tx) => approvals.prepareAnswer(tx, body),
        );
        const out = await inOwnerTurn<AgentChannelApprovalAnswerResponse>(
          cell,
          body,
          BUILTIN_TOOLS.approvalAnswer,
          APPROVAL_ANSWER_FLAGS,
          async (t) =>
            // Marks it only started with leave the card of a new session to `answerWaiting`, and nothing else.
            (await claimPrivate(
              t,
              t.turn.taintInherited ? { outsideContent: true, sessionOutputExempt: true } : {},
            )) ?? approvals.answerWaiting(t.tx, body, checked),
        );
        // The shared prelude refuses with the reminder codes.
        const known = AgentChannelApprovalAnswerResponse.safeParse(out);
        if (known.success) return known.data;
        const code = !out.ok && out.code === "tainted" ? "tainted" : "not_in_turn";
        return { ok: false, code, sentence: APPROVAL_ANSWER_SENTENCES[code] };
      },
    );

  // ADR-0161: the person's settings by chat. A change is always a card they approve, and never after outside content.
  const settings = deps.reminders.settings;
  if (settings)
    scope.post(
      "/settings",
      {
        config: { authz: "cell" as const },
        schema: {
          tags,
          security: bearer,
          body: AgentChannelSettings,
          response: { 200: AgentChannelSettingsResponse },
        },
      },
      async (req): Promise<AgentChannelSettingsResponse> => {
        const body = req.body;
        return inOwnerTurn<AgentChannelSettingsResponse>(
          cellOf(req),
          body,
          BUILTIN_TOOLS.settings,
          SETTINGS_FLAGS,
          async (t) => {
            // ADR-0198's one exception: in the chat of the person's own Pulse, a change of Pulse and nothing else may be
            // proposed after outside content. It always waits on its card.
            const outside =
              body.action === "change" &&
              body.changes.every(({ op }) => op === "me.pulse") &&
              (await taintedNow(t)) &&
              (await core.pulse?.mine(t.tx))?.conversationId === t.turn.conversationId;
            return (
              (await claimPrivate(t, outside ? { outsideContent: true } : {})) ??
              settings(t.tx, t.turn, body, outside)
            );
          },
        );
      },
    );

  // ADR-0198: the person's own Pulse. A read tells the turn when its words come from outside; less only takes away, so
  // it works after outside content too.
  scope.post(
    "/pulse",
    {
      config: { authz: "cell" as const },
      schema: {
        tags,
        security: bearer,
        body: AgentChannelPulse,
        response: { 200: AgentChannelPulseResponse },
      },
    },
    async (req): Promise<AgentChannelPulseResponse> => {
      const body = req.body;
      return inOwnerTurn<AgentChannelPulseResponse>(
        cellOf(req),
        body,
        BUILTIN_TOOLS.pulse,
        PULSE_OWN_FLAGS,
        async (t) => {
          const tainted = await taintedNow(t);
          const refused = await claimPrivate(t, { outsideContent: true, sessionOutputExempt: true });
          if (refused) return refused;
          if (!core.pulse) return { ok: false, code: "no_pulse", sentence: PULSE_OWN_SENTENCES.no_pulse };
          const reply = await core.pulse.own(t.tx, body);
          if (reply.ok && reply.action === "read" && reply.outside && !tainted) {
            const { eventId } = t.turn;
            await t.tx.update(agentTurns).set({ tainted: true }).where(eq(agentTurns.eventId, eventId));
            await taintReturnTurns(t.tx, eventId);
          }
          return reply;
        },
      );
    },
  );

  // ADR-0173: the owner's mini apps. The module decides what outside content still allows, and says when an answer
  // carries what other people wrote: the turn is tainted from then on.
  const apps = deps.reminders.apps;
  if (apps)
    scope.post(
      "/apps",
      {
        config: { authz: "cell" as const },
        bodyLimit: APP_LIMITS.sourceBytes * 2 + 256 * 1024,
        schema: { tags, security: bearer, body: AgentChannelApps, response: { 200: AppToolReply } },
      },
      async (req): Promise<AppToolReply> => {
        const { tool, call, ...ids } = req.body;
        const cell = cellOf(req);
        const out = await inOwnerTurn<AppToolReply>(cell, ids, tool, APP_TOOL_FLAGS, async (t) => {
          const { tx, turn } = t;
          const tainted = await taintedNow(t);
          const [spent] = await tx
            .select({ n: count() })
            .from(agentToolCalls)
            .where(
              and(
                eq(agentToolCalls.eventId, turn.eventId),
                eq(agentToolCalls.agentId, turn.agentId),
                inArray(agentToolCalls.tool, [...APP_TOOL_NAMES]),
              ),
            );
          if ((spent?.n ?? 0) >= APP_TOOL_LIMITS.callsPerTurn)
            return {
              ok: false,
              code: "too_many_calls",
              text: "No more mini app calls on this turn. Tell the person where it stands.",
              outside: false,
            };
          const target = Id.safeParse(call.appId);
          const refused = await claimPrivate(t, {
            outsideContent: true,
            ownTurnCap: true,
            ...(target.success ? { target: target.data } : {}),
          });
          if (refused) return refused;
          const { organizationId, userId, agentId } = turn;
          const reply = await apps(
            tx,
            { organizationId, userId, agentId, madeBy: "agent" },
            { tainted, turn },
            tool,
            call,
          );
          if (reply.outside && !tainted) {
            await tx.update(agentTurns).set({ tainted: true }).where(eq(agentTurns.eventId, turn.eventId));
            await taintReturnTurns(tx, turn.eventId);
          }
          return reply;
        });
        return "text" in out ? out : { ok: false, code: out.code, text: out.sentence, outside: false };
      },
    );

  // ADR-0129: reading a session marks the turn (`session_output_read`); a change is a proposal the owner approves, so
  // it stays possible after a read and after outside content (the proposal then carries the warning).
  const zone = deps.reminders.sessions;
  if (zone) {
    scope.post(
      "/work-zone/sessions",
      {
        config: { authz: "cell" as const },
        schema: {
          tags,
          security: bearer,
          body: AgentChannelWorkZoneSessions,
          response: { 200: AgentChannelWorkZoneSessionsResponse },
        },
      },
      async (req): Promise<AgentChannelWorkZoneSessionsResponse> => {
        const body = req.body;
        return inOwnerTurn<AgentChannelWorkZoneSessionsResponse>(
          cellOf(req),
          body,
          BUILTIN_TOOLS.workZoneSessions,
          WORK_ZONE_SESSIONS_FLAGS,
          async (t) => {
            const claimed = await claimPrivate(
              t,
              body.action === "get" ? { target: body.workSessionId } : {},
            );
            if (claimed) return claimed;
            const out = await zone.sessions(t.tx, controlTurn(t.turn), body);
            if (out.ok && out.action === "get") await markSessionOutputRead(t.tx, t.turn.eventId);
            return out;
          },
        );
      },
    );
    scope.post(
      "/work-zone/control",
      {
        config: { authz: "cell" as const },
        schema: {
          tags,
          security: bearer,
          body: AgentChannelWorkZoneControl,
          response: { 200: AgentChannelWorkZoneControlResponse },
        },
      },
      async (req): Promise<AgentChannelWorkZoneControlResponse> => {
        const body = req.body;
        return inOwnerTurn<AgentChannelWorkZoneControlResponse>(
          cellOf(req),
          body,
          BUILTIN_TOOLS.workZoneControl,
          WORK_ZONE_CONTROL_FLAGS,
          async (t) => {
            const tainted = await taintedNow(t);
            const claimed = await claimPrivate(t, { outsideContent: tainted, sessionOutputExempt: true });
            if (claimed) return claimed;
            return zone.control(t.tx, controlTurn(t.turn), body, tainted);
          },
        );
      },
    );
  }

  scope.post(
    "/reminders",
    {
      config: { authz: "cell" as const },
      schema: {
        tags,
        security: bearer,
        body: AgentChannelReminderCreate,
        response: { 200: AgentChannelReminderCreateResponse },
      },
    },
    async (req): Promise<AgentChannelReminderCreateResponse> => {
      const body = req.body;
      return inOwnerTurn(cellOf(req), body, CREATE, REMINDER_CREATE_FLAGS, async (t) => {
        const { tx, turn } = t;
        if (body.kind === "agent_run") {
          // D-19, D-31: something that runs later is only ever a proposal the owner approves, never after outside
          // content (said before the claim, so the turn is not counted; the claim re-checks it under the row lock).
          const claimed = await t.claim(turn.tainted ? { reason: "tainted" } : {});
          if (claimed) return claimed;
          const input: AutomationProposeInput = {
            eventId: turn.eventId,
            agentId: turn.agentId,
            name: body.name,
            instructions: body.prompt,
            schedule: body.when,
            // The owner's chats with this bot; a board only as the date source of a board_date schedule (D-34).
            target: { kind: "dm" },
            action: "agent_turn",
            ...(body.boardId !== undefined ? { boardId: body.boardId } : {}),
          };
          // The proposal audits its own refusals (`automation.proposal_refused`).
          const out = (await proposeInTurn(tx, deps.proposals, { turn, input })).body;
          if (!out.ok) return refusal(proposalRefusal(out.code));
          return { ok: true, status: "proposed", approvalId: out.approvalId, sentence: out.sentence };
        }

        // D-31: the turn's taint as it stands, under its row lock (a concurrent call of this turn that read outside
        // content either committed before, and is seen here, or waits until this one commits).
        const outsideContent = await taintedNow(t);
        const claimed = await t.claim({ outsideContent });
        if (claimed) return claimed;
        let created: { automationId: string };
        try {
          // A savepoint: a refused create leaves nothing behind, and the refusal is still recorded below.
          created = await withSavepoint(
            tx,
            (sp) =>
              deps.reminders.create(
                sp,
                { userId: turn.userId },
                {
                  agentId: turn.agentId,
                  name: body.name,
                  note: body.note,
                  schedule: body.when,
                  boardId: body.boardId,
                },
              ),
            () => true,
          );
        } catch (err) {
          const code = err instanceof HttpError ? SERVICE_REFUSALS[err.code] : undefined;
          if (!code) throw err;
          return t.refusedAfterClaim(code);
        }
        await core.audit.record(tx, {
          ...cellAuditBase(t.cell),
          action: "agent.reminder.created",
          actorKind: "agent",
          actorId: turn.agentId,
          agentId: turn.agentId,
          userId: turn.userId,
          resourceType: "automation",
          resourceId: created.automationId,
          result: "success",
          metadata: {
            agentId: turn.agentId,
            automationId: created.automationId,
            eventId: turn.eventId,
            outsideContent,
          },
        });
        return { ok: true, status: "created", automationId: created.automationId };
      });
    },
  );

  scope.post(
    "/reminders/list",
    {
      config: { authz: "cell" as const },
      schema: {
        tags,
        security: bearer,
        body: AgentChannelReminderList,
        response: { 200: AgentChannelReminderListResponse },
      },
    },
    async (req): Promise<AgentChannelReminderListResponse> => {
      const body = req.body;
      return inOwnerTurn(cellOf(req), body, LIST, REMINDER_LIST_FLAGS, async (t) => {
        const claimed = await t.claim();
        if (claimed) return claimed;
        const listed = await deps.reminders.list(t.tx, { userId: t.turn.userId }, t.turn.agentId, "upcoming");
        const items: ReminderListItem[] = listed.items.slice(0, REMINDER_CAP_PER_BOT).map((item) => ({
          automationId: item.id,
          kind: item.actionKind === "reminder" ? "notice" : "agent_run",
          name: item.name,
          when: item.schedule,
          nextRunAt: item.nextRunAt,
          ...(item.watch ? { watch: item.watch, version: item.version } : {}),
          ...(item.appReview
            ? {
                appReview: { tellAt: item.appReview.tellAt, perNight: item.appReview.perNight },
                version: item.version,
              }
            : {}),
        }));
        return { ok: true, items };
      });
    },
  );

  scope.post(
    "/reminders/cancel",
    {
      config: { authz: "cell" as const },
      schema: {
        tags,
        security: bearer,
        body: AgentChannelReminderCancel,
        response: { 200: AgentChannelReminderCancelResponse },
      },
    },
    async (req): Promise<AgentChannelReminderCancelResponse> => {
      const body = req.body;
      return inOwnerTurn(cellOf(req), body, CANCEL, REMINDER_CANCEL_FLAGS, async (t) => {
        const { tx, turn } = t;
        const claimed = await t.claim();
        if (claimed) return claimed;
        // T-0724-31-E2: only what the owner's list shows (this bot, run as the owner, a scheduled reminder or task);
        // another bot's, another person's, a webhook's or another organization's (RLS) reads exactly like missing.
        const [mine] = await tx
          .select({ id: automations.id })
          .from(automations)
          .where(
            and(
              eq(automations.id, body.automationId),
              eq(automations.agentId, turn.agentId),
              eq(automations.runAsUserId, turn.userId),
              eq(automations.triggerKind, "schedule"),
              inArray(automations.actionKind, [...LISTED_ACTIONS]),
            ),
          )
          .limit(1);
        if (!mine) return t.refusedAfterClaim("not_found");
        try {
          await withSavepoint(
            tx,
            (sp) => deps.reminders.cancel(sp, { userId: turn.userId }, mine.id),
            () => true,
          );
        } catch (err) {
          if (err instanceof HttpError && err.code === "automation_ended") {
            return t.refusedAfterClaim("automation_ended");
          }
          if (err instanceof HttpError && err.statusCode === 404) return t.refusedAfterClaim("not_found");
          throw err;
        }
        await core.audit.record(tx, {
          ...cellAuditBase(t.cell),
          action: "agent.reminder.cancelled",
          actorKind: "agent",
          actorId: turn.agentId,
          agentId: turn.agentId,
          userId: turn.userId,
          resourceType: "automation",
          resourceId: mine.id,
          result: "success",
          metadata: { agentId: turn.agentId, automationId: mine.id, eventId: turn.eventId },
        });
        return { ok: true };
      });
    },
  );
}
