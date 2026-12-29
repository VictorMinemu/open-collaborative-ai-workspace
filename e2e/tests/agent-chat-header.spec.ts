import { type APIRequestContext, expect, test } from "@playwright/test";
import { apiAs, BASE_URL, ensureMember, openAs, SAM } from "../support/actors";
import { freshPersonalAgent, newChat } from "../support/agent-section";
import { ADMIN } from "./env";

/**
 * The open agent chat's header (07.23-23, D-04, D-05, AGS-03, AGS-04; UI-SPEC § 5.1, § 5.2, § 6). The owner renames the
 * chat in place (Escape cancels, the title persists), picks its emoji from the closed grid with the keyboard (focus
 * starts on the current emoji, arrows by 1 and 6, Home/End, Enter picks and returns focus to the tile, Escape changes
 * nothing), pins it from the chat menu, opens the picker from the menu, and archives another one: the chat moves away, the
 * toast offers Undo, and Undo brings it back. On a phone the picker is a bottom sheet titled "Choose an icon" with 44 px
 * options. No messages are needed: the agent's first chat (its DM) has the same menu.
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

async function samWithFreshAgent() {
  const admin = await apiAs(ADMIN);
  const samId = await ensureMember(admin, SAM, "developer");
  await admin.dispose();
  const agent = await freshPersonalAgent(SAM, samId);
  const sam = await apiAs(SAM);
  await skipInterview(sam, agent.id);
  await sam.dispose();
  return agent;
}

test("the owner renames in place, picks an emoji with the keyboard, pins, and archives with Undo (1440)", async ({
  browser,
}, info) => {
  test.skip(info.project.name !== "desktop", "the phone picker has its own test below");
  test.setTimeout(120_000);
  const agent = await samWithFreshAgent();
  const sam = await openAs(browser, SAM, info.project.name);
  try {
    const { page } = sam;
    await page.goto(`${BASE_URL}/agent/${agent.id}/c/${agent.dmId}`);
    const title = page.getByTestId("agent-chat-title");
    const tile = page.getByTestId("agent-chat-emoji");
    const row = page.locator(`[data-testid="agent-chat-row"][data-chat-id="${agent.dmId}"]`);
    await expect(title).toHaveText("First chat");
    await expect(page.getByTestId("agent-chat-header").getByRole("heading", { level: 1 })).toHaveText(
      "First chat",
    );

    // ---- Rename in place: Enter saves, Escape cancels
    await title.click();
    const input = page.getByTestId("agent-chat-title-input");
    await expect(input).toBeFocused();
    await input.fill("Supplier contract");
    await input.press("Enter");
    await expect(title).toHaveText("Supplier contract");
    await expect(row).toContainText("Supplier contract");
    await title.click();
    await input.fill("Not this");
    await input.press("Escape");
    await expect(title).toHaveText("Supplier contract");

    // ---- The emoji grid with the keyboard
    await expect(tile).toHaveAccessibleName("Change icon");
    await tile.click();
    const picker = page.getByTestId("agent-emoji-picker");
    await expect(picker).toBeVisible();
    await expect(picker.getByRole("listbox", { name: "Chat icon" })).toBeVisible();
    // 07.26 (D-52): the import chat's 📥 joined the grid as its last choice (25).
    await expect(picker.getByRole("option")).toHaveCount(25);
    const option = (key: string) => picker.locator(`[data-testid="agent-emoji-option"][data-key="${key}"]`);
    await expect(option("chat")).toBeFocused();
    await expect(option("chat")).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("ArrowRight");
    await expect(option("sparkles")).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(option("bell")).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await expect(option("rocket")).toBeFocused();
    await page.keyboard.press("End");
    // 07.26 (D-52): End reaches the last choice, the import chat's 📥 (it was 🎨 before 07.26).
    await expect(option("inbox")).toBeFocused();
    await page.keyboard.press("Home");
    await expect(option("chat")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(picker).toBeHidden();
    await expect(tile.locator("svg")).toBeVisible();

    await tile.click();
    await expect(option("chat")).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(option("laptop")).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await expect(option("bell")).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await expect(option("rocket")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(picker).toBeHidden();
    await expect(tile.locator('[data-chat-icon="rocket"]')).toBeVisible();
    await expect(tile).toBeFocused();
    await expect(row.locator('[data-chat-icon="rocket"]')).toBeVisible();

    // ---- Both survive a reload (the owner's choice is stored)
    await page.reload();
    await expect(title).toHaveText("Supplier contract");
    await expect(tile.locator('[data-chat-icon="rocket"]')).toBeVisible();

    // ---- The chat menu: the contract's items in order; Pin to top
    const menuButton = page.getByTestId("agent-chat-menu-button");
    await expect(menuButton).toHaveAccessibleName("Chat options");
    await menuButton.click();
    const menu = page.getByTestId("agent-chat-menu");
    // The agent's first chat always stays: no Archive here (ADR-0156).
    await expect(menu.getByRole("menuitem")).toHaveText([
      "Pin to top",
      "Rename",
      "Change icon",
      "Mark as unread",
      "Invite a colleague",
      "Hand off to a team bot",
      "Agent settings",
      "Export conversation",
    ]);
    await page.getByTestId("agent-chat-pin").click();
    await expect(row).toHaveAttribute("data-pinned", "true");
    await menuButton.click();
    await expect(page.getByTestId("agent-chat-pin")).toHaveText("Unpin from top");

    // ---- Change icon from the menu opens the picker on the current emoji
    await page.getByTestId("agent-chat-emoji-item").click();
    await expect(picker).toBeVisible();
    await expect(option("rocket")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(picker).toBeHidden();

    // ---- Archive another chat: it moves away to the newest one left, Undo brings it back
    const api = await apiAs(SAM);
    const other = await newChat(api, agent.id, "Plan the team offsite");
    await api.dispose();
    const otherRow = page.locator(`[data-testid="agent-chat-row"][data-chat-id="${other}"]`);
    await page.goto(`${BASE_URL}/agent/${agent.id}/c/${other}`);
    await expect(otherRow).toBeVisible();
    await menuButton.click();
    await expect(menu.getByRole("menuitem").first()).toHaveText("Archive");
    await page.getByTestId("agent-chat-archive").click();
    await expect(page).toHaveURL(`${BASE_URL}/agent/${agent.id}/c/${agent.dmId}`);
    await expect(page.getByText("Chat archived")).toBeVisible();
    await expect(otherRow).toHaveCount(0);
    await page.getByRole("button", { name: "Undo" }).click();
    await expect(page).toHaveURL(`${BASE_URL}/agent/${agent.id}/c/${other}`);
    await expect(otherRow).toBeVisible();
    await expect(page.getByTestId("agent-chat-archived-badge")).toHaveCount(0);
  } finally {
    await sam.context.close();
  }
});

test("on a phone the picker is a bottom sheet with 44 px options, and a tap picks (390)", async ({
  browser,
}, info) => {
  test.skip(info.project.name !== "mobile", "the desktop picker is covered above");
  test.setTimeout(90_000);
  const agent = await samWithFreshAgent();
  const sam = await openAs(browser, SAM, info.project.name);
  try {
    const { page } = sam;
    await page.goto(`${BASE_URL}/agent/${agent.id}/c/${agent.dmId}`);
    const tile = page.getByTestId("agent-chat-emoji");
    await expect(page.getByTestId("agent-back")).toBeVisible();
    const tileBox = await tile.boundingBox();
    expect(tileBox?.width ?? 0).toBeGreaterThanOrEqual(44);

    await tile.click();
    const picker = page.getByTestId("agent-emoji-picker");
    await expect(picker).toBeVisible();
    await expect(picker.getByRole("heading", { name: "Choose an icon" })).toBeVisible();
    for (const box of await Promise.all(
      (await picker.getByRole("option").all()).map((o) => o.boundingBox()),
    )) {
      expect(box?.width ?? 0).toBeGreaterThanOrEqual(44);
      expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
    }
    await picker.getByRole("option", { name: "Rocket" }).click();
    await expect(picker).toBeHidden();
    await expect(tile.locator('[data-chat-icon="rocket"]')).toBeVisible();

    // The chat menu is a sheet titled with the chat.
    await page.getByTestId("agent-chat-menu-button").click();
    const menu = page.getByTestId("agent-chat-menu");
    await expect(menu).toBeVisible();
    await expect(menu.getByRole("heading", { name: "First chat" })).toBeVisible();
    await expect(page.getByTestId("agent-chat-archive")).toHaveCount(0);
    await expect(page.getByTestId("agent-chat-export")).toHaveText("Export conversation");
  } finally {
    await sam.context.close();
  }
});
