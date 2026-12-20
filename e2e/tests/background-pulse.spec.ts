import { randomUUID } from "node:crypto";
import { type APIRequestContext, expect, request, test } from "@playwright/test";
import { PulsePreview, type PulseSettings, PulseView } from "../../packages/contracts/src/background";
import { FakeBackgroundStats } from "../../packages/contracts/src/testing-background-proof";
import { openAs, SAM } from "../support/actors";
import { addAgent, chatsOf, freshNamedAgent, samApi, startCell } from "../support/agent-section";
import {
  advanceBackground,
  agreements,
  captureBackground,
  dateAgreement,
  parsed,
} from "../support/background-work";
import { noticesOf } from "../support/notices";
import { openScheduled } from "../support/scheduled";

function pulse(api: APIRequestContext, bot: string) {
  const path = `/api/v1/background/${bot}/pulse`;
  const current = async () => parsed(await api.get(path), PulseView);
  async function enable(settings: PulseSettings) {
    const { version: expectedVersion, limitVersion: expectedLimitVersion } = await current();
    const review = { settings, expectedVersion, expectedLimitVersion };
    const { actionHash } = await parsed(await api.post(`${path}/preview`, { data: review }), PulsePreview);
    return parsed(
      await api.put(path, { data: { ...review, actionHash, requestId: randomUUID(), action: "enable" } }),
      PulseView,
    );
  }
  const stop = async () =>
    parsed(
      await api.put(path, {
        data: { action: "disable", requestId: randomUUID(), expectedVersion: (await current()).version },
      }),
      PulseView,
    );
  return { current, enable, stop };
}

test("Pulse previews, checks free work and reserves the one shared allowance before a bounded check", async ({
  browser,
}, info) => {
  test.setTimeout(150000);
  const { sam, samId } = await samApi();
  const provider = await request.newContext();
  const cell = await startCell();
  const { page, context } = await openAs(browser, SAM, info.project.name);
  try {
    const a = await freshNamedAgent(sam, samId, "Mara", "rose");
    const b = await addAgent(sam, "Vera", "sky");
    for (const { id } of [a, b])
      expect((await sam.post(`/api/v1/agents/${id}/onboarding`, { data: { action: "skip" } })).ok()).toBe(
        true,
      );
    const first = pulse(sam, a.id),
      other = pulse(sam, b.id);
    const chatIds = async () => (await chatsOf(sam, a.id)).map((c) => c.id);
    const before = await chatIds();
    const local = new URL(process.env.OCW_E2E_FAKE_URL ?? "");
    expect(local.hostname).toBe("127.0.0.1");
    const fake = `${local.origin}/__fake/background`;
    const stats = async () => parsed(await provider.get(fake), FakeBackgroundStats);
    const baseline = await stats();
    // The dedicated clock is shared only by this owner. Start the next
    // weekday just before the window regardless of the laptop time zone.
    const real = await advanceBackground(sam, a.id, 0);
    const day = new Date(real.getTime() + 86400000);
    day.setUTCHours(8, 58);
    while ([0, 6].includes(day.getUTCDay())) day.setUTCDate(day.getUTCDate() + 1);
    await advanceBackground(sam, a.id, (day.getTime() - real.getTime()) / 60000);
    const yesterday = new Date(day.getTime() - 86400000).toISOString().slice(0, 10);
    const rows = agreements(sam, a.id);
    const free = await rows.start(dateAgreement(yesterday));
    await openScheduled(page, a.id);
    const panel = page.getByRole("region", { name: "Pulse", exact: true });
    const root = 'section[aria-label="Pulse"]',
      sheet = '[role="dialog"]';
    await expect(panel).toContainText("Off");
    await panel.scrollIntoViewIfNeeded();
    await captureBackground(page, "pulse-off", root);
    const setup = panel.getByRole("button", { name: "Set up pulse" });
    const dialog = page.getByRole("dialog", { name: "Set up pulse" });
    const review = dialog.getByRole("button", { name: "Review", exact: true });
    const limit = dialog.getByLabel("Daily pulse limit · USD");
    // On dismissal a second focus restoration may steal the first Tab.
    await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
    const original = await page.evaluate(() => {
      const style = document.documentElement.style;
      const value = style.fontSize;
      style.fontSize = "200%";
      return value;
    });
    try {
      await setup.focus();
      await setup.press("Enter");
      await dialog.getByRole("checkbox", { name: "Confirm time zone" }).check();
      await limit.fill("-1");
      await expect(review).toBeDisabled();
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await expect(setup).toBeFocused();
      await page.keyboard.press("Tab");
      await page.evaluate(
        () =>
          new Promise<void>((resolve) => {
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
          }),
      );
      await expect(setup).not.toBeFocused();
      await page.keyboard.press("Shift+Tab");
      await expect(setup).toBeFocused();
    } finally {
      await page.evaluate((size) => {
        document.documentElement.style.fontSize = size;
      }, original);
      await page.emulateMedia({ colorScheme: "light" });
    }
    await setup.press("Enter");
    await expect(review).toBeDisabled();
    await dialog.getByLabel("Time zone", { exact: true }).fill("UTC");
    await dialog.getByLabel("Interval in minutes").fill("5");
    const confirmation = dialog.getByRole("checkbox", { name: "Confirm time zone" });
    await confirmation.focus();
    await confirmation.press("Space");
    await limit.fill("0.000001");
    await review.click();
    await expect(dialog).toContainText("This check would exceed your daily limit.");
    expect((await first.current()).enabled).toBe(false);
    await captureBackground(page, "pulse-limit", sheet);
    await dialog.getByRole("button", { name: "Edit settings" }).click();
    await limit.fill("0");
    await review.click();
    await expect(dialog).toContainText("Only checks that don’t use a model.");
    await expect(dialog).toContainText("Next checks");
    await captureBackground(page, "pulse-review", sheet);
    await dialog.getByRole("button", { name: "Enable pulse" }).click();
    const edit = panel.getByRole("button", { name: "Edit", exact: true });
    await expect(edit).toBeFocused();
    await page.reload();
    await expect(panel).toContainText("Enabled");
    await panel.scrollIntoViewIfNeeded();
    await captureBackground(page, "pulse-enabled", root);
    const enabled = await first.current();
    expect(enabled.balance.dailyMicros).toBe(0);
    expect(enabled.model?.provider).toBe("mock");
    const dueBefore = (await noticesOf(sam)).filter((n) => n.kind === "follow_up.due").length;
    await advanceBackground(sam, a.id, 3);
    expect((await rows.read(free.id)).criteria[0]?.outcome).toBe("met");
    expect((await stats()).generations).toBe(baseline.generations);
    expect((await noticesOf(sam)).filter((n) => n.kind === "follow_up.due").length).toBe(dueBefore + 1);
    const max = enabled.maximumMicros;
    if (!max || !enabled.settings) throw new Error("Local bounded model was not offered");
    const paid = { ...enabled.settings, dailyMicros: max };
    await first.enable(paid);
    await other.enable(paid);
    await rows.start(dateAgreement(yesterday, "private"));
    await agreements(sam, b.id).start(dateAgreement(yesterday, "private"));
    const lane = randomUUID();
    expect((await provider.post(`${fake}/hold-next`, { data: { lane } })).status()).toBe(204);
    const checking = advanceBackground(sam, a.id, 5);
    try {
      const held = await parsed(
        await provider.get(`${fake}/barrier?arrived=${baseline.arrived + 1}`, { timeout: 8000 }),
        FakeBackgroundStats,
      );
      expect(held.held).toContain(lane);
      expect((await other.current()).balance.reservedMicros).toBe(max);
      await advanceBackground(sam, b.id, 0);
      expect((await other.current()).lastResult).toBe("limit");
      expect((await stats()).generations).toBe(baseline.generations);
    } finally {
      await provider.post(`${fake}/release`, { data: { lane } });
      await checking;
    }
    const charged = await first.current();
    expect(charged.balance.spentMicros).toBeGreaterThan(0);
    expect(charged.balance.reservedMicros).toBe(0);
    expect((await stats()).generations).toBe(baseline.generations + 1);
    await advanceBackground(sam, a.id, 9 * 60);
    expect((await stats()).generations).toBe(baseline.generations + 1);
    // The intervening API edit changed the version behind the open page.
    // The owner must see the current settings before a second decision.
    const off = panel.getByRole("button", { name: "Turn off" });
    const conflict = page.waitForResponse(
      (r) => r.url().endsWith(`/api/v1/background/${a.id}/pulse`) && r.request().method() === "PUT",
    );
    await off.click();
    expect((await conflict).status()).toBe(409);
    await expect(panel.getByRole("alert")).toHaveText(
      "The pulse or shared limit changed. Review the current settings again.",
    );
    expect((await first.current()).enabled).toBe(true);
    await expect(panel).toContainText("Enabled");
    await off.click();
    await expect(setup).toBeFocused();
    await other.stop();
    await page.reload();
    await expect(panel).toContainText("Off");
    await advanceBackground(sam, a.id, 15 * 60);
    expect((await stats()).generations).toBe(baseline.generations + 1);
    expect(await chatIds()).toEqual(before);
    expect((await rows.read(free.id)).criteria[0]?.outcome).toBe("met");
  } finally {
    await context.close();
    await cell.stop();
    await sam.dispose();
    await provider.dispose();
  }
});
