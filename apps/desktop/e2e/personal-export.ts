import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, rmdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { type APIRequestContext, type ElectronApplication, expect, type Page } from "@playwright/test";
import { assertLocalOrigins } from "../../../e2e/support/chmu-fixtures";
import { PersonalExportCurrent } from "../../../packages/contracts/src/personal-export";
import { installedPath } from "./support/workspace-application";

/** Only the disposable, signed-in main window may choose a save destination.
 * Keep the form data in main. Inspect the actual bytes on disk. */
export async function checkDesktopExport(app: ElectronApplication, main: Page, owner: APIRequestContext) {
  const web = process.env.OCW_E2E_BASE_URL ?? "";
  const api = process.env.OCW_E2E_API_URL ?? "";
  assertLocalOrigins(web, api);
  const profile = "ocw-app://workspace/login";
  const root = await app.evaluate(({ app }) => app.getPath("userData"));
  if (
    process.env.OCW_CHMU_EVIDENCE !== "1" ||
    main.url() !== profile ||
    !/^\/(?:private\/)?tmp\/ocwe-[a-zA-Z0-9]{6}$/u.test(root)
  ) {
    throw new Error("Expected the protected Electron profile");
  }
  const { authoredNote } = await import("../../../e2e/support/delg-sharing");
  await authoredNote(owner, "Meeting agenda for the synthetic export.");
  await installedPath(main, "/settings/profile");
  const open = main.getByRole("button", { name: "Download my data", exact: true });
  await expect(open).toBeVisible();
  await open.click();
  const panel = main.locator('section[aria-labelledby="personal-export-heading"]');
  for (const label of ["Personal memory", "My tasks", "My skills"]) {
    const button = panel.getByRole("button", { name: new RegExp(`^${label}`) });
    await expect(button).toHaveAttribute("aria-pressed", "true");
    await button.click();
    await expect(button).toHaveAttribute("aria-pressed", "false");
  }
  await expect(panel.getByRole("button", { name: /^My files/u })).toHaveAttribute("aria-pressed", "true");
  await panel.getByRole("button", { name: "Prepare ZIP", exact: true }).click();
  await expect(panel.getByRole("heading", { name: "Ready to download", exact: true })).toBeVisible({
    timeout: 45_000,
  });
  const path = "/api/v1/me/exports";
  const res = await owner.get(path);
  expect(res.status()).toBe(200);
  const { latest } = PersonalExportCurrent.parse(await res.json());
  if (latest?.status !== "ready" || latest.bytes > 2 * 1024 * 1024) {
    throw new Error("Expected a small prepared test archive");
  }
  expect(latest.categories).toEqual(["files"]);
  const dir = await mkdtemp(join(root, "export-"));
  const destination = join(dir, "archive.zip");
  const window = await app.browserWindow(main);
  const id = await window.evaluate((win) => win.id);
  // Supply a path only for the actual installed window's native dialog.
  // The app still requests and consumes the single-use receipt, verifies the
  // bytes and publishes the file. No form value is observed by this fixture.
  const observer = await app.evaluateHandle(
    ({ BrowserWindow, dialog }, expected) => {
      const win = BrowserWindow.fromId(expected.id);
      if (!win || win.webContents.getURL() !== expected.profile) throw new Error("Unexpected window");
      const original = dialog.showSaveDialog;
      const audit = { attempts: 0, authorized: false, browserDownloads: 0 };
      const block = (event: Electron.Event) => {
        audit.browserDownloads++;
        event.preventDefault();
      };
      const session = win.webContents.session;
      session.on("will-download", block);
      dialog.showSaveDialog = async (
        parent: Electron.BaseWindow | Electron.SaveDialogOptions,
        options?: Electron.SaveDialogOptions,
      ) => {
        audit.attempts++;
        audit.authorized =
          audit.attempts === 1 &&
          parent === win &&
          win.webContents.getURL() === expected.profile &&
          options?.defaultPath === "personal-data.zip" &&
          options.title === "Save a workspace file";
        return { canceled: !audit.authorized, filePath: audit.authorized ? expected.destination : "" };
      };
      return {
        audit,
        stop: () => {
          dialog.showSaveDialog = original;
          session.off("will-download", block);
        },
      };
    },
    { id, profile, destination },
  );
  try {
    await panel.getByRole("button", { name: "Download ZIP", exact: true }).click();
    await expect(panel.getByText("ZIP saved", { exact: true })).toBeVisible({ timeout: 20_000 });
    expect(await observer.evaluate(({ audit }) => audit)).toEqual({
      attempts: 1,
      authorized: true,
      browserDownloads: 0,
    });
    await expect(main).toHaveURL(profile);
    expect(await main.evaluate(() => history.state?.href)).toBe("/settings/profile");
    await expect(main.locator('input[name="receipt"]')).toHaveCount(0);
    expect((await stat(destination)).size).toBe(latest.bytes);
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(destination)) hash.update(chunk);
    expect(hash.digest("hex") === latest.sha256).toBe(true);
  } finally {
    await observer.evaluate(({ stop }) => stop());
    await observer.dispose();
    await window.dispose();
    if (await stat(destination).catch(() => null)) await unlink(destination);
    await rmdir(dir);
  }
}
