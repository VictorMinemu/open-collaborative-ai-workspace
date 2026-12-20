import { expect, type Locator, type Page, test } from "@playwright/test";
import { SearchSettingsView } from "../../packages/contracts/src/search";
import {
  WEB_QUESTION_KINDS,
  type WebProviderId,
  WebResearchSettingsView,
} from "../../packages/contracts/src/web-research";
import { BASE_URL, openAs } from "../support/actors";
import { postAs } from "../support/chat";
import {
  bothSearchWidths,
  revealSearchAnchor,
  type SearchSession,
  searchActors,
  searchScreen,
  searchSession,
} from "../support/search";
import {
  blockAllEngines,
  openWebSearchSettings,
  patchWebSettings,
  seedProviderStats,
  WEB_SETTINGS,
  webSettings,
} from "../support/web-research";

test.describe.configure({ mode: "serial" });
let session: SearchSession;
const SEARCH_SETTINGS = "/api/v1/search/settings";
const webRoot = '[data-testid="web-search-settings"]';
const searchRoot = 'main:has([data-testid="search-meaning-status"])';

test.beforeAll(async () => {
  test.setTimeout(100_000);
  session = await searchSession();
});
test.afterAll(async () => {
  await session?.close();
});

const provider = (page: Page, id: WebProviderId) =>
  page.locator(`[data-testid="web-provider"][data-provider="${id}"]`);

async function capture(page: Page, name: string, anchor: Locator, root = webRoot, state?: string) {
  await bothSearchWidths(page, async () => {
    await revealSearchAnchor(anchor);
    await searchScreen(page, name, root, undefined, { state });
  });
}

/** Hold only the next poll while the two viewports inspect the same live progress. No response is synthesized. */
async function inspectProgress(page: Page, path: string, inspect: () => Promise<void>) {
  const gate = Promise.withResolvers<void>();
  const matches = (url: URL) => url.pathname === path;
  await page.route(matches, async (route) => {
    if (route.request().method() === "GET") await gate.promise;
    await route.continue();
  });
  try {
    await inspect();
  } finally {
    gate.resolve();
    // This page has one route. Drain its handler before removing interception, or Chromium can
    // resume the paused GET as the handler is still sending route.continue().
    await page.unrouteAll({ behavior: "wait" });
  }
}

async function askNova(query: string) {
  const { cell, ana, nova } = session;
  const before = cell.searchRequests.length;
  await postAs(ana, nova.dmId, `search the web for ${query}`);
  await cell.waitUntil(() => {
    const event = cell.searchRequests[before]?.eventId;
    return Boolean(event && cell.doneReports.some((d) => d.eventId === event && d.outcome === "replied"));
  }, 45_000);
  const result = cell.searchRequests[before];
  expect(result).toMatchObject({ tool: "ocw_web_search", sent: { queries: [query] }, status: 200 });
  if (!result?.body || !("results" in result.body)) throw new Error("Missing web search response");
  return result.body;
}

function enabledProviders(view: WebResearchSettingsView) {
  return Object.fromEntries(view.providers.map((p) => [p.id, p.enabled]));
}

async function saved(page: Page, act: () => Promise<unknown>) {
  const response = page.waitForResponse(
    (r) => new URL(r.url()).pathname === WEB_SETTINGS && r.request().method() === "PATCH",
  );
  await act();
  expect((await response).ok(), "Versioned settings update").toBe(true);
}

async function chooseFirst(page: Page, engine: "searxng" | "duckduckgo") {
  const select = page.getByTestId("web-first-engine");
  const label = engine === "searxng" ? "SearXNG" : "DuckDuckGo";
  await saved(page, async () => {
    if (await select.evaluate((el) => el.tagName === "SELECT")) await select.selectOption(engine);
    else {
      await select.click();
      await page.getByRole("option", { name: label, exact: true }).click();
    }
  });
  await expect.poll(async () => (await webSettings(session.sam)).firstEngine).toBe(engine);
}

// The only simulated settings states require a different server environment. Each starts with a real authorized GET.
async function withUnavailableState(
  page: Page,
  state: "web_off" | "not_set_up" | "unreachable",
  run: () => Promise<void>,
) {
  // Finish the previous document's live polls before installing the next environment.
  await page.goto("about:blank");
  const path = state === "web_off" ? WEB_SETTINGS : SEARCH_SETTINGS;
  const matches = (url: URL) => url.pathname === path;
  let changed = 0;
  await page.route(matches, async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const response = await route.fetch();
    expect(response.ok(), `Authorized read for ${state}`).toBe(true);
    const body: unknown = await response.json();
    if (state === "web_off") {
      const view = WebResearchSettingsView.parse(body);
      await route.fulfill({ response, json: { ...view, off: true } });
    } else {
      const view = SearchSettingsView.parse(body);
      await route.fulfill({ response, json: { ...view, meaning: { ...view.meaning, state } } });
    }
    changed++;
  });
  try {
    await run();
    expect(changed).toBeGreaterThan(0);
  } finally {
    await page.unrouteAll({ behavior: "wait" });
  }
}

test("Sam checks health and learned order, inspects blocked engines and leaves one provider enabled", async ({
  browser,
}, info) => {
  test.setTimeout(300_000);
  const { sam } = session;
  const original = await webSettings(sam);
  const before = enabledProviders(original);
  const { context, page } = await openAs(browser, searchActors.sam, info.project.name);
  try {
    // DuckDuckGo first in the default order makes its move after twelve blocked calls observable.
    await patchWebSettings(sam, {
      firstEngine: "duckduckgo",
      providers: { duckduckgo: true, searxng: true, wikipedia: true },
    });
    const topic = `headlines ${Date.now()}`;
    const reference = await askNova("Clara Campoamor");
    expect(reference.results[0]?.provider).toBe("wikipedia");
    const engines = await askNova(`${topic} zqengines`);
    expect(engines.providers).toContainEqual(
      expect.objectContaining({ provider: "searxng", engine: "bing", outcome: "blocked" }),
    );
    const unavailable = await askNova(blockAllEngines(topic));
    expect(unavailable.status).toBe("blocked_or_failing");
    await seedProviderStats(sam);
    const live = await webSettings(sam);
    expect(live.providers.find((p) => p.id === "duckduckgo")).toMatchObject({ moved: "down" });
    expect(live.order.learned.general).not.toEqual(live.order.default.general);

    const settings = await openWebSearchSettings(page);
    await expect(settings.getByTestId("web-summary")).toContainText("Last 7 days");
    await expect(settings.locator('[data-testid^="web-layer-"]')).toHaveCount(4);
    const layerOrder = await settings
      .locator('[data-testid^="web-layer-"]')
      .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-testid")));
    expect(layerOrder).toEqual([
      "web-layer-direct",
      "web-layer-model",
      "web-layer-engine",
      "web-layer-deferred",
    ]);
    const duck = provider(page, "duckduckgo");
    const sear = provider(page, "searxng");
    await expect(duck.getByTestId("web-provider-health").first()).toContainText(/\d+ blocked/u);
    await expect(duck.getByTestId("web-provider-moved")).toContainText("Moved to the end");
    await expect(
      settings.locator('[data-testid="web-provider"][data-state="resting"]').first(),
    ).toContainText("Resting until");
    await capture(page, "websearch", duck);
    const order = settings.getByTestId("web-order-view");
    await expect(order.getByRole("tab", { name: "Learned" })).toHaveAttribute("aria-selected", "true");
    await expect(settings.getByTestId("web-order-row")).toHaveCount(WEB_QUESTION_KINDS.length);
    const general = (name: "Learned" | "Default") =>
      settings
        .getByRole("tabpanel", { name, exact: true })
        .locator('[data-testid="web-order-row"][data-kind="general"]');
    await expect(general("Learned")).toContainText(/SearXNG.*DuckDuckGo/su);
    await capture(page, "websearch-order", order);
    await order.getByRole("tab", { name: "Default" }).click();
    await expect(general("Default")).toContainText(/DuckDuckGo.*SearXNG/su);
    await capture(page, "websearch-order", order, webRoot, "default");
    await order.getByRole("tab", { name: "Learned" }).click();

    const toggle = settings.getByTestId("web-engines-toggle");
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    const bing = settings.locator('[data-testid="web-engine"][data-engine="bing"]');
    await expect(bing).toContainText(/blocked/iu);
    await expect(settings.getByTestId("web-first-engine")).toBeVisible();
    await capture(page, "websearch-engines", toggle);
    await chooseFirst(page, "searxng");
    await chooseFirst(page, "duckduckgo");
    await expect(settings.getByTestId("web-layer-model")).toContainText(/model/iu);
    await expect(settings.getByTestId("web-layer-direct").getByTestId("web-deferred")).toHaveCount(1);
    await expect(settings.getByTestId("web-layer-deferred").getByTestId("web-deferred")).toHaveCount(3);
    await capture(page, "websearch-deferred", settings.getByTestId("web-layer-deferred"));

    // Last-provider protection covers every layer. Leave the two engines on before using the switch in the page.
    await patchWebSettings(sam, {
      providers: Object.fromEntries(live.providers.map((p) => [p.id, p.layer === "engines"])),
    });
    await openWebSearchSettings(page);
    const switchSear = sear.getByTestId("web-provider-switch");
    await expect(switchSear).toBeChecked();
    await saved(page, () => switchSear.click());
    await expect(switchSear).not.toBeChecked();
    await expect(duck.getByTestId("web-provider-switch")).toBeDisabled();
    await expect(duck).toContainText("Keep at least one provider on.");
    await capture(page, "websearch-not-set-up", duck);
    await saved(page, () => switchSear.click());
    await expect(switchSear).toBeChecked();
  } finally {
    await context.close();
    await patchWebSettings(sam, { providers: before, firstEngine: original.firstEngine });
  }
});

test("Sam reviews the off banner, runs the Spanish check, rejects an excessive limit and saves a valid one", async ({
  browser,
}, info) => {
  test.setTimeout(360_000);
  const { context, page } = await openAs(browser, searchActors.sam, info.project.name);
  const original = await webSettings(session.sam);
  try {
    await withUnavailableState(page, "web_off", async () => {
      await page.goto(`${BASE_URL}/settings/web-search`);
      const banner = page.getByTestId("web-off-banner");
      await expect(banner).toContainText("Web search is off on this server");
      await expect(page.getByTestId("web-provider-switch").first()).toBeDisabled();
      await capture(page, "websearch-off", banner);
    });
    const settings = await openWebSearchSettings(page);
    await expect(settings.getByTestId("web-off-banner")).toHaveCount(0);
    const run = settings.getByTestId("web-eval-run");
    const started = page.waitForResponse(
      (r) => new URL(r.url()).pathname === "/api/v1/web-research/eval" && r.request().method() === "POST",
    );
    await run.click();
    expect((await started).ok()).toBe(true);
    const running = settings.getByTestId("web-eval-running");
    await expect(running).toBeVisible({ timeout: 15_000 });
    await inspectProgress(page, "/api/v1/web-research/eval/latest", async () => {
      await expect(run).toBeDisabled();
      await expect(running).toContainText(/Question \d+ of 50/u);
      await capture(page, "websearch-eval", running, webRoot, "running");
    });
    const result = settings.getByTestId("web-eval-result");
    await expect(result).toContainText(/of 50 questions/iu, { timeout: 210_000 });
    await expect(running).toHaveCount(0);
    await expect(settings.getByText("By kind", { exact: true }).first()).toBeVisible();
    await expect(settings.getByText("By provider", { exact: true }).first()).toBeVisible();
    await capture(page, "websearch-eval", result);

    const input = settings.getByTestId("research-limit-deep-searches");
    const maximum = original.research.maxima.deep.searches;
    const save = settings.getByTestId("research-limits-save");
    await input.fill(String(maximum + 1));
    await input.blur();
    await expect(input).toHaveAttribute("aria-invalid", "true");
    await expect(settings).toContainText(`Can't be more than ${maximum}.`);
    await expect(save).toBeDisabled();
    await capture(page, "websearch-limits", input);
    const next = original.research.limits.deep.searches === maximum ? maximum - 1 : maximum;
    await input.fill(String(next));
    await expect(save).toBeEnabled();
    await saved(page, () => save.click());
    await expect.poll(async () => (await webSettings(session.sam)).research.limits.deep.searches).toBe(next);
    await page.reload();
    await expect(input).toHaveValue(String(next));

    // A second session saves while Sam is drafting. The real stale PATCH must fail and reload that session's value.
    const draft = next - 1;
    const concurrent = next - 2;
    await input.fill(String(draft));
    await expect(save).toBeEnabled();
    const limits = original.research.limits;
    const winner = await patchWebSettings(session.sam, {
      researchLimits: { ...limits, deep: { ...limits.deep, searches: concurrent } },
    });
    const rejected = page.waitForResponse(
      (r) => new URL(r.url()).pathname === WEB_SETTINGS && r.request().method() === "PATCH",
    );
    await save.click();
    expect((await rejected).status()).toBe(409);
    await expect(page.getByText("Someone else saved these settings first.").first()).toBeVisible();
    await expect(input).toHaveValue(String(concurrent));
    await expect(save).toBeDisabled();
    expect(await webSettings(session.sam)).toMatchObject({
      version: winner.version,
      research: { limits: { deep: { searches: concurrent } } },
    });
  } finally {
    await context.close();
    await patchWebSettings(session.sam, { researchLimits: original.research.limits });
  }
});

test("Sam reindexes meaning search, checks both unavailable states and follows the bot policy link", async ({
  browser,
}, info) => {
  test.setTimeout(230_000);
  const { context, page } = await openAs(browser, searchActors.sam, info.project.name);
  try {
    const searchUrl = `${BASE_URL}/settings/search`;
    await page.goto(searchUrl);
    const status = page.getByTestId("search-meaning-status");
    await expect(status).toHaveAttribute("data-state", "working", { timeout: 30_000 });
    await expect(status).toContainText("Embeddings");
    await expect(status).toContainText("intfloat/multilingual-e5-small");
    await expect(status).toContainText("cross-encoder/mmarco-mMiniLMv2-L12-H384-v1");
    for (const corpus of ["messages", "cards", "files", "memory"]) {
      const row = page.locator(`[data-testid="search-corpus"][data-corpus="${corpus}"]`);
      await expect(row).toContainText(/\d+ of \d+/u);
    }
    await expect(page.getByTestId("search-rate-limit")).toContainText(/\d+/u);
    const reindex = page.getByTestId("search-reindex");
    await expect(reindex).toBeEnabled({ timeout: 90_000 });
    await reindex.click();
    const dialog = page.getByTestId("search-reindex-dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Keep current index" })).toBeFocused();
    await capture(page, "searchsettings-reindex", dialog, '[data-testid="search-reindex-dialog"]');
    const accepted = page.waitForResponse(
      (r) => new URL(r.url()).pathname === "/api/v1/search/reindex" && r.request().method() === "POST",
    );
    await dialog.getByTestId("search-reindex-confirm").click();
    expect((await accepted).status()).toBe(202);
    await expect(dialog).toBeHidden();
    const progress = page.getByTestId("search-backfill");
    await expect(progress).toBeVisible({ timeout: 20_000 });
    await inspectProgress(page, SEARCH_SETTINGS, async () => {
      await expect(progress.getByRole("progressbar", { name: "Indexing earlier items" })).toHaveAttribute(
        "aria-valuetext",
        /[\d,]+ of [\d,]+ items/u,
      );
      await expect(reindex).toBeDisabled();
      const scrollRegion = page.getByRole("region", { name: "Search settings", exact: true });
      await expect(scrollRegion).toHaveAttribute("tabindex", "0");
      await scrollRegion.focus();
      await expect(scrollRegion).toBeFocused();
      await capture(page, "searchsettings-working", progress, searchRoot);
    });

    for (const state of ["not_set_up", "unreachable"] as const) {
      await withUnavailableState(page, state, async () => {
        const [settings] = await Promise.all([
          page.waitForResponse(
            (r) => new URL(r.url()).pathname === SEARCH_SETTINGS && r.request().method() === "GET",
          ),
          page.goto(searchUrl),
        ]);
        const view = SearchSettingsView.parse(await settings.json());
        expect(view.meaning.state).toBe(state);
        await expect(status).toHaveAttribute("data-state", state);
        if (state === "not_set_up") {
          await expect(progress).toHaveCount(0);
          await expect(status.getByTestId("search-setup-link")).toBeVisible();
          await expect(status).toContainText("OCW_EMBEDDINGS_URL");
          await expect(reindex).toBeDisabled();
        } else {
          await expect(status).toContainText("Can't reach the service");
          await expect(status).toContainText("Search uses words only");
          if (view.backfill && view.backfill.done < view.backfill.total) {
            await expect(progress).toContainText("Paused:");
          }
        }
        await capture(
          page,
          "searchsettings-off",
          status,
          searchRoot,
          state === "unreachable" ? state : undefined,
        );
      });
    }

    await page.goto(`${BASE_URL}/settings/bot-policy`);
    const policy = page.getByTestId("policy-web-search");
    const link = page.getByTestId("policy-web-search-link");
    await expect(policy).toBeVisible();
    await expect(link).toHaveAttribute("href", "/settings/web-search");
    for (const provider of ["duckduckgo", "searxng"])
      await expect(page.getByTestId(`policy-search-${provider}`)).toHaveCount(0);
    await capture(page, "botpolicy-websearch", policy, '[data-testid="policy-web-search"]');
    await link.click();
    await expect(page).toHaveURL(`${BASE_URL}/settings/web-search`);
    await expect(page.getByTestId("web-search-settings")).toBeVisible();
  } finally {
    await context.close();
  }
});

test("Mia has neither settings entry nor access to either administration route", async ({
  browser,
}, info) => {
  test.setTimeout(90_000);
  const { context, page } = await openAs(browser, searchActors.mia, info.project.name);
  try {
    await page.goto(`${BASE_URL}/settings`);
    if (info.project.name === "mobile") await page.getByTestId("mobile-nav-trigger").click();
    await expect(page.getByTestId("settings-nav-profile").filter({ visible: true })).toBeVisible();
    for (const path of ["web-search", "search"]) {
      await expect(page.locator(`a[href="/settings/${path}"]`)).toHaveCount(0);
    }
    for (const route of [WEB_SETTINGS, SEARCH_SETTINGS, "/api/v1/web-research/eval/latest"]) {
      const response = await session.mia.get(route);
      expect(response.status(), `Member access to ${route}`).toBe(403);
    }
    for (const route of ["/api/v1/search/reindex", "/api/v1/web-research/eval"]) {
      const response = await session.mia.post(route, { data: {} });
      expect(response.status(), `Member starting ${route}`).toBe(403);
    }
    for (const path of ["web-search", "search"]) {
      await page.goto(`${BASE_URL}/settings/${path}`);
      const heading = path === "search" ? "You can't manage search" : "You can't manage web search";
      await expect(page.getByRole("heading", { name: heading, exact: true })).toBeVisible();
      await expect(page.getByText("Ask an admin of your organization.")).toBeVisible();
      await expect(page.getByTestId("web-search-settings")).toHaveCount(0);
      await expect(page.getByTestId("search-meaning-status")).toHaveCount(0);
    }
  } finally {
    await context.close();
  }
});
