import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { apiAs, BASE_URL, ensureMember, openAs } from "../support/actors";
import { chmuFixtures } from "../support/chmu-fixtures";
import { expectNoSidewaysScroll } from "../support/layout";
import { shot } from "./env";

test.use({ trace: "off", screenshot: "off", video: "off" });
test("self-hosted foreground features work with every optional integration absent", async ({
  browser,
}, info) => {
  const f = await chmuFixtures();
  const user = {
    name: "Ellis",
    email: "operator-" + randomUUID().slice(0, 8) + "@ocw.test",
    password: "synthetic-operator-e2e",
  };
  await ensureMember(f.owner, user, "developer");
  const viewer = await apiAs(user);
  const { page, context } = await openAs(browser, user, info.project.name);
  try {
    const api = "/api/v1/me/incognito";
    const offer = await viewer.get(api);
    expect(offer.ok()).toBe(true);
    expect(await offer.json()).toEqual({ available: false });
    expect((await viewer.post(api + "/open", { data: { reviewId: "a".repeat(64) } })).status()).toBe(409);
    await page.goto(BASE_URL + "/chat/ai/incognito");
    await expect(page.getByText("Incognito chat is unavailable in this workspace.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Start", exact: true })).toBeDisabled();
    await expect(page.getByRole("textbox")).toHaveCount(0);
    await expectNoSidewaysScroll(page);
    await shot(page, `V/unavailable-${info.project.name}`);
    await page.goto(BASE_URL + "/agent/meetings");
    await page.getByRole("button", { name: "Recordings", exact: true }).click();
    await expect(page.getByText(/Connect an account in Settings/)).toBeVisible();
    await page.getByRole("button", { name: "Upload audio" }).click();
    await expect(page.getByText(/Audio processing is unavailable/)).toBeVisible();
    await expect(page.locator('input[type="file"]')).toHaveCount(0);
    await page.goto(BASE_URL + "/agent/usage");
    await expect(page.getByRole("heading", { name: /Your usage/ })).toBeVisible();
    await expectNoSidewaysScroll(page);
    await page.goto(BASE_URL + "/agent/approvals");
    await expect(page.getByTestId("approvals-empty")).toBeVisible();
    await page.goto(BASE_URL + "/agent/notices");
    await expect(page.getByTestId("notices-empty")).toBeVisible();
  } finally {
    await context.close();
    await viewer.dispose();
    await f.close();
  }
});
