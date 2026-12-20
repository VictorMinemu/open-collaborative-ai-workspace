import { expect, test } from "@playwright/test";
import { BASE_URL, ensureMember, openAs } from "../support/actors";
import { filesUrl } from "../support/agent-files";
import { createAutomation, seedRuns } from "../support/automations";
import { captureThemes, member, workspace } from "../support/files-activity";
import { ledgerFor } from "../support/files-connectors";
import { seedPersonalSkill } from "../support/skills";
import { API_URL } from "./env";

test("Scheduled, Connectors and Skills show decided cards and never another member's private schedule", async ({
  browser,
}) => {
  test.setTimeout(180000);
  const space = await workspace(browser, "cards");
  const { api, admin, page, bot, project } = space;
  const mobile = project === "mobile";
  const tree = mobile ? "files-level" : "files-tree";
  const panel = '[data-testid="card-body"]';
  const row = (root: string, kind = "root", ref = "") =>
    page.locator(
      '[data-testid="' +
        tree +
        '-row"][data-root="' +
        root +
        '"][data-kind="' +
        kind +
        '"][data-ref="' +
        ref +
        '"]',
    );
  const root = BASE_URL + filesUrl(bot.id);
  const card = page.getByTestId("card-body");
  const check = async (kind: string, state: string) => {
    await expect(card).toHaveAttribute("data-card-kind", kind, { timeout: 15000 });
    await captureThemes(page, state, panel);
  };
  try {
    await page.goto(root);
    await row("automation").click();
    const empty = page.getByTestId("files-root-panel");
    await expect(empty).toContainText("Nothing scheduled");
    await captureThemes(page, "card-roots-empty", '[data-testid="files-root-panel"]');
    const task = await createAutomation(api, {
      name: "Weekly invoices",
      agentId: bot.id,
      target: { kind: "dm" },
      maxRunsPerDay: 1,
      cron: "0 9 * * 1",
      instructions: "Review the internal invoice archive and prepare a report.",
    });
    await seedRuns(task.id);
    const { server } = await ledgerFor(space, "Holded Sales", { both: true });
    const skill = await seedPersonalSkill(api, {
      name: "invoice-review-" + bot.id.slice(-8),
      title: "Invoice review",
      description: "Check invoices against the weekly sales report.",
      body: "## Review a billing period\n\n1. Group the receipts by client.\n2. Flag missing references and duplicate entries.\n3. Return a summary with totals in the original currency.\n",
    });
    await page.goto(root);
    await expect(row("automation")).toContainText("Scheduled");
    await expect(row("connector")).toContainText("Connectors");
    await expect(row("skill-card")).toContainText("Skills");
    if (!mobile) {
      for (const r of ["automation", "connector", "skill-card"]) {
        if ((await row(r).getAttribute("aria-expanded")) !== "true") await row(r).click();
      }
      await expect(row("automation", "file", task.id)).toBeVisible();
      await expect(row("connector", "file", server.id)).toBeVisible();
      await expect(row("skill-card", "folder", skill.skillId)).toBeVisible();
    }
    await captureThemes(page, "files-card-roots", '[data-testid="' + tree + '"]');
    if (mobile) await row("automation").click();
    await row("automation", "file", task.id).click();
    await expect(card).toContainText("Next runs");
    await expect(card).toContainText("Last run");
    await check("automation", "card-automation");
    const url = page.url();
    await card.getByRole("tab", { name: "View as text" }).click();
    await expect(page.getByTestId("card-text")).toContainText("Weekly invoices");
    await expect(card).not.toContainText("internal invoice archive");
    await captureThemes(page, "card-text", panel);
    await page.getByTestId("card-open").click();
    await expect(page.getByTestId("automation-name-input")).toHaveValue("Weekly invoices");

    await page.goto(root + "?root=connector&ref=" + server.id);
    await expect(card).toContainText("Home (default)");
    await expect(card).toContainText("Work");
    await check("connector", "card-connector");
    await page.goto(root + "?root=skill-card&ref=" + skill.skillId);
    await expect(card).toContainText("Invoice review", { timeout: 16000 });
    await check("skill", "card-skill");
    await card.getByRole("tab", { name: "View source" }).click();
    await expect(page.getByTestId("file-viewer")).toContainText("Review a billing period");
    await expect(page.getByTestId("file-mode-edit")).toHaveCount(0);
    const mia = member("cards-reader", "Mia Luna");
    await ensureMember(admin, mia, "standard");
    const reader = await openAs(browser, mia, project);
    try {
      await reader.page.goto(url);
      await expect(reader.page.getByTestId("app-shell")).toBeVisible();
      await expect(reader.page.getByText("Weekly invoices")).toHaveCount(0);
      const response = await reader.page.request.get(
        new URL(
          "/api/v1/files/card?ref=" +
            encodeURIComponent(JSON.stringify({ root: "automation", agentId: bot.id, id: task.id })),
          API_URL,
        ).href,
      );
      expect(response.status()).toBe(404);
    } finally {
      await reader.context.close();
    }
  } finally {
    await space.close();
  }
});
