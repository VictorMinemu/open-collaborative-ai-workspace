import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  expect,
  type Locator,
  type Page,
} from "@playwright/test";
import { WORK_SESSION_GRAINS as G } from "../../packages/contracts/src/permissions";
import { expectNoSeriousA11y } from "../support/a11y";
import { type Actor, apiAs, BASE_URL, ensureMember, openAs, userIdOf } from "../support/actors";
import { test } from "../support/keys-test";
import {
  captureReview,
  expectNoSidewaysScroll,
  expectTouchTargets,
  unnamedControls,
} from "../support/layout";
import { hideDetails, inDetails, onPhone, showDetails, workingControl } from "../support/session-controls";
import { grantSessionAction } from "../support/work-zone-actions";
import { type FakeDeviceHandle, startFakeDevice } from "../support/work-zone-device";
import { ADMIN } from "./env";

/**
 * The Work Zone timeline (Phase 07.13.1.1.6, D-01, D-02, D-04, D-07, D-09; WZTL-05) end to end on the real API, web and
 * local-runtime daemon in fake-runtime mode, at 1440 and 390, light and dark. Tina (a developer, this spec's own actor)
 * owns a device whose fake runtime announces steer, holds each turn after its Read (`OCW_RUNTIME_FAKE_HOLD_FILE`) and
 * reads a steer only when the held step ends (`OCW_RUNTIME_FAKE_STEER_AT_STEP=1`), as Claude Code does:
 * - while her first prompt is held, the turn's work log shows "Working for…", the fake's thought and the Read row; with
 *   text typed the composer says "Will show in the chat · Steer to send it now" (D-04, D-01);
 * - a prompt she queues appears at once in the chat as a dashed bubble with her name, Steer, Edit, Remove and "#1 in
 *   queue"; four queued show three and "Show all 4 queued"; Remove works inline (the API reads `cancelled`); the
 *   stream passes axe in both themes, names every control, never scrolls sideways and keeps the row at 44 px on phones;
 * - Steer on the second: its bubble moves into the running turn marked "Steer · waiting to be read" (the API reads it
 *   `dispatched` with `steeredInto` = the first prompt) and its queued bubble is gone (D-02);
 * - released, the mark reads "Steer received" (axe again, both themes), the turn folds into "Worked for…" and
 *   "Continued for…" with the answer listing `Steered: <its first line>`; the API reads it `completed`; then the third
 *   prompt runs as its own turn and the session ends idle.
 * Each check reads the API as well as the page. The review screenshots are `07131116-*` (D-07, D-09). `afterAll`
 * archives the spec's sessions, stops the device, removes the temp dirs, closes the contexts and disposes the API
 * contexts.
 */

test.describe.configure({ mode: "serial" });

const TINA: Actor = {
  name: "Tina Timeline",
  email: "tina-wztl@ocw.test",
  password: "tina-e2e-password-123",
};

/** The fake runtime's one thought per turn (`FAKE_THINKING_TEXT` in apps/local-runtime/src/fake/fake-runtime.ts). */
const FAKE_THINKING_TEXT =
  "The README should say how this project is laid out, so I'll read it before changing anything.";
/** The timeline's fixed sentences (apps/web/components/work-zone/timeline-model.ts and steer.ts). */
const COMPOSER_STEER_HINT = "Will show in the chat · Steer to send it now";
const STEER_WAITING = "Steer · waiting to be read";
const STEER_WAITING_TOOLTIP = "The agent reads it after the current step finishes";
const STEER_RECEIVED = "Steer received";

interface Prompt {
  id: string;
  body: string;
  status: string;
  steeredInto?: string | null;
}
interface Detail {
  session: { id: string; status: string; steerable?: boolean };
  prompts: Prompt[];
}

const actionRules: string[] = [];
let admin: APIRequestContext;
let tina: APIRequestContext;
let tag = "";
let run = "";
let device: FakeDeviceHandle | null = null;
let holdDir = "";
let release = "";
const contexts: BrowserContext[] = [];
const sessionIds: string[] = [];

async function open(browser: Browser): Promise<Page> {
  const { context, page } = await openAs(browser, TINA, test.info().project.name);
  contexts.push(context);
  return page;
}

async function detail(id: string): Promise<Detail> {
  const res = await tina.get(`/api/v1/work-sessions/${id}`);
  expect(res.ok(), `GET /work-sessions/${id}: ${res.status()}`).toBe(true);
  return (await res.json()) as Detail;
}

const promptByBody = async (sessionId: string, body: string): Promise<Prompt | undefined> =>
  (await detail(sessionId)).prompts.find((p) => p.body === body);

/** Polls the API until the prompt with `body` matches `expected`. */
async function expectPrompt(
  sessionId: string,
  body: string,
  expected: Partial<Prompt>,
  message: string,
): Promise<void> {
  await expect
    .poll(async () => await promptByBody(sessionId, body), { timeout: 15_000, message })
    .toMatchObject(expected);
}

/** Types into the composer and presses Queue (the form's submit). */
async function queuePrompt(page: Page, body: string): Promise<void> {
  await page.getByTestId("composer").fill(body);
  await page.getByTestId("send-prompt").click();
  await expect(page.getByTestId("composer")).toHaveValue("");
}

/** The queued bubble of `body` in the chat (D-01). */
const bubble = (page: Page, body: string): Locator =>
  page.getByTestId("event-stream").getByTestId("timeline-queued").filter({ hasText: body });

/** The queued bubbles the chat shows (the rest wait behind "Show all N queued"). */
const shownBubbles = (page: Page): Locator =>
  page.getByTestId("event-stream").getByTestId("timeline-queued").filter({ visible: true });

/** Axe on the stream in light and dark; the page is left in light. */
async function axeBothThemes(page: Page): Promise<void> {
  await expectNoSeriousA11y(page, '[data-testid="event-stream"]');
  await page.emulateMedia({ colorScheme: "dark" });
  await expectNoSeriousA11y(page, '[data-testid="event-stream"]');
  await page.emulateMedia({ colorScheme: "light" });
}

/** The fake holds the next turn until `release` exists; removing it arms the hold again. */
const hold = () => rmSync(release, { force: true });
const releaseHold = () => writeFileSync(release, "go");

test.use({ trace: "off", screenshot: "off", video: "off" });
test.beforeAll(async ({ privateOutput }) => {
  void privateOutput;
  test.setTimeout(180_000);
  tag = test.info().project.name === "mobile" ? "390" : "1440";
  run = `${tag}-${Date.now().toString(36)}`;
  admin = await apiAs(ADMIN);
  const tinaId = await ensureMember(admin, TINA, "developer");
  for (const permission of [G.QUEUE, G.STEER, G.CANCEL] as const) {
    actionRules.push(await grantSessionAction(admin, tinaId, permission));
  }
  tina = await apiAs(TINA);
  holdDir = mkdtempSync(join(tmpdir(), "ocw-e2e-timeline-hold-"));
  release = join(holdDir, "release");
  device = await startFakeDevice(tina, {
    name: `E2E Timeline ${run}`,
    projectName: `wztl-${run}`,
    extraProjects: [`wztl-decision-${run}`],
    env: {
      OCW_RUNTIME_FAKE_DELAY_MS: "600",
      OCW_RUNTIME_FAKE_HOLD_FILE: release,
      // A steer sent while the turn is held waits for the held step to end, so "waiting to be read" is visible.
      OCW_RUNTIME_FAKE_STEER_AT_STEP: "1",
    },
  });
});

test.afterAll(async ({ privateOutput }) => {
  void privateOutput;
  // A held turn would keep the session busy: release it before archiving.
  if (release) releaseHold();
  for (const c of contexts) await c.close().catch(() => undefined);
  for (const id of sessionIds) {
    for (const api of [tina, admin]) {
      const res = await api?.post(`/api/v1/work-sessions/${id}/archive`, { data: {} }).catch(() => null);
      if (res?.ok()) break;
    }
  }
  await device?.stop().catch(() => undefined);
  if (holdDir) rmSync(holdDir, { recursive: true, force: true });
  await tina?.dispose();
  try {
    for (const id of actionRules.reverse()) {
      expect.soft((await admin.delete(`/api/v1/permission-rules/${id}`)).ok()).toBe(true);
    }
  } finally {
    await admin?.dispose();
  }
});

test("Queued prompts in the chat, Steer waiting then received, and the compact work log", async ({
  browser,
}) => {
  test.setTimeout(300_000);
  const first = `Add a CHANGELOG entry for ${run}`;
  const second = `Also mention the migration ${run}`;
  const third = `Then bump the version ${run}`;
  const fourth = `Draft a release tweet ${run}`;
  const fifth = `Tag the release candidate ${run}`;
  hold();
  const created = await tina.post("/api/v1/work-sessions", {
    data: {
      projectId: device?.projectId,
      runtime: "claude-code",
      permissionMode: "acceptEdits",
      title: `Timeline ${run}`,
      prompt: first,
    },
  });
  expect(created.ok(), await created.text()).toBe(true);
  const sessionId = ((await created.json()) as { id: string }).id;
  sessionIds.push(sessionId);
  await expect
    .poll(async () => (await detail(sessionId)).session.steerable, {
      timeout: 30_000,
      message: "the API lists the session as steerable",
    })
    .toBe(true);
  const firstId = (await promptByBody(sessionId, first))?.id ?? "";
  expect(firstId).not.toBe("");

  const page = await open(browser);
  await page.goto(`${BASE_URL}/work-zone/${sessionId}`);
  await expect(page.getByTestId("session-view")).toBeVisible({ timeout: 30_000 });
  await expect(workingControl(page)).toBeVisible({ timeout: 30_000 });

  // ---- the held turn's work log (D-04): "Working for…", the fake's thought and its Read as a compact row
  const running = page.locator(`[data-turn="${firstId}"][data-turn-running]`);
  await expect(running).toBeVisible({ timeout: 30_000 });
  await expect(running.getByTestId("working")).toHaveText(/^Working for (\d+m )?\d+s$/, {
    timeout: 15_000,
  });
  await expect(
    running.getByTestId("thought-line").filter({ hasText: FAKE_THINKING_TEXT, visible: true }).first(),
  ).toBeVisible({ timeout: 15_000 });
  await expect(
    running.getByTestId("tool-card").filter({ hasText: "Read", visible: true }).first(),
  ).toBeVisible({ timeout: 15_000 });
  await expect(running.getByTestId("tool-card").filter({ hasText: "README.md" })).toHaveCount(0);
  const normal = page.getByRole("radio", { name: "Normal", exact: true });
  const verbose = page.getByRole("radio", { name: "Verbose", exact: true });
  const summary = page.getByRole("radio", { name: "Summary", exact: true });
  const announcer = page.getByTestId("steer-announcer");
  await announcer.evaluate((region) => {
    let changes = 0;
    region.setAttribute("data-observed", "0");
    new MutationObserver(() => {
      if (region.textContent?.trim()) region.setAttribute("data-observed", String(++changes));
    }).observe(region, { childList: true, subtree: true, characterData: true });
  });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await showDetails(page);
  await expectTouchTargets(page, page.getByTestId(onPhone(page) ? "session-details" : "stream-toolbar"));
  await expect(normal).toBeChecked();
  await normal.press("ArrowRight");
  await expect(verbose).toBeChecked();
  await expect(running.getByTestId("tool-card")).toHaveCount(1);
  await expect(running.getByTestId("tool-details")).toHaveCount(0);
  await expect(running.getByTestId("thought-line")).toHaveCount(1);
  await expect(running.getByTestId("working")).toHaveCount(1);
  await expect(page.getByTestId("steer-announcer")).toHaveCount(1);
  await verbose.press("ArrowLeft");
  await expect(normal).toBeChecked();
  await hideDetails(page);
  expect((await detail(sessionId)).prompts.find((p) => p.id === firstId)?.status).toBe("running");
  // Review WR-10 (D-07): the live tool row is a 44 px target on a phone.
  await expectTouchTargets(page, running.getByTestId("live-work"));

  // ---- with text typed the composer says where it goes (D-01); Enter queues it and the bubble shows at once
  await page.getByTestId("composer").fill(second);
  await expect(page.getByTestId("composer-hint")).toContainText(COMPOSER_STEER_HINT);
  await page.getByTestId("composer").press("Enter");
  await expect(page.getByTestId("composer")).toHaveValue("");
  const secondBubble = bubble(page, second);
  await expect(secondBubble).toBeVisible({ timeout: 15_000 });
  await expect(secondBubble).toContainText(TINA.name);
  await expect(secondBubble.getByTestId("timeline-queue-position")).toHaveText("#1 in queue");
  await expect(secondBubble.getByTestId("timeline-steer")).toHaveText("Steer");
  await expect(secondBubble.getByTestId("timeline-edit")).toHaveText("Edit");
  await expect(secondBubble.getByTestId("timeline-remove")).toHaveText("Remove");
  await expectPrompt(sessionId, second, { status: "queued" }, "the API reads the second prompt queued");

  // ---- four queued: three shown, then "Show all 4 queued"; Remove the last two inline (the API cancels them)
  await queuePrompt(page, third);
  await queuePrompt(page, fourth);
  await queuePrompt(page, fifth);
  for (const body of [third, fourth, fifth]) {
    await expectPrompt(sessionId, body, { status: "queued" }, `the API reads "${body}" queued`);
  }
  await expect(shownBubbles(page)).toHaveCount(3, { timeout: 15_000 });
  const showAll = page.getByTestId("timeline-show-all-queued");
  await expect(showAll).toHaveText("Show all 4 queued");
  await showAll.click();
  await expect(shownBubbles(page)).toHaveCount(4);
  for (const body of [fifth, fourth]) {
    await bubble(page, body).getByTestId("timeline-remove").click();
    await expect(bubble(page, body)).toHaveCount(0, { timeout: 15_000 });
    await expectPrompt(sessionId, body, { status: "cancelled" }, `the API reads "${body}" cancelled`);
  }
  await expect(shownBubbles(page)).toHaveCount(2);

  // ---- the stream with queued bubbles: axe in both themes, names, 390 px, 44 px actions (D-07)
  await axeBothThemes(page);
  expect(await unnamedControls(page)).toEqual([]);
  await expectNoSidewaysScroll(page, "session with queued prompts in the chat");
  await expectTouchTargets(page, '[data-testid="timeline-queued-actions"]');
  await captureReview(page, `07131116-queued-inline-${tag}`);

  // ---- Steer the second: its bubble moves into the running turn and waits for the held step to end (D-02); the API
  // reads it dispatched into the first prompt, and its queued bubble is gone
  await secondBubble.getByTestId("timeline-steer").click();
  const steered = running.getByTestId("steered-prompt").filter({ hasText: second });
  await expect(steered).toBeVisible({ timeout: 15_000 });
  await expect(steered).toContainText(TINA.name);
  const mark = page.locator(`[data-turn="${firstId}"]`).getByTestId("steer-mark");
  await expect(mark).toHaveAttribute("data-state", "waiting");
  await expect(mark).toHaveText(STEER_WAITING);
  await expect(secondBubble).toHaveCount(0);
  await expect(page.getByTestId("prompt-bubble").filter({ hasText: second })).toHaveCount(0);
  await expectPrompt(
    sessionId,
    second,
    { status: "dispatched", steeredInto: firstId },
    "the API reads the second prompt dispatched into the first, not yet read",
  );
  if (test.info().project.name !== "mobile") {
    await mark.hover();
    await expect(page.getByText(STEER_WAITING_TOOLTIP, { exact: true }).last()).toBeVisible();
    await page.mouse.move(4, 4);
  }
  await expectNoSidewaysScroll(page, "session with a steer waiting to be read");
  await captureReview(page, `07131116-steer-waiting-${tag}`);
  for (const view of [summary, verbose, normal]) {
    await showDetails(page);
    await view.check();
    await expect(view).toBeChecked();
    const name = await view.inputValue();
    await hideDetails(page);
    await expect(mark).toHaveAttribute("data-state", "waiting");
    await expect(steered).toContainText(TINA.name);
    await expect(shownBubbles(page)).toHaveCount(1);
    await expect(bubble(page, third)).toHaveCount(1);
    await expect(running.getByTestId("working")).toHaveCount(1);
    await expect(announcer).toHaveAttribute("data-observed", "0");
    if (view === summary) {
      await expect(running.getByTestId("tool-card")).toHaveCount(0);
      await expect(running.getByTestId("thought-line")).toHaveCount(0);
    }
    await expectNoSidewaysScroll(page);
    await captureReview(page, `wz-stream-${name}-live-${tag}`);
  }

  // ---- released: the steer is read ("Steer received", axe again for the green), the turn folds into "Worked for…"
  // and "Continued for…", and its answer lists the steer; the API reads it completed in the first turn
  releaseHold();
  const firstTurn = page.locator(`[data-turn="${firstId}"]`);
  await expect(mark).toHaveAttribute("data-state", "received", { timeout: 30_000 });
  await expect(mark).toHaveText(STEER_RECEIVED);
  // One mark per steer: the waiting one became the received one, never a second `steer-mark`.
  await expect(firstTurn.getByTestId("steer-mark")).toHaveCount(1);
  await axeBothThemes(page);
  await expect(firstTurn.getByTestId("assistant-message").last()).toContainText(`Steered: ${second}`, {
    timeout: 30_000,
  });
  await expect(page.locator(`[data-turn="${firstId}"][data-turn-running]`)).toHaveCount(0, {
    timeout: 30_000,
  });
  await expect(firstTurn.getByTestId("turn-summary").first()).toHaveText(/^Worked for/);
  await expect(firstTurn.getByTestId("turn-continued").first()).toHaveText(/^Continued for/);
  // Review WR-10 (D-07): the fold rows are 44 px targets on a phone (each checked inside its own fold).
  await expectTouchTargets(page, firstTurn.getByTestId("turn-summary").first().locator(".."));
  await expectTouchTargets(page, firstTurn.getByTestId("turn-continued").first().locator(".."));
  await expect(firstTurn.getByTestId("steered-prompt").filter({ hasText: second })).toBeVisible();
  await expect
    .poll(async () => await promptByBody(sessionId, second), {
      timeout: 30_000,
      message: "the API reads the steer completed with the first turn",
    })
    .toMatchObject({ status: "completed", steeredInto: firstId });
  await expectNoSidewaysScroll(page, "session with a received steer");
  await captureReview(page, `07131116-steer-received-${tag}`);

  // ---- the third prompt then runs as its own turn and the session ends idle
  await expect
    .poll(
      async () => {
        const d = await detail(sessionId);
        const p3 = d.prompts.find((p) => p.body === third);
        return { session: d.session.status, third: p3?.status, steeredInto: p3?.steeredInto ?? null };
      },
      { timeout: 60_000, message: "the third prompt runs as its own turn and the session ends idle" },
    )
    .toEqual({ session: "idle", third: "completed", steeredInto: null });
  const thirdId = (await promptByBody(sessionId, third))?.id ?? "";
  await expect(page.locator(`[data-turn="${thirdId}"]`)).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId("timeline-queued")).toHaveCount(0);
  await expect(announcer).toHaveText(STEER_RECEIVED);
  await expect(announcer).toHaveAttribute("data-observed", "1");
  const scroller = page.getByTestId("session-scroller");
  await scroller.evaluate((el) => {
    el.scrollTop = 0;
  });
  const top = () => firstTurn.evaluate((node) => node.getBoundingClientRect().top);
  const initial = await top();
  for (const view of [verbose, normal, summary]) {
    await showDetails(page);
    await view.check();
    await expect(view).toBeChecked();
    const name = await view.inputValue();
    await hideDetails(page);
    await expect.poll(async () => Math.abs((await top()) - initial)).toBeLessThan(2);
    await expect(firstTurn.getByTestId("steer-mark")).toHaveCount(1);
    await expect(firstTurn.getByTestId("assistant-message").last()).toContainText(`Steered: ${second}`);
    await expect(announcer).toHaveAttribute("data-observed", "1");
    await axeBothThemes(page);
    await captureReview(page, `wz-stream-${name}-history-${tag}`);
  }
  await expect(firstTurn.getByTestId("turn-outcome")).toBeVisible();
  await expect(firstTurn.getByTestId("tool-card")).toHaveCount(0);
  const details = firstTurn.getByTestId("turn-details");
  await details.press("Enter");
  await expect(details).toBeFocused();
  await expect(details).toHaveAttribute("aria-expanded", "true");
  await expect(firstTurn.getByTestId("tool-card").first()).toBeVisible();
  await expect(firstTurn.getByTestId("tool-details")).toHaveCount(0);
  await details.press("Space");
  await expect(details).toBeFocused();
  await expect(firstTurn.getByTestId("tool-card")).toHaveCount(0);
  await page.reload();
  await expect(mark).toHaveAttribute("data-state", "received", { timeout: 30_000 });
  await expect(announcer).toHaveText("");

  // A pending decision stays actionable while density changes, including after a denial.
  actionRules.push(await grantSessionAction(admin, await userIdOf(tina), G.APPROVE));
  // The first session still owns its checkout even after its turn finishes.
  const projectId = device?.extraProjectIds[`wztl-decision-${run}`];
  expect(projectId).toBeTruthy();
  expect(projectId).not.toBe(device?.projectId);
  const decision = await tina.post("/api/v1/work-sessions", {
    data: {
      projectId,
      runtime: "claude-code",
      permissionMode: "default",
      title: "Decision review",
      prompt: "Check the draft",
    },
  });
  expect(decision.status()).toBe(200);
  const decisionId = ((await decision.json()) as { id: string }).id;
  sessionIds.push(decisionId);
  await page.goto(`${BASE_URL}/work-zone/${decisionId}`);
  const banner = page.getByTestId("approval-banner");
  await expect(banner).toBeVisible({ timeout: 30_000 });
  for (const view of [summary, normal, verbose, summary]) {
    await showDetails(page);
    await view.check();
    await hideDetails(page);
    await expect(banner).toHaveCount(1);
    await expect(banner.getByTestId("approve-once")).toBeEnabled();
    await expect(banner.getByTestId("deny")).toBeEnabled();
  }
  await banner.getByTestId("deny").click();
  await banner.getByTestId("deny-comment").fill("Leave the draft as is");
  await banner.getByTestId("confirm-deny").click();
  await expect(banner).toHaveCount(0);
  await expect(page.getByTestId("session-view")).toHaveAttribute("data-status", "idle", { timeout: 30_000 });
  await expect(page.getByTestId("approval-line")).toHaveAttribute("data-status", "denied");
  await expect(page.getByTestId("assistant-message").last()).toBeVisible();

  // A helper's work after its turn, or a long session whose prompts scrolled out of the loaded events: no turn holds it,
  // and Normal still folds it. Only Verbose lists each tool.
  const ended = (n: number) => ({
    type: "tool.completed",
    toolUseId: `helper-${n}`,
    ok: true,
    summary: "Tool completed",
  });
  const text = "Halfway there.";
  const helper = [
    ...Array.from({ length: 8 }, (_, n) => ended(n)),
    { type: "assistant.message", messageId: "helper-note", text },
    ...Array.from({ length: 6 }, (_, n) => ended(20 + n)),
  ];
  const detailUrl = new RegExp(`/api/v1/work-sessions/${sessionId}(\\?.*)?$`);
  await page.route(detailUrl, async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { events: Array<{ event: unknown }>; prompts: unknown[] };
    expect(body.events.length).toBeGreaterThanOrEqual(helper.length);
    body.events = body.events.slice(-helper.length).map((row, i) => ({ ...row, event: helper[i] }));
    body.prompts = [];
    await route.fulfill({ response, json: body });
  });
  await page.goto(`${BASE_URL}/work-zone/${sessionId}`);
  const stream = page.getByTestId("event-stream");
  await inDetails(page, () => normal.check());
  await expect(stream.getByTestId("tool-group")).toHaveText([/^Used 8 tools/, /^Used 6 tools/]);
  await expect(stream.getByText(text)).toBeVisible();
  await expect(stream.getByTestId("tool-card").filter({ visible: true })).toHaveCount(0);
  await expectNoSidewaysScroll(page, "work outside a loaded turn");
  await axeBothThemes(page);
  await captureReview(page, `wz-stream-loose-normal-${tag}`);
  await stream.getByRole("button", { name: "Used 8 tools" }).click();
  await expect(stream.getByTestId("tool-card").filter({ visible: true })).toHaveCount(8);
  await inDetails(page, () => verbose.check());
  await expect(stream.getByTestId("tool-group")).toHaveCount(0);
  await expect(stream.getByTestId("tool-card").filter({ visible: true })).toHaveCount(14);
  await page.unroute(detailUrl);

  // A turn so long that its start scrolled out of the loaded events: its prompt leads its work, and is not "sending".
  await page.route(detailUrl, async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as {
      session: object;
      events: Array<{ event: unknown }>;
      prompts: object[];
    };
    const last = body.prompts.at(-1);
    const dispatchedAt = new Date(Date.now() - 4.5 * 3_600_000).toISOString();
    body.session = { ...body.session, status: "running" };
    body.events = body.events.slice(-helper.length).map((row, i) => ({ ...row, event: helper[i] }));
    body.prompts = [{ ...last, status: "running", steeredInto: null, completedAt: null, dispatchedAt }];
    await route.fulfill({ response, json: body });
  });
  await page.goto(`${BASE_URL}/work-zone/${sessionId}`);
  await inDetails(page, () => normal.check());
  const long = stream.locator("[data-turn-running]");
  await expect(long.getByTestId("prompt-bubble")).toBeVisible();
  await expect(long.getByTestId("tool-group")).toHaveCount(2);
  await expect(long.getByText(/^Working for 4h 30m/)).toBeVisible();
  await expect(stream.getByText(/sending to/)).toHaveCount(0);
  await expectNoSidewaysScroll(page, "a running turn without its start");
  await axeBothThemes(page);
  await captureReview(page, `wz-stream-long-turn-${tag}`);
  await page.unroute(detailUrl);
});
