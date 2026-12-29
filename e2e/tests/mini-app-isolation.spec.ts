import { expect, test } from "@playwright/test";
import { BASE_URL, openAs } from "../support/actors";
import { ADMIN, shot } from "./env";

test("the signed-in viewer check opens only a cookie-free fixed document on the isolated origin", async ({
  browser,
  page,
}, info) => {
  await page.goto("/mini-apps");
  await expect(page).toHaveURL(/\/login\?next=/);
  const member = await openAs(browser, ADMIN, info.project.name);
  const app = member.page;
  try {
    await app.goto(`${BASE_URL}/mini-apps`);
    await expect(app.getByRole("heading", { name: "Mini apps", exact: true })).toBeVisible();
    await expect(app.locator("iframe")).toHaveCount(0);
    const origin = process.env.OCW_APP_VIEWER_ORIGIN;
    if (!origin) {
      // ADR-0173: apps need no address of their own any more, so nobody reads about one.
      await expect(app.getByText(/viewer|OCW_/)).toHaveCount(0);
      await expect(app.getByRole("button", { name: "Check viewer" })).toHaveCount(0);
      test.info().annotations.push({ type: "mini-app-control", description: "no-viewer" });
      return;
    }
    const document = app.waitForResponse((r) => r.url() === `${origin}/api/v1/mini-apps/viewer/abi-1`);
    await app.getByRole("button", { name: "Check viewer" }).click();
    const response = await document;
    expect(response.status()).toBe(200);
    const headers = await response.request().allHeaders();
    for (const name of ["cookie", "authorization", "referer"]) expect(headers[name]).toBeUndefined();
    expect(response.headers()["set-cookie"]).toBeUndefined();
    const frame = app.locator('iframe[title="Mini app viewer check"]');
    await expect(frame).toHaveAttribute("sandbox", "allow-scripts");
    await expect(frame).toHaveAttribute("referrerpolicy", "no-referrer");
    await expect(frame.contentFrame().getByText("Viewer ready", { exact: true })).toBeVisible();
    expect(await frame.evaluate((e) => (e as HTMLIFrameElement).contentDocument === null)).toBe(true);
    await shot(app, `0737-viewer-check-${info.project.name}`);
    await app.getByRole("button", { name: "Close viewer" }).click();
    await expect(frame).toHaveCount(0);
    await expect(app.getByRole("button", { name: "Check viewer" })).toBeFocused();
    test.info().annotations.push({ type: "mini-app-control", description: "credentialless" });
  } finally {
    await member.context.close();
  }
});

import { appShot, appThemes } from "../support/mini-app-evidence";

for (const theme of appThemes)
  test(`exercises both synthetic examples without a live operation in ${theme}`, async ({
    browser,
  }, info) => {
    const member = await openAs(browser, ADMIN, info.project.name);
    const page = member.page;
    try {
      await page.emulateMedia({ colorScheme: theme });
      await page.goto(BASE_URL + "/mini-apps");
      if (!process.env.OCW_APP_VIEWER_ORIGIN) {
        await expect(page.getByRole("heading", { name: "Mini apps", exact: true })).toBeVisible();
        await expect(page.getByText(/viewer|OCW_/)).toHaveCount(0);
        await expect(page.locator("iframe")).toHaveCount(0);
        await appShot(page, "setup-required", theme);
        test.info().annotations.push({ type: "mini-app-control", description: "no-viewer" });
        return;
      }
      const network: string[] = [];
      page.on("request", (req) => {
        if (/\/mini-apps\/.*(?:mounts|rpc|renew|reviews)|\/p\/action/.test(req.url()))
          network.push(req.method());
      });
      const check = page.getByRole("button", { name: "Check viewer" });
      await check.focus();
      await check.press("Enter");
      const frame = page.frameLocator('iframe[title="Mini app viewer check"]');
      await expect(page.getByRole("heading", { name: "Sample data", exact: true })).toBeVisible();
      await expect(frame.getByText("Garden centre")).toBeVisible();
      await expect(frame.getByText("Pre-report missing")).toHaveCount(1);
      await expect(frame.locator("html")).toHaveClass(theme === "dark" ? "dark" : "");
      await expect(frame.getByText("Front office")).toHaveCount(0);
      await appShot(page, "setup-check", theme);
      await frame.getByRole("button", { name: "View visit" }).first().press("Enter");
      await expect(frame.getByRole("heading", { name: "Selected visit" })).toBeVisible();
      await frame.getByLabel("Month").fill("2027-01");
      await expect(frame.getByText("Front office")).toBeVisible();
      await expect(frame.getByText("Garden centre")).toHaveCount(0);
      await page.getByRole("button", { name: "Contact form", exact: true }).click();
      await expect(frame.getByRole("heading", { name: "Contact the team" })).toBeVisible();
      const send = frame.getByRole("button", { name: "Send message" });
      await send.click();
      await expect(frame.getByRole("alert")).toContainText("Check your entries.");
      const message = frame.getByLabel("What can we help with?");
      await message.fill("Please confirm the visit time.");
      await send.click();
      await expect(frame.getByRole("status")).toHaveText("This example does not send answers.");
      await appShot(page, "sample-form", theme);
      await message.press("Escape");
      await expect(page.locator("iframe")).toHaveCount(0);
      await expect(check).toBeFocused();
      expect(network).toEqual([]);
      test.info().annotations.push({ type: "mini-app-control", description: "sample-data" });
    } finally {
      await member.context.close();
    }
  });
