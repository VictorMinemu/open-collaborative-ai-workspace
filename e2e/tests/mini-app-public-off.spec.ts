import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { preparePublic, publicOrigin, publicTab } from "../support/mini-app-public";
import { appPath, requestAs, startAppWorkspace } from "../support/mini-apps";
import { shot } from "./env";

test.use({ trace: "off", screenshot: "off", video: "off" });

test("disabled public sharing retains member grants without a public host or activation", async ({
  browser,
}, info) => {
  test.setTimeout(135_000);
  expect(process.env.OCW_APP_PUBLIC_ENABLED).toBe("off");
  const w = await startAppWorkspace(browser, info.project.name);
  try {
    const p = await preparePublic(w);
    const dialog = await publicTab(w, p.appId);
    await expect(dialog.getByText("Public sharing is turned off for this installation.")).toBeVisible();
    await expect(dialog.getByRole("button", { name: /Activate link|Preview public version/ })).toHaveCount(0);
    await shot(w.admin.page, "0737-disabled-public-" + info.project.name, "css");
    const path = appPath(p.appId);
    const impact = await requestAs(w.admin, "POST", path + "/impact", p.request);
    const activate = await requestAs(w.admin, "POST", path + "/public/activate", {
      scope: p.scope,
      previewId: randomUUID(),
    });
    expect(impact.ok() || activate.ok()).toBe(false);
    const tab = await w.visitor.newPage();
    const response = await tab.goto(publicOrigin() + "/p", { waitUntil: "domcontentloaded" });
    if (!response) throw new Error("No public document response.");
    expect(response.request().redirectedFrom()).toBeNull();
    expect(response.status()).toBe(404);
    expect((await response.text()).includes("iframe")).toBe(false);
    expect((await requestAs(w.owner, "GET", path)).status()).toBe(200);
    test.info().annotations.push({ type: "mini-app-control", description: "member-only" });
  } finally {
    await w.close();
  }
});
