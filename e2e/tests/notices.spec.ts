import { randomUUID } from "node:crypto";
import { type APIRequestContext, expect, test } from "@playwright/test";
import { BASE_URL, openAs, SAM } from "../support/actors";
import { newChat, startCell } from "../support/agent-section";
import { fixedEntry, noticeRow, samWithFreshAgent, sendNotice } from "../support/approvals-notices";
import { cellToken } from "../support/bot-tools";

/**
 * Notices end to end (07.24, AGS2-02; D-05, D-07, D-25). On the real stack with the fake cell: a personal agent sends its
 * owner a notice through `ocw_notice` (the real API decides and writes it), the Notices entry at the top of the agent's
 * chat list counts it, `/agent/notices` shows it as plain text in Open, and Done moves it to the Done tab. Plan 42 adds
 * the snooze, mute, clear-all, settings and screen journeys to this spec.
 */

test.describe.configure({ mode: "serial" });

/** Moves every open notice of Sam's to Done, so the counts below are this test's alone. */
async function clearOpenNotices(sam: APIRequestContext): Promise<void> {
  const res = await sam.post("/api/v1/me/notices/clear-all");
  expect(res.ok(), `clear Sam's notices: ${res.status()}`).toBe(true);
}

test("tracer: Sam's agent sends him a notice, he reads it in Notices and moves it to Done", async ({
  browser,
}, info) => {
  test.skip(info.project.name !== "desktop", "the 1440 tracer; the 390 screens follow in plan 42");
  test.setTimeout(150_000);
  test.skip(!cellToken(), "OCW_CELL_TOKEN is not configured");

  const { sam, agent } = await samWithFreshAgent();
  await clearOpenNotices(sam);
  const chatId = await newChat(sam, agent.id, "Watch the supplier thread for me");
  const text = `The supplier answered; the contract draft is in your files (${randomUUID().slice(0, 8)}).`;
  const cell = await startCell();
  let noticeId: string | null;
  try {
    noticeId = await sendNotice(sam, { cell, agentId: agent.id, chatId, text });
  } finally {
    await cell.stop();
  }
  expect(noticeId, "the notice the API wrote").not.toBeNull();
  const id = noticeId as string;

  const { context, page } = await openAs(browser, SAM, info.project.name);
  try {
    // ---- The agent list counts the one new notice
    await page.goto(`${BASE_URL}/agent`);
    const entry = fixedEntry(page, "notices");
    await expect(entry).toHaveAccessibleName("Notices, 1 new", { timeout: 15_000 });

    // ---- The entry opens the Notices page on Open, with the notice as plain text
    await entry.click();
    await expect(page).toHaveURL(`${BASE_URL}/agent/notices`);
    await expect(page.getByTestId("agent-page")).toHaveAttribute("data-page", "notices");
    await expect(fixedEntry(page, "notices")).toHaveAttribute("aria-current", "page");
    const row = noticeRow(page, id);
    await expect(row).toBeVisible();
    await expect(row).toHaveAttribute("data-kind", "agent.notice");
    await expect(row).toHaveAttribute("data-seen", "false");
    await expect(row).toContainText(text);
    // Opening the page marks nothing seen.
    await expect(fixedEntry(page, "notices")).toHaveAccessibleName("Notices, 1 new");

    // ---- Done: the row leaves Open and the count is gone
    await row.getByTestId("notice-done").click();
    await expect(row).toHaveCount(0);
    await expect(page.getByTestId("notices-empty")).toBeVisible();
    await expect(fixedEntry(page, "notices")).toHaveAccessibleName("Notices");

    // ---- The Done tab lists it
    await page.getByTestId("notices-tabs").getByRole("tab", { name: "Done" }).click();
    await expect(page).toHaveURL(`${BASE_URL}/agent/notices?tab=done`);
    await expect(noticeRow(page, id)).toBeVisible();
    await expect(noticeRow(page, id)).toHaveAttribute("data-state", "done");
  } finally {
    await context.close();
    await sam.dispose();
  }
});
