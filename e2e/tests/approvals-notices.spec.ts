import { expect, test } from "@playwright/test";
import { BASE_URL, openAs, SAM } from "../support/actors";
import { newChat, startCell } from "../support/agent-section";
import { clearPendingApprovals } from "../support/approvals";
import { fixedEntry, inboxItem, samWithFreshAgent, seedMemoryProposal } from "../support/approvals-notices";
import { cellToken } from "../support/bot-tools";

/**
 * Approvals, notices and questions end to end (07.24, AGS2-01; D-01, D-02, D-03). On the real stack with the fake cell:
 * the agent's chat list starts with the Approvals entry and its waiting count, `/agent/approvals` lists every pending
 * decision that is the viewer's from any agent and any conversation, and an item is decided in place through the same
 * route and one-use hash its in-chat card uses, so the card in its chat shows the decision too. Later plans add the
 * per-kind decisions, the "Needs you" markers, questions, Notices and Scheduled to this spec.
 */

test.describe.configure({ mode: "serial" });

test("tracer: Sam approves a pending memory proposal from Approvals and the card in its chat shows it", async ({
  browser,
}, info) => {
  test.skip(info.project.name !== "desktop", "the 1440 tracer; the 390 screens follow");
  test.setTimeout(150_000);
  test.skip(!cellToken(), "OCW_CELL_TOKEN is not configured");

  const { sam, agent } = await samWithFreshAgent();
  await clearPendingApprovals(sam);
  const chatId = await newChat(sam, agent.id, "Keep track of the pump plants for me");
  const cell = await startCell();
  let approvalId: string;
  try {
    approvalId = await seedMemoryProposal(sam, { cell, agentId: agent.id, chatId });
  } finally {
    await cell.stop();
  }

  const { context, page } = await openAs(browser, SAM, info.project.name);
  try {
    // ---- The agent list starts with Approvals and the one request waiting for Sam
    await page.goto(`${BASE_URL}/agent`);
    const entry = fixedEntry(page, "approvals");
    await expect(entry).toHaveAccessibleName("Approvals, 1 waiting for you", { timeout: 15_000 });

    // ---- The entry opens the viewer-wide page, and the request is there as an approval item
    await entry.click();
    await expect(page).toHaveURL(`${BASE_URL}/agent/approvals`);
    await expect(page.getByTestId("agent-page")).toHaveAttribute("data-page", "approvals");
    await expect(fixedEntry(page, "approvals")).toHaveAttribute("aria-current", "page");
    const item = inboxItem(page, approvalId);
    await expect(item).toBeVisible();
    await expect(item).toHaveAttribute("data-kind", "memory.write");
    await expect(item).toHaveAttribute("data-type", "approval");

    // ---- Approve in place: nothing is decided until Sam confirms
    await item.getByTestId("approval-item-approve").click();
    const confirm = page.getByTestId("approval-item-confirm");
    await expect(confirm).toBeVisible();
    await confirm.getByTestId("approval-item-confirm-submit").click();
    await expect(confirm).toBeHidden();

    // ---- The item leaves, the page is empty and the entry has no count any more
    await expect(item).toHaveCount(0);
    await expect(page.getByTestId("approvals-empty")).toBeVisible();
    await expect(fixedEntry(page, "approvals")).toHaveAccessibleName("Approvals");

    // ---- The card in the chat the agent asked from shows the decision
    await page.goto(`${BASE_URL}/agent/${agent.id}/c/${chatId}`);
    await expect(page.getByTestId("agent-card-decision")).toHaveText(/Approved/, { timeout: 15_000 });
  } finally {
    await context.close();
    await sam.dispose();
  }
});
