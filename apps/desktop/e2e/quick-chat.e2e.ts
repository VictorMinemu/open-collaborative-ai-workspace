import { createHash } from "node:crypto";
import { expect, test } from "@playwright/test";
import { packagedViewer } from "./support/mini-app";
import {
  expectWindowFocus,
  installedSignOut,
  packageMode,
  packageResources,
  runtimeCommand,
} from "./support/workspace-application";

type QuickBridge = {
  hide(): Promise<void>;
  openInApp(id: string): Promise<void>;
  setSize(size: string): Promise<void>;
};
type TestWindow = Window & {
  ocwQuick: QuickBridge;
  ocwDesktop?: unknown;
  require?: unknown;
  process?: unknown;
};

const timeout = { timeout: 20000 };
const partition = (origin: string) => "ocw-workspace-" + createHash("sha256").update(origin).digest("hex");

test("Quick chat follows the installed member through focus, sign-out and a workspace change", async () => {
  test.setTimeout(240000);
  expect(packageMode()).toBe("ordinary");
  await packagedViewer(async ({ application, main, seed, server, api, checks, signIn, offline }) => {
    checks[0] = 7;
    // The tray and Runtime menu are populated by the same runtimeItems function.
    // Exercise the native callback without intercepting Tray or registering a system shortcut.
    const command = (click = false) => runtimeCommand(application, "Quick chat", click);
    await expect.poll(() => command()).toBe(true);
    expect(
      await application.evaluate(({ Menu }) => {
        const items = Menu.getApplicationMenu()?.items.find((item) => item.label === "Runtime")?.submenu
          ?.items;
        const choices = items?.find((i) => i.label === "Quick chat shortcut")?.submenu?.items;
        return (
          !!choices?.find((i) => i.label === "Off" && i.checked) &&
          !items?.find((i) => i.label === "Quick chat")?.accelerator
        );
      }),
    ).toBe(true);
    expect(await main.evaluate(() => "ocwQuick" in window)).toBe(false);
    const launch = async () => {
      const opened = application.waitForEvent("window");
      expect(await command(true)).toBe(true);
      const page = await opened;
      await expect(page.getByTestId("quick-chat")).toBeVisible(timeout);
      await packageResources(page);
      return page;
    };
    checks[0] = 8;
    const popup = await launch();
    const win = await application.browserWindow(popup);
    expect(
      await win.evaluate((w) => ({
        size: w.getSize(),
        resizable: w.isResizable(),
        onTop: w.isAlwaysOnTop(),
      })),
    ).toEqual({ size: [640, 168], resizable: false, onTop: true });
    await expectWindowFocus(application, checks, () => win.evaluate((w) => w.isFocused()));
    expect(
      await application.evaluate(({ BrowserWindow, session }, id) => {
        const all = BrowserWindow.getAllWindows().map((w) => w.webContents.session);
        return (
          all.length === 2 &&
          all.includes(session.fromPartition(id, { cache: false })) &&
          new Set(all).size === 2 &&
          all.every((s) => s !== session.defaultSession && !s.isPersistent())
        );
      }, partition(server)),
    ).toBe(true);
    expect(
      await popup.evaluate(() => {
        const w = window as unknown as TestWindow;
        return {
          keys: Object.keys(w.ocwQuick).sort(),
          desktop: typeof w.ocwDesktop,
          require: typeof w.require,
          process: typeof w.process,
        };
      }),
    ).toEqual({
      keys: ["hide", "openInApp", "setSize"],
      desktop: "undefined",
      require: "undefined",
      process: "undefined",
    });
    checks[0] = 9;
    expect(
      await popup.evaluate(async () => {
        const bridge = (window as unknown as TestWindow).ocwQuick;
        return (await Promise.allSettled([bridge.openInApp("/agent"), bridge.setSize("full")])).map(
          (r) => r.status,
        );
      }),
    ).toEqual(["rejected", "rejected"]);
    await popup.evaluate(() => (window as unknown as TestWindow).ocwQuick.setSize("expanded"));
    await expect.poll(() => win.evaluate((w) => w.getSize())).toEqual([640, 520]);
    await popup.keyboard.press("Escape");
    await expect.poll(() => win.evaluate((w) => w.isVisible())).toBe(false);
    expect(await command(true)).toBe(true);
    await expectWindowFocus(application, checks, () => win.evaluate((w) => w.isFocused() && w.isVisible()));
    expect(application.windows()).toHaveLength(2);
    checks[0] = 10;
    await popup.evaluate((id) => (window as unknown as TestWindow).ocwQuick.openInApp(id), seed.dmId);
    await expect.poll(() => main.evaluate(() => history.state?.href)).toBe(`/agent/c/${seed.dmId}`);
    await expect.poll(() => win.evaluate((w) => w.isVisible())).toBe(false);
    const primary = await application.browserWindow(main);
    await expectWindowFocus(application, checks, () => primary.evaluate((w) => w.isFocused()));
    checks[0] = 11;
    // A synthetic decoy in the disposable default session cannot keep a private window alive.
    await application.evaluate(
      ({ session }, url) =>
        session.defaultSession.cookies.set({
          url,
          name: "ocw.session_token",
          value: "local-session-fixture",
          httpOnly: true,
        }),
      api,
    );
    await installedSignOut(main);
    await expect.poll(() => popup.isClosed()).toBe(true);
    expect(await command(true)).toBe(false);
    expect(application.windows()).toHaveLength(1);
    expect(
      await application.evaluate(
        async ({ session }, url) =>
          (await session.defaultSession.cookies.get({ url, name: "ocw.session_token" })).length,
        api,
      ),
    ).toBe(1);
    checks[0] = 12;
    await signIn();
    await expect.poll(() => command()).toBe(true);
    const second = await launch();
    // A refused switch leaves the current member and window intact.
    const pair = "Pair this computer…";
    await expect.poll(() => runtimeCommand(application, pair), timeout).toBe(true);
    const next = application.waitForEvent("window");
    expect(await runtimeCommand(application, pair, true)).toBe(true);
    const setup = await next;
    await expect(setup.locator("#web-url")).toHaveValue(server);
    const replacement = server.replace("127.0.0.1", "localhost");
    await setup.fill("#web-url", replacement);
    if (!(await setup.locator("#api-url").isVisible())) await setup.locator("summary").first().click();
    await setup.fill("#api-url", api);
    checks[0] = 13;
    offline(true);
    await setup.click("#server-submit");
    await expect(setup.locator("#server-error")).toContainText("API at", timeout);
    expect(main.isClosed() || second.isClosed()).toBe(false);
    offline(false);
    checks[0] = 14;
    await setup.click("#server-submit");
    await setup.click("#pair-skip");
    await expect.poll(() => main.isClosed() && second.isClosed()).toBe(true);
    expect(await command(true)).toBe(false);
    // The new window starts with no API connection and no access to the old member.
    checks[0] = 15;
    offline(true);
    const opening = application.waitForEvent("window");
    await setup.click("#open-workspace");
    const fresh = await opening;
    await expect(fresh.getByTestId("server-unreachable")).toBeVisible(timeout);
    await expect(fresh.getByTestId("installed-session")).toHaveCount(0);
    await packageResources(fresh);
    expect(await command(true)).toBe(false);
    expect(
      await application.evaluate(
        ({ BrowserWindow, session }, ids) => {
          const all = BrowserWindow.getAllWindows();
          const selected = session.fromPartition(ids.current, { cache: false });
          return (
            all.length === 1 &&
            all[0]?.webContents.session === selected &&
            selected !== session.fromPartition(ids.previous, { cache: false }) &&
            selected !== session.defaultSession &&
            !selected.isPersistent()
          );
        },
        { current: partition(replacement), previous: partition(server) },
      ),
    ).toBe(true);
    checks[0] = 16;
    offline(false);
    await fresh.getByRole("button", { name: "Try again", exact: true }).click();
    await expect(fresh.getByTestId("login-form")).toBeVisible(timeout);
    expect(await command(true)).toBe(false);
    await application.evaluate(
      ({ session }, url) => session.defaultSession.cookies.remove(url, "ocw.session_token"),
      api,
    );
    checks[0] = 17;
    // Window close keeps the tray application alive. Its Open workspace action can re-open only sign-in.
    await fresh.close();
    await expect.poll(() => application.windows().length).toBe(0);
    expect(await command(true)).toBe(false);
    const reopening = application.waitForEvent("window");
    expect(await runtimeCommand(application, "Open workspace", true)).toBe(true);
    const reopened = await reopening;
    await expect(reopened.getByTestId("login-form")).toBeVisible(timeout);
    await packageResources(reopened);
    expect(await command(true)).toBe(false);
    checks[0] = 18;
  });
});
