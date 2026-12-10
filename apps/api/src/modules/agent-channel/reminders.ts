import {
  AgentChannelReminderCreate,
  AgentChannelReminderCreateResponse,
  BUILTIN_TOOLS,
  REMINDER_CREATE_FLAGS,
  REMINDER_TOOL_SENTENCES,
  type ReminderRefusal,
  type TurnToolFlags,
} from "@ocw/contracts";
import { agents, agentTurns, type Tx, withSavepoint } from "@ocw/db";
import { eq } from "drizzle-orm";
import type { App, Core } from "../../core";
import { HttpError, notFound } from "../../lib/errors";
// Types only: the automation module imports this module's index (run delivery), so a value import would be a cycle.
import type { AutomationProposals, AutomationReminders, AutomationScheduled } from "../automation";
import { type CellPrincipal, cellOf } from "./auth";
import { type AgentTurnRow, auditUnknownTurn, cellAuditBase, claimToolCall, liveTurn } from "./claim";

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
const _LIST = BUILTIN_TOOLS.reminderList;
const _CANCEL = BUILTIN_TOOLS.reminderCancel;
const UNKNOWN_TURN = "No delivered turn of this bot has that id";
const UNKNOWN: unique symbol = Symbol("unknown_turn");

type Refused = { ok: false; code: ReminderRefusal; sentence: string };

const refusal = (code: ReminderRefusal): Refused => ({
  ok: false,
  code,
  sentence: REMINDER_TOOL_SENTENCES[code],
});

/** What the routes use of the automation module (wired in app.ts). */
export interface ReminderDeps {
  reminders: {
    create: AutomationReminders["create"];
    list: AutomationScheduled["list"];
    cancel: AutomationScheduled["cancel"];
  };
  proposals: AutomationProposals;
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

interface OwnerTurn {
  tx: Tx;
  cell: CellPrincipal;
  turn: AgentTurnRow;
  metadata: Record<string, unknown>;
  /**
   * Claims the call with the tool's flags; null when allowed, else the answer: a stopped turn is gone (404), a turn that
   * read outside content is `tainted` (side-effecting tools only), the per-turn cap or a session read `not_in_turn`.
   * `outsideContent` lets a side-effecting call through on a tainted turn (and the audit says so); `reason` refuses it
   * before the claim (recorded, the turn not counted).
   */
  claim(p?: { outsideContent?: boolean; reason?: ReminderRefusal }): Promise<Refused | typeof UNKNOWN | null>;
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
            target: null,
            reason: p.reason ?? null,
            metadata,
            ...(p.outsideContent ? { outsideContent: true } : {}),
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
          // Not served yet: an agent run later is a proposal (plan 07.24-31 Task 2).
          return (await t.claim({ reason: "not_allowed" })) ?? refusal("not_allowed");
        }

        // D-31: the turn's taint as it stands, under its row lock (a concurrent call of this turn that read outside
        // content either committed before, and is seen here, or waits until this one commits).
        const [fresh] = await tx
          .select({ tainted: agentTurns.tainted })
          .from(agentTurns)
          .where(eq(agentTurns.eventId, turn.eventId))
          .for("update");
        const outsideContent = fresh?.tainted === true;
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
}
