import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { BASE_URL, openAs } from "../support/actors";
import { SAM_ADMIN, samAdminApi } from "../support/connector-find";
import { captureThemes, workspace } from "../support/files-activity";
import { workServer } from "../support/files-work";
import { openNewSession, openSurface, pickMode, startSession, typeFirstPrompt } from "../support/new-session";
import { inDetails, openPhonePanel, showDetails } from "../support/session-controls";
import { asSuperuser } from "../support/superuser";
import { waitIdle } from "../support/work-zone-owners";

test("No project creates an owner-only temporary folder on the service daemon and conversion keeps its files", async ({
  browser,
}) => {
  test.setTimeout(240000);
  const space = await workspace(browser, "scratch");
  const { api, userId, page, project } = space;
  const { samAdmin } = await samAdminApi();
  const admin = await openAs(browser, SAM_ADMIN, project);
  const { device, root, name } = await workServer(samAdmin, api, userId);
  const field = (id: string) => page.getByTestId(id);
  try {
    const settings = admin.page;
    await settings.goto(BASE_URL + "/settings/devices");
    const card = '[data-testid="device-card"]:has(#scratch-' + device.deviceId + ")";
    const control = settings.locator(card).getByTestId("device-scratch");
    await expect(control).toBeEnabled({ timeout: 20000 });
    await expect(control).toHaveAttribute("aria-checked", "false");
    await control.click();
    await expect(control).toHaveAttribute("aria-checked", "true");
    await control.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await captureThemes(
      settings,
      "scratch-settings",
      card,
      card + ' div:has(> [data-testid="device-scratch"])',
    );
    await settings.goto(BASE_URL + "/settings/work-zone-policy");
    const retention = settings.getByTestId("policy-scratch-days");
    await expect(retention).toHaveValue("14");
    await retention.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await captureThemes(settings, "scratch-retention", '[data-testid="policy-scratch-days"]');
    const dialog = await openNewSession(page);
    const folder = await openSurface(page, "folder");
    const option = folder.getByTestId("folder-no-project");
    await expect(option).toContainText(name);
    await expect(option).toHaveAttribute("aria-disabled", "false");
    await captureThemes(page, "scratch-folder-chip", '[data-testid="surface-folder"]');
    await option.click();
    await expect(dialog.getByTestId("chip-folder")).toContainText("No project");
    await pickMode(page, "Plan only");
    await typeFirstPrompt(page, "Review the upcoming invoice dates and prepare a checklist.");
    const id = await startSession(page);
    await waitIdle(api, id, 60000);
    const path = "/api/v1/work-sessions/" + id;
    const { session } = await (await api.get(path)).json();
    expect(session.scratch.deviceName).toBe(name);
    expect([403, 404]).toContain((await samAdmin.get(path)).status());
    const local = join(root, ".ocw-scratch", session.projectId);
    expect(existsSync(local)).toBe(true);
    const marker = "Check invoice dates before sending.";
    writeFileSync(join(local, "review.md"), marker, { flag: "wx" });
    const mobile = project === "mobile";
    const chip = field("scratch-chip");
    await showDetails(page);
    await expect(chip).toHaveAttribute("data-days", "14");
    await expect(chip).toHaveAccessibleName("Temporary folder · expires in 14 days");
    const visibleLabel = chip.locator("span:visible").first();
    await expect(visibleLabel).toContainText(mobile ? "14 d" : "expires in 14 days");
    expect(
      await visibleLabel.evaluate((el) => el.scrollWidth <= el.clientWidth),
      "expiry fits the header",
    ).toBe(true);
    if (mobile) await openPhonePanel(page, "changes");
    else await field("tab-changes").click();
    await expect(field("scratch-changes")).toContainText("Changes aren’t tracked");
    if (mobile) {
      await page.keyboard.press("Escape");
      await expect(field("session-panel")).toHaveCount(0);
      await showDetails(page);
    }
    await chip.click();
    await expect(field("scratch-popover")).toContainText(name);
    await captureThemes(page, "scratch-session", '[data-testid="scratch-popover"]');
    await page.keyboard.press("Escape");
    const moved = await asSuperuser(
      "update app.projects set expires_at=now()+interval '40 hours' where id=$1 and device_id=$2 and created_by=$3 and kind='scratch'",
      [session.projectId, device.deviceId, userId],
    );
    expect(moved.rowCount).toBe(1);
    await page.reload();
    await inDetails(page, () => expect(chip).toHaveAttribute("data-days", "2"));
    const warning = field("scratch-expiry");
    await expect(warning).toContainText("Convert it to a project");
    await captureThemes(page, "scratch-expiring", '[data-testid="scratch-expiry"]');
    await warning.getByRole("button", { name: "Convert to project" }).click();
    const modal = field("convert-dialog");
    const title = "Invoice checklist";
    await modal.getByLabel("Name", { exact: true }).fill(title);
    const submit = modal.getByTestId("convert-confirm");
    await expect(submit).toHaveAccessibleName("Convert");
    await expect(modal.getByTestId("convert-git")).toHaveAttribute("aria-checked", "true");
    await expect(modal.getByTestId("convert-team")).toBeEnabled();
    await expect(submit).toBeEnabled();
    await captureThemes(page, "scratch-convert", '[data-testid="convert-dialog"]');
    await submit.click();
    await expect(modal).toBeHidden({ timeout: 30000 });
    await inDetails(page, () => expect(chip).toHaveCount(0));
    await expect(warning).toHaveCount(0);
    if (session.runtime === "claude-code")
      await expect(field("session-view")).toContainText("The next turn starts a new");
    const after = await (await api.get(path)).json();
    expect(after.session.id).toBe(id);
    expect(after.session.scratch).toBeFalsy();
    expect(existsSync(local)).toBe(false);
    const file = readdirSync(root, { recursive: true, encoding: "utf8" }).find((p) =>
      p.endsWith("/review.md"),
    );
    if (!file) throw new Error("Converted folder missing");
    expect(readFileSync(join(root, file), "utf8")).toBe(marker);
    expect(existsSync(join(root, file, "..", ".git"))).toBe(true);
  } finally {
    await device.stop();
    await admin.context.close();
    await samAdmin.dispose();
    await space.close();
  }
});
