import type { FxQuote, HrCurrency, HrFxSource } from "@ocw/contracts";
import { hrFxRates, hrPayRoutes, type Tx, tenantOf } from "@ocw/db";
import { and, desc, eq, isNull, ne } from "drizzle-orm";
import type { Core } from "../../core";
import { egressFor } from "../../lib/egress";
import { fetchFxQuote, fxSourceUrls } from "./fx";

/**
 * Phase 07.19 (D-07, D-08, D-12, PD-03; ADR-0054): the rates a month uses, stored and frozen.
 *
 * For every live route funded in another currency than it pays, `monthQuotes` picks, in order: the latest manual rate
 * a manager entered for that route and month; else the rate already fetched for that route and month (a rebuild never
 * fetches again, so the card and the confirm see one rate); else ONE read of the route's source through the egress
 * guard, stored append-only with its raw payload, route and month. The quote carries a label rendered from the stored
 * rate time in the organization's time zone, so the snapshot recomputes without the clock. A failure is a code, never
 * a guessed rate.
 *
 * Audit rows carry ids and the source only (never a rate or an amount).
 */

export type FxRateRow = typeof hrFxRates.$inferSelect;
export type PayRouteRow = typeof hrPayRoutes.$inferSelect;

export type FxFailureCode = "fx_unavailable" | "fx_invalid" | "fx_pair_unsupported" | "fx_manual_needed";

export interface MonthQuotes {
  /** One frozen quote per funded route (deduplicated by id), ascending by id. */
  quotes: FxQuote[];
  /** The routes left without a rate, by route id. */
  failures: Array<{ routeId: string; code: FxFailureCode }>;
}

const SOURCE_NAMES: Record<HrFxSource, string> = { airwallex: "Airwallex", ecb: "ECB", manual: "Manual" };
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
    ? `${SOURCE_NAMES[source]}, ${day}`
    : `${SOURCE_NAMES[source]}, ${day} ${part("hour")}:${part("minute")}`;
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

/** The month's frozen quotes (see the file comment). Runs in the build job's user-less transaction. */
export async function monthQuotes(
  core: Pick<Core, "env" | "audit">,
  tx: Tx,
  p: { monthId: string; routes: readonly PayRouteRow[]; settings: { timeZone: string } },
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
    const fetched = await fetchForRoute(core, tx, route, p.monthId);
    if ("code" in fetched) failures.push({ routeId: route.id, code: fetched.code });
    else byId.set(fetched.row.id, toQuote(fetched.row, p.settings.timeZone));
  }
  const quotes = [...byId.values()].sort((a, b) => ((a.id ?? "") < (b.id ?? "") ? -1 : 1));
  return { quotes, failures };
}

/** One read of the route's source, stored for (route, month) when it is a quote. */
async function fetchForRoute(
  core: Pick<Core, "env" | "audit">,
  tx: Tx,
  route: PayRouteRow,
  monthId: string,
): Promise<{ row: FxRateRow } | { code: FxFailureCode }> {
  const funding = route.fundingCurrency as HrCurrency;
  if (route.fxSource === null || route.fxSource === "manual") return { code: "fx_manual_needed" };
  const res = await fetchFxQuote(egressFor(core.env), fxSourceUrls(core.env), {
    source: route.fxSource,
    pay: route.payCurrency as HrCurrency,
    funding,
  });
  if (!res.ok) return { code: res.code === "manual_source" ? "fx_manual_needed" : res.code };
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
      monthId,
    })
    .returning();
  if (!row) throw new Error("hr fx rate insert returned no row");
  await core.audit.record(tx, {
    action: "hr.fx_rate_stored",
    resourceType: "hr_fx_rate",
    resourceId: row.id,
    metadata: { rateId: row.id, routeId: route.id, monthId, source: row.source },
  });
  return { row };
}

/** Live routes, ascending by id (the build's input to `monthQuotes`). */
export async function liveRoutes(tx: Tx): Promise<PayRouteRow[]> {
  return tx.select().from(hrPayRoutes).where(isNull(hrPayRoutes.archivedAt)).orderBy(hrPayRoutes.id);
}
