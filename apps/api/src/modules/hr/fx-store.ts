import {
  type FxQuote,
  type HrCurrency,
  type HrFxRate,
  type HrFxSource,
  type HrManualRateCreate,
  parseRational,
} from "@ocw/contracts";
import { hrFxRates, hrPayRoutes, hrQuestions, type Tx, tenantOf } from "@ocw/db";
import { and, desc, eq, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { egressFor } from "../../lib/egress";
import { HttpError } from "../../lib/errors";
import { fetchFxQuote, fxSourceUrls } from "./fx";
import { fundAwaitingRoute, hrApprovals } from "./payouts";
import { readHrSettingsRow } from "./settings";

/**
 * Phase 07.19 (D-07, D-08, D-12, PD-03, PD-22; ADR-0054): the rates a month uses, stored and frozen.
 *
 * For every live route funded in another currency than it pays, `monthQuotes` picks, in order: the latest manual rate
 * a manager entered for that route and month; else the rate already fetched for that route and month (a rebuild never
 * fetches again, so the card and the confirm see one rate); else ONE read of the route's source through the egress
 * guard, stored append-only with its raw payload, route and month. The quote carries a label rendered from the stored
 * rate time in the organization's time zone, so the snapshot recomputes without the clock.
 *
 * Nothing is guessed (T-07.19-11-01): a source that fails is a code; a source answer more than the settings'
 * `fx_deviation_percent` away from the pair's rate in use (the latest one a month used or a person entered) is stored
 * WITHOUT a month (on record, never used) and is the code `fx_deviation`. The build asks the route's payer.
 *
 * Audit rows carry ids and the source only (never a rate or an amount).
 */

export type FxRateRow = typeof hrFxRates.$inferSelect;
export type PayRouteRow = typeof hrPayRoutes.$inferSelect;

export type FxFailureCode =
  | "fx_unavailable"
  | "fx_invalid"
  | "fx_pair_unsupported"
  | "fx_manual_needed"
  | "fx_deviation";

export interface MonthQuotes {
  /** One frozen quote per funded route (deduplicated by id), ascending by id. */
  quotes: FxQuote[];
  /** The routes left without a rate, by route id. */
  failures: Array<{ routeId: string; code: FxFailureCode }>;
}

export const FX_SOURCE_NAMES: Record<HrFxSource, string> = {
  airwallex: "Airwallex",
  ecb: "ECB",
  manual: "Manual",
};
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * `Airwallex, 24 Dec 2026 09:00` in `timeZone`. The ECB publishes one reference rate per day, so its label is the day
 * only (`ECB, 24 Dec 2026`).
 */
export function quoteLabel(source: HrFxSource, rateAt: Date, timeZone: string): string {
  const zone = source === "ecb" ? "UTC" : timeZone;
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(rateAt);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? "";
  const day = `${Number(part("day"))} ${MONTHS[Number(part("month")) - 1]} ${part("year")}`;
  return source === "ecb"
    ? `${FX_SOURCE_NAMES[source]}, ${day}`
    : `${FX_SOURCE_NAMES[source]}, ${day} ${part("hour")}:${part("minute")}`;
}

/** A stored rate as the engine's frozen quote. */
export function toQuote(row: FxRateRow, timeZone: string): FxQuote {
  const rateAt = new Date(row.rateAt);
  return {
    id: row.id,
    base: row.base as HrCurrency,
    quote: row.quote as HrCurrency,
    rate: row.rate,
    source: row.source,
    rateAt: rateAt.toISOString(),
    label: quoteLabel(row.source, rateAt, timeZone),
  };
}

/** A stored rate as the API shows it (never the raw payload). */
export function toFxRate(row: FxRateRow): HrFxRate {
  return {
    id: row.id,
    base: row.base as HrCurrency,
    quote: row.quote as HrCurrency,
    rate: row.rate,
    source: row.source,
    rateAt: new Date(row.rateAt).toISOString(),
    fetchedAt: new Date(row.fetchedAt).toISOString(),
    evidenceUrl: row.evidenceUrl,
    enteredBy: row.enteredBy,
    routeId: row.routeId,
    monthId: row.monthId,
  };
}

/** Whether a route converts its pay total into another funding currency (D-05). */
export function fundsInOtherCurrency(
  route: Pick<PayRouteRow, "kind" | "payCurrency" | "fundingCurrency">,
): boolean {
  return (
    route.kind !== "invoice" && route.fundingCurrency !== null && route.fundingCurrency !== route.payCurrency
  );
}

/** The latest rate stored for (route, month) from `manual` (a person's) or from a source (a fetch). */
async function storedFor(
  tx: Tx,
  p: { routeId: string; monthId: string; manual: boolean },
): Promise<FxRateRow | null> {
  const [row] = await tx
    .select()
    .from(hrFxRates)
    .where(
      and(
        eq(hrFxRates.routeId, p.routeId),
        eq(hrFxRates.monthId, p.monthId),
        p.manual ? eq(hrFxRates.source, "manual") : ne(hrFxRates.source, "manual"),
      ),
    )
    .orderBy(desc(hrFxRates.createdAt), desc(hrFxRates.id))
    .limit(1);
  return row ?? null;
}

/**
 * The pair's rate in use: the latest stored row (either orientation when `either`) that a month used or a person
 * entered. Rates refused for jumping, and refreshes never frozen into a month, are on record but never a reference.
 */
async function rateInUse(
  tx: Tx,
  p: { base: string; quote: string; either: boolean },
): Promise<FxRateRow | null> {
  const exact = and(eq(hrFxRates.base, p.base), eq(hrFxRates.quote, p.quote));
  const swapped = and(eq(hrFxRates.base, p.quote), eq(hrFxRates.quote, p.base));
  const [row] = await tx
    .select()
    .from(hrFxRates)
    .where(
      and(
        p.either ? or(exact, swapped) : exact,
        or(isNotNull(hrFxRates.monthId), eq(hrFxRates.source, "manual")),
      ),
    )
    .orderBy(desc(hrFxRates.createdAt), desc(hrFxRates.id))
    .limit(1);
  return row ?? null;
}

/**
 * T-07.19-11-01: whether `fresh` is more than `percent` % away from `last` (compared in `fresh`'s orientation, exact
 * rationals: |a − b| / b > percent / 100).
 */
export function deviates(
  fresh: { base: string; rate: string },
  last: { base: string; rate: string },
  percent: string,
): boolean {
  const a = parseRational(fresh.rate);
  const stored = parseRational(last.rate);
  const b = last.base === fresh.base ? stored : { num: stored.den, den: stored.num };
  const p = parseRational(percent);
  // |a.num/a.den − b.num/b.den| / (b.num/b.den) > p.num / (p.den × 100)
  const diff = a.num * b.den - b.num * a.den;
  const abs = diff < 0n ? -diff : diff;
  return abs * p.den * 100n > p.num * a.den * b.num;
}

/**
 * The month's frozen quotes (see the file comment). Runs in the build job's user-less transaction. 07.19 review WR-12:
 * `fetched` set = the stored rates only, no network: a route still without one fails with the code the earlier
 * fetching pass gave it (`fx_unavailable` when that pass did not see the route).
 */
export async function monthQuotes(
  core: Pick<Core, "env" | "audit">,
  tx: Tx,
  p: {
    monthId: string;
    routes: readonly PayRouteRow[];
    settings: { timeZone: string; fxDeviationPercent: string };
    fetched?: MonthQuotes["failures"];
  },
): Promise<MonthQuotes> {
  const byId = new Map<string, FxQuote>();
  const failures: MonthQuotes["failures"] = [];
  const routes = [...p.routes]
    .filter((r) => r.archivedAt === null && fundsInOtherCurrency(r))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const route of routes) {
    const frozen =
      (await storedFor(tx, { routeId: route.id, monthId: p.monthId, manual: true })) ??
      (await storedFor(tx, { routeId: route.id, monthId: p.monthId, manual: false }));
    if (frozen) {
      byId.set(frozen.id, toQuote(frozen, p.settings.timeZone));
      continue;
    }
    if (p.fetched) {
      failures.push({
        routeId: route.id,
        code: p.fetched.find((f) => f.routeId === route.id)?.code ?? "fx_unavailable",
      });
      continue;
    }
    const fetched = await fetchAndStore(core, tx, route, {
      monthId: p.monthId,
      deviationPercent: p.settings.fxDeviationPercent,
    });
    if ("code" in fetched) failures.push({ routeId: route.id, code: fetched.code });
    else byId.set(fetched.row.id, toQuote(fetched.row, p.settings.timeZone));
  }
  const quotes = [...byId.values()].sort((a, b) => ((a.id ?? "") < (b.id ?? "") ? -1 : 1));
  return { quotes, failures };
}

/**
 * One read of the route's source. A quote within the deviation limit is stored for (route, month) when `monthId` is
 * given (frozen); a refresh (`monthId` null) and a jump are stored without a month. Returns the code of a failure.
 */
async function fetchAndStore(
  core: Pick<Core, "env" | "audit">,
  tx: Tx,
  route: PayRouteRow,
  p: { monthId: string | null; deviationPercent: string },
): Promise<{ row: FxRateRow; deviation: boolean } | { code: FxFailureCode }> {
  const funding = route.fundingCurrency as HrCurrency;
  if (route.fxSource === null || route.fxSource === "manual") return { code: "fx_manual_needed" };
  const res = await fetchFxQuote(egressFor(core.env), fxSourceUrls(core.env), {
    source: route.fxSource,
    pay: route.payCurrency as HrCurrency,
    funding,
  });
  if (!res.ok) return { code: res.code === "manual_source" ? "fx_manual_needed" : res.code };
  const last = await rateInUse(tx, { base: res.quote.base, quote: res.quote.quote, either: true });
  const deviation = last !== null && deviates(res.quote, last, p.deviationPercent);
  const [row] = await tx
    .insert(hrFxRates)
    .values({
      organizationId: tenantOf(tx).organizationId,
      base: res.quote.base,
      quote: res.quote.quote,
      rate: res.quote.rate,
      source: res.quote.source,
      rateAt: res.quote.rateAt,
      payload: res.payload,
      routeId: route.id,
      monthId: deviation ? null : p.monthId,
    })
    .returning();
  if (!row) throw new Error("hr fx rate insert returned no row");
  await core.audit.record(tx, {
    action: deviation ? "hr.fx_rate_refused" : "hr.fx_rate_stored",
    resourceType: "hr_fx_rate",
    resourceId: row.id,
    metadata: { rateId: row.id, routeId: route.id, monthId: p.monthId, source: row.source },
  });
  if (deviation && p.monthId !== null) return { code: "fx_deviation" };
  return { row, deviation };
}

/** Live routes, ascending by id (the build's input to `monthQuotes`). */
export async function liveRoutes(tx: Tx): Promise<PayRouteRow[]> {
  return tx.select().from(hrPayRoutes).where(isNull(hrPayRoutes.archivedAt)).orderBy(hrPayRoutes.id);
}

async function fxRoute(tx: Tx, routeId: string): Promise<PayRouteRow> {
  const [route] = await tx.select().from(hrPayRoutes).where(eq(hrPayRoutes.id, routeId)).limit(1);
  if (!route) throw new HttpError(404, "route_not_found", "Pay route not found");
  if (!fundsInOtherCurrency(route)) {
    throw new HttpError(400, "route_without_fx", "This route pays and is funded in the same currency");
  }
  return route;
}

/**
 * `POST /hr/fx/manual` (D-07, PD-03; the caller holds the HR lens): a manager's rate with its https evidence. For a
 * route's month it supersedes the fetched rate, answers that route's open payer question and queues a rebuild while
 * the month is open (a confirmed month keeps its frozen rate: 07.19-14's funding reads the stored rows).
 */
export async function recordManualRate(
  core: Pick<Core, "audit" | "jobs">,
  tx: Tx,
  p: {
    userId: string;
    body: HrManualRateCreate;
    /** `queueMonthRebuild` (build.ts): the period's month, queued for a rebuild while it is still open. */
    rebuild: (period: string) => Promise<{ monthId: string; queued: boolean }>;
  },
): Promise<{ rate: HrFxRate; rebuildQueued: boolean }> {
  const { body } = p;
  let monthId: string | null = null;
  let rebuildQueued = false;
  if (body.routeId !== undefined && body.period !== undefined) {
    const route = await fxRoute(tx, body.routeId);
    const pair = new Set([route.payCurrency, route.fundingCurrency]);
    if (!pair.has(body.base) || !pair.has(body.quote)) {
      throw new HttpError(400, "pair_mismatch", "This rate is not for the route's currencies");
    }
    const month = await p.rebuild(body.period);
    monthId = month.monthId;
    rebuildQueued = month.queued;
  }
  const [row] = await tx
    .insert(hrFxRates)
    .values({
      organizationId: tenantOf(tx).organizationId,
      base: body.base,
      quote: body.quote,
      rate: body.rate,
      source: "manual",
      rateAt: body.rateAt,
      evidenceUrl: body.evidenceUrl,
      enteredBy: p.userId,
      routeId: body.routeId ?? null,
      monthId,
    })
    .returning();
  if (!row) throw new Error("hr fx rate insert returned no row");
  let answered = 0;
  if (body.routeId !== undefined && monthId !== null) {
    const closed = await tx
      .update(hrQuestions)
      .set({ status: "answered", closedAt: sql`now()` })
      .where(
        and(
          eq(hrQuestions.kind, "fx_rate"),
          eq(hrQuestions.routeId, body.routeId),
          eq(hrQuestions.monthId, monthId),
          eq(hrQuestions.status, "open"),
        ),
      )
      .returning({ id: hrQuestions.id });
    answered = closed.length;
  }
  await core.audit.record(tx, {
    action: "hr.fx_rate_manual",
    resourceType: "hr_fx_rate",
    resourceId: row.id,
    metadata: {
      rateId: row.id,
      routeId: body.routeId ?? null,
      monthId,
      period: body.period ?? null,
      questionsAnswered: answered,
      rebuildQueued,
    },
  });
  // 07.19-14 (PD-16): a confirmed month's route left `awaiting_rate` is funded with this rate now (its payer is told).
  if (body.routeId !== undefined && monthId !== null && !rebuildQueued) {
    const settings = await readHrSettingsRow(tx);
    await fundAwaitingRoute({ core, approvals: hrApprovals(core) }, tx, {
      monthId,
      routeId: body.routeId,
      quote: toQuote(row, settings?.timeZone ?? "UTC"),
    });
  }
  return { rate: toFxRate(row), rebuildQueued };
}

/**
 * `POST /hr/fx/refresh` (the caller holds the HR lens): reads the route's source now and stores the answer without a
 * month (never frozen into one); says whether it jumped past the deviation limit. A failure is 502 with its code.
 */
export async function refreshRate(
  core: Pick<Core, "env" | "audit">,
  tx: Tx,
  p: { routeId: string; deviationPercent: string },
): Promise<{ rate: HrFxRate; deviation: boolean }> {
  const route = await fxRoute(tx, p.routeId);
  const res = await fetchAndStore(core, tx, route, { monthId: null, deviationPercent: p.deviationPercent });
  if ("code" in res) {
    if (res.code === "fx_manual_needed") {
      throw new HttpError(400, "fx_manual_source", "This route's rate is entered by hand");
    }
    throw new HttpError(502, res.code, "The FX source did not give a usable rate; nothing was guessed");
  }
  return { rate: toFxRate(res.row), deviation: res.deviation };
}

/** `GET /hr/fx/latest`: the latest rate of the pair (this orientation) a month used or a person entered. */
export async function latestRate(tx: Tx, p: { base: string; quote: string }): Promise<HrFxRate> {
  const row = await rateInUse(tx, { ...p, either: false });
  if (!row) throw new HttpError(404, "fx_rate_not_found", "No rate is stored for this pair");
  return toFxRate(row);
}
