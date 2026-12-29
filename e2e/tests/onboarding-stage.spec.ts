import { expect, type Page, test } from "@playwright/test";
import { BASE_URL, openAs, SAM } from "../support/actors";
import { messagesOf, removePersonalAgents, samApi, startCell, tagOf } from "../support/agent-section";
import type { FakeCellPlugin } from "../support/fake-cell-plugin";
import { captureReview } from "../support/layout";
import { answerInterview } from "../support/onboarding";

/**
 * Phase 35 (D-01, D-02, D-03, D-05; POS-01, POS-02, POS-05; UI-SPEC § 1): the onboarding stage at
 * `/agent/<botId>/welcome`, in the desktop and mobile projects. The tracer: Sam without a personal agent taps "Set up my
 * Alter" on the hero, lands on the stage (no "is ready" toast), reads the interview's first message as the lead over the
 * fog, answers in the stage's composer, reads the next message as the new lead, and Exit lands in the interview's chat,
 * where the whole exchange is and the interview strip still shows. The fake cell answers the interview's turns in plain
 * words (spec-local, after onboarding.spec.ts's `interviewCell`). Plans 07, 10 and 13 extend this spec; the immersive
 * frame is plan 05's and is proven in plan 13.
 */

test.describe.configure({ mode: "serial" });

const Q1 =
  "Hi Sam. A few questions so I can help you better. What does a normal working day look like for you?";
const Q2 = "Thanks. Which three things take most of your time each week?";
const A1 = "Code reviews in the morning and planning with the team after lunch.";

const WAIT = { timeout: 30_000 };
const STAGE_URL = /\/agent\/([0-9a-f-]{36})\/welcome$/;
const CHAT_URL = /\/agent\/([0-9a-f-]{36})\/c\/([0-9a-f-]{36})$/;

/**
 * A fake cell answering interview turn n of each agent with `script[n]` in plain words (no tool calls) and every other
 * turn with a short reply. The reply text is looked up by the turn's event id, which the interview hook recorded.
 */
async function interviewCell(script: readonly string[]): Promise<FakeCellPlugin> {
  const hook = answerInterview(script.map(() => ({ calls: [] })));
  const counts = new Map<string, number>();
  const turnOf = new Map<string, number>();
  return startCell({
    onboardingAnswer: (m) => {
      const n = counts.get(m.agent.id) ?? 0;
      counts.set(m.agent.id, n + 1);
      turnOf.set(m.eventId, n);
      return hook(m);
    },
    replyText: (m) => {
      const n = turnOf.get(m.eventId);
      const said = n === undefined ? undefined : script[n];
      return said ?? "Thanks, noted.";
    },
  });
}

/** Holds the fog's drift so a screenshot is one deterministic frame (as proactive-onboarding.spec.ts does). */
async function holdFog(page: Page, held: boolean): Promise<void> {
  await page.locator('[data-testid="fog-background"]').evaluateAll((els, off) => {
    for (const el of els) el.setAttribute("data-motion", off ? "off" : "on");
  }, held);
}

/** The stage's review screenshot at the project's width, plus 360 in the mobile project (no-op unless asked). */
async function captureStage(page: Page, name: string, project: string): Promise<void> {
  await holdFog(page, true);
  await captureReview(page, `${name}-${tagOf(project)}`);
  if (project === "mobile") {
    const viewport = page.viewportSize();
    await page.setViewportSize({ width: 360, height: 640 });
    await captureReview(page, `${name}-360`);
    if (viewport) await page.setViewportSize(viewport);
  }
  await holdFog(page, false);
}

test("the hero opens the stage, an answer there moves the lead, and Exit lands in the chat with the whole exchange", async ({
  browser,
}, info) => {
  test.setTimeout(180_000);
  const { sam: api, samId } = await samApi();
  await removePersonalAgents(api, samId);
  const cell = await interviewCell([Q1, Q2]);
  const sam = await openAs(browser, SAM, info.project.name);
  try {
    const { page } = sam;
    await page.goto(`${BASE_URL}/agent`);
    await expect(page.getByTestId("agent-empty")).toHaveAttribute("data-case", "create");

    // ---- One tap: the stage, never the chat, and no "is ready" toast
    await page.getByTestId("onboarding-start").click();
    await expect(page).toHaveURL(STAGE_URL, { timeout: 15_000 });
    const stage = page.getByTestId("onboarding-stage");
    await expect(stage).toBeVisible();
    await expect(stage).toHaveAttribute("data-fog-stage", "");
    await expect(stage.locator('[data-testid="fog-background"][data-variant="hero"]')).toHaveCount(1);
    await expect(page.getByText(/is ready\. Let's start in the chat\./)).toHaveCount(0);
    await expect(page.getByTestId("agent-chat-list")).toHaveCount(0);
    await expect(stage.getByRole("heading", { level: 2, name: "Set up your Alter" })).toBeAttached();
    await expect(page.getByTestId("stage-exit")).toHaveAccessibleName("Exit and continue later");
    const botId = STAGE_URL.exec(new URL(page.url()).pathname)?.[1] ?? "";

    // ---- The interview's first turn is the lead
    const lead = page.getByTestId("stage-lead");
    await expect(lead).toHaveText(Q1, WAIT);
    await expect(stage).toHaveAttribute("data-state", "step");
    await expect(lead).toHaveAttribute("data-size", "display");
    await captureStage(page, "0035-stage-step", info.project.name);

    // ---- An answer in the stage's composer: the next turn becomes the lead
    const composer = page.getByTestId("composer");
    await expect(composer).toHaveAttribute("placeholder", "Type or dictate your answer");
    await composer.click();
    await composer.fill(A1);
    await composer.press("Enter");
    await expect(lead).toHaveText(Q2, WAIT);
    await expect(page.getByTestId("stage-echo")).toHaveCount(0);

    // ---- A reload restores the same step from the server
    await page.reload();
    await expect(page.getByTestId("stage-lead")).toHaveText(Q2, WAIT);

    // ---- Exit: the interview keeps running and the chat holds both messages and the answer
    await page.getByTestId("stage-exit").click();
    await expect(page).toHaveURL(CHAT_URL, { timeout: 15_000 });
    const [, chatBot, dmId] = CHAT_URL.exec(new URL(page.url()).pathname) ?? [];
    expect(chatBot, "the chat of the stage's agent").toBe(botId);
    const said = page.locator('[data-testid="message"]');
    await expect(said.filter({ hasText: Q1 })).toHaveCount(1, WAIT);
    await expect(said.filter({ hasText: A1 })).toHaveCount(1);
    await expect(said.filter({ hasText: Q2 })).toHaveCount(1);
    await expect(page.getByTestId("interview-strip")).toBeVisible();

    const row = await api.get(`/api/v1/agents/${botId}/onboarding`);
    expect(row.ok()).toBe(true);
    expect(await row.json()).toMatchObject({ status: "running", conversationId: dmId });
    const bodies = (await messagesOf(api, dmId ?? "")).map((m) => m.body);
    for (const text of [Q1, A1, Q2]) expect(bodies, `the chat holds "${text}"`).toContain(text);
  } finally {
    await sam.context.close();
    await cell.stop();
    await api.dispose();
  }
});
