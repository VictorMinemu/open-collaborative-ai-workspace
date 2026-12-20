import { expect, test } from "@playwright/test";
import { workspaceApplication } from "./support/workspace-application";

test("installed sign-in uses the private local workspace while the web host is unavailable", async () => {
  const { application, page } = await workspaceApplication();
  try {
    const login = "ocw-app://workspace/login";
    await expect(page).toHaveURL(login);
    const remote: string[] = [];
    page.on("request", (request) => {
      if (request.isNavigationRequest() && request.url() !== login) remote.push(request.resourceType());
    });
    // firstWindow() and getURL() can both succeed before the initial
    // loadURL() resolves. A reload at that point aborts the launch itself.
    await page.waitForLoadState("load");
    await expect
      .poll(() =>
        application.evaluate(({ BrowserWindow }, expected) => {
          const windows = BrowserWindow.getAllWindows();
          const win = windows[0];
          return (
            windows.length === 1 &&
            !!win &&
            win.isVisible() &&
            !win.webContents.isLoadingMainFrame() &&
            win.webContents.getURL() === expected
          );
        }, login),
      )
      .toBe(true);
    await expect(page.getByTestId("server-unreachable")).toBeVisible();

    // The real renderer needs only synthetic API status. No web document, stylesheet or script is served by a fixture.
    let status = 0;
    let delivered = 0;
    await page.route("ocw-app://workspace/api/**", async (route) => {
      if (route.request().method() !== "GET") return route.abort();
      const path = new URL(route.request().url()).pathname;
      if (path === "/api/v1/setup/status") {
        status++;
        await route.fulfill({ json: { setupComplete: true } });
        delivered++;
        return;
      }
      if (path === "/api/v1/auth/capabilities") return route.fulfill({ json: { passwordResetEmail: false } });
      return route.fulfill({ status: 401, json: { error: "unauthorized" } });
    });
    const before = status;
    await page.reload();
    await expect(page).toHaveURL(login);
    const form = page.getByTestId("login-form");
    await expect(form).toBeVisible();
    expect(status).toBeGreaterThan(0);
    expect(status).toBeGreaterThan(before);
    await expect.poll(() => delivered).toBeGreaterThan(before);
    await expect(form.getByLabel("Email", { exact: true })).toBeVisible();
    await expect(form.getByLabel("Password", { exact: true })).toBeVisible();
    const submit = form.getByRole("button", { name: "Sign in", exact: true });
    await expect(submit).toBeVisible();
    expect(
      await submit.evaluate((e) => Number.parseFloat(getComputedStyle(e).height)),
    ).toBeGreaterThanOrEqual(32);
    const current = await application.evaluate(async ({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]!;
      const result = await window.webContents.session.fetch(window.webContents.getURL());
      const policy = result.headers.get("content-security-policy");
      return result.ok && !!policy?.split("; ").includes("script-src 'self'");
    });
    expect(current).toBe(true);
    const observed = await page.evaluate(async () => {
      const denied = [];
      for (const path of [
        "/unknown.js",
        "/assets/%2fwrong.js",
        "/assets/%5cwrong.js",
        "/login?extra=1",
        "/assets.json",
        "/index.html",
      ]) {
        try {
          denied.push((await fetch(path)).status === 404);
        } catch {
          denied.push(false);
        }
      }
      const resources = performance.getEntriesByType("resource").map((entry) => entry.name);
      const modules = Array.from(document.scripts).filter((script) => script.hasAttribute("src"));
      return {
        isolated: !("require" in window) && !("ocwDesktop" in window) && !("process" in window),
        // Chromium can omit a custom-scheme module from Resource Timing. The
        // script element and the rendered React form prove the local entry ran.
        scripts:
          modules.length === 1 &&
          modules.every(
            (script) =>
              script.type === "module" &&
              /^ocw-app:\/\/workspace\/assets\/[a-zA-Z0-9_-]+\.js$/.test(script.src),
          ),
        css: Array.from(document.styleSheets).some((sheet) =>
          sheet.href?.startsWith("ocw-app://workspace/assets/"),
        ),
        local: resources.every((r) => r.startsWith("ocw-app://workspace/")),
        denied: denied.every(Boolean),
        opener: window.open("https://workspace.invalid/") === null,
      };
    });
    expect(observed).toEqual({
      isolated: true,
      scripts: true,
      css: true,
      local: true,
      denied: true,
      opener: true,
    });
    expect(remote).toEqual([]);
    for (const url of [
      "https://workspace.invalid/",
      "ocw-app://foreign/login",
      "ocw-app://workspace/unknown",
      "ocw-app://workspace/assets%2flogin",
    ]) {
      // A link in the document must leave the signed-out view in place.
      // A cancelled frame navigation can leave the automation driver's locator
      // waiting for a commit. Observe the cancellation on the actual contents.
      const blocked = await application.evaluate(async ({ BrowserWindow }, destination) => {
        const contents = BrowserWindow.getAllWindows()[0]!.webContents;
        const refusal = new Promise<boolean>((resolve) => {
          contents.once("will-frame-navigate", (event) =>
            resolve(event.isMainFrame && event.url === destination && event.defaultPrevented),
          );
        });
        await contents.executeJavaScript(`{
          const link = document.createElement("a");
          link.href = ${JSON.stringify(destination)};
          document.body.append(link);
          link.click();
          link.remove();
        }`);
        return {
          refused: await refusal,
          url: contents.getURL(),
          visible: await contents.executeJavaScript(
            "!!document.querySelector('[data-testid=\"login-form\"]')?.getBoundingClientRect().height",
          ),
        };
      }, url);
      expect(blocked).toEqual({ refused: true, url: login, visible: true });
      // An explicit main-process load bypasses will-navigate. The private
      // session must independently refuse it before any target can commit.
      const result = await application.evaluate(async ({ BrowserWindow }, url) => {
        const main = BrowserWindow.getAllWindows()[0]!;
        try {
          await main.loadURL(url);
          return false;
        } catch {
          return true;
        }
      }, url);
      expect(result).toBe(true);
      await expect(page).toHaveURL("chrome-error://chromewebdata/");
      expect(await page.evaluate(() => !("ocwDesktop" in window) && !("require" in window))).toBe(true);
      await application.evaluate(async ({ BrowserWindow }, local) => {
        await BrowserWindow.getAllWindows()[0]!.loadURL(local);
      }, login);
      await expect(page).toHaveURL(login);
      await expect(form).toBeVisible();
    }
    expect(application.windows()).toHaveLength(1);
  } finally {
    await application.close();
  }
});
