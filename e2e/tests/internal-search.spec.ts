import { expect, type Locator, type Page } from "@playwright/test";
import {
  SearchCardsResult,
  SearchFilesResult,
  SearchMemoryResult,
  SearchMessagesResult,
  SearchOverview,
} from "../../packages/contracts/src/search";
import { BASE_URL, openAs } from "../support/actors";
import { agentMessages, send } from "../support/agent-section";
import { messageRow } from "../support/chat";
import { test } from "../support/keys-test";
import {
  bothSearchWidths,
  canary,
  openPalette,
  openSearchKind,
  type SearchSession,
  type SearchWorldE2E,
  searchActors,
  searchScreen,
  searchSession,
  seedSearchWorldE2E,
  waitForMeaningIndexed,
} from "../support/search";

test.describe.configure({ mode: "serial" });
let session: SearchSession;
let world: SearchWorldE2E;
const paletteRoot = '[data-testid="search-palette"]';
const pageRoot = 'main:has([data-testid="search-kinds"])';

test.beforeAll(async ({ privateOutput: _privateOutput }) => {
  test.setTimeout(240_000);
  session = await searchSession();
  world = await seedSearchWorldE2E(session);
  await waitForMeaningIndexed(session.ana, world);
});

test.afterAll(async ({ privateOutput: _privateOutput }) => {
  try {
    if (world) await session.sam.delete(`/api/v1/agents/${world.scout.id}`);
  } finally {
    await session?.close();
  }
});

async function noPrivateRows(page: Page, palette: Locator) {
  for (const token of Object.values(canary)) {
    const sent = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return (
        url.pathname === "/api/v1/search" &&
        url.searchParams.get("q") === token &&
        response.request().method() === "GET"
      );
    });
    await palette.getByTestId("search-input").fill(token);
    const res = await sent;
    expect(res.ok(), `Search for ${token} completed`).toBe(true);
    const data = SearchOverview.parse(await res.json());
    for (const rows of [
      data.messages,
      data.cards,
      data.files,
      data.memory,
      data.bestMatches,
      data.people,
      data.channels,
      data.aiChats,
      data.agentChats,
    ])
      expect(rows ?? [], `No result for ${token}`).toHaveLength(0);
    await expect(palette.getByTestId("search-empty")).toContainText(token);
    await expect(palette.getByTestId("search-result")).toHaveCount(0);
  }
}

async function keyboardJourney(page: Page, palette: Locator) {
  const rows = palette.getByTestId("search-result");
  const input = palette.getByTestId("search-input");
  const keys = await rows.evaluateAll((nodes) =>
    nodes.map((node) => ({
      key: node.getAttribute("data-id") ?? node.getAttribute("data-message-id"),
      kind: node.getAttribute("data-kind"),
    })),
  );
  const keysWithId = keys.filter((item) => item.key).map((item) => `${item.kind}/${item.key}`);
  expect(new Set(keysWithId).size, "Best matches never repeat below").toBe(keysWithId.length);
  const target = keys.findIndex((item) => item.kind === "message" && item.key === world.message.id);
  expect(target).toBeGreaterThanOrEqual(0);
  // Compare to the DOM order, including each section boundary and wraparound.
  for (let i = 0; i < keys.length; i++) {
    await expect(rows.nth(i)).toHaveAttribute("aria-selected", "true");
    await expect(input).toBeFocused();
    await input.press("ArrowDown");
  }
  await expect(rows.first()).toHaveAttribute("aria-selected", "true");
  await input.press("ArrowUp");
  await expect(rows.last()).toHaveAttribute("aria-selected", "true");
  for (let i = 0; i <= target; i++) await input.press("ArrowDown");
  await expect(rows.nth(target)).toHaveAttribute("aria-selected", "true");
  await input.press("Enter");
  await expect(palette).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`/chat/${world.ventas.id}\\?m=${world.message.id}`));
  await expect(messageRow(page, world.message.id)).toHaveAttribute("data-highlighted", "true");
}

test("the palette ranks mixed results, preserves keyboard order and excludes each positively seeded private record", async ({
  browser,
}) => {
  test.setTimeout(220_000);
  for (const project of ["desktop", "mobile"] as const) {
    const { context, page } = await openAs(browser, searchActors.ana, project);
    try {
      const palette = await openPalette(page);
      const input = palette.getByTestId("search-input");
      await expect(palette).toContainText("Messages, files, memory, people and channels you can open.");
      await searchScreen(page, "palette-empty", paletteRoot, palette, { state: "hint" });
      await input.fill(world.empty);
      await expect(palette.getByTestId("search-empty")).toContainText(`No results for “${world.empty}”`);
      await expect(palette.getByTestId("search-meaning-note")).toHaveCount(0);
      await searchScreen(page, "palette-empty", paletteRoot, palette);
      await noPrivateRows(page, palette);
      await input.fill(world.onlyMessage);
      await expect(palette.locator(`[data-message-id="${world.lone.id}"]`)).toBeVisible();
      await expect(palette.getByTestId("search-section-best")).toHaveCount(0);
      await expect(palette.getByTestId("search-result")).toHaveCount(1);
      await searchScreen(page, "palette-messages-only", paletteRoot, palette);
      await input.fill(world.query);
      for (const section of ["best", "cards", "files", "memory"])
        await expect(palette.getByTestId(`search-section-${section}`)).toBeVisible({ timeout: 15_000 });
      const best = palette.getByTestId("search-section-best");
      await expect(best).toHaveAccessibleName("Best matches");
      const kinds = await best
        .getByTestId("search-result")
        .evaluateAll((rows) => rows.map((row) => row.getAttribute("data-kind")));
      expect(kinds.length).toBeLessThanOrEqual(3);
      expect(new Set(kinds).size).toBeGreaterThanOrEqual(2);
      await expect(palette.getByTestId("search-meaning-note")).toContainText("Includes meaning matches");
      await expect(palette.getByTestId("search-see-all")).toContainText(world.query);
      await searchScreen(page, "palette-best", paletteRoot, palette);
      await keyboardJourney(page, palette);
    } finally {
      await context.close();
    }
  }
});

test("kind routes exclude the same canaries as the palette, including every private-channel corpus", async () => {
  test.setTimeout(75_000);
  const kinds = {
    cards: SearchCardsResult,
    files: SearchFilesResult,
    messages: SearchMessagesResult,
    memory: SearchMemoryResult,
  };
  for (const token of Object.values(canary)) {
    for (const [kind, schema] of Object.entries(kinds)) {
      const result = await session.ana.get(`/api/v1/search/${kind}`, { params: { q: token } });
      expect(result.ok(), `Search ${kind}`).toBe(true);
      expect(schema.parse(await result.json()).hits, `${kind} results for ${token}`).toEqual([]);
    }
  }
});

async function lastWeek(page: Page) {
  await page.getByTestId("filter-date").click();
  await page.getByTestId("date-7d").click();
  await expect(page.getByTestId("filter-date")).toContainText("Last 7 days");
  await expect(page).toHaveURL(/[?&]after=\d{4}-\d{2}-\d{2}/u);
}

async function phoneFilters(page: Page) {
  const kinds = page.getByTestId("search-kinds");
  const scroll = await kinds.evaluate((el) => ({
    client: el.clientWidth,
    scroll: el.scrollWidth,
    overflow: getComputedStyle(el).overflowX,
  }));
  expect(scroll.scroll).toBeGreaterThan(scroll.client);
  expect(["auto", "scroll"]).toContain(scroll.overflow);
  const cards = page.getByTestId("search-kind-cards");
  await cards.focus();
  await cards.press("End");
  const last = page.getByTestId("search-kind-ai_chats");
  await expect(last).toBeFocused();
  await expect(last).toHaveAttribute("aria-checked", "true");
  await expect(last).toBeInViewport();
  await cards.click();
  await page.getByTestId("filter-date").click();
  await page.getByTestId("date-custom").click();
  const sheet = page.getByTestId("date-range-dialog");
  await expect(sheet).toBeVisible();
  await expect(sheet).toContainText("Custom date range");
  const box = await sheet.boundingBox();
  expect(box).not.toBeNull();
  expect(
    Math.abs((box?.y ?? 0) + (box?.height ?? 0) - (page.viewportSize()?.height ?? 0)),
    "The phone date sheet meets the bottom edge",
  ).toBeLessThanOrEqual(16);
  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
}

test("Cards, Files, Memory and People use the applicable filters, including a phone range sheet and an empty state", async ({
  browser,
}) => {
  test.setTimeout(220_000);
  for (const project of ["desktop", "mobile"] as const) {
    const { context, page } = await openAs(browser, searchActors.ana, project);
    try {
      const cards = await openSearchKind(page, "cards", world.query);
      await expect(cards.first()).toBeVisible();
      if (project === "mobile") await phoneFilters(page);
      await page.getByTestId("filter-in").click();
      const picker = page.getByTestId("picker-in");
      await picker.getByRole("textbox").fill(world.board.name);
      await picker.locator(`[data-option-id="${world.board.id}"]`).click();
      await expect(page).toHaveURL(new RegExp(`[?&]in=${world.board.id}`));
      await lastWeek(page);
      await expect(cards.first()).toContainText(world.board.name);
      await expect(cards.first()).toHaveAttribute("data-kind", "card");
      await searchScreen(page, "search-cards", pageRoot);
      // A kind that cannot take In drops the board, retaining the date and text.
      await page.getByTestId("search-kind-memory").click();
      await expect(page).not.toHaveURL(/[?&]in=/u);
      await expect(page.getByTestId("filter-date")).toContainText("Last 7 days");
      await expect(page.getByTestId("filter-in")).toHaveCount(0);
      await expect(page.getByTestId("filter-from")).toHaveCount(0);
      await expect(page.locator('[data-testid="search-page-hit"][data-kind="memory"]').first()).toContainText(
        "vendors",
      );
      await searchScreen(page, "search-memory", pageRoot);
      await openSearchKind(page, "files", world.query);
      const file = (id: string) =>
        page.locator(`[data-testid="search-page-hit"][data-kind="file"][data-id="${id}"]`);
      await expect(file(world.saved.id)).toContainText("Saved");
      await expect(file(world.meaningFile.attachmentId)).toContainText(world.ventas.name);
      await expect(page.getByTestId("search-meaning-note")).toContainText("Includes meaning matches");
      await searchScreen(page, "search-files", pageRoot);
      await openSearchKind(page, "people", "Mia");
      await expect(
        page
          .getByTestId("search-page-hit")
          .filter({ hasText: searchActors.mia.name })
          .getByTestId("search-person-message"),
      ).toBeVisible();
      await expect(page.getByTestId("filter-date")).toHaveCount(0);
      await searchScreen(page, "search-people", pageRoot);
      await openSearchKind(page, "files", world.empty);
      // Selecting the range can cancel the initial request. Only the filtered response proves this state.
      const [filtered] = await Promise.all([
        page.waitForResponse((response) => {
          const url = new URL(response.url());
          return (
            url.pathname === "/api/v1/search/files" &&
            url.searchParams.get("q") === world.empty &&
            url.searchParams.has("after")
          );
        }),
        lastWeek(page),
      ]);
      expect(filtered.status()).toBe(200);
      expect(SearchFilesResult.parse(await filtered.json()).hits).toEqual([]);
      await expect(page.getByTestId("search-results-empty")).toContainText("No files match");
      const clear = page.getByTestId("search-clear-filters");
      await expect(clear).toBeVisible();
      await searchScreen(page, "search-kind-empty", pageRoot);
      await clear.click();
      await expect(page).not.toHaveURL(/[?&]after=/u);
      await expect(page.getByTestId("search-page-input")).toHaveValue(world.empty);
      await expect(clear).toHaveCount(0);
    } finally {
      await context.close();
    }
  }
});

test("one throttled request keeps the query and retries against the actual search route", async ({
  browser,
}, info) => {
  test.setTimeout(100_000);
  const { context, page } = await openAs(browser, searchActors.ana, info.project.name);
  try {
    let requests = 0;
    await page.route(
      (url) => url.pathname === "/api/v1/search/messages" && url.searchParams.get("q") === world.onlyMessage,
      async (route) => {
        requests++;
        await route.fulfill({
          status: 429,
          json: { error: { code: "rate_limited", message: "Too many requests" } },
        });
      },
      { times: 1 },
    );
    await openSearchKind(page, "messages", world.onlyMessage);
    await expect(
      page.getByText("Too many searches in a short time. Wait a moment and try again."),
    ).toBeVisible();
    await bothSearchWidths(page, () => searchScreen(page, "search-rate-limited", pageRoot));
    expect(requests).toBe(1);
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(
      page.locator(`[data-testid="search-page-hit"][data-message-id="${world.lone.id}"]`),
    ).toBeVisible();
  } finally {
    await context.close();
  }
});

test("Scout reports the single item only Ana can read without posting its contents in ventas", async ({
  browser,
}, info) => {
  test.setTimeout(80_000);
  const { context, page } = await openAs(browser, searchActors.ana, info.project.name);
  try {
    await page.goto(`${BASE_URL}/chat/${world.ventas.id}`);
    await send(page, `@${world.scout.username} search the workspace for ${world.anaOnly}`);
    await expect
      .poll(
        () =>
          session.cell.searchRequests.find((r) => r.tool === "ocw_search" && r.sent.query === world.anaOnly)
            ?.body,
        { timeout: 30_000 },
      )
      .toMatchObject({ hidden: 1 });
    const row = page
      .getByTestId("message")
      .filter({ hasText: `search the workspace for ${world.anaOnly}` })
      .first();
    const root = await row.getAttribute("data-message-id");
    expect(root).toBeTruthy();
    await page.goto(`${BASE_URL}/chat/${world.ventas.id}?thread=${root}`);
    const reply = agentMessages(page, "1 hidden because not everyone here can read them").last();
    await expect(reply).toBeVisible({ timeout: 30_000 });
    await expect(reply).not.toContainText("Confidential decision");
    for (const token of Object.values(canary)) await expect(reply).not.toContainText(token);
  } finally {
    await context.close();
  }
});
