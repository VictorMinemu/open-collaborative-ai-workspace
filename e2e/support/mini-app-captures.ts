import { expect, type FrameLocator, type Locator, type Page } from "@playwright/test";
import { MiniAppMount } from "../../packages/contracts/src/mini-app-api";
import { MiniAppDetails } from "../../packages/contracts/src/mini-app-review";
import { MiniAppAccessView } from "../../packages/contracts/src/mini-app-sharing";
import { BASE_URL } from "./actors";
import { appShot, type appThemes } from "./mini-app-evidence";
import type { MemberSession } from "./mini-apps";

export { appThemes } from "./mini-app-evidence";

type Theme = (typeof appThemes)[number];
export async function captureApp(page: Page, state: string, theme: Theme) {
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await expect(page.locator('input[type="password"]:visible')).toHaveCount(0);
  await expect(page.locator('input[value*="#"],textarea[value*="#"]')).toHaveCount(0);
  await expect(page.locator('iframe[title^="Mini app · "]')).toHaveCount(
    ["inspection", "empty", "page", "widget", "save-confirm", "conflict", "quota"].includes(state) ? 1 : 0,
  );
  await appShot(page, state, theme);
}

export async function openPanel(who: MemberSession, details: MiniAppDetails) {
  const { page } = who;
  const { scope, kind } = details.summary;
  const url = BASE_URL + "/mini-apps/" + scope.appId;
  await page.goto(url);
  const activate = page.getByRole("button", {
    name: kind === "form" ? "Open form" : "Open app",
    exact: true,
  });
  await expect(activate).toBeEnabled({ timeout: 20_000 });
  await expect(page.locator("iframe")).toHaveCount(0);
  const opened = page.waitForResponse(
    (r) => r.request().method() === "POST" && r.url().endsWith("/" + scope.appId + "/mounts"),
  );
  await activate.click();
  const result = await opened;
  expect(result.status()).toBe(200);
  const mount = MiniAppMount.parse(await result.json());
  expect(mount.scope).toEqual(scope);
  const holder = page.locator('iframe[title^="Mini app · "]');
  await expect(holder).toHaveAttribute("sandbox", "allow-scripts");
  await expect(holder).toHaveAttribute("referrerpolicy", "no-referrer");
  const frame = holder.contentFrame();
  await expect(frame.locator("main")).toContainText(/\S/);
  return { holder, frame, mountId: mount.mountId };
}
export async function proposeNote(frame: FrameLocator, page: Page, note: string) {
  await frame.getByLabel("New follow-up", { exact: true }).fill(note);
  await frame.getByRole("button", { name: "Add note", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Confirm change" });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText(note);
  return dialog;
}
export async function saveNote(frame: FrameLocator, page: Page, note: string) {
  const dialog = await proposeNote(frame, page, note);
  await dialog.getByRole("button", { name: "Save changes", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(frame.getByText(note, { exact: true }).first()).toBeVisible();
}

// Wait for the detail refresh. A transient confirmation on the old audience
// can otherwise disappear as the live mount and its controls are retired.
export async function applyReviewedAccess(dialog: Locator, path: string) {
  const page = dialog.page();
  const [response, refreshed] = await Promise.all([
    page.waitForResponse(
      (r) => r.request().method() === "POST" && new URL(r.url()).pathname === path + "/access",
    ),
    page.waitForResponse((r) => r.request().method() === "GET" && new URL(r.url()).pathname === path),
    dialog.getByRole("button", { name: "Apply access" }).click(),
  ]);
  expect(response.status()).toBe(200);
  expect(refreshed.status()).toBe(200);
  const saved = MiniAppAccessView.parse(await response.json());
  const current = MiniAppDetails.parse(await refreshed.json());
  expect(current.summary.audienceRevision).toBe(saved.audienceRevision);
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Manage access", exact: true })).toBeFocused();
  const message = page.getByText("Access updated", { exact: true });
  await expect(message).toBeVisible();
  const change = page
    .locator("details")
    .filter({ has: page.getByText("Review access change", { exact: true }) });
  await change.locator("summary").click();
  await expect(change).toHaveAttribute("open", "");
  await expect(change.getByRole("heading", { name: "Who can open this app" })).toBeVisible();
  await expect(change.getByRole("heading", { name: "What they can change" })).toBeVisible();
}

export async function reviewPersonAccess(
  page: Page,
  recipient: { name: string; email: string },
  edit = true,
) {
  await page.getByRole("button", { name: "Manage access", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Manage access" });
  await dialog.getByRole("button", { name: "Add access", exact: true }).click();
  await dialog.getByPlaceholder("Search by name").fill(recipient.name);
  await dialog.getByRole("radio", { name: recipient.name + " · " + recipient.email, exact: true }).check();
  for (const control of await dialog.getByRole("checkbox", { name: "Read records" }).all())
    await control.check();
  if (edit)
    for (const control of await dialog.getByRole("checkbox", { name: "Edit records" }).all())
      await control.check();
  await expect(dialog.getByRole("checkbox", { name: "Read records" }).first()).toBeChecked();
  await dialog.getByRole("button", { name: "Review access" }).click();
  await expect(dialog.getByRole("button", { name: "Apply access" })).toBeEnabled();
  return dialog;
}
