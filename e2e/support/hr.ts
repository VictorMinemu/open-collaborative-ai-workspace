import { type APIRequestContext, expect, type Locator, type Page, request } from "@playwright/test";
import type {
  HrAccess,
  HrGroup,
  HrMe,
  HrMonthProgress,
  HrMonthStatus,
  HrMonthSummary,
  HrMonthView,
  HrMyPayouts,
  HrPayRoute,
  HrPersonListItem,
} from "../../packages/contracts/src/hr/schemas.ts";

/**
 * HR helpers for the month journey (07.19-20; D-09, D-11, PD-21, HRC-10). API calls on the isolated stack only (never
 * the demo), the fake FX server's control route, each project's own pay-run period, and the selectors of the HR step
 * cards. Fictional names and amounts only. Relative imports only, so the Playwright specs load this file as is.
 */

/** The fake model server: `/fx/airwallex/liveRate`, `/fx/ecb/eurofxref-daily.xml` and `/fx/__control` (07.19-09). */
const FAKE_URL = process.env.OCW_E2E_FAKE_URL ?? "";

/**
 * Each Playwright project pays its own period, so a desktop and a mobile run on one stack never share a month:
 * desktop takes the odd months of 2031 on (2031-01 first), mobile the even ones (2031-02 first). A period already
 * built on this stack (a retry, a second local run) is skipped, so each run builds and confirms a month of its own.
 */
export function hrPeriod(project: string, taken: readonly string[] = []): string {
  const first = project === "mobile" ? 2 : 1;
  for (let n = 0; n < 240; n++) {
    const index = first - 1 + n * 2;
    const period = `${2031 + Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, "0")}`;
    if (!taken.includes(period)) return period;
  }
  throw new Error("no free HR period left");
}

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

/** `2031-01` → "January 2031" (the web's and the API's `periodLabel`). */
export function periodLabel(period: string): string {
  const [year, month] = period.split("-");
  return `${MONTHS[Number(month) - 1] ?? month} ${year}`;
}

/** The first and last calendar day of `period` (`2031-02` → 2031-02-01 and 2031-02-28). */
export function periodDays(period: string): { first: string; last: string } {
  const [year, month] = period.split("-").map(Number) as [number, number];
  const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return { first: `${period}-01`, last: `${period}-${String(days).padStart(2, "0")}` };
}

/** The fake Airwallex live rate (1 EUR = `rate` USD) every FX read of this run gets. */
export async function setFakeFxRate(rate: number): Promise<void> {
  expect(FAKE_URL, "OCW_E2E_FAKE_URL points at the fake model server (fake FX under /fx/)").not.toBe("");
  const ctx = await request.newContext();
  try {
    const res = await ctx.post(`${FAKE_URL}/fx/__control`, { data: { reset: true, airwallexRate: rate } });
    expect(res.ok(), `fake FX control: ${res.status()} ${await res.text()}`).toBe(true);
  } finally {
    await ctx.dispose();
  }
}

async function json<T>(api: APIRequestContext, path: string): Promise<T> {
  const res = await api.get(`/api/v1${path}`);
  expect(res.ok(), `GET ${path}: ${res.status()} ${await res.text()}`).toBe(true);
  return (await res.json()) as T;
}

async function send<T>(
  api: APIRequestContext,
  method: "post" | "patch" | "put",
  path: string,
  data: unknown,
): Promise<T> {
  const res = await api[method](`/api/v1${path}`, { data });
  expect(res.ok(), `${method.toUpperCase()} ${path}: ${res.status()} ${await res.text()}`).toBe(true);
  return (await res.json()) as T;
}

export const hrAccess = (api: APIRequestContext) => json<HrAccess>(api, "/hr/access");

/** `POST /hr/setup` with preset A (repeating it changes nothing). */
export const hrSetup = (api: APIRequestContext) => send<unknown>(api, "post", "/hr/setup", { preset: "A" });

/** The live pay route called `name` (preset A: "Provider", "Spain direct"). */
export async function hrRoute(api: APIRequestContext, name: string): Promise<HrPayRoute> {
  const route = (await json<HrPayRoute[]>(api, "/hr/pay-routes")).find(
    (r) => r.name === name && r.archivedAt === null,
  );
  expect(route, `pay route ${name}`).toBeTruthy();
  return route as HrPayRoute;
}

/** The live group called `name` (preset A: "LatAm", "Spain"). */
export async function hrGroup(api: APIRequestContext, name: string): Promise<HrGroup> {
  const group = (await json<HrGroup[]>(api, "/hr/groups")).find(
    (g) => g.name === name && g.archivedAt === null,
  );
  expect(group, `group ${name}`).toBeTruthy();
  return group as HrGroup;
}

export const hrMonths = (api: APIRequestContext) => json<HrMonthSummary[]>(api, "/hr/months");

/** The month as the panel shows it, or null before it is built. */
export async function hrMonth(api: APIRequestContext, period: string): Promise<HrMonthView | null> {
  const res = await api.get(`/api/v1/hr/months/${period}`);
  if (res.status() === 404) return null;
  expect(res.ok(), `GET /hr/months/${period}: ${res.status()} ${await res.text()}`).toBe(true);
  return (await res.json()) as HrMonthView;
}

/** Waits (bounded) until the month of `period` has `status`, and returns it. */
export async function waitMonthStatus(
  api: APIRequestContext,
  period: string,
  status: HrMonthStatus,
  timeout = 60_000,
): Promise<HrMonthView> {
  let view: HrMonthView | null = null;
  await expect
    .poll(
      async () => {
        view = await hrMonth(api, period);
        return view?.status ?? "none";
      },
      { timeout, intervals: [500, 1_000, 2_000], message: `the ${period} pay run is ${status}` },
    )
    .toBe(status);
  return view as unknown as HrMonthView;
}

export const hrProgress = (api: APIRequestContext, period: string) =>
  json<HrMonthProgress>(api, `/hr/months/${period}/progress`);

export const hrMyPayouts = (api: APIRequestContext) => json<HrMyPayouts>(api, "/hr/payouts/mine");

export const hrMe = (api: APIRequestContext) => json<HrMe>(api, "/hr/me");

/** The person called `name` (managers' directory), or undefined. */
export async function hrPersonNamed(
  api: APIRequestContext,
  name: string,
): Promise<HrPersonListItem | undefined> {
  return (await json<HrPersonListItem[]>(api, "/hr/people")).find((p) => p.displayName === name);
}

/** A person without a workspace account, employed exactly from `first` to `last`, in `groupId`. */
export async function createHrPerson(
  api: APIRequestContext,
  p: { displayName: string; groupId: string; first: string; last: string },
): Promise<{ id: string }> {
  return send<{ id: string }>(api, "post", "/hr/people", {
    userId: null,
    displayName: p.displayName,
    startDate: p.first,
    endDate: p.last,
    groupIds: [p.groupId],
  });
}

/** Ends a person's employment on `last` (Add person has no end date field). */
export const endHrPerson = (api: APIRequestContext, id: string, last: string) =>
  send<unknown>(api, "patch", `/hr/people/${id}`, { endDate: last });

/** Appends a terms row (`amountMinor` in minor units: 7000 = 70.00). */
export const addHrTerms = (
  api: APIRequestContext,
  personId: string,
  t: { effectiveFrom: string; basis: "monthly" | "daily"; amountMinor: number; currency: "USD" | "EUR" },
) => send<unknown>(api, "post", `/hr/people/${personId}/terms`, t);

/** The month's days worked over the whole period (a daily-basis person). */
export const putHrDays = (api: APIRequestContext, personId: string, period: string, days: string) => {
  const { first, last } = periodDays(period);
  return send<unknown>(api, "put", `/hr/people/${personId}/inputs/${period}`, {
    days: [{ from: first, to: last, quantity: days }],
  });
};

/** The caller's 1:1 DM with the agent (insert-or-get): where the HR agent tells each operator what to pay. */
export async function agentDm(api: APIRequestContext, agentId: string): Promise<string> {
  const res = await api.post(`/api/v1/agents/${agentId}/dm`);
  expect(res.ok(), `the DM with the HR agent: ${res.status()} ${await res.text()}`).toBe(true);
  return ((await res.json()) as { dmId: string }).dmId;
}

/** The HR record linked to the member `userId` (managers' directory), or undefined. */
export async function hrPersonOf(
  api: APIRequestContext,
  userId: string,
): Promise<HrPersonListItem | undefined> {
  return (await json<HrPersonListItem[]>(api, "/hr/people")).find((p) => p.userId === userId);
}

type CardMessage = { id: string; card?: { kind: string; title: string } | null };

async function cardIn(api: APIRequestContext, conversationId: string, title: string): Promise<string | null> {
  const res = await api.get(`/api/v1/conversations/${conversationId}/messages`);
  if (!res.ok()) return null;
  const messages = ((await res.json()) as { messages: CardMessage[] }).messages;
  return messages.find((m) => m.card?.kind === "hr" && m.card.title === title)?.id ?? null;
}

/** Waits until the `hr` card titled `title` is posted in `conversationId`; returns its message id. */
export async function waitHrCard(
  api: APIRequestContext,
  conversationId: string,
  title: string,
  timeout = 60_000,
): Promise<string> {
  let id: string | null = null;
  await expect
    .poll(
      async () => {
        id = await cardIn(api, conversationId, title);
        return id !== null;
      },
      { timeout, intervals: [500, 1_000, 2_000], message: `the "${title}" card is posted` },
    )
    .toBe(true);
  return id as unknown as string;
}

/**
 * The direct conversation that holds the `hr` card titled `title` (the month card goes to the one manager's DM with
 * the HR agent, or to ONE group of every manager with it when there are several, 07.19-08).
 */
export async function findHrCardConversation(
  api: APIRequestContext,
  title: string,
  timeout = 60_000,
): Promise<{ conversationId: string; messageId: string }> {
  let found: { conversationId: string; messageId: string } | null = null;
  await expect
    .poll(
      async () => {
        const dms = (await json<{ dms: Array<{ id: string; lastMessageAt: string | null }> }>(api, "/dms"))
          .dms;
        const newest = [...dms].sort((a, b) => (b.lastMessageAt ?? "").localeCompare(a.lastMessageAt ?? ""));
        for (const dm of newest.slice(0, 20)) {
          const messageId = await cardIn(api, dm.id, title);
          if (messageId) {
            found = { conversationId: dm.id, messageId };
            return true;
          }
        }
        return false;
      },
      { timeout, intervals: [1_000, 2_000], message: `a conversation holds the "${title}" card` },
    )
    .toBe(true);
  return found as unknown as { conversationId: string; messageId: string };
}

/** The `hr` agent card of message `messageId` (chat's one card renderer). */
export function hrCardOf(page: Page, messageId: string): Locator {
  return page.locator(`[data-message-id="${messageId}"] [data-testid="agent-card"][data-kind="hr"]`).first();
}

/** A selector for exactly that card, for axe. */
export const hrCardSelector = (messageId: string) =>
  `[data-message-id="${messageId}"] [data-testid="agent-card"][data-kind="hr"]`;

/** The row of `kind` under `scope` (a card or a My payouts section), optionally the one whose label has `text`. */
export function hrRow(
  scope: Locator,
  kind: "funding_send" | "funding_receive" | "payout",
  text?: string,
): Locator {
  const rows = scope.locator(`[data-testid="hr-row"][data-row-kind="${kind}"]`);
  return (text ? rows.filter({ hasText: text }) : rows).first();
}
