import { expect, type Page, test } from "@playwright/test";
import { apiAs, BASE_URL, ensureMember, openAs, SAM } from "../support/actors";
import { freshPersonalAgent } from "../support/agent-section";
import { freshChannel, postAs } from "../support/chat";
import { ADMIN } from "./env";

/**
 * The right dock and "Open in a window" (07.23-30, D-06, D-18, AGS-05; UI-SPEC § 7). Pin to the right keeps an agent
 * chat beside every page: hidden while the Agent section shows that same chat, pushed beside Chat at 1440, resized by
 * keys and drag and remembered across a reload, collapsed by Enter on the separator, reached with F6, collapsed beside a
 * channel thread panel and re-expanded when it closes (unless collapsed by hand), an overlay that starts collapsed at
 * 1024, and a full-screen sheet from the top bar on a phone. Open in a window opens the bare `?window=1` window (no app
 * shell). No messages are needed: the agent's first chat (its DM) is pinned.
 */

test.describe.configure({ mode: "serial" });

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
    await expect(popup).toHaveTitle(new RegExp(` First chat — ${agent.name}$`));
    await expect(popup.getByTestId("app-shell")).toHaveCount(0);
    await expect(popup.getByTestId("nav-agent")).toHaveCount(0);
    await expect(popup.getByTestId("agent-pin-right")).toHaveCount(0);
    await expect(popup.getByTestId("composer")).toBeVisible();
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
    // Non-modal: Escape and a click on the page leave it open.
    await page.keyboard.press("Escape");
    await main.click({ position: { x: 40, y: 200 } });
    await expect(dock).toBeVisible();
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
