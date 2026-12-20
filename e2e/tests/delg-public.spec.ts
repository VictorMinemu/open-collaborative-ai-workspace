import { expect, test } from "@playwright/test";
import { PublicFilePolicy } from "../../packages/contracts/src/public-files";
import { BASE_URL, openAs } from "../support/actors";
import { compactNavigation, recordState } from "../support/delg-evidence";
import { anonymousVisit, enablePublicLinks, issuePublicLink, openPolicy } from "../support/delg-public";
import { authoredNote, shareAccess } from "../support/delg-sharing";
import { workspace } from "../support/files-activity";
import { ADMIN } from "./env";

test.use({ trace: "off", video: "off", screenshot: "off" });
test("explicit public review, anonymous choice and permanent loss after revoke, policy or replacement", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const owner = await workspace(browser, "delg-publisher");
  const controller = await openAs(browser, ADMIN, owner.project);
  const { admin, api, page, bot, project } = owner;
  const policyPath = "/api/v1/files/public/policy";
  const policy = async () => PublicFilePolicy.parse(await (await admin.get(policyPath)).json());
  let changedPolicy = false;
  const reset = async () => {
    if (!changedPolicy) return;
    const current = await policy();
    if (current.enabled)
      expect(
        (await admin.put(policyPath, { data: { enabled: false, revision: current.revision } })).ok(),
      ).toBe(true);
  };
  const content = "Our office closes at five.";
  try {
    await compactNavigation(page);
    await compactNavigation(controller.page);
    const initial = await policy();
    expect(initial.enabled).toBe(false);
    expect((await api.get(policyPath)).status()).toBe(403);
    const file = await authoredNote(api, content, "Office hours.txt");
    const dialog = await shareAccess(page, bot.id, file);
    await expect(dialog.getByRole("button", { name: "Anyone with the link" })).toHaveCount(0);
    // The ordinary suite has no public site. It must still prove the
    // disabled state. The dedicated run always requires a real exchange.
    if (process.env.COMPOSE_PROJECT_NAME !== "ocw-delegation-0738") {
      expect(initial).toMatchObject({ configured: false, enabled: false, origin: null });
      await controller.page.goto(`${BASE_URL}/settings/organization`);
      await controller.page.getByText("Public file links", { exact: true }).click();
      await expect(
        controller.page.getByText("A separate download site is required.", { exact: true }),
      ).toBeVisible();
      await expect(controller.page.getByRole("button", { name: "Enable public links" })).toHaveCount(0);
      return;
    }
    expect(BASE_URL).toBe("http://127.0.0.1:6889");
    expect(process.env.OCW_E2E_API_URL).toBe("http://127.0.0.1:6890");
    expect(initial.configured).toBe(true);
    expect(initial.origin).toBe("http://files-public.localhost:6890");
    const panel = await openPolicy(controller.page);
    await recordState(controller.page, "public", "disabled", "details:has(#public-max-hours)", () =>
      expect(panel.getByRole("button", { name: "Enable public links" })).toBeVisible(),
    );
    changedPolicy = true;
    await enablePublicLinks(controller.page);
    await page.keyboard.press("Escape");
    await shareAccess(page, bot.id, file);
    const original = await issuePublicLink(page, file, true);
    const visit = await anonymousVisit(browser, project, original);
    try {
      await visit.choose();
      await recordState(visit.page, "public", "visitor", "main", () =>
        expect(visit.page.getByRole("button", { name: `Download ${file.name}` })).toBeEnabled(),
      );
      expect(await visit.download()).toBe(content);
      await visit.assertClean();
      await dialog.getByRole("button", { name: "Revoke link" }).click();
      await expect(dialog).toContainText("Link revoked.");
      await visit.page.getByRole("button", { name: `Download ${file.name}` }).click();
      await visit.unavailable();
      await recordState(visit.page, "public", "revoked", "main", () => visit.unavailable());
      await visit.assertClean();
    } finally {
      await visit.close();
    }
    async function lost(token: string) {
      const v = await anonymousVisit(browser, project, token);
      try {
        await v.choose();
        await v.unavailable();
        await v.assertClean();
      } finally {
        await v.close();
      }
    }
    await lost(original);
    await lost(`pf1.${"X".repeat(43)}`);
    const next = await issuePublicLink(page, file);
    const current = await anonymousVisit(browser, project, next);
    try {
      await current.choose();
      await expect(current.page.getByRole("button", { name: `Download ${file.name}` })).toBeEnabled();
      await panel.getByRole("button", { name: "Disable public links" }).click();
      await expect(panel).toContainText("Public links disabled.");
      await enablePublicLinks(controller.page);
      await current.page.getByRole("button", { name: `Download ${file.name}` }).click();
      await current.unavailable();
    } finally {
      await current.close();
    }
    await lost(next);
    await page.goto(`${BASE_URL}/agent/files/shared`);
    await shareAccess(page, bot.id, file);
    const last = await issuePublicLink(page, file);
    const changed = await api.patch(`/api/v1/me/saved-files/${file.id}`, {
      data: { expectedVersion: file.version, content: "Revised opening hours." },
    });
    expect(changed.ok()).toBe(true);
    await lost(last);
  } finally {
    try {
      await reset();
    } finally {
      await controller.context.close();
      await owner.close();
    }
  }
});
