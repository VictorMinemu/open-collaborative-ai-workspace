import { expect, test } from "@playwright/test";
import { BASE_URL } from "../support/actors";
import { heldTurn, pinToRight } from "../support/agent-dock";
import { seedChatAttachment } from "../support/agent-files";
import { postAs } from "../support/chat";
import { botChat, review } from "../support/chat-ergonomics";
import { twelvePagePdf } from "../support/pdf-fixtures";
import { type FakeDeviceHandle, startFakeDevice } from "../support/work-zone-device";
import { startSessionAs } from "../support/work-zone-owners";

const dockRoot = '[data-testid="right-dock"]';
const newChat = '[data-testid="agent-new-chat-screen"]';
test("Ask attaches only on request, across a channel, a thread and a session, with access checked at send", async ({
  browser,
}) => {
  test.setTimeout(300_000);
  const f = await botChat(browser);
  const { sam, admin, samId, nova, cell, page } = f;
  let device: FakeDeviceHandle | undefined;
  try {
    const mobile = page.viewportSize()?.width === 390;
    const launch = mobile ? "launch-pilot" : "launch-planning";
    const attempt = test.info().repeatEachIndex + test.info().retry;
    const channel = await admin.post("/api/v1/channels", {
      data: { name: attempt ? `${launch}-${attempt}` : launch, visibility: "private" },
    });
    expect(channel.ok()).toBe(true);
    const { id, name } = (await channel.json()) as { id: string; name: string };
    expect(
      (await admin.post(`/api/v1/channels/${id}/members`, { data: { kind: "user", id: samId } })).ok(),
    ).toBe(true);
    const thread = await postAs(admin, id, "Do we have a date for the pilot?");
    await postAs(sam, id, "We are aiming for Wednesday.", { threadRootId: thread.id });
    device = await startFakeDevice(sam, { name: "Launch laptop", projectName: "Launch notes" });
    const sessionId = await startSessionAs(sam, device.projectId, { title: "Check the rollout plan" });
    const url = `${BASE_URL}/chat/${id}`;
    const dock = page.getByTestId("right-dock");
    const composer = dock.getByTestId("composer");
    const chips = dock.getByTestId("context-chip");
    const suggestion = dock.getByTestId("ask-context-suggestion");
    const showSheet = async () => {
      await page.getByTestId("pinned-chat-button").click();
      await expect(dock).toHaveAttribute("data-mode", "sheet");
    };
    const sessionAsk = async () => {
      await page.getByTestId("session-header").getByRole("button", { name: "Session actions" }).click();
      await page.getByTestId("session-ask-my-agent").click();
    };
    await pinToRight(page, nova.id, nova.dmId);
    await page.goto(url);
    if (mobile) await showSheet();
    await expect(suggestion).toContainText(`Ask about #${name}`);
    await expect(chips).toHaveCount(0);
    await review(page, "ask-suggestion", dockRoot);
    await suggestion.click();
    await expect(chips).toHaveCount(1);
    await dock.getByTestId("context-chip-remove").click();
    await expect(chips).toHaveCount(0);
    if (mobile) await dock.getByTestId("dock-close").click();
    await page.getByTestId("channel-menu").click();
    await expect(page.getByTestId("ask-my-agent")).toBeVisible();
    await review(page, "ask-entry", '[role="menu"]', '[data-testid="ask-my-agent"]');
    await page.getByTestId("ask-my-agent").click();
    if (mobile) {
      await expect(page.locator(newChat).getByTestId("context-chip")).toHaveAttribute("data-kind", "channel");
      await page.goto(`${BASE_URL}/work-zone/${sessionId}`);
      await sessionAsk();
      await expect(page.locator(newChat).getByTestId("context-chip")).toHaveAttribute(
        "data-kind",
        "work_session",
      );
      await expect(page.locator(newChat).getByTestId("composer")).toBeFocused();
      await review(page, "ask-phone-new-chat", newChat);
      // Attach several items in the push dock, then open that same pinned draft as a phone sheet.
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(url);
      await page.getByTestId("channel-menu").click();
      await page.getByTestId("ask-my-agent").click();
    }
    await expect(chips).toHaveAttribute("data-kind", "channel");
    await expect(composer).toBeFocused();
    await page.getByTestId("thread-summary").first().click();
    await page.getByTestId("ask-my-agent-thread").click();
    await expect(chips).toHaveCount(2);
    await expect(chips.last()).toHaveAttribute("data-kind", "thread");
    await page.getByTestId("nav-work-zone").filter({ visible: true }).first().click();
    await page.locator(`a[href="/work-zone/${sessionId}"]`).filter({ visible: true }).first().click();
    await sessionAsk();
    await expect(chips).toHaveCount(3);
    await expect(chips.last()).toHaveAttribute("data-kind", "work_session");
    await expect(suggestion).toHaveCount(0);
    if (mobile) {
      await page.setViewportSize({ width: 390, height: 844 });
      await showSheet();
    }
    await expect(chips).toHaveCount(3);
    await review(page, "ask-attached", dockRoot);
    const question = "When should the first team try it?";
    await composer.fill(question);
    await composer.press("Enter");
    const turn = await heldTurn(cell, nova.id, question);
    expect(turn.aboutContext?.map((ref) => ref.kind)).toEqual(["channel", "thread", "work_session"]);
    expect(JSON.stringify(turn.aboutContext)).not.toContain("Wednesday");
    const read = await cell.request("POST", "/context/read", {
      agentId: nova.id,
      eventId: turn.eventId,
      ref: 2,
    });
    expect(read.body).toMatchObject({
      ok: true,
      untrusted: true,
      text: expect.stringContaining("Wednesday"),
    });
    await cell.completeHeld(turn, "The team is aiming for Wednesday.");
    await expect(dock.getByTestId("context-ref-chip")).toHaveCount(3);
    await expect(dock.getByText("The team is aiming for Wednesday.")).toBeVisible();
    await review(page, "ask-answer", dockRoot);

    await page.goto(url);
    if (mobile) await showSheet();
    await suggestion.click();
    await expect(chips).toHaveCount(1);
    expect((await admin.delete(`/api/v1/channels/${id}/members/user/${samId}`)).ok()).toBe(true);
    const retry = "Check the date again";
    await composer.fill(retry);
    await composer.press("Enter");
    await expect(dock.getByTestId("context-unreadable")).toBeVisible();
    await expect(composer).toHaveValue(retry);
    // A rejected reference is also a signal that old message chips may have lost access.
    const previous = dock.getByTestId("context-ref-chip");
    await expect(previous.filter({ hasText: "About a conversation you can't open" })).toHaveCount(2);
    await expect(dock.locator('a[data-testid="context-ref-chip"]')).toHaveCount(1);
    await expect(previous.last()).toHaveAttribute("data-kind", "work_session");
    await expect(previous.last()).toHaveAttribute("data-readable", "true");
    await expect(chips).toHaveCount(1);
    await review(page, "ask-unreadable", dockRoot);
  } finally {
    await device?.stop();
    await f.finish();
  }
});

test("a file viewer still uses the existing file Ask flow", async ({ browser }) => {
  test.setTimeout(160_000);
  const f = await botChat(browser);
  const { sam, page, nova, cell } = f;
  try {
    const file = await seedChatAttachment(sam, nova.dmId, {
      name: "launch-plan.pdf",
      bytes: twelvePagePdf(),
      contentType: "application/pdf",
    });
    const upload = await heldTurn(cell, nova.id, file.messageId);
    await cell.completeHeld(upload, "I have the launch plan.");
    await f.goto();
    await page
      .locator(`[data-testid="file-card"][data-attachment-id="${file.attachmentId}"]`)
      .getByTestId("file-open")
      .click();
    const dialog = page.getByTestId("file-viewer-dialog");
    await expect(dialog.getByTestId("ask-target")).toContainText("Asks in:");
    const question = "Which page has the launch plan?";
    await dialog.getByTestId("ask-input").fill(question);
    await dialog.getByTestId("ask-send").click();
    await expect(dialog).toBeHidden();
    const asked = await heldTurn(cell, nova.id, question);
    expect(asked.aboutContext).toBeUndefined();
    expect(asked.conversation.id).toBe(nova.dmId);
    await cell.completeHeld(asked, "The plan starts on the first page.");
  } finally {
    await f.finish();
  }
});
