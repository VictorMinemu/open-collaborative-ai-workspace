import { expect, test } from "@playwright/test";
import { BASE_URL } from "../support/actors";
import { heldTurn } from "../support/agent-dock";
import { addAgent, removePersonalAgents } from "../support/agent-section";
import { botChat, review, sendText } from "../support/chat-ergonomics";
import { endInterview } from "../support/interview-seed";

test("quick chat starts a private chat, keeps follow-ups there and starts again only on New", async ({
  browser,
}) => {
  test.setTimeout(210_000);
  const f = await botChat(browser);
  const { page, sam, admin, nova, cell } = f;
  const quick = '[data-testid="quick-chat"]';
  try {
    const enable = await admin.put("/api/v1/dictation/settings", {
      data: { engine: "groq", apiKey: "gsk_ocw_0733_fake_dictation_key_for_the_isolated_test_only" },
    });
    expect(enable.ok()).toBe(true);
    const other = await addAgent(sam, "Atlas", "sky");
    expect(await endInterview(other.id), "Atlas is a normal agent outside the interview").toBe("skipped");
    const disable = await sam.patch(`/api/v1/agents/${other.id}`, { data: { enabled: false } });
    expect(disable.ok()).toBe(true);
    await page.goto(`${BASE_URL}/agent/quick`);
    await expect(page.getByTestId("quick-agent-picker")).toContainText(nova.name);
    await expect(page.getByTestId("dictation-button")).toBeVisible();
    await review(page, "quick-chat", quick);
    const desktop = page.viewportSize()?.width === 1440;
    if (desktop) await page.setViewportSize({ width: 640, height: 168 });
    await page.goto(`${BASE_URL}/agent/quick?window=quick`);
    await expect(page.getByTestId("composer")).toBeFocused();
    await expect(page.getByRole("navigation")).toHaveCount(0);
    await expect(page.getByTestId("quick-chat")).toHaveAttribute("data-size", "compact");
    if (desktop) await review(page, "quick-window", quick);
    const first = "What should I bring to the kickoff?";
    await sendText(page, first);
    const turn = await heldTurn(cell, nova.id, first);
    expect(turn.conversation.id).not.toBe(nova.dmId);
    expect(turn.conversation.kind).toBe("agent_chat");
    if (desktop) await page.setViewportSize({ width: 640, height: 520 });
    const link = page.getByTestId("quick-chat-open-in-app");
    await expect(link).toHaveAttribute("href", `/agent/c/${turn.conversation.id}`);
    await expect(page.getByTestId("quick-chat")).toHaveAttribute("data-size", "expanded");
    await cell.completeHeld(turn, "Bring the rollout plan, the owner list, and any open questions.");
    await expect(page.getByText(/Bring the rollout plan/)).toBeVisible();
    if (desktop) await review(page, "quick-answer", quick);
    const next = "And after the meeting?";
    await sendText(page, next);
    const second = await heldTurn(cell, nova.id, next);
    expect(second.conversation.id).toBe(turn.conversation.id);
    await cell.completeHeld(second, "Share the decisions with the team.");
    await expect(page.getByText("Share the decisions with the team.")).toBeVisible();
    await page.getByTestId("quick-agent-picker").click();
    const off = page.getByTestId("quick-agent-option").filter({ hasText: "Atlas" });
    await expect(off).toHaveAttribute("aria-disabled", "true");
    await expect(off).toContainText("Turned off");
    if (desktop) await review(page, "quick-picker", "body", '[role="listbox"]');
    await page.keyboard.press("Escape");
    await page.getByTestId("quick-chat-new").click();
    await expect(page.getByTestId("quick-chat")).toHaveAttribute("data-size", "compact");
    const fresh = "What is on my calendar?";
    await sendText(page, fresh);
    const third = await heldTurn(cell, nova.id, fresh);
    expect(third.conversation.id).not.toBe(turn.conversation.id);
    await cell.completeHeld(third, "Your morning is clear.");
    await link.click();
    await expect(page).toHaveURL(new RegExp(`/agent/(?:${nova.id}/)?c/${third.conversation.id}`));
    await removePersonalAgents(sam, f.samId);
    if (desktop) await page.setViewportSize({ width: 640, height: 168 });
    await page.goto(`${BASE_URL}/agent/quick?window=quick`);
    await expect(page.getByTestId("quick-chat-empty")).toContainText("You have no personal agent yet");
    if (desktop) await review(page, "quick-empty", quick);
  } finally {
    await admin.put("/api/v1/dictation/settings", { data: { engine: null } });
    await f.finish();
  }
});
