import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { apiAs, BASE_URL, ensureMember, openAs } from "../support/actors";
import { FAKE_MCP_HOST, FAKE_MCP_TOKEN } from "../support/bot-tools";
import { SAM_ADMIN, samAdminApi } from "../support/connector-find";
import { captureThemes, member, workspace } from "../support/files-activity";
import { connectLedger, connectorDetails, ledgerFor } from "../support/files-connectors";

test("Sam approves a tested Sales proposal, then narrows another connector without deleting Mia's account", async ({
  browser,
}) => {
  test.setTimeout(190000);
  const space = await workspace(browser, "audience");
  const { api, admin, userId, project } = space;
  const tag = randomUUID().slice(-6);
  const mia = member("audience-" + tag, "Mia Luna");
  await ensureMember(admin, mia, "standard");
  const other = await apiAs(mia);
  const { samAdmin } = await samAdminApi();
  const { page, context } = await openAs(browser, SAM_ADMIN, project);
  const servers = BASE_URL + "/settings/mcp-servers";
  const pick = async () => {
    const audience = page.getByTestId("audience-picker");
    await audience.getByRole("radio", { name: /These teams/ }).check();
    const sales = audience.getByRole("checkbox", { name: new RegExp("Sales " + tag) });
    await sales.check();
    await expect(sales).toBeChecked();
    await audience.evaluate((el) => el.scrollIntoView({ block: "center" }));
  };
  try {
    const created = await admin.post("/api/v1/units", {
      data: { name: "Sales " + tag, kind: "department", parentId: null },
    });
    expect(created.ok(), await created.text()).toBe(true);
    const team = await created.json();
    const joined = await admin.post("/api/v1/units/" + team.id + "/members", {
      data: { userId, role: "member" },
    });
    expect(joined.ok(), await joined.text()).toBe(true);
    const proposal = await api.post("/api/v1/connector-proposals", {
      data: {
        source: "url",
        url: "http://" + FAKE_MCP_HOST + "/mcp?review=" + tag,
        note: "Sales needs a shared customer directory.",
      },
    });
    expect(proposal.ok(), await proposal.text()).toBe(true);
    const { id } = await proposal.json();
    await page.goto(servers + "?tab=proposals&proposal=" + id);
    const sheet = page.getByTestId("proposal-sheet");
    await expect(sheet).toHaveAttribute("data-proposal", id, { timeout: 20000 });
    const name = "Customer directory " + tag;
    await sheet.getByTestId("proposal-name").fill(name);
    await sheet.getByTestId("mcp-auth-mode-org_secret").click();
    await sheet.getByTestId("proposal-add-header").click();
    await sheet.getByTestId("proposal-header-value").fill("Bearer " + FAKE_MCP_TOKEN);
    await pick();
    await sheet.getByTestId("proposal-test").click();
    await expect(sheet.getByTestId("proposal-test-passed")).toBeVisible({ timeout: 25000 });
    await sheet.getByTestId("audience-picker").evaluate((el) => el.scrollIntoView({ block: "center" }));
    await captureThemes(page, "audience-review", '[data-testid="proposal-sheet"]');
    await sheet.getByTestId("proposal-approve").click();
    await expect(sheet).toBeHidden({ timeout: 20000 });
    const catalog = await samAdmin.get("/api/v1/mcp-servers");
    const { servers: rows } = await catalog.json();
    expect(rows).toContainEqual(
      expect.objectContaining({
        name,
        audience: { kind: "units", units: [{ id: team.id, name: team.name }] },
      }),
    );
    const { server } = await ledgerFor(space, "Holded Receipts", { shared: true });
    const account = await connectLedger(other, server.id, "Home");
    await page.goto(servers + "?server=" + server.id);
    await page
      .locator('[data-testid="mcp-server"][data-server="' + server.id + '"]')
      .getByTestId("mcp-edit")
      .click();
    const dialog = page.getByTestId("mcp-server-dialog");
    await dialog.getByRole("radio", { name: "Ask which account to use" }).check();
    await pick();
    await expect(dialog.getByTestId("account-choice")).toBeVisible();
    await captureThemes(page, "audience-server", '[data-testid="mcp-server-dialog"]');
    await dialog.getByTestId("mcp-save").click();
    const prompt = page.getByTestId("narrow-audience-dialog");
    await expect(prompt).toContainText("1 person who connected it will lose access");
    await captureThemes(page, "audience-narrow", '[data-testid="narrow-audience-dialog"]');
    await prompt.getByRole("button", { name: "Change", exact: true }).click();
    await expect(dialog).toBeHidden({ timeout: 20000 });
    expect((await connectorDetails(api, server.id)).server.accountChoice).toBe("ask");
    expect(await connectorDetails(other, server.id)).toMatchObject({
      usable: false,
      accounts: [{ id: account.id }],
      tools: [],
      notes: null,
    });
    const reader = await openAs(browser, mia, project);
    try {
      await reader.page.goto(BASE_URL + "/settings/connections");
      const row = reader.page.getByTestId("connector-row-" + server.id);
      await expect(row).toHaveAttribute("data-status", "not_available");
      await expect(row).toContainText("Your account is kept");
      await row.getByRole("button", { name: "Actions for " + server.name }).click();
      await reader.page.getByRole("menuitem", { name: "Remove accounts" }).click();
      await expect(reader.page.getByRole("dialog")).toContainText("Removing them is permanent");
      await reader.page.getByRole("button", { name: "Cancel", exact: true }).click();
      expect((await connectorDetails(other, server.id)).accounts).toHaveLength(1);
    } finally {
      await reader.context.close();
    }
  } finally {
    await context.close();
    await samAdmin.dispose();
    await other.dispose();
    await space.close();
  }
});
