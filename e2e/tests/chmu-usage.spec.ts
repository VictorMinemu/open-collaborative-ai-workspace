import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { apiAs, BASE_URL, ensureMember, openAs } from "../support/actors";
import { chmuFixtures } from "../support/chmu-fixtures";
import { expectNoSidewaysScroll } from "../support/layout";
import { shot } from "./env";

test.use({ trace: "off", screenshot: "off", video: "off" });
test.setTimeout(140000);

test("a personal report separates model calls from the active UTC policy while changing filters and dates", async ({
  browser,
}, info) => {
  const f = await chmuFixtures();
  const payer = {
    name: "Taylor",
    email: "usage-" + randomUUID().slice(0, 8) + "@ocw.test",
    password: "synthetic-usage-e2e",
  };
  const payerId = await ensureMember(f.owner, payer, "developer");
  const client = await apiAs(payer);
  const { page, context } = await openAs(browser, payer, info.project.name);
  const policy = "/api/v1/ai-chat/policy";
  const config = await f.owner.get(policy);
  expect(config.ok()).toBe(true);
  const { orgKeyDailyGenerations } = (await config.json()) as { orgKeyDailyGenerations: number | null };
  const today = new Date().toISOString().slice(0, 10);
  const next = new Date(Date.parse(today) + 86400000).toISOString().slice(0, 10);
  const path = `/api/v1/me/usage?from=${today}&until=${next}`;
  try {
    expect((await f.owner.put(policy, { data: { orgKeyDailyGenerations: 1 } })).ok()).toBe(true);
    const prompt = {
      clientMessageId: randomUUID(),
      body: "Synthetic model report [[echo-model]] [[title:My report]]",
      model: { provider: "mock", backend: "mock", modelId: "mock-1" },
    };
    const send = () => client.post("/api/v1/ai-chats", { data: prompt });
    expect((await send()).status()).toBe(201);
    const report = async () => {
      const res = await client.get(path);
      expect(res.ok()).toBe(true);
      expect(res.headers()["cache-control"]).toContain("no-store");
      return (await res.json()) as { total: { calls: string; inputTokens: string; outputTokens: string } };
    };
    await expect.poll(async () => (await report()).total.calls, { timeout: 30000 }).toBe("2");
    expect([200, 201]).toContain((await send()).status());
    expect((await report()).total).toMatchObject({ calls: "2", inputTokens: "200", outputTokens: "21" });
    for (const actor of [f.owner, f.revoked, f.supervisor])
      expect((await actor.get(path + "&userId=" + payerId)).status()).toBe(400);
    await page.goto(BASE_URL + "/agent/usage");
    const limits = page.getByRole("region", { name: "Daily limits" });
    const table = page.getByRole("region", { name: "Usage by activity and model" });
    await expect(table).toContainText("mock-1");
    await expect(limits).toContainText("At least 95% of today's budget used");
    await expect(limits).toContainText("Limit reached");
    await expect(page.getByRole("button", { name: "Today", exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expectNoSidewaysScroll(page);
    await shot(page, "U/today-" + info.project.name);
    for (const name of ["This week", "This month", "Custom"]) {
      const button = page.getByRole("button", { name, exact: true });
      await button.click();
      await expect(button).toHaveAttribute("aria-pressed", "true");
    }
    await page.getByLabel("Start date in UTC").fill("2020-01-01");
    await expect(
      page.getByText("Choose a date range of 1 to 90 days.", { exact: true }).first(),
    ).toBeVisible();
    await page.getByLabel("End date in UTC").fill("2020-01-02");
    await expect(page.getByText("No usage in this period.", { exact: true }).first()).toBeVisible();
    await expect(limits).toContainText(today + " UTC");
    await page.getByRole("button", { name: "Today", exact: true }).click();
    await page.getByRole("combobox", { name: "Activity", exact: true }).selectOption("chat");
    await page.getByRole("combobox", { name: "Backend", exact: true }).selectOption("mock");
    await page.getByLabel("Provider", { exact: true }).fill("mock");
    await page.getByLabel("Model", { exact: true }).fill("mock-1");
    await expect(table).toContainText("Synthetic test");
    await expectNoSidewaysScroll(page);
    await shot(page, "U/filtered-" + info.project.name);
    await page.getByLabel("Model", { exact: true }).fill("another-model");
    await expect(page.getByText("No usage in this period.", { exact: true }).first()).toBeVisible();
    await expect(limits).toContainText("At least 95% of today's budget used");
    await page.getByRole("button", { name: "Clear filters", exact: true }).click();
    await expect(table).toContainText("mock-1");
    await page.goto(BASE_URL + "/agent/notices");
    const warning = page.getByRole("link", { name: /Check today's usage/u });
    await expect(warning).toHaveCount(1);
    await warning.click();
    await expect(limits).toContainText("Limit reached");
    await limits.scrollIntoViewIfNeeded();
    await shot(page, "U/limits-" + info.project.name);
  } finally {
    await f.owner.put(policy, { data: { orgKeyDailyGenerations } });
    await context.close();
    await client.dispose();
    await f.close();
  }
});
