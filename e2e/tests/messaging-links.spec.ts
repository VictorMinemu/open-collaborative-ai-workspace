import { expect, test } from "@playwright/test";
import { apiAs, BASE_URL } from "../support/actors";
import {
  account,
  button,
  capture,
  connect,
  disconnect,
  fixture,
  member,
  noOverflow,
  openPair,
  ready,
  root,
  step,
} from "../support/messaging";
import { peer } from "../support/messaging-control";
import { ADMIN } from "./env";

test("messaging operators link only verified identities and can remove local access", async ({
  browser,
}, info) => {
  const f = await fixture(browser, info);
  const { admin, page } = f;
  const other = await apiAs(ADMIN);
  try {
    await step("Open settings from the shell", async () => {
      // Open the existing shell without racing ChatHome's automatic channel selection.
      await page.goto(BASE_URL + "/chat/threads");
      await expect(page).toHaveURL(BASE_URL + "/chat/threads");
      await page.getByTestId("user-menu").filter({ visible: true }).first().click();
      await page.getByRole("menuitem", { name: "Settings", exact: true }).click();
      await expect(page).toHaveURL(BASE_URL + "/settings", { timeout: 20_000 });
      if (info.project.name === "mobile") await page.getByTestId("mobile-nav-trigger").click();
      await page.getByTestId("settings-nav-messaging").filter({ visible: true }).click();
      await expect(button(page, "Add account")).toBeVisible();
      await noOverflow(page);
    });
    const wa = await step("Create disabled web account", () => f.create("whatsapp"));
    await step("Deny other member and second session", async () => {
      const outsider = await f.as(await member(admin));
      expect((await outsider.api.get(root + "/accounts")).status()).toBe(403);
      const pair = page.waitForResponse((r) => r.url().endsWith("/pair") && r.request().method() === "POST");
      const dialog = await openPair(page);
      const response = await pair;
      const { challengeId, epoch } = (await response.json()) as { challengeId: string; epoch: number };
      expect(response.headers()["cache-control"]).toContain("no-store");
      const query = {
        expectedRevision: (await account(admin, wa.id)).revision,
        challengeId,
        epoch,
        after: 0,
      };
      const path = root + "/accounts/" + wa.id + "/qr";
      await peer.events(wa.id, ["qr"]);
      const denied = await outsider.api.post(path, { data: query });
      expect(denied.status()).toBe(403);
      const duplicate = await other.post(path, { data: query });
      expect(duplicate.status()).toBe(200);
      expect((await duplicate.json()) === null).toBe(true);
      await expect(dialog.getByText(/second screen/)).toBeVisible();
      await noOverflow(page);
      const cancel = page.waitForResponse(
        (r) => r.url().endsWith("/pair/cancel") && r.request().method() === "POST",
      );
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await expect(page.locator("canvas")).toHaveCount(0);
      expect((await cancel).status()).toBe(200);
      await ready(admin, wa.id, "disconnected");
      await expect(button(page, "Request new code")).toBeVisible();
    });
    await step("Retry and verify only after drain", async () => {
      await openPair(page);
      await peer.events(wa.id, ["sync"]);
      await ready(admin, wa.id, "syncing");
      await expect(page.locator("canvas")).toHaveCount(0, { timeout: 12_000 });
      await expect(page.getByText(/Catching up on messages/)).toBeVisible();
      await peer.events(wa.id, ["drain"]);
      await ready(admin, wa.id);
      await expect(page.getByText(/linked device is connected/)).toBeVisible({ timeout: 12_000 });
      const first = (await account(admin, wa.id)).masked;
      expect(first).toMatch(/^•••• \d{3}$/);
      const old = (await peer.stats(wa.id)).epoch;
      await disconnect(page, false);
      await button(page, "Reconnect").click();
      await ready(admin, wa.id);
      expect((await peer.stats(wa.id)).epoch).toBeGreaterThan(old);
      expect((await account(admin, wa.id)).masked === first).toBe(true);
      await expect(page.getByText(/linked device is connected/)).toBeVisible({ timeout: 12_000 });
    });
    await step("Separate local and remote removal", async () => {
      await peer.mode(wa.id, "revoke_failed");
      await disconnect(page);
      await expect(page.getByText(/Remote removal could not be confirmed/)).toBeVisible();
      await expect(button(page, "Reconnect")).toHaveCount(0);
      const panel = page
        .locator("section")
        .filter({ has: page.getByRole("heading", { name: "Connection", exact: true }) });
      const relink = button(panel, "Link again");
      await expect(relink).toBeDisabled();
      await expect(relink).toHaveCSS("opacity", "1");
      await capture(page, info, "messaging-relink", panel);
    });
    await step("Reject changed web identity", async () => {
      await openPair(page);
      await peer.events(wa.id, ["different"]);
      await ready(admin, wa.id, "attention");
      expect((await account(admin, wa.id)).reason).toBe("different_account");
      await expect(page.getByText(/belongs to a different number/)).toBeVisible({ timeout: 12_000 });
      await expect(page.locator("canvas")).toHaveCount(0);
      await button(page, "Back to accounts").click();
      await expect(page.getByRole("button", { name: new RegExp(wa.label) })).toBeFocused();
    });
    const tg = await step("Create disabled bot account", () => f.create("telegram", "public"));
    const bot = await peer.bot();
    await step("Reject invalid token and active webhook", async () => {
      expect(await connect(page, { token: "99999000:" + "x".repeat(32) })).toBe(200);
      await expect(page.getByText(/Telegram refused this token/)).toBeVisible();
      await peer.hook(bot.id, true);
      expect(await connect(page, bot)).toBe(200);
      await expect(page.getByText(/A webhook is active/)).toBeVisible();
      const panel = page
        .locator("section")
        .filter({ has: page.getByRole("heading", { name: "Connection", exact: true }) });
      await capture(
        page,
        info,
        "messaging-telegram-conflict",
        panel.getByRole("status").filter({ hasText: "A webhook is active" }),
      );
    });
    await step("Verify and rotate same bot only", async () => {
      await peer.hook(bot.id, false);
      expect(await connect(page, bot)).toBe(200);
      await ready(admin, tg.id);
      await expect(page.getByText("Polling is active.")).toBeVisible({ timeout: 12_000 });
      const first = await account(admin, tg.id);
      expect(await connect(page, await peer.bot(), true)).toBe(409);
      await expect(page.getByText(/belongs to a different bot/)).toBeVisible();
      expect((await account(admin, tg.id)).revision).toBe(first.revision);
      expect(await connect(page, await peer.rotate(bot.id), true)).toBe(200);
      await ready(admin, tg.id);
      expect((await account(admin, tg.id)).revision).toBeGreaterThan(first.revision);
      await expect(page.getByText("Polling is active.")).toBeVisible({ timeout: 12_000 });
      const safe = await page.evaluate(
        (value) =>
          ![localStorage, sessionStorage].some((store) =>
            Object.values(store).some((item) => String(item).includes(value)),
          ),
        bot.token,
      );
      expect(safe).toBe(true);
      await button(page, "Back to accounts").click();
      await capture(
        page,
        info,
        "messaging-accounts",
        page
          .getByRole("list")
          .filter({ has: page.getByRole("button", { name: new RegExp(tg.label) }) })
          .last(),
        [wa.id, tg.id],
      );
      await page.getByRole("button", { name: new RegExp(tg.label) }).click();
      await disconnect(page);
      await expect(page.getByText(/Revoke the token with BotFather/)).toBeVisible();
    });
  } finally {
    await other.dispose();
    await f.close();
  }
});
