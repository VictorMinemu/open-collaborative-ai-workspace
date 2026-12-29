import { type Browser, type BrowserContext, expect, type Locator, type Page, test } from "@playwright/test";
import { API_URL, shot } from "../tests/env";
import { BASE_URL, expectChannelLanding, SAM } from "./actors";
import { agentReply, screenChecks } from "./agent-section";
import { cellToken } from "./bot-tools";
import { type FakeCellOptions, FakeCellPlugin, type MentionPayload } from "./fake-cell-plugin";
import { captureReview } from "./layout";
import { answerInterview, type InterviewStep } from "./onboarding";

/**
 * Phase 35 (plan 13; UI-SPEC § 1 and § Accessibility and verification): the onboarding stage's browser review helpers.
 * `stageCell` is the interview persona of onboarding-stage.spec.ts (it answers each interview turn of each agent with the
 * next scripted step, through the same Agent Channel routes the real plugin calls, so the API decides every step) with a
 * gate that holds a turn until the test releases it and an optional lead text per turn. `reviewStageAt` is one reviewed
 * stage screen at one of the UI-SPEC widths, in light and dark: axe (no serious or critical), named controls, no
 * sideways scroll and 44 px targets below 1024, then the `<name>-<width>` screenshot pair (outside the repository, only
 * when the run asks for this spec's screenshots).
 */

/** The stage root, the scope of every stage check. */
export const STAGE = '[data-testid="onboarding-stage"]';

/**
 * One scripted interview turn: plain words, or a question card (`ocw_ask`), a profile proposal (`ocw_profile_propose`)
 * or any calls, optionally with the words the persona says with them (`lead`, the stage's lead; without it the turn's
 * text is the tool lines, as the real plugin's would be).
 */
export type StageTurn = string | (InterviewStep & { lead?: string });

export interface StageCellOptions {
  /** Hold interview turn `n` (0-based, per agent) until `release`; the held turn is answered with its step then. */
  hold?: (n: number) => boolean;
}

/** The fake cell of the stage spec, with the turns it holds. */
export interface StageCell {
  cell: FakeCellPlugin;
  /** The next held interview turn of `agentId` not yet released (waits up to `timeoutMs`). */
  held(agentId: string, timeoutMs?: number): Promise<MentionPayload>;
  /** Shows the agent typing for a held turn, kept alive (the web drops an agent typer after 12 s) until `release`. */
  typing(m: MentionPayload): Promise<void>;
  /** Answers a held turn with its step. */
  release(m: MentionPayload): Promise<void>;
  stop(): Promise<void>;
}

/** The interview persona: every interview turn is answered here, every other turn by the fake's own reply. */
class StageFakeCell extends FakeCellPlugin {
  private readonly counts = new Map<string, number>();
  readonly waiting: Array<{ m: MentionPayload; release: () => void; done: boolean }> = [];
  readonly keepAlive = new Map<string, ReturnType<typeof setInterval>>();

  constructor(
    opts: FakeCellOptions,
    private readonly script: readonly StageTurn[],
    private readonly hold: (n: number) => boolean,
  ) {
    super(opts);
  }

  override async onEvent(type: string, data: Parameters<FakeCellPlugin["onEvent"]>[1]): Promise<void> {
    const m = data as unknown as MentionPayload;
    if (type !== "agent.mention.v1" || !m.turn?.onboarding) return super.onEvent(type, data);
    const n = this.counts.get(m.agent.id) ?? 0;
    this.counts.set(m.agent.id, n + 1);
    if (this.hold(n)) {
      await new Promise<void>((release) => {
        this.waiting.push({ m, release, done: false });
      });
    }
    await this.answerStep(m, this.script[n]);
  }

  /** As the fake answered an interview turn before (07.26-17): the step's calls, then its words, then done. */
  private async answerStep(m: MentionPayload, step: StageTurn | undefined): Promise<void> {
    let replied = false;
    try {
      const calls = step === undefined || typeof step === "string" ? [] : answerInterview([step])(m);
      const lines = calls.length > 0 ? await this.simulateToolCalls(m, calls) : [];
      const words =
        typeof step === "string"
          ? step
          : (step?.lead ?? (lines.length > 0 ? lines.join("\n") : "Thanks, noted."));
      await this.reply(m, words);
      replied = true;
    } finally {
      const keep = this.keepAlive.get(m.eventId);
      if (keep) clearInterval(keep);
      this.keepAlive.delete(m.eventId);
      await this.turnDone(m, replied ? "replied" : "failed");
    }
  }
}

/**
 * The stage spec's fake cell: interview turn `n` of each agent is answered with `script[n]` (after the script, "Thanks,
 * noted."), and `opts.hold(n)` keeps a turn open until the test releases it (the `waiting` and `typing` states).
 */
export async function stageCell(
  script: readonly StageTurn[],
  opts: StageCellOptions = {},
): Promise<StageCell> {
  const token = cellToken();
  expect(token, "OCW_CELL_TOKEN").not.toBe("");
  const cell = new StageFakeCell(
    {
      apiUrl: API_URL,
      token,
      autoAck: true,
      autoReply: true,
      autoDone: true,
      bareReplies: true,
      replyText: agentReply,
    },
    script,
    opts.hold ?? (() => false),
  );
  await cell.start();
  const entry = (m: MentionPayload) => cell.waiting.find((w) => w.m.eventId === m.eventId);
  return {
    cell,
    async held(agentId, timeoutMs = 30_000) {
      let found: MentionPayload | undefined;
      await expect
        .poll(
          () => {
            found = cell.waiting.find((w) => !w.done && w.m.agent.id === agentId)?.m;
            return found !== undefined;
          },
          { timeout: timeoutMs, message: `a held interview turn of ${agentId}` },
        )
        .toBe(true);
      return found as MentionPayload;
    },
    async typing(m) {
      await cell.typing(m);
      cell.keepAlive.set(
        m.eventId,
        setInterval(() => void cell.typing(m).catch(() => undefined), 4_000),
      );
    },
    async release(m) {
      const w = entry(m);
      if (!w || w.done) throw new Error(`turn ${m.eventId} is not held`);
      w.done = true;
      w.release();
    },
    async stop() {
      for (const keep of cell.keepAlive.values()) clearInterval(keep);
      cell.keepAlive.clear();
      for (const w of cell.waiting) if (!w.done) w.release();
      await cell.stop();
    },
  };
}

/** Holds (or releases) the stage fog's drift so a screenshot is one deterministic frame (as the hero spec does). */
export async function holdFog(page: Page, held: boolean): Promise<void> {
  await page.locator(`${STAGE} [data-testid="fog-background"]`).evaluateAll((els, off) => {
    for (const el of els) el.setAttribute("data-motion", off ? "off" : "on");
  }, held);
}

/** The UI-SPEC review widths (§ 1.8): a small phone, a tablet and a desktop. */
export const STAGE_WIDTHS = {
  360: { width: 360, height: 780 },
  768: { width: 768, height: 1024 },
  1440: { width: 1440, height: 900 },
} as const;
export type StageWidth = keyof typeof STAGE_WIDTHS;

/** The widths each Playwright project reviews: 360 and 768 on the phone profile, 1440 on the desktop one. */
export const widthsOf = (project: string): StageWidth[] => (project === "mobile" ? [360, 768] : [1440]);

/**
 * One reviewed screen at `width`: the viewport is set, the fog held, `screenChecks` run in light and in dark under
 * `root` (default: the stage; `touch` the same), then `captureReview` saves `<name>-<width>.png` and `-dark.png`; the
 * fog drifts again and the previous viewport comes back. `ready` runs after the resize (a state the resize re-renders).
 */
export async function reviewStageAt(
  page: Page,
  name: string,
  width: StageWidth,
  opts: {
    root?: string;
    touch?: string | Locator | false;
    ready?: () => Promise<void>;
    /**
     * The frames with toasts on screen (`shot` in light and dark): for a paused page clock, where a toast never
     * expires and `captureReview` would wait for it.
     */
    keepToasts?: boolean;
    /** Frames only, no checks (a paused page clock, where axe's zero-delay timers never fire). */
    skipChecks?: boolean;
  } = {},
): Promise<void> {
  const before = page.viewportSize();
  await page.setViewportSize(STAGE_WIDTHS[width]);
  const root = opts.root ?? STAGE;
  await expect(page.locator(root).first()).toBeVisible();
  await opts.ready?.();
  await holdFog(page, true);
  for (const theme of opts.skipChecks ? [] : (["light", "dark"] as const)) {
    await page.emulateMedia({ colorScheme: theme });
    await screenChecks(page, `${name}-${width} (${theme})`, { root, touch: opts.touch ?? root });
  }
  await page.emulateMedia({ colorScheme: "light" });
  if (opts.keepToasts) {
    await shot(page, `${name}-${width}`);
    await page.emulateMedia({ colorScheme: "dark" });
    await shot(page, `${name}-${width}-dark`);
    await page.emulateMedia({ colorScheme: "light" });
  } else {
    await captureReview(page, `${name}-${width}`);
  }
  await holdFog(page, false);
  if (before) await page.setViewportSize(before);
}

/** `reviewStageAt` at every width of the project. */
export async function reviewStage(
  page: Page,
  name: string,
  opts: Parameters<typeof reviewStageAt>[3] = {},
): Promise<void> {
  for (const width of widthsOf(test.info().project.name)) await reviewStageAt(page, name, width, opts);
}

/** The stage's agent id in the current URL (`/agent/<botId>/welcome`). */
export function stageAgentOf(page: Page): string {
  return new URL(page.url()).pathname.match(/^\/agent\/([0-9a-f-]{36})\/welcome$/)?.[1] ?? "";
}

/**
 * Sam signed in through the login form in a context whose browser language is `locale` (the stage reads
 * `navigator.language`), sized like the Playwright project, as `openAs` does.
 */
export async function openSamIn(
  browser: Browser,
  project: string,
  locale: string,
): Promise<{ context: BrowserContext; page: Page }> {
  const mobile = project === "mobile";
  const context = await browser.newContext({
    locale,
    viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    ...(mobile ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}),
  });
  const page = await context.newPage();
  await page.goto(`${BASE_URL}/login?next=/chat`);
  await page.getByLabel("Email").fill(SAM.email);
  await page.getByLabel("Password", { exact: true }).fill(SAM.password);
  await page
    .getByTestId("login-form")
    .getByRole("button", { name: /sign in|log in/i })
    .click();
  await expectChannelLanding(page);
  return { context, page };
}

/** The running animations under the stage (reduced motion leaves none). */
export async function runningAnimations(page: Page): Promise<string[]> {
  return page.locator(STAGE).evaluate((el) =>
    el
      .getAnimations({ subtree: true })
      .filter((a) => a.playState === "running")
      .map((a) => {
        const target = (a.effect as KeyframeEffect | null)?.target as Element | null;
        const name = (a as CSSAnimation).animationName ?? (a as CSSTransition).transitionProperty ?? "?";
        return `${name} on ${target?.getAttribute("data-testid") ?? target?.className ?? target?.tagName ?? "?"}`;
      }),
  );
}
