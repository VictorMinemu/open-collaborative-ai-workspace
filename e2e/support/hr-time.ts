import { type APIRequestContext, expect } from "@playwright/test";
import type { HrMyAbsences } from "../../packages/contracts/src/hr/absence.ts";
import type {
  HrAccess,
  HrGroup,
  HrPersonListItem,
  HrSettings,
} from "../../packages/contracts/src/hr/schemas.ts";
import type { HrTimeWeek } from "../../packages/contracts/src/hr/time.ts";
import type { Actor } from "./actors";
import { asSuperuser } from "./superuser";

/**
 * HR time helpers for the time and absences journey (07.20-18; D-02, D-21, D-28, D-37, PD-29, HRT-07). API calls on the
 * isolated stack only (never the demo), superuser seeding of past clock days (a tap is always "now", so a day left open
 * yesterday can only be written straight to `app.hr_time_events`, which `asSuperuser` allows only on `ocw_e2e` or CI's
 * loopback `ocw`), person-local dates, and bounded waits. Fictional names only. Relative imports only, so the
 * Playwright specs load this file as is.
 */

/** Each Playwright project's tag: "1440" (desktop) or "390" (mobile), used in names and screenshot files. */
export function clockTag(project: string): "1440" | "390" {
  return project === "mobile" ? "390" : "1440";
}

/** PD-29: e2e clock people are employed 2020-01-01 … 2030-12-31, so the 07.19 spec's 2031 pay runs never include them. */
export const CLOCK_EMPLOYMENT = { first: "2020-01-01", last: "2030-12-31" } as const;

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

/**
 * HR set up with preset A when this stack has none yet (the 07.19 spec may have set it up through Settings already).
 * The first setup creates the HR agent and the preset in one request, slower than any later call: up to 2 minutes.
 */
export async function ensureHrSetUp(admin: APIRequestContext): Promise<HrAccess> {
  const before = await json<HrAccess>(admin, "/hr/access");
  if (!before.setUp) await send<unknown>(admin, "post", "/hr/setup", { preset: "A" }, 120_000);
  const access = await json<HrAccess>(admin, "/hr/access");
  expect(access, "HR is set up and the admin manages it").toMatchObject({ setUp: true, manager: true });
  return access;
}

/** The organization's HR time zone (a person without one of their own clocks in it). */
export async function hrZone(api: APIRequestContext): Promise<string> {
  return (await json<HrSettings>(api, "/hr/settings")).timeZone;
}

/**
 * The group "Time <tag>" (Mon–Fri, 8 h a day, monitor, EUR), created through the API when this stack has none yet.
 * Each project has its own, so the desktop and mobile runs never share a team week or a time-off policy.
 */
export async function ensureClockGroup(admin: APIRequestContext, tag: string): Promise<HrGroup> {
  const name = `Time ${tag}`;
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

/** The HR record linked to the member `userId`, or undefined. */
async function personOf(admin: APIRequestContext, userId: string): Promise<HrPersonListItem | undefined> {
  return (await json<HrPersonListItem[]>(admin, "/hr/people")).find((p) => p.userId === userId);
}

/**
 * The person linked to `actor`'s account (`userId`), in `group`, employed 2020-01-01 … 2030-12-31 (PD-29): created when
 * the member has no HR record yet (one record per member). Returns the person's id.
 */
export async function ensureClockPerson(
  admin: APIRequestContext,
  actor: Actor,
  userId: string,
  group: HrGroup,
): Promise<string> {
  const existing = await personOf(admin, userId);
  if (existing) return existing.id;
  const created = await send<{ id: string }>(admin, "post", "/hr/people", {
    userId,
    displayName: actor.name,
    startDate: CLOCK_EMPLOYMENT.first,
    endDate: CLOCK_EMPLOYMENT.last,
    groupIds: [group.id],
  });
  return created.id;
}

/** A person without a workspace account in `group` (the one whose day a member must never read), by name. */
export async function ensureOtherPerson(
  admin: APIRequestContext,
  displayName: string,
  group: HrGroup,
): Promise<string> {
  const existing = (await json<HrPersonListItem[]>(admin, "/hr/people")).find(
    (p) => p.displayName === displayName && p.userId === null,
  );
  if (existing) return existing.id;
  const created = await send<{ id: string }>(admin, "post", "/hr/people", {
    userId: null,
    displayName,
    startDate: CLOCK_EMPLOYMENT.first,
    endDate: CLOCK_EMPLOYMENT.last,
    groupIds: [group.id],
  });
  return created.id;
}

// ── Person-local dates ──────────────────────────────────────────────────────────────────────────────────────────────

/** `YYYY-MM-DD` of `instant` in `zone`. */
export function localDate(instant: Date, zone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(instant);
}

/** Calendar arithmetic on ISO dates (UTC, no zone involved). */
export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** ISO weekday of a date: 1 = Monday … 7 = Sunday. */
function isoWeekday(date: string): number {
  const day = new Date(`${date}T00:00:00Z`).getUTCDay();
  return day === 0 ? 7 : day;
}

/** The Monday of the week of `date`. */
export function weekStartOf(date: string): string {
  return addDays(date, 1 - isoWeekday(date));
}

/** The working day (Mon–Fri) `daysAgo` working days before today in `zone` (2 on a Monday = the Thursday before). */
export function lastWorkday(zone: string, daysAgo: number, now = new Date()): string {
  let date = localDate(now, zone);
  let left = daysAgo;
  while (left > 0) {
    date = addDays(date, -1);
    if (isoWeekday(date) <= 5) left -= 1;
  }
  return date;
}

/** Minutes `zone` is ahead of UTC at `instant`. */
function offsetMinutes(instant: Date, zone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(instant);
  const get = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((p) => p.type === type)?.value);
  const asUtc = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour"),
    get("minute"),
    get("second"),
  );
  return Math.round((asUtc - instant.getTime()) / 60_000);
}

/** The instant of the local `date` `time` (`HH:MM`) in `zone`, as ISO. */
export function localInstant(date: string, time: string, zone: string): string {
  const guess = new Date(`${date}T${time}:00Z`);
  const first = offsetMinutes(guess, zone);
  const at = new Date(guess.getTime() - first * 60_000);
  const second = offsetMinutes(at, zone);
  return (second === first ? at : new Date(guess.getTime() - second * 60_000)).toISOString();
}

// ── Superuser seeding of past clock days ───────────────────────────────────────────────────────────────────────────

/** Inserts one sidebar tap of the person at the local `date` `time` (the person's own, as if tapped then). */
async function seedTap(
  personId: string,
  kind: "clock_in" | "clock_out",
  date: string,
  time: string,
  zone: string,
): Promise<void> {
  const res = await asSuperuser(
    `insert into app.hr_time_events (organization_id, person_id, kind, at, local_date, source, created_by)
     select p.organization_id, p.id, $2, $3::timestamptz, $4::date, 'sidebar', p.user_id
       from app.hr_people p where p.id = $1`,
    [personId, kind, localInstant(date, time, zone), date],
  );
  expect(res.rowCount, `seeded ${kind} on ${date}`).toBe(1);
}

/** A day the person clocked in on at `inAt` and never clocked out (no-op when that day already has a tap). */
export async function seedOpenDay(personId: string, date: string, inAt: string, zone: string): Promise<void> {
  if (await hasTaps(personId, date)) return;
  await seedTap(personId, "clock_in", date, inAt, zone);
}

/** A day the person clocked in at `inAt` and out at `outAt` (no-op when that day already has a tap). */
export async function seedClosedDay(
  personId: string,
  date: string,
  inAt: string,
  outAt: string,
  zone: string,
): Promise<void> {
  if (await hasTaps(personId, date)) return;
  await seedTap(personId, "clock_in", date, inAt, zone);
  await seedTap(personId, "clock_out", date, outAt, zone);
}

async function hasTaps(personId: string, date: string): Promise<boolean> {
  const res = await asSuperuser<{ n: number }>(
    "select count(*)::int as n from app.hr_time_events where person_id = $1 and local_date = $2::date",
    [personId, date],
  );
  return (res.rows[0]?.n ?? 0) > 0;
}

// ── Reads and bounded waits ────────────────────────────────────────────────────────────────────────────────────────

/** Polls `GET /api/v1<path>` until `pick` returns a value (not undefined/null), within `timeout`; returns it. */
export async function waitFor<T, R>(
  api: APIRequestContext,
  path: string,
  pick: (body: T) => R | null | undefined,
  message: string,
  timeout = 60_000,
): Promise<R> {
  let found: R | null | undefined;
  await expect
    .poll(
      async () => {
        const res = await api.get(`/api/v1${path}`);
        if (!res.ok()) return false;
        found = pick((await res.json()) as T);
        return found !== undefined && found !== null;
      },
      { timeout, intervals: [500, 1_000, 2_000], message },
    )
    .toBe(true);
  return found as R;
}

/** The managers' team week of `start` for `groupId`. */
export const timeWeek = (api: APIRequestContext, start: string, groupId: string) =>
  json<HrTimeWeek>(api, `/hr/time/week?start=${start}&groupId=${groupId}`);

/** The caller's own balances and time off of `year`. */
export const myAbsences = (api: APIRequestContext, year: number) =>
  json<HrMyAbsences>(api, `/hr/absences/mine?year=${year}`);

type CardMessage = { id: string; card?: { kind: string; title: string } | null };

/**
 * The direct conversation of `api`'s user that holds a card whose title is `title` (the managers' conversation with the
 * HR agent: the one manager's DM, or one group of every manager with it). Bounded poll.
 */
export async function findCardConversation(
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
          const res = await api.get(`/api/v1/conversations/${dm.id}/messages`);
          if (!res.ok()) continue;
          const messages = ((await res.json()) as { messages: CardMessage[] }).messages;
          const hit = messages.find((m) => m.card?.title === title);
          if (hit) {
            found = { conversationId: dm.id, messageId: hit.id };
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
