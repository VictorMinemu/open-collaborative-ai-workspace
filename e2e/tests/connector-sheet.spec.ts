import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { BASE_URL, openAs } from "../support/actors";
import { setApprovalPolicy } from "../support/approvals";
import { SAM_ADMIN, samAdminApi } from "../support/connector-find";
import { captureThemes, workspace } from "../support/files-activity";
import { connectorDetails, ledgerCall, ledgerFor } from "../support/files-connectors";
import { askAgent, controlledCell, replyAndFinish } from "../support/files-turns";

test("Ana makes her own connector stricter and saves private notes while Sam sees only company rules and counts", async ({
  browser,
}) => {
  test.setTimeout(180000);
  const space = await workspace(browser, "sheet");
  const { admin, api, bot, page, project } = space;
  const { samAdmin, samAdminId } = await samAdminApi();
  const sam = await openAs(browser, SAM_ADMIN, project);
  const cell = await controlledCell();
  const sheet = '[data-testid="connector-page"]';
  const rules = '[data-testid="connector-asks"]';
  const notes = '[data-testid="connector-notes"]';
  const text = "Use the invoice currency. Include the project code in each draft.";
  try {
    const { server } = await ledgerFor(space, "Holded Billing", { shared: true });
    await setApprovalPolicy(admin, {
      scopeUnitId: null,
      mode: "always",
      toolPattern: server.safeName + "__delete_invoice",
      approverKind: "requester",
    });
    const href = "/connectors/" + server.id;
    await page.goto(BASE_URL + "/settings/connections");
    await page
      .locator('a[href="' + href + '"]')
      .filter({ hasText: server.name })
      .first()
      .click({ timeout: 20000 });
    await expect(page.getByTestId("account-row")).toContainText("Home");
    await captureThemes(page, "connector-page", sheet);
    // A tall desktop can already show every tool in the overview. Open the section's
    // direct link from Connections and verify where keyboard navigation starts.
    await page.goto(BASE_URL + "/settings/connections");
    await page.goto(BASE_URL + href + "#can-see");
    const tools = page.getByTestId("connector-tools");
    const heading = tools.getByRole("heading", { name: "What it can see", exact: true });
    await expect(heading).toBeFocused();
    await expect(heading).toBeInViewport({ ratio: 1 });
    await tools.locator("summary").press("Enter");
    await expect(tools.getByText("Deletes data").first()).toBeVisible();
    await captureThemes(page, "connector-can-see", '[data-testid="connector-tools"]');
    await page.locator(rules).locator("summary").click();
    const row = page.getByTestId("tool-mode-row").filter({ hasText: "create_invoice" });
    await row.getByTestId("personal-rule").click();
    await page.getByRole("option", { name: "Always ask me first" }).click();
    await expect(row).toHaveAttribute("data-origin", "user");
    await expect(page.locator(rules)).toContainText("Already asks");
    await page.locator(rules).scrollIntoViewIfNeeded();
    await captureThemes(page, "connector-asks-member", rules);
    await expect(page.getByTestId("connector-bots")).toContainText(bot.name);
    const input = page.locator(notes + " textarea");
    await input.fill(text);
    await page.getByTestId("connector-notes-save").click();
    await expect(page.locator(notes)).toContainText("Saved");
    await page.locator(notes).scrollIntoViewIfNeeded();
    await captureThemes(page, "connector-bots-notes", sheet);
    await input.fill("-----BEGIN PRIVATE KEY-----\nABC\n-----END PRIVATE KEY-----");
    await page.getByTestId("connector-notes-save").click();
    await expect(page.getByTestId("connector-notes-secret")).toContainText("passwords or keys");
    await captureThemes(page, "connector-notes-secret", notes);
    await cell.ackAll();
    const turn = await askAgent(cell, api, bot.dmId, "Please draft the April invoice.");
    expect(turn.turn).toMatchObject({
      connectorNotes: [{ serverId: server.id, serverName: server.name, text }],
    });
    const held = await ledgerCall(cell, turn, server, "create_invoice", "April");
    expect(held.status, JSON.stringify(held.body)).toBe(409);
    expect(held.body.error?.code).toMatch(/approval_required|approval_pending/);
    await replyAndFinish(cell, turn, "The draft needs your approval.");
    await sam.page.goto(BASE_URL + href);
    await expect(sam.page.locator(rules)).toContainText("1 person asks first");
    await sam.page.locator(rules).locator("summary").click();
    const adminRow = sam.page.getByTestId("tool-mode-row").filter({ hasText: "create_invoice" });
    await expect(adminRow).toHaveAttribute("data-origin", "none");
    await expect(sam.page.locator(notes + " textarea")).toHaveValue("");
    await adminRow.getByTestId("rule-edit").click();
    await expect(adminRow.getByText("Edit rule", { exact: true })).toBeVisible();
    await sam.page.locator(rules).scrollIntoViewIfNeeded();
    await captureThemes(sam.page, "connector-asks-admin", rules);
    await page.getByRole("button", { name: "Ask me first for every tool that changes data" }).click();
    await expect(page.getByTestId("tool-mode-row").filter({ hasText: "send_invoice" })).toHaveAttribute(
      "data-mode",
      "always",
    );
    expect((await connectorDetails(api, server.id)).notes?.text).toBe(text);
    const restrict = await samAdmin.put("/api/v1/mcp-servers/" + server.id + "/audience", {
      data: { kind: "user", userId: samAdminId },
    });
    expect(restrict.ok(), await restrict.text()).toBe(true);
    await page.goto(BASE_URL + href);
    await expect(page.getByTestId("connector-not-available")).toContainText("Not available");
    await expect(page.locator(sheet)).not.toContainText("Working");
    await expect(page.getByTestId("account-row")).toContainText("Home");
    await expect(page.getByTestId("connector-tools")).toHaveCount(0);
    await captureThemes(page, "connector-not-available", sheet);
    await page.goto(BASE_URL + "/connectors/" + randomUUID());
    await expect(page.getByTestId("connector-unavailable")).toBeVisible();
    await captureThemes(page, "connector-unavailable", '[data-testid="connector-unavailable"]');
  } finally {
    await cell.stop();
    await sam.context.close();
    await samAdmin.dispose();
    await space.close();
  }
});
