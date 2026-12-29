import { mkdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { type APIRequestContext, type ElectronApplication, expect, type Page, test } from "@playwright/test";
import { assertLocalOrigins } from "../../../e2e/support/chmu-fixtures";
import { electronProfiles, webCaseKey } from "../../../e2e/support/chmu-matrix";
import { expectAgentFit, expectAgentFocus, keyboardRoundTrip } from "../../../e2e/support/chmu-responsive";
import { endInterview } from "../../../e2e/support/interview-seed";
import { checkSharedFileWindow } from "./shared-file";
import { installedPath } from "./support/workspace-application";

/** Main-window native calls before adding its scoped folder bridge. */
export const chatWindowKeys = [
  "addProject",
  "chatgptLoopbackAwait",
  "chatgptLoopbackCancel",
  "chatgptLoopbackPrepare",
  "chooseProjectFolder",
  "isDesktop",
  "listProjects",
  "onStatus",
  "openChatWindow",
  "openFileWindow",
  "platform",
  "setBadgeCount",
  "status",
] as const;

export function desktopTargets() {
  const web = process.env.OCW_E2E_BASE_URL ?? "";
  const api = process.env.OCW_E2E_API_URL ?? "";
  const shots = process.env.OCW_E2E_SCREENSHOT_DIR ?? "";
  assertLocalOrigins(web, api);
  if (!isAbsolute(shots) || [web, api].some((url) => new URL(url).port === "6979"))
    throw new Error("Expected private output and isolated desktop test ports");
  return { web, api, shots: join(shots, "A") };
}

/** Run after the ordinary desktop smoke sign-in. The checked renderer action
 * and the application's native window registry open this actual second window. */
export async function checkAgentDesktop(app: ElectronApplication, main: Page, fixture: APIRequestContext) {
  const { web, api, shots } = desktopTargets();
  const url = api + "/api/v1/agents/personal";
  const headers = { origin: web };
  const list = await fixture.get(url, { headers, maxRedirects: 0 });
  expect(list.ok()).toBe(true);
  const existing = (
    (await list.json()) as { bots: { name: string; id: string; dmId: string | null }[] }
  ).bots.find((bot) => bot.name === "Orion" && bot.dmId);
  let agent = existing;
  if (!agent) {
    const res = await fixture.post(url, {
      headers,
      maxRedirects: 0,
      data: {
        name: "Orion",
        instructions: "Summarize project notes.",
        modelProvider: "mock",
        modelId: "mock-1",
      },
    });
    expect(res.ok()).toBe(true);
    const created = (await res.json()) as { agent: { id: string; name: string }; dmId: string };
    agent = { ...created.agent, dmId: created.dmId };
    // A normal agent (35 D-16: the owner cannot skip the interview): the guarded e2e seed ends it.
    expect(await endInterview(agent.id)).toBe("skipped");
  }
  expect(agent.dmId).toBeTruthy();
  const path = `/agent/${agent.id}/c/${agent.dmId}`;
  const windowUrl = "ocw-app://workspace/login";
  await installedPath(main, path);
  const pin = main.getByTestId("agent-pin-right");
  await expect(pin).toHaveAttribute("aria-pressed", "false");
  await pin.click();
  await expect(pin).toHaveAttribute("aria-pressed", "true");
  const primary = await app.browserWindow(main);
  await primary.evaluate((win) => win.setContentSize(1024, 800));
  await installedPath(main, "/agent/usage");
  await expect.poll(() => main.evaluate(() => [innerWidth, innerHeight])).toEqual([1024, 800]);
  // Installed navigation preserves the open panel. The 1024 px collapsed
  // default applies on a new document, with the same route and pin.
  const dock = main.getByTestId("right-dock");
  await expect(dock).toHaveAttribute("data-mode", "overlay");
  await expect(dock.getByTestId("dock-collapse")).toBeVisible();
  await main.reload();
  await expect.poll(() => main.evaluate(() => history.state?.href)).toBe("/agent/usage");
  const expand = main.getByTestId("dock-expand");
  await expand.press("Enter");
  await expect(dock).toHaveAttribute("data-mode", "overlay");
  await expectAgentFocus(dock.getByTestId("dock-collapse"));
  await main.keyboard.press("Escape");
  await expectAgentFocus(expand);
  await expand.click();
  const open = dock.getByTestId("dock-open-window");
  const [child] = await Promise.all([app.waitForEvent("window"), open.click()]);
  try {
    await child.waitForURL(windowUrl);
    expect(
      await child.evaluate(() => ["ocwWorkspace" in window, "ocwDesktop" in window, "ocwQuick" in window]),
    ).toEqual([true, false, false]);
    const win = await app.browserWindow(child);
    expect(await win.evaluate((w) => w.getSize())).toEqual([480, 760]);
    await win.evaluate((w) => w.setContentSize(480, 760));
    await expect.poll(() => child.evaluate(() => [innerWidth, innerHeight])).toEqual([480, 760]);
    // Electron pages have no Playwright viewport by default. Match the
    // independently verified content area for the common hit target checks.
    await child.setViewportSize({ width: 480, height: 760 });
    const root = child.getByTestId("agent-window");
    await expect(root.getByTestId("composer")).toBeVisible();
    await expect(child.getByTestId("app-shell")).toHaveCount(0);
    await expectAgentFit(child, root);
    const more = root.getByTestId("agent-chat-menu-button");
    await more.press("Enter");
    await expect(child.getByTestId("agent-chat-rename")).toBeVisible();
    await child.keyboard.press("Escape");
    await expectAgentFocus(more);
    await keyboardRoundTrip(child, more);
    await open.click();
    await expect.poll(() => app.windows().filter((p) => p !== main && p.url() === windowUrl).length).toBe(1);
    mkdirSync(shots, { recursive: true, mode: 0o700 });
    await child.screenshot({ path: join(shots, "electron-completed.png"), animations: "disabled" });
  } finally {
    await child.close();
  }
  await expect(main.getByTestId("app-shell")).toBeVisible();
  await dock.getByRole("button", { name: "Close pinned chat", exact: true }).click();
  await expect(dock).toHaveCount(0);
  await checkSharedFileWindow(app, main);
  for (const profile of electronProfiles) {
    test.info().annotations.push({
      type: "chmu-case",
      description: webCaseKey(profile),
    });
  }
}
