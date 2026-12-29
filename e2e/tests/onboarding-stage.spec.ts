import { expect, type Page, test } from "@playwright/test";
import type { ProfileSectionsValue } from "../../packages/contracts/src/memory";
import { BASE_URL, openAs, SAM } from "../support/actors";
import { messagesOf, removePersonalAgents, samApi, startCell, tagOf } from "../support/agent-section";
import type { FakeCellPlugin } from "../support/fake-cell-plugin";
import { expireInterview } from "../support/interview-seed";
import { captureReview } from "../support/layout";
import { answerInterview, type InterviewStep } from "../support/onboarding";
import { writesScreenshots } from "../support/screenshots";
import { shot } from "./env";

/**
 * Phase 35 (D-01, D-02, D-03, D-05; POS-01, POS-02, POS-05; UI-SPEC § 1): the onboarding stage at
 * `/agent/<botId>/welcome`, in the desktop and mobile projects. The tracer: Sam without a personal agent taps "Set up my
 * Alter" on the hero, lands on the stage (no "is ready" toast), reads the interview's first message as the lead over the
 * fog, answers in the stage's composer, reads the next message as the new lead, and Exit lands in Team chat (D-17) with
 * the interview still running; the interview's chat holds the whole exchange and the strip still shows. The fake cell answers the interview's turns in plain
 * words (spec-local, after onboarding.spec.ts's `interviewCell`). Plans 07, 10 and 13 extend this spec; the immersive
 * frame is plan 05's and is proven in plan 13. Plan 07 adds a question card answered on the stage (the card's own call)
 * moving the step and the unlabelled progress line. Plan 10 adds the completion moment (D-06): the profile card's Save on
 * the stage plays "{agent} knows you now" and lands in the chat, where the whole interview is. Plan 18 (D-16, D-17): no
 * skip on the stage or in its drawer, an interview the platform ends while the stage is open lands in the chat with the
 * ended toast, and focus on Exit survives the interview's arrival (one top bar across loading and live).
 */

test.describe.configure({ mode: "serial" });

const Q1 =
  "Hi Sam. A few questions so I can help you better. What does a normal working day look like for you?";
const Q2 = "Thanks. Which three things take most of your time each week?";
const A1 = "Code reviews in the morning and planning with the team after lunch.";

const WAIT = { timeout: 30_000 };
const STAGE_URL = /\/agent\/([0-9a-f-]{36})\/welcome$/;
const CHAT_URL = /\/agent\/([0-9a-f-]{36})\/c\/([0-9a-f-]{36})$/;
/** Exit's target (D-17): Team chat. */
const TEAM_CHAT_URL = /^[^?#]*\/chat(?:[?#].*)?$/;

/** One scripted interview turn: plain words, a question card (`ocw_ask`, 35-07) or a profile proposal (35-10). */
type Turn = string | Extract<InterviewStep, { ask: unknown } | { propose: unknown }>;

/**
 * A fake cell answering interview turn n of each agent with `script[n]`: plain words (no tool calls) or a question card
 * through the persona's `ocw_ask`, and every other turn with a short reply. The reply text is looked up by the turn's
 * event id, which the interview hook recorded.
 */
async function interviewCell(script: readonly Turn[]): Promise<FakeCellPlugin> {
  const hook = answerInterview(script.map((t) => (typeof t === "string" ? { calls: [] } : t)));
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
      return typeof said === "string" ? said : "Thanks, noted.";
    },
  });
}

/** The progress line's rounded value (`aria-valuenow`). */
async function progressOf(page: Page): Promise<number> {
  const now = await page.getByTestId("stage-top-bar").getByRole("progressbar").getAttribute("aria-valuenow");
  return Number(now ?? "NaN");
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

test("the hero opens the stage, an answer there moves the lead, and Exit lands in Team chat with the interview running", async ({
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
    // No dictation engine in this organization: no voice lead and the no-dictation placeholder (35-25, D-19).
    await expect(composer).toHaveAttribute("placeholder", "Type your answer");
    await expect(page.getByTestId("stage-voice-start")).toHaveCount(0);
    await composer.click();
    await composer.fill(A1);
    await composer.press("Enter");
    await expect(lead).toHaveText(Q2, WAIT);
    await expect(page.getByTestId("stage-echo")).toHaveCount(0);

    // ---- A reload restores the same step from the server
    await page.reload();
    await expect(page.getByTestId("stage-lead")).toHaveText(Q2, WAIT);

    // ---- Exit: Team chat, never the agent chat; the interview keeps running
    await page.getByTestId("stage-exit").click();
    await expect(page).toHaveURL(TEAM_CHAT_URL, { timeout: 15_000 });
    const row = await api.get(`/api/v1/agents/${botId}/onboarding`);
    expect(row.ok()).toBe(true);
    const read = (await row.json()) as { status: string; conversationId: string };
    expect(read.status, "Exit never ends the interview").toBe("running");
    const dmId = read.conversationId;

    // ---- Browser Back still goes back in history, to the stage at the same step
    await page.goBack();
    await expect(page).toHaveURL(STAGE_URL, { timeout: 15_000 });
    await expect(page.getByTestId("stage-lead")).toHaveText(Q2, WAIT);

    // ---- The interview's chat stays reachable and holds both messages and the answer
    await page.goto(`${BASE_URL}/agent/${botId}/c/${dmId}`);
    const said = page.locator('[data-testid="message"]');
    await expect(said.filter({ hasText: Q1 })).toHaveCount(1, WAIT);
    await expect(said.filter({ hasText: A1 })).toHaveCount(1);
    await expect(said.filter({ hasText: Q2 })).toHaveCount(1);
    await expect(page.getByTestId("interview-strip")).toBeVisible();
    const bodies = (await messagesOf(api, dmId)).map((m) => m.body);
    for (const text of [Q1, A1, Q2]) expect(bodies, `the chat holds "${text}"`).toContain(text);
  } finally {
    await sam.context.close();
    await cell.stop();
    await api.dispose();
  }
});

const ASK = "Where do most of your working hours go?";
const ASK_OPTIONS = ["Meetings", "Deep work"];

test("a question card answered on the stage moves the step and the progress line; the drawer; no skip, and a system end", async ({
  browser,
}, info) => {
  test.setTimeout(180_000);
  const { sam: api, samId } = await samApi();
  await removePersonalAgents(api, samId);
  const cell = await interviewCell([{ ask: { question: ASK, options: ASK_OPTIONS } }, Q2]);
  const sam = await openAs(browser, SAM, info.project.name);
  try {
    const { page } = sam;
    await page.goto(`${BASE_URL}/agent`);
    await expect(page.getByTestId("agent-empty")).toHaveAttribute("data-case", "create");
    await page.getByTestId("onboarding-start").click();
    await expect(page).toHaveURL(STAGE_URL, { timeout: 15_000 });

    // ---- The first turn's question card is on the stage, under the lead, through the chat's own card
    const panel = page.getByTestId("stage-panel");
    const card = panel.getByTestId("question-card");
    await expect(card).toHaveAttribute("data-state", "pending", WAIT);
    await expect(card.getByTestId("question-option")).toHaveCount(ASK_OPTIONS.length);
    await expect(panel.locator('[data-testid="agent-card"]').filter({ hasText: ASK })).toHaveCount(1);
    const lead = page.getByTestId("stage-lead");
    await expect(lead).toBeVisible();
    // 35-18: a card title that differs from the lead stays visible (the fake cell's turn text is its own tool line, so
    // the repeated case, where the title becomes sr-only, is the unit tests'); the card is named by its question.
    const askCard = panel.getByTestId("stage-card").filter({ has: page.getByTestId("question-card") });
    await expect(askCard).not.toHaveAttribute("data-repeats-lead");
    const askTitle = askCard.getByTestId("agent-card-title");
    await expect(askTitle).toHaveText(ASK);
    await expect(askTitle).not.toHaveCSS("position", "absolute");
    await expect(askCard.locator('[data-testid="agent-card"]')).toHaveAccessibleName(ASK);
    const leadBox = await lead.boundingBox();
    const cardBox = await card.boundingBox();
    expect(cardBox?.y ?? 0, "the card sits under the lead").toBeGreaterThan(
      leadBox?.y ?? Number.POSITIVE_INFINITY,
    );
    // The progress line: unlabelled, no step names or counts anywhere on the stage.
    const bar = page.getByTestId("stage-top-bar").getByRole("progressbar");
    await expect(bar).toHaveAccessibleName("Interview progress");
    await expect(bar).toHaveAttribute("aria-valuetext", "Interview in progress");
    // No text: Base UI's own visually hidden `role="presentation"` node aside, the bar holds nothing to read.
    expect(
      await bar.evaluate((el) => {
        const copy = el.cloneNode(true) as HTMLElement;
        for (const n of copy.querySelectorAll('[role="presentation"]')) n.remove();
        return (copy.textContent ?? "").trim();
      }),
    ).toBe("");
    // No skip on the stage (D-16).
    await expect(page.getByTestId("stage-skip")).toHaveCount(0);
    await expect(page.getByText("Skip the interview")).toHaveCount(0);
    const before = await progressOf(page);
    await card.scrollIntoViewIfNeeded();
    await captureStage(page, "0035-stage-card", info.project.name);

    // ---- Tapping an option is the card's own decision: the answer is Sam's message, the next turn the new lead
    await card.getByTestId("question-option").first().click();
    await expect(lead).toHaveText(Q2, WAIT);
    await expect(panel.getByTestId("question-card")).toHaveCount(0);
    await expect.poll(() => progressOf(page), { timeout: 15_000 }).toBeGreaterThan(before);
    const botId = STAGE_URL.exec(new URL(page.url()).pathname)?.[1] ?? "";
    const row = (await (await api.get(`/api/v1/agents/${botId}/onboarding`)).json()) as {
      conversationId: string;
      status: string;
    };
    expect(row.status).toBe("running");
    const said = await messagesOf(api, row.conversationId);
    expect(
      said.some((m) => m.authorKind === "user" && m.body.includes(ASK_OPTIONS[0] ?? "")),
      "the option is Sam's answer in the chat",
    ).toBe(true);

    // ---- View conversation: the whole interview in the chat's own list; Esc returns focus to its button
    const open = page.getByTestId("stage-conversation");
    await expect(open).toHaveAccessibleName("View conversation");
    await open.click();
    const sheet = page.getByTestId("stage-conversation-sheet");
    await expect(sheet).toBeVisible();
    await expect(sheet.getByRole("heading", { name: /^Conversation with / })).toBeVisible();
    await expect(sheet).toContainText("Only you can read it.");
    await expect(sheet.locator('[data-testid="message"]').filter({ hasText: Q2 })).toHaveCount(1, WAIT);
    await expect(sheet.getByTestId("question-card")).toHaveAttribute("data-state", /answered|decided/);
    await expect(sheet.getByRole("button", { name: "Close conversation" })).toBeVisible();
    // No footer and no skip in the drawer (D-16, D-17).
    await expect(sheet.getByTestId("stage-open-in-chat")).toHaveCount(0);
    await expect(sheet.getByTestId("stage-skip")).toHaveCount(0);
    await expect(sheet.getByText("Skip the interview")).toHaveCount(0);
    await captureStage(page, "0035-stage-drawer", info.project.name);
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);
    await expect(open).toBeFocused();

    // ---- A system end while the stage is open (the idle sweep, plan 16's helper): the chat and the ended toast
    await expireInterview(api, botId);
    await expect(page).toHaveURL(CHAT_URL, { timeout: 15_000 });
    const [, chatBot, chatId] = CHAT_URL.exec(new URL(page.url()).pathname) ?? [];
    expect(chatBot, "the chat of the stage's agent").toBe(botId);
    expect(chatId, "the interview's own conversation").toBe(row.conversationId);
    await expect(
      page.getByText("The interview has ended. Type /profile any time to start it again."),
    ).toBeVisible(WAIT);
    await expect(page.getByText(/Interview skipped/)).toHaveCount(0);
  } finally {
    await sam.context.close();
    await cell.stop();
    await api.dispose();
  }
});

/** A short profile in the ten D-03 sections (35-10): the turn's `ocw_profile_propose`. */
const PROFILE: ProfileSectionsValue = {
  whoYouAre: "Sam, engineering lead for the platform team.",
  whatYouDo: "Reviews code in the morning and plans the week with the team after lunch.",
  toolsYouUse: "GitHub, Linear and the team chat.",
  howToTalkToYou: "Short and direct, in English.",
  onMyOwn: "Summarise threads and draft replies.",
  alwaysAskFirst: "Anything sent outside the company.",
  goals: "Ship the platform release this quarter.",
  people: "Works daily with the design and infrastructure teams.",
  howYouWrite: "Short paragraphs, no greetings in chat.",
  whenToReachYou: "Mornings before 11 for anything urgent.",
};

/** Whether this run writes this spec's review screenshots (as `captureReview` decides). */
const capturing = () =>
  Boolean(process.env.OCW_E2E_SCREENSHOT_DIR) &&
  writesScreenshots(test.info().file, process.env.OCW_E2E_SCREENSHOT_SPECS);

/**
 * The completion's review frames, light and dark, at the project's width (and 360 in the mobile project), taken while
 * the page clock is paused inside the 900 ms moment. The profile card's own "Profile saved." toast is hidden for the
 * frame (the shared capture waits toasts out, which a paused clock cannot), and the fog is held as `captureStage` does.
 */
async function captureCompletion(page: Page, project: string): Promise<void> {
  const name = "0035-stage-completion";
  const hide = await page.addStyleTag({ content: "[data-sonner-toaster]{display:none!important}" });
  await holdFog(page, true);
  const viewport = page.viewportSize();
  const both = async (suffix: string) => {
    await page.emulateMedia({ colorScheme: "light" });
    await shot(page, `${name}-${suffix}`);
    await page.emulateMedia({ colorScheme: "dark" });
    await shot(page, `${name}-${suffix}-dark`);
    await page.emulateMedia({ colorScheme: "light" });
  };
  await both(tagOf(project));
  if (project === "mobile") {
    await page.setViewportSize({ width: 360, height: 640 });
    await both("360");
    if (viewport) await page.setViewportSize(viewport);
  }
  await holdFog(page, false);
  await hide.evaluate((el) => (el as Element).remove());
}

test("saving the profile on the stage plays the completion and lands in the chat with the whole interview", async ({
  browser,
}, info) => {
  test.setTimeout(180_000);
  const { sam: api, samId } = await samApi();
  await removePersonalAgents(api, samId);
  const cell = await interviewCell([Q1, { propose: { sections: PROFILE } }]);
  const sam = await openAs(browser, SAM, info.project.name);
  const review = capturing();
  try {
    const { page } = sam;
    // The review run holds the page clock inside the 900 ms moment; time flows normally until then.
    if (review) await page.clock.install();
    await page.goto(`${BASE_URL}/agent`);
    await expect(page.getByTestId("agent-empty")).toHaveAttribute("data-case", "create");
    await page.getByTestId("onboarding-start").click();
    await expect(page).toHaveURL(STAGE_URL, { timeout: 15_000 });
    const botId = STAGE_URL.exec(new URL(page.url()).pathname)?.[1] ?? "";
    const stage = page.getByTestId("onboarding-stage");
    await expect(page.getByTestId("stage-lead")).toHaveText(Q1, WAIT);

    // ---- The answer's turn proposes the profile: the chat's own profile card, on the stage
    const composer = page.getByTestId("composer");
    await composer.click();
    await composer.fill(A1);
    await composer.press("Enter");
    const card = page.getByTestId("stage-panel").locator('[data-testid="agent-card"][data-kind="profile"]');
    const save = card.getByTestId("profile-card-save");
    await expect(save).toBeEnabled(WAIT);
    await expect(stage).toHaveAttribute("data-phase", "drift");

    // ---- Save: the completion, then the chat within 2 s
    if (review) {
      await page.clock.pauseAt(await page.evaluate(() => Date.now()));
      await save.click();
      // Step the paused clock in 20 ms slices until the stage settles, so the frame is taken at the moment's start.
      await expect
        .poll(
          async () => {
            await page.clock.runFor(20);
            return stage.getAttribute("data-phase");
          },
          { timeout: 30_000, intervals: [100] },
        )
        .toBe("settle");
    } else {
      await save.click();
      await expect(stage).toHaveAttribute("data-phase", "settle", WAIT);
    }
    await expect(stage).toHaveAttribute("data-state", "completing");
    const heading = page.getByTestId("stage-completion-heading");
    await expect(heading).toHaveText(/ knows you now$/);
    await expect(page.getByTestId("stage-completion")).toContainText(/Taking you to the chat/);
    await expect(page.getByTestId("stage-completion-status")).toHaveText("Profile saved. Opening the chat.");
    await expect(page.getByTestId("stage-completion-status")).toHaveAttribute("role", "status");
    // The step and the composer left in the same frame; the line is full.
    await expect(page.getByTestId("stage-step")).toHaveCount(0);
    await expect(composer).toHaveCount(0);
    await expect(page.getByTestId("stage-top-bar").getByRole("progressbar")).toHaveAttribute(
      "aria-valuetext",
      "Interview finished",
    );
    // Focus was on Save: the heading holds it for the moment.
    await expect(heading).toBeFocused();
    if (review) {
      await captureCompletion(page, info.project.name);
      await page.clock.resume();
    }
    await expect(page).toHaveURL(CHAT_URL, { timeout: 2_000 });

    // ---- The chat holds the whole interview: the anchor, the questions, the answer and the saved card
    const [, chatBot, dmId] = CHAT_URL.exec(new URL(page.url()).pathname) ?? [];
    expect(chatBot, "the chat of the stage's agent").toBe(botId);
    const said = page.locator('[data-testid="message"]');
    await expect(
      page
        .locator('[data-testid="agent-card"][data-kind="generic"]')
        .filter({ hasText: "Getting to know you" }),
    ).toHaveCount(1, WAIT);
    await expect(said.filter({ hasText: Q1 })).toHaveCount(1, WAIT);
    await expect(said.filter({ hasText: A1 })).toHaveCount(1);
    const saved = page.locator('[data-testid="agent-card"][data-kind="profile"]');
    await expect(saved).toHaveCount(1);
    await expect(saved.getByTestId("profile-card-decided")).toContainText("Saved by you", WAIT);
    const row = await api.get(`/api/v1/agents/${botId}/onboarding`);
    expect(await row.json()).toMatchObject({ status: "done", conversationId: dmId });
  } finally {
    await sam.context.close();
    await cell.stop();
    await api.dispose();
  }
});

test("focus on Exit survives the interview's arrival: one top bar across loading and live", async ({
  browser,
}, info) => {
  test.setTimeout(180_000);
  const { sam: api, samId } = await samApi();
  await removePersonalAgents(api, samId);
  const cell = await interviewCell([Q1]);
  const sam = await openAs(browser, SAM, info.project.name);
  try {
    const { page } = sam;
    await page.goto(`${BASE_URL}/agent`);
    await expect(page.getByTestId("agent-empty")).toHaveAttribute("data-case", "create");
    await page.getByTestId("onboarding-start").click();
    await expect(page).toHaveURL(STAGE_URL, { timeout: 15_000 });
    const botId = STAGE_URL.exec(new URL(page.url()).pathname)?.[1] ?? "";
    const stage = page.getByTestId("onboarding-stage");
    await expect(page.getByTestId("stage-lead")).toHaveText(Q1, WAIT);

    // The onboarding read is held after a reload so the loading frame shows; Exit is focused and marked there. Once the
    // step renders, the focused element is the same node: not a new Exit, not the composer's mount focus (35-11).
    const ONBOARDING_READ = "**/api/v1/agents/*/onboarding";
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(ONBOARDING_READ, async (route) => {
      await held;
      await route.continue();
    });
    await page.reload();
    await expect(stage).toHaveAttribute("data-state", "loading", WAIT);
    const exit = page.getByTestId("stage-exit");
    await exit.focus();
    await exit.evaluate((el) => {
      (el as HTMLElement & { ocwMark?: boolean }).ocwMark = true;
    });
    release();
    await expect(page.getByTestId("stage-lead")).toHaveText(Q1, WAIT);
    await expect(stage).not.toHaveAttribute("data-state", "loading");
    // The composer's own focus rule may run a frame later: give it the chance to (wrongly) take focus.
    await page.waitForTimeout(500);
    expect(
      await page.evaluate(() => {
        const active = document.activeElement as (HTMLElement & { ocwMark?: boolean }) | null;
        return { testId: active?.getAttribute("data-testid") ?? null, same: active?.ocwMark === true };
      }),
      "focus stays on the same Exit node",
    ).toEqual({ testId: "stage-exit", same: true });
    await page.unroute(ONBOARDING_READ);
    // The drawer button and the progress line carry their live values in the same top bar.
    await expect(page.getByTestId("stage-conversation")).toBeEnabled();
    await expect(page.getByTestId("stage-top-bar").getByRole("progressbar")).toHaveAttribute(
      "aria-valuetext",
      "Interview in progress",
    );

    // Enter on the focused Exit: Team chat, and the interview still runs.
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(TEAM_CHAT_URL, { timeout: 15_000 });
    const read = (await (await api.get(`/api/v1/agents/${botId}/onboarding`)).json()) as { status: string };
    expect(read.status).toBe("running");
  } finally {
    await sam.context.close();
    await cell.stop();
    await api.dispose();
  }
});
