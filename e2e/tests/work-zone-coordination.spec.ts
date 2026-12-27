import { randomUUID } from "node:crypto";
import { expect, type Page } from "@playwright/test";
import { Id } from "../../packages/contracts/src/common";
import { WORK_SESSION_GRAINS as G } from "../../packages/contracts/src/permissions";
import {
  UpdatePromptRequest,
  WorkPrompt,
  WorkSessionDetail,
  WorkSessionDiff,
} from "../../packages/contracts/src/work-session";
import { expectNoSeriousA11y } from "../support/a11y";
import { apiAs, BASE_URL, ensureMember, openAs, userIdOf } from "../support/actors";
import { mockup, pasteFiles } from "../support/files";
import { test } from "../support/keys-test";
import { expectNoSidewaysScroll } from "../support/layout";
import {
  hideDetails,
  onPhone,
  openPhonePanel,
  sessionActions,
  sessionHeader,
  showDetails,
} from "../support/session-controls";
import { accessFixture, privateFile } from "../support/work-zone-access";
import { releaseFixtureCheckout, startFakeDevice } from "../support/work-zone-device";
import { createTeamProject, linkRepo, removeTeamProject, shareDevice } from "../support/work-zone-projects";
import { ADMIN, API_URL } from "./env";

test.use({ trace: "off", screenshot: "off", video: "off" });
const timeout = 20_000;
const header = sessionHeader;
const view = (page: Page) => page.getByTestId("session-view");
const panel = (page: Page) => page.getByTestId("session-panel");
const queue = (page: Page) => page.getByTestId("queue-panel");
const button = (page: Page, name: string) => header(page).getByRole("button", { name, exact: true });
const row = (page: Page, prompt: WorkPrompt) =>
  queue(page).locator(`[data-testid="queued-prompt"][data-prompt-id="${prompt.id}"]`);

async function detail(page: Page, path: string) {
  const r = await page.request.get(API_URL + path, { headers: { origin: BASE_URL } });
  expect(r.status()).toBe(200);
  return WorkSessionDetail.parse(await r.json());
}

async function submit(page: Page, path: string, text: string) {
  const input = page.getByTestId("composer");
  await expect(input).toBeEnabled({ timeout });
  await input.fill(text);
  await expect(page.getByTestId("send-prompt")).toBeEnabled({ timeout });
  const [res] = await Promise.all([
    page.waitForResponse((r) => r.url() === `${API_URL}${path}/prompts` && r.request().method() === "POST", {
      timeout,
    }),
    page.getByTestId("send-prompt").press("Enter"),
  ]);
  expect(res.status()).toBe(200);
  const prompt = WorkPrompt.parse(await res.json());
  expect(prompt.body === text).toBe(true);
  await expect(input).toHaveValue("");
  return prompt;
}

async function online(page: Page, title: string) {
  await expect(view(page)).toHaveAttribute("data-status", "idle", { timeout });
  const bar = header(page);
  await expect(bar.getByTestId("session-title")).toHaveText(title);
  await showDetails(page);
  await expect(bar.getByTestId("session-host").getByRole("img", { name: "Online" })).toBeVisible();
  await expect(bar.getByTestId("session-runtime")).toHaveText("Claude Code");
  await expect(bar.getByTestId("session-mode")).toHaveText("Ask first");
  await expect(bar.getByTestId("session-model")).not.toBeEmpty();
  await expect(bar.getByTestId("queue-count")).toHaveText("0");
  if (!onPhone(page)) await expect(bar.getByRole("region", { name: "Session details" })).toBeVisible();
  await expectNoSidewaysScroll(page);
  await hideDetails(page);
}

async function openQueue(page: Page) {
  if (!(await queue(page).isVisible())) {
    if (onPhone(page)) await openPhonePanel(page, "queue");
    else await button(page, "Queue").press("Enter");
  }
  await expect(panel(page)).toHaveAttribute("data-panel", "queue", { timeout });
  await expect(queue(page)).toBeVisible({ timeout });
}

async function update(page: Page, path: string, prompt: WorkPrompt, name: RegExp, status: 200 | 409) {
  const [response] = await Promise.all([
    page.waitForResponse(
      (r) => r.request().method() === "PATCH" && r.url() === `${API_URL}${path}/prompts/${prompt.id}`,
      { timeout },
    ),
    row(page, prompt).getByRole("button", { name }).press("Enter"),
  ]);
  expect(response.status()).toBe(status);
  return UpdatePromptRequest.parse(response.request().postDataJSON());
}

async function retryEdit(a: Page, b: Page, path: string, edit: WorkPrompt, next: WorkPrompt) {
  const mine = row(b, edit);
  const input = mine.getByRole("textbox");
  const draft = "Check the revised dates";
  const before = (await detail(b, path)).session.queueRevision;
  await mine.getByRole("button", { name: /^Edit prompt 1 by / }).press("Enter");
  await input.fill(draft);
  const moved = await update(a, path, next, /Move up/, 200);
  expect(moved.index).toBe(0);
  expect(moved.expectedQueueRevision).toBe(before);
  await expect(row(a, next)).toBeFocused({ timeout });
  for (const page of [a, b]) {
    await expect(queue(page).locator("[data-prompt-id]").first()).toHaveAttribute("data-prompt-id", next.id);
  }
  const stale = await update(b, path, edit, /Save/, 409);
  expect(stale.expectedQueueRevision).toBe(before);
  await expect(input).toHaveValue(draft);
  await expect(mine).toContainText(edit.body);
  await expect(mine.getByRole("button", { name: /Save/ })).toBeDisabled();
  await mine.getByRole("button", { name: "Retry edit" }).press("Enter");
  await expect(input).toHaveValue(draft);
  const fresh = await update(b, path, edit, /Save/, 200);
  expect(fresh.operationId !== stale.operationId && fresh.expectedQueueRevision === before! + 1).toBe(true);
  await expect(row(a, edit)).toContainText(draft);
  await expect(input).toHaveCount(0);
  const after = await detail(a, path);
  expect(after.session.queueRevision).toBe(before! + 2);
  expect(after.prompts.filter((p) => p.status === "queued").map((p) => p.id)).toEqual([next.id, edit.id]);
}

async function presence(page: Page, witness: Page, id: string, path: string, mobile: boolean) {
  const dot = header(witness)
    .locator(`[data-testid="presence-avatar"][data-user-id="${id}"]`)
    .getByTestId("presence-dot");
  const seen = (label: string) => expect(dot).toHaveAccessibleName(label, { timeout });
  await seen("Active");
  await showDetails(page);
  const follow = button(page, "Follow");
  if (mobile) await follow.tap();
  else await follow.press("Enter");
  await expect(button(page, "Unfollow")).toBeEnabled({ timeout });
  await hideDetails(page);
  await seen("Following");
  expect((await detail(page, path)).following).toBe(true);
  expect((await detail(witness, path)).following).toBe(false);
  const text = page.getByTestId("composer");
  await text.fill("Review dates");
  await seen("Typing");
  await text.fill("");
  await text.blur();
  await seen("Following");
  if (mobile) await openPhonePanel(page, "changes");
  else await button(page, "Changes").press("Enter");
  await expect(page.getByTestId("changes-panel")).toBeVisible({ timeout });
  await seen("Viewing diff");
  await dismissPanel(page);
  await seen("Following");
  // Synthetic headless windows do not background each other on activation.
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await seen("Away");
  await page.evaluate(() => {
    Reflect.deleteProperty(document, "hidden");
    Reflect.deleteProperty(document, "visibilityState");
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await seen("Following");
}

async function dismissPanel(page: Page) {
  await panel(page).getByRole("button", { name: "Close panel" }).press("Escape");
  await expect(panel(page)).toHaveCount(0);
}

async function inspectPanels(page: Page, watch: Page) {
  await showDetails(page);
  const share = header(page).getByTestId("session-share");
  await expect(share).toContainText("Share");
  const chip = share.getByTestId("visibility-chip");
  await expect(chip).toHaveAccessibleName(/Change who can see this session$/);
  await chip.press("Enter");
  const readers = page.getByTestId("visibility-panel");
  await expect(readers).toBeVisible({ timeout });
  await expect(readers).not.toHaveAttribute("data-loading", "true");
  await page.keyboard.press("Escape");
  await expect(readers).toHaveCount(0);
  await expect(onPhone(page) ? sessionActions(page) : chip).toBeFocused();
  await showDetails(watch);
  await expect(header(watch).getByTestId("session-share")).toHaveCount(0);
  await hideDetails(watch);
  for (const [opener, tab] of [
    ["session-people-button", "people"],
    ["session-usage", "context"],
  ] as const) {
    await showDetails(page);
    const control = page.getByTestId(opener);
    await control.press("Enter");
    await expect(panel(page)).toHaveAttribute("data-panel", tab);
    await expect(panel(page).getByTestId(`${tab}-heading`)).toBeFocused();
    await expectNoSidewaysScroll(page);
    await dismissPanel(page);
    await expect(onPhone(page) ? sessionActions(page) : control).toBeFocused();
  }
}

async function layout(page: Page) {
  const original = page.viewportSize()!;
  for (const [width, text] of [
    [original.width, 200],
    [320, 100],
  ] as const) {
    await page.setViewportSize({ width, height: original.height });
    await page.evaluate((value) => {
      document.documentElement.style.fontSize = `${value}%`;
    }, text);
    await expectNoSidewaysScroll(page);
    await expect
      .poll(() => queue(page).evaluate((el) => el.scrollWidth - el.clientWidth))
      .toBeLessThanOrEqual(1);
    await expect(queue(page).getByTestId("queued-prompt")).toHaveCount(2);
  }
  await page.evaluate(() => {
    document.documentElement.style.removeProperty("font-size");
  });
  await page.setViewportSize(original);
  await expect(queue(page)).toBeVisible();
}

async function joinAndFinish(
  a: Page,
  b: Page,
  watch: Page,
  path: string,
  first: WorkPrompt,
  next: WorkPrompt,
  edit: WorkPrompt,
  release: () => void,
  approving: (count: number) => void,
) {
  const hint = await submit(b, path, "Keep it concise");
  await openQueue(b);
  const steer = row(b, hint).getByTestId("steer-prompt");
  await expect(steer).toBeEnabled({ timeout });
  await steer.press("Enter");
  await expect(row(b, hint)).toHaveCount(0);
  await dismissPanel(b);
  const turn = a.locator(`[data-turn="${first.id}"]`);
  const mark = turn.getByTestId("steer-mark");
  await expect(mark).toHaveAttribute("data-state", "waiting", { timeout });
  const waiting = await detail(a, path);
  const joining = waiting.prompts.find((p) => p.id === hint.id);
  expect(joining?.status === "dispatched" && joining.steeredInto === first.id).toBe(true);
  expect(waiting.prompts.filter((p) => p.status === "queued").map((p) => p.id)).toEqual([next.id, edit.id]);
  release();
  await expect(mark).toHaveAttribute("data-state", "received", { timeout });
  const banner = a.getByTestId("approval-banner");
  const decisions = new Set<string>();
  for (const [index, p] of [first, next, edit].entries()) {
    await expect(banner).toContainText(`notes/ocw-change-${index + 1}.md`, { timeout });
    await expect(banner).toHaveAccessibleName(/wants to use Write/);
    await expect(watch.getByTestId("approve-once")).toHaveCount(0);
    const live = await detail(a, path);
    const pending = live.approvals.filter((r) => r.status === "pending");
    expect(pending.length === 1 && pending[0]?.canDecide === true).toBe(true);
    expect(live.prompts.filter((r) => r.status === "running" && !r.steeredInto).map((r) => r.id)).toEqual([
      p.id,
    ]);
    decisions.add(pending[0]!.id);
    approving(index + 1);
    await banner.getByTestId("approve-once").press("Enter");
  }
  for (const page of [a, b, watch])
    await expect(view(page)).toHaveAttribute("data-status", "idle", { timeout });
  const final = await detail(a, path);
  expect(decisions.size).toBe(3);
  expect(final.approvals).toHaveLength(3);
  expect(
    final.approvals.every(
      (r) =>
        decisions.has(r.id) &&
        r.status === "approved" &&
        r.decision === "once" &&
        r.decidedBy === first.authorUserId,
    ),
  ).toBe(true);
  expect(final.prompts).toHaveLength(4);
  expect(
    final.prompts.every(
      (p) => p.status === "completed" && (p.id === hint.id ? p.steeredInto === first.id : !p.steeredInto),
    ),
  ).toBe(true);
  await showDetails(watch);
  await expect(header(watch).getByTestId("queue-count")).toHaveText("0");
  await hideDetails(watch);
}

async function exerciseModes(page: Page) {
  const radio = (name: string) => page.getByRole("radio", { name, exact: true });
  await showDetails(page);
  await expect(radio("Normal")).toBeChecked();
  for (const [before, next] of [
    ["Normal", "Verbose"],
    ["Verbose", "Summary"],
    ["Summary", "Normal"],
  ] as const) {
    await radio(before).press("ArrowRight");
    await expect(radio(next)).toBeChecked();
    await expect(radio(next)).toBeFocused();
    await expect(view(page)).toHaveAttribute("data-status", "running");
  }
  await hideDetails(page);
}

test("a reader coordinates the next edit with the owner while a third member observes", async ({
  browser,
}, info) => {
  test.setTimeout(210_000);
  await accessFixture(
    browser,
    info.project.name,
    async (f) => {
      const { path, reader, title } = f;
      const b = reader.page;
      await online(b, title);
      await presence(b, f.peer.page, reader.userId, path, info.project.name === "mobile");
      const { owner, observer, release } = await f.coordinate();
      const a = owner.page;
      const watch = observer.page;
      for (const page of [a, b, watch]) page.setDefaultTimeout(timeout);
      for (const page of [a, b, watch]) {
        await page.emulateMedia({ reducedMotion: "reduce", colorScheme: page === b ? "dark" : "light" });
        await online(page, title);
      }
      expect((await detail(watch, path)).viewerCan).not.toContain(G.PROMPT);
      await expect(watch.locator('[data-testid="send-prompt"]:enabled')).toHaveCount(0);
      // The checkout was updated after attachment. Read the actual diff before
      // the first turn so both authorized viewers have a current change total.
      await inspectPanels(a, watch);
      const refresh = await b.request.get(`${API_URL}${path}/diff`, { headers: { origin: BASE_URL } });
      expect(refresh.status()).toBe(200);
      await f.checkReaders();
      const prompt = await submit(a, path, "Outline the review");
      for (const page of [a, b, watch])
        await expect(view(page)).toHaveAttribute("data-status", "running", { timeout });
      await exerciseModes(b);
      const edit = await submit(b, path, "Check the dates");
      const next = await submit(a, path, "Check the project name");
      expect(edit.authorUserId === reader.userId && next.authorUserId === owner.userId).toBe(true);
      for (const page of [a, b]) {
        await openQueue(page);
        await expect(row(page, edit)).toBeVisible({ timeout });
        await expect(row(page, next)).toBeVisible({ timeout });
      }
      await expect(row(a, edit).getByRole("button", { name: /^Edit\b/ })).toHaveCount(0);
      await expectNoSeriousA11y(b, '[data-testid="queue-panel"]', { requireAxe: true });
      await layout(b);
      await retryEdit(a, b, path, edit, next);
      await row(a, next).getByTestId("queue-priority").selectOption("high");
      await expect(row(b, next)).toContainText("High priority", { timeout });
      await expect(row(b, edit).getByTestId("queue-priority")).toHaveCount(0);
      await panel(a).getByRole("tab", { name: "Activity" }).press("Enter");
      await expect(a.getByTestId("activity-panel")).toBeVisible();
      await expect(view(a)).toHaveAttribute("data-status", "running");
      const snapshot = await detail(a, path);
      expect(snapshot.prompts.filter((p) => p.status === "running" && p.id === prompt.id)).toHaveLength(1);
      await dismissPanel(a);
      await dismissPanel(b);
      // Escape closes the sheet before the focus handoff to its opener.
      // Finish that handoff before activating the next header control.
      await expect(onPhone(b) ? sessionActions(b) : button(b, "Queue")).toBeFocused({ timeout });
      if (onPhone(b)) await openPhonePanel(b, "changes");
      else {
        const changes = button(b, "Changes");
        await expect(changes).toBeEnabled({ timeout });
        await changes.press("Enter");
      }
      await expect(panel(b)).toHaveAttribute("data-panel", "changes", { timeout });
      await expect(b.getByTestId("changes-panel")).toBeVisible({ timeout });
      const before = reader.seen.changed;
      await f.withdraw();
      await expect.poll(() => reader.seen.changed, { timeout }).toBeGreaterThan(before);
      await expect(b.getByTestId("changes-panel")).toHaveCount(0);
      await expect(button(b, "Changes")).toHaveCount(0);
      await expect(b.getByTestId("bar-changes")).toHaveCount(0);
      const restricted = await f.currentReader();
      await f.checkWithdrawal(restricted);
      expect(restricted.viewerCan?.includes(G.PROMPT)).toBe(true);
      expect(restricted.viewerCan?.includes(G.STEER)).toBe(true);
      expect(restricted.viewerCan?.includes(G.QUEUE)).toBe(true);
      reader.seen.allowSummary = false;
      if (await panel(b).count()) await dismissPanel(b);
      await expect(view(b)).toHaveAttribute("data-status", "running", { timeout });
      await expect(b.getByTestId("composer")).toBeVisible({ timeout });
      await showDetails(b);
      await expect(b.getByTestId(/^(?:tab|open|bar)-changes$/u)).toHaveCount(0);
      await hideDetails(b);
      await joinAndFinish(a, b, watch, path, prompt, next, edit, release, (count) => {
        f.peer.seen.approvedWrites = count;
      });
      const finalDiff = await f.peer.page.request.get(`${API_URL}${path}/diff`, {
        headers: { origin: BASE_URL },
      });
      expect(finalDiff.status()).toBe(200);
      const final = WorkSessionDiff.parse(await finalDiff.json());
      expect(
        final.files.length === 4 &&
          [privateFile, "notes/ocw-change-1.md", "notes/ocw-change-2.md", "notes/ocw-change-3.md"].every(
            (name) => final.files.some((entry) => entry.path === name && entry.status === "untracked"),
          ),
      ).toBe(true);
      expect((await f.currentReader()).viewerCan?.includes(G.DIFF_VIEW)).toBe(false);
      await f.remove();
      await expect.poll(() => reader.seen.revoked, { timeout }).toBe(1);
      await expect(view(b)).toHaveCount(0, { timeout });
      await expect(b.getByTestId("session-access-lost")).toBeVisible({ timeout });
      await expect(b.getByTestId("composer")).toHaveCount(0);
      await expect(header(a).getByTestId("session-title")).toHaveText(title);
    },
    { coordinated: true },
  );
});

test("the signed host keeps the active turn through reconnect and receives the next author's work once", async ({
  browser,
}, info) => {
  test.setTimeout(155_000);
  const admin = await apiAs(ADMIN);
  const cleanup: Array<() => Promise<unknown>> = [() => admin.dispose()];
  const tag = `relay-${randomUUID().slice(0, 8)}`;
  const file = "docs/Design 文.md";
  try {
    const host = await userIdOf(admin);
    const person = { name: "Review partner", email: `${tag}@ocw.test`, password: randomUUID() };
    const partner = await ensureMember(admin, person, "developer");
    const device = await startFakeDevice(admin, {
      name: tag,
      projectName: tag,
      filePeer: {
        sessionFiles: true,
        promptFileRefs: true,
        capturePrompts: true,
        paths: [file, "README.md"],
      },
    });
    cleanup.push(() => device.stop({ requireRevoke: true }));
    const files = device.files;
    const commands = files?.prompts;
    if (!files || !commands) throw Error("Missing signed checkout");
    const team = await createTeamProject(admin, { name: tag, members: [{ userId: partner }] });
    cleanup.push(() => removeTeamProject(admin, team));
    await linkRepo(admin, team.unitId, device.projectId);
    await shareDevice(admin, device.deviceId, partner, "plan");
    for (const [subjectId, permissions] of [
      [host, [G.FILES_VIEW, G.FILES_SHARE, G.PROMPT, G.QUEUE]],
      [partner, [G.FILES_VIEW, G.PROMPT, G.QUEUE]],
    ] as const) {
      for (const permission of permissions) {
        const rule = await admin.post("/api/v1/permission-rules", {
          data: { effect: "allow", permission, subjectKind: "user", subjectId, scopeUnitId: team.unitId },
        });
        expect(rule.status()).toBe(200);
        const id = Id.parse((await rule.json()).id);
        cleanup.push(async () =>
          expect((await admin.delete(`/api/v1/permission-rules/${id}`)).status()).toBe(200),
        );
      }
    }
    const create = await admin.post("/api/v1/work-sessions", {
      data: {
        projectId: device.projectId,
        runtime: "claude-code",
        permissionMode: "plan",
        title: "Coordinate review",
        visibility: { kind: "project" },
      },
    });
    expect(create.status()).toBe(200);
    const id = Id.parse((await create.json()).id);
    const path = `/api/v1/work-sessions/${id}`;
    cleanup.push(() => releaseFixtureCheckout(admin, id, device.deviceId));
    const open = async (person: Parameters<typeof openAs>[1]) => {
      const { page, context } = await openAs(browser, person, info.project.name);
      cleanup.push(() => context.close());
      page.setDefaultTimeout(timeout);
      await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
      await page.goto(`${BASE_URL}/work-zone/${id}`);
      await expect(view(page)).toHaveAttribute("data-status", "idle", { timeout });
      return page;
    };
    const a = await open(ADMIN);
    const b = await open(person);
    const input = a.getByTestId("composer");
    const message = "Check the poster";
    await input.fill(`${message} @docs/De`);
    const option = a.getByRole("option", { name: file, exact: true });
    await expect(option).toBeVisible({ timeout });
    if (info.project.name === "mobile") await option.tap();
    else await input.press("Enter");
    await expect(a.getByRole("button", { name: `Remove reference ${file}`, exact: true })).toBeVisible();
    await pasteFiles(input, [{ name: "poster.png", type: "image/png", bytes: mockup(128, 96) }]);
    await expect(a.getByTestId("composer-form").getByTestId("attachment-item")).toHaveAttribute(
      "data-status",
      "ready",
      { timeout },
    );
    const [submitted] = await Promise.all([
      a.waitForResponse((r) => r.url() === `${API_URL}${path}/prompts` && r.request().method() === "POST", {
        timeout,
      }),
      a.getByTestId("send-prompt").click(),
    ]);
    expect(submitted.status()).toBe(200);
    await expect.poll(commands.deliveries, { timeout }).toBe(1);
    await expect.poll(commands.count, { timeout }).toBe(1);
    const status = async (value: string) => {
      for (const page of [a, b])
        await expect(view(page)).toHaveAttribute("data-status", value, { timeout: 30_000 });
    };
    await status("running");
    const first = (await detail(a, path)).prompts.find((p) => p.status === "running");
    if (!first) throw Error("No running prompt");
    expect(
      first.authorUserId === host &&
        first.body === message &&
        first.attachments.length === 1 &&
        first.hostFileRefs === undefined,
    ).toBe(true);
    // Runtime receives the selected file. Detail exposes fresh checkout references
    // only for the author's queued draft, never for an active turn.
    expect(commands.matches(first.id, message, [file], 1)).toBe(true);
    expect((await detail(b, path)).prompts.find((p) => p.id === first.id)?.hostFileRefs).toBeUndefined();
    const next = await submit(b, path, "Publish the notes");
    expect(next.authorUserId === partner && next.status === "queued").toBe(true);
    await openQueue(a);
    await expect(row(a, next)).toBeVisible({ timeout });
    await dismissPanel(a);
    const check = async () => {
      const fresh = await detail(a, path);
      expect(
        fresh.prompts.length === 2 &&
          fresh.prompts.some((p) => p.id === first.id && p.status === "running") &&
          fresh.prompts.some((p) => p.id === next.id && p.status === "queued"),
      ).toBe(true);
      expect(commands.deliveries()).toBe(1);
    };
    await check();
    await files.disconnect();
    try {
      await status("host_offline");
      await check();
    } finally {
      await files.reconnect();
    }
    await status("running");
    await check();
    commands.complete();
    await expect.poll(commands.count, { timeout }).toBe(2);
    expect(commands.matches(next.id, next.body, [], 0)).toBe(true);
    await expect
      .poll(
        async () =>
          (await detail(b, path)).prompts.some(
            (p) => p.id === next.id && p.status === "running" && p.authorUserId === partner,
          ),
        { timeout },
      )
      .toBe(true);
    commands.complete();
    await status("idle");
    const final = await detail(a, path);
    for (const type of ["prompt.started", "prompt.completed"] as const) {
      const ids = final.events.flatMap(({ event }) => (event.type === type ? [event.promptId] : []));
      expect(ids.length === 2 && ids[0] === first.id && ids[1] === next.id).toBe(true);
    }
    expect(final.prompts.filter((p) => p.status === "completed")).toHaveLength(2);
    expect(commands.deliveries()).toBe(2);
    expect(commands.count()).toBe(2);
  } finally {
    let failed = 0;
    for (const step of cleanup.reverse()) {
      try {
        await step();
      } catch {
        failed++;
      }
    }
    expect(failed, "release both controllers, the signed checkout, rules, team and device").toBe(0);
  }
});
