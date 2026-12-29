// The pairing code can be selected, copied and opened in the browser. The real application runs with an isolated
// profile against a local fake API. The clipboard and the browser are replaced, so the machine's own are never touched.
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type ElectronApplication, _electron as electron, expect, test } from "@playwright/test";

const CODE = "ABCD-EFGH";
const WEB = "http://127.0.0.1:3999";
const appDir = join(dirname(fileURLToPath(import.meta.url)), "..");

test("a pairing code stays selected, copies as shown and opens the review in the browser", async () => {
  const api = createServer((req, res) => {
    req.resume();
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.url === "/health") return reply(200, { status: "ok" });
    if (req.url === "/api/v1/devices/pairings")
      return reply(201, {
        device_code: randomBytes(32).toString("base64url"),
        user_code: CODE,
        verification_uri: `${WEB}/settings/devices?add=server`,
        verification_uri_complete: `${WEB}/settings/devices?pair=${CODE}`,
        interval: 5,
        expires_in: 600,
      });
    return reply(400, { error: "authorization_pending" });
  });
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ocwp-")));
  const userData = join(root, "profile");
  mkdirSync(userData, { mode: 0o700 });
  writeFileSync(
    join(userData, "update-check.json"),
    JSON.stringify({ checkedAt: new Date().toISOString(), version: null, url: null }),
    { mode: 0o600 },
  );
  writeFileSync(join(userData, "desktop.json"), JSON.stringify({ version: 1, quickChatShortcut: "off" }), {
    mode: 0o600,
  });
  // A copy without the local runtime beside it: this test needs only the window, and leaves no daemon behind.
  const application = join(root, "desktop");
  mkdirSync(application);
  for (const part of ["package.json", "dist/main", "dist/preload", "dist/renderer", "dist/assets"])
    cpSync(join(appDir, part), join(application, part), { recursive: true });
  const env: Record<string, string> = {
    HOME: root,
    USERPROFILE: root,
    OCW_DESKTOP_USER_DATA: userData,
    OCW_HOME: join(root, "ocw"),
    OCW_WEB_URL: WEB,
    OCW_RUNTIME_UPDATES: "off",
  };
  for (const name of ["PATH", "TMPDIR", "DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "SystemRoot"]) {
    const value = process.env[name];
    if (value) env[name] = value;
  }
  let app: ElectronApplication | undefined;
  try {
    app = await electron.launch({
      args: [...(process.platform === "darwin" ? ["--use-mock-keychain"] : []), application],
      cwd: application,
      env,
    });
    await app.evaluate(({ clipboard, shell }) => {
      const seen = { copied: [] as string[], opened: [] as string[] };
      Object.assign(globalThis, { ocwPairingSeen: seen });
      clipboard.writeText = async (text: string) => void seen.copied.push(text);
      shell.openExternal = async (url: string) => void seen.opened.push(url);
    });
    const seen = () =>
      (app as ElectronApplication).evaluate(
        () =>
          (globalThis as unknown as { ocwPairingSeen: { copied: string[]; opened: string[] } })
            .ocwPairingSeen,
      );
    const page = await app.firstWindow();
    await page.fill("#web-url", WEB);
    await page.click(".advanced summary");
    await page.fill("#api-url", `http://127.0.0.1:${(api.address() as AddressInfo).port}`);
    await page.click("#server-submit");
    await page.fill("#device-name", "Studio Mac");
    // Nothing of a request shows before there is one.
    for (const id of ["#pair-review", "#pair-copy", "#pair-open", "#pair-cancel"])
      await expect(page.locator(id)).toBeHidden();
    await page.click("#pair-submit");
    await expect(page.locator("#pair-code")).toHaveText(CODE);
    await expect(page.locator("#pair-submit")).toBeHidden();

    // The page asks for the status twice a second: a selection has to outlive it.
    await page.locator("#pair-code").selectText();
    await page.waitForTimeout(1600);
    expect(await page.evaluate(() => String(getSelection()).trim())).toBe(CODE);

    await page.click("#pair-copy");
    await expect(page.locator("#pair-copy")).toHaveText("Copied");
    await expect(page.locator("#pair-copy-status")).toHaveText("Code copied");
    if (process.env.OCW_E2E_SCREENSHOT_DIR)
      await page.screenshot({ path: join(process.env.OCW_E2E_SCREENSHOT_DIR, "desktop-pairing-copied.png") });
    await expect(page.locator("#pair-copy")).toHaveText("Copy");
    await page.click("#pair-open");
    await expect.poll(seen).toEqual({
      copied: [CODE],
      opened: [`${WEB}/settings/devices?pair=${CODE}`],
    });
    if (process.env.OCW_E2E_SCREENSHOT_DIR)
      await page.screenshot({ path: join(process.env.OCW_E2E_SCREENSHOT_DIR, "desktop-pairing-code.png") });

    // Nothing is copied or opened once the request is gone.
    await page.click("#pair-cancel");
    await expect(page.locator("#pair-submit")).toBeVisible();
    await expect(page.locator("#pair-copy")).toBeHidden();
    expect(
      await page.evaluate(() =>
        (
          window as unknown as { ocwOnboarding: { pairingCode(action: string): Promise<boolean> } }
        ).ocwOnboarding.pairingCode("copy"),
      ),
    ).toBe(false);
    expect((await seen()).copied).toEqual([CODE]);
  } finally {
    await app?.close();
    api.closeAllConnections();
    api.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});
