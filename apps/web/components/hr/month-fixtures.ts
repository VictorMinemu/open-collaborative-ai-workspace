import type {
  HrLine,
  HrMonthPersonRow,
  HrMonthProgress,
  HrMonthRoute,
  HrMonthSummary,
  HrMonthView,
  HrPayRoute,
} from "@ocw/contracts";

/**
 * Test fixtures for the Month tab (07.19-18): a December 2026 pay run with a via-intermediary route paid in USD and
 * funded in EUR (two people) and a direct EUR route (one person). Names and amounts are made up.
 */

export const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export const HASH = "a".repeat(64);

export const PROVIDER = ID(1);
export const SPAIN = ID(2);
export const ANA = ID(11);
export const BEN = ID(12);
export const CARLA = ID(13);
export const DANI = ID(14);

const line = (personId: string | null, routeId: string, l: Partial<HrLine>): HrLine => ({
  personId,
  routeId,
  kind: "base",
  amountMinor: 0,
  currency: "USD",
  breakdown: "",
  source: "terms",
  ...l,
});

export const anaRow: HrMonthPersonRow = {
  personId: ANA,
  displayName: "Ana Ruiz",
  lines: [
    line(ANA, PROVIDER, { amountMinor: 400000, breakdown: "Monthly 4,000.00 USD", source: "terms" }),
    line(ANA, PROVIDER, {
      kind: "bonus",
      amountMinor: 20000,
      breakdown: "Bonus for 2026-12: year-end",
      source: "adjustment",
    }),
  ],
  totals: { USD: 420000 },
  previous: { USD: 400000 },
};

export const benRow: HrMonthPersonRow = {
  personId: BEN,
  displayName: "Ben Ito",
  lines: [
    line(BEN, PROVIDER, {
      amountMinor: 406450,
      breakdown: "58 h × 30.00 + 50 h × 46.49 USD",
      source: "input",
    }),
  ],
  totals: { USD: 406450 },
  previous: null,
};

export const carlaRow: HrMonthPersonRow = {
  personId: CARLA,
  displayName: "Carla Vidal",
  lines: [
    line(CARLA, SPAIN, {
      kind: "invoice",
      amountMinor: 154000,
      currency: "EUR",
      breakdown: "Invoice 1,540.00 EUR",
      source: "invoice",
    }),
  ],
  totals: { EUR: 154000 },
  previous: { EUR: 150000 },
};

export const providerRoute: HrMonthRoute = {
  routeId: PROVIDER,
  name: "Provider",
  kind: "via_intermediary",
  payByDay: 28,
  headcount: 2,
  pay: { USD: 826450 },
  funding: {
    currency: "EUR",
    counterValueMinor: 760293,
    commissionMinor: 3801,
    totalMinor: 764094,
    quoteId: ID(90),
    breakdown: [
      "8,264.50 USD × 0.919962 (USD/EUR, Airwallex 26 Dec 09:00) = 7,602.93 EUR",
      "0.5 % × 7,602.93 EUR = 38.01 EUR",
    ],
  },
  fundingStatus: "ok",
  people: [anaRow, benRow],
};

export const spainRoute: HrMonthRoute = {
  routeId: SPAIN,
  name: "Spain direct",
  kind: "direct",
  payByDay: 28,
  headcount: 1,
  pay: { EUR: 154000 },
  funding: null,
  fundingStatus: "none",
  people: [carlaRow],
};

export const proposedView: HrMonthView = {
  id: ID(50),
  period: "2026-12",
  status: "proposed",
  buildSeq: 2,
  confirmationSeq: 0,
  builtAt: "2026-12-24T08:00:00.000Z",
  confirmedAt: null,
  closedAt: null,
  headcount: 3,
  routes: [providerRoute, spainRoute],
  unrouted: [],
  anomalies: [],
  dueSteps: [],
  withoutTerms: [],
  approval: { id: ID(60), actionHash: HASH, status: "pending" },
  snapshotHash: HASH,
};

export const proposedSummary: HrMonthSummary = {
  id: ID(50),
  period: "2026-12",
  status: "proposed",
  buildSeq: 2,
  confirmationSeq: 0,
  builtAt: "2026-12-24T08:00:00.000Z",
  confirmedAt: null,
  headcount: 3,
  totals: { USD: 826450, EUR: 154000 },
};

export const routeRow = (n: string, name: string, r: Partial<HrPayRoute> = {}): HrPayRoute => ({
  id: n,
  name,
  kind: "via_intermediary",
  payerUserId: ID(70),
  intermediaryUserId: ID(71),
  payCurrency: "USD",
  fundingCurrency: "EUR",
  fxSource: "airwallex",
  commissionPercent: "0.5",
  commissionFixedMinor: 0,
  payByDay: 28,
  archivedAt: null,
  ...r,
});

export const confirmedProgress: HrMonthProgress = {
  monthId: ID(50),
  period: "2026-12",
  status: "paying",
  routes: [
    {
      routeId: PROVIDER,
      name: "Provider",
      kind: "via_intermediary",
      funding: {
        id: ID(80),
        status: "sent",
        currency: "EUR",
        counterValueMinor: 760293,
        commissionMinor: 3801,
        totalMinor: 764094,
        sentAt: "2026-12-26T10:00:00.000Z",
        receivedAt: null,
        problemNote: null,
      },
      payouts: [
        {
          id: ID(81),
          payeeLabel: "Ana Ruiz",
          amountMinor: 420000,
          currency: "USD",
          status: "paid",
          paidAt: "2026-12-27T10:00:00.000Z",
          problemNote: null,
        },
        {
          id: ID(82),
          payeeLabel: "Ben Ito",
          amountMinor: 406450,
          currency: "USD",
          status: "pending",
          paidAt: null,
          problemNote: null,
        },
      ],
      done: 1,
      total: 2,
    },
    {
      routeId: SPAIN,
      name: "Spain direct",
      kind: "direct",
      funding: null,
      payouts: [
        {
          id: ID(83),
          payeeLabel: "Carla Vidal",
          amountMinor: 154000,
          currency: "EUR",
          status: "problem",
          paidAt: null,
          problemNote: "IBAN rejected",
        },
      ],
      done: 0,
      total: 1,
    },
  ],
};

/** Static markup to readable text (entities decoded, whitespace collapsed). */
export const text = (markup: string) =>
  markup
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ")
    .trim();
