import { randomUUID } from "node:crypto";
import {
  computeMonth,
  convertMinor,
  FxQuote,
  HR_TOOL_LIMITS,
  HR_TOOL_SENTENCES,
  type HrAbsencesBody,
  type HrAskBody,
  type HrCalcBody,
  HrChange,
  type HrConvertBody,
  type HrCurrency,
  HrEngineInput,
  type HrEnginePerson,
  type HrFxRateBody,
  type HrHistoryBody,
  type HrMeBody,
  type HrMonthBody,
  type HrMonthlyInputs,
  type HrPeopleBody,
  type HrPersonBody,
  type HrProfileBody,
  type HrProposeBody,
  type HrSimulateBody,
  type HrTerms,
  type HrTimeBody,
  HrTimeProposal,
  type HrToolAnswer,
  type HrToolRefusal,
  parseAmountMinor,
  periodBounds,
} from "@ocw/contracts";
import { hrFxRates, hrMonths, hrPeople, type Tx } from "@ocw/db";
import { and, desc, eq, isNotNull, or } from "drizzle-orm";
import { z } from "zod";
import type { Core } from "../../core";
import { HttpError } from "../../lib/errors";
import type { PermissionService } from "../organization";
import { decideHr, liveHrAgentId, withHrLens } from "./access";
import { createHrProfileAgent, type HrProfileAnswer, type HrProfileContext } from "./agent-profile";
import { createHrTimeAgent } from "./agent-time";
import { currentPeriod } from "./build";
import { fundsInOtherCurrency, liveRoutes, quoteLabel, refreshRate, toQuote } from "./fx-store";
import { listGroups } from "./groups";
import { personHistory } from "./history";
import { loadEngineInput } from "./load";
import { hrMe, personPayments, termsInForce } from "./me";
import { summarizeMonth, summaryAudience } from "./month-kind";
import { monthView } from "./month-view";
import { hrApprovals } from "./payouts";
import { findPerson, getPerson, hrToday, listPeople } from "./people";
import {
  changePersonId,
  createHrProposal,
  describeChange,
  dueStepFor,
  type ProposingTurn,
} from "./proposals";
import { askPerson, isActiveMember } from "./questions";
import { readHrSettings, readHrSettingsRow } from "./settings";
import { listTerms } from "./terms";
import {
  calcText,
  convertText,
  fxRateText,
  historyText,
  meText,
  monthManagerText,
  monthOwnText,
  monthSummaryText,
  NO_RECORD_TEXT,
  noMonthText,
  peopleCountsText,
  peopleText,
  personText,
  simulateText,
} from "./text";
import { timeCutoffFor } from "./time-load";

/**
 * Phase 07.19 (D-21, D-29, D-30, D-36, PD-08, PD-17, Pitfalls 7-8; ADR-0054): what the HR agent's tools answer. The Agent
 * Channel routes (`agent-channel/hr.ts`) re-decide the turn and the agent, then call this service in their second
 * transaction, which runs AS the turn's human: every HR read goes through RLS for that person, and the HR lens is set
 * (only through `withHrLens`) when the resolver allows that human `hr.manage`, never for the agent.
 *
 * The audience rule (D-36): personal data (a person's terms, lines, payments, names in a list) is answered only when
 * the turn's conversation is a 1:1 DM whose one human is the asker (`asker.dm`, decided by the route with
 * `isOneHumanDm`) AND the subject is the asker's own person or the asker is a manager. Elsewhere the answer is a
 * non-personal summary (counts, the month card's fields) or `personal_dm_only`. A non-manager asking about someone else
 * gets `not_found` (RLS shows them only their own person; the check below repeats it).
 *
 * Every figure comes from the engine or a stored rate, already written as a sentence (`text.ts`); the model never gets
 * raw amounts to combine. Nothing here writes HR data, except `fxRate { refresh }` (a manager's fresh fetch, stored as
 * `POST /hr/fx/refresh` stores it). 07.19-17: `propose` stores a proposal a manager confirms (the change itself is
 * written only by `hr.change`'s apply) and `ask` records a question the platform posts.
 */

/** What the route adds to a proposal: the stored turn, its taint, and the one-row file rule of the turn (D-06). */
export interface HrProposeContext {
  turn: ProposingTurn;
  /** The turn read outside content (an attachment, the web, a session's output): the proposal is marked. */
  tainted: boolean;
  /** `attachmentForTurn`: the file is one this turn reads (its conversation, asker-readable, live, not later). */
  attachmentReadable(attachmentId: string): Promise<boolean>;
}

/** Who asks, as the route decided it: the turn's human and whether the turn is their 1:1 DM with the agent. */
export interface HrAsker {
  userId: string;
  /** `isOneHumanDm(turn.conversationId, turn.userId)`. */
  dm: boolean;
  /** The turn's conversation: who else reads a non-personal answer there (code review WR-05). */
  conversationId?: string;
}

export interface HrAgentService {
  /**
   * The turn offer (research Pattern 2): non-null only when `agentId` is the organization's HR agent; `manager` is the
   * asker's `hr.manage` decision, so the persona can be told. Read in the delivery transaction.
   */
  offerFor(tx: Tx, p: { agentId: string; askerUserId: string }): Promise<{ manager: boolean } | null>;
  /** Whether `agentId` is the organization's live HR agent (`hr_settings.agent_id`). */
  isHrAgent(tx: Tx, agentId: string): Promise<boolean>;
  /** The human's own `hr.manage` (never agent ∩ human: the HR agent acts for managers). */
  decideManager(tx: Tx, userId: string): Promise<boolean>;
  /**
   * Code review WR-02: the human's own `hr.read`, which carries the `hr` module deny (ADR-0024). Every REST route asserts
   * it first; the offer and every agent route decide it too, so a person whose HR is off reads nothing through the agent.
   */
  decideReader(tx: Tx, userId: string): Promise<boolean>;
  me(tx: Tx, asker: HrAsker, body: HrMeBody): Promise<HrToolAnswer>;
  people(tx: Tx, asker: HrAsker, body: HrPeopleBody): Promise<HrToolAnswer>;
  person(tx: Tx, asker: HrAsker, body: HrPersonBody): Promise<HrToolAnswer>;
  month(tx: Tx, asker: HrAsker, body: HrMonthBody): Promise<HrToolAnswer>;
  history(tx: Tx, asker: HrAsker, body: HrHistoryBody): Promise<HrToolAnswer>;
  calc(tx: Tx, asker: HrAsker, body: HrCalcBody): Promise<HrToolAnswer>;
  simulate(tx: Tx, asker: HrAsker, body: HrSimulateBody): Promise<HrToolAnswer>;
  convert(tx: Tx, asker: HrAsker, body: HrConvertBody): Promise<HrToolAnswer>;
  fxRate(tx: Tx, asker: HrAsker, body: HrFxRateBody): Promise<HrToolAnswer>;
  /**
   * 07.19-17 (D-26, D-39, PD-18): one `hr.change` proposal for a manager in their 1:1 DM, stored and carded; nothing
   * changes until a manager confirms it. 07.20-14 (RD-08): a `time.correct`, `absence.request` or `absence.decide`
   * change is parsed first and becomes a card its decider confirms (`agent-time.ts`). `manager_only`, `personal_dm_only`, `invalid` (not an `HrChange`, a file the
   * turn does not read, a raise step that is not waiting), `not_found` (the person it names).
   */
  propose(tx: Tx, asker: HrAsker, body: HrProposeBody, ctx: HrProposeContext): Promise<HrToolAnswer>;
  /**
   * 07.19-17 (D-30, PD-19): a manager's question to a person, posted by the platform in that person's DM with the HR
   * agent. `manager_only`, `personal_dm_only`, `tainted`, `limit_reached` (`askPerTurn`), `not_found`, `no_account`.
   * `claimed` says whether `ctx.claim` recorded the call (the route records every other refusal itself).
   */
  ask(
    tx: Tx,
    asker: HrAsker,
    body: HrAskBody,
    ctx: HrAskContext,
  ): Promise<{ answer: HrToolAnswer; claimed: boolean }>;
  /**
   * 07.20-14 (D-32, PD-27): the clock of a day, a week or a month as server text; own by default, anyone for an HR
   * manager. `personal_dm_only`, `manager_only`, `not_found` (`agent-time.ts`).
   */
  time(tx: Tx, asker: HrAsker, body: HrTimeBody): Promise<HrToolAnswer>;
  /** 07.20-14 (D-29, D-32, D-41): time-off balances and requests of a balance year, as `time` decides the subject. */
  absences(tx: Tx, asker: HrAsker, body: HrAbsencesBody): Promise<HrToolAnswer>;
  /**
   * 07.21-07 (D-22, D-27, PD-08): a profile's fields, values and missing labels, or a summary card the asker confirms
   * (`propose`); own by default, anyone for an HR manager, only in the asker's 1:1 DM. `personal_dm_only`,
   * `manager_only`, `not_found`, `profile_no_fields`, `profile_invalid` (`agent-profile.ts`). CR-01: says whether the
   * answer carries another person's words (the route then taints the turn).
   */
  profile(tx: Tx, asker: HrAsker, body: HrProfileBody, ctx: HrProfileContext): Promise<HrProfileAnswer>;
}

/** What the route adds to a question: the turn's taint, its asks so far and the side-effecting claim. */
export interface HrAskContext {
  agentId: string;
  eventId: string;
  /** The turn read outside content (or a session's output): a side-effecting call is refused. */
  tainted: boolean;
  /** Allowed `ocw_hr_ask` calls of this turn so far (the turn row is locked by the route). */
  asksSoFar(): Promise<number>;
  /** The side-effecting claim (taint re-checked atomically); its refusal code, or null when allowed. */
  claim(): Promise<HrToolRefusal | null>;
}

/** How many confirmed months `ocw_hr_history` lists when the model does not say. */
const HISTORY_MONTHS_DEFAULT = 6;
/** Payments `ocw_hr_person` lists. */
const PERSON_PAYMENTS = 3;

const no = (code: HrToolRefusal): HrToolAnswer => ({ ok: false, code, sentence: HR_TOOL_SENTENCES[code] });
const ok = (text: string, personal: boolean): HrToolAnswer => ({ ok: true, text, personal });

type PersonRow = NonNullable<Awaited<ReturnType<typeof findPerson>>>;

export function createHrAgentService(core: Core, perms: PermissionService): HrAgentService {
  const decideManager = (tx: Tx, userId: string) => decideHr(tx, perms, userId, "hr.manage");
  const decideReader = (tx: Tx, userId: string) => decideHr(tx, perms, userId, "hr.read");
  const timeAgent = createHrTimeAgent(core, perms);
  const profileAgent = createHrProfileAgent(core, perms);

  /** Runs `fn` as the asker: under the HR lens for a manager (re-decided inside `withHrLens`), else plainly. */
  const asAsker = <T>(tx: Tx, asker: HrAsker, manager: boolean, fn: () => Promise<T>): Promise<T> =>
    manager ? withHrLens(tx, perms, asker.userId, fn) : fn();

  const groupNames = async (tx: Tx): Promise<Map<string, string>> =>
    new Map((await listGroups(tx)).map((g) => [g.id, g.name]));

  /** The asker's own person (RLS), or null. */
  async function ownPerson(tx: Tx, userId: string): Promise<PersonRow | null> {
    const [row] = await tx.select().from(hrPeople).where(eq(hrPeople.userId, userId)).limit(1);
    return row ?? null;
  }

  /**
   * The subject a personal tool may read: visible to this transaction (RLS, or the lens for a manager) and the asker's
   * own unless the asker is a manager. Anything else is `not_found` (never a hint which).
   */
  async function subject(
    tx: Tx,
    asker: HrAsker,
    manager: boolean,
    personId: string,
  ): Promise<PersonRow | null> {
    const row = await findPerson(tx, personId);
    if (!row) return null;
    if (!manager && row.userId !== asker.userId) return null;
    return row;
  }

  const timeZone = async (tx: Tx): Promise<string> => (await readHrSettings(tx)).timeZone;

  /**
   * One person's engine input for `period` (as the transaction reads it) and the snapshot's shared facts; null when
   * the person is not in the period's pay run (not started, left before it, or onboarding). 07.20 (D-32, PD-18): the
   * time facts up to the organization's yesterday (bounded by the period), the cutoff a build now would take, so the
   * agent quotes the same lines as the month.
   */
  async function personInput(
    tx: Tx,
    person: PersonRow,
    period: string,
  ): Promise<{ input: HrEngineInput; own: HrEnginePerson } | null> {
    const timeCutoff = timeCutoffFor(period, await timeZone(tx), new Date());
    const input = await loadEngineInput(tx, { period, timeCutoff });
    const own = input.people.find((p) => p.personId === person.id);
    if (!own) return null;
    return { input, own };
  }

  /** Runs the engine on one person only (no FX: funding is a route's, never a person's). */
  function computeFor(input: HrEngineInput, own: HrEnginePerson) {
    const out = computeMonth(
      HrEngineInput.parse({ ...input, people: [own], quotes: [], routeIssues: undefined }),
    );
    return {
      lines: out.lines.filter((l) => l.personId === own.personId),
      anomalies: out.anomalies.filter((a) => a.personId === own.personId),
      withoutTerms: out.withoutTerms.includes(own.personId),
    };
  }

  /**
   * The pair's rate in use (either orientation): the latest stored row a month used or a person entered. Refreshes and
   * refused jumps (no month) are on record but never used (the rule of `fx-store.ts`).
   */
  async function rateInUse(tx: Tx, a: HrCurrency, b: HrCurrency): Promise<FxQuote | null> {
    const [row] = await tx
      .select()
      .from(hrFxRates)
      .where(
        and(
          or(
            and(eq(hrFxRates.base, a), eq(hrFxRates.quote, b)),
            and(eq(hrFxRates.base, b), eq(hrFxRates.quote, a)),
          ),
          or(isNotNull(hrFxRates.monthId), eq(hrFxRates.source, "manual")),
        ),
      )
      .orderBy(desc(hrFxRates.createdAt), desc(hrFxRates.id))
      .limit(1);
    return row ? toQuote(row, await timeZone(tx)) : null;
  }

  /** A month's frozen quote of the pair (either orientation), read under the lens by the caller. */
  async function frozenRate(tx: Tx, period: string, a: HrCurrency, b: HrCurrency): Promise<FxQuote | null> {
    const [month] = await tx
      .select({ snapshot: hrMonths.snapshot })
      .from(hrMonths)
      .where(eq(hrMonths.period, period))
      .limit(1);
    const raw = (month?.snapshot as { quotes?: unknown } | null | undefined)?.quotes;
    const quotes = z.array(FxQuote).safeParse(raw ?? []);
    if (!quotes.success) return null;
    return (
      quotes.data.find((q) => (q.base === a && q.quote === b) || (q.base === b && q.quote === a)) ?? null
    );
  }

  return {
    decideManager,
    decideReader,

    async offerFor(tx, p) {
      const settings = await readHrSettingsRow(tx);
      if (!settings?.agentId || settings.agentId !== p.agentId) return null;
      // WR-02: no HR tool for someone the REST surface refuses (HR off for them, the module deny included).
      if (!(await decideReader(tx, p.askerUserId))) return null;
      return { manager: await decideManager(tx, p.askerUserId) };
    },

    async isHrAgent(tx, agentId) {
      const settings = await readHrSettingsRow(tx);
      if (!settings?.agentId || settings.agentId !== agentId) return false;
      return (await liveHrAgentId(tx, settings.agentId)) === agentId;
    },

    async me(tx, asker) {
      if (!asker.dm) return no("personal_dm_only");
      // Always as the asker themselves (no lens): My HR is their own record.
      const me = await hrMe(tx, asker.userId);
      if (!me.person) return ok(NO_RECORD_TEXT, false);
      return ok(meText(me, await groupNames(tx)), true);
    },

    async people(tx, asker, body) {
      if (!(await decideManager(tx, asker.userId))) return no("manager_only");
      return withHrLens(tx, perms, asker.userId, async () => {
        const groups = await groupNames(tx);
        const all = await listPeople(tx);
        const filtered = all.filter(
          (p) =>
            (body.groupId === undefined || p.groupIds.includes(body.groupId)) &&
            (body.status === undefined || p.status === body.status),
        );
        // D-36: outside a 1:1 DM only counts, and a name query never narrows them (it would confirm a name).
        if (!asker.dm) return ok(peopleCountsText(filtered, groups), false);
        const q = body.query?.toLowerCase();
        const shown = q ? filtered.filter((p) => p.displayName.toLowerCase().includes(q)) : filtered;
        return ok(peopleText(shown, groups), true);
      });
    },

    async person(tx, asker, body) {
      if (!asker.dm) return no("personal_dm_only");
      const manager = await decideManager(tx, asker.userId);
      return asAsker(tx, asker, manager, async () => {
        const row = await subject(tx, asker, manager, body.personId);
        const person = row ? await getPerson(tx, row.id) : null;
        if (!person) return no("not_found");
        const terms = await listTerms(tx, person.id);
        return ok(
          personText({
            person,
            groups: await groupNames(tx),
            currentTerms: termsInForce(terms, await hrToday(tx)),
            payments: await personPayments(tx, person.id, PERSON_PAYMENTS),
          }),
          true,
        );
      });
    },

    async month(tx, asker, body) {
      const period = body.period ?? currentPeriod(await timeZone(tx), new Date());
      const manager = await decideManager(tx, asker.userId);
      if (manager) {
        return withHrLens(tx, perms, asker.userId, async () => {
          const [row] = await tx.select().from(hrMonths).where(eq(hrMonths.period, period)).limit(1);
          if (!row || row.output === null) return ok(noMonthText(period), false);
          if (!asker.dm) {
            // WR-05: what the conversation's readers may see (never a lone person's pay, never a total a payee could
            // subtract their own pay from).
            const audience = await summaryAudience(tx, perms, asker.conversationId ?? null);
            const summary = await summarizeMonth(tx, row, audience === "one_manager" ? "managers" : audience);
            return ok(monthSummaryText({ period, status: row.status, fields: summary.fields }), false);
          }
          return ok(monthManagerText(await monthView(tx, period)), true);
        });
      }
      if (!asker.dm) return no("personal_dm_only");
      // A member reads no month (managers only): their own confirmed lines of the period are what they may see.
      const own = await ownPerson(tx, asker.userId);
      if (!own) return ok(NO_RECORD_TEXT, false);
      const history = await personHistory(tx, own.id);
      return ok(monthOwnText(period, history.periods.find((p) => p.period === period) ?? null), true);
    },

    async history(tx, asker, body) {
      if (!asker.dm) return no("personal_dm_only");
      const manager = await decideManager(tx, asker.userId);
      return asAsker(tx, asker, manager, async () => {
        let row: PersonRow | null;
        if (body.personId === undefined) {
          row = await ownPerson(tx, asker.userId);
          if (!row) return ok(NO_RECORD_TEXT, false);
        } else {
          row = await subject(tx, asker, manager, body.personId);
          if (!row) return no("not_found");
        }
        const history = await personHistory(tx, row.id);
        return ok(historyText(row.displayName, history, body.months ?? HISTORY_MONTHS_DEFAULT), true);
      });
    },

    async calc(tx, asker, body) {
      if (!asker.dm) return no("personal_dm_only");
      const manager = await decideManager(tx, asker.userId);
      return asAsker(tx, asker, manager, async () => {
        const row = await subject(tx, asker, manager, body.personId);
        if (!row) return no("not_found");
        const period = body.period ?? currentPeriod(await timeZone(tx), new Date());
        const loaded = await personInput(tx, row, period);
        if (!loaded) return no("no_terms");
        const result = computeFor(loaded.input, loaded.own);
        if (result.lines.length === 0 && result.withoutTerms) return no("no_terms");
        return ok(
          calcText({ name: row.displayName, period, lines: result.lines, anomalies: result.anomalies }),
          true,
        );
      });
    },

    async simulate(tx, asker, body) {
      if (!asker.dm) return no("personal_dm_only");
      const manager = await decideManager(tx, asker.userId);
      return asAsker(tx, asker, manager, async () => {
        const row = await subject(tx, asker, manager, body.personId);
        if (!row) return no("not_found");
        const period = body.period ?? currentPeriod(await timeZone(tx), new Date());
        const loaded = await personInput(tx, row, period);
        if (!loaded) return no("no_terms");
        const { first, last } = periodBounds(period);
        const own: HrEnginePerson = { ...loaded.own };

        if (body.terms) {
          const t = body.terms;
          let amountMinor: number | null = null;
          if (t.basis !== "invoice") {
            try {
              amountMinor = parseAmountMinor(t.amount, t.currency);
            } catch {
              return no("invalid");
            }
          }
          const inForce = termsInForce(own.terms, last);
          // A hypothetical row appended to the timeline (it wins from its date); raise rules are left out so the
          // what-if shows exactly the terms asked about. Never stored.
          const hypothetical: HrTerms = {
            id: randomUUID(),
            personId: own.personId,
            effectiveFrom: t.effectiveFrom ?? first,
            basis: t.basis,
            amountMinor,
            currency: t.currency,
            perKmMinor: null,
            routeId: inForce?.routeId ?? null,
            paidVacations: inForce?.paidVacations ?? false,
            paidHolidays: inForce?.paidHolidays ?? false,
            timePolicy: inForce?.timePolicy ?? null,
            reason: "",
            corrects: null,
            fromRaiseRuleId: null,
            raiseStepOn: null,
            createdBy: null,
            createdByAgentId: null,
            createdAt: new Date().toISOString(),
          };
          own.terms = [...own.terms, hypothetical];
          own.rules = [];
        }

        if (body.inputs) {
          const i = body.inputs;
          const base: HrMonthlyInputs = own.inputs ?? {
            personId: own.personId,
            period,
            days: [],
            hours: [],
            units: [],
            absences: [],
            missedDays: null,
            invoice: null,
          };
          const whole = (quantity: string) => [{ from: first, to: last, quantity }];
          own.inputs = {
            ...base,
            ...(i.days !== undefined ? { days: whole(i.days) } : {}),
            ...(i.hours !== undefined ? { hours: whole(i.hours) } : {}),
            ...(i.units !== undefined ? { units: whole(i.units) } : {}),
            ...(i.missedDays !== undefined ? { missedDays: i.missedDays } : {}),
          };
        }

        let result: ReturnType<typeof computeFor>;
        try {
          result = computeFor(loaded.input, own);
        } catch {
          return no("invalid");
        }
        if (result.lines.length === 0 && result.withoutTerms) return no("no_terms");
        return ok(
          simulateText({ name: row.displayName, period, lines: result.lines, anomalies: result.anomalies }),
          true,
        );
      });
    },

    async convert(tx, asker, body) {
      if (body.from === body.to) return no("invalid");
      let amountMinor: number;
      try {
        amountMinor = parseAmountMinor(body.amount, body.from);
      } catch {
        return no("invalid");
      }
      let quote: FxQuote | null = null;
      // A month's frozen rate is a manager's read (months are managers' rows); anyone else gets the rate in use.
      if (body.period && (await decideManager(tx, asker.userId))) {
        const period = body.period;
        quote = await withHrLens(tx, perms, asker.userId, () => frozenRate(tx, period, body.from, body.to));
      }
      quote ??= await rateInUse(tx, body.from, body.to);
      if (!quote) return no("fx_unavailable");
      let converted: ReturnType<typeof convertMinor>;
      try {
        converted = convertMinor(amountMinor, body.from, body.to, quote);
      } catch {
        return no("fx_unavailable");
      }
      return ok(
        convertText({
          amountMinor,
          from: body.from,
          to: body.to,
          resultMinor: converted.amountMinor,
          operation: converted.operation,
          quote,
        }),
        false,
      );
    },

    async propose(tx, asker, body, ctx) {
      // 07.20-14 (RD-08): the clock and time-off kinds first; their own rules decide who may ask (`agent-time.ts`).
      const time = HrTimeProposal.safeParse(body.change);
      if (time.success)
        return timeAgent.propose(tx, asker, time.data, { turn: ctx.turn, tainted: ctx.tainted });
      if (!(await decideManager(tx, asker.userId))) return no("manager_only");
      if (!asker.dm) return no("personal_dm_only");
      const parsed = HrChange.safeParse(body.change);
      if (!parsed.success) return no("invalid");
      const change = parsed.data;
      // ADR-0037: an invoice may cite only a file this turn reads (never another conversation's).
      if (change.kind === "invoice.set" && change.attachmentId) {
        if (!(await ctx.attachmentReadable(change.attachmentId))) return no("invalid");
      }
      return withHrLens(tx, perms, asker.userId, async () => {
        const personId = changePersonId(change);
        if (personId && !(await findPerson(tx, personId))) return no("not_found");
        if (change.kind === "raise_step.approve" && !(await dueStepFor(tx, change))) return no("invalid");
        const words = await describeChange(tx, change);
        const { approvalId } = await createHrProposal(core, tx, hrApprovals(core), {
          turn: ctx.turn,
          change,
          tainted: ctx.tainted,
        });
        const text = `Proposed: ${words.sentence}. A manager confirms it on the card.`;
        return { ok: true, text: text.slice(0, HR_TOOL_LIMITS.textMaxChars), personal: true, approvalId };
      });
    },

    async ask(tx, asker, body, ctx) {
      const refuse = (code: HrToolRefusal) => ({ answer: no(code), claimed: false });
      if (!(await decideManager(tx, asker.userId))) return refuse("manager_only");
      if (!asker.dm) return refuse("personal_dm_only");
      if (ctx.tainted) return refuse("tainted");
      if ((await ctx.asksSoFar()) >= HR_TOOL_LIMITS.askPerTurn) return refuse("limit_reached");
      return withHrLens(tx, perms, asker.userId, async () => {
        const person = await findPerson(tx, body.personId);
        if (!person) return refuse("not_found");
        if (!person.userId || !(await isActiveMember(tx, person.userId))) return refuse("no_account");
        const refusal = await ctx.claim();
        if (refusal) return { answer: no(refusal), claimed: true };
        await askPerson(core, tx, {
          personId: person.id,
          targetUserId: person.userId,
          askedByUserId: asker.userId,
          agentId: ctx.agentId,
          eventId: ctx.eventId,
          text: body.question,
        });
        const text =
          `I sent your question to ${person.displayName} in their private chat with me, marked as asked by you. ` +
          "Their answer will come in that chat.";
        return { answer: ok(text.slice(0, HR_TOOL_LIMITS.textMaxChars), true), claimed: true };
      });
    },

    time: (tx, asker, body) => timeAgent.time(tx, asker, body),
    absences: (tx, asker, body) => timeAgent.absences(tx, asker, body),
    profile: (tx, asker, body, ctx) => profileAgent.profile(tx, asker, body, ctx),

    async fxRate(tx, asker, body) {
      if (body.from === body.to) return no("invalid");
      if (!body.refresh) {
        const quote = await rateInUse(tx, body.from, body.to);
        return quote ? ok(fxRateText({ quote, fresh: false }), false) : no("fx_unavailable");
      }
      if (!(await decideManager(tx, asker.userId))) return no("manager_only");
      return withHrLens(tx, perms, asker.userId, async () => {
        const settings = await readHrSettings(tx);
        const route = (await liveRoutes(tx)).find(
          (r) =>
            fundsInOtherCurrency(r) &&
            r.fxSource !== null &&
            r.fxSource !== "manual" &&
            ((r.payCurrency === body.from && r.fundingCurrency === body.to) ||
              (r.payCurrency === body.to && r.fundingCurrency === body.from)),
        );
        if (!route) return no("fx_unavailable");
        try {
          const fresh = await refreshRate(core, tx, {
            routeId: route.id,
            deviationPercent: settings.fxDeviationPercent,
          });
          const quote = {
            base: fresh.rate.base,
            quote: fresh.rate.quote,
            rate: fresh.rate.rate,
            label: quoteLabel(fresh.rate.source, new Date(fresh.rate.rateAt), settings.timeZone),
          };
          return ok(fxRateText({ quote, fresh: true, deviation: fresh.deviation }), false);
        } catch (err) {
          // The source failed or answered nothing usable: nothing is guessed (D-07).
          if (err instanceof HttpError) return no("fx_unavailable");
          throw err;
        }
      });
    },
  };
}
