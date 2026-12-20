import { type APIRequestContext, expect, test } from "@playwright/test";
import type { SavedFile } from "../../packages/contracts/src/files";
import { BASE_URL } from "../support/actors";
import { filesUrl } from "../support/agent-files";
import { captureThemes, savedText, workspace } from "../support/files-activity";
import { putMemoryFile } from "../support/memory";
import { seedPersonalSkill } from "../support/skills";

const text = (time: string, note: string) =>
  "# Weekly sales report\n\n## Plan\n\n- Prepare a summary of overdue invoices.\n- Check the regional totals.\n- Send the report at " +
  time +
  ".\n\n## Review\n\n" +
  note +
  "\n";
async function update(api: APIRequestContext, file: SavedFile, content: string): Promise<SavedFile> {
  const changed = await api.patch("/api/v1/me/saved-files/" + file.id, {
    data: { content, expectedVersion: file.version },
  });
  expect(changed.ok(), await changed.text()).toBeTruthy();
  return changed.json();
}

test("Saved compares immutable text, detects a concurrent write, then restores as a new version", async ({
  browser,
}) => {
  test.setTimeout(150000);
  const { save, page, api, bot, project, close } = await workspace(browser, "history");
  const viewer = project === "mobile" ? '[role="dialog"]' : '[data-testid="file-viewer"]';
  const field = (id: string) => page.getByTestId(id);
  try {
    const v1 = await save(
      savedText(
        "Weekly report.md",
        text("09:00", "Confirm the recipient list with Finance."),
        "text/markdown",
      ),
    );
    const v2 = await update(api, v1, text("10:00", "Include a breakdown by client."));
    const v3 = await update(api, v2, text("11:30", "Share the draft with Maya before sending."));
    const url = BASE_URL + filesUrl(bot.id, "saved", v1.id);
    await page.goto(url);
    await field("file-mode-history").click();
    await expect(field("history-row")).toHaveCount(2);
    await expect(field("history-retention")).toContainText("90 days");
    await captureThemes(page, "history-saved", viewer);
    await page.locator('[data-testid="history-row"][data-version="1"]').click();
    await expect(field("history-restore")).toBeVisible();
    await expect(page).toHaveURL(/[?&]v=1/);
    await expect(field("history-diff")).toContainText("09:00");
    await captureThemes(page, "history-diff", viewer);
    await field("history-restore").click();
    const confirm = field("restore-version-dialog");
    await expect(confirm).toContainText("Restore v1?");
    const dialog = '[data-testid="restore-version-dialog"]';
    await captureThemes(page, "history-restore", dialog);
    const changed = await update(api, v3, text("14:00", "Keep this afternoon’s changes."));
    const conflict = page.waitForResponse((response) => response.url().endsWith("/" + v1.id + "/restore"));
    await confirm.getByRole("button", { name: "Restore", exact: true }).click();
    expect((await conflict).status()).toBe(409);
    await expect(confirm.getByRole("alert")).toContainText("changed while you were looking");
    await captureThemes(page, "history-conflict", dialog);
    await confirm.getByRole("button", { name: "Show newest" }).click();
    await expect(confirm).toBeHidden();
    await page.goto(url + "?history=1&v=1");
    await expect(field("history-diff")).toContainText("14:00");
    await field("history-restore").click();
    await confirm.getByRole("button", { name: "Restore", exact: true }).click();
    await expect(confirm).toBeHidden();
    const result = await api.get("/api/v1/me/saved-files/" + v1.id);
    expect(await result.json()).toMatchObject({ version: changed.version + 1, sha256: v1.sha256 });
  } finally {
    await close();
  }
});

test("the same history panel handles Memory and maintained skill versions", async ({ browser }) => {
  test.setTimeout(120000);
  const { api, page, bot, project, close } = await workspace(browser, "versions");
  const field = (id: string) => page.getByTestId(id);
  const viewer = project === "mobile" ? '[role="dialog"]' : '[data-testid="file-viewer"]';
  try {
    const res = await api.post("/api/v1/memory/scopes", { data: { kind: "personal", agentId: bot.id } });
    expect(res.ok(), await res.text()).toBeTruthy();
    const scope = (await res.json()).id;
    const path = "reports/Weekly sales.md";
    await putMemoryFile(api, scope, path, text("09:00", "Check the billing dates."));
    await putMemoryFile(api, scope, path, text("10:00", "Summarize overdue payments by region."));
    await putMemoryFile(api, scope, path, text("11:30", "Send the draft to Finance."));
    await page.goto(BASE_URL + filesUrl(bot.id, "memory", scope + "/" + path));
    await field("file-mode-history").click();
    await expect(field("history-row")).toHaveCount(2);
    await captureThemes(page, "history-memory", viewer);
    const skill = await seedPersonalSkill(api, {
      name: "review-" + bot.id.slice(-8),
      title: "Sales reporting",
      description: "Prepare the weekly sales summary for Finance.",
      body: "## Summarize weekly sales\n\nGroup the results by region. Highlight late payments and totals.\n",
    });
    const skillPath = "/api/v1/skills/" + skill.skillId;
    const file = await api.get(skillPath + "/versions/working/files/SKILL.md");
    expect(file.ok()).toBe(true);
    const current: { sha256: string; text: string } = await file.json();
    const updated = await api.put(skillPath + "/working/files/SKILL.md", {
      data: {
        baseSha: current.sha256,
        text: current.text.replace(
          "Highlight late payments and totals.",
          "Separate overdue payments from the weekly totals.\nKeep each amount in the invoice currency.",
        ),
      },
    });
    expect(updated.ok(), await updated.text()).toBe(true);
    const publish = await api.post(skillPath + "/working/save", {
      data: { bump: "minor", changelog: "Clarify the weekly totals." },
    });
    expect(publish.ok(), await publish.text()).toBe(true);
    await page.goto(BASE_URL + filesUrl(bot.id) + "?root=skill-card&ref=" + skill.skillId + "&mode=text");
    await field("file-mode-history").click();
    await field("history-row").first().click();
    await expect(field("history-restore")).toContainText("Roll back to this");
    await captureThemes(page, "history-skill", viewer);
  } finally {
    await close();
  }
});
