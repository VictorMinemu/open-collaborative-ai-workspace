import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { apiAs, BASE_URL, ensureMember, openAs } from "../support/actors";
import { filesUrl, seedSandboxFiles } from "../support/agent-files";
import { freshTeamBot } from "../support/bot-tools";
import { freshChannel } from "../support/chat";
import { captureThemes, member, workspace } from "../support/files-activity";
import { askAgent, controlledCell, replyAndFinish } from "../support/files-turns";
import { enableBotSandbox, enableSandboxOrg, resume } from "../support/sandbox";

test("a manager inspects a frozen sandbox turn and restores only the selected path", async ({ browser }) => {
  test.skip(process.env.OCW_E2E_SANDBOX === "real", "Uses the deterministic snapshot test broker.");
  test.setTimeout(160000);
  const { page, bot, api, admin, project, close } = await workspace(browser, "snapshots");
  const cell = await controlledCell();
  const report = "reports/summary.md";
  const extra = "reports/clients.csv";
  const removed = "reports/draft.md";
  const label = "The summary and client list are ready.";
  const field = (id: string) => page.getByTestId(id);
  try {
    await enableSandboxOrg(admin);
    await resume(admin);
    await enableBotSandbox(api, bot.id);
    const large = Buffer.alloc(1024 * 1024 + 1, "x");
    await seedSandboxFiles(bot.id, [{ path: report, bytes: large }]);
    const setup = await askAgent(cell, api, bot.dmId, "Condense the monthly report.");
    expect(
      await cell.sandbox(setup, "ocw_sandbox_write", {
        path: report,
        content: "# Sales\n\n12 accounts are open.\n",
        mode: "overwrite",
      }),
    ).toContain("wrote");
    await replyAndFinish(cell, setup, "The outline is ready.");
    await seedSandboxFiles(bot.id, [
      { path: removed, bytes: "Draft notes" },
      { path: "receipts.csv", bytes: large },
    ]);
    const turn = await askAgent(cell, api, bot.dmId, "Update the report and remove the old draft.");
    for (const [path, content] of [
      [report, "# Sales\n\n8 accounts remain open.\n"],
      [extra, "Client,Status\nBlue River,Closed\n"],
      ["receipts.csv", "Client,Amount\nBlue River,195.50\n"],
    ] as const) {
      expect(await cell.sandbox(turn, "ocw_sandbox_write", { path, content, mode: "overwrite" })).toContain(
        "wrote",
      );
    }
    expect(await cell.sandbox(turn, "ocw_sandbox_delete", { path: removed })).not.toMatch(/refused|failed/);
    await replyAndFinish(cell, turn, label);
    // A later edit must be visible as a warning. The comparison and restore use the version actually inspected.
    await seedSandboxFiles(bot.id, [
      { path: report, bytes: "# Sales\n\n8 accounts remain open.\n\nWaiting for the receipts.\n" },
    ]);
    await page.goto(BASE_URL + "/agent/" + bot.id + "/c/" + bot.dmId);
    const reply = field("message").filter({ hasText: label }).last();
    await reply.getByTestId("bot-activity-toggle").click({ timeout: 20000 });
    const changes = field("files-changed");
    await expect(changes).toContainText("Files changed (4)", { timeout: 15000 });
    await expect(field("files-changed-nocopy")).toHaveCount(1);
    await expect(changes).toContainText("draft.md");
    await changes.scrollIntoViewIfNeeded();
    await captureThemes(page, "files-changed", '[data-testid="files-changed"]');
    await changes.getByRole("button", { name: "View changes to summary.md" }).click();
    const diff = field("snapshot-diff");
    await expect(diff).toContainText("changed again");
    await expect(diff).toContainText("12 accounts");
    await captureThemes(page, "files-changed-diff", '[data-testid="snapshot-diff"]');
    await page.keyboard.press("Escape");
    await changes.getByRole("button", { name: "Restore clients.csv" }).click();
    const dialog = field("restore-files-dialog");
    await expect(dialog).toContainText("Restoring removes it");
    await captureThemes(page, "files-changed-restore", '[data-testid="restore-files-dialog"]');
    await dialog.getByRole("button", { name: "Restore", exact: true }).click();
    await expect(changes).toContainText("Restored by you");
    await page.goto(BASE_URL + filesUrl(bot.id, "sandbox", report));
    await field("file-mode-history").click({ timeout: 15000 });
    await expect(field("history-row")).toHaveCount(2);
    await expect(field("history-row").last()).toBeDisabled();
    await captureThemes(
      page,
      "history-sandbox",
      project === "mobile" ? '[role="dialog"]' : '[data-testid="file-viewer"]',
    );
  } finally {
    await cell.stop();
    await close();
  }
});

test("a channel reader can see tool steps without gaining sandbox history", async ({ browser }, info) => {
  test.skip(process.env.OCW_E2E_SANDBOX === "real", "Uses the deterministic snapshot test broker.");
  test.setTimeout(100000);
  const { admin, api, close } = await workspace(browser, "snapshot-reader");
  const actor = member("snapshot-reader", "Mia Luna");
  await ensureMember(admin, actor, "standard");
  const mia = await apiAs(actor);
  const cell = await controlledCell();
  const reader = await openAs(browser, actor, info.project.name);
  try {
    await enableSandboxOrg(admin);
    await resume(admin);
    const name = "Reports" + randomUUID().slice(-5);
    const agentId = await freshTeamBot(admin, name);
    await enableBotSandbox(admin, agentId);
    await cell.ackAll();
    const channel = await freshChannel(admin, [api, mia], "sales");
    const add = await admin.post("/api/v1/channels/" + channel.id + "/members", {
      data: { kind: "agent", id: agentId },
    });
    expect(add.ok(), await add.text()).toBeTruthy();
    await reader.page.goto(BASE_URL + "/chat/" + channel.id);
    const turn = await askAgent(cell, api, channel.id, "@" + name + " Write the weekly summary.", agentId);
    expect(
      await cell.sandbox(turn, "ocw_sandbox_write", {
        path: "week.md",
        mode: "overwrite",
        content: "Weekly summary.",
      }),
    ).toContain("wrote");
    const response = await replyAndFinish(cell, turn, "I wrote the weekly report.");
    const url = "/api/v1/agents/" + agentId + "/sandbox/turns/" + turn.eventId;
    expect((await admin.get(url)).status()).toBe(200);
    expect((await mia.get(url)).status()).toBe(404);
    await reader.page.getByTestId("thread-summary").last().click();
    const row = reader.page
      .getByTestId("thread-panel")
      .locator('[data-message-id="' + response.messageId + '"]');
    await row.getByTestId("bot-activity-toggle").click();
    await expect(row.getByTestId("activity-step")).toHaveCount(1);
    await expect(row.getByTestId("files-changed")).toHaveCount(0);
  } finally {
    await reader.context.close();
    await cell.stop();
    await mia.dispose();
    await close();
  }
});
