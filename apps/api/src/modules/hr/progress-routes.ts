import {
  type HrFundingProgress,
  HrMarkProblem,
  HrMarkProblemResult,
  type HrMarkRef,
  HrMonthProgress,
  HrMonthReopened,
  HrMyPayouts,
  type HrPayoutProgress,
  IdParams,
  Period,
} from "@ocw/contracts";
import { approvalRequests, hrFundings, hrMonths, hrPayouts, hrPayRoutes, hrPeople, type Tx } from "@ocw/db";
import { and, eq, inArray, ne, or, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { type App, type Core, tenant } from "../../core";
import { conflict, forbidden, HttpError, notFound } from "../../lib/errors";
import { loadDirectory } from "../chat";
import { orgResource, type PermissionService } from "../organization";
import { requireHrManager, userOf, withHrLens } from "./access";
import { monthImported, requestBuild } from "./build";
import {
  cardTopics,
  type FundingRow,
  fundingOpen,
  fundingOperator,
  fundingRequestId,
  fundingStage,
  liveRowsOfMonth,
  operatorPeriods,
  type PayoutRow,
  payoutOpen,
  touchStepCards,
} from "./hr-cards";
import { HR_FUNDING_MARK_KIND, HR_PAYOUT_MARK_KIND, monthProgress } from "./mark-kinds";
import { hrApprovals } from "./payouts";

/**
 * Phase 07.19 (D-05, D-26, D-27, D-38, D-39, PD-13; ADR-0054): following and correcting a confirmed month's money.
 *
 * - "There is a problem" (`POST /hr/payouts/:id/problem`, `/hr/fundings/:id/problem` with a note): only the row's
 *   operator of its current step. The pending mark is denied with the note through the approval service (the note
 *   stays on the request, audited as its length: the kinds are private), the row turns `problem` with the note for
 *   the managers, a fresh request opens so the operator can still mark it, the step card updates in place and
 *   `hr.payout_problem` / `hr.funding_problem` is audited with ids only.
 * - `GET /hr/months/:period/progress` (managers, under the HR lens): per route, the funding (payer → intermediary)
 *   apart from the payouts (→ each person), `done`/`total` over the payouts. Only the live (current confirmation's)
 *   rows. 07.21 (D-24, PD-10): `received` = how many of the paid payouts whose person has an account (only they are
 *   asked, D-06) the recipient confirmed, and each payout's receipt state, account and image flag.
 * - `GET /hr/payouts/mine` (any member, as themselves): the route steps where they pay or relay, with the marks they
 *   may decide now (the same `POST /approvals/:id/decision` as the cards).
 * - `POST /hr/months/:id/reopen` (managers, D-38): only a `confirmed` (or `paying`) month where no money moved: no
 *   payout paid, no funding sent or received (else a 409). A reported problem is not money moved (07.19 review WR-04):
 *   "the amount is wrong" is exactly what a reopen fixes. Its fundings and payouts turn void,
 *   their pending marks close as gone (`month_reopened`), the month goes back to `draft` and its rebuild is queued
 *   (`requestBuild`: the job proposes it again with a fresh card; the next Confirm is the next confirmation). The step
 *   cards in the operators' DMs are re-announced after commit by the platform (a manager does not read those DMs).
 *   Audited `hr.month_reopened` with ids and counts. Locks (07.19 review WR-03): the marks' order (requests, streams,
 *   fundings and payouts, the month last), then everything is re-checked; a row that changed meanwhile is 409
 *   `month_changed` (try again), never a lock cycle.
 */
export function registerHrProgressRoutes(app: App, core: Core, perms: PermissionService): void {
  const tags = ["hr"];
  const user = { config: { authz: "user" as const }, onRequest: core.identity.requireUser };

  /** One tenant transaction with `hr.read` asserted first; the rows are then read as the caller (RLS). */
  const withHr = <T>(req: FastifyRequest, fn: (tx: Tx) => Promise<T>): Promise<T> =>
    core.db.withTenant(tenant(req), async (tx) => {
      await perms.assertCan(req, tx, "hr.read", orgResource());
      return fn(tx);
    });

  /** Denies the open request with the note (when it is still pending) and opens a fresh one for the same row. */
  async function reopenMark(
    tx: Tx,
    p: { kind: string; resourceId: string; requestId: string | null; userId: string; note: string },
  ) {
    const approvals = hrApprovals(core);
    if (p.requestId) {
      const [open] = await tx
        .select({ status: approvalRequests.status, actionHash: approvalRequests.actionHash })
        .from(approvalRequests)
        .where(eq(approvalRequests.id, p.requestId))
        .limit(1);
      if (open?.status === "pending") {
        await approvals
          .decide(tx, {
            id: p.requestId,
            deciderUserId: p.userId,
            outcome: "denied",
            actionHash: open.actionHash,
            note: p.note,
          })
          .catch((err: unknown) => {
            // An expired request cannot be decided any more: the fresh one replaces it all the same.
            if ((err as { code?: string }).code !== "approval_expired") throw err;
          });
      }
    }
    return approvals.request(tx, {
      kind: p.kind,
      resourceId: p.resourceId,
      requestedByAgentId: null,
      requestedForUserId: null,
      eventId: null,
    });
  }

  app.post(
    "/hr/payouts/:id/problem",
    {
      ...user,
      schema: { tags, params: IdParams, body: HrMarkProblem, response: { 200: HrMarkProblemResult } },
    },
    async (req) =>
      withHr(req, async (tx) => {
        const userId = userOf(req);
        const [payout] = await tx
          .select()
          .from(hrPayouts)
          .where(eq(hrPayouts.id, req.params.id))
          .for("update");
        if (!payout) throw notFound("Payout not found", "payout_not_found");
        if (payout.operatorUserId !== userId) {
          throw forbidden("Only the person who pays it can report a problem", "not_operator");
        }
        if (!payoutOpen(payout)) throw conflict("This payout is no longer open", "payout_not_open");
        await core.realtime.lockStreams(tx, [
          ...(await cardTopics(tx, [payout.cardMessageId])),
          `user:${userId}`,
        ]);
        const fresh = await reopenMark(tx, {
          kind: HR_PAYOUT_MARK_KIND,
          resourceId: payout.id,
          requestId: payout.requestId,
          userId,
          note: req.body.note,
        });
        await tx
          .update(hrPayouts)
          .set({ status: "problem", problemNote: req.body.note, requestId: fresh.id, updatedAt: sql`now()` })
          .where(eq(hrPayouts.id, payout.id));
        await monthProgress(tx, payout.monthId);
        await touchStepCards(tx, core, [payout.cardMessageId]);
        await core.audit.record(tx, {
          action: "hr.payout_problem",
          resourceType: "hr_payout",
          resourceId: payout.id,
          metadata: {
            payoutId: payout.id,
            monthId: payout.monthId,
            routeId: payout.routeId,
            approvalId: fresh.id,
            deniedApprovalId: payout.requestId,
          },
        });
        return {
          id: payout.id,
          status: "problem" as const,
          approvalId: fresh.id,
          actionHash: fresh.actionHash,
        };
      }),
  );

  app.post(
    "/hr/fundings/:id/problem",
    {
      ...user,
      schema: { tags, params: IdParams, body: HrMarkProblem, response: { 200: HrMarkProblemResult } },
    },
    async (req) =>
      withHr(req, async (tx) => {
        const userId = userOf(req);
        const [funding] = await tx
          .select()
          .from(hrFundings)
          .where(eq(hrFundings.id, req.params.id))
          .for("update");
        if (!funding) throw notFound("Funding not found", "funding_not_found");
        if (fundingOperator(funding) !== userId) {
          throw forbidden("Only the person who marks this step can report a problem", "not_operator");
        }
        if (funding.totalMinor === null || !fundingOpen(funding)) {
          throw conflict("This funding is not open", "funding_not_open");
        }
        const stage = fundingStage(funding);
        const card = stage === "send" ? funding.sendCardMessageId : funding.receiveCardMessageId;
        await core.realtime.lockStreams(tx, [...(await cardTopics(tx, [card])), `user:${userId}`]);
        const fresh = await reopenMark(tx, {
          kind: HR_FUNDING_MARK_KIND,
          resourceId: funding.id,
          requestId: fundingRequestId(funding),
          userId,
          note: req.body.note,
        });
        const requestColumn: Partial<FundingRow> =
          stage === "send" ? { sendRequestId: fresh.id } : { receiveRequestId: fresh.id };
        await tx
          .update(hrFundings)
          .set({ status: "problem", problemNote: req.body.note, ...requestColumn, updatedAt: sql`now()` })
          .where(eq(hrFundings.id, funding.id));
        await monthProgress(tx, funding.monthId);
        await touchStepCards(tx, core, [card]);
        await core.audit.record(tx, {
          action: "hr.funding_problem",
          resourceType: "hr_funding",
          resourceId: funding.id,
          metadata: {
            fundingId: funding.id,
            monthId: funding.monthId,
            routeId: funding.routeId,
            stage,
            approvalId: fresh.id,
            deniedApprovalId: fundingRequestId(funding),
          },
        });
        return {
          id: funding.id,
          status: "problem" as const,
          approvalId: fresh.id,
          actionHash: fresh.actionHash,
        };
      }),
  );

  // -------------------------------------------------------------- progress, my payouts, reopen

  const asManager = <T>(req: FastifyRequest, fn: (tx: Tx) => Promise<T>): Promise<T> =>
    withHr(req, async (tx) => {
      await requireHrManager(perms, req, tx);
      return withHrLens(tx, perms, userOf(req), () => fn(tx));
    });

  app.get(
    "/hr/months/:period/progress",
    {
      ...user,
      schema: { tags, params: z.strictObject({ period: Period }), response: { 200: HrMonthProgress } },
    },
    async (req) => asManager(req, (tx) => monthProgressView(tx, req.params.period)),
  );

  app.get("/hr/payouts/mine", { ...user, schema: { tags, response: { 200: HrMyPayouts } } }, async (req) =>
    withHr(req, (tx) => myPayouts(tx, userOf(req))),
  );

  app.post(
    "/hr/months/:id/reopen",
    { ...user, schema: { tags, params: IdParams, response: { 200: HrMonthReopened } } },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx, afterCommit) => {
        await perms.assertCan(req, tx, "hr.read", orgResource());
        await requireHrManager(perms, req, tx);
        const out = await withHrLens(tx, perms, userOf(req), () => reopenMonth(tx, req.params.id));
        // The step cards live in the operators' DMs: re-announced by the platform once the reopen is committed.
        const organizationId = tenant(req).organizationId;
        afterCommit(async () => {
          try {
            await core.db.withTenant({ organizationId, userId: null }, (sys) =>
              touchStepCards(sys, core, out.cards),
            );
          } catch (err) {
            core.log.warn(
              { err: (err as Error).name, monthId: out.view.monthId },
              "hr reopen card refresh failed",
            );
          }
        });
        return out.view;
      }),
  );

  /** The month's live rows, their mark requests and their operators (`reopenMonth`). */
  async function liveOfMonth(tx: Tx, monthId: string) {
    const { fundings, payouts } = await liveRowsOfMonth(tx, monthId);
    const requests = [
      ...fundings.flatMap((f) => [f.sendRequestId, f.receiveRequestId]),
      ...payouts.map((p) => p.requestId),
    ].filter((id): id is string => id !== null);
    const operators = [
      ...fundings.flatMap((f) => [f.payerUserId, f.intermediaryUserId]),
      ...payouts.map((p) => p.operatorUserId),
    ].filter((id): id is string => id !== null);
    return { fundings, payouts, requests: [...new Set(requests)].sort(), operators };
  }

  async function reopenMonth(
    tx: Tx,
    monthId: string,
  ): Promise<{ view: HrMonthReopened; cards: Array<string | null> }> {
    const notConfirmed = (status: string) => status === "draft" || status === "proposed";
    const [peek] = await tx.select().from(hrMonths).where(eq(hrMonths.id, monthId)).limit(1);
    if (!peek) throw notFound("Month not found", "month_not_found");
    // 07.21 (D-25, PD-12): imported history stays closed, before any lock or change.
    if (peek.importedAt !== null) throw monthImported();
    if (notConfirmed(peek.status)) throw conflict("This month is not confirmed", "month_not_confirmed");
    // WR-03: the locks in the order a mark takes them (Pitfall 5: request → streams → payout/funding → month), never the
    // month first, so a reopen racing an operator's click waits instead of deadlocking.
    const seen = await liveOfMonth(tx, peek.id);
    if (seen.requests.length > 0) {
      await tx
        .select({ id: approvalRequests.id })
        .from(approvalRequests)
        .where(inArray(approvalRequests.id, seen.requests))
        .orderBy(approvalRequests.id)
        .for("update");
    }
    await core.realtime.lockStreams(
      tx,
      [...new Set(seen.operators)].sort().map((id) => `user:${id}`),
    );
    await tx
      .select({ id: hrFundings.id })
      .from(hrFundings)
      .where(and(eq(hrFundings.monthId, peek.id), ne(hrFundings.status, "void")))
      .orderBy(hrFundings.id)
      .for("update");
    await tx
      .select({ id: hrPayouts.id })
      .from(hrPayouts)
      .where(and(eq(hrPayouts.monthId, peek.id), ne(hrPayouts.status, "void")))
      .orderBy(hrPayouts.id)
      .for("update");
    const [month] = await tx.select().from(hrMonths).where(eq(hrMonths.id, monthId)).for("update");
    if (!month) throw notFound("Month not found", "month_not_found");
    if (notConfirmed(month.status)) throw conflict("This month is not confirmed", "month_not_confirmed");
    // Re-read under the locks: a mark or a problem that committed meanwhile is seen now.
    const { fundings, payouts, requests, operators } = await liveOfMonth(tx, month.id);
    const locked = new Set(seen.requests);
    if (requests.some((id) => !locked.has(id)) || operators.some((id) => !seen.operators.includes(id))) {
      throw conflict("This month changed while it was being reopened; try again", "month_changed");
    }
    // WR-04: a reported problem is not money moved; a paid payout or a sent (or received) funding is.
    const moved =
      (month.status !== "confirmed" && month.status !== "paying") ||
      fundings.some((f) => f.sentAt !== null || f.status === "sent" || f.status === "received") ||
      payouts.some((p) => p.paidAt !== null || p.status === "paid");
    if (moved) {
      throw new HttpError(
        409,
        "month_has_payments",
        "Money already moved for this month; it can no longer be reopened",
      );
    }
    await tx
      .update(hrFundings)
      .set({ status: "void", updatedAt: sql`now()` })
      .where(and(eq(hrFundings.monthId, month.id), ne(hrFundings.status, "void")));
    await tx
      .update(hrPayouts)
      .set({ status: "void", updatedAt: sql`now()` })
      .where(and(eq(hrPayouts.monthId, month.id), ne(hrPayouts.status, "void")));
    await hrApprovals(core).closeGone(tx, { ids: requests });
    await tx
      .update(hrMonths)
      .set({ status: "draft", updatedAt: sql`now()` })
      .where(eq(hrMonths.id, month.id));
    await core.audit.record(tx, {
      action: "hr.month_reopened",
      resourceType: "hr_month",
      resourceId: month.id,
      metadata: {
        monthId: month.id,
        period: month.period,
        confirmationSeq: month.confirmationSeq,
        fundings: fundings.length,
        payouts: payouts.length,
        closedApprovals: requests.length,
      },
    });
    await requestBuild(core, tx, month.period, "manual");
    return {
      view: {
        monthId: month.id,
        period: month.period,
        status: "draft",
        voided: { fundings: fundings.length, payouts: payouts.length },
      },
      cards: [
        ...fundings.flatMap((f) => [f.sendCardMessageId, f.receiveCardMessageId]),
        ...payouts.map((p) => p.cardMessageId),
      ],
    };
  }
}

const iso = (v: string | Date | null): string | null => (v === null ? null : new Date(v).toISOString());

function fundingProgress(f: FundingRow): HrFundingProgress {
  return {
    id: f.id,
    status: f.status,
    currency: f.currency as HrFundingProgress["currency"],
    counterValueMinor: f.counterValueMinor,
    commissionMinor: f.commissionMinor,
    totalMinor: f.totalMinor,
    sentAt: iso(f.sentAt),
    receivedAt: iso(f.receivedAt),
    problemNote: f.problemNote,
  };
}

/** `hasAccount` only where the reader may know it (managers, under the lens); an operator's list leaves it out. */
function payoutProgress(p: PayoutRow, hasAccount?: boolean): HrPayoutProgress {
  return {
    id: p.id,
    payeeLabel: p.payeeLabel,
    amountMinor: p.amountMinor,
    currency: p.currency as HrPayoutProgress["currency"],
    status: p.status,
    paidAt: iso(p.paidAt),
    problemNote: p.problemNote,
    // 07.21 (D-24, PD-10): the recipient's answer and note (only the managers and the operator read these lists).
    receiptStatus: p.receiptStatus,
    receivedAt: iso(p.receivedAt),
    receiptNote: p.receivedNote,
    ...(hasAccount === undefined ? {} : { hasAccount }),
    hasReceiptImage: p.receiptAttachmentId !== null,
  };
}

/** 07.21 (D-24): the people of `personIds` who have an account (read under the HR lens). */
async function peopleWithAccount(tx: Tx, personIds: readonly string[]): Promise<Set<string>> {
  if (personIds.length === 0) return new Set();
  const rows = await tx
    .select({ id: hrPeople.id, userId: hrPeople.userId })
    .from(hrPeople)
    .where(inArray(hrPeople.id, [...new Set(personIds)]));
  return new Set(rows.filter((r) => r.userId !== null).map((r) => r.id));
}

/** "received x of n": the paid payouts whose person has an account (only they are asked), and how many said Yes. */
export function receivedCounts(
  payouts: ReadonlyArray<Pick<PayoutRow, "personId" | "status" | "receiptStatus">>,
  withAccount: ReadonlySet<string>,
): { done: number; total: number } {
  const asked = payouts.filter((p) => p.status === "paid" && withAccount.has(p.personId));
  return { done: asked.filter((p) => p.receiptStatus === "received").length, total: asked.length };
}

const byLabel = (a: PayoutRow, b: PayoutRow) =>
  a.payeeLabel < b.payeeLabel ? -1 : a.payeeLabel > b.payeeLabel ? 1 : a.id < b.id ? -1 : 1;

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

type RouteFacts = { name: string; kind: "direct" | "via_intermediary" | "invoice" };

async function routesById(tx: Tx, ids: readonly string[]): Promise<Map<string, RouteFacts>> {
  if (ids.length === 0) return new Map();
  const rows = await tx
    .select({ id: hrPayRoutes.id, name: hrPayRoutes.name, kind: hrPayRoutes.kind })
    .from(hrPayRoutes)
    .where(inArray(hrPayRoutes.id, [...ids]));
  return new Map(rows.map((r) => [r.id, { name: r.name, kind: r.kind }]));
}

/** `GET /hr/months/:period/progress` (under the HR lens): see the file comment. */
async function monthProgressView(tx: Tx, period: string): Promise<HrMonthProgress> {
  const [month] = await tx.select().from(hrMonths).where(eq(hrMonths.period, period)).limit(1);
  if (!month) throw notFound("Month not found", "month_not_found");
  const { fundings, payouts } = await liveRowsOfMonth(tx, month.id);
  const ids = [...new Set([...fundings.map((f) => f.routeId), ...payouts.map((p) => p.routeId)])];
  const routes = await routesById(tx, ids);
  const withAccount = await peopleWithAccount(
    tx,
    payouts.map((p) => p.personId),
  );
  const nameOf = (id: string) => routes.get(id)?.name ?? "Route";
  const list = ids
    .sort((a, b) => cmp(nameOf(a), nameOf(b)) || cmp(a, b))
    .slice(0, 100)
    .map((id) => {
      const funding = fundings.find((f) => f.routeId === id);
      const operated = payouts.filter((p) => p.routeId === id).sort(byLabel);
      return {
        routeId: id,
        name: nameOf(id).slice(0, 80),
        kind: routes.get(id)?.kind ?? ("direct" as const),
        funding: funding ? fundingProgress(funding) : null,
        payouts: operated.slice(0, 1000).map((p) => payoutProgress(p, withAccount.has(p.personId))),
        done: operated.filter((p) => p.status === "paid").length,
        total: operated.length,
        received: receivedCounts(operated, withAccount),
      };
    });
  return { monthId: month.id, period: month.period, status: month.status, routes: list };
}

/** `GET /hr/payouts/mine` (as the caller, RLS): see the file comment. */
async function myPayouts(tx: Tx, userId: string): Promise<HrMyPayouts> {
  const fundings = await tx
    .select()
    .from(hrFundings)
    .where(
      and(
        ne(hrFundings.status, "void"),
        or(eq(hrFundings.payerUserId, userId), eq(hrFundings.intermediaryUserId, userId)),
      ),
    );
  const payouts = await tx
    .select()
    .from(hrPayouts)
    .where(and(ne(hrPayouts.status, "void"), eq(hrPayouts.operatorUserId, userId)));
  const keys = new Map<string, { monthId: string; routeId: string }>();
  for (const r of [...fundings, ...payouts]) {
    keys.set(`${r.monthId}:${r.routeId}`, { monthId: r.monthId, routeId: r.routeId });
  }
  if (keys.size === 0) return { steps: [] };
  const periods = await operatorPeriods(
    tx,
    [...keys.values()].map((k) => k.monthId),
  );
  const routes = await routesById(tx, [...new Set([...keys.values()].map((k) => k.routeId))]);
  // The other side of each funding by its member name (the card says the same, 07.19-14), read once.
  const dir = fundings.length > 0 ? await loadDirectory(tx) : null;
  const nameOf = (id: string | null) => (id ? (dir?.users.get(id)?.displayName ?? null) : null);
  const requestIds = [...fundings.map((f) => fundingRequestId(f)), ...payouts.map((p) => p.requestId)].filter(
    (id): id is string => id !== null,
  );
  const pending = new Map<string, string>(
    requestIds.length
      ? (
          await tx
            .select({ id: approvalRequests.id, actionHash: approvalRequests.actionHash })
            .from(approvalRequests)
            .where(
              and(
                inArray(approvalRequests.id, requestIds),
                eq(approvalRequests.status, "pending"),
                sql`${approvalRequests.expiresAt} > now()`,
              ),
            )
        ).map((r) => [r.id, r.actionHash])
      : [],
  );
  const steps: HrMyPayouts["steps"] = [];
  for (const { monthId, routeId } of keys.values()) {
    const period = periods.get(monthId);
    const route = routes.get(routeId);
    if (!period || !route) continue;
    const funding = fundings.find((f) => f.monthId === monthId && f.routeId === routeId) ?? null;
    const operated = payouts.filter((p) => p.monthId === monthId && p.routeId === routeId).sort(byLabel);
    const approvals: HrMarkRef[] = [];
    if (
      funding &&
      funding.totalMinor !== null &&
      fundingOperator(funding) === userId &&
      fundingOpen(funding)
    ) {
      const id = fundingRequestId(funding);
      const hash = id ? pending.get(id) : undefined;
      if (id && hash) {
        approvals.push({
          kind: fundingStage(funding) === "send" ? "funding_send" : "funding_receive",
          id: funding.id,
          approvalId: id,
          actionHash: hash,
        });
      }
    }
    for (const p of operated) {
      const hash = p.requestId && payoutOpen(p) ? pending.get(p.requestId) : undefined;
      if (p.requestId && hash)
        approvals.push({ kind: "payout", id: p.id, approvalId: p.requestId, actionHash: hash });
    }
    const relays = funding ? funding.intermediaryUserId === userId : route.kind === "via_intermediary";
    const counterpart = funding ? nameOf(relays ? funding.payerUserId : funding.intermediaryUserId) : null;
    steps.push({
      monthId,
      period,
      routeId,
      routeName: route.name.slice(0, 80),
      role: relays ? "intermediary" : "payer",
      counterpartLabel: counterpart ? counterpart.slice(0, 160) : null,
      funding: funding ? fundingProgress(funding) : null,
      payouts: operated.slice(0, 1000).map((p) => payoutProgress(p)),
      approvals: approvals.slice(0, 1001),
    });
  }
  steps.sort((a, b) => cmp(b.period, a.period) || cmp(a.routeName, b.routeName));
  return { steps: steps.slice(0, 200) };
}
