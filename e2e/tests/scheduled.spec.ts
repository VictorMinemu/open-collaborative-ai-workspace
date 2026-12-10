import { randomUUID } from "node:crypto";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { BASE_URL, openAs, SAM } from "../support/actors";
import { clearAllAutomations } from "../support/agent-section";
import { fixedEntry, samWithFreshAgent } from "../support/approvals-notices";

/**
 * Scheduled end to end (07.24, AGS2-04, AGS2-05; D-20, D-26). On the real stack: Sam opens his personal agent's
 * Scheduled page from the third fixed entry, creates a reminder through the automation editor the page opens (Remind me
 * and Once preselected), sees it under Upcoming with its next run in his zone, cancels it from the row menu and finds it
 * under Done with why it ended. Every request is the browser's own (the API decides the owner and the cancel). Plan 41
 * adds the task, pause, delete, run history and screen journeys to this spec.
 */

test.describe.configure({ mode: "serial" });

/** One Scheduled row by its automation id. */
function scheduledRow(page: Page, id: string): Locator {
  return page.locator(`[data-testid="scheduled-row"][data-automation-id="${id}"]`);
}

test("tracer: Sam creates a reminder from his agent's Scheduled page and cancels it", async ({
  browser,
}, info) => {
  test.skip(info.project.name !== "desktop", "the 1440 tracer; the 390 screens follow in plan 41");
  test.setTimeout(120_000);

  await clearAllAutomations();
  const { sam, agent } = await samWithFreshAgent();
  const name = `Call the accountant ${randomUUID().slice(0, 6)}`;

  const { context, page } = await openAs(browser, SAM, info.project.name);
  try {
    // ---- The third fixed entry opens the agent's Scheduled page, empty
    await page.goto(`${BASE_URL}/agent/${agent.id}`);
    // A wide screen opens the agent's newest chat first (07.23); the entry is pressed once that has happened.
    await expect(page).toHaveURL(new RegExp(`/agent/${agent.id}/c/`), { timeout: 15_000 });
    const entry = fixedEntry(page, "scheduled");
    await expect(entry).toHaveAccessibleName("Scheduled", { timeout: 15_000 });
    await entry.click();
    await expect(page).toHaveURL(`${BASE_URL}/agent/${agent.id}/scheduled`);
    await expect(page.getByTestId("agent-page")).toHaveAttribute("data-page", "scheduled");
    await expect(fixedEntry(page, "scheduled")).toHaveAttribute("aria-current", "page");
    const empty = page.getByTestId("scheduled-empty");
    await expect(empty).toContainText("Nothing scheduled");

    // ---- New reminder opens the editor preset: Remind me, Once, tomorrow 09:00
    await empty.getByTestId("scheduled-new-reminder").click();
    const editor = page.getByTestId("automation-editor");
    await expect(editor).toBeVisible();
    await expect(editor.getByTestId("automation-editor-title")).toHaveText("New reminder");
    await expect(editor.locator('[data-testid="automation-action"] input[value="reminder"]')).toBeChecked();
    await expect(editor.locator('[data-testid="when-kind"] input[value="once"]')).toBeChecked();
    await expect(editor.getByTestId("once-time")).toHaveValue("09:00");
    await editor.getByTestId("automation-name-input").fill(name);
    const create = editor.getByTestId("automation-submit");
    await expect(create).toHaveText("Create reminder");
    const created = page.waitForResponse(
      (r) => r.url().endsWith("/api/v1/automations") && r.request().method() === "POST",
    );
    await create.click();
    const res = await created;
    expect(res.status(), await res.text()).toBe(201);
    const id = ((await res.json()) as { automation: { id: string } }).automation.id;
    await expect(editor).toBeHidden();

    // ---- One reminder under Upcoming, next run tomorrow at 09:00 in Sam's zone
    const row = scheduledRow(page, id);
    await expect(row).toBeVisible();
    await expect(row).toHaveAttribute("data-kind", "reminder");
    await expect(row).toHaveAttribute("data-schedule", "once");
    await expect(row).not.toHaveAttribute("data-ended", /.*/);
    await expect(row).toContainText(name);
    await expect(row).toContainText("Reminder · Once");
    await expect(row).toContainText("Tomorrow, 09:00");

    // ---- Cancel… from the row menu, confirmed
    await row.getByTestId("scheduled-row-menu").click();
    await page.getByTestId("scheduled-menu-cancel").click();
    const dialog = page.getByTestId("scheduled-cancel-dialog");
    await expect(dialog).toContainText(`Cancel “${name}”?`);
    await expect(dialog).toContainText("It won't run again and moves to Done.");
    await dialog.getByTestId("scheduled-cancel-confirm").click();
    await expect(dialog).toBeHidden();
    await expect(page.getByText(`Cancelled “${name}”.`)).toBeVisible();
    await expect(row).toHaveCount(0);
    await expect(page.getByTestId("scheduled-empty")).toContainText("Nothing scheduled");

    // ---- Done lists it, ended, with why
    await page.getByTestId("scheduled-tabs").getByRole("tab", { name: "Done" }).click();
    await expect(page).toHaveURL(`${BASE_URL}/agent/${agent.id}/scheduled?tab=done`);
    const done = scheduledRow(page, id);
    await expect(done).toBeVisible();
    await expect(done).toHaveAttribute("data-ended", "true");
    await expect(done).toContainText("Ended");
    await expect(done).toContainText(/Cancelled on (Mon|Tue|Wed|Thu|Fri|Sat|Sun) \d{1,2} [A-Z][a-z]{2}/);
  } finally {
    await context.close();
    await sam.dispose();
  }
});
