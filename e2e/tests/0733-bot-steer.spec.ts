import { expect, test } from "@playwright/test";
import { heldTurn, keepTyping } from "../support/agent-dock";
import { seedChatAttachment } from "../support/agent-files";
import {
  botChat,
  chatRoot,
  holdFirst,
  mentionsOf,
  queueStrip,
  review,
  sendText,
} from "../support/chat-ergonomics";

test("Steer waits for consent and a cell result. A declined join goes next exactly once", async ({
  browser,
}, info) => {
  test.setTimeout(240_000);
  const f = await botChat(browser, { steerCaps: true, steerOutcome: "hold" });
  const { cell, page, nova } = f;
  try {
    const first = await holdFirst(f, "Review the announcement");
    const change = "Use the new product name";
    const mobile = info.project.name === "mobile";
    await sendText(page, change, mobile ? "Enter" : "ControlOrMeta+Enter");
    if (mobile) await page.getByTestId("queue-steer").tap();
    const confirm = page.getByTestId("steer-confirm");
    await expect(confirm).toHaveAttribute("data-surface", mobile ? "sheet" : "popover");
    await review(page, "steer-confirm", '[data-testid="steer-confirm"]');
    await page.getByTestId("steer-confirm-keep").click();
    await expect(confirm).toHaveCount(0);
    expect(cell.steers).toHaveLength(0);
    await page.getByTestId("queue-steer").click();
    await page.getByTestId("steer-confirm-skip").check();
    await page.getByTestId("steer-confirm-steer").click();
    await expect.poll(() => cell.steers.length).toBe(1);
    expect(cell.steers[0]).toMatchObject({ eventId: first.eventId, agentId: nova.id, body: change });
    await expect(page.getByTestId("queue-chip")).toHaveText("Steering…");
    await review(page, "steering", chatRoot, queueStrip);
    await cell.reportSteer(cell.steers[0]!, "steered");
    await expect(page.getByTestId("queue-chip")).toHaveText("Steered into the answer");
    await expect(page.getByTestId("steered-mark")).toContainText(change);
    await keepTyping(cell, first);
    await review(page, "steered", chatRoot, queueStrip);
    const follow = "Recheck the availability date";
    await sendText(page, follow, mobile ? "Enter" : "ControlOrMeta+Enter");
    if (mobile) await page.getByTestId("queue-steer").tap();
    await expect.poll(() => cell.steers.length).toBe(2);
    await expect(confirm).toHaveCount(0);
    await cell.reportSteer(cell.steers[1]!, "declined");
    await expect(page.locator(`${queueStrip}[data-state="queued"]`)).toContainText(
      "runs after the current answer",
    );
    await review(page, "steer-declined", chatRoot, queueStrip);
    await seedChatAttachment(f.sam, nova.dmId, {
      name: "release-notes.txt",
      contentType: "text/plain",
      bytes: Buffer.from("Release window"),
    });
    const file = page.getByTestId("queue-context-note");
    await expect(file).toBeVisible();
    await expect(file.locator("..").getByTestId("queue-steer")).toHaveCount(0);
    await review(page, "steer-context-wait", chatRoot, queueStrip);
    await cell.completeHeld(first, "The revised announcement is ready.");
    const next = await heldTurn(cell, nova.id, follow);
    expect(next.eventId).not.toBe(first.eventId);
    expect(mentionsOf(cell, nova.id).filter((m) => m.message.text === follow)).toHaveLength(1);
    expect(mentionsOf(cell, nova.id).filter((m) => m.message.text === change)).toHaveLength(0);
  } finally {
    await f.finish();
  }
});

test("a cell without steering offers Run next and respects its order", async ({ browser }) => {
  test.setTimeout(120_000);
  const f = await botChat(browser);
  try {
    const start = "Collect the results";
    const comments = "Summarize the comments";
    const first = await holdFirst(f, start);
    await sendText(f.page, comments);
    await expect(f.page.getByTestId("queue-remove")).toHaveCount(1);
    const next = "Check the deadline first";
    await sendText(f.page, next);
    await expect(f.page.getByTestId("queue-run-next")).toBeVisible();
    await expect(f.page.getByTestId("queue-steer")).toHaveCount(0);
    await review(f.page, "run-next", chatRoot, queueStrip);
    await f.page.getByTestId("queue-run-next").click();
    await expect(f.page.locator(`${queueStrip}[data-position="1"]`).locator("..")).toContainText(next);
    const answer = "The results are in.";
    await f.cell.completeHeld(first, answer);
    const second = await heldTurn(f.cell, f.nova.id, next);
    expect(mentionsOf(f.cell, f.nova.id)).toHaveLength(2);
    // A failed turn has no reply to separate two successive dispatches. Run next must survive a reload.
    await f.cell.typing(second, false);
    await f.cell.turnDone(second, "failed");
    const third = await heldTurn(f.cell, f.nova.id, comments);
    expect(third.threadHistory.map((m) => m.text)).toEqual([start, answer, next]);
    await f.page.reload();
    const transcript = f.page.getByTestId("message-list");
    await expect(transcript).toContainText(comments);
    const text = await transcript.innerText();
    expect(text).toContain(answer);
    expect(text).toContain(next);
    expect(text.indexOf(answer)).toBeLessThan(text.indexOf(next));
    expect(text.indexOf(next)).toBeLessThan(text.indexOf(comments));
    await f.cell.completeHeld(third, "The comments are summarized.");
    expect(mentionsOf(f.cell, f.nova.id)).toHaveLength(3);
  } finally {
    await f.finish();
  }
});
