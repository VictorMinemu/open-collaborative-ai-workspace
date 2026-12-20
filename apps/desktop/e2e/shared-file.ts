import { type ElectronApplication, expect, type Locator, type Page } from "@playwright/test";
import { assertLocalOrigins } from "../../../e2e/support/chmu-fixtures";
import { expectAgentFocus } from "../../../e2e/support/chmu-responsive";
import { checkDesktopExport } from "./personal-export";
import { installedPath } from "./support/workspace-application";

async function expectReadOnly(view: Locator, name: string, text: string) {
  await expect(view.getByTestId("file-viewer-name")).toHaveText(name);
  await expect(view).toContainText(text);
  await expect(view.getByTestId("file-mode-history")).toHaveCount(0);
  await expect(view.getByTestId("file-mode-edit")).toHaveCount(0);
}

async function menuAction(page: Page, view: Locator, action: string) {
  await view.getByTestId("file-viewer-menu").press("Enter");
  const item = page.getByTestId("shared-file-actions").getByText(action, { exact: true });
  await expect(item).toBeVisible();
  await item.press("Enter");
}

async function expectAccessLost(scope: Locator, name: string, content: string) {
  await expect(scope).toContainText("This file is unavailable.", { timeout: 15_000 });
  await expect(scope.getByTestId("file-viewer")).toHaveCount(0);
  await expect(scope).not.toContainText(name);
  await expect(scope).not.toContainText(content);
  const back = scope.getByRole("link", { name: "Back to Files", exact: true });
  await expect(back).toHaveAttribute("href", "/agent/files/shared");
  await expectAgentFocus(back);
}

/** Check both renderers before and after a real owner revocation. This runs only
 * in the protected local desktop smoke, after its last allowed screenshot. */
export async function checkSharedFileWindow(app: ElectronApplication, main: Page) {
  const web = process.env.OCW_E2E_BASE_URL ?? "";
  const api = process.env.OCW_E2E_API_URL ?? "";
  assertLocalOrigins(web, api);
  if (process.env.OCW_CHMU_EVIDENCE !== "1" || main.url() !== "ocw-app://workspace/login")
    throw new Error("Expected an isolated desktop session");
  const [{ apiAs, ensureMember, SAM, userIdOf }, { provideSharedNote }, { ADMIN }] = await Promise.all([
    import("../../../e2e/support/actors"),
    import("../../../e2e/support/delg-sharing"),
    import("../../../e2e/tests/env"),
  ]);
  const reader = await apiAs(ADMIN);
  try {
    const readerId = await userIdOf(reader);
    const ownerId = await ensureMember(reader, SAM, "developer");
    expect(ownerId).not.toBe(readerId);
    const owner = await apiAs(SAM);
    try {
      const content = "Review the weekly figures.";
      const note = await provideSharedNote(owner, reader, readerId, content, "viewer");
      const { itemId, generation, version } = note.sharedRef;
      const path = `/agent/files/shared/${itemId}/${generation}/${version}`;
      await installedPath(main, path);
      const full = main.getByTestId("agent-page").getByTestId("file-viewer");
      await expectReadOnly(full, note.file.name, content);
      await menuAction(main, full, "Open in panel");
      await expect.poll(() => main.evaluate(() => history.state?.href)).toBe("/agent/files/shared");
      const dock = main.getByTestId("right-dock");
      const pinned = dock.getByTestId("file-viewer");
      await expectReadOnly(pinned, note.file.name, content);
      const [child] = await Promise.all([
        app.waitForEvent("window", { timeout: 15_000 }),
        menuAction(main, pinned, "Open in window"),
      ]);
      try {
        await child.waitForURL("ocw-app://workspace/login");
        expect(
          await child.evaluate(() => [
            "ocwWorkspace" in window,
            "ocwDesktop" in window,
            "ocwQuick" in window,
          ]),
        ).toEqual([true, false, false]);
        await expect(child.getByTestId("app-shell")).toHaveCount(0);
        const detached = child.getByRole("main", { name: "Shared file" });
        await expectReadOnly(detached.getByTestId("file-viewer"), note.file.name, content);
        await note.revoke();
        await expectAccessLost(detached, note.file.name, content);
        await (await app.browserWindow(main)).evaluate((w) => w.focus());
        await expectAccessLost(dock, note.file.name, content);
        await expect(main.getByTestId("agent-page")).not.toContainText(note.file.name);
        const res = await reader.get(`/api/v1/files/shared/${itemId}/download`, {
          params: { generation, version },
          maxRedirects: 0,
        });
        expect(res.status()).toBe(404);
      } finally {
        await child.close();
      }
      // The overlay keeps the rest of the shell inert, even after a
      // withdrawal. Leave it through its own accessible control.
      await expect(dock).toHaveAttribute("data-mode", "overlay");
      await dock.getByRole("button", { name: "Close pinned file", exact: true }).click();
      await expect(dock).toHaveCount(0);
    } finally {
      await owner.dispose();
    }
    await checkDesktopExport(app, main, reader);
  } finally {
    await reader.dispose();
  }
}
