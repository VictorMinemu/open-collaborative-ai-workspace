import { randomUUID } from "node:crypto";
import { type APIRequestContext, expect, type Locator, type Page, test } from "@playwright/test";
import { apiAs, BASE_URL, ensureMember, openAs, SAM } from "../support/actors";
import { agentReply, freshPersonalAgent } from "../support/agent-section";
import { cellToken } from "../support/bot-tools";
import { FakeCellPlugin } from "../support/fake-cell-plugin";
import { ADMIN, API_URL } from "./env";

/**
 * Managing an agent chat from the list (07.23-28, D-04, D-05, AGS-03, AGS-04; UI-SPEC § 4.3, § 4.4, § 6, § Interaction
 * (List)). On a desktop each row's options button shows on hover or focus only, opens from the keyboard and returns
 * focus on Escape; the row menu (the chat menu's items) pins, marks read and unread, renames in place (Enter saves,
 * Escape cancels, focus comes back to the row), opens the emoji picker under the row's emoji, and archives: the open
 * chat moves to the newest other chat and Undo brings it back, any other row only leaves the list. On a phone the
 * button is always there at 44 × 44 and a long press opens the same menu as a sheet titled with the chat, without
 * opening the chat.
 */

test.describe.configure({ mode: "serial" });

/**
 * 07.26 (D-01, D-44): a new personal agent starts its onboarding interview by itself. This spec is not about the
 * interview, so the owner skips it right after creating the agent (`POST /agents/:id/onboarding { action: "skip" }`):
 * the start job then finds no running interview and posts nothing in the first chat.
 */
async function skipInterview(api: APIRequestContext, agentId: string): Promise<void> {
  const res = await api.post(`/api/v1/agents/${agentId}/onboarding`, { data: { action: "skip" } });
  expect(res.ok(), `skip the interview: ${res.status()}`).toBe(true);
  expect(((await res.json()) as { status: string | null }).status).toBe("skipped");
}

/** Sam's recreated personal agent with a second chat "Supplier contract" (📝) that holds the agent's answer. */
async function samWithTwoChats(): Promise<{
  id: string;
  dmId: string;
  chatId: string;
  sam: APIRequestContext;
}> {
  const admin = await apiAs(ADMIN);
  const samId = await ensureMember(admin, SAM, "developer");
  await admin.dispose();
  const agent = await freshPersonalAgent(SAM, samId);
  const sam = await apiAs(SAM);
  await skipInterview(sam, agent.id);
  // The agent's answer (fake cell): a message that is not Sam's, so the chat can be marked unread.
  const plugin = new FakeCellPlugin({
    apiUrl: API_URL,
    token: cellToken() ?? "",
    autoAck: true,
    autoReply: true,
    replyText: agentReply,
  });
  await plugin.start();
  let chatId: string;
  try {
    const created = await sam.post(`/api/v1/agents/${agent.id}/chats`, {
      data: { clientMessageId: `cm-${randomUUID()}`, body: "Draft the supplier contract" },
    });
    expect(created.ok(), `create chat: ${created.status()}`).toBe(true);
    chatId = ((await created.json()) as { chat: { id: string } }).chat.id;
    await expect
      .poll(
        async () => {
          const res = await sam.get(`/api/v1/conversations/${chatId}/messages?limit=10`);
          const page = (await res.json()) as { messages: Array<{ authorKind: string }> };
          return page.messages.some((m) => m.authorKind !== "user");
        },
        { timeout: 20_000 },
      )
      .toBe(true);
  } finally {
    await plugin.stop();
  }
  // The owner's title and emoji win for good: the automatic titler never changes them afterwards.
  const named = await sam.patch(`/api/v1/agent-chats/${chatId}`, {
    data: { title: "Supplier contract", emoji: "memo" },
  });
  expect(named.ok(), `name chat: ${named.status()}`).toBe(true);
  return { ...agent, chatId, sam };
}

const rowOf = (page: Page, chatId: string) =>
  page.locator(`[data-testid="agent-chat-row"][data-chat-id="${chatId}"]`);

async function openRowMenu(row: Locator): Promise<Locator> {
  await row.hover();
  await row.getByTestId("agent-chat-row-menu-button").click();
  const menu = row.page().getByTestId("agent-chat-row-menu");
  await expect(menu).toBeVisible();
  return menu;
}

test("the row menu: keyboard, pin, read state, rename and emoji in place, archive with Undo (1440)", async ({
  browser,
}, info) => {
  test.skip(info.project.name !== "desktop", "the phone has its own test below");
  test.setTimeout(150_000);
  test.skip(!cellToken(), "OCW_CELL_TOKEN is not configured");
  const agent = await samWithTwoChats();
  const sam = await openAs(browser, SAM, info.project.name);
  try {
    const { page } = sam;
    await page.goto(`${BASE_URL}/agent/${agent.id}/c/${agent.dmId}`);
    const first = rowOf(page, agent.dmId);
    const second = rowOf(page, agent.chatId);
    await expect(second).toContainText("Supplier contract");
    const button = second.getByTestId("agent-chat-row-menu-button");
    const link = second.getByRole("link");

    // ---- Hidden until the row is hovered or holds focus
    await page.mouse.move(1400, 880);
    await expect(button).toHaveCSS("opacity", "0");
    await expect(button).toHaveAccessibleName("Options for Supplier contract");
    await second.hover();
    await expect(button).toHaveCSS("opacity", "1");
    await page.mouse.move(1400, 880);
    await expect(button).toHaveCSS("opacity", "0");
    // From the row: its one-tap Archive (ADR-0156), then its options.
    await link.focus();
    await page.keyboard.press("Tab");
    await expect(second.getByTestId("agent-row-archive-button")).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(button).toBeFocused();
    await expect(button).toHaveCSS("opacity", "1");

    // ---- The keyboard opens it (Enter, ArrowDown); Escape closes and returns focus to the button
    const menu = page.getByTestId("agent-chat-row-menu");
    const unread = (await second.getAttribute("data-unread")) === "true";
    await page.keyboard.press("Enter");
    await expect(menu.getByRole("menuitem")).toHaveText([
      "Archive",
      "Pin to top",
      "Rename",
      "Change icon",
      "Move to group",
      unread ? "Mark as read" : "Mark as unread",
      "Invite a colleague",
      "Hand off to a team bot",
    ]);
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await expect(button).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(menu).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(button).toBeFocused();

    // Right click opens the same menu, without navigating the underlying chat.
    await link.click({ button: "right" });
    await expect(menu.getByRole("menuitem").first()).toHaveText("Archive");
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();

    // ---- Read state both ways (the dot follows)
    for (const next of unread ? ["false", "true"] : ["true", "false"]) {
      await openRowMenu(second);
      await page.getByTestId("agent-row-unread").click();
      await expect(second).toHaveAttribute("data-unread", next);
    }

    // ---- Pin to top: the row moves to Pinned at once
    await openRowMenu(second);
    await page.getByTestId("agent-row-pin").click();
    await expect(second).toHaveAttribute("data-pinned", "true");
    await expect(
      page
        .locator('[data-testid="agent-chat-group"][data-group="pinned"]')
        .locator(`[data-chat-id="${agent.chatId}"]`),
    ).toBeVisible();
    await openRowMenu(second);
    await expect(page.getByTestId("agent-row-pin")).toHaveText("Unpin from top");
    await page.keyboard.press("Escape");

    // ---- Rename in place: the emoji stays, Enter saves, focus returns to the row; Escape cancels
    await openRowMenu(second);
    await page.getByTestId("agent-row-rename").click();
    const input = second.getByTestId("agent-chat-row-title-input");
    await expect(input).toBeFocused();
    await expect(second.locator('[data-chat-icon="memo"]')).toBeVisible();
    await expect(second.getByRole("link")).toHaveCount(0);
    await input.fill("Supplier contract v2");
    await input.press("Enter");
    await expect(input).toHaveCount(0);
    await expect(second).toContainText("Supplier contract v2");
    await expect(link).toBeFocused();
    await openRowMenu(second);
    await page.getByTestId("agent-row-rename").click();
    await expect(input).toBeFocused();
    await input.fill("Not this");
    await input.press("Escape");
    await expect(second).toContainText("Supplier contract v2");
    await expect(second).not.toContainText("Not this");

    // ---- Change icon: the picker opens under the row's emoji, on the current one; a pick shows at once
    await openRowMenu(second);
    await page.getByTestId("agent-row-emoji").click();
    const picker = page.getByTestId("agent-emoji-picker");
    await expect(picker).toBeVisible();
    const option = (key: string) => picker.locator(`[data-testid="agent-emoji-option"][data-key="${key}"]`);
    await expect(option("memo")).toBeFocused();
    const emojiBox = await second.locator('[data-chat-icon="memo"]').boundingBox();
    const pickerBox = await picker.boundingBox();
    expect(pickerBox && emojiBox).toBeTruthy();
    if (pickerBox && emojiBox) {
      expect(pickerBox.y).toBeGreaterThanOrEqual(emojiBox.y + emojiBox.height - 1);
      expect(Math.abs(pickerBox.x - emojiBox.x)).toBeLessThan(24);
    }
    await page.keyboard.press("Escape");
    await expect(picker).toBeHidden();
    await expect(button).toBeFocused();
    await expect(second.locator('[data-chat-icon="memo"]')).toBeVisible();
    await openRowMenu(second);
    await page.getByTestId("agent-row-emoji").click();
    await option("rocket").click();
    await expect(picker).toBeHidden();
    await expect(second.locator('[data-chat-icon="rocket"]')).toBeVisible();

    // ---- Both survive a reload
    await page.reload();
    await expect(second).toContainText("Supplier contract v2");
    await expect(second.locator('[data-chat-icon="rocket"]')).toBeVisible();
    await expect(second).toHaveAttribute("data-pinned", "true");

    // ---- The agent's first chat always stays: neither its row nor its menu offers Archive
    await expect(first.getByTestId("agent-row-archive-button")).toHaveCount(0);
    await openRowMenu(first);
    await expect(page.getByTestId("agent-row-archive")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();

    // ---- Archive the open chat from its row: the newest other chat opens; Undo brings it back
    await link.click();
    await expect(page).toHaveURL(`${BASE_URL}/agent/${agent.id}/c/${agent.chatId}`);
    await openRowMenu(second);
    await page.getByTestId("agent-row-archive").click();
    await expect(page).toHaveURL(`${BASE_URL}/agent/${agent.id}/c/${agent.dmId}`);
    await expect(second).toHaveCount(0);
    await expect(page.getByText("Chat archived")).toBeVisible();
    await page.getByRole("button", { name: "Undo" }).click();
    await expect(page).toHaveURL(`${BASE_URL}/agent/${agent.id}/c/${agent.chatId}`);
    await expect(second).toBeVisible();
    await first.getByRole("link").click();
    await expect(page).toHaveURL(`${BASE_URL}/agent/${agent.id}/c/${agent.dmId}`);

    // ---- Archive a row that is not open: it leaves the list, the person stays
    await openRowMenu(second);
    await page.getByTestId("agent-row-archive").click();
    await expect(second).toHaveCount(0);
    await expect(page).toHaveURL(`${BASE_URL}/agent/${agent.id}/c/${agent.dmId}`);
    await expect(page.getByRole("button", { name: "Undo" })).toBeVisible();
    await first.getByRole("link").focus();
    await page.keyboard.press("ControlOrMeta+z");
    await expect(second).toBeVisible();
    await expect(page).toHaveURL(`${BASE_URL}/agent/${agent.id}/c/${agent.dmId}`);
  } finally {
    await sam.context.close();
    await agent.sam.dispose();
  }
});

test("on a phone the button is always there at 44 px and a long press opens the menu as a sheet (390)", async ({
  browser,
}, info) => {
  test.skip(info.project.name !== "mobile", "the desktop row menu is covered above");
  test.setTimeout(120_000);
  test.skip(!cellToken(), "OCW_CELL_TOKEN is not configured");
  const agent = await samWithTwoChats();
  const sam = await openAs(browser, SAM, info.project.name);
  try {
    const { page } = sam;
    const listUrl = `${BASE_URL}/agent/${agent.id}`;
    await page.goto(listUrl);
    const second = rowOf(page, agent.chatId);
    await expect(second).toContainText("Supplier contract");
    const button = second.getByTestId("agent-chat-row-menu-button");
    await expect(button).toHaveCSS("opacity", "1");
    const box = await button.boundingBox();
    expect(box?.width ?? 0).toBeGreaterThanOrEqual(44);
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);

    // ---- Long press: the sheet titled with the chat; the click that follows does not open the chat
    // By tag: once the sheet is open (modal), the row is outside the accessibility tree.
    const link = second.locator("a");
    const linkBox = await link.boundingBox();
    const point = { clientX: (linkBox?.x ?? 0) + 60, clientY: (linkBox?.y ?? 0) + 20 };
    const init = { pointerType: "touch", isPrimary: true, pointerId: 7, ...point };
    await link.dispatchEvent("pointerdown", init);
    await page.waitForTimeout(650);
    await link.dispatchEvent("pointerup", init);
    const sheet = page.getByTestId("agent-chat-row-menu");
    await expect(sheet).toBeVisible();
    await expect(sheet.getByRole("heading", { name: "Supplier contract" })).toBeVisible();
    await link.dispatchEvent("click", point);
    await page.waitForTimeout(300);
    await expect(page).toHaveURL(listUrl);

    // ---- Change icon from the sheet: the picker is a sheet too; a tap picks
    await expect(page.getByTestId("agent-row-emoji")).toBeVisible();
    await page.getByTestId("agent-row-emoji").click();
    const picker = page.getByTestId("agent-emoji-picker");
    await expect(picker.getByRole("heading", { name: "Choose an icon" })).toBeVisible();
    await picker.getByRole("option", { name: "Rocket" }).click();
    await expect(picker).toBeHidden();
    await expect(second.locator('[data-chat-icon="rocket"]')).toBeVisible();

    // ---- Rename from the button's sheet, in place
    await button.click();
    await expect(sheet).toBeVisible();
    await page.getByTestId("agent-row-rename").click();
    const input = second.getByTestId("agent-chat-row-title-input");
    await expect(input).toBeFocused();
    await input.fill("Supplier contract v2");
    await input.press("Enter");
    await expect(second).toContainText("Supplier contract v2");
    await expect(page).toHaveURL(listUrl);
  } finally {
    await sam.context.close();
    await agent.sam.dispose();
  }
});
