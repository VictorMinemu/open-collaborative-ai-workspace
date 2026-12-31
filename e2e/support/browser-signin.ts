import { type APIRequestContext, expect, type Page } from "@playwright/test";
import { API_URL } from "../tests/env";
import { postAs } from "./chat";
import type { FakeCellPlugin, MentionPayload } from "./fake-cell-plugin";
import { fakeSandboxd } from "./sandbox";

/**
 * A member's saved sign-in through 07.8-21's real path, for the Keychain and Browser tab specs (07.8-27): the member
 * asks the bot in their DM; the bot (the fake cell, by hand) opens the site and asks them to sign in; the member takes
 * control of that page on the live-view socket from their own signed-in page, the fake site becomes signed in (what
 * typing a password does on the real site), and the member hands back; the bot looks at the page and says that they are in
 * (ADR-0188). The API proves it, exports the page's state, locks the page to the site and seals it for that member, that
 * bot and that site. Nothing here writes a session row directly.
 *
 * The socket is opened inside the member's page (its Origin is the web app, its token the member's own), exactly as the
 * live view does; the frames it receives are ignored.
 */

export interface SessionJson {
  id: string;
  site: string;
  agentId: string;
  agentName: string;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string;
  status: "active" | "expired";
}

export async function sessionsOf(api: APIRequestContext): Promise<SessionJson[]> {
  const res = await api.get("/api/v1/browser-sessions");
  expect(res.ok(), `GET /browser-sessions: ${res.status()}`).toBe(true);
  return ((await res.json()) as { items: SessionJson[] }).items;
}

/** Revokes every saved sign-in of `api`'s member, so a test starts from its own state. */
export async function clearSessions(api: APIRequestContext): Promise<void> {
  for (const s of await sessionsOf(api)) {
    const res = await api.delete(`/api/v1/browser-sessions/${s.id}`);
    expect([204, 404], `revoke ${s.site}`).toContain(res.status());
  }
}

/** The open page of `botId` on `host` in `conversationRoute` that `api`'s member sees on the bot's Browser tab. */
export async function openContextOf(
  api: APIRequestContext,
  botId: string,
  host: string,
  conversationRoute: string,
): Promise<string> {
  let found: string | undefined;
  await expect
    .poll(
      async () => {
        const res = await api.get(`/api/v1/agents/${botId}/browser`);
        if (!res.ok()) return undefined;
        const view = (await res.json()) as {
          open: Array<{ contextId: string; host: string; conversation: { route: string } }>;
        };
        found = view.open.find(
          (r) => r.host === host && r.conversation.route === conversationRoute,
        )?.contextId;
        return found;
      },
      { message: `${host} open in ${conversationRoute}`, timeout: 15_000 },
    )
    .toBeTruthy();
  return found as string;
}

/** Takes control of `contextId` from `page` (the member's signed-in page) on the live-view socket. */
export async function take(page: Page, contextId: string): Promise<void> {
  await page.evaluate(
    async ({ api, contextId }) => {
      const res = await fetch(`${api}/api/auth/token`, { credentials: "include" });
      const { token } = (await res.json()) as { token: string };
      const ws = new WebSocket(`${api.replace(/^http/u, "ws")}/api/v1/live/browser/${contextId}`, [
        "ocw.v1",
        `ocw.auth.${token}`,
      ]);
      (window as unknown as { __ocwSeal?: WebSocket }).__ocwSeal = ws;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("take: no control within 15 s")), 15_000);
        let asked = false;
        ws.onmessage = (ev) => {
          if (typeof ev.data !== "string") return;
          const f = JSON.parse(ev.data) as { type: string; control?: boolean; state?: string };
          if (f.type === "viewerCan" && f.control && !asked) {
            asked = true;
            ws.send(JSON.stringify({ type: "take" }));
          }
          if (f.type === "state" && f.state === "controlling") {
            clearTimeout(timer);
            resolve();
          }
        };
        ws.onclose = (e) => {
          clearTimeout(timer);
          reject(new Error(`take: the live view closed (${e.code})`));
        };
      });
    },
    { api: API_URL, contextId },
  );
}

/** Hands back (`release`) and closes the socket once the page is no longer controlled. */
export async function handBack(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const ws = (window as unknown as { __ocwSeal?: WebSocket }).__ocwSeal;
    if (!ws) throw new Error("hand back: no live-view socket");
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("hand back: still in control after 15 s")), 15_000);
      ws.onmessage = (ev) => {
        if (typeof ev.data !== "string") return;
        const f = JSON.parse(ev.data) as { type: string; state?: string };
        if (f.type === "state" && f.state !== "controlling") {
          clearTimeout(timer);
          resolve();
        }
      };
      ws.send(JSON.stringify({ type: "release" }));
    });
    ws.onclose = null;
    ws.close();
  });
}

const answered = new WeakSet<object>();
const running = new WeakMap<FakeCellPlugin, MentionPayload[]>();
/**
 * The mention the API delivers for `messageId`. A private chat runs one turn at a time (ADR-0069): the turns this cell had
 * before are reported done first, as the real bot does, and so is the one every ended sign-in gives it to go on with.
 */
export async function mentionOf(cell: FakeCellPlugin, messageId: string): Promise<MentionPayload> {
  for (const m of running.get(cell) ?? []) await cell.turnDone(m, "replied");
  running.set(cell, []);
  const deadline = Date.now() + 30_000;
  for (;;) {
    const ev = await cell.waitFor(
      (e) =>
        (e.type === "agent.mention.v1" && (e.data as unknown as MentionPayload).message?.id === messageId) ||
        (e.type === "agent.card_action.v1" && !answered.has(e)),
      Math.max(0, deadline - Date.now()),
    );
    const m = ev.data as unknown as MentionPayload;
    if (ev.type === "agent.mention.v1") {
      running.set(cell, [m]);
      return m;
    }
    answered.add(ev);
    await cell.reply(m, "Continuing.");
    await cell.turnDone(m, "replied");
  }
}

/** What the simulated bot makes of a page: a list, a code, an account… It reads only what a snapshot gives a model. */
function stepSeen(snapshot: string): Record<string, unknown> {
  const seen = (role: string) =>
    [...snapshot.matchAll(new RegExp(`\\[([\\w-]+)\\] ${role} "([^"]*)"`, "g"))].map((m) => ({
      ref: m[1] ?? "",
      label: m[2] ?? "",
    }));
  const fields = seen("textbox").map((f) => ({
    ...f,
    kind: /password/i.test(f.label) ? "password" : /code/i.test(f.label) ? "code" : "username",
  }));
  const ways = seen("button").filter((b) => b.ref.startsWith("way-"));
  const submit = seen("button").find((b) => !ways.includes(b))?.ref;
  if (/phone and choose/i.test(snapshot))
    return { next: "approve", number: /"(\d{1,3})"/.exec(snapshot)?.[1], options: ways };
  if (fields.length > 0)
    return { next: "ask", fields, submit, ...(ways.length > 0 ? { options: ways } : {}) };
  return ways.length > 0 ? { next: "ask", options: ways } : { next: "in" };
}

/**
 * One look at the page and one `ocw_browser_signin` with what it shows, as the model does it (ADR-0188). `over` is what the
 * bot says besides, or instead. Returns what the tool answered.
 */
export async function askSignIn(
  cell: FakeCellPlugin,
  m: MentionPayload,
  over: Record<string, unknown> = {},
): Promise<string> {
  const page = over.next ? "" : await cell.browser(m, "ocw_browser_snapshot", {});
  return cell.browser(m, "ocw_browser_signin", {
    reason: "It needs your account.",
    ...(over.next ? {} : stepSeen(page)),
    ...over,
  });
}

/**
 * The bot's turn after the person answered the card or handed the page back: it looks and says what comes next. The turns
 * before are reported done first (a private chat runs one at a time). Returns what the tool answered.
 */
export async function followSignIn(
  cell: FakeCellPlugin,
  over: Record<string, unknown> = {},
): Promise<string> {
  for (const m of running.get(cell) ?? []) await cell.turnDone(m, "replied");
  running.set(cell, []);
  const ev = await cell.waitFor((e) => e.type === "agent.card_action.v1" && !answered.has(e), 30_000);
  answered.add(ev);
  const m = ev.data as unknown as MentionPayload;
  const said = await askSignIn(cell, m, over);
  await cell.turnDone(m, "replied");
  return said;
}

export interface SignInTurn {
  cell: FakeCellPlugin;
  /** The mention the API delivers for `messageId`. */
  mentionOf(messageId: string): Promise<MentionPayload>;
  member: APIRequestContext;
  /** The member's signed-in page (any width: the socket does not care). */
  page: Page;
  botId: string;
  dmId: string;
}

/**
 * The member asks the bot to open `host` in their DM, the bot asks them to sign in, they take control, the fake site is
 * signed in (its session cookie expiring at `expiresAt`, unix seconds, if given) and they hand back. Returns the sealed
 * session as the member's own list shows it.
 */
export async function signInThroughBot(
  t: SignInTurn,
  host: string,
  opts: { expiresAt?: number; tag?: string } = {},
): Promise<SessionJson> {
  const asked = await postAs(t.member, t.dmId, `Open ${host} for me ${opts.tag ?? ""}`.trim());
  const m = await t.mentionOf(asked.id);
  // A fresh page for this turn: an earlier page in this DM would be locked to its own site.
  await t.cell.browser(m, "ocw_browser_close", {});
  expect(await t.cell.browser(m, "ocw_browser_open", { url: `https://${host}/` })).toBe(`opened ${host}`);
  // On the page itself, as when the card can't ask what it shows.
  expect(await askSignIn(t.cell, m, { next: "page" })).toBe(`sign-in requested for ${host}`);
  await t.cell.reply(m, `Please sign in to ${host}.`);
  const contextId = await openContextOf(t.member, t.botId, host, `/chat/dm/${t.dmId}`);
  await take(t.page, contextId);
  await fakeSandboxd().signedIn(contextId, opts.expiresAt);
  await handBack(t.page);
  expect(await followSignIn(t.cell, { next: "in" })).toBe(`signed_in at ${host}`);
  let sealed: SessionJson | undefined;
  await expect
    .poll(
      async () => {
        sealed = (await sessionsOf(t.member)).find((s) => s.site === host && s.agentId === t.botId);
        return sealed?.id;
      },
      { message: `${host} sealed after the hand back`, timeout: 15_000 },
    )
    .toBeTruthy();
  return sealed as SessionJson;
}
