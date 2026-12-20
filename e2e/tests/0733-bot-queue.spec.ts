import { expect, test } from "@playwright/test";
import { heldTurn, keepTyping } from "../support/agent-dock";
import {
  botChat,
  chatRoot,
  holdFirst,
  mentionsOf,
  queueStrip,
  review,
  sendText,
} from "../support/chat-ergonomics";
import { asSuperuser } from "../support/superuser";

test("a held private chat drains one message at a time with fresh history and no removed or expired turns", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const f = await botChat(browser, { steerCaps: true });
  const { page, cell, nova } = f;
  try {
    const ask = "Summarize the launch plan";
    const first = await holdFirst(f, ask);
    const waiting = page.locator(`${queueStrip}[data-state="queued"]`);
    const questions = [
      "Add the rollout dates",
      "Check the owner list",
      "Also prepare a slide",
      "Compare the old plan",
      "Keep it to one page",
    ];
    for (const [i, text] of questions.entries()) {
      await sendText(page, text);
      await expect(page.getByTestId("bot-queue-line")).toContainText(`${i + 1} queued`);
      if (i === 0) {
        await expect(page.getByTestId("queue-steer")).toBeVisible();
        await review(page, "queue-composer", chatRoot, '[data-testid="bot-queue-line"]');
      }
      if (i === 2) {
        await expect(waiting).toHaveCount(3);
        for (let n = 0; n < 3; n++) await expect(waiting.nth(n)).toContainText(`${n + 1} of 3`);
        await keepTyping(cell, first);
        await review(page, "queue-bubbles", chatRoot, queueStrip);
      }
    }
    expect(mentionsOf(cell, nova.id)).toHaveLength(1);
    await expect(waiting).toHaveCount(3);
    const all = page.getByTestId("queue-show-all");
    await expect(all).toHaveText("Show all 5 queued");
    await review(page, "queue-show-all", chatRoot, queueStrip);
    await all.click();
    await expect(waiting).toHaveCount(5);
    await waiting.nth(2).getByTestId("queue-remove").click();
    await expect(page.locator(`${queueStrip}[data-state="removed"]`)).toContainText("Not sent to the agent");
    const expires = await waiting.nth(2).getAttribute("data-message-id");
    const aged = await asSuperuser(
      "update app.bot_chat_queue set created_at=now()-interval '25 hours' where message_id=$1 and conversation_id=$2",
      [expires, nova.dmId],
    );
    expect(aged.rowCount).toBe(1);
    const answer = "The launch starts on Thursday.";
    await cell.completeHeld(first, answer);
    const second = await heldTurn(cell, nova.id, questions[0]!);
    expect(second.threadHistory.map((m) => m.text)).toEqual([ask, answer]);
    const expired = page.locator(`${queueStrip}[data-state="expired"]`);
    await expect(expired).toContainText("Not sent · expired");
    await expect(page.getByTestId("queue-resend")).toHaveCount(2);
    await expired.scrollIntoViewIfNeeded();
    await review(page, "queue-removed", chatRoot, queueStrip);
    const order = page.getByTestId("message-list");
    await expect
      .poll(async () => {
        const text = await order.innerText();
        return text.includes(answer) && text.indexOf(answer) < text.indexOf(questions[0]!);
      })
      .toBe(true);
    await keepTyping(cell, second);
    await page.getByTestId("bot-queue-line-show").click();
    const rollout = "Rollout takes two days.";
    await cell.completeHeld(second, rollout);
    const third = await heldTurn(cell, nova.id, questions[1]!);
    await expect(order.getByText(rollout, { exact: true })).toBeVisible();
    const history = await order.innerText();
    expect(history.indexOf(rollout)).toBeGreaterThan(history.indexOf(questions[0]!));
    expect(history.indexOf(rollout)).toBeLessThan(history.indexOf(questions[1]!));
    await order.getByText(rollout, { exact: true }).scrollIntoViewIfNeeded();
    await review(page, "queue-dispatched", chatRoot, queueStrip);
    await cell.completeHeld(third, "Riley owns the rollout.");
    const last = await heldTurn(cell, nova.id, questions[4]!);
    await cell.completeHeld(last, "Done.");
    await expect(page.getByTestId("composer-send")).toBeVisible();
    expect(mentionsOf(cell, nova.id).map((m) => m.message.text)).toEqual([
      ask,
      questions[0],
      questions[1],
      questions[4],
    ]);
  } finally {
    await f.finish();
  }
});

test("a refused eleventh message stays in the composer", async ({ browser }) => {
  test.setTimeout(180_000);
  const f = await botChat(browser);
  const { page } = f;
  try {
    await holdFirst(f, "Prepare the weekly review");
    for (let n = 1; n <= 10; n++) {
      await sendText(page, `Include update ${n}`);
      await expect(page.getByTestId("bot-queue-line")).toContainText(`${n} queued`);
    }
    const unsent = "Include the delivery checklist";
    await sendText(page, unsent);
    await expect(page.getByTestId("bot-queue-full")).toContainText("The queue is full");
    await expect(page.getByTestId("composer")).toHaveValue(unsent);
    await review(page, "queue-full", chatRoot, queueStrip);
  } finally {
    await f.finish();
  }
});
