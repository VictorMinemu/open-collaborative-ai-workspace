import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  expect,
  type Page,
  type Request,
} from "@playwright/test";
import { WORK_SESSION_GRAINS as G } from "../../packages/contracts/src/permissions";
import { expectNoSeriousA11y } from "../support/a11y";
import { type Actor, apiAs, BASE_URL, ensureMember, openAs } from "../support/actors";
import { test } from "../support/keys-test";
import {
  captureReview,
  expectNoSidewaysScroll,
  expectTouchTargets,
  unnamedControls,
} from "../support/layout";
import { onPhone, openPhonePanel, workingControl } from "../support/session-controls";
import { grantSessionAction } from "../support/work-zone-actions";
import { type FakeDeviceHandle, startFakeDevice } from "../support/work-zone-device";
import { ADMIN } from "./env";

/**
 * Steering a running Work Zone turn with a queued prompt (Phase 07.13.1.1.4, D-03, D-06, D-08, D-10; WZST-04, WZST-05;
 * ADR-0051) end to end on the real API, web and local-runtime daemon in fake-runtime mode, at 1440 and 390, light and
 * dark. Stella (a developer, this spec's own actor) owns a device whose fake runtime announces steer and holds each turn
 * (`OCW_RUNTIME_FAKE_HOLD_FILE`) until the spec releases it:
 * - while her first prompt runs (Edit without asking, so no approval interrupts), she queues a second and a third; the
 *   Queue offers **Steer** on both, its tooltip names the shortcut; the panel passes axe in both themes, names every
 *   control, never scrolls sideways and keeps the Steer controls (queue and composer) at 44 px on phones;
 * - Steer on the second: it leaves the queue and its bubble (Steer received mark, 07.13.1.1.6) appears inside the running turn, and the API
 *   reads it `running` with `steeredInto` = the first prompt (D-03, D-08);
 * - released, the turn's answer lists `Steered: <its first line>`, then the third prompt runs as its own turn and the
 *   session ends idle (the D-06 arbiter: the queue moves once the last prompt of the turn ends);
 * - the composer path: with a new turn held, ⌘/Ctrl+Shift+Enter submits one targeted Steer, with no "Queued" toast,
 *   and the steered bubble appears in the running turn.
 * Each check reads the API as well as the page. The review screenshots are `07131114-*` (D-10). `afterAll` archives the
 * spec's sessions, stops the device, removes the temp dirs, closes the contexts and disposes the API contexts.
 */

test.describe.configure({ mode: "serial" });

const STELLA: Actor = {
  name: "Stella Steer",
  email: "stella-wzst@ocw.test",
  password: "stella-e2e-password-123",
};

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

let admin: APIRequestContext;
let stella: APIRequestContext;
let tag = "";
let run = "";
let mobile = false;
let device: FakeDeviceHandle | null = null;
let holdDir = "";
let release = "";
const contexts: BrowserContext[] = [];
const sessionIds: string[] = [];
const actionRules: string[] = [];

async function open(browser: Browser): Promise<Page> {
  const { context, page } = await openAs(browser, STELLA, test.info().project.name);
  contexts.push(context);
  return page;
}

async function detail(id: string): Promise<Detail> {
  const res = await stella.get(`/api/v1/work-sessions/${id}`);
  expect(res.ok(), `GET /work-sessions/${id}: ${res.status()}`).toBe(true);
  return (await res.json()) as Detail;
}

const promptByBody = async (sessionId: string, body: string): Promise<Prompt | undefined> =>
  (await detail(sessionId)).prompts.find((p) => p.body === body);

/** Opens the Queue: the side panel on a wide screen, the sheet on a phone. */
async function openQueue(page: Page): Promise<void> {
  if (mobile) await openPhonePanel(page, "queue");
  else await page.getByTestId("tab-queue").click();
  await expect(page.getByTestId("queue-panel")).toBeVisible();
}

/** On a phone the Queue is a sheet over the timeline: close it to look at the turn. */
async function closeQueueSheet(page: Page): Promise<void> {
  if (!mobile) return;
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("queue-panel")).toBeHidden();
}

/** Types into the composer and presses Queue (the form's submit). */
async function queuePrompt(page: Page, body: string): Promise<void> {
  await page.getByTestId("composer").fill(body);
  await page.getByTestId("send-prompt").click();
  await expect(page.getByTestId("composer")).toHaveValue("");
}

/** The fake holds the next turn until `release` exists; removing it arms the hold again. */
const hold = () => rmSync(release, { force: true });
const releaseHold = () => writeFileSync(release, "go");

test.use({ trace: "off", screenshot: "off", video: "off" });
test.beforeAll(async ({ privateOutput }) => {
  void privateOutput;
  test.setTimeout(180_000);
  mobile = test.info().project.name === "mobile";
  tag = mobile ? "390" : "1440";
  run = `${tag}-${Date.now().toString(36)}`;
  admin = await apiAs(ADMIN);
  const stellaId = await ensureMember(admin, STELLA, "developer");
  for (const permission of [G.QUEUE, G.STEER, G.REORDER_QUEUE] as const) {
    actionRules.push(await grantSessionAction(admin, stellaId, permission));
  }
  stella = await apiAs(STELLA);
  holdDir = mkdtempSync(join(tmpdir(), "ocw-e2e-steer-hold-"));
  release = join(holdDir, "release");
  device = await startFakeDevice(stella, {
    name: `E2E Steer ${run}`,
    projectName: `wzst-${run}`,
    env: { OCW_RUNTIME_FAKE_DELAY_MS: "600", OCW_RUNTIME_FAKE_HOLD_FILE: release },
  });
});

test.afterAll(async ({ privateOutput }) => {
  void privateOutput;
  // A held turn would keep the session busy: release it before archiving.
  if (release) releaseHold();
  for (const c of contexts) await c.close().catch(() => undefined);
  for (const id of sessionIds) {
    for (const api of [stella, admin]) {
      const res = await api?.post(`/api/v1/work-sessions/${id}/archive`, { data: {} }).catch(() => null);
      if (res?.ok()) break;
    }
  }
  await device?.stop().catch(() => undefined);
  if (holdDir) rmSync(holdDir, { recursive: true, force: true });
  await stella?.dispose();
  try {
    for (const id of actionRules.reverse()) {
      expect.soft((await admin.delete(`/api/v1/permission-rules/${id}`)).ok()).toBe(true);
    }
  } finally {
    await admin?.dispose();
  }
});

test("Steer a queued prompt into the running turn from the Queue and from the composer", async ({
  browser,
}) => {
  test.setTimeout(300_000);
  const first = `Add a CHANGELOG entry for ${run}`;
  const second = `Also mention the migration ${run}`;
  const third = `Then bump the version ${run}`;
  hold();
  const created = await stella.post("/api/v1/work-sessions", {
    data: {
      projectId: device?.projectId,
      runtime: "claude-code",
      permissionMode: "acceptEdits",
      title: `Steer ${run}`,
      prompt: first,
    },
  });
  expect(created.ok(), await created.text()).toBe(true);
  const sessionId = ((await created.json()) as { id: string }).id;
  sessionIds.push(sessionId);
  // D-02: the device announced steer for Claude Code in its hello, so the session is steerable for every viewer.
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

  // ---- two prompts queued while the turn is held; the composer offers Steer beside Queue
  await queuePrompt(page, second);
  await queuePrompt(page, third);
  const composerSteer = page.getByTestId("composer-steer");
  // A phone shows both over a written text; with nothing to send, Stop has the place.
  if (onPhone(page)) {
    await expect(composerSteer).toHaveCount(0);
    await page.getByTestId("composer").fill("Something to send");
  }
  await expect(composerSteer.getByTestId("steer-send")).toBeVisible();
  await expect(page.getByTestId("send-prompt")).toHaveAccessibleName("Add to queue");
  await expectTouchTargets(page, '[data-testid="composer-steer"]');
  if (onPhone(page)) await page.getByTestId("composer").fill("");

  // ---- the Queue: Steer on both, the tooltip names the shortcut; axe in both themes, names, 390 px, 44 px
  await openQueue(page);
  const items = page.getByTestId("queued-prompt");
  const secondItem = items.filter({ hasText: second });
  const thirdItem = items.filter({ hasText: third });
  await expect(secondItem.getByTestId("steer-prompt")).toBeVisible({ timeout: 15_000 });
  await expect(thirdItem.getByTestId("steer-prompt")).toBeVisible();
  if (!mobile) {
    const trigger = secondItem.getByTestId("steer-actions");
    const steer = trigger.getByTestId("steer-prompt");
    await expect(steer).toBeEnabled();
    // A fresh decision can replace this row while its hover delay is running.
    // Only a detached trigger warrants entering the newly authorized button again.
    const original = await trigger.elementHandle();
    await steer.hover();
    await expect
      .poll(() => original.evaluate((el) => !el.isConnected || el.hasAttribute("data-popup-open")))
      .toBe(true);
    if (!(await original.evaluate((el) => el.isConnected))) {
      await page.mouse.move(4, 4);
      await expect(steer).toBeEnabled();
      await steer.hover();
    }
    await original.dispose();
    await expect(trigger).toHaveAttribute("data-popup-open", "");
    await expect(page.getByText(/^Send into the current turn · (⌘⇧Enter|Ctrl\+Shift\+Enter)$/)).toBeVisible();
    await page.mouse.move(4, 4);
  }
  await expectNoSeriousA11y(page, '[data-testid="queue-panel"]');
  await page.emulateMedia({ colorScheme: "dark" });
  await expectNoSeriousA11y(page, '[data-testid="queue-panel"]');
  await page.emulateMedia({ colorScheme: "light" });
  expect(await unnamedControls(page)).toEqual([]);
  await expectNoSidewaysScroll(page, "session with the queue open");
  await expectTouchTargets(page, '[data-testid="steer-actions"]');
  await captureReview(page, `07131114-queue-steer-${tag}`);

  // ---- Steer the second: "Steering…" while it travels (the fake joins at once), then it leaves the queue and
  // appears inside the running turn with Stella's name and the Steer received mark (07.13.1.1.6); the API agrees (D-03, D-08)
  const promptsPath = `/api/v1/work-sessions/${sessionId}/prompts`;
  const selected = page.waitForRequest((request) => {
    const path = new URL(request.url()).pathname;
    return request.method() === "POST" && path.startsWith(`${promptsPath}/`) && path.endsWith("/steer");
  });
  await secondItem.getByTestId("steer-prompt").click();
  const queued = (await selected).postDataJSON();
  expect(queued.operationId).toEqual(expect.any(String));
  expect(queued.expectedVersion).toBeGreaterThan(0);
  expect(queued.expectedQueueRevision).toBeGreaterThan(0);
  await expect(secondItem).toHaveCount(0, { timeout: 15_000 });
  await expect(thirdItem.getByTestId("steer-prompt")).toBeVisible();
  await expect
    .poll(async () => await promptByBody(sessionId, second), {
      timeout: 15_000,
      message: "the API reads the second prompt as joined to the first",
    })
    .toMatchObject({ status: "running", steeredInto: firstId });
  await closeQueueSheet(page);
  const running = page.locator(`[data-turn="${firstId}"][data-turn-running]`);
  const steered = running.getByTestId("steered-prompt").filter({ hasText: second });
  await expect(steered).toBeVisible({ timeout: 15_000 });
  await expect(steered).toContainText(STELLA.name);
  await expect(steered.getByTestId("steer-mark")).toHaveText("Steer received");
  // Never a turn of its own, and never a pending bubble.
  await expect(page.getByTestId("prompt-bubble").filter({ hasText: second })).toHaveCount(0);
  await expectNoSidewaysScroll(page, "session with a steered prompt");
  await captureReview(page, `07131114-steered-in-turn-${tag}`);

  // ---- released: the answer lists the steer, then the third prompt runs as its own turn and the session ends idle
  releaseHold();
  await expect(
    page.locator(`[data-turn="${firstId}"]`).getByTestId("assistant-message").last(),
  ).toContainText(`Steered: ${second}`, { timeout: 30_000 });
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
  expect(await promptByBody(sessionId, second)).toMatchObject({ status: "completed", steeredInto: firstId });

  // ---- the composer: with a new turn held, ⌘/Ctrl+Shift+Enter submits one targeted Steer, no "Queued" toast
  const fourth = `Write a short release note ${run}`;
  const fifth = `Keep it under five lines ${run}`;
  hold();
  const next = await stella.post(`/api/v1/work-sessions/${sessionId}/prompts`, {
    data: { operationId: crypto.randomUUID(), body: fourth },
  });
  expect(next.ok(), await next.text()).toBe(true);
  const fourthId = ((await next.json()) as { id: string }).id;
  await expect(workingControl(page)).toBeVisible({ timeout: 30_000 });
  await expect(page.locator(`[data-turn="${fourthId}"][data-turn-running]`)).toBeVisible({ timeout: 30_000 });
  await page.getByTestId("composer").fill(fifth);
  await expect(page.getByTestId("steer-send")).toBeEnabled();
  // Review IN-06: every toast shown from here on is recorded as it appears, so "no Queued toast" cannot pass vacuously
  // before one could render, nor miss one that came and went.
  await page.evaluate(() => {
    const seen: string[] = [];
    (window as unknown as { __ocwToasts: string[] }).__ocwToasts = seen;
    new MutationObserver(() => {
      for (const el of document.querySelectorAll("[data-sonner-toast]")) {
        const text = el.textContent ?? "";
        if (!seen.includes(text)) seen.push(text);
      }
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
  });
  // Count both endpoints through the acknowledgement to catch a second, racing write.
  const submissions: string[] = [];
  const observe = (request: Request) => {
    const path = new URL(request.url()).pathname;
    if (request.method() === "POST" && (path === promptsPath || path.startsWith(`${promptsPath}/`))) {
      submissions.push(path);
    }
  };
  page.on("request", observe);
  const direct = page.waitForRequest(
    (request) => request.method() === "POST" && new URL(request.url()).pathname === promptsPath,
  );
  await page.getByTestId("composer").press("ControlOrMeta+Shift+Enter");
  const instruction = (await direct).postDataJSON();
  expect(instruction.operationId).toEqual(expect.any(String));
  expect(instruction.requestedMode).toBe("steer");
  expect(instruction.expectedActivePromptId).toBe(fourthId);
  expect(instruction.expectedAttemptId).toEqual(expect.any(String));
  expect(instruction.expectedQueueRevision).toBeGreaterThan(0);
  await expect(page.getByTestId("composer")).toHaveValue("");
  const composed = page
    .locator(`[data-turn="${fourthId}"][data-turn-running]`)
    .getByTestId("steered-prompt")
    .filter({ hasText: fifth });
  await expect(composed).toBeVisible({ timeout: 15_000 });
  // Waiting and received prompts share a bubble. Check the acknowledgement
  // before reading the committed join and the complete toast history.
  await expect(composed.getByTestId("steer-mark")).toHaveText("Steer received");
  page.off("request", observe);
  expect(submissions).toEqual([promptsPath]);
  await expect(composed).toContainText(STELLA.name);
  const toasts = await page.evaluate(() => (window as unknown as { __ocwToasts: string[] }).__ocwToasts);
  expect(toasts.filter((t) => t.includes("Queued"))).toEqual([]);
  expect(await promptByBody(sessionId, fifth)).toMatchObject({ status: "running", steeredInto: fourthId });
  await captureReview(page, `07131114-composer-steer-${tag}`);

  // The empty composer must follow the new first eligible row. Neither a queue
  // editor nor an active input method may submit that row on the user's behalf.
  const sixth = `Compare earlier notes ${run}`;
  const seventh = `Verify release dates ${run}`;
  await queuePrompt(page, sixth);
  await queuePrompt(page, seventh);
  const waiting = page.getByTestId("timeline-queued");
  await expect(waiting).toHaveCount(2, { timeout: 15_000 });
  await expect(waiting.first()).toContainText(sixth);
  const chosen = waiting.filter({ hasText: seventh });
  const chosenId = (await promptByBody(sessionId, seventh))!.id;
  const inlinePin = chosen.getByTestId("timeline-run-next");
  await expect(inlinePin).toBeEnabled();
  if (mobile) await inlinePin.tap();
  else await inlinePin.press("Enter");
  await expect(waiting.first()).toContainText(seventh, { timeout: 15_000 });
  await expect(chosen.getByTestId("timeline-queue-position")).toHaveText("#1 in queue");
  await expect(chosen.getByTestId("timeline-edit")).toBeEnabled();
  const shortcut = "ControlOrMeta+Shift+Enter";
  submissions.length = 0;
  page.on("request", observe);
  await chosen.getByTestId("timeline-edit").press("Enter");
  const editor = waiting.getByRole("textbox", { name: "Edit prompt" });
  await editor.press(shortcut);
  await waiting.getByRole("button", { name: "Cancel" }).press("Enter");
  const composer = page.getByTestId("composer");
  await composer.focus();
  await composer.dispatchEvent("keydown", { key: "Enter", ctrlKey: true, shiftKey: true, isComposing: true });
  expect((await promptByBody(sessionId, seventh))?.status).toBe("queued");
  expect(submissions).toHaveLength(0);
  await expect(chosen.getByTestId("timeline-steer")).toBeEnabled();
  const target = `${promptsPath}/${chosenId}/steer`;
  const [response] = await Promise.all([
    page.waitForResponse((r) => new URL(r.url()).pathname === target && r.request().method() === "POST"),
    composer.press(shortcut),
  ]);
  expect(response.status()).toBe(200);
  await expect(
    page
      .locator(`[data-turn="${fourthId}"]`)
      .getByTestId("steered-prompt")
      .filter({ hasText: seventh })
      .getByTestId("steer-mark"),
  ).toHaveText("Steer received", { timeout: 15_000 });
  page.off("request", observe);
  expect(submissions).toEqual([target]);
  await expect(waiting).toHaveCount(1);
  await expect(waiting.first()).toContainText(sixth);
  expect(await promptByBody(sessionId, seventh)).toMatchObject({ status: "running", steeredInto: fourthId });

  releaseHold();
  await expect
    .poll(async () => (await detail(sessionId)).session.status, {
      timeout: 60_000,
      message: "the composer's steer ends with its turn and the session goes idle",
    })
    .toBe("idle");
  expect(await promptByBody(sessionId, fifth)).toMatchObject({ status: "completed", steeredInto: fourthId });
  expect(await promptByBody(sessionId, seventh)).toMatchObject({
    status: "completed",
    steeredInto: fourthId,
  });
  expect(await promptByBody(sessionId, sixth)).toMatchObject({ status: "completed", steeredInto: null });
});
