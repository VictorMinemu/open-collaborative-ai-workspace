import { type APIRequestContext, expect } from "@playwright/test";
import type { HrProfileField } from "../../packages/contracts/src/hr/profile.ts";
import type {
  HrGroup,
  HrMonthSummary,
  HrMonthView,
  HrMyPayouts,
  HrOnboardingView,
  HrPayRoute,
  HrPersonListItem,
  HrSettings,
} from "../../packages/contracts/src/hr/schemas.ts";
import type { SimulatedCall } from "./fake-cell-plugin";
import { asSuperuser } from "./superuser";

/**
 * HR onboarding and agenda helpers for the 07.21 journey (07.21-17; D-01, D-03, D-04, D-05, D-20, D-22, D-26, D-30,
 * PD-15, HRO-05). API calls on the isolated stack only (never the demo), the fake cell's scripted HR calls, the one
 * superuser step (enqueueing an `hr.time_tick`, allowed only on `ocw_e2e` or CI's loopback `ocw`), and bounded waits.
 * Fictional names, emails and amounts only. Relative imports only, so the Playwright specs load this file as is.
 */

/** Each Playwright project's tag: "1440" (desktop) or "390" (mobile), used in names, groups, routes and screenshots. */
export function onboardTag(project: string): "1440" | "390" {
  return project === "mobile" ? "390" : "1440";
}

/** The hire of one project: a fresh email per run (one invitation per address), employed from 1 Feb 2027 (PD-15). */
export interface Hire {
  name: string;
  first: string;
  email: string;
  password: string;
  startDate: string;
  /** How the start date reads on the card ("1 Feb 2027", the API's `dayName`). */
  startLabel: string;
}

export function hireOf(tag: "1440" | "390", runId: string): Hire {
  const [first, last, slug] = tag === "390" ? ["Teo", "Marin", "teo"] : ["Nora", "Vidal", "nora"];
  return {
    name: `${first} ${last} ${tag}`,
    first,
    email: `${slug}+${runId}@example.test`,
    password: `${slug}-onboarding-e2e-password-123`,
    startDate: "2027-02-01",
    startLabel: "1 Feb 2027",
  };
}

// ── Requests ───────────────────────────────────────────────────────────────────────────────────────────────────────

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
  timeout = 30_000,
): Promise<T> {
  const res = await api[method](`/api/v1${path}`, { data, timeout });
  expect(res.ok(), `${method.toUpperCase()} ${path}: ${res.status()} ${await res.text()}`).toBe(true);
  return (await res.json()) as T;
}

export const hrSettings = (api: APIRequestContext) => json<HrSettings>(api, "/hr/settings");

export const patchHrSettings = (api: APIRequestContext, patch: Record<string, unknown>) =>
  send<HrSettings>(api, "patch", "/hr/settings", patch);

/** `GET /hr/people/:id/onboarding` (managers): the invitation, its link while pending, the account and the profile. */
export const onboardingOf = (api: APIRequestContext, personId: string) =>
  json<HrOnboardingView>(api, `/hr/people/${personId}/onboarding`);

export const hrPeople = (api: APIRequestContext) => json<HrPersonListItem[]>(api, "/hr/people");

/**
 * The group "Onboarding <tag>" (Mon–Fri, 8 h, monitor, EUR), created through the API when this stack has none yet.
 * Each project has its own (PD-15).
 */
export async function ensureOnboardingGroup(admin: APIRequestContext, tag: string): Promise<HrGroup> {
  const name = `Onboarding ${tag}`;
  const live = (await json<HrGroup[]>(admin, "/hr/groups")).find(
    (g) => g.name === name && g.archivedAt === null,
  );
  if (live) return live;
  return send<HrGroup>(admin, "post", "/hr/groups", {
    name,
    timePolicy: "monitor",
    currency: "EUR",
    workDays: [1, 2, 3, 4, 5],
    dailyMinutes: 480,
  });
}

/**
 * A direct EUR route called `name` paid by `payerUserId`, with `chaseDay` (null = the organization's): created when
 * missing, else its payer and chase day are set to these.
 */
export async function ensureDirectRoute(
  admin: APIRequestContext,
  name: string,
  payerUserId: string,
  chaseDay: number | null,
): Promise<HrPayRoute> {
  const live = (await json<HrPayRoute[]>(admin, "/hr/pay-routes")).find(
    (r) => r.name === name && r.archivedAt === null,
  );
  if (!live) {
    return send<HrPayRoute>(admin, "post", "/hr/pay-routes", {
      name,
      kind: "direct",
      payerUserId,
      payCurrency: "EUR",
      payByDay: 28,
      chaseDay,
    });
  }
  if (live.payerUserId !== payerUserId || (live.chaseDay ?? null) !== chaseDay) {
    return send<HrPayRoute>(admin, "patch", `/hr/pay-routes/${live.id}`, { payerUserId, chaseDay });
  }
  return live;
}

/**
 * PD-15: an earlier attempt's hire (a retry, a second local run) keeps no part in this run's pay months: its
 * employment ends on its start day. Best effort (a refusal leaves it as it was). Returns the ids found.
 */
export async function retireEarlierHires(admin: APIRequestContext, hire: Hire): Promise<string[]> {
  const earlier = (await hrPeople(admin)).filter((p) => p.displayName === hire.name);
  for (const p of earlier) {
    if (p.endDate === hire.startDate) continue;
    await admin.patch(`/api/v1/hr/people/${p.id}`, { data: { endDate: hire.startDate } }).catch(() => null);
  }
  return earlier.map((p) => p.id);
}

/** A person without a workspace account, employed exactly from `first` to `last`, in `groupId`. */
export async function createExternal(
  admin: APIRequestContext,
  p: { displayName: string; groupId: string; first: string; last: string },
): Promise<string> {
  return (
    await send<{ id: string }>(admin, "post", "/hr/people", {
      userId: null,
      displayName: p.displayName,
      startDate: p.first,
      endDate: p.last,
      groupIds: [p.groupId],
    })
  ).id;
}

/** Monthly EUR terms on `routeId` from `effectiveFrom` (`amountMinor` in cents: 120000 = 1,200.00 EUR). */
export const addMonthlyTerms = (
  admin: APIRequestContext,
  personId: string,
  t: { effectiveFrom: string; amountMinor: number; routeId: string },
) =>
  send<unknown>(admin, "post", `/hr/people/${personId}/terms`, {
    effectiveFrom: t.effectiveFrom,
    basis: "monthly",
    amountMinor: t.amountMinor,
    currency: "EUR",
    routeId: t.routeId,
  });

// ── The fake cell's scripted HR calls ────────────────────────────────────────────────────────────────────────────────

/** What the HR agent's model would call for "X joins on 1 Feb 2027 in G [[hire]]": one `person.hire` proposal. */
export function hireCalls(hire: Hire, groupId: string): SimulatedCall[] {
  return [
    {
      tool: "ocw_hr_propose",
      args: {
        change: {
          kind: "person.hire",
          person: { displayName: hire.name, startDate: hire.startDate, groupIds: [groupId] },
          email: hire.email,
          invite: true,
        },
      },
    },
  ];
}

/** Fictional answers for the organization's profile fields (by key where known, else by kind). */
export function profileValues(fields: readonly HrProfileField[], hire: Hire): Record<string, string> {
  const known: Record<string, string> = {
    legal_name: `${hire.name} Example`,
    id_number: "X0000000T",
    address: "1 Example Street, Exampletown",
    country: "ES",
    phone: "+34 600 000 000",
    birth_date: "1990-05-14",
    emergency_contact: "Alex Example, +34 600 000 001",
  };
  const byKind: Record<HrProfileField["kind"], string> = {
    text: "Example answer",
    textarea: "Example answer",
    date: "1990-05-14",
    country: "ES",
    phone: "+34 600 000 000",
  };
  return Object.fromEntries(fields.map((f) => [f.key, known[f.key] ?? byKind[f.kind]]));
}

/** What the HR agent's model would call with the person's answers "[[profile]]": one own-profile proposal. */
export function profileCalls(values: Record<string, string>): SimulatedCall[] {
  return [{ tool: "ocw_hr_profile", args: { propose: values } }];
}

// ── Messages ───────────────────────────────────────────────────────────────────────────────────────────────────────

type ListedMessage = { id: string; body: string; authorKind: string };

/** The latest page of `conversationId`'s messages (oldest first). */
export async function messagesIn(api: APIRequestContext, conversationId: string): Promise<ListedMessage[]> {
  const res = await api.get(`/api/v1/conversations/${conversationId}/messages`);
  if (!res.ok()) return [];
  return ((await res.json()) as { messages: ListedMessage[] }).messages;
}

/**
 * The newest message among `api`'s direct conversations (DMs and groups) whose body satisfies `match`, within
 * `timeout`: where the HR agent wrote to this person.
 */
export async function findMessage(
  api: APIRequestContext,
  match: (body: string) => boolean,
  what: string,
  timeout = 60_000,
): Promise<{ conversationId: string; messageId: string; body: string }> {
  let found: { conversationId: string; messageId: string; body: string } | null = null;
  await expect
    .poll(
      async () => {
        const dms = (await json<{ dms: Array<{ id: string; lastMessageAt: string | null }> }>(api, "/dms"))
          .dms;
        const newest = [...dms].sort((a, b) => (b.lastMessageAt ?? "").localeCompare(a.lastMessageAt ?? ""));
        for (const dm of newest.slice(0, 20)) {
          const hit = [...(await messagesIn(api, dm.id))].reverse().find((m) => match(m.body));
          if (hit) {
            found = { conversationId: dm.id, messageId: hit.id, body: hit.body };
            return true;
          }
        }
        return false;
      },
      { timeout, intervals: [1_000, 2_000], message: what },
    )
    .toBe(true);
  return found as unknown as { conversationId: string; messageId: string; body: string };
}

/** Message hits of `q` in what `api` may read (chat search). */
export async function searchMessages(
  api: APIRequestContext,
  q: string,
): Promise<Array<{ messageId: string; conversation: { id: string; kind: string } }>> {
  const res = await api.get(`/api/v1/search/messages?q=${encodeURIComponent(q)}&limit=50`);
  expect(res.ok(), `search "${q}": ${res.status()}`).toBe(true);
  return (
    (await res.json()) as { hits: Array<{ messageId: string; conversation: { id: string; kind: string } }> }
  ).hits;
}

// ── Pay months ─────────────────────────────────────────────────────────────────────────────────────────────────────

/** The first month of `year` this stack has not built (each project and attempt pays a month of its own, PD-15). */
export async function freePeriod(admin: APIRequestContext, year: number): Promise<string> {
  const taken = new Set((await json<HrMonthSummary[]>(admin, "/hr/months")).map((m) => m.period));
  for (let m = 1; m <= 12; m++) {
    const period = `${year}-${String(m).padStart(2, "0")}`;
    if (!taken.has(period)) return period;
  }
  throw new Error(`no free HR period left in ${year}`);
}

/** The first and last calendar day of `period`. */
export function periodBounds(period: string): { first: string; last: string } {
  const [year, month] = period.split("-").map(Number) as [number, number];
  const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return { first: `${period}-01`, last: `${period}-${String(days).padStart(2, "0")}` };
}

/** An approval decided as `api` with the hash the server showed (the card's and the panel's one decision). */
export async function decide(api: APIRequestContext, approvalId: string, actionHash: string): Promise<void> {
  await send<unknown>(api, "post", `/approvals/${approvalId}/decision`, {
    outcome: "approved",
    actionHash,
  });
}

async function monthOf(api: APIRequestContext, period: string): Promise<HrMonthView | null> {
  const res = await api.get(`/api/v1/hr/months/${period}`);
  return res.ok() ? ((await res.json()) as HrMonthView) : null;
}

/**
 * Builds `period` through the API, waits (bounded) for its proposal with Confirm month, confirms it through the decision
 * API (as the month card's Confirm month does) and waits until it is confirmed. Returns the confirmed month.
 */
export async function buildAndConfirm(admin: APIRequestContext, period: string): Promise<HrMonthView> {
  await send<unknown>(admin, "post", "/hr/months/build", { period });
  let approval: { id: string; actionHash: string } | null = null;
  await expect
    .poll(
      async () => {
        const view = await monthOf(admin, period);
        approval = view?.status === "proposed" && view.approval?.status === "pending" ? view.approval : null;
        return approval !== null;
      },
      {
        timeout: 90_000,
        intervals: [500, 1_000, 2_000],
        message: `the ${period} pay run waits for Confirm month`,
      },
    )
    .toBe(true);
  const a = approval as unknown as { id: string; actionHash: string };
  await decide(admin, a.id, a.actionHash);
  let confirmed: HrMonthView | null = null;
  await expect
    .poll(
      async () => {
        confirmed = await monthOf(admin, period);
        return confirmed?.status ?? "none";
      },
      { timeout: 60_000, intervals: [500, 1_000, 2_000], message: `the ${period} pay run is confirmed` },
    )
    .toBe("confirmed");
  return confirmed as unknown as HrMonthView;
}

/**
 * The payer marks `payee`'s payout of `period` on `routeId` paid (My payouts' Paid: the row's own mark request,
 * decided through the approval decision API). Returns the payout's id and amount.
 */
export async function markPayoutPaid(
  payer: APIRequestContext,
  p: { period: string; routeId: string; payee: string },
): Promise<{ payoutId: string; amountMinor: number }> {
  let mark: { payoutId: string; amountMinor: number; approvalId: string; actionHash: string } | null = null;
  await expect
    .poll(
      async () => {
        const steps = (await json<HrMyPayouts>(payer, "/hr/payouts/mine")).steps;
        const step = steps.find(
          (s) => s.period === p.period && s.routeId === p.routeId && s.role === "payer",
        );
        const payout = step?.payouts.find((x) => x.payeeLabel === p.payee);
        const ref = step?.approvals.find((a) => a.kind === "payout" && a.id === payout?.id);
        mark =
          payout && ref
            ? {
                payoutId: payout.id,
                amountMinor: payout.amountMinor,
                approvalId: ref.approvalId,
                actionHash: ref.actionHash,
              }
            : null;
        return mark !== null;
      },
      {
        timeout: 60_000,
        intervals: [1_000, 2_000],
        message: `${p.payee}'s ${p.period} payout can be marked`,
      },
    )
    .toBe(true);
  const m = mark as unknown as {
    payoutId: string;
    amountMinor: number;
    approvalId: string;
    actionHash: string;
  };
  await decide(payer, m.approvalId, m.actionHash);
  return { payoutId: m.payoutId, amountMinor: m.amountMinor };
}

/** `120000` → "1,200.00 EUR" (the API's `formatMinor` for a two-decimal currency). */
export function eur(minor: number): string {
  return `${(minor / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} EUR`;
}

// ── The agenda tick ────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Enqueues ONE `hr.time_tick` (the quarter-hour tick that runs the agenda, 07.21-10) as pg-boss 12 stores a job: a row
 * in the queue's table (`pgboss.queue.table_name`, `job` or `job_common` for a standard queue) with the queue's name and
 * empty data; every other column keeps its table default. Superuser, the isolated or CI database only.
 */
export async function enqueueTimeTick(): Promise<void> {
  const queue = await asSuperuser<{ table_name: string }>(
    "select table_name from pgboss.queue where name = $1",
    ["hr.time_tick"],
  );
  const table = queue.rows[0]?.table_name ?? "";
  expect(table, "the hr.time_tick queue's table").toMatch(/^[a-z_][a-z0-9_]*$/);
  const res = await asSuperuser(`insert into pgboss.${table} (name, data) values ($1, '{}'::jsonb)`, [
    "hr.time_tick",
  ]);
  expect(res.rowCount, "one hr.time_tick job").toBe(1);
}
