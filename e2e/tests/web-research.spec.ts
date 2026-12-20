import { expect, type Locator, test } from "@playwright/test";
import { BASE_URL, openAs } from "../support/actors";
import { agentMessages, send } from "../support/agent-section";
import { lastAssistant, openNewAiChat, seedPlan, sendAi } from "../support/ai-chat";
import {
  bothSearchWidths,
  revealSearchAnchor,
  searchActors,
  searchScreen,
  searchSession,
} from "../support/search";
import { blockAllEngines, fakeWebUrl } from "../support/web-research";

test.describe.configure({ mode: "serial" });

test("Nova searches and reads in one DM turn, then distinguishes a blocked web from zero results", async ({
  browser,
}, info) => {
  test.setTimeout(160_000);
  const session = await searchSession();
  const { page, context } = await openAs(browser, searchActors.ana, info.project.name);
  try {
    await page.goto(`${BASE_URL}/agent/${session.nova.id}/c/${session.nova.dmId}`);
    await send(page, "search the web for Clara Campoamor\nread S1");
    const answer = agentMessages(page, "Clara Campoamor").filter({ hasText: "S1" }).last();
    await expect(answer).toContainText("Clara Campoamor defendió el sufragio femenino", { timeout: 60_000 });
    const [search, read] = session.cell.searchRequests;
    expect(search).toMatchObject({ tool: "ocw_web_search", status: 200, body: { status: "results" } });
    expect(search?.body && "results" in search.body && search.body.results[0]).toMatchObject({
      sourceId: "S1",
      provider: "wikipedia",
      title: "Clara Campoamor",
    });
    expect(read).toMatchObject({
      tool: "ocw_web_read",
      eventId: search?.eventId,
      status: 200,
      sent: { targets: ["S1"] },
    });
    expect(read?.body && "pages" in read.body && read.body.pages[0]).toMatchObject({
      sourceId: "S1",
      outcome: "read",
    });
    await send(page, `search the web for ${blockAllEngines("market overview")}`);
    const blocked = agentMessages(page, "The web search is blocked or failing right now.").last();
    await expect(blocked).toBeVisible({ timeout: 45_000 });
    await expect(blocked).not.toContainText("No results.");
    expect(session.cell.searchRequests.at(-1)).toMatchObject({
      tool: "ocw_web_search",
      status: 200,
      body: { status: "blocked_or_failing", results: [] },
    });
  } finally {
    await context.close();
    await session.close();
  }
});

async function verifySourceGroups(answer: Locator) {
  const sources = answer.getByTestId("ai-sources");
  const read = sources.getByTestId("ai-sources-read");
  const searched = sources.getByTestId("ai-sources-searched");
  await expect(read).toBeVisible({ timeout: 20_000 });
  await expect(searched).toBeVisible();
  expect(
    await sources
      .locator('[data-testid="ai-sources-read"],[data-testid="ai-sources-searched"]')
      .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-testid"))),
  ).toEqual(["ai-sources-read", "ai-sources-searched"]);
  await expect(read.getByTestId("ai-read-chip")).toHaveCount(4);
  for (const [outcome, name, label] of [
    ["read", "clara-campoamor.html", "127.0.0.1"],
    ["archived", "blocked-403", "archived"],
    ["blocked", "challenge.html", "blocked"],
    ["needs_browser", "js-only.html", "needs a browser"],
  ] as const) {
    const chip = read.locator(`[data-testid="ai-read-chip"][data-outcome="${outcome}"]`);
    await expect(chip).toContainText(label);
    await expect(chip).toHaveAttribute("href", fakeWebUrl(name));
    await expect(chip).toHaveAttribute("target", "_blank");
    await expect(chip).toHaveAttribute("rel", /noopener/u);
  }
  await expect(searched.getByTestId("ai-source-chip")).toHaveText("example.com");
  await expect(searched).not.toContainText("127.0.0.1");
  return sources;
}

test("Web on the plan keeps hosted search and groups four page outcomes before Searched, including on reload", async ({
  browser,
}, info) => {
  test.setTimeout(180_000);
  const session = await searchSession();
  try {
    await seedPlan(session.ana);
    const seen = await session.ana.post("/api/v1/me/model-credentials/chatgpt/welcome-seen");
    expect(seen.ok()).toBe(true);
    const { page, context } = await openAs(browser, searchActors.ana, info.project.name);
    try {
      await openNewAiChat(page);
      await expect(page.getByTestId("ai-model-chip")).toContainText("GPT-6 Astra");
      await page.getByTestId("ai-tools-button").click();
      const web = page.getByTestId("ai-tool-web-switch");
      await expect(web).toBeVisible();
      if ((await web.getAttribute("aria-checked")) !== "true") await web.click();
      await expect(web).toHaveAttribute("aria-checked", "true");
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("ai-tools-menu")).toBeHidden();
      // Two real tool invocations in one generation keep the per-call target cap of three.
      await sendAi(page, "Which of the four public sources could you read?");
      const answer = lastAssistant(page);
      await expect(answer).toHaveAttribute("data-status", "completed", { timeout: 90_000 });
      await expect(answer).toContainText("1 live page and 1 archived copy");
      await expect(answer).toContainText("1 blocked page");
      await expect(answer).toContainText("1 requires a browser");
      const sources = await verifySourceGroups(answer);
      await bothSearchWidths(page, async () => {
        await revealSearchAnchor(sources);
        await searchScreen(page, "ai-chat-read", '[data-testid="ai-sources"]', sources);
      });
      await page.reload();
      await verifySourceGroups(lastAssistant(page));
    } finally {
      await context.close();
    }
  } finally {
    await session.close();
  }
});
