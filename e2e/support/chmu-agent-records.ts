import { randomUUID } from "node:crypto";
import { type Browser, expect, type Page, type TestInfo, test } from "@playwright/test";

import { BASE_URL } from "./actors";
import { filesUrl } from "./agent-files";
import { messageRow } from "./chat";
import { agentProfiles, observed, profileName } from "./chmu-agent-world";
import { accountOwnerGroups, type WebProfile } from "./chmu-matrix";
import { applyProfile, expectAgentFit, expectAgentFocus, keyboardRoundTrip } from "./chmu-responsive";
import type { CardActionPayload, MentionPayload } from "./fake-cell-plugin";
import { savedText, workspace } from "./files-activity";
import { askBeforeCreating, ledgerCall, ledgerFor } from "./files-connectors";
import { askAgent, controlledCell, replyAndFinish } from "./files-turns";

async function visit(page: Page, profile: WebProfile, url: string) {
  await page.setViewportSize({ width: profile.width, height: profile.height });
  await page.goto(BASE_URL + url);
  await applyProfile(page, profile);
}

export function recordsScenarios() {
  test("open a saved revision and cancel restore, then select and remove a local attachment", async ({
    browser,
  }, info) => {
    const s = await workspace(browser, "chmu-history");
    const { save, api, page, bot } = s;
    page.setDefaultTimeout(15000);
    try {
      const file = await save(savedText("Plan.md", "Review the outline.", "text/markdown"));
      const updated = await api.patch("/api/v1/me/saved-files/" + file.id, {
        data: { content: "Review the final report.", expectedVersion: file.version },
      });
      expect(updated.ok()).toBe(true);
      const field = (name: string) => page.getByTestId(name);
      for (const profile of agentProfiles(info.project.name))
        await test.step(profileName(profile), async () => {
          await visit(page, profile, filesUrl(bot.id, "saved", file.id));
          const history = field("file-mode-history");
          await history.press("Enter");
          await expect(field("history-row")).toHaveCount(1);
          await expectAgentFit(page, field("file-history"));
          await field("history-row").click();
          await expect(field("history-diff")).toContainText("outline");
          const restore = field("history-restore");
          await restore.press("Enter");
          const confirmation = field("restore-version-dialog");
          await expect(confirmation).toContainText("Restore v1?");
          await expectAgentFit(page, confirmation);
          await page.keyboard.press("Escape");
          await expect(confirmation).toHaveCount(0);
          await expectAgentFocus(restore);
          const latest = await api.get("/api/v1/me/saved-files/" + file.id);
          expect((await latest.json()).version).toBe(file.version + 1);
          observed(info, profile, "files-history");
          await visit(page, profile, `/agent/${bot.id}/c/${bot.dmId}`);
          const pick = field("attach-button").first();
          await pick.focus();
          await keyboardRoundTrip(page, pick);
          const chosen = page.waitForEvent("filechooser");
          await pick.click();
          await (await chosen).setFiles({
            name: "Review.txt",
            mimeType: "text/plain",
            buffer: Buffer.from("Review notes only"),
          });
          const tray = field("attachment-tray");
          await expect(tray.getByTestId("attachment-item")).toHaveAttribute("data-status", "ready");
          await expectAgentFit(page, tray);
          await tray.getByTestId("attachment-remove").press("Enter");
          await expect(tray).toHaveCount(0);
          await expectAgentFocus(pick);
          observed(info, profile, "file-selection");
        });
    } finally {
      await s.close();
    }
  });

  test("choose a named connector account, inspect the completed tool activity and cancel the exact invoice approval", async ({
    browser,
  }, info) => {
    const profiles = agentProfiles(info.project.name);
    for (const group of accountOwnerGroups(profiles)) {
      await checkAccountReviews(browser, info, group);
    }
  });
}

async function checkAccountReviews(browser: Browser, info: TestInfo, profiles: readonly WebProfile[]) {
  const s = await workspace(browser, "chmu-accounts");
  const { page, api, bot } = s;
  const cell = await controlledCell();
  page.setDefaultTimeout(15000);
  try {
    const { server } = await ledgerFor(s, "Accounts " + randomUUID().slice(0, 7), {
      both: true,
      choice: "ask",
    });
    await askBeforeCreating(api, server);
    await cell.ackAll();
    const url = `/agent/${bot.id}/c/${bot.dmId}`;
    let n = 0;
    for (const profile of profiles)
      await test.step(profileName(profile), async () => {
        const request = "Check the open invoices " + String(++n);
        await visit(page, profile, url);
        const root = page.getByTestId("agent-chat");
        await expect(root).toBeVisible();
        const ask = await askAgent(cell, api, bot.dmId, request);
        const choice = await ledgerCall(cell, ask, server, "list_invoices", "open" + n);
        expect(choice.body.error?.code).toBe("account_choice_required");
        const choices = choice.body.error?.details as { accounts?: string[] };
        expect(choices.accounts?.length).toBe(2);
        const asked = await cell.request<{ ok: boolean; cardMessageId: string }>("POST", "/questions", {
          agentId: bot.id,
          eventId: ask.eventId,
          question: "Which account should I check?",
          options: choices.accounts,
          allowOther: true,
        });
        expect(asked.body.ok).toBe(true);
        await replyAndFinish(cell, ask, "Please choose an account.");
        const card = messageRow(page, asked.body.cardMessageId).getByTestId("question-card");
        const other = card.getByTestId("question-other");
        await other.press("Enter");
        const answer = card.getByTestId("question-other-input");
        await answer.fill("Use another month");
        await answer.press("Escape");
        await expectAgentFocus(other);
        await expectAgentFit(page, card);
        const before = new Set(cell.events.map((e) => e.seq));
        await card.getByTestId("question-option").filter({ hasText: "Work" }).click();
        const selected = await cell.waitFor((e) => {
          if (e.type !== "agent.mention.v1" || before.has(e.seq)) return false;
          const m = e.data as unknown as MentionPayload;
          return m.agent.id === bot.id && m.message.text === "Work";
        }, 25000);
        await expect(card.getByTestId("question-answered")).toBeVisible();
        const turn = selected.data as unknown as MentionPayload;
        const read = await ledgerCall(cell, turn, server, "list_invoices", "open" + n, turn.message.text);
        expect(read.body.content?.includes("8844")).toBe(true);
        await replyAndFinish(cell, turn, "There are two open invoices.");
        observed(info, profile, "question-card", "account-selection");
        const write = await askAgent(cell, api, bot.dmId, "Prepare the invoice for review " + n);
        const result = await ledgerCall(cell, write, server, "create_invoice", "Draft" + n, "Work");
        expect(result.body.error?.code).toBe("approval_required");
        const reply = await replyAndFinish(cell, write, "Review this invoice draft.");
        await visit(page, profile, url);
        const activity = messageRow(page, reply.messageId).getByTestId("bot-activity");
        const toggle = activity.getByTestId("bot-activity-toggle");
        await toggle.press("Enter");
        await expectAgentFit(page, activity);
        const jump = activity.getByTestId("activity-step-approval");
        await expect(jump).toBeVisible();
        await toggle.press("Enter");
        await expect(toggle).toHaveAttribute("aria-expanded", "false");
        await expect(jump).toBeHidden();
        await expectAgentFocus(toggle);
        await toggle.click();
        await jump.click();
        const review = page.locator('[data-testid="agent-card"][data-kind="approval"]').last();
        await expect(review).toBeInViewport();
        await expect(review.getByTestId("tool-call-account")).toContainText("Work");
        await expectAgentFit(page, review);
        const approve = review.getByTestId("agent-card-approve");
        await approve.click();
        const modal = page.getByRole("dialog");
        await expect(modal).toContainText("Work");
        await expectAgentFit(page, modal);
        const accept = modal.getByRole("button", { name: "Approve", exact: true });
        await accept.focus();
        await keyboardRoundTrip(page, accept);
        await expect(accept).toBeInViewport({ ratio: 1 });
        await page.keyboard.press("Escape");
        await expect(modal).toHaveCount(0);
        await expectAgentFocus(approve);
        // Escape must leave this exact request pending. Explicitly deny it from the
        // same card before the next profile so the five-pending limit still holds.
        const status = review.getByTestId("agent-card-status");
        await expect(status).toHaveText("Pending");
        const messageId = await review.evaluate((node) =>
          node.closest("[data-message-id]")?.getAttribute("data-message-id"),
        );
        expect(messageId).toBeTruthy();
        await review.getByTestId("agent-card-deny").click();
        const refusal = page.getByTestId("agent-card-confirm");
        await expect(refusal).toContainText("Deny this action?");
        await refusal.getByTestId("agent-card-confirm-submit").click();
        await expect(status).toHaveText("Denied");
        await expect(approve).toHaveCount(0);
        // A refusal wakes the original agent in a separate turn. This manual
        // cell must finish it before the next prompt can leave the queue.
        const event = await cell.waitFor((entry) => {
          if (entry.type !== "agent.card_action.v1" || before.has(entry.seq)) return false;
          const action = entry.data as unknown as CardActionPayload;
          return (
            action.agent.id === bot.id &&
            action.conversation.id === bot.dmId &&
            action.cardAction.messageId === messageId
          );
        }, 25000);
        const denial = event.data as unknown as CardActionPayload;
        expect(denial.cardAction.outcome).toBe("denied");
        expect(denial.cardAction).not.toHaveProperty("grant");
        await replyAndFinish(cell, denial, "No invoice was created.");
        observed(info, profile, "activity", "account-activity", "approval-card");
      });
  } finally {
    await cell.stop();
    await s.close();
  }
}
