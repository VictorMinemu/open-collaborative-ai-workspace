import {
  HR_TOOL_FLAGS,
  HR_TOOL_LIMITS,
  HR_TOOL_NAMES,
  HR_TOOL_SENTENCES,
  HrToolAnswer,
  HrToolBody,
  type HrToolName,
  type HrToolRefusal,
} from "@ocw/contracts";
import { agentToolCalls, agentTurns, type Tx } from "@ocw/db";
import { and, count, eq, inArray } from "drizzle-orm";
import type { App, Core } from "../../core";
import { notFound } from "../../lib/errors";
import type { HrAgentService, HrAsker } from "../hr";
import { attachmentForTurn } from "./attachment-access";
import { type CellPrincipal, cellOf } from "./auth";
import { type AgentTurnRow, auditUnknownTurn, claimToolCall, liveTurn } from "./claim";
import { isOneHumanDm } from "./memory-files";

/**
 * Phase 07.19 (D-21, D-29, D-30, D-36; PD-08, PD-17, PD-19; Pitfalls 7-8; ADR-0054): the HR agent's read and compute
 * tools on the Agent Channel API, `POST /agent-channel/v1/hr/<verb>` (verb = the tool's name without `ocw_hr_`). The
 * bodies name the turn and the bot plus the tool's own arguments (strict, `@ocw/contracts`); everything else comes from
 * the stored turn. 07.19-17 adds `ocw_hr_propose` (a proposal a manager confirms) and `ocw_hr_ask` (a platform post
 * to a person, side-effecting: refused on a tainted turn and bounded per turn).
 *
 * Order of each call (the 07.16 two-transaction pattern of `task-routes.ts`):
 * - tx0, user-less: the delivered turn of THIS bot in the cell's organization, else 404 `unknown_turn` (audited by
 *   `auditUnknownTurn`). Nothing HR is read there (Pitfall 7: a user-less read passes the person policies).
 * - tx1, AS the turn's human: the live turn → the per-turn bound (`HR_TOOL_LIMITS.callsPerTurn` HR calls, refusals
 *   counted, under the turn's row lock: `limit_reached`) → the organization's HR agent (`not_hr_agent`) → the tool on
 *   the turn and the human's `hr.read` now, module deny included (`not_in_turn`, code review WR-02) → the audience (`isOneHumanDm`) → the service, which decides the human's `hr.manage`, sets
 *   the HR lens only for a manager and applies the subject rule → the claim (`HR_TOOL_FLAGS`, outside the turn's cap,
 *   never counted) → the answer.
 *
 * Every answer is 200 `{ ok: true, text, personal }` or `{ ok: false, code, sentence }` with the fixed sentence; a
 * refusal is a denied `agent_tool_calls` row with its `bot.tool_call` audit (ids and the code only).
 */

const tags = ["agent-channel"];
const bearer = [{ cellToken: [] as string[] }];
const UNKNOWN_TURN = "No delivered turn of this bot has that id";
const UNKNOWN: unique symbol = Symbol("unknown_turn");

const refused = (code: HrToolRefusal): HrToolAnswer => ({
  ok: false,
  code,
  sentence: HR_TOOL_SENTENCES[code],
});

/** `ocw_hr_fx_rate` → `fx_rate`. */
const verbOf = (name: HrToolName): string => name.slice("ocw_hr_".length);

export function registerHrRoutes(scope: App, core: Core, hr: HrAgentService): void {
  /**
   * The claim of an HR call: recorded and audited, outside the cap of 8; `reason` set = a refusal. `untrusted` (code
   * review CR-01): the answer carries words someone other than the asker wrote, so the claim taints the turn whatever
   * the tool's static flag says (and the return turns of a consult chain with it).
   */
  async function claim(
    tx: Tx,
    p: {
      cell: CellPrincipal;
      turn: AgentTurnRow;
      tool: HrToolName;
      reason: string | null;
      untrusted?: boolean;
    },
  ): Promise<void> {
    const flags = HR_TOOL_FLAGS[p.tool];
    const claimed = await claimToolCall(tx, core, {
      cell: p.cell,
      turn: p.turn,
      tool: p.tool,
      flags: p.untrusted ? { ...flags, untrustedOutput: true } : flags,
      web: false,
      sourceKind: "builtin",
      sourceId: null,
      target: null,
      reason: p.reason,
      countCall: false,
      uncapped: true,
      // Ids only: never a person, an amount or an argument.
      metadata: { eventId: p.turn.eventId },
    });
    // An uncapped, non-side-effecting claim always passes: anything else is a bug, never a silent allow.
    if (p.reason === null && !claimed.allowed) throw new Error(`hr claim refused: ${claimed.reason}`);
  }

  /**
   * PD-19: the API's own bound on one turn's HR calls (the plugin's is not a trust boundary). The turn row is locked
   * first, so a turn's HR calls are decided one at a time; `callsPerTurn` HR calls (refusals counted) and the next is
   * `limit_reached`. Other tools' caps are untouched (HR calls never count toward the cap of 8).
   */
  async function atBound(tx: Tx, turn: AgentTurnRow): Promise<boolean> {
    await tx
      .select({ eventId: agentTurns.eventId })
      .from(agentTurns)
      .where(and(eq(agentTurns.organizationId, turn.organizationId), eq(agentTurns.eventId, turn.eventId)))
      .for("update");
    const [row] = await tx
      .select({ n: count() })
      .from(agentToolCalls)
      .where(
        and(
          eq(agentToolCalls.organizationId, turn.organizationId),
          eq(agentToolCalls.eventId, turn.eventId),
          inArray(agentToolCalls.tool, [...HR_TOOL_NAMES]),
        ),
      );
    return (row?.n ?? 0) >= HR_TOOL_LIMITS.callsPerTurn;
  }

  /** PD-19: the turn's allowed `ocw_hr_ask` calls (read after `atBound` locked the turn row). */
  async function allowedAsks(tx: Tx, turn: AgentTurnRow): Promise<number> {
    const [row] = await tx
      .select({ n: count() })
      .from(agentToolCalls)
      .where(
        and(
          eq(agentToolCalls.organizationId, turn.organizationId),
          eq(agentToolCalls.eventId, turn.eventId),
          eq(agentToolCalls.tool, "ocw_hr_ask"),
          eq(agentToolCalls.decision, "allowed"),
        ),
      );
    return row?.n ?? 0;
  }

  /** The two transactions of every HR call (above); an unknown or no longer live turn answers 404 `unknown_turn`. */
  async function onTurn(
    cell: CellPrincipal,
    body: { eventId: string; agentId: string },
    tool: HrToolName,
    decide: (tx: Tx, turn: AgentTurnRow) => Promise<HrToolAnswer>,
  ): Promise<HrToolAnswer> {
    const metadata = { eventId: body.eventId };
    const unknownTurn = async (tx: Tx): Promise<typeof UNKNOWN> => {
      await auditUnknownTurn(tx, core, { cell, tool, reason: "unknown_turn", metadata });
      return UNKNOWN;
    };
    const found = await core.db.withTenant(
      { organizationId: cell.organizationId, userId: null },
      async (tx): Promise<{ userId: string } | typeof UNKNOWN> => {
        const [turn] = await tx.select().from(agentTurns).where(eq(agentTurns.eventId, body.eventId));
        if (!turn || turn.agentId !== body.agentId) return unknownTurn(tx);
        return { userId: turn.userId };
      },
    );
    if (found === UNKNOWN) throw notFound(UNKNOWN_TURN, "unknown_turn");
    const out = await core.db.withTenant(
      { organizationId: cell.organizationId, userId: found.userId },
      async (tx): Promise<HrToolAnswer | typeof UNKNOWN> => {
        const turn = await liveTurn(tx, core, body);
        if (!turn) return unknownTurn(tx);
        return decide(tx, turn);
      },
    );
    if (out === UNKNOWN) throw notFound(UNKNOWN_TURN, "unknown_turn");
    return out;
  }

  /**
   * One route per tool: the checks above, then `call` (the service) as the turn's human, then the claim. A call that
   * claimed itself (`ocw_hr_ask`'s side-effecting claim) answers `{ claimed }` and is not claimed again; one whose
   * answer carries another person's words answers `{ untrusted }` and its claim taints the turn (CR-01).
   */
  function serve<K extends HrToolName>(
    tool: K,
    call: (
      tx: Tx,
      asker: HrAsker,
      body: HrToolBody<K>,
      turn: AgentTurnRow,
      cell: CellPrincipal,
    ) => Promise<HrToolAnswer | { claimed: HrToolAnswer } | { untrusted: HrToolAnswer }>,
  ): void {
    scope.post(
      `/hr/${verbOf(tool)}`,
      {
        config: { authz: "cell" as const },
        schema: { tags, security: bearer, body: HrToolBody[tool], response: { 200: HrToolAnswer } },
      },
      async (req): Promise<HrToolAnswer> => {
        const cell = cellOf(req);
        // The route's schema is `HrToolBody[tool]`, so the parsed body is that tool's body.
        const body = req.body as HrToolBody<K>;
        return onTurn(cell, body, tool, async (tx, turn) => {
          const no = async (code: HrToolRefusal) => {
            await claim(tx, { cell, turn, tool, reason: code });
            return refused(code);
          };
          if (await atBound(tx, turn)) return no("limit_reached");
          // The offer is not a trust boundary: only the organization's live HR agent, re-read now (T-07.19-15-02).
          if (!(await hr.isHrAgent(tx, turn.agentId))) return no("not_hr_agent");
          if (!turn.tools.includes(tool)) return no("not_in_turn");
          // Code review WR-02: the human's `hr.read` now (the `hr` module deny included), as every REST route asserts
          // it; a turn offered before HR was turned off for them carries the tools, which are no longer available.
          if (!(await hr.decideReader(tx, turn.userId))) return no("not_in_turn");
          // D-36: personal data only in a 1:1 DM whose one human is the asker (a thread or a group never is).
          const asker: HrAsker = {
            userId: turn.userId,
            dm: await isOneHumanDm(tx, turn.conversationId, turn.userId),
            conversationId: turn.conversationId,
          };
          const out = await call(tx, asker, body, turn, cell);
          if ("claimed" in out) return out.claimed;
          const untrusted = "untrusted" in out;
          const answer = untrusted ? out.untrusted : out;
          await claim(tx, { cell, turn, tool, reason: answer.ok ? null : answer.code, untrusted });
          return answer;
        });
      },
    );
  }

  serve("ocw_hr_me", (tx, asker, body) => hr.me(tx, asker, body));
  serve("ocw_hr_people", (tx, asker, body) => hr.people(tx, asker, body));
  serve("ocw_hr_person", (tx, asker, body) => hr.person(tx, asker, body));
  serve("ocw_hr_month", (tx, asker, body) => hr.month(tx, asker, body));
  serve("ocw_hr_history", (tx, asker, body) => hr.history(tx, asker, body));
  serve("ocw_hr_calc", (tx, asker, body) => hr.calc(tx, asker, body));
  serve("ocw_hr_simulate", (tx, asker, body) => hr.simulate(tx, asker, body));
  serve("ocw_hr_convert", (tx, asker, body) => hr.convert(tx, asker, body));
  serve("ocw_hr_fx_rate", (tx, asker, body) => hr.fxRate(tx, asker, body));
  // 07.20-14 (D-29, D-32, PD-27): the clock and time off, read-only, personal only in the asker's 1:1 DM; claimed and
  // counted in the per-turn HR bound like every other read.
  serve("ocw_hr_time", (tx, asker, body) => hr.time(tx, asker, body));
  serve("ocw_hr_absences", (tx, asker, body) => hr.absences(tx, asker, body));
  // 07.21-07 (D-22, D-27, PD-08): a profile read, or a summary card the asker confirms (nothing changes until they
  // do), only in the asker's 1:1 DM; claimed with ids only and counted in the per-turn HR bound like every read. The
  // proposal records the turn (`eventId`), so a turn that read outside content warns on its card. Code review CR-01:
  // a read of someone else's values is outside content (they wrote it), so its claim taints the turn.
  serve("ocw_hr_profile", async (tx, asker, body, turn) => {
    const out = await hr.profile(tx, asker, body, { agentId: turn.agentId, eventId: turn.eventId });
    return out.untrustedOutput ? { untrusted: out.answer } : out.answer;
  });

  // 07.19-17 (D-06, D-26, D-39, PD-18): a proposal a manager confirms on its card. Not side-effecting (nothing changes
  // until a person decides), so its claim is the uncapped one above, counted in the HR bound. The file an invoice
  // cites must be one this turn reads (the one-row rule of `attachment-access.ts`), and a turn that read outside
  // content marks the proposal (the card warns).
  serve("ocw_hr_propose", (tx, asker, body, turn) =>
    hr.propose(tx, asker, body, {
      turn,
      tainted: turn.tainted || turn.sessionOutputRead,
      attachmentReadable: async (attachmentId) => (await attachmentForTurn(tx, turn, attachmentId)) !== null,
    }),
  );

  // 07.19-17 (D-30, PD-19, Pitfall 13): a question the platform posts to a person, so side-effecting: refused on a
  // tainted turn (explicitly, then atomically by the claim), at most `askPerTurn` allowed asks per turn (its own bound
  // under the turn's row lock), and the claim is the capped one, checked against the cap of 8 but not counted (the
  // HR bound counts it). Only a refusal decided before the claim is recorded by `serve`.
  serve("ocw_hr_ask", async (tx, asker, body, turn, cell) => {
    const tool = "ocw_hr_ask" as const;
    const out = await hr.ask(tx, asker, body, {
      agentId: turn.agentId,
      eventId: turn.eventId,
      tainted: turn.tainted || turn.sessionOutputRead,
      asksSoFar: () => allowedAsks(tx, turn),
      claim: async () => {
        const claimed = await claimToolCall(tx, core, {
          cell,
          turn,
          tool,
          flags: HR_TOOL_FLAGS[tool],
          web: false,
          sourceKind: "builtin",
          sourceId: null,
          target: null,
          reason: null,
          countCall: false,
          metadata: { eventId: turn.eventId },
        });
        if (claimed.allowed) return null;
        return claimed.reason === "tainted" ? "tainted" : "limit_reached";
      },
    });
    return out.claimed ? { claimed: out.answer } : out.answer;
  });
}
