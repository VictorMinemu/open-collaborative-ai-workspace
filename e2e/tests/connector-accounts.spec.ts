import { expect, test } from "@playwright/test";
import { BASE_URL } from "../support/actors";
import { samAdminApi } from "../support/connector-find";
import type { CardActionPayload, MentionPayload } from "../support/fake-cell-plugin";
import { captureThemes, workspace } from "../support/files-activity";
import {
  askBeforeCreating,
  connectorDetails,
  ledgerAccount,
  ledgerCall,
  ledgerFor,
} from "../support/files-connectors";
import { askAgent, controlledCell, replyAndFinish } from "../support/files-turns";

test("named accounts can be added, chosen by the owner, approved once, renamed, promoted and removed", async ({
  browser,
}) => {
  test.setTimeout(200000);
  const space = await workspace(browser, "accounts");
  const { api, admin, bot, page } = space;
  const cell = await controlledCell();
  const field = (name: string) => page.getByTestId(name);
  try {
    const { server } = await ledgerFor(space, "Holded Finance", { choice: "ask" });
    await askBeforeCreating(api, server);
    const url = BASE_URL + "/connectors/" + server.id;
    await page.goto(url);
    await field("account-add").click();
    const add = field("account-add-dialog");
    await add.getByLabel("Name", { exact: true }).fill("Work");
    await captureThemes(page, "connector-add-account", '[data-testid="account-add-dialog"]');
    await add.getByLabel("Key", { exact: true }).fill(ledgerAccount.Work);
    await add.getByRole("button", { name: "Connect", exact: true }).click();
    await expect(field("account-row")).toHaveCount(2, { timeout: 25000 });
    const details = await connectorDetails(api, server.id);
    expect(details.accounts.find((a) => a.label === "Home")?.isDefault).toBe(true);
    expect(JSON.stringify(details)).not.toContain(ledgerAccount.Work);
    const archived = await ledgerFor(space, "Holded Archive");
    const { samAdmin, samAdminId } = await samAdminApi();
    await samAdmin.dispose();
    const restricted = await admin.put("/api/v1/mcp-servers/" + archived.server.id + "/audience", {
      data: { kind: "user", userId: samAdminId },
    });
    expect(restricted.ok()).toBe(true);
    await page.goto(BASE_URL + "/settings/connections");
    const row = field("connector-row-" + server.id);
    await expect(row).toContainText("2 accounts");
    const unavailable = field("connector-row-" + archived.server.id);
    await expect(unavailable).toHaveAttribute("data-status", "not_available");
    await expect(unavailable).toContainText("Your account is kept");
    await row.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await expect(row).toBeInViewport();
    await expect(unavailable).toBeInViewport();
    await captureThemes(page, "connections-rows", '[data-testid="connections-list"]');
    await cell.ackAll();
    await page.goto(BASE_URL + "/agent/" + bot.id + "/c/" + bot.dmId);
    const ask = await askAgent(cell, api, bot.dmId, "Which invoices are still open?");
    const choice = await ledgerCall(cell, ask, server, "list_invoices", "unpaid");
    expect(choice.body.error).toMatchObject({
      code: "account_choice_required",
      details: { accounts: expect.arrayContaining(["Home", "Work"]) },
    });
    if (!choice.body.error) throw new Error("Expected an account selection");
    const { accounts } = choice.body.error.details as { accounts: string[] };
    const asked = await cell.request<{ ok: boolean }>("POST", "/questions", {
      agentId: bot.id,
      eventId: ask.eventId,
      question: "Which Holded account should I check?",
      options: accounts,
    });
    expect(asked.body).toMatchObject({ ok: true });
    await replyAndFinish(cell, ask, "I can check either account.");
    await expect(field("question-option")).toHaveCount(2);
    await captureThemes(page, "account-question", '[data-testid="question-card"]');
    await field("question-option").filter({ hasText: "Work" }).click();
    const selected = await cell.waitFor(
      (e) =>
        e.type === "agent.mention.v1" &&
        (e.data as unknown as MentionPayload).agent.id === bot.id &&
        (e.data as unknown as MentionPayload).message.text === "Work",
      25000,
    );
    const picked = selected.data as unknown as MentionPayload;
    const result = await ledgerCall(cell, picked, server, "list_invoices", "unpaid", picked.message.text);
    expect(result.body.content).toContain("8844");
    await replyAndFinish(cell, picked, "Two invoices are still open in Work.");
    const turn = await askAgent(cell, api, bot.dmId, "Prepare the April invoice in Work.");
    const held = await ledgerCall(cell, turn, server, "create_invoice", "April", "Work");
    expect(held.body.error?.code).toBe("approval_required");
    await replyAndFinish(cell, turn, "Check the draft before I create it.");
    const card = '[data-testid="agent-card"][data-kind="approval"]';
    await expect(page.locator(card).getByTestId("tool-call-account")).toContainText("Work", {
      timeout: 15000,
    });
    await captureThemes(page, "approval-account", card);
    await page.locator(card).getByTestId("agent-card-approve").click();
    const confirm = page.getByRole("dialog");
    await expect(confirm).toContainText("Work");
    await confirm.getByRole("button", { name: "Approve", exact: true }).click();
    const rerun = await cell.waitFor(
      (e) =>
        e.type === "agent.card_action.v1" && (e.data as unknown as CardActionPayload).agent.id === bot.id,
      25000,
    );
    const action = rerun.data as unknown as CardActionPayload;
    expect(action.cardAction.outcome).toBe("approved");
    const applied = await ledgerCall(cell, action, server, "create_invoice", "April");
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    expect(applied.body.content).toContain("8844");
    await replyAndFinish(cell, action, "The April invoice was created in Work.");
    await page.goto(url);
    const menu = async (account: string, item: string) => {
      await page.getByRole("button", { name: "Actions for " + account }).click();
      await page.getByRole("menuitem", { name: item, exact: true }).click();
    };
    await menu("Work", "Make default");
    await expect(field("account-row").filter({ hasText: "Work" })).toHaveAttribute("data-default", "true");
    await menu("Home", "Rename");
    const rename = field("account-rename-dialog");
    await rename.getByLabel("Name", { exact: true }).fill("Personal");
    await rename.getByRole("button", { name: "Rename", exact: true }).click();
    await expect(field("account-row").filter({ hasText: "Personal" })).toHaveCount(1);
    await menu("Work", "Remove");
    const remove = field("account-remove-dialog");
    await expect(remove).toContainText("«Personal» becomes your default");
    await captureThemes(page, "connector-remove-account", '[data-testid="account-remove-dialog"]');
    await remove.getByRole("button", { name: "Remove", exact: true }).click();
    await expect(field("account-row")).toHaveCount(1);
    await expect(field("account-row")).toHaveAttribute("data-default", "true");
    expect((await connectorDetails(api, server.id)).accounts).toMatchObject([
      { label: "Personal", isDefault: true },
    ]);
  } finally {
    await cell.stop();
    await space.close();
  }
});
