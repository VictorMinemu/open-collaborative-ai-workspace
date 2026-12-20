import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { expect, type Page } from "@playwright/test";
import { BASE_URL } from "../../../../e2e/support/actors";
import { captureFolder } from "../../../../e2e/support/folder-capture";
import { newSessionDialog, openSurface } from "../../../../e2e/support/new-session";
import type { folderServer } from "./folder-service";
import { dialogState, localStatus, routePicker } from "./local-folders";

type Fixture = Awaited<ReturnType<typeof folderServer>>;
const sourceRegion = 'section[aria-label="Local folders on Synthetic workstation"]';
const settle = { timeout: 60000, intervals: [200, 500, 1000] };
const byTest = (key: string) => '[data-testid="' + key + '"]';
async function details(page: Page) {
  await page.goto(BASE_URL + "/settings/devices");
  const panel = page.locator(sourceRegion);
  await panel.getByRole("button", { name: "Local folders", exact: true }).click();
  const summary = panel.locator("summary").filter({ hasText: "Release notes" });
  await expect(summary).toBeVisible();
  await summary.press("Enter");
  await expect(panel.getByRole("button", { name: "Edit access" })).toBeVisible();
  return { panel, summary };
}
async function grantReview(f: Fixture, width: number) {
  const page = f.main();
  const { panel } = await details(page);
  const trigger = panel.getByRole("button", { name: "Edit access" });
  await trigger.press("Enter");
  const edit = page.getByRole("dialog", { name: "Edit access" });
  const write = edit.getByRole("checkbox", { name: "Write", exact: true });
  await expect(write).toBeChecked();
  await write.press("Space");
  await expect(write).not.toBeChecked();
  const review = edit.getByRole("button", { name: "Review access" });
  await expect(review).toBeEnabled();
  await captureFolder(
    page,
    "grant-review",
    width,
    '[role="dialog"]',
    review,
    edit.getByRole("heading").first(),
  );
  await page.keyboard.press("Escape");
  await expect(edit).toHaveCount(0);
  await expect(trigger).toBeFocused();
  // A whole-network partition also blocks main's account check. Keep only
  // that check available here. The offline removal test cuts both paths.
  f.desktop.link.disconnectRuntime(f.originDeviceId);
  try {
    await expect.poll(async () => (await localStatus(page))?.connected, settle).toBe(false);
    await expect
      .poll(
        async () => (await (await f.users.owner.api.get("/api/v1/local-folders")).json()).folders[0].online,
        settle,
      )
      .toBe(false);
    const offline = await details(page);
    await expect(offline.summary.getByRole("status")).toContainText("Offline");
    const revoke = offline.panel.getByRole("button", { name: "Revoke access" });
    await revoke.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Revoke access" });
    await expect(dialog.getByRole("button", { name: "Revoke access" })).toBeEnabled();
    await captureFolder(
      page,
      "offline-revoke",
      width,
      '[role="dialog"]',
      dialog.getByRole("button", { name: "Cancel" }),
      dialog.getByRole("heading").first(),
      dialog.getByRole("button", { name: "Revoke access" }),
    );
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(revoke).toBeFocused();
  } finally {
    f.desktop.link.reconnect();
  }
  await expect.poll(async () => (await localStatus(page))?.connected, settle).toBe(true);
  await expect.poll(async () => !!(await f.destination()), settle).toBe(true);
}
async function transferReview(f: Fixture, width: number, kind: "archive" | "git") {
  const page = f.main();
  await page.goto(BASE_URL + "/work-zone");
  // A private source is never a project. The page header offers New session
  // only after a project exists. The sidebar action is always available.
  const newSession = page.getByTestId("sidebar-new-session").filter({ visible: true });
  if (width === 390 && !(await newSession.isVisible())) await page.getByTestId("mobile-nav-trigger").click();
  await newSession.click();
  const dialog = newSessionDialog(page);
  await expect(dialog).toBeVisible();
  const empty = dialog.getByTestId("empty-snapshot");
  const chip = dialog.getByTestId("chip-folder");
  await expect(empty.or(chip).first()).toBeVisible({ timeout: 15000 });
  if (await empty.isVisible()) await empty.click();
  else {
    await openSurface(page, "folder");
    await page.getByTestId("folder-snapshot").click();
  }
  const draft = page.getByTestId("folder-snapshot-dialog");
  const pick = async (name: string, choice?: string) => {
    await draft.getByRole("combobox", { name, exact: true }).click();
    await page.getByRole("option", { name: choice }).first().click();
  };
  await pick("Local folder", "Release notes");
  await pick("Server", f.linux.name);
  await pick("Runtime", "Codex");
  await pick("Model", f.selection().model);
  await draft.getByRole("radio", { name: kind === "git" ? "Git revision" : "Folder archive" }).check();
  await draft.getByRole("button", { name: "Review transfer" }).press("Enter");
  const preview = draft.getByTestId("folder-transfer-preview");
  await expect(preview).toBeVisible(settle);
  await expect(preview).toContainText("3 files");
  await expect(preview).toContainText(f.linux.name);
  const review = draft.getByRole("region", { name: "Snapshot details" });
  await expect(review).toBeFocused();
  await expect(review).toHaveAttribute("tabindex", "0");
  if (await review.evaluate((el) => el.scrollHeight > el.clientHeight)) {
    await review.press("PageDown");
    await expect.poll(() => review.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    await review.press("Home");
    await expect.poll(() => review.evaluate((el) => el.scrollTop)).toBe(0);
    await expect(review).toBeFocused();
  }
  const send = draft.getByRole("button", { name: "Send and start" });
  await expect(send).toBeEnabled();
  await captureFolder(
    page,
    kind === "git" ? "git-preview" : "archive-preview",
    width,
    byTest("folder-snapshot-dialog"),
    send,
    preview.getByText("Release notes", { exact: true }),
  );
  await page.keyboard.press("Escape");
  await expect(draft).toHaveCount(0);
  expect((await dialogState(f.app())).confirmed).toBe(1);
}
async function returnReview(f: Fixture, width: number) {
  const page = f.main();
  const active = await f.executing(await f.start());
  await f.turn(active);
  const path = join(f.source, "note.txt");
  const saved = "Unsynchronized local editor change.\n";
  expect(readFileSync(path, "utf8")).toBe(f.original);
  writeFileSync(path, saved);
  const result = await f.returnResult(active);
  expect(result.disposition).toBe("pending");
  const { panel } = await details(page);
  const openReview = panel.getByRole("button", { name: "Review changes" });
  await expect(openReview).toBeVisible(settle);
  await openReview.press("Enter");
  const review = page.getByTestId("folder-change-review");
  const files = review.getByRole("list", { name: "Returned files" });
  const conflict = files.getByRole("button", { name: /Conflict.*note\.txt/ });
  await expect(conflict).toBeVisible(settle);
  await conflict.click();
  const explanation = review.getByText("Your saved version changed after this work started.");
  const wrap = review.getByRole("button", { name: "Wrap lines" });
  await expect(wrap).toBeVisible();
  if (width === 390) {
    const base = review.getByRole("tab", { name: "Base", exact: true });
    await base.press("ArrowRight");
    await expect(review.getByRole("tab", { name: "Saved locally" })).toBeFocused();
  }
  await expect(review.getByLabel("Saved locally text")).toContainText(saved.trim());
  await expect(review.getByRole("button", { name: "Apply selected" })).toBeDisabled();
  await captureFolder(page, "review-conflict", width, byTest("folder-change-review"), wrap, explanation);
  const editor = await open(join(f.source, "move.txt"), "r+");
  try {
    await files.getByRole("button", { name: /Renamed.*move\.txt/ }).click();
    const rename = review.getByRole("button", { name: "Rename and remove old name" });
    await expect(rename).toBeEnabled();
    await expect(rename).toHaveAttribute("aria-pressed", "false");
    await rename.press("Enter");
    await expect(review.getByText("1 selected · 1 removed · 3 unresolved")).toBeVisible();
    const apply = review.getByRole("button", { name: "Apply selected" });
    await expect(apply).toBeInViewport({ ratio: 0.9 });
    await routePicker(f.app(), f.source, "choose", "apply");
    await apply.press("Enter");
    const outcome = review.getByTestId("folder-apply-status");
    const count = outcome.getByRole("status");
    await expect(count).toHaveText("1 completed · 3 unresolved", settle);
    const confirmation = await dialogState(f.app());
    expect(confirmation).toMatchObject({ confirmed: 1, valid: true });
    expect(existsSync(join(f.source, "move.txt"))).toBe(false);
    expect(readFileSync(join(f.source, "moved.txt"), "utf8")).toBe("Keep these bytes when renaming.\n");
    expect(existsSync(join(f.source, "created.txt"))).toBe(false);
    expect(readFileSync(path, "utf8")).toBe(saved);
    await f.record("Native rename confirmation and partial result", {
      confirmation,
      moved: true,
      preservedLocal: true,
      remaining: 3,
    });
    await captureFolder(
      page,
      "apply-partial",
      width,
      byTest("folder-change-review"),
      outcome.getByRole("button", { name: "Retry remaining" }),
      count,
    );
    const late = "Saved by a running editor after the rename.\n";
    await editor.truncate(0);
    await editor.write(late, 0, "utf8");
    await editor.sync();
    await outcome.getByRole("button", { name: "View recovery copies" }).press("Enter");
    const recovery = page.getByTestId("folder-recovery");
    await expect(recovery.getByText(/Late editor save/)).toBeVisible();
    await recovery.getByRole("button", { name: "Save a copy" }).first().press("Enter");
    const field = recovery.getByRole("textbox");
    await field.fill("editor-copy.txt");
    const action = recovery.getByRole("button", { name: "Review copy" });
    await expect(action).toBeEnabled();
    await captureFolder(
      page,
      "recovery-copy",
      width,
      byTest("folder-recovery"),
      action,
      recovery.getByRole("heading").first(),
    );
    await routePicker(f.app(), f.source, "choose", "copy");
    await action.press("Enter");
    await expect(recovery.getByText("Saved a copy as editor-copy.txt.")).toBeVisible();
    expect(readFileSync(join(f.source, "editor-copy.txt"), "utf8")).toBe(late);
    expect(await dialogState(f.app())).toMatchObject({ confirmed: 1, valid: true });
    await f.record("Native recovery confirmation", { confirmed: true, preservedLateSave: true });
    await page.keyboard.press("Escape");
    await expect(recovery).toHaveCount(0);
    await expect(review).toBeVisible();
    await f.proveRetirement();
  } finally {
    await editor.close();
  }
}
export async function captureNativeFolders(f: Fixture, width: 390 | 1440, kind: "archive" | "git") {
  await f.main().setViewportSize({ width, height: width === 390 ? 844 : 900 });
  if (kind === "archive") await grantReview(f, width);
  await transferReview(f, width, kind);
  if (kind === "archive") await returnReview(f, width);
}
