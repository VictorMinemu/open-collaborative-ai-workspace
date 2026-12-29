import { readFileSync } from "node:fs";
import { type APIRequestContext, expect, type Page, test } from "@playwright/test";
import { expectNoSeriousA11y } from "../support/a11y";
import { apiAs, BASE_URL, ensureMember, openAs, SAM } from "../support/actors";
import { ADMIN, shot } from "./env";

/** ADR-0173: one app for several people at once. Shared from its page, live between two browsers, with photos. */

const guide = new URL("../../apps/api/src/modules/apps/guide/", import.meta.url);
const example = () => ({
  ...JSON.parse(readFileSync(new URL("example.json", guide), "utf8")),
  html: readFileSync(new URL("example.html", guide), "utf8"),
});
const make = async (api: APIRequestContext) => {
  const res = await api.post("/api/v1/apps", { data: example() });
  expect(res.status(), await res.text()).toBe(200);
  return ((await res.json()) as { appId: string }).appId;
};
const frameOf = (page: Page) => page.getByTestId("app-frame").contentFrame();
/** A real picture, drawn by the browser. */
const picture = async (page: Page, name: string) => ({
  name,
  mimeType: "image/png",
  buffer: Buffer.from(
    await page.evaluate(() => {
      const c = document.createElement("canvas");
      c.width = 900;
      c.height = 600;
      const g = c.getContext("2d")!;
      g.fillStyle = "#1d4ed8";
      g.fillRect(0, 0, 900, 600);
      g.fillStyle = "#facc15";
      g.fillRect(120, 160, 420, 90);
      return c.toDataURL("image/png").split(",")[1]!;
    }),
    "base64",
  ),
});

test("two people use one app at once, with photos, until its owner takes it back", async ({
  browser,
}, info) => {
  test.setTimeout(120_000);
  const at = info.project.name;
  const admin = await apiAs(ADMIN);
  await ensureMember(admin, SAM, "developer");
  const appId = await make(admin);
  const ada = await openAs(browser, ADMIN, at);
  const sam = await openAs(browser, SAM, at);
  try {
    await sam.page.goto(`${BASE_URL}/mini-apps`);
    await expect(sam.page.getByRole("link", { name: /Issues/ })).toHaveCount(0);
    // Somebody's link to an app he does not have says so, in words.
    await sam.page.goto(`${BASE_URL}/mini-apps/${appId}`);
    await expect(sam.page.getByText(/This app (is unavailable|does not exist)/)).toBeVisible();
    await sam.page.goto(`${BASE_URL}/mini-apps`);
    await ada.page.goto(`${BASE_URL}/mini-apps/${appId}`);
    await expect(frameOf(ada.page).getByText("Nothing open. Write the first one.")).toBeVisible();

    await ada.page.getByRole("button", { name: "Share" }).click();
    const dialog = ada.page.getByTestId("app-share-dialog");
    await expect(dialog.getByText("Owner")).toBeVisible();
    await dialog.getByLabel("Add people or teams").fill("sam");
    await expect(dialog.getByRole("button", { name: SAM.name })).toBeVisible();
    await shot(ada.page, `36-share-find-${at}`);
    await dialog.getByRole("button", { name: SAM.name }).click();
    await expect(dialog.getByLabel(`What ${SAM.name} can do`)).toHaveText("Can use");
    await shot(ada.page, `36-share-${at}`);
    await expectNoSeriousA11y(ada.page, "[data-testid=app-share-dialog]");
    await dialog.getByRole("button", { name: "Done" }).click();

    // It appears in the other person's list by itself.
    await sam.page.getByRole("link", { name: /Issues/ }).click();
    const his = frameOf(sam.page);
    await his.getByRole("button", { name: "New issue" }).click();
    await his.getByLabel("Title").fill("The total is wrong on the invoice");
    await his.getByLabel("Screenshots").setInputFiles([await picture(sam.page, "invoice.png")]);
    await his.getByRole("button", { name: "Save" }).click();
    await expect(his.getByRole("dialog")).toHaveCount(0);

    // And his row in hers, without reloading anything.
    const hers = frameOf(ada.page);
    const row = hers.getByRole("button", { name: /The total is wrong/ });
    await expect(row).toBeVisible({ timeout: 5_000 });
    await expect(row).toContainText(`📎 1 · ${SAM.name}`);
    await row.click();
    const thumb = hers.getByRole("img", { name: "invoice.png" });
    await expect.poll(() => thumb.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(10);
    await shot(ada.page, `36-app-photo-${at}`);
    await thumb.click();
    const large = hers.locator("dialog.ocw-view img");
    await expect.poll(() => large.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(400);
    await shot(ada.page, `36-app-photo-large-${at}`);
    await hers.getByRole("button", { name: "Download" }).click();
    await expect(ada.page.getByRole("dialog")).toContainText("Save “invoice.png”?");
    const file = ada.page.waitForEvent("download");
    await ada.page.getByRole("dialog").getByRole("button", { name: "Save" }).click();
    expect((await file).suggestedFilename()).toBe("invoice.png");
    await hers.locator("dialog.ocw-view").getByRole("button", { name: "Close" }).click();
    // Another photo joins the first one.
    await hers.getByLabel("Screenshots").setInputFiles([await picture(ada.page, "second.png")]);
    await hers.getByRole("button", { name: "Save" }).click();
    await expect(his.getByText("📎 2")).toBeVisible({ timeout: 5_000 });

    // What the owner takes back closes on the other side.
    await ada.page.getByRole("button", { name: "Share" }).click();
    await dialog.getByRole("button", { name: `Remove ${SAM.name}` }).click();
    await expect(dialog.getByLabel(`What ${SAM.name} can do`)).toHaveCount(0);
    await expect(sam.page.getByTestId("app-frame")).toHaveCount(0, { timeout: 10_000 });
    await expect(sam.page.getByText("You do not have this app any more.")).toBeVisible();
    await expect(sam.page.getByRole("link", { name: "See your mini apps" })).toBeVisible();
    await shot(sam.page, `36-app-taken-back-${at}`);
  } finally {
    await admin.post(`/api/v1/apps/${appId}/delete`, { data: {} });
    await admin.dispose();
    await ada.context.close();
    await sam.context.close();
  }
});

test("a member shares with the whole company after one administrator approves", async ({ browser }, info) => {
  test.setTimeout(90_000);
  const at = info.project.name;
  const admin = await apiAs(ADMIN);
  await ensureMember(admin, SAM, "developer");
  const api = await apiAs(SAM);
  const appId = await make(api);
  const sam = await openAs(browser, SAM, at);
  const ada = await openAs(browser, ADMIN, at);
  try {
    await sam.page.goto(`${BASE_URL}/mini-apps/${appId}`);
    await sam.page.getByRole("button", { name: "Share" }).click();
    const dialog = sam.page.getByTestId("app-share-dialog");
    await dialog.getByRole("button", { name: "Ask" }).click();
    await expect(dialog.getByText("Waiting for an administrator")).toBeVisible();
    await shot(sam.page, `36-share-waiting-${at}`);

    const { items } = await (await admin.get("/api/v1/approvals?role=decider&status=pending")).json();
    const asked = items.find((i: { kind: string }) => i.kind === "app.company");
    await ada.page.goto(`${BASE_URL}/approvals/${asked.id}`);
    await expect(ada.page.getByTestId("app-share-review").first()).toContainText("Issues");
    await shot(ada.page, `36-share-review-${at}`);
    await ada.page.getByRole("button", { name: "Share", exact: true }).click();
    await ada.page.getByRole("dialog").getByRole("button", { name: "Share", exact: true }).click();

    await expect(dialog.getByLabel("What Everyone in the company can do")).toHaveText("Can use", {
      timeout: 10_000,
    });
    await ada.page.goto(`${BASE_URL}/mini-apps`);
    await expect(ada.page.getByRole("link", { name: /Issues.*Everyone in the company/ })).toBeVisible();
  } finally {
    await api.post(`/api/v1/apps/${appId}/delete`, { data: {} });
    await api.dispose();
    await admin.dispose();
    await sam.context.close();
    await ada.context.close();
  }
});
