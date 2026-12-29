import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import type { ProfileSectionsValue } from "../../packages/contracts/src/memory";
import { openAs, SAM } from "../support/actors";
import { removePersonalAgents, samApi, startCell, tagOf } from "../support/agent-section";
import { cellToken, openPersonalAgentChat } from "../support/bot-tools";
import type { FakeCellPlugin } from "../support/fake-cell-plugin";
import { captureReview } from "../support/layout";
import { answerInterview, freshInterviewAgent, type InterviewStep } from "../support/onboarding";
import { resetTour, tourState } from "../support/tour";

/**
 * Phase 35 (D-05, D-06, D-07, D-11, D-17; POS-05, POS-06; UI-SPEC § 3.2, § 3.4, § 4.1): the chat side of the onboarding
 * stage, in the desktop and mobile projects.
 * - The interview chat's strip offers "Continue where I left off", which opens `/agent/<id>/welcome` at the same step
 *   (the first turn's question card). The chat is opened by its own URL, which the D-17 gate keeps reachable while the
 *   interview runs.
 * - A profile proposed and saved in the chat, with no stored tour, shows one toast offering the tour and never opens the
 *   tour by itself; "Take the tour" starts it at step 1 and Esc closes it.
 * Nothing here uses the strip's Skip (D-16): plan 24 removes it.
 */

test.describe.configure({ mode: "serial" });

test.beforeEach(() => {
  test.skip(!cellToken(), "OCW_CELL_TOKEN is not configured");
});

const WAIT = { timeout: 30_000 };
const STAGE_URL = /\/agent\/([0-9a-f-]{36})\/welcome$/;
const ASK = "Where do most of your working hours go?";
const ASK_OPTIONS = ["Meetings", "Deep work"];
const OFFER = "Profile saved. Want a quick look around?";

const SECTIONS: ProfileSectionsValue = {
  whoYouAre: "Sam Ortega, developer on the platform team.",
  whatYouDo: "Reviews code in the morning and plans the sprint with the team after lunch.",
  toolsYouUse: "GitHub, Linear and the terminal.",
  howToTalkToYou: "Short and direct.",
};

/** A fake cell answering interview turn n of each agent with `script[n]` and every other turn with a short reply. */
async function interviewCell(script: readonly InterviewStep[]): Promise<FakeCellPlugin> {
  return startCell({ onboardingAnswer: answerInterview(script), replyText: () => "Thanks, noted." });
}

/** A frame with whatever toasts show (captureReview waits them out), outside the repo and only when asked. */
async function captureWithToast(page: Page, name: string): Promise<void> {
  const dir = process.env.OCW_E2E_SCREENSHOT_DIR;
  if (!dir) return;
  await page.screenshot({ path: join(dir, `${name}.png`) });
}

test("the interview chat's strip offers Continue where I left off, which opens the stage at the same step", async ({
  browser,
}, info) => {
  test.setTimeout(180_000);
  const { sam: api, samId } = await samApi();
  await removePersonalAgents(api, samId);
  const cell = await interviewCell([{ ask: { question: ASK, options: ASK_OPTIONS } }]);
  const sam = await openAs(browser, SAM, info.project.name);
  try {
    const agent = await freshInterviewAgent(SAM, samId);
    const { page } = sam;
    await openPersonalAgentChat(page, agent.id, agent.dmId);

    // ---- The strip, its resume link as the action after the text, and the question card in the chat
    const strip = page.getByTestId("interview-strip");
    await expect(strip).toBeVisible(WAIT);
    const resume = strip.getByTestId("interview-resume");
    await expect(resume).toHaveAccessibleName("Continue where I left off");
    await expect(resume).toHaveAttribute("href", `/agent/${agent.id}/welcome`);
    await expect(resume).toHaveRole("link");
    await expect(resume.locator("span:visible")).toHaveText(
      info.project.name === "mobile" ? "Continue" : "Continue where I left off",
    );
    const height = (await resume.boundingBox())?.height ?? 0;
    expect(height, "the tap target").toBeGreaterThanOrEqual(info.project.name === "mobile" ? 44 : 28);
    const card = page
      .locator('[data-testid="agent-card"]')
      .filter({ hasText: ASK })
      .getByTestId("question-card");
    await expect(card).toHaveAttribute("data-state", "pending", WAIT);
    await captureReview(page, `0035-strip-resume-${tagOf(info.project.name)}`);

    // ---- The link: the stage, with that question card in the step
    await resume.click();
    await expect(page).toHaveURL(STAGE_URL, { timeout: 15_000 });
    expect(STAGE_URL.exec(new URL(page.url()).pathname)?.[1]).toBe(agent.id);
    const panel = page.getByTestId("stage-panel");
    const onStage = panel.getByTestId("question-card");
    await expect(onStage).toHaveAttribute("data-state", "pending", WAIT);
    await expect(onStage.getByTestId("question-option")).toHaveCount(ASK_OPTIONS.length);
    await expect(panel.locator('[data-testid="agent-card"]').filter({ hasText: ASK })).toHaveCount(1);
  } finally {
    await sam.context.close();
    await cell.stop();
    await api.dispose();
  }
});

test("a profile saved in the chat offers the tour by toast only; Take the tour starts it at step 1", async ({
  browser,
}, info) => {
  test.setTimeout(180_000);
  const { sam: api, samId } = await samApi();
  await removePersonalAgents(api, samId);
  await resetTour(samId);
  const cell = await interviewCell([{ propose: { sections: SECTIONS } }]);
  const sam = await openAs(browser, SAM, info.project.name);
  try {
    expect(await tourState(api), "no stored tour").toBeNull();
    const agent = await freshInterviewAgent(SAM, samId);
    const { page } = sam;
    await openPersonalAgentChat(page, agent.id, agent.dmId);
    await expect(page.getByTestId("interview-strip")).toBeVisible(WAIT);

    // ---- Save the proposed profile on its card, in the chat
    const body = page
      .locator('[data-testid="agent-card"][data-kind="profile"]')
      .last()
      .getByTestId("profile-card");
    await expect(body).toHaveAttribute("data-state", "pending", WAIT);
    await body.getByTestId("profile-card-save").click();
    await expect(body).toHaveAttribute("data-state", "saved", WAIT);
    await expect(page.getByTestId("interview-strip")).toHaveCount(0, WAIT);

    // ---- One toast offers the tour; the tour never opens by itself
    const toast = page.locator("[data-sonner-toast]").filter({ hasText: OFFER });
    await expect(toast).toHaveCount(1, WAIT);
    const take = toast.getByRole("button", { name: "Take the tour" });
    await expect(take).toBeVisible();
    await captureWithToast(page, `0035-chat-finish-toast-${tagOf(info.project.name)}`);
    await page.waitForTimeout(1_500);
    await expect(page.getByTestId("tour-coachmark")).toHaveCount(0);
    await expect(toast).toHaveCount(1);
    expect(await tourState(api), "showing the toast writes nothing").toBeNull();

    // ---- Take the tour: step 1's coachmark; Esc closes it
    await take.click();
    const coachmark = page.locator('[data-testid="tour-coachmark"]').last();
    await expect(coachmark).toBeVisible(WAIT);
    await expect(coachmark).toHaveAttribute("data-step", "alter");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("tour-coachmark")).toHaveCount(0, WAIT);
  } finally {
    await resetTour(samId).catch(() => undefined);
    await sam.context.close();
    await cell.stop();
    await api.dispose();
  }
});
