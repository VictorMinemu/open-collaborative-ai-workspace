import { type APIRequestContext, expect, type Locator, type Page } from "@playwright/test";
import { RESEARCH_STATUS_LABELS, type ResearchPhase } from "../../packages/contracts/src/bot-tasks";
import {
  type ResearchDepth,
  type WebResearchSettingsPatch,
  WebResearchSettingsView,
} from "../../packages/contracts/src/web-research";
import { BASE_URL } from "./actors";
import { send } from "./agent-section";
import { taskCards } from "./bot-tasks";
import type { ResearchStep } from "./fake-cell-plugin";
import { organizationOf } from "./sandbox";
import { asSuperuser, superuserUrl } from "./superuser";

export { fakeWebUrl } from "./fake-cell-plugin";

/** Ask the loopback providers to return their own block signals. All fallback decisions stay on the server. */
export const blockAllEngines = (query: string) => `${query} zqblocked`;

export const WEB_SETTINGS = "/api/v1/web-research/settings";

export async function webSettings(api: APIRequestContext): Promise<WebResearchSettingsView> {
  const res = await api.get(WEB_SETTINGS);
  expect(res.ok(), `Read web settings (HTTP ${res.status()})`).toBe(true);
  return WebResearchSettingsView.parse(await res.json());
}

export async function patchWebSettings(
  api: APIRequestContext,
  patch: Omit<WebResearchSettingsPatch, "version">,
) {
  const { version } = await webSettings(api);
  const res = await api.patch(WEB_SETTINGS, { data: { ...patch, version } });
  expect(res.ok(), `Update web settings (HTTP ${res.status()})`).toBe(true);
  return webSettings(api);
}

export async function openWebSearchSettings(page: Page) {
  await page.goto(`${BASE_URL}/settings/web-search`);
  const settings = page.getByTestId("web-search-settings");
  await expect(settings.getByTestId("web-summary")).toBeVisible({ timeout: 20_000 });
  return settings;
}

/** Each hold is consumed by one scheduled API turn. A test can inspect realtime changes before releasing it. */
export function researchSteps() {
  const holds = new Map<ResearchStep, { arrived: () => void; wait: Promise<void>; release: () => void }>();
  return {
    hold(step: ResearchStep) {
      if (holds.has(step)) throw new Error(`Already holding ${step}`);
      const arrival = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      const release = () => {
        gate.resolve();
        holds.delete(step);
      };
      holds.set(step, { arrived: arrival.resolve, wait: gate.promise, release });
      return { reached: arrival.promise, release };
    },
    async beforeResearchStep(step: ResearchStep) {
      const hold = holds.get(step);
      if (!hold) return;
      hold.arrived();
      await hold.wait;
    },
    releaseAll() {
      for (const hold of holds.values()) hold.release();
    },
  };
}

export async function waitForResearchPhase(card: Locator, phase: ResearchPhase) {
  await expect(card.getByTestId("agent-card-status")).toHaveText(RESEARCH_STATUS_LABELS[phase], {
    timeout: 90_000,
  });
}

export async function startResearch(page: Page, question: string, depth: ResearchDepth = "deep") {
  const request = { deep: "research deeply", standard: "research", quick: "research quickly" }[depth];
  const cards = taskCards(page).filter({ has: page.getByText(question, { exact: true }) });
  const current = await cards.count();
  await send(page, `${request}: ${question}`);
  await expect(cards).toHaveCount(current + 1, { timeout: 30_000 });
  const card = cards.last();
  await expect(card.getByTestId("research-caption")).toBeVisible();
  return card;
}

export async function stopResearch(card: Locator) {
  const stop = card.getByTestId("task-stop");
  await expect(stop).toHaveAccessibleName(/^Stop research: /u);
  await stop.click();
  await waitForResearchPhase(card, "stopped");
  await expect(stop).toHaveCount(0);
}

/** Tighter than the shared CI guard. This fixture can only write to the disposable local database. */
export function assertIsolatedStatsDatabase(env: Readonly<Record<string, string | undefined>>) {
  const target = new URL(superuserUrl(env, () => undefined));
  if (target.pathname !== "/ocw_e2e" || !["localhost", "127.0.0.1", "[::1]"].includes(target.hostname))
    throw new Error("Provider statistics require the isolated ocw_e2e database on loopback");
}

/** Twelve blocked requests in the preceding six days of the seven-day window, leaving today's live traffic intact. */
export async function seedProviderStats(sam: APIRequestContext) {
  assertIsolatedStatsDatabase(process.env);
  const organizationId = await organizationOf(sam);
  const result = await asSuperuser(
    `INSERT INTO app.web_provider_stats (organization_id, day, provider, engine, calls, blocked)
     SELECT $1::uuid, current_date - n, 'duckduckgo', '', 2, 2
       FROM generate_series(1,6) AS days(n)
     ON CONFLICT (organization_id,day,provider,engine) DO UPDATE
       SET calls = web_provider_stats.calls + EXCLUDED.calls,
           blocked = web_provider_stats.blocked + EXCLUDED.blocked`,
    [organizationId],
  );
  expect(result.rowCount).toBe(6);
}
