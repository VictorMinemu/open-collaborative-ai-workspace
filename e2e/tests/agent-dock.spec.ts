import { type APIRequestContext, expect, type Page, test } from "@playwright/test";
import { expectNoSeriousA11y } from "../support/a11y";
import { apiAs, BASE_URL, ensureMember, openAs, SAM } from "../support/actors";
import {
  expectTyping,
  freshTeamBot,
  heldTurn,
  installNotificationRecorder,
  keepTyping,
  notesWith,
  osNotifications,
  pinToRight,
  storedDock,
} from "../support/agent-dock";
import { agentReply, chatsOf, freshPersonalAgent } from "../support/agent-section";
import { addBot, waitBotReady } from "../support/automations";
import { cellToken } from "../support/cell-token";
import { ALEX, freshChannel, messageRow, postAs } from "../support/chat";
import { FakeCellPlugin } from "../support/fake-cell-plugin";
import {
  captureReview,
  expectNoSidewaysScroll,
  expectTouchTargets,
  unnamedControls,
} from "../support/layout";
import { ADMIN, API_URL } from "./env";

/**
 * The right dock and "Open in a window" (07.23-30, D-06, D-18, AGS-05; UI-SPEC § 7). Pin to the right keeps an agent
 * chat beside every page: hidden while the Agent section shows that same chat, pushed beside Chat at 1440, resized by
 * keys and drag and remembered across a reload, collapsed by Enter on the separator, reached with F6, collapsed beside a
 * channel thread panel and re-expanded when it closes (unless collapsed by hand), an overlay that starts collapsed at
 * 1024, and a full-screen sheet from the top bar on a phone. Open in a window opens the bare `?window=1` window (no app
 * shell). No messages are needed: the agent's first chat (its DM) is pinned.
 *
 * 07.23-34 (AGS-05, AGS-07, AGS-08; UI-SPEC § 7, § 8, § Screenshots) adds the review pass against the fake cell: the
 * dock beside a channel with a held turn's "Working… · Stop" strip, the keyboard resize, the auto-collapse beside a
 * thread with the unread dot, the phone sheet, and the window at 480 × 760, which raises no OS notification, no
 * permission prompt and no title count while the main tab does (Pitfall 7); then Stop outside the Agent section: in a
 * channel the member who @mentioned a held team bot stops it from the turn's typing line, another member never gets
 * Stop, and the stopped run's late post is refused. Every reviewed screen is axe clean in light and dark, with no
 * unnamed control, 44 px targets below 1024 and no sideways scroll at 390 (`0723-dock-*`, `0723-window-480`,
 * `0723-stop-channel-*`).
 */

test.describe.configure({ mode: "serial" });

/**
 * The 07.23 screen gates (AGS-08): axe in light and dark on `root`, named controls, 44 px touch targets below 1024 on
 * the 07.23 controls under each of `targets` (default `root`), no sideways scroll.
 */
async function checkScreen(page: Page, root: string, targets: string | string[] = root): Promise<void> {
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await expectNoSeriousA11y(page, root);
  }
  await page.emulateMedia({ colorScheme: "light" });
  expect(await unnamedControls(page), "controls without an accessible name").toEqual([]);
  for (const t of Array.isArray(targets) ? targets : [targets]) await expectTouchTargets(page, t);
  await expectNoSidewaysScroll(page, root);
}

/** Sam hears every message of the pinned chat (a bot DM pops up only at level "all", `decideNotify`). */
async function notifyAll(api: APIRequestContext, conversationId: string): Promise<void> {
  const res = await api.put(`/api/v1/conversations/${conversationId}/notification-settings`, {
    data: { level: "all" },
  });
  expect(res.ok(), `notification level all: ${res.status()}`).toBe(true);
}

/** Notification prefs at their defaults (web pop-ups on, no DND) and the inbox read, so counts start at zero. */
async function quietInbox(api: APIRequestContext): Promise<void> {
  const prefs = await api.put("/api/v1/notification-prefs", {
    data: { dndUntil: null, desktopEnabled: true, webEnabled: true, defaultLevel: "mentions" },
  });
  expect(prefs.ok(), "reset notification prefs").toBe(true);
  expect((await api.post("/api/v1/notifications/read", { data: { all: true } })).ok()).toBe(true);
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/*
 * Phase 35 (D-16, the fixtures rule): the owner can no longer skip the interview. This spec is not about it, so the
 * agent comes from the shared `freshPersonalAgent`, which ends the interview right after the create (35-16's
 * `endInterview`): the start job then finds no running interview and starts no turn of its own beside the ones this spec holds.
 */
async function samWithFreshAgent() {
  const admin = await apiAs(ADMIN);
  const samId = await ensureMember(admin, SAM, "developer");
  const agent = await freshPersonalAgent(SAM, samId);
  const sam = await apiAs(SAM);
  const listed = (await (await sam.get("/api/v1/agents/personal")).json()) as {
    bots: Array<{ id: string; name: string }>;
  };
  const name = listed.bots.find((b) => b.id === agent.id)?.name ?? "";
  expect(name).not.toBe("");
  return { admin, sam, agent: { ...agent, name } };
}

const width = async (page: Page) => (await page.getByTestId("right-dock").boundingBox())?.width ?? 0;

test("pinned to the right at 1440: follows to Chat, resizes, is remembered, gives way to a thread, opens in a window", async ({
  browser,
}, info) => {
  test.skip(info.project.name !== "desktop", "the phone sheet has its own test below");
  test.setTimeout(150_000);
  const { admin, sam, agent } = await samWithFreshAgent();
  const channel = await freshChannel(admin, [sam], "dock");
  const root = await postAs(sam, channel.id, "Where do we ship the Q1 launch?");
  const s = await openAs(browser, SAM, info.project.name);
  try {
    const { page } = s;
    await page.goto(`${BASE_URL}/agent/${agent.id}/c/${agent.dmId}`);
    const pinRight = page.getByTestId("agent-pin-right");
    const dock = page.getByTestId("right-dock");

    // ---- Pin to the right: pressed; the dock stays hidden while this chat is the page (same-chat rule)
    await expect(pinRight).toHaveAttribute("aria-pressed", "false");
    await expect(pinRight).toHaveAccessibleName("Pin to the right");
    await pinRight.click();
    await expect(pinRight).toHaveAttribute("aria-pressed", "true");
    await expect(pinRight).toHaveAccessibleName("Unpin from the right");
    await expect(dock).toHaveCount(0);

    // ---- Chat: the dock pushes the page, 400 px, with the chat's header and its compact body
    await page.goto(`${BASE_URL}/chat/${channel.id}`);
    await expect(dock).toBeVisible();
    await expect(dock).toHaveAttribute("data-mode", "push");
    await expect(dock).toHaveAttribute("data-kind", "agent_chat");
    await expect(dock).toHaveAccessibleName("Pinned chat: First chat");
    await expect(dock.getByTestId("dock-header")).toContainText(agent.name);
    await expect(dock.getByTestId("dock-chat")).toBeVisible();
    await expect(dock.getByTestId("composer")).toBeVisible();
    expect(await width(page)).toBe(400);

    // ---- The separator: keys (moving it left widens the dock), saved at once
    const sep = page.getByTestId("dock-separator");
    await expect(sep).toHaveAttribute("aria-valuemin", "320");
    await expect(sep).toHaveAttribute("aria-valuemax", "720");
    await sep.focus();
    for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowLeft");
    await expect(sep).toHaveAttribute("aria-valuenow", "448");
    await expect(sep).toHaveAttribute("aria-valuetext", "448 pixels wide");
    expect(await width(page)).toBe(448);
    await page.keyboard.press("End");
    await expect(sep).toHaveAttribute("aria-valuenow", "720");
    await page.keyboard.press("Home");
    await expect(sep).toHaveAttribute("aria-valuenow", "320");

    // ---- Drag: the width follows the pointer and is saved on release; a reload restores it
    const box = await sep.boundingBox();
    if (!box) throw new Error("no separator box");
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 - 120, box.y + box.height / 2, { steps: 6 });
    await page.mouse.up();
    const dragged = await width(page);
    expect(dragged).toBeGreaterThan(430);
    expect(dragged).toBeLessThan(450);
    await page.reload();
    await expect(dock).toBeVisible();
    expect(await width(page)).toBe(dragged);

    // ---- F6: page → dock → page
    const composer = page.getByTestId("composer").first();
    await composer.click();
    await page.keyboard.press("F6");
    await expect(page.locator("#right-dock")).toBeFocused();
    await page.keyboard.press("F6");
    await expect(composer).toBeFocused();

    // ---- Enter on the separator collapses to the strip; its tile expands it again
    await sep.focus();
    await page.keyboard.press("Enter");
    const strip = page.getByTestId("dock-collapsed");
    await expect(strip).toBeVisible();
    await expect(dock).toHaveCount(0);
    const expand = page.getByTestId("dock-expand");
    await expect(expand).toBeFocused();
    await expect(expand).toHaveAttribute("aria-expanded", "false");
    await expect(expand).toHaveAccessibleName("Show pinned chat: First chat");
    await expand.click();
    await expect(dock).toBeVisible();

    // ---- A thread panel collapses the dock; closing it re-expands; a manual collapse stays
    await page.goto(`${BASE_URL}/chat/${channel.id}?thread=${root.id}`);
    await expect(page.getByTestId("thread-panel")).toBeVisible();
    await expect(strip).toBeVisible();
    await expect(dock).toHaveCount(0);
    await page.getByTestId("close-thread").click();
    await expect(dock).toBeVisible();
    await page.getByTestId("dock-collapse").click();
    await expect(strip).toBeVisible();
    await page.goto(`${BASE_URL}/chat/${channel.id}?thread=${root.id}`);
    await expect(page.getByTestId("thread-panel")).toBeVisible();
    await page.getByTestId("close-thread").click();
    await expect(page.getByTestId("thread-panel")).toHaveCount(0);
    await expect(strip).toBeVisible();
    await expect(dock).toHaveCount(0);
    await expand.click();

    // ---- Open in a window: the bare window, no app shell, titled "{emoji} {title} — {Agent}"
    const [popup] = await Promise.all([
      page.waitForEvent("popup"),
      page.getByTestId("dock-open-window").click(),
    ]);
    await popup.waitForLoadState();
    await expect(popup).toHaveURL(`${BASE_URL}/agent/c/${agent.dmId}?window=1`);
    const win = popup.getByTestId("agent-window");
    await expect(win).toBeVisible();
    await expect(win).toHaveAccessibleName("First chat");
    await expect(popup.getByRole("heading", { level: 1 })).toHaveText("First chat");
    // The window's title is the chat's title and the agent's name as plain text, with no emoji before it (83b35b611).
    await expect(popup).toHaveTitle(new RegExp(`^First chat — ${escapeRegExp(agent.name)}$`));
    await expect(popup.getByTestId("app-shell")).toHaveCount(0);
    await expect(popup.getByTestId("nav-agent")).toHaveCount(0);
    await expect(popup.getByTestId("agent-pin-right")).toHaveCount(0);
    // The window is a column of exactly the viewport: the composer sits at its bottom, never pushed out by the messages.
    await expect(popup.getByTestId("composer")).toBeInViewport();
    await popup.close();

    // ---- Open in Agent hides the dock (the page shows that chat); Close in the dock unpins
    await page.getByTestId("dock-open-agent").click();
    await expect(page).toHaveURL(`${BASE_URL}/agent/${agent.id}/c/${agent.dmId}`);
    await expect(dock).toHaveCount(0);
    await expect(pinRight).toHaveAttribute("aria-pressed", "true");
    await page.goto(`${BASE_URL}/chat/${channel.id}`);
    await page.getByTestId("dock-close").click();
    await expect(dock).toHaveCount(0);
    await page.reload();
    await expect(page.getByTestId("message").first()).toBeVisible();
    await expect(dock).toHaveCount(0);
  } finally {
    await s.context.close();
    await sam.dispose();
    await admin.dispose();
  }
});

test("1024: the dock overlays the page's right edge and starts collapsed on load", async ({
  browser,
}, info) => {
  test.skip(info.project.name !== "desktop", "a laptop width");
  test.setTimeout(90_000);
  const { admin, sam, agent } = await samWithFreshAgent();
  const s = await openAs(browser, SAM, info.project.name);
  try {
    const { page } = s;
    await page.setViewportSize({ width: 1024, height: 800 });
    await page.goto(`${BASE_URL}/agent/${agent.id}/c/${agent.dmId}`);
    await page.getByTestId("agent-pin-right").click();
    await page.goto(`${BASE_URL}/chat`);
    const strip = page.getByTestId("dock-collapsed");
    await expect(strip).toBeVisible();
    const main = page.locator("main");
    const before = (await main.boundingBox())?.width ?? 0;
    await page.getByTestId("dock-expand").click();
    const dock = page.getByTestId("right-dock");
    await expect(dock).toHaveAttribute("data-mode", "overlay");
    await expect(page.getByTestId("dock-separator")).toHaveAttribute("aria-valuemax", "512");
    // An overlay: the page keeps its width.
    expect((await main.boundingBox())?.width ?? 0).toBe(before);
    // While the overlay is expanded, the underlying workspace must stay inert.
    const overlay = page.getByRole("dialog").filter({ has: dock });
    await expect(overlay).toHaveAttribute("aria-modal", "true");
    await expect(dock.getByTestId("dock-collapse")).toBeFocused();
    await expect.poll(() => main.evaluate((el) => !!el.closest("[inert]"))).toBe(true);
    await page.keyboard.press("Escape");
    await expect(dock).toHaveCount(0);
    await expect(strip).toBeVisible();
    await expect(page.getByTestId("dock-expand")).toBeFocused();
    await expect.poll(() => main.evaluate((el) => !!el.closest("[inert]"))).toBe(false);
    await main.click({ position: { x: 40, y: 200 } });
    await expect(strip).toBeVisible();
  } finally {
    await s.context.close();
    await sam.dispose();
    await admin.dispose();
  }
});

test("390: pin from the chat menu, open the pinned chat from the top bar as a sheet, close keeps it, Unpin clears it", async ({
  browser,
}, info) => {
  test.skip(info.project.name !== "mobile", "the phone sheet");
  test.setTimeout(90_000);
  const { admin, sam, agent } = await samWithFreshAgent();
  const s = await openAs(browser, SAM, info.project.name);
  try {
    const { page } = s;
    await page.goto(`${BASE_URL}/agent/${agent.id}/c/${agent.dmId}`);
    await expect(page.getByTestId("agent-pin-right")).toHaveCount(0);
    await expect(page.getByTestId("agent-open-window")).toHaveCount(0);
    await page.getByTestId("agent-chat-menu-button").click();
    const item = page.getByTestId("agent-chat-pin-right");
    await expect(item).toHaveText("Pin to the right");
    await item.click();
    const button = page.getByTestId("pinned-chat-button");
    // The same chat is the page: no button yet.
    await expect(button).toHaveCount(0);

    await page.goto(`${BASE_URL}/chat`);
    await expect(button).toBeVisible();
    await expect(button).toHaveAccessibleName("Open pinned chat: First chat");
    await button.click();
    const dock = page.getByTestId("right-dock");
    await expect(dock).toBeVisible();
    await expect(dock).toHaveAttribute("data-mode", "sheet");
    await expect(page.getByTestId("dock-close")).toBeFocused();
    await expect(dock.getByTestId("dock-open-window")).toHaveCount(0);
    await expect(dock.getByTestId("dock-collapse")).toHaveCount(0);
    await expect(dock.getByTestId("composer")).toBeVisible();
    await expect(dock.getByTestId("dock-unpin")).toHaveText("Unpin");
    await expect(dock.getByTestId("dock-open-agent")).toBeVisible();
    // The pin lives in this browser's prefs (`ocw.shell`), never on the server.
    expect((await storedDock(page))?.item?.conversationId).toBe(agent.dmId);
    await checkScreen(page, '[data-testid="right-dock"]');
    await captureReview(page, "0723-dock-390");

    // Close keeps the pin and returns focus to the top-bar button.
    await page.getByTestId("dock-close").click();
    await expect(dock).toHaveCount(0);
    await expect(button).toBeFocused();
    await button.click();
    await page.getByTestId("dock-unpin").click();
    await expect(dock).toHaveCount(0);
    await expect(button).toHaveCount(0);
  } finally {
    await s.context.close();
    await sam.dispose();
    await admin.dispose();
  }
});

test("review at 1440: the working dock beside a channel, the keyboard resize, the collapse beside a thread with the unread dot, and a window that never notifies", async ({
  browser,
}, info) => {
  test.skip(info.project.name !== "desktop", "1440 and the 480 window; the phone sheet is reviewed above");
  test.setTimeout(180_000);
  const token = cellToken();
  test.skip(!token, "OCW_CELL_TOKEN is not configured");
  const { admin, sam, agent } = await samWithFreshAgent();
  const channel = await freshChannel(admin, [sam], "dock");
  const elsewhere = await freshChannel(admin, [sam], "news");
  const root = await postAs(admin, channel.id, "Launch checklist for Thursday");
  await quietInbox(sam);
  await notifyAll(sam, agent.dmId);
  /** Bots whose turns the fake cell keeps open (typing, until a Stop). */
  const held = new Set<string>();
  const plugin = new FakeCellPlugin({
    apiUrl: API_URL,
    token,
    autoAck: true,
    autoReply: true,
    autoDone: true,
    replyText: agentReply,
    holdAgents: held,
    afterStop: true,
  });
  await plugin.start();
  const s = await openAs(browser, SAM, info.project.name);
  // Every page of this context (the popup included) records the OS pop-ups and permission prompts it asks for.
  await s.context.addInitScript(installNotificationRecorder);
  try {
    const { page } = s;
    await pinToRight(page, agent.id, agent.dmId);
    await page.goto(`${BASE_URL}/chat/${channel.id}`);
    const dock = page.getByTestId("right-dock");
    await expect(dock).toHaveAttribute("data-mode", "push");
    expect(await width(page)).toBe(400);

    // ---- A held turn: "Working… · Stop" under the dock's header, the dock's one Stop
    held.add(agent.id);
    const ask = "Draft the launch notes";
    const box = dock.getByTestId("composer");
    await box.click();
    await box.fill(ask);
    await box.press("Enter");
    const turn = await heldTurn(plugin, agent.id, ask);
    const activity = dock.getByTestId("agent-activity");
    await expect(activity).toContainText("Working…");
    await expect(activity).toHaveAttribute("data-variant", "strip");
    const stop = activity.getByTestId("turn-stop");
    await expect(stop).toHaveAccessibleName(`Stop ${agent.name}`);
    await expect(stop).toHaveAttribute("data-event-id", turn.eventId);
    await expect(dock.getByTestId("turn-stop")).toHaveCount(1);
    await keepTyping(plugin, turn);
    await checkScreen(page, '[data-testid="right-dock"]');
    await keepTyping(plugin, turn);
    await captureReview(page, "0723-dock-1440");

    // ---- Stop from the dock: "Stopped", the strip goes, the run's late post is refused and never shows
    await keepTyping(plugin, turn);
    await stop.click();
    const stopped = dock.getByTestId("turn-stopped");
    await expect(stopped).toContainText("Stopped");
    await expect(stopped).toContainText(`${agent.name} stopped.`);
    await expect(activity).toHaveCount(0, { timeout: 8_000 });
    await expect
      .poll(() => plugin.stopProbes().find((p) => p.eventId === turn.eventId)?.post.status ?? 0, {
        timeout: 15_000,
      })
      .toBe(409);
    await expect(dock.getByText("Still working after the stop.")).toHaveCount(0);
    held.delete(agent.id);

    // ---- The separator by keys (← widens by 16, Shift by 64), focused with its grip and ring for the review
    const sep = page.getByTestId("dock-separator");
    await sep.focus();
    for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowLeft");
    await expect(sep).toHaveAttribute("aria-valuenow", "448");
    await page.keyboard.press("Shift+ArrowLeft");
    await expect(sep).toHaveAttribute("aria-valuenow", "512");
    await page.keyboard.press("Shift+ArrowRight");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowLeft");
    await expect(sep).toHaveAttribute("aria-valuenow", "448");
    await expect(sep).toHaveAttribute("aria-valuetext", "448 pixels wide");
    expect(await width(page)).toBe(448);
    await checkScreen(page, '[data-testid="right-dock"]');
    await sep.focus();
    await expect(sep).toBeFocused();
    await captureReview(page, "0723-dock-resize-1440");
    await page.keyboard.press("End");
    await expect(sep).toHaveAttribute("aria-valuenow", "720");
    await page.keyboard.press("Home");
    await expect(sep).toHaveAttribute("aria-valuenow", "320");
    for (let i = 0; i < 5; i++) await page.keyboard.press("ArrowLeft");
    await expect(sep).toHaveAttribute("aria-valuenow", "400");

    // ---- Remembered by this browser: the item and the width come back after a reload
    await page.reload();
    await expect(dock).toBeVisible();
    expect(await width(page)).toBe(400);
    const remembered = await storedDock(page);
    expect(remembered?.item).toMatchObject({
      kind: "agent_chat",
      conversationId: agent.dmId,
      agentId: agent.id,
    });
    expect(remembered?.width).toBe(400);

    // ---- A thread collapses the dock; a new bot message while collapsed shows the unread dot and pops up once
    await page.goto(`${BASE_URL}/chat/${channel.id}?thread=${root.id}`);
    await expect(page.getByTestId("thread-panel")).toBeVisible();
    const strip = page.getByTestId("dock-collapsed");
    await expect(strip).toBeVisible();
    await expect(dock).toHaveCount(0);
    await expect(strip.getByTestId("dock-unread")).toHaveCount(0);
    expect(await storedDock(page)).toMatchObject({ collapsed: true, autoCollapsed: true });
    const news = "Any news on the launch?";
    await postAs(sam, agent.dmId, news);
    await expect(strip.getByTestId("dock-unread")).toBeVisible({ timeout: 20_000 });
    // ADR-0113: the DM is named from the owner's first message there ("Draft the launch notes" above), so from here on
    // the dock and the window carry that title, read once the titler has settled, instead of "First chat".
    const dmTitle = async () => (await chatsOf(sam, agent.id)).find((c) => c.id === agent.dmId);
    await expect
      .poll(async () => (await dmTitle())?.titleSource, { timeout: 20_000, message: "the DM is named" })
      .not.toBe("pending");
    const named = (await dmTitle())?.title ?? "";
    expect(named, "the DM's title after the owner's first message").not.toBe("First chat");
    expect(named).not.toBe("");
    await expect(page.getByTestId("dock-expand")).toHaveAccessibleName(
      `Show pinned chat: ${named} (new messages)`,
    );
    await expect.poll(() => notesWith(page, `On it: ${news}`), { timeout: 15_000 }).toBe(1);
    await checkScreen(page, '[data-testid="dock-collapsed"]');
    await checkScreen(page, '[data-testid="thread-panel"]');
    await captureReview(page, "0723-dock-collapsed-1440");

    // ---- Closing the thread re-expands the dock (the collapse was automatic) with the new message in it
    await page.getByTestId("close-thread").click();
    await expect(dock).toBeVisible();
    await expect(dock.getByText(`On it: ${news}`)).toBeVisible();
    await expect(strip).toHaveCount(0);

    // ---- Open in a window: the bare window at 480 × 760
    const [popup] = await Promise.all([
      page.waitForEvent("popup"),
      dock.getByTestId("dock-open-window").click(),
    ]);
    await popup.setViewportSize({ width: 480, height: 760 });
    await expect(popup).toHaveURL(`${BASE_URL}/agent/c/${agent.dmId}?window=1`);
    const win = popup.getByTestId("agent-window");
    await expect(win).toBeVisible();
    await expect(popup.getByTestId("app-shell")).toHaveCount(0);
    await expect(popup.getByTestId("nav-agent")).toHaveCount(0);
    await expect(popup.getByTestId("right-dock")).toHaveCount(0);
    await expect(win.getByText(`On it: ${news}`)).toBeVisible();

    // ---- A bot message: the main tab pops up once; the window shows it and raises nothing
    const more = "One more line for the notes";
    await postAs(sam, agent.dmId, more);
    await expect(win.getByText(`On it: ${more}`)).toBeVisible({ timeout: 20_000 });
    // With more messages than fit, the list scrolls inside the window and the composer stays in view.
    await expect(win.getByTestId("composer")).toBeInViewport();
    await expect.poll(() => notesWith(page, `On it: ${more}`), { timeout: 15_000 }).toBe(1);

    // ---- A mention elsewhere: the main tab pops up and counts it in its title; the window's title has no count
    await postAs(admin, elsewhere.id, "@sam can you check the launch notes?");
    await expect(page).toHaveTitle(/^\(1\) /, { timeout: 10_000 });
    await expect.poll(() => notesWith(page, "can you check the launch notes"), { timeout: 15_000 }).toBe(1);
    expect(await osNotifications(popup)).toEqual({ notes: [], prompts: 0 });
    await expect(popup).toHaveTitle(new RegExp(`^${escapeRegExp(named)} — ${escapeRegExp(agent.name)}$`));
    // Touch targets: the window's header and composer. The messages' hover toolbar is a pointer-only surface (hidden
    // where there is no hover; a touch screen gets the long-press sheet) that predates this phase.
    await checkScreen(popup, '[data-testid="agent-window"]', [
      '[data-testid="agent-window-header"]',
      '[data-testid="agent-window"] div:has(> [data-testid="composer"])',
    ]);
    // The pointer off the messages, so no hover toolbar covers the review.
    await popup.mouse.move(240, 1);
    await captureReview(popup, "0723-window-480");
    // Still nothing from the window after the review (its theme switches re-render it).
    expect(await osNotifications(popup)).toEqual({ notes: [], prompts: 0 });
    await popup.close();
  } finally {
    await s.context.close();
    await plugin.stop();
    await sam.dispose();
    await admin.dispose();
  }
});

test("Stop in a channel: the member who @mentioned a held team bot stops it from the turn's typing line; another member never gets Stop", async ({
  browser,
}, info) => {
  test.setTimeout(150_000);
  const project = info.project.name;
  const w = project === "mobile" ? "390" : "1440";
  const token = cellToken();
  test.skip(!token, "OCW_CELL_TOKEN is not configured");
  const admin = await apiAs(ADMIN);
  await ensureMember(admin, ALEX, "developer");
  await ensureMember(admin, SAM, "developer");
  const alex = await apiAs(ALEX);
  const sam = await apiAs(SAM);
  const bot = await freshTeamBot(admin, "Relay");
  const plugin = new FakeCellPlugin({
    apiUrl: API_URL,
    token,
    autoAck: true,
    autoReply: true,
    autoDone: true,
    holdAgents: new Set([bot.id]),
    afterStop: true,
  });
  await plugin.start();
  await waitBotReady(admin, bot.id);
  const ops = await freshChannel(admin, [alex, sam], "ops");
  await addBot(admin, ops.id, bot.id);
  // P asked; Q is a plain member (no moderation right in the channel).
  const p = await openAs(browser, ALEX, project);
  const q = await openAs(browser, SAM, project);
  try {
    const root = await postAs(alex, ops.id, `@${bot.username} summarise the incident for the postmortem`, {
      mentions: [{ kind: "agent", id: bot.id }],
    });
    const turn = await heldTurn(plugin, bot.id, root.id);
    const channelLine = (page: Page) =>
      page.locator('[data-testid="typing-indicator"]:not([data-testid="thread-panel"] *)');
    const threadLine = (page: Page) => page.getByTestId("thread-panel").getByTestId("typing-indicator");

    // ---- The channel: the turn runs in the mention's thread, so the channel's line says so and offers no Stop
    for (const { page } of [p, q]) {
      await page.goto(`${BASE_URL}/chat/${ops.id}`);
      await expect(messageRow(page, root.id)).toBeVisible();
      await expectTyping(plugin, turn, channelLine(page), "Relay is replying in a thread");
      await expect(channelLine(page).getByTestId("turn-stop")).toHaveCount(0);
    }

    // ---- The thread: P sees "Relay is typing… · Stop"; Q sees the same line without Stop
    for (const { page } of [p, q]) {
      await page.goto(`${BASE_URL}/chat/${ops.id}?thread=${root.id}`);
      await expect(page.getByTestId("thread-panel")).toBeVisible();
    }
    const pLine = threadLine(p.page);
    await expectTyping(plugin, turn, pLine, "Relay is typing…");
    const stop = pLine.getByTestId("turn-stop");
    await expect(stop).toHaveAccessibleName("Stop Relay");
    await expect(stop).toHaveAttribute("data-event-id", turn.eventId);
    await expectTyping(plugin, turn, threadLine(q.page), "Relay is typing…");
    await expect(q.page.getByTestId("turn-stop")).toHaveCount(0);
    // Touch targets: the 07.23 controls (the typing line's Stop); the thread's header predates this phase.
    await checkScreen(
      p.page,
      '[data-testid="thread-panel"]',
      '[data-testid="thread-panel"] [data-testid="typing-indicator"]',
    );
    await keepTyping(plugin, turn);
    await captureReview(p.page, `0723-stop-channel-${w}`);

    // ---- Stop: the line clears on both pages at once (well inside the 12 s typing TTL); P hears "Relay stopped."
    await keepTyping(plugin, turn);
    await expect(stop).toBeVisible();
    await stop.click();
    const stopped = pLine.getByTestId("turn-stopped");
    await expect(stopped).toContainText("Stopped");
    await expect(stopped).toContainText("Relay stopped.");
    await expect(pLine).not.toContainText("Relay is typing", { timeout: 5_000 });
    await expect(threadLine(q.page)).not.toContainText("Relay is typing", { timeout: 5_000 });
    await expect(q.page.getByTestId("turn-stopped")).toHaveCount(0);

    // ---- The run keeps going after the stop (the fake's probe): its tool call and its post are refused
    await expect
      .poll(() => plugin.stopProbes().find((x) => x.eventId === turn.eventId) ?? null, { timeout: 15_000 })
      .not.toBeNull();
    const probe = plugin.stopProbes().find((x) => x.eventId === turn.eventId);
    expect(probe?.toolCall.body?.reason, JSON.stringify(probe?.toolCall.body)).toBe("turn_stopped");
    expect(probe?.post.status, JSON.stringify(probe?.post.body)).toBe(409);
    await expect
      .poll(() => plugin.doneReports.find((d) => d.eventId === turn.eventId)?.outcome ?? null)
      .toBe("stopped");
    for (const { page } of [p, q]) {
      await expect(page.getByText("Still working after the stop.")).toHaveCount(0);
      await expect(page.locator('[data-testid="message"][data-author-kind="agent"]')).toHaveCount(0);
    }
  } finally {
    await p.context.close();
    await q.context.close();
    await plugin.stop();
    await admin.delete(`/api/v1/agents/${bot.id}`);
    await alex.dispose();
    await sam.dispose();
    await admin.dispose();
  }
});
