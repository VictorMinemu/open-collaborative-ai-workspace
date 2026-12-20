import { type Browser, expect, type Page } from "@playwright/test";
import type { SavedFile } from "../../packages/contracts/src/files";
import { PublicFileIssued } from "../../packages/contracts/src/public-files";
import { ADMIN } from "../tests/env";
import { BASE_URL } from "./actors";
import { recordState } from "./delg-evidence";
import { expectTouchTargets } from "./layout";

const origin = "http://files-public.localhost:6890";
const shell = `${origin}/shared-file`;
const exchange = `${shell}/exchange`;
export async function openPolicy(page: Page) {
  await page.goto(`${BASE_URL}/settings/organization`);
  await page.getByText("Public file links", { exact: true }).click();
  const panel = page.locator("details:has(#public-max-hours)");
  await expect(panel).toContainText(origin);
  return panel;
}
export async function enablePublicLinks(page: Page) {
  const panel = page.locator("details:has(#public-max-hours)");
  await panel.getByLabel("Maximum lifetime in hours").fill("6");
  await panel.getByRole("button", { name: "Enable public links" }).click();
  const change = page.getByTestId("private-confirmation");
  await expect(change).toContainText("6 hours");
  await change.getByLabel("Current password").fill(ADMIN.password);
  await change.getByRole("button", { name: "Confirm", exact: true }).click();
  await expect(change).toBeHidden();
  await expect(panel.getByRole("button", { name: "Disable public links" })).toBeEnabled();
}
/** The one-time value stays entirely in this local worker. Do not call
 * clipboard APIs, attach requests or print Playwright's response object. */
export async function issuePublicLink(page: Page, file: SavedFile, capture = false) {
  const root = '[data-testid="share-selection"]',
    dialog = page.locator(root);
  await dialog.getByRole("button", { name: "Anyone with the link" }).click();
  const lifetime = dialog.getByLabel(/Link lifetime in hours/);
  await expect(lifetime).toHaveValue("6");
  if (capture) await expectTouchTargets(page, dialog);
  await lifetime.fill("3");
  await dialog.getByRole("button", { name: "Review public link" }).click();
  const issue = dialog.getByRole("button", { name: "Create public link" });
  await expect(issue).toBeDisabled();
  await expect(dialog.getByRole("list")).toContainText(file.name);
  await expect(dialog.getByRole("list")).toContainText(`Version ${file.version}`);
  await dialog.getByRole("checkbox", { name: /I understand/ }).check();
  if (capture) await recordState(page, "public", "review", root, () => expect(issue).toBeEnabled());
  const response = page.waitForResponse(
    (r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/api/v1/files/public/issue",
  );
  await issue.click();
  const reply = await response;
  expect(reply.ok(), "The selected version was issued").toBe(true);
  const once = PublicFileIssued.safeParse(await reply.json());
  if (!once.success || once.data.origin !== origin) throw new Error("Invalid public issue response");
  const copy = dialog.getByRole("button", { name: "Copy link" });
  await expect(copy).toBeVisible();
  const safe = await page.evaluate(
    () =>
      !(
        document.documentElement.innerHTML +
        location.href +
        JSON.stringify(localStorage) +
        JSON.stringify(sessionStorage)
      ).includes("pf1."),
  );
  expect(safe, "No bearer rendered or saved").toBe(true);
  if (capture) await expectTouchTargets(page, dialog);
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(copy).toHaveCount(0);
  await dialog.getByText("Your public links", { exact: true }).click();
  await expect(dialog.getByRole("button", { name: "Revoke link" })).toHaveCount(1);
  if (capture)
    await recordState(page, "public", "issued", `${root} details[open]`, () =>
      expect(dialog).toContainText("1 file · active"),
    );
  return once.data.token;
}

/** A separate context has no workspace cookies. Capture only counts and flags,
 * never request or navigation values. Use the same browser flow for bad links. */
export async function anonymousVisit(browser: Browser, project: string, token: string) {
  const mobile = project === "mobile";
  const context = await browser.newContext({
    acceptDownloads: true,
    viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    ...(mobile ? { deviceScaleFactor: 2.625, hasTouch: true, isMobile: true } : {}),
  });
  const page = await context.newPage();
  let unsafe = false,
    requests = 0,
    shells = 0,
    exchanges = 0,
    downloads = 0;
  page.on("request", (r) => {
    requests++;
    const u = r.url().split("#")[0];
    if (u === shell && r.method() === "GET") shells++;
    else if (u === exchange && r.method() === "POST") exchanges++;
    else unsafe = true;
    const headers = r.headers();
    if (headers.referer || headers.authorization || headers.cookie || r.url().includes(token)) unsafe = true;
  });
  page.on("console", (m) => {
    if (m.text().includes(token)) unsafe = true;
  });
  page.on("download", () => {
    downloads++;
  });
  page.on("response", (res) => {
    if (res.headers()["set-cookie"] || res.headers()["access-control-allow-credentials"]) unsafe = true;
  });
  const assertClean = async () => {
    expect(unsafe, "Only cookie-free requests to the isolated site").toBe(false);
    expect(shells).toBe(1);
    expect(requests).toBe(1 + exchanges);
    expect((await context.cookies()).length).toBe(0);
    expect(
      await page.evaluate(
        () =>
          !location.hash &&
          !location.search &&
          !document.referrer &&
          !document.cookie &&
          !localStorage.length &&
          !sessionStorage.length &&
          !document.documentElement.innerHTML.includes("pf1.") &&
          !JSON.stringify(history.state).includes("pf1."),
      ),
    ).toBe(true);
  };
  try {
    expect((await context.cookies()).length).toBe(0);
    // Avoid retaining the fragment in a Playwright navigation step title.
    const ready = page.waitForLoadState("domcontentloaded");
    await ready;
    await page.evaluate((href) => {
      location.replace(href);
    }, `${shell}#${token}`);
    const start = page.getByRole("button", { name: "View shared files" });
    await expect(start).toBeVisible();
    expect(page.url() === shell, "The fragment has been removed from browser history").toBe(true);
    expect([exchanges, downloads]).toEqual([0, 0]);
    await assertClean();
    return {
      page,
      assertClean,
      close: () => context.close(),
      async choose() {
        await start.focus();
        const response = page.waitForResponse((r) => r.url() === exchange);
        await page.keyboard.press("Enter");
        await response;
        expect(downloads).toBe(0);
      },
      async unavailable() {
        await expect(page.getByRole("status")).toHaveText("This link is unavailable.");
        await expect(page.getByRole("button")).toHaveCount(0);
        await expect(page.getByRole("listitem")).toHaveCount(0);
      },
      async download() {
        const stored = page.waitForEvent("download");
        await page.getByRole("button", { name: /^Download / }).click();
        const file = await stored;
        try {
          const chunks: Buffer[] = [];
          const input = await file.createReadStream();
          for await (const chunk of input) chunks.push(Buffer.from(chunk));
          expect(downloads).toBe(1);
          return Buffer.concat(chunks).toString();
        } finally {
          await file.delete();
        }
      },
    };
  } catch {
    await context.close();
    throw new Error("The anonymous landing was unavailable or retained unexpected state.");
  }
}
