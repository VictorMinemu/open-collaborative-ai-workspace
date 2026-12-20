import { expect, type Page, test } from "@playwright/test";
import {
  contactExample,
  inspectionExample,
  miniAppExamples,
} from "../../packages/contracts/src/mini-app-examples";
import { BASE_URL } from "../support/actors";
import { appThemes, captureApp, openPanel, proposeNote } from "../support/mini-app-captures";
import { agentChat, askShift, linkApp, showChart } from "../support/mini-app-replies";
import {
  appPath,
  approveRelease,
  changeAccess,
  publishFor,
  requestAs,
  requestRelease,
  startAppWorkspace,
} from "../support/mini-apps";
import { shot } from "./env";

test.use({ trace: "off", screenshot: "off", video: "off" });

async function keyOpen(page: Page, label: string) {
  const open = page.getByRole("button", { name: label, exact: true });
  await expect(open).toBeEnabled({ timeout: 20_000 });
  await open.focus();
  await expect(open).toBeFocused();
  await page.keyboard.press("Enter");
}

for (const theme of appThemes)
  test(
    "opens inert references, reports a new version and keeps ordinary questions independent in " + theme,
    async ({ browser }, info) => {
      test.setTimeout(245_000);
      const w = await startAppWorkspace(browser, info.project.name, theme);
      const { owner, reader, admin } = w;
      const { page } = owner;
      try {
        const app = await publishFor(w, inspectionExample);
        const widgetExample = miniAppExamples.find((e) => e.manifest.kind === "widget");
        if (!widgetExample) throw new Error("Missing the reviewed widget example.");
        const widget = await publishFor(w, widgetExample);
        const form = await publishFor(w, contactExample, [owner]);
        const agent = await w.agent();
        const asked = await askShift(agent);
        const question = page.locator(
          '[data-testid="question-card"][data-question-id="' + asked.questionId + '"]',
        );
        await expect(
          page.getByRole("heading", { name: "Which inspection shift?", exact: true }),
        ).toBeVisible();
        await expect(question.getByTestId("question-option")).toHaveCount(2);
        await expect(page.locator("iframe")).toHaveCount(0);
        await captureApp(page, "question", theme);
        const release = await linkApp(page, agent, app.summary.scope);
        await expect(release).not.toContainText(app.summary.title);
        await release.getByRole("button", { name: "Open app", exact: true }).press("Enter");
        await expect(page).toHaveURL(BASE_URL + "/mini-apps/" + app.summary.scope.appId);
        await expect(page.locator("iframe")).toHaveCount(0);
        await keyOpen(page, "Open app");
        const active = page.locator('iframe[title^="Mini app · "]');
        await expect(active).toHaveCount(1);
        const frame = active.contentFrame();
        await expect(frame.getByLabel("New follow-up", { exact: true })).toBeVisible();
        const tree = await frame.locator("body").ariaSnapshot();
        expect(tree.includes('textbox "New follow-up"')).toBe(true);
        expect(tree.includes('button "Add note"')).toBe(true);
        await captureApp(page, "page", theme);
        await frame.getByLabel("New follow-up", { exact: true }).focus();
        const dialog = await proposeNote(frame, page, "Check the monthly schedule");
        await expect(dialog.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
        const confirmation = await dialog.ariaSnapshot();
        expect(confirmation.includes('dialog "Confirm change"')).toBe(true);
        expect(confirmation.includes('button "Save changes"')).toBe(true);
        await page.keyboard.press("Tab");
        expect(await dialog.evaluate((el) => el.contains(document.activeElement))).toBe(true);
        await page.keyboard.press("Escape");
        await expect(dialog).toHaveCount(0);
        await expect(active).toHaveCount(1);
        const input = frame.getByLabel("New follow-up", { exact: true });
        await input.focus();
        await input.press("Escape");
        await expect(active).toHaveCount(0);
        await expect(page.getByRole("button", { name: "Open app", exact: true })).toBeFocused();
        await shot(page, "0737-keyboard-" + info.project.name + "-" + theme, "css");
        const brief = await linkApp(page, agent, widget.summary.scope);
        await brief.getByRole("button", { name: "Open app" }).click();
        await expect(page).toHaveURL(BASE_URL + "/mini-apps/" + widget.summary.scope.appId);
        await keyOpen(page, "Open app");
        await expect(
          active.contentFrame().getByRole("heading", { name: "Is the visit confirmed?" }),
        ).toBeVisible();
        await captureApp(page, "widget", theme);
        await page.getByRole("button", { name: "Return to workspace" }).click();
        await expect(active).toHaveCount(0);
        const entry = await linkApp(page, agent, form.summary.scope);
        await entry.getByRole("button", { name: "Open app" }).click();
        await expect(entry.getByRole("button", { name: "Open form" })).toBeVisible();
        await expect(active).toHaveCount(0);
        await entry.getByRole("button", { name: "Open form" }).click();
        await expect(page).toHaveURL(BASE_URL + "/mini-apps/" + form.summary.scope.appId);
        await keyOpen(page, "Open form");
        await expect(active.contentFrame().getByRole("heading", { name: "Contact the team" })).toBeVisible();
        expect((await requestAs(reader, "GET", appPath(form.summary.scope.appId))).status()).toBe(404);
        const old = await linkApp(page, agent, app.summary.scope);
        const changed = {
          ...inspectionExample,
          source: inspectionExample.source.replace("Inspection visits", "Monthly inspection visits"),
        };
        const proposal = await requestRelease(owner, changed, app.summary.scope);
        const next = await approveRelease(admin, proposal);
        await old.getByRole("button", { name: "Open app" }).click();
        await expect(old).toContainText("A new version is available.");
        await expect(active).toHaveCount(0);
        await captureApp(page, "version-changed", theme);
        await old.getByRole("button", { name: "Review version" }).click();
        await expect(page).toHaveURL(BASE_URL + "/mini-apps/" + next.summary.scope.appId);
        await expect(active).toHaveCount(0);
        await expect(page.getByRole("button", { name: "Open app", exact: true })).toBeEnabled();
        await keyOpen(page, "Open app");
        await expect(
          active.contentFrame().getByRole("heading", { name: "Monthly inspection visits" }),
        ).toBeVisible();
        await owner.context.setOffline(true);
        await expect(
          page.getByText("Connection lost. Reconnect to open the app again.", { exact: true }).first(),
        ).toBeVisible({ timeout: 25_000 });
        await expect(active).toHaveCount(0);
        await captureApp(page, "offline", theme);
        const reconnect = page.getByRole("button", { name: "Try again", exact: true });
        await reconnect.focus();
        await expect(reconnect).toBeFocused();
        await owner.context.setOffline(false);
        // A reconnect may restore the details first. In either order consent
        // to run the app must be obtained again.
        await page.keyboard.press("Enter");
        await expect(page.getByRole("button", { name: "Open app", exact: true })).toBeVisible({
          timeout: 18_000,
        });
        await expect(active).toHaveCount(0);
        const reopened = await openPanel(owner, next);
        await expect(
          reopened.frame.getByRole("heading", { name: "Monthly inspection visits" }),
        ).toBeVisible();
        await changeAccess(admin, next.summary.scope.appId, { kind: "person", id: owner.userId }, null);
        await expect(reopened.holder).toHaveCount(0);
        await page.goto(agentChat(agent));
        await old.getByRole("button", { name: "Open app", exact: true }).click();
        await expect(old).toContainText("This app is unavailable.");
        await expect(active).toHaveCount(0);
        await question.getByTestId("question-option").filter({ hasText: "Early shift" }).click();
        await expect(question.getByTestId("question-answered")).toBeVisible();
        const chart = await showChart(page, agent);
        await expect(chart).toBeVisible();
        await expect(active).toHaveCount(0);
        test.info().annotations.push({ type: "mini-app-control", description: "inert-history" });
      } finally {
        await owner.context.setOffline(false);
        await w.close();
      }
    },
  );
