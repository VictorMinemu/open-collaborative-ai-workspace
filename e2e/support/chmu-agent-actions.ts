import { expect, type Page, test } from "@playwright/test";
import { heldTurn, keepTyping } from "./agent-dock";
import { messagesOf } from "./agent-section";
import { messageRow, openMessageActions } from "./chat";
import { botChat, queueStrip, sendText } from "./chat-ergonomics";
import { agentProfiles, observed, profileName, startAgentWorld } from "./chmu-agent-world";
import { alternativeModel, currentModel } from "./chmu-model";
import { applyProfile, expectAgentFit, expectAgentFocus, keyboardRoundTrip } from "./chmu-responsive";

/** A local clipboard only, with a real rejected write on the second attempt. */
async function localClipboard(page: Page) {
  await page.addInitScript(() => {
    let text = "";
    const save = (value: string) => {
      if (text) throw new DOMException("Clipboard access denied", "NotAllowedError");
      text = value;
    };
    Object.defineProperty(navigator, "clipboard", {
      value: {
        write: async (items: ClipboardItem[]) => save(await (await items[0]!.getType("text/plain")).text()),
        writeText: async (value: string) => save(value),
        readText: async () => text,
      },
    });
  });
}

export function chatActionScenarios() {
  test("reply, copy, pin a message and cancel an export on the active Agent chat", async ({
    browser,
  }, info) => {
    const w = await startAgentWorld(browser, info);
    const { page, f, bot, chat, go } = w;
    try {
      await localClipboard(page);
      const source = (await messagesOf(f.peer, chat)).find((m) => m.authorKind === "agent");
      if (!source) throw new Error("Agent message missing");
      const message = messageRow(page, source.id);
      const action = async (key: string) => {
        const controls = await openMessageActions(page, source.id, info.project.name);
        if (info.project.name === "mobile") {
          await expectAgentFit(page, controls);
          await controls.getByTestId(key).click();
        } else {
          await controls.getByTestId("message-more").press("Enter");
          const menu = page.getByTestId("message-menu");
          await expectAgentFit(page, menu);
          await menu.getByTestId(key).press("Enter");
        }
      };
      for (const profile of agentProfiles(info.project.name))
        await test.step(profileName(profile), async () => {
          await go(profile, `/agent/${bot.id}/c/${chat}`);
          await expect(message).toBeVisible();
          const box = page.getByTestId("composer");
          await box.fill("Please check");
          await action("quote-message");
          const quote = page.getByTestId("quote-preview");
          await expect(quote).toContainText(source.body);
          await expectAgentFit(page, quote);
          await expectAgentFocus(box);
          await box.press("Escape");
          await expect(quote).toHaveCount(0);
          await expect(box).toHaveValue("Please check");
          await expectAgentFocus(box);
          observed(info, profile, "quote");
          await box.clear();
          const clipboard = () => page.evaluate(() => navigator.clipboard.readText());
          await action("copy-markdown");
          await expect.poll(clipboard).toBe(source.body);
          await action("copy-text");
          await expect(page.getByText(/Clipboard access/).first()).toBeVisible();
          expect(await clipboard()).toBe(source.body);
          if (info.project.name === "desktop") {
            // At double text size the retry toast can cover the row. Move off
            // the toast so its own dismissal timer can finish before hovering.
            await page.mouse.move(2, 2);
            await expect(page.locator("[data-sonner-toast]")).toHaveCount(0, { timeout: 12000 });
          }
          await action("pin-message");
          await expect(message.getByTestId("pinned-label")).toBeVisible();
          await action("pin-message");
          await expect(message.getByTestId("pinned-label")).toHaveCount(0);
          const menuButton = page.getByTestId("agent-chat-menu-button");
          await menuButton.click();
          const menu = page.getByTestId("agent-chat-menu");
          const download = menu.getByTestId("agent-chat-export");
          await expect(download).toHaveText("Export conversation");
          await download.click();
          const dialog = page.getByTestId("export-dialog");
          await dialog.getByLabel("PDF", { exact: true }).check();
          await expectAgentFit(page, dialog);
          const cancel = dialog.getByRole("button", { name: "Cancel" });
          await cancel.focus();
          await keyboardRoundTrip(page, cancel);
          await cancel.press("Enter");
          await expect(dialog).toHaveCount(0);
          await expectAgentFocus(menuButton);
          observed(info, profile, "copy", "pin", "export");
        });
    } finally {
      await w.close();
    }
  });

  test("choose a model, edit the queue, decline and accept steering, then stop the active turn", async ({
    browser,
  }, info) => {
    const f = await botChat(browser, { steerCaps: true, steerOutcome: "hold", autoDone: true });
    const { page, nova, cell } = f;
    page.setDefaultTimeout(14000);
    let restore: (() => Promise<void>) | undefined;
    try {
      restore = await alternativeModel(f.admin);
      const choices = await currentModel(f.sam, nova.dmId);
      expect(choices.catalog.some((m) => m.allowed && !m.isDefault)).toBe(true);
      let index = 0;
      for (const profile of agentProfiles(info.project.name))
        await test.step(profileName(profile), async () => {
          await page.setViewportSize({ width: profile.width, height: profile.height });
          await f.goto();
          await applyProfile(page, profile);
          const model = page.getByTestId("chat-model-chip");
          const panel = page.getByTestId("chat-model-surface");
          await model.press("Enter");
          await expectAgentFit(page, panel);
          await page.keyboard.press("Escape");
          await expectAgentFocus(model);
          await model.click();
          const target = panel.locator('[data-testid="chat-model-option"][data-model="mock/mock-1"]');
          await target.click();
          await expect(panel).toHaveCount(0);
          await expectAgentFocus(model);
          await expect
            .poll(async () => (await currentModel(f.sam, nova.dmId)).setting?.modelRef)
            .toBe("mock/mock-1");
          observed(info, profile, "model");
          const prompt = "Review the notes " + String(++index);
          await sendText(page, prompt);
          const first = await heldTurn(cell, nova.id, prompt);
          await expect(page.getByTestId("composer-queue")).toBeVisible();
          await sendText(page, "Draft a checklist");
          const waiting = page.locator(queueStrip + '[data-state="queued"]');
          await expect(waiting).toHaveCount(1);
          const steer = waiting.getByTestId("queue-steer");
          const confirm = page.getByTestId("steer-confirm");
          const before = cell.steers.length;
          await steer.click();
          await expectAgentFit(page, confirm);
          await confirm.getByTestId("steer-confirm-keep").click();
          await expect(confirm).toHaveCount(0);
          await expectAgentFocus(steer);
          expect(cell.steers).toHaveLength(before);
          await waiting.getByTestId("queue-remove").click();
          await expect(waiting).toHaveCount(0);
          await expect(page.locator(queueStrip + '[data-state="removed"]').last()).toContainText("Not sent");
          // Removal feedback can overlap the next row even with the wide
          // sidebar. Move off it and observe its own dismissal before sending.
          const notice = page.locator("[data-sonner-toast]").filter({ hasText: "Removed from the queue." });
          await expect(notice).toBeVisible();
          await page.mouse.move(2, 2);
          await expect(notice).toHaveCount(0, { timeout: 12000 });
          await keepTyping(cell, first);
          await sendText(page, "Include next steps");
          await expectAgentFit(page, waiting);
          await expect(steer).toBeVisible();
          await steer.focus();
          await expectAgentFocus(steer);
          await steer.click();
          await confirm.getByTestId("steer-confirm-steer").click();
          await expect.poll(() => cell.steers.length).toBe(before + 1);
          const change = cell.steers[before]!;
          expect(change.eventId === first.eventId).toBe(true);
          await cell.reportSteer(change, "steered");
          await expect(page.getByTestId("steered-mark").last()).toBeVisible();
          await keepTyping(cell, first);
          const working = page.getByTestId("agent-activity");
          const stop = working.getByTestId("turn-stop");
          await expectAgentFit(page, working);
          await stop.focus();
          await keyboardRoundTrip(page, stop);
          await stop.press("Enter");
          await expect(page.getByTestId("turn-stopped").first()).toBeVisible({ timeout: 3000 });
          await expect(stop).toHaveCount(0);
          await expect
            .poll(() => cell.stopProbes().find((p) => p.eventId === first.eventId)?.post.status)
            .toBe(409);
          await expect(page.getByTestId("composer-send")).toBeVisible();
          // The initiating keyboard user still has a usable control when the Stop button disappears.
          await expectAgentFocus(page.getByTestId("composer"));
          observed(info, profile, "queue", "steer", "stop");
        });
    } finally {
      try {
        await restore?.();
      } finally {
        await f.finish();
      }
    }
  });
}
