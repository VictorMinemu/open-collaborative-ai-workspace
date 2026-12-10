import { type APIRequestContext, expect, type Locator, type Page } from "@playwright/test";
import { BASE_URL } from "./actors";
import type { FakeCellPlugin, MentionPayload } from "./fake-cell-plugin";

/**
 * Helpers for the right dock, window and Stop-elsewhere spec (07.23-34, e2e/tests/agent-dock.spec.ts): pin a chat
 * through the UI, read the dock back from the browser's `ocw.shell` prefs, record the OS notifications a page asks for,
 * keep a held fake-cell turn typing, and a fresh team bot. The Agent section's own seeding helpers stay in
 * `agent-section.ts` (plan 33), imported read-only by the spec.
 */

/** The dock as the browser stored it (`ocw.shell`'s `dock`, lib/right-dock.ts). */
export interface StoredDock {
  item: { kind: string; conversationId?: string; agentId?: string } | null;
  width: number;
  collapsed: boolean;
  autoCollapsed: boolean;
}

/** Pins `chatId` to the right from the Agent section: the header's button from 1024 px, the chat menu's item below. */
export async function pinToRight(page: Page, agentId: string, chatId: string): Promise<void> {
  await page.goto(`${BASE_URL}/agent/${agentId}/c/${chatId}`);
  if ((page.viewportSize()?.width ?? 1440) >= 1024) {
    const pin = page.getByTestId("agent-pin-right");
    await expect(pin).toHaveAttribute("aria-pressed", "false");
    await pin.click();
    await expect(pin).toHaveAttribute("aria-pressed", "true");
  } else {
    await page.getByTestId("agent-chat-menu-button").click();
    await page.getByTestId("agent-chat-pin-right").click();
  }
  await expect.poll(async () => (await storedDock(page))?.item?.conversationId ?? null).toBe(chatId);
}

/** The dock the browser remembers (zustand's `ocw.shell` entry: `{ state: { dock } }`), or null when none is stored. */
export async function storedDock(page: Page): Promise<StoredDock | null> {
  return page.evaluate(() => {
    try {
      const raw = localStorage.getItem("ocw.shell");
      const dock = raw ? (JSON.parse(raw) as { state?: { dock?: unknown } }).state?.dock : null;
      return (dock ?? null) as StoredDock | null;
    } catch {
      return null;
    }
  });
}

/**
 * Init script: `window.Notification` becomes a recorder (as notification-prefs.spec), permission "granted", so a page's
 * pop-ups land in `window.__notes` and every permission prompt counts in `window.__permissionRequests`. Install it with
 * `context.addInitScript(installNotificationRecorder)`: the context's popups get it too.
 */
export function installNotificationRecorder(): void {
  window.__notes = [];
  window.__permissionRequests = 0;
  class RecordingNotification {
    static get permission(): NotificationPermission {
      return "granted";
    }
    static async requestPermission(): Promise<NotificationPermission> {
      window.__permissionRequests += 1;
      return "granted";
    }
    title: string;
    body: string;
    tag: string;
    onclick: (() => void) | null = null;
    constructor(title: string, opts?: NotificationOptions) {
      this.title = title;
      this.body = opts?.body ?? "";
      this.tag = opts?.tag ?? "";
      window.__notes.push(this);
    }
    close() {}
  }
  Object.defineProperty(window, "Notification", {
    value: RecordingNotification,
    configurable: true,
    writable: true,
  });
}

/** The OS pop-ups a page asked for so far, and how many permission prompts it raised. */
export async function osNotifications(
  page: Page,
): Promise<{ notes: Array<{ title: string; body: string; tag: string }>; prompts: number }> {
  return page.evaluate(() => ({
    notes: (window.__notes ?? []).map(({ title, body, tag }) => ({ title, body, tag })),
    prompts: window.__permissionRequests ?? 0,
  }));
}

/** How many pop-ups on `page` carry `text` in their body. */
export async function notesWith(page: Page, text: string): Promise<number> {
  return (await osNotifications(page)).notes.filter((n) => n.body.includes(text)).length;
}

/** The turn the fake cell got for `agentId` on the message whose id or text is `message` (a held turn stays open). */
export async function heldTurn(
  plugin: FakeCellPlugin,
  agentId: string,
  message: string,
): Promise<MentionPayload> {
  const ev = await plugin.waitFor((e) => {
    if (e.type !== "agent.mention.v1") return false;
    const m = e.data as unknown as MentionPayload;
    return m.agent.id === agentId && (m.message.id === message || m.message.text === message);
  }, 20_000);
  return ev.data as unknown as MentionPayload;
}

/**
 * Types for a held turn again (the plugin's typing ping), so the web's 12 s typing TTL never ends the line while a test
 * reads it: the line stays until the turn is stopped, like a real run that keeps typing.
 */
export async function keepTyping(plugin: FakeCellPlugin, turn: MentionPayload): Promise<void> {
  const res = await plugin.typing(turn);
  expect(res.status, `typing for ${turn.eventId}`).toBeLessThan(300);
}

/**
 * Waits until `line` shows `text` for a held turn, typing again until it does: typing is ephemeral (never replayed), so
 * a page that subscribed after the last ping shows the line at the next one, as with a real run that keeps typing.
 */
export async function expectTyping(
  plugin: FakeCellPlugin,
  turn: MentionPayload,
  line: Locator,
  text: string,
): Promise<void> {
  await expect(async () => {
    await keepTyping(plugin, turn);
    await expect(line).toContainText(text, { timeout: 2_000 });
  }).toPass({ timeout: 20_000 });
}

/** A fresh organization bot named `name` (an older one of that name is deleted first): its id and @handle. */
export async function freshTeamBot(
  admin: APIRequestContext,
  name: string,
): Promise<{ id: string; username: string }> {
  const listed = (await (await admin.get("/api/v1/agents")).json()) as {
    agents: Array<{ id: string; name: string; scope?: string }>;
  };
  for (const a of listed.agents.filter((x) => x.name === name && x.scope !== "personal")) {
    expect((await admin.delete(`/api/v1/agents/${a.id}`)).ok(), `delete ${name}`).toBe(true);
  }
  const res = await admin.post("/api/v1/agents", {
    data: {
      name,
      description: "Answers questions for the team.",
      instructions: "Answer briefly.",
      modelProvider: "mock",
      modelId: "mock-1",
    },
  });
  expect(res.ok(), `create team bot ${name}: ${res.status()}`).toBe(true);
  return (await res.json()) as { id: string; username: string };
}
