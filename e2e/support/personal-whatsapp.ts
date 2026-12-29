import { randomInt } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  type APIRequestContext,
  expect,
  type Locator,
  type Page,
  type Request,
  test,
} from "@playwright/test";
import type {
  PersonalOrgSettings,
  PersonalWhatsAppStatus,
} from "../../packages/contracts/src/personal-whatsapp";
import { apiAs } from "./actors";
import { postAs } from "./chat";
import type { FakeCellPlugin, MentionPayload } from "./fake-cell-plugin";
import { endInterview } from "./interview-seed";
import { member } from "./messaging";
import { assertMessagingRun } from "./messaging-control";
import { personalBot } from "./messaging-profiles";

/**
 * Phase 34-20 (PWA-09, PWA-11): fixture helpers for the personal WhatsApp browser proof on the isolated messaging
 * stack. The organization switch, a member with a personal agent, the agent's tool calls as the cell on a live owner
 * turn, the `0034-*` review screenshots (always outside the repository) and the check that the pairing number appears
 * nowhere but in the one pair-code request body. Test numbers only (Ofcom's reserved drama range).
 */

export const ME = "/api/v1/me/whatsapp";
export const ADMIN_SWITCH = "/api/v1/messaging/personal-settings";
/**
 * A reserved, never-assigned test number (Ofcom drama range, +44 7700 900000-900999), fresh per run and never the
 * field's placeholder: the API caps each number at 3 accepted pairing-code requests a day across every member (the
 * anti-harassment limit), so a fixed number would block the fourth run. Never a real one.
 */
export function testNumber(): string {
  for (;;) {
    const tail = String(randomInt(1000)).padStart(3, "0");
    if (tail !== "123") return `+44 7700 900${tail}`;
  }
}

/** The admin's switch on through the API (idempotent): the spec turns it on in the UI first, this is the fallback. */
export async function enablePersonal(admin: APIRequestContext): Promise<PersonalOrgSettings> {
  const read = await admin.get(ADMIN_SWITCH);
  expect(read.ok(), `read the personal switch: ${read.status()}`).toBe(true);
  const current = (await read.json()) as PersonalOrgSettings;
  if (current.enabled) return current;
  const saved = await admin.put(ADMIN_SWITCH, {
    data: { expectedRevision: current.revision, enabled: true },
  });
  expect(saved.ok(), `turn the personal switch on: ${saved.status()}`).toBe(true);
  return (await saved.json()) as PersonalOrgSettings;
}

export type Owner = {
  name: string;
  email: string;
  password: string;
  userId: string;
  api: APIRequestContext;
  agentId: string;
  dmId: string;
};

/**
 * A new standard member of the fixture organization with their own personal agent (its interview ended by the e2e
 * seed, since the owner cannot skip it (35 D-16), so every turn is an ordinary owner turn in the agent's DM). The
 * caller opens a browser for them with the messaging `fixture.as`.
 */
export async function memberWithAgent(admin: APIRequestContext): Promise<Owner> {
  assertMessagingRun(process.env);
  const person = await member(admin);
  const api = await apiAs(person);
  const agentId = await personalBot(api);
  expect(await endInterview(agentId), "end the interview of the member's agent").toBe("skipped");
  const dms = await api.post("/api/v1/dms", { data: { participants: [{ kind: "agent", id: agentId }] } });
  expect(dms.ok(), `the member's DM with their agent: ${dms.status()}`).toBe(true);
  const dmId = ((await dms.json()) as { id: string }).id;
  return { ...person, api, agentId, dmId };
}

/** The member's own WhatsApp status (`GET /me/whatsapp`): the link id the synthetic peer is keyed by. */
export async function personalStatus(api: APIRequestContext): Promise<PersonalWhatsAppStatus> {
  const r = await api.get(ME);
  expect(r.ok(), `GET ${ME}: ${r.status()}`).toBe(true);
  return (await r.json()) as PersonalWhatsAppStatus;
}
export async function linkId(api: APIRequestContext): Promise<string> {
  const id = (await personalStatus(api)).link?.id;
  if (!id) throw Error("No personal link yet");
  return id;
}

/** The owner writes `text` to their agent; the turn the cell receives for exactly that message. */
export async function ownerTurn(cell: FakeCellPlugin, owner: Owner, text: string): Promise<MentionPayload> {
  const posted = await postAs(owner.api, owner.dmId, text);
  const event = await cell.waitFor((e) => {
    if (e.type !== "agent.mention.v1") return false;
    return (e.data as unknown as MentionPayload).message.id === posted.id;
  }, 20_000);
  return event.data as unknown as MentionPayload;
}

const TOOL_ROUTES = {
  ocw_whatsapp_draft: "/whatsapp/draft",
  ocw_whatsapp_read: "/whatsapp/read",
  ocw_automation_propose: "/automations/propose",
} as const;
export type AgentTool = keyof typeof TOOL_ROUTES;

/** What the real plugin sends when the model calls `tool` on `turn`: the cell's call, never a person's. */
export async function agentCall<T = Record<string, unknown>>(
  cell: FakeCellPlugin,
  turn: MentionPayload,
  tool: AgentTool,
  body: Record<string, unknown>,
): Promise<T> {
  const res = await cell.request<T>("POST", TOOL_ROUTES[tool], {
    eventId: turn.eventId,
    agentId: turn.agent.id,
    ...body,
  });
  expect(res.status, `${tool}: ${JSON.stringify(res.body)}`).toBe(200);
  return res.body;
}

// ---------------------------------------------------------------------------------------------------- screenshots

const REPO = resolve(import.meta.dirname, "..", "..");
/**
 * Where the `0034-*` review screenshots go: `OCW_E2E_SCREENSHOT_DIR` when set. The isolated messaging runner unsets
 * it (no other spec may write messaging screens), so this run falls back to `screens-0034` beside its private setup
 * file (outside Git, next to `evidence`, never inside it: the runbook counts its PNGs). A path inside the repository
 * is refused either way.
 */
export function screenshotDir(env: Record<string, string | undefined> = process.env): string {
  const chosen = env.OCW_E2E_SCREENSHOT_DIR
    ? resolve(env.OCW_E2E_SCREENSHOT_DIR)
    : env.OCW_E2E_ENV_FILE && isAbsolute(env.OCW_E2E_ENV_FILE)
      ? join(dirname(env.OCW_E2E_ENV_FILE), "screens-0034")
      : null;
  if (!chosen) throw Error("No review screenshot directory");
  const inside = relative(REPO, chosen);
  if (inside === "" || (!inside.startsWith("..") && !isAbsolute(inside)))
    throw Error("Review screenshots never go inside the repository");
  return chosen;
}

const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** `0034-<name>-<project>-<theme>.png`, the UI-SPEC review list's names. */
export function screenshotName(name: string, project: string, theme: "light" | "dark"): string {
  if (!NAME.test(name) || !["desktop", "mobile"].includes(project) || !["light", "dark"].includes(theme))
    throw Error("Unexpected review screenshot");
  return `0034-${name}-${project}-${theme}.png`;
}

/** One review screenshot of `area` (or the page) in `theme`, then back to light. */
export async function screenshot(
  page: Page,
  name: string,
  theme: "light" | "dark",
  area?: Locator,
): Promise<string> {
  const dir = screenshotDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await page.emulateMedia({ colorScheme: theme });
  await expect(page.locator("html")).toHaveClass(new RegExp(`\\b${theme}\\b`));
  // Toasts would cover the surface under review.
  await expect(page.locator("[data-sonner-toast]")).toHaveCount(0, { timeout: 10_000 });
  const target = area ?? page;
  if (area) await area.scrollIntoViewIfNeeded();
  const buffer = await target.screenshot({
    animations: "disabled",
    caret: "hide",
    type: "png",
    scale: "css",
  });
  if (buffer.length < 2500) throw Error("Empty review screenshot");
  const file = join(dir, screenshotName(name, test.info().project.name, theme));
  await writeFile(file, buffer, { mode: 0o600 });
  await page.emulateMedia({ colorScheme: "light" });
  return file;
}
/** Light and dark. */
export async function bothThemes(page: Page, name: string, area?: Locator): Promise<void> {
  for (const theme of ["light", "dark"] as const) await screenshot(page, name, theme, area);
}

// ----------------------------------------------------------------------------------------- the pairing number check

const seen = new WeakMap<Page, Request[]>();
/** Records every request of `page` from now on (call before the number is typed). */
export function watchRequests(page: Page): Request[] {
  const list: Request[] = [];
  seen.set(page, list);
  page.on("request", (r) => void list.push(r));
  return list;
}

/** The number as typed and as digits, and every 7-digit run of it (a partial leak counts). */
export function numberNeedles(typed: string): string[] {
  const digits = typed.replace(/\D/g, "");
  const runs = Array.from({ length: Math.max(0, digits.length - 6) }, (_, i) => digits.slice(i, i + 7));
  return [...new Set([typed, digits, ...runs])];
}
export const isPairCodePost = (r: { method(): string; url(): string }) =>
  r.method() === "POST" && new URL(r.url()).pathname === `${ME}/pair-code`;

/**
 * The pairing number is nowhere but in the body of at most one `POST /me/whatsapp/pair-code` (D-01, W4): not in the
 * URL, `localStorage`, `sessionStorage`, any request URL or any other request body.
 */
export async function assertNoNumber(page: Page, typed: string): Promise<void> {
  const needles = numberNeedles(typed);
  const has = (s: string | null | undefined) => !!s && needles.some((n) => s.includes(n));
  expect(has(page.url()), "the number in the page URL").toBe(false);
  const stored = await page.evaluate(() =>
    [localStorage, sessionStorage].flatMap((store) =>
      Object.keys(store).map((k) => `${k}=${store.getItem(k) ?? ""}`),
    ),
  );
  expect(stored.filter(has), "the number in browser storage").toEqual([]);
  const requests = seen.get(page);
  if (!requests) throw Error("watchRequests(page) first");
  const carrying = requests.filter((r) => has(r.url()) || has(r.postData()));
  const pairCode = carrying.filter(isPairCodePost);
  expect(
    carrying
      .filter((r) => !isPairCodePost(r) || has(r.url()))
      .map((r) => `${r.method()} ${new URL(r.url()).pathname}`),
    "the number in a request other than the pair-code body",
  ).toEqual([]);
  expect(pairCode.length, "the number crossed in more than one pair-code request").toBeLessThanOrEqual(1);
}
