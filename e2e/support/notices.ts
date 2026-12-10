import { type APIRequestContext, expect, type Locator, type Page } from "@playwright/test";
import { recordFrames } from "./agent-section";
import { captureHeld, fixedEntry } from "./approvals-notices";
import { asSuperuser } from "./superuser";

/**
 * Helpers for the Notices spec (07.24-42, AGS2-02, AGS2-06; e2e/tests/notices.spec.ts). Notices the journeys need from
 * an agent arrive through the fake cell (`sendNotice`, approvals-notices.ts); the kinds no e2e producer can raise on
 * demand (an automation failure, a security notice, a reminder's note, a daily summary for a review screen) are seeded
 * with `seedNotice`, which calls the product's own writer `app.insert_notice` (membership, mutes, digest silence and
 * dedupe decided there), never a direct table write. Every later state change is the owner's own `PATCH
 * /me/notices/:id`, so a snooze queues its real return job.
 */

/** The source each seedable kind belongs to (the closed list of `NOTICE_KINDS` in @ocw/contracts, UI-SPEC § 6.7). */
const SOURCE_OF = {
  "agent.notice": "agent",
  "automation.run_failed": "automation",
  "automation.paused": "automation",
  "automation.budget_hit": "automation",
  "automation.model_refused": "automation",
  "automation.done": "automation",
  "task.finished": "task",
  "task.stopped": "task",
  reminder: "reminder",
  "system.account_needs_sign_in": "system",
  "system.setup_token_expiring": "system",
  "system.agent_chat_opened": "system",
  "digest.daily": "system",
} as const;

export type SeedKind = keyof typeof SOURCE_OF;

/** A link a seeded notice leads to (the `notices_link_check` shapes). */
export type SeedLink =
  | { kind: "conversation"; conversationId: string }
  | { kind: "account_pool" }
  | { kind: "automation" | "scheduled"; refId: string };

export interface SeedNotice {
  kind: SeedKind;
  title: string;
  body?: string | null;
  agentId?: string | null;
  link?: SeedLink | null;
  /** Seen by its owner (Open, dimmed); needs `owner`. */
  seen?: boolean;
  /** Moved by its owner after it arrived; needs `owner`. `snoozed` needs `snoozedUntil`. */
  state?: "open" | "done" | "snoozed";
  snoozedUntil?: Date;
}

/** The organization the member belongs to (the e2e stack has one). */
export async function orgIdOf(userId: string): Promise<string> {
  const res = await asSuperuser<{ organization_id: string }>(
    "select organization_id from app.org_members where user_id = $1 and deactivated_at is null limit 1",
    [userId],
  );
  expect(res.rowCount, `the organization of ${userId}`).toBe(1);
  return (res.rows[0] as { organization_id: string }).organization_id;
}

/**
 * One notice for `userId` in `orgId`, written by `app.insert_notice` in ONE superuser statement: a CTE sets
 * `app.organization_id` for the statement's transaction and the lateral call takes the person from it, so the writer
 * always runs with its tenant set. Seeded notices arrive with no realtime frame (the page is loaded after seeding). When
 * `seen` or `state` is set, `owner` (the person's own API context) moves it with `PATCH /me/notices/:id` as the person
 * would. Returns the notice's id.
 */
export async function seedNotice(
  orgId: string,
  userId: string,
  n: SeedNotice,
  owner?: APIRequestContext,
): Promise<string> {
  const link = n.link ?? null;
  const res = await asSuperuser<{ id: string | null }>(
    `with ctx as (select set_config('app.organization_id', $1::text, true) as org)
     select w.id
       from ctx
       cross join lateral app.insert_notice(
         case when ctx.org = $1::text then $2::uuid end, $3::text, $4::text, $5::uuid, null, null, $6::text,
         $7::text, $8::text, $9::uuid, $10::uuid, null) as w`,
    [
      orgId,
      userId,
      n.kind,
      SOURCE_OF[n.kind],
      n.agentId ?? null,
      n.title,
      n.body ?? null,
      link?.kind ?? null,
      link?.kind === "conversation" ? link.conversationId : null,
      link?.kind === "automation" || link?.kind === "scheduled" ? link.refId : null,
    ],
  );
  const id = res.rows[0]?.id;
  expect(id, `app.insert_notice wrote the ${n.kind} notice (muted or not a member?)`).toBeTruthy();
  const noticeId = id as string;
  const moves: Array<Record<string, string>> = [];
  if (n.seen) moves.push({ state: "seen" });
  if (n.state === "done") moves.push({ state: "done" });
  if (n.state === "snoozed") {
    expect(n.snoozedUntil, "a snoozed seed needs snoozedUntil").toBeTruthy();
    moves.push({ state: "snoozed", snoozedUntil: (n.snoozedUntil as Date).toISOString() });
  }
  if (moves.length > 0) expect(owner, "moving a seeded notice needs its owner's API").toBeTruthy();
  for (const data of moves) await patchNotice(owner as APIRequestContext, noticeId, data);
  return noticeId;
}

/** The owner's `PATCH /me/notices/:id`. */
export async function patchNotice(
  api: APIRequestContext,
  id: string,
  data: Record<string, string>,
): Promise<void> {
  const res = await api.patch(`/api/v1/me/notices/${id}`, { data });
  expect(res.ok(), `PATCH notice ${id} ${JSON.stringify(data)}: ${res.status()} ${await res.text()}`).toBe(
    true,
  );
}

/**
 * Starts a member's Notices from nothing: unmutes every kind and turns the daily summary off at 09:00 through her own
 * API, then deletes her notice rows as the e2e superuser. No API deletes a notice (Done keeps them 30 days, and the
 * daily summary is once per local date by its dedupe key), so without this the two projects of a run would share Done,
 * Snoozed and today's summary.
 */
export async function resetNotices(api: APIRequestContext, userId: string): Promise<void> {
  const prefs = await api.get("/api/v1/me/notice-preferences");
  expect(prefs.ok(), `notice preferences: ${prefs.status()}`).toBe(true);
  const { mutedKinds } = (await prefs.json()) as { mutedKinds: string[] };
  for (const kind of mutedKinds) {
    const res = await api.delete(`/api/v1/me/notice-mutes/${encodeURIComponent(kind)}`);
    expect(res.status(), `unmute ${kind}`).toBe(204);
  }
  const put = await api.put("/api/v1/me/notice-preferences", {
    data: { digestEnabled: false, digestTime: "09:00" },
  });
  expect(put.ok(), `reset notice preferences: ${put.status()} ${await put.text()}`).toBe(true);
  await asSuperuser("delete from app.notices where user_id = $1", [userId]);
}

/** The member's notice preferences (`GET /me/notice-preferences`). */
export async function noticePrefs(
  api: APIRequestContext,
): Promise<{ digestEnabled: boolean; digestTime: string; mutedKinds: string[] }> {
  const res = await api.get("/api/v1/me/notice-preferences");
  expect(res.ok(), `notice preferences: ${res.status()}`).toBe(true);
  return res.json();
}

/** Mutes a kind for the member (`POST /me/notice-mutes`). */
export async function muteKind(api: APIRequestContext, kind: SeedKind): Promise<void> {
  const res = await api.post("/api/v1/me/notice-mutes", { data: { kind } });
  expect(res.status(), `mute ${kind}: ${await res.text()}`).toBe(204);
}

export interface ApiNotice {
  id: string;
  kind: string;
  title: string;
  body: string | null;
  state: string;
  silent: boolean;
  seenAt: string | null;
  link: { kind: string; conversationId?: string } | null;
}

/** One tab of the member's notices through the API (`GET /me/notices?tab=`). */
export async function noticesOf(
  api: APIRequestContext,
  tab: "open" | "snoozed" | "done" = "open",
): Promise<ApiNotice[]> {
  const res = await api.get(`/api/v1/me/notices?tab=${tab}`);
  expect(res.ok(), `notices ${tab}: ${res.status()}`).toBe(true);
  return ((await res.json()) as { items: ApiNotice[] }).items;
}

/** The member's unseen count as the API answers it (`GET /me/notices/count`). */
export async function unseenCount(api: APIRequestContext): Promise<number> {
  const res = await api.get("/api/v1/me/notices/count");
  expect(res.ok(), `notice count: ${res.status()}`).toBe(true);
  return ((await res.json()) as { unseen: number }).unseen;
}

/**
 * The count the Notices entry shows ("Notices, 3 new" → 3; "Notices" → 0). The entry sits at the top of the agent's
 * chat list: visible beside every agent page from 1024, and on the list screen (`/agent`) on a phone.
 */
export async function noticeCount(page: Page): Promise<number> {
  const name = (await fixedEntry(page, "notices").getAttribute("aria-label")) ?? "";
  const m = name.match(/^Notices, (\d+) new$/);
  if (m) return Number(m[1]);
  expect(name, "the Notices entry's name").toBe("Notices");
  return 0;
}

/**
 * Every text frame the page's websockets receive from now on (attach before the page connects: before `goto`). The
 * privacy journey scans them for another person's notice ids and for any title or body on a notice frame.
 */
export function socketFrames(page: Page): string[] {
  return recordFrames(page);
}

/** A durable realtime event found in recorded frames (any depth: replays may batch them). */
export interface FrameEvent {
  topic: string;
  type: string;
  data: Record<string, unknown>;
}

/** The `notice.*` / `notices.*` events the frames carry. */
export function noticeEventsIn(frames: readonly string[]): FrameEvent[] {
  const out: FrameEvent[] = [];
  const walk = (v: unknown) => {
    if (Array.isArray(v)) for (const x of v) walk(x);
    else if (v && typeof v === "object") {
      const o = v as Record<string, unknown>;
      if (typeof o.type === "string" && /^notices?\./.test(o.type) && o.data && typeof o.data === "object") {
        out.push({ topic: String(o.topic ?? ""), type: o.type, data: o.data as Record<string, unknown> });
      }
      for (const x of Object.values(o)) walk(x);
    }
  };
  for (const f of frames) {
    try {
      walk(JSON.parse(f));
    } catch {
      /* not JSON: not a realtime event */
    }
  }
  return out;
}

/**
 * Counts the toasts the page shows from now on (a sonner toast is one `[data-sonner-toast]` element for as long as it
 * lives; an update in place keeps it), so "toasts once" means one element was ever added with that text. Installed in
 * the current document: a navigation starts a new count.
 */
export async function recordToasts(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as { __ocwToasts?: Element[]; __ocwToastObserver?: MutationObserver };
    if (w.__ocwToastObserver) return;
    w.__ocwToasts = [];
    const seen = new Set<Element>();
    const take = (el: Element) => {
      if (!seen.has(el)) {
        seen.add(el);
        w.__ocwToasts?.push(el);
      }
    };
    for (const el of Array.from(document.querySelectorAll("[data-sonner-toast]"))) seen.add(el);
    w.__ocwToastObserver = new MutationObserver((records) => {
      for (const r of records) {
        for (const node of Array.from(r.addedNodes)) {
          if (!(node instanceof Element)) continue;
          if (node.matches("[data-sonner-toast]")) take(node);
          for (const el of Array.from(node.querySelectorAll("[data-sonner-toast]"))) take(el);
        }
      }
    });
    w.__ocwToastObserver.observe(document.body, { childList: true, subtree: true });
  });
}

/** How many toasts with `text` the page showed since `recordToasts`. */
export async function toastsWith(page: Page, text: string): Promise<number> {
  return page.evaluate(
    (t) =>
      ((window as unknown as { __ocwToasts?: Element[] }).__ocwToasts ?? []).filter((el) =>
        (el.textContent ?? "").includes(t),
      ).length,
    text,
  );
}

/** A visible toast with `text`. */
export function toastWith(page: Page, text: string): Locator {
  return page.locator("[data-sonner-toast]").filter({ hasText: text }).first();
}

/**
 * One reviewed screen whose subject is a toast (UI-SPEC § 9.1): the page must have called `page.clock.install()` before
 * it navigated. The clock pauses so the toast's dismissal timer never fires while axe, the names, the sideways-scroll and
 * touch checks run in light and dark and `<name>-<width>.png` / `-dark.png` are written (approvals-notices.ts
 * `captureHeld`, the same paused-clock capture the approvals screens use); then the clock resumes.
 */
export async function captureWithToasts(
  page: Page,
  name: string,
  opts: { root?: string; touch?: string | Locator | false } = {},
): Promise<void> {
  await captureHeld(page, name, opts);
}
