import { type APIRequestContext, type Browser, expect, type Page, test } from "@playwright/test";
import { ADMIN } from "../tests/env";
import { apiAs, BASE_URL, openAs, SAM } from "./actors";
import { heldTurn } from "./agent-dock";
import { freshNamedAgent, samApi, screenChecks, startCell } from "./agent-section";
import { waitBotReady } from "./automations";
import type { FakeCellOptions, FakeCellPlugin, MentionPayload } from "./fake-cell-plugin";
import { captureReview } from "./layout";

export async function skipInterview(api: APIRequestContext, id: string) {
  const result = await api.post(`/api/v1/agents/${id}/onboarding`, { data: { action: "skip" } });
  expect(result.ok(), "skip the personal agent interview").toBe(true);
}

export async function botChat(browser: Browser, options: Partial<FakeCellOptions> = {}) {
  const admin = await apiAs(ADMIN);
  const { sam, samId } = await samApi();
  const nova = await freshNamedAgent(sam, samId, "Nova", "rose");
  await skipInterview(sam, nova.id);
  const held = new Set<string>([nova.id]);
  const cell = await startCell({ holdAgents: held, afterStop: true, ...options });
  await waitBotReady(sam, nova.id);
  const { context, page } = await openAs(browser, SAM, test.info().project.name);
  const goto = async () => {
    await page.goto(`${BASE_URL}/agent/${nova.id}/c/${nova.dmId}`);
    await expect(page.getByTestId("composer")).toBeVisible();
  };
  return {
    admin,
    sam,
    samId,
    nova,
    held,
    cell,
    page,
    context,
    goto,
    finish: async () => {
      await context.close();
      await cell.stop();
      await sam.dispose();
      await admin.dispose();
    },
  };
}

export function mentionsOf(cell: FakeCellPlugin, id: string) {
  return cell.events
    .filter((e) => e.type === "agent.mention.v1")
    .map((e) => e.data as unknown as MentionPayload)
    .filter((m) => m.agent.id === id);
}
export async function sendText(page: Page, text: string, key = "Enter") {
  const box = page.getByTestId("composer");
  await box.fill(text);
  await box.press(key);
}
export async function holdFirst(f: Awaited<ReturnType<typeof botChat>>, body: string) {
  await f.goto();
  await sendText(f.page, body);
  const turn = await heldTurn(f.cell, f.nova.id, body);
  await expect(f.page.getByTestId("composer-queue")).toBeVisible();
  return turn;
}

export async function review(page: Page, screen: string, root: string, touch = root) {
  const width = page.viewportSize()?.width;
  for (const theme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: theme });
    await screenChecks(page, `${screen} ${theme}`, { root, touch });
  }
  await page.emulateMedia({ colorScheme: "light" });
  await captureReview(page, `0733-${screen}-${width}`);
}
export const chatRoot = '[data-testid="agent-section"]';
export const queueStrip = '[data-testid="queue-strip"]';
