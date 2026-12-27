import { randomUUID } from "node:crypto";
import {
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  expect,
  type Page,
} from "@playwright/test";
import { WORK_SESSION_GRAINS as G } from "../../packages/contracts/src/permissions";
import { ServerFrame } from "../../packages/contracts/src/realtime";
import {
  WorkSessionDetail,
  WorkSessionFileLookupRequest,
  WorkSessionFileLookupResult,
} from "../../packages/contracts/src/work-session";
import { expectNoSeriousA11y } from "../support/a11y";
import { apiAs, BASE_URL, ensureMember, openAs, userIdOf } from "../support/actors";
import { test } from "../support/keys-test";
import { expectNoSidewaysScroll, expectTouchTargets } from "../support/layout";
import { inDetails, onPhone, openPhonePanel, sessionActions } from "../support/session-controls";
import { grantSessionAction } from "../support/work-zone-actions";
import { setBrowserPolicy, WORK_LIVE_SOCKET } from "../support/work-zone-browser";
import { type FakeDeviceHandle, releaseFixtureCheckout, startFakeDevice } from "../support/work-zone-device";
import {
  createTeamProject,
  linkRepo,
  removeTeamProject,
  setAudience,
  type TeamProject,
} from "../support/work-zone-projects";
import { ADMIN, shot } from "./env";

const timeout = 30_000;
const surface = (page: Page) => page.getByTestId("session-panel");
/** What opens the Queue and has the focus back when a panel closes: its button, or a phone's ⋯. */
const opener = (page: Page) =>
  onPhone(page)
    ? sessionActions(page)
    : page.getByTestId("session-header").getByTestId(/^(?:tab|open)-queue$/u);
const openQueue = (page: Page) =>
  onPhone(page) ? openPhonePanel(page, "queue") : opener(page).press("Enter");
async function queue(page: Page, width: number) {
  const panel = surface(page);
  await expect(panel).toHaveCount(1, { timeout });
  await expect(panel).toHaveAttribute("data-panel", "queue");
  await expect(page.getByTestId("queue-panel")).toHaveCount(1);
  await expect(page.getByTestId("queue-panel")).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(width < 1280 ? 1 : 0);
  await expectNoSidewaysScroll(page);
}

async function linkedTabs(page: Page, selected: string) {
  const panel = surface(page);
  const tabs = panel.getByRole("tablist", { name: "Session panels" });
  await expect(tabs.getByRole("tab")).toHaveCount(4);
  await expect(tabs.locator('[role="tab"][tabindex="0"]')).toHaveCount(1);
  await expect(tabs.getByRole("tab", { selected: true })).toHaveCount(1);
  const chosen = tabs.getByRole("tab", { name: selected, selected: true });
  await expect(chosen).toBeVisible();
  const body = panel.getByRole("tabpanel", { name: selected });
  await expect(body).toHaveCount(1);
  await expect
    .poll(() =>
      chosen.evaluate((tab) => {
        const id = tab.getAttribute("aria-controls");
        const body = id ? document.getElementById(id) : null;
        const ids = Array.from(
          tab.closest('[data-testid="session-panel"]')?.querySelectorAll("[id]") ?? [],
          (entry) => entry.id,
        );
        return (
          !!id &&
          !!tab.id &&
          body?.getAttribute("aria-labelledby") === tab.id &&
          new Set(ids).size === ids.length
        );
      }),
    )
    .toBe(true);
}

async function moveFocus(page: Page, key: string, name: string) {
  await page.keyboard.press(key);
  const tab = surface(page).getByRole("tab", { name });
  await expect(tab).toBeFocused();
  await expect
    .poll(() =>
      tab.evaluate((button) => {
        const rect = button.getBoundingClientRect();
        const list = button.closest('[role="tablist"]')?.getBoundingClientRect();
        return (
          !!list &&
          rect.left >= list.left - 1 &&
          rect.right <= list.right + 1 &&
          rect.width >= 44 &&
          rect.height >= 44
        );
      }),
    )
    .toBe(true);
}

test("one Queue follows the active layout without starting Browser or a second session stream", async ({
  browser,
}, info) => {
  test.setTimeout(150_000);
  const mobile = info.project.name === "mobile";
  const width = mobile ? 390 : 1440;
  const height = mobile ? 844 : 900;
  const admin = await apiAs(ADMIN);
  const { context, page } = await openAs(browser, ADMIN, info.project.name);
  let device: FakeDeviceHandle | undefined;
  let id: string | undefined;
  let rule: string | undefined;
  const policy = await admin.get("/api/v1/work-zone-policy");
  expect(policy.status()).toBe(200);
  const allowed = (await policy.json()).allowBrowser === true;
  try {
    await setBrowserPolicy(admin, true);
    device = await startFakeDevice(admin, {
      name: `Panel host ${width}`,
      projectName: `panel-${width}`,
      browser: true,
    });
    const created = await admin.post("/api/v1/work-sessions", {
      data: {
        projectId: device.projectId,
        runtime: "claude-code",
        permissionMode: "plan",
        title: "Panel review",
      },
    });
    expect(created.status()).toBe(200);
    id = (await created.json()).id as string;
    const key = `ws:${id}`;
    let subscriptions = 0;
    let browserRequests = 0;
    let diffReads = 0;
    page.on("websocket", (socket) => {
      if (WORK_LIVE_SOCKET.test(socket.url())) browserRequests++;
      socket.on("framereceived", ({ payload }) => {
        if (typeof payload !== "string" || !payload.startsWith("{")) return;
        const frame = ServerFrame.safeParse(JSON.parse(payload)).data;
        if (frame?.op === "subscribed" && frame.topic === key) subscriptions++;
      });
    });
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (path === `/api/v1/work-sessions/${id}/diff`) diffReads++;
      if (WORK_LIVE_SOCKET.test(path)) browserRequests++;
    });
    // Browser is deliberately enabled. A saved value must still never connect to it.
    await page.evaluate(() => localStorage.setItem("ocw.wz.panel", "browser"));
    await page.goto(`${BASE_URL}/work-zone/${id}`);
    await expect(page.getByTestId("session-view")).toHaveAttribute("data-status", "idle", { timeout });
    await expect.poll(() => subscriptions, { timeout }).toBe(1);
    await expect(surface(page)).toHaveCount(0);
    await expect(page.getByTestId("work-live-panel")).toHaveCount(0);
    expect(browserRequests).toBe(0);
    expect(diffReads).toBe(0);
    await openQueue(page);
    await queue(page, width);
    await expect(surface(page).getByRole("tab", { name: "Browser" })).toHaveCount(1);
    await expect(surface(page).getByRole("tab", { name: "Changes" })).toHaveCount(0);
    for (const next of [1279, 1280, 390, 1440, width]) {
      await page.setViewportSize({ width: next, height });
      await queue(page, next);
      await expect(surface(page).getByRole("tab", { name: /Queue/u })).toBeFocused();
      expect(subscriptions).toBe(1);
    }
    await surface(page).getByRole("button", { name: "Close panel" }).click();
    await expect(surface(page)).toHaveCount(0);
    await expect(opener(page)).toBeFocused();
    await expect(page.getByTestId("send-prompt")).toBeVisible();
    rule = await grantSessionAction(admin, await userIdOf(admin), G.DIFF_VIEW);
    await inDetails(page, () => expect(page.getByTestId(/^(?:tab|open)-changes$/u)).toBeVisible({ timeout }));
    await openQueue(page);
    await queue(page, width);
    await linkedTabs(page, "Queue");
    await expect(surface(page).getByRole("tab", { name: "Queue" })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(surface(page).getByRole("button", { name: "Close panel" })).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(surface(page).getByRole("tab", { name: "Queue" })).toBeFocused();
    await moveFocus(page, "ArrowRight", "Changes");
    await moveFocus(page, "ArrowRight", "Activity");
    await moveFocus(page, "End", "Browser");
    await moveFocus(page, "Home", "Queue");
    await moveFocus(page, "ArrowLeft", "Browser");
    await moveFocus(page, "ArrowRight", "Queue");
    await linkedTabs(page, "Queue");
    await expect(page.getByTestId("work-live-panel")).toHaveCount(0);
    await expect(page.getByTestId("changes-panel")).toHaveCount(0);
    await page.setViewportSize({ width: 320, height });
    await queue(page, 320);
    const previous = await page.evaluate(() => {
      const style = document.documentElement.style;
      const original = style.fontSize;
      style.fontSize = "200%";
      return original;
    });
    await expect(surface(page).getByRole("tab", { name: "Queue" })).toBeFocused();
    await moveFocus(page, "End", "Browser");
    await expect(surface(page).getByRole("button", { name: "Close panel" })).toBeInViewport({ ratio: 1 });
    await moveFocus(page, "Home", "Queue");
    await expectNoSidewaysScroll(page);
    await page.evaluate((size) => {
      document.documentElement.style.fontSize = size;
    }, previous);
    await page.setViewportSize({ width, height });
    await queue(page, width);
    await expect(surface(page).getByRole("tab", { name: "Queue" })).toBeFocused();
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      await expectNoSeriousA11y(page, '[data-testid="session-panel"]', { requireAxe: true });
      await shot(page, `wz-panels-queue-${width}-${colorScheme}`);
    }
    expect(subscriptions).toBe(1);
    expect(browserRequests).toBe(0);
    expect(diffReads).toBe(0);
    await moveFocus(page, "ArrowRight", "Changes");
    await page.keyboard.press("Enter");
    await linkedTabs(page, "Changes");
    await expect(page.getByTestId("changes-panel")).toBeVisible();
    await expect.poll(() => diffReads, { timeout }).toBeGreaterThan(0);
    await moveFocus(page, "ArrowLeft", "Queue");
    await page.keyboard.press("Space");
    await linkedTabs(page, "Queue");
    await expect(page.getByTestId("changes-panel")).toHaveCount(0);
    expect(browserRequests).toBe(0);
    expect(subscriptions).toBe(1);
    await page.keyboard.press("Escape");
    await expect(surface(page)).toHaveCount(0);
    await expect(opener(page)).toBeFocused();
    await expect(page.getByTestId("session-title")).toHaveText("Panel review");
    await inDetails(page, () => expect(page.getByTestId("queue-count")).toHaveText("0"));
    await expect(page.getByTestId("send-prompt")).toBeVisible();
    await expect(page.getByTestId("composer")).toBeEditable({ timeout });
    expect(browserRequests).toBe(0);
    expect(subscriptions).toBe(1);
  } finally {
    await context.close();
    if (id)
      expect((await admin.post(`/api/v1/work-sessions/${id}/archive`, { data: {} })).status()).toBe(200);
    if (rule) expect((await admin.delete(`/api/v1/permission-rules/${rule}`)).status()).toBe(200);
    await device?.stop({ requireRevoke: true });
    await setBrowserPolicy(admin, allowed);
    await admin.dispose();
  }
});

test("Activity follows both viewers until the owner narrows the audience", async ({ browser }, info) => {
  test.setTimeout(150_000);
  const mobile = info.project.name === "mobile";
  const width = mobile ? 390 : 1440;
  const height = mobile ? 844 : 900;
  const tag = randomUUID().slice(0, 8);
  const member = { name: "Activity reader", email: `activity-${tag}@ocw.test`, password: randomUUID() };
  const admin = await apiAs(ADMIN);
  const contexts: BrowserContext[] = [];
  let userId: string | undefined;
  let project: TeamProject | undefined;
  let device: FakeDeviceHandle | undefined;
  let session: string | undefined;
  try {
    userId = await ensureMember(admin, member, "developer");
    project = await createTeamProject(admin, { name: `Activity ${tag}`, members: [{ userId }] });
    device = await startFakeDevice(admin, { name: `Activity host ${tag}`, projectName: `activity-${tag}` });
    await linkRepo(admin, project.unitId, device.projectId);
    const created = await admin.post("/api/v1/work-sessions", {
      data: {
        projectId: device.projectId,
        runtime: "claude-code",
        permissionMode: "plan",
        title: "Activity review",
        visibility: { kind: "project" },
      },
    });
    expect(created.status()).toBe(200);
    session = (await created.json()).id as string;
    const pages: Page[] = [];
    for (const actor of [ADMIN, member]) {
      const { context, page } = await openAs(browser, actor, info.project.name);
      contexts.push(context);
      pages.push(page);
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.goto(`${BASE_URL}/work-zone/${session}`);
      await expect(page.getByTestId("session-view")).toHaveAttribute("data-status", "idle", { timeout });
      await inDetails(page, () => expect(page.getByTestId("open-activity")).toBeVisible());
    }
    const [owner, reader] = pages as [Page, Page];
    const open = async (page: Page) => {
      if (mobile) await openPhonePanel(page, "activity");
      else await page.getByTestId("open-activity").press("Enter");
      await expect(surface(page)).toHaveAttribute("data-panel", "activity");
      await expect(surface(page).getByRole("tab", { name: "Activity", selected: true })).toBeFocused();
      await expect(surface(page).getByRole("tabpanel", { name: "Activity" })).toHaveCount(1);
      await expect(page.getByTestId("work-live-panel")).toHaveCount(0);
    };
    const steps = (page: Page) => page.getByTestId("activity-step");
    await open(reader);
    const initial = await steps(reader).count();
    await owner.getByTestId("composer").fill("Plan the next update");
    await owner.getByTestId("send-prompt").click();
    await expect(owner.locator("[data-turn]")).toHaveCount(1, { timeout });
    await open(owner);
    for (const page of pages) {
      await expect(steps(page).filter({ hasText: "Turn" }).filter({ hasText: "Completed" })).toHaveCount(1, {
        timeout,
      });
      await expect(steps(page).filter({ hasText: "Read" })).toHaveCount(1);
      await expect(steps(page).filter({ hasText: "Prompt" })).toHaveCount(1);
      await expect(steps(page).filter({ hasText: /README|Plan the next update/u })).toHaveCount(0);
      await expectNoSidewaysScroll(page);
      await expectTouchTargets(page, page.getByTestId("activity-panel"));
    }
    const count = await steps(owner).count();
    expect(count).toBeGreaterThan(initial);
    await expect(steps(reader)).toHaveCount(count);
    for (const colorScheme of ["light", "dark"] as const) {
      await owner.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      await expectNoSeriousA11y(owner, '[data-testid="session-panel"]', { requireAxe: true });
      await shot(owner, `wz-activity-${width}-${colorScheme}`);
    }
    await owner.setViewportSize({ width: 320, height });
    const previous = await owner.evaluate(() => {
      const root = document.documentElement.style;
      const before = root.fontSize;
      root.fontSize = "200%";
      return before;
    });
    await expectNoSidewaysScroll(owner);
    await expectTouchTargets(owner, owner.getByTestId("activity-panel"));
    await owner.evaluate((size) => {
      document.documentElement.style.fontSize = size;
    }, previous);
    await owner.setViewportSize({ width, height });
    // Crossing the dock breakpoint remounts the tab list and restores focus.
    // Send the key to the current timeline, after the new tree owns focus.
    if (!mobile) {
      await expect(surface(owner).getByTestId("panel-tab-activity")).toBeFocused();
    }
    await steps(owner).filter({ hasText: "Read" }).press("Enter");
    await expect(surface(owner)).toHaveCount(0);
    await expect(owner.locator("[data-turn]")).toBeFocused();
    await expect(owner.locator("[data-turn]")).toBeInViewport();
    await open(owner);
    await setAudience(admin, session, { kind: "owner" });
    await expect(reader.getByTestId("session-access-lost")).toBeVisible({ timeout });
    await expect(steps(reader)).toHaveCount(0);
    await expect(reader.getByTestId("event-stream")).toHaveCount(0);
    await expect(owner.getByTestId("activity-panel")).toBeVisible();
    await expect(steps(owner).filter({ hasText: "Read" })).toHaveCount(1);
    await owner.keyboard.press("Escape");
    await expect(mobile ? sessionActions(owner) : owner.getByTestId("open-activity")).toBeFocused();
  } finally {
    for (const context of contexts) await context.close();
    if (session)
      expect
        .soft((await admin.post(`/api/v1/work-sessions/${session}/archive`, { data: {} })).status())
        .toBe(200);
    try {
      if (project) await removeTeamProject(admin, project);
    } finally {
      await device?.stop({ requireRevoke: true });
      if (userId) expect.soft((await admin.post(`/api/v1/members/${userId}/deactivate`)).status()).toBe(200);
      await admin.dispose();
    }
  }
});

test("Terminal reads a bounded live burst and forgets it when only its grant is withdrawn", async ({
  browser,
}, info) => {
  test.setTimeout(150_000);
  const mobile = info.project.name === "mobile";
  const width = mobile ? 390 : 1440;
  const height = mobile ? 844 : 900;
  const admin = await apiAs(ADMIN);
  const { page, context } = await openAs(browser, ADMIN, info.project.name);
  const host = await userIdOf(admin);
  let rule: string | undefined;
  let session: string | undefined;
  let device: FakeDeviceHandle | undefined;
  const panel = page.getByTestId("terminal-panel");
  const output = panel.getByRole("region", { name: "Command output" });
  const terminal = surface(page).getByRole("tab", { name: "Terminal" });
  const marker =
    /Preview line|Preview complete|Second preview|Withdrawn preview|Generic result canary|example\.invalid/u;
  const empty = async () => {
    await expect(output).toHaveCount(0);
    await expect(page.locator("body")).not.toContainText(marker);
  };
  const open = async () => {
    if (mobile) await terminal.tap();
    else await terminal.press("Enter");
    await expect(surface(page)).toHaveAttribute("data-panel", "terminal");
    await expect(surface(page).getByRole("tabpanel", { name: "Terminal" })).toHaveCount(1);
    await expect(panel.getByRole("status")).toHaveText("Waiting for command output");
  };
  try {
    rule = await grantSessionAction(admin, host, G.TERMINAL_VIEW);
    device = await startFakeDevice(admin, {
      name: "Terminal fixture",
      projectName: `output-${randomUUID().slice(0, 8)}`,
      terminalPeer: true,
    });
    const peer = device.terminal;
    if (!peer) throw Error("Missing signed terminal fixture");
    const created = await admin.post("/api/v1/work-sessions", {
      data: {
        projectId: device.projectId,
        runtime: "claude-code",
        permissionMode: "plan",
        title: "Review output",
      },
    });
    expect(created.status()).toBe(200);
    session = (await created.json()).id as string;
    const path = `/api/v1/work-sessions/${session}`;
    const key = `ws:${session}`;
    let subscriptions = 0;
    let delivered = 0;
    page.on("websocket", (socket) =>
      socket.on("framereceived", ({ payload }) => {
        if (typeof payload !== "string" || !payload.startsWith("{")) return;
        const frame = ServerFrame.safeParse(JSON.parse(payload)).data;
        if (frame?.op === "subscribed" && frame.topic === key) subscriptions++;
        if (frame?.op === "eph" && frame.topic === key && frame.type === "work_session.terminal") delivered++;
      }),
    );
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(`${BASE_URL}/work-zone/${session}`);
    const view = page.getByTestId("session-view");
    await expect(view).toHaveAttribute("data-status", "idle", { timeout });
    await expect.poll(() => subscriptions, { timeout }).toBe(1);
    await openQueue(page);
    await queue(page, width);
    await open();
    const prompt = await admin.post(`${path}/prompts`, {
      data: { operationId: randomUUID(), body: "Review the example" },
    });
    expect(prompt.status()).toBe(200);
    await expect.poll(peer.ready, { timeout }).toBe(true);
    await expect.poll(peer.pending, { timeout }).toBe(0);
    await expect(view).toHaveAttribute("data-status", "running", { timeout });
    await empty();
    peer.first();
    await expect(output).toContainText("Preview line 48", { timeout });
    await expect(output).toContainText("Preview 🌱");
    await expect(output).toContainText("Plain label <input>");
    await expect(output).not.toContainText(/example\.invalid|Generic result canary/u);
    await expect(output).not.toContainText("\x1b");
    await expect(panel.locator("a,input,iframe,textarea,[contenteditable]")).toHaveCount(0);
    await expect(output).not.toHaveAttribute("aria-live", /.+/u);
    await expect(panel.getByRole("status")).toHaveCount(1);
    const position = () =>
      output.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop);
    await expect.poll(position).toBeLessThanOrEqual(2);
    await output.press("Home");
    await expect(output).toBeFocused();
    await expect.poll(position).toBeGreaterThan(100);
    const observer = await output.evaluateHandle((node) => {
      let updates = 0;
      const watch = new MutationObserver(() => {
        updates++;
      });
      watch.observe(node, { subtree: true, childList: true, characterData: true });
      return () => {
        watch.disconnect();
        return updates;
      };
    });
    const before = peer.counts().chunks;
    const then = performance.now();
    peer.extend();
    await output.press("ArrowDown");
    await expect.poll(() => output.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    const interactionMs = Math.round(performance.now() - then);
    await expect(output).toContainText("Preview line 112", { timeout });
    await expect.poll(position).toBeGreaterThan(100);
    const updates = await observer.evaluate((stop) => stop());
    await observer.dispose();
    expect(updates).toBeGreaterThan(0);
    expect(updates).toBeLessThanOrEqual(peer.counts().chunks - before);
    const jump = panel.getByRole("button", { name: "Jump to latest" });
    if (mobile) await jump.tap();
    else await jump.click();
    await expect(output).toBeFocused();
    await expect.poll(position).toBeLessThanOrEqual(2);
    peer.complete();
    expect(peer.pending()).toBeGreaterThan(0);
    await expect.poll(peer.pending, { timeout }).toBe(0);
    await expect(panel.getByRole("status")).toHaveText("Command completed. Output truncated", { timeout });
    await expect(output).toContainText("Preview complete");
    await expect.poll(() => delivered).toBe(peer.counts().chunks);
    expect(await output.evaluate((el) => el.textContent?.match(/Preview line /gu)?.length)).toBe(112);
    await expect(page.getByTestId("event-stream")).not.toContainText(marker);
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      await expectNoSidewaysScroll(page);
      await expectTouchTargets(page, panel);
      await expectNoSeriousA11y(page, '[data-testid="session-panel"]', { requireAxe: true });
      await shot(page, `wz-terminal-${width}-${colorScheme}`);
    }
    await surface(page).getByRole("tab", { name: "Activity" }).click();
    await expect(page.getByTestId("activity-panel")).toBeVisible();
    await expect(panel).toHaveCount(0);
    await empty();
    await open();
    await empty();

    await page.setViewportSize({ width: 320, height });
    const previous = await page.evaluate(() => {
      const style = document.documentElement.style;
      const before = style.fontSize;
      style.fontSize = "200%";
      return before;
    });
    await expect(page.getByRole("dialog")).toHaveCount(1);
    await expect(panel.getByRole("status")).toHaveText("Waiting for command output");
    peer.next();
    await expect(output).toContainText("Detail 24", { timeout });
    await expect(output).not.toContainText("Preview line");
    await expectNoSidewaysScroll(page);
    await expectTouchTargets(page, panel);
    await expectNoSeriousA11y(page, '[data-testid="session-panel"]', { requireAxe: true });
    await shot(page, `wz-terminal-reflow-${width}`);
    await output.focus();
    peer.more();
    expect((await admin.delete(`/api/v1/permission-rules/${rule}`)).status()).toBe(200);
    rule = undefined;
    await expect(surface(page)).toHaveCount(0, { timeout });
    await expect(opener(page)).toBeFocused();
    await empty();
    await expect(view).toBeVisible();
    const fresh = await admin.get(path);
    expect(fresh.status()).toBe(200);
    const detail = await fresh.json();
    // A personal session's successful detail read is the read grant. Its
    // viewerCan lists controls and omits the already-decided read itself.
    expect(detail.session.id).toBe(session);
    await expect(view).toHaveAttribute("data-status", "running");
    expect(detail.viewerCan).not.toContain(G.TERMINAL_VIEW);
    expect(marker.test(JSON.stringify(detail))).toBe(false);
    await openQueue(page);
    await queue(page, 320);
    await expect(terminal).toHaveCount(0);
    const cut = delivered;
    peer.finish();
    expect(peer.pending()).toBeGreaterThan(0);
    await expect.poll(peer.pending, { timeout }).toBe(0);
    await expect(view).toHaveAttribute("data-status", "idle", { timeout });
    expect(delivered).toBe(cut);
    expect(subscriptions).toBe(1);
    await empty();
    await page.keyboard.press("Escape");
    await expect(opener(page)).toBeFocused();
    await page.evaluate((size) => {
      document.documentElement.style.fontSize = size;
    }, previous);
    await page.setViewportSize({ width, height });
    rule = await grantSessionAction(admin, host, G.TERMINAL_VIEW);
    await page.reload();
    await expect(view).toHaveAttribute("data-status", "idle", { timeout });
    await openQueue(page);
    await open();
    await empty();
    info.annotations.push({
      type: "terminal-metrics",
      description: JSON.stringify({ ...peer.counts(), interactionMs, updates, pending: peer.pending() }),
    });
  } finally {
    try {
      await context.close();
      if (rule) expect.soft((await admin.delete(`/api/v1/permission-rules/${rule}`)).status()).toBe(200);
      if (session)
        expect
          .soft((await admin.post(`/api/v1/work-sessions/${session}/archive`, { data: {} })).status())
          .toBe(200);
    } finally {
      try {
        await device?.stop({ requireRevoke: true });
      } finally {
        await admin.dispose();
      }
    }
  }
});

const cleanName = "docs/Design 文.md";
interface FilesFixture {
  page: Page;
  admin: APIRequestContext;
  id: string;
  files: NonNullable<FakeDeviceHandle["files"]>;
  mobile: boolean;
  width: number;
  requests: { search: number; validate: number; unexpected: number };
  access: () => Promise<WorkSessionDetail["fileAccess"]>;
  revoke: () => Promise<void>;
}

async function withCheckoutFiles(
  browser: Browser,
  project: string,
  check: (fixture: FilesFixture) => Promise<void>,
) {
  const mobile = project === "mobile";
  const width = mobile ? 390 : 1440;
  const admin = await apiAs(ADMIN);
  const cleanup: Array<() => Promise<unknown>> = [() => admin.dispose()];
  try {
    const host = await userIdOf(admin);
    let rule: string | undefined = await grantSessionAction(admin, host, G.FILES_VIEW);
    const revoke = async () => {
      if (!rule) return;
      expect((await admin.delete(`/api/v1/permission-rules/${rule}`)).ok()).toBe(true);
      rule = undefined;
    };
    cleanup.push(revoke);
    const device = await startFakeDevice(admin, {
      name: "File search fixture",
      projectName: `files-${randomUUID().slice(0, 8)}`,
      filePeer: {
        sessionFiles: true,
        promptFileRefs: true,
        paths: [cleanName, "README.md", ...Array.from({ length: 21 }, (_, i) => `samples/example-${i}.md`)],
      },
    });
    cleanup.push(() => device.stop({ requireRevoke: true }));
    const files = device.files;
    if (!files) throw Error("Missing signed file fixture");
    const created = await admin.post("/api/v1/work-sessions", {
      data: {
        projectId: device.projectId,
        runtime: "claude-code",
        permissionMode: "plan",
        title: "Find a clean file",
      },
    });
    expect(created.status()).toBe(200);
    const id = (await created.json()).id as string;
    cleanup.push(() => releaseFixtureCheckout(admin, id, device.deviceId));
    const sessionPath = `/api/v1/work-sessions/${id}`;
    async function detail() {
      const response = await admin.get(sessionPath);
      expect(response.status()).toBe(200);
      return WorkSessionDetail.parse(await response.json());
    }
    const access = async () => (await detail()).fileAccess;
    await expect.poll(async () => !!(await access())?.sessionFiles, { timeout }).toBe(true);
    const before = await detail();
    expect(before.fileAccess?.promptFileRefs).toBe(true);
    expect(before.prompts).toHaveLength(0);
    expect(JSON.stringify(before).includes(cleanName)).toBe(false);
    const { page, context } = await openAs(browser, ADMIN, project);
    cleanup.push(() => context.close());
    const requests = { search: 0, validate: 0, unexpected: 0 };
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (!url.pathname.startsWith(`${sessionPath}/files/`)) return;
      if (request.method() === "OPTIONS") return;
      if (url.pathname !== `${sessionPath}/files/lookup` || request.method() !== "POST" || url.search) {
        requests.unexpected++;
        return;
      }
      const body = WorkSessionFileLookupRequest.safeParse(request.postDataJSON()).data;
      if (!body) requests.unexpected++;
      else requests[body.kind]++;
    });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(`${BASE_URL}/work-zone/${id}`);
    await expect(page.getByTestId("session-view")).toHaveAttribute("data-status", "idle", { timeout });
    await check({ page, admin, id, files, mobile, width, requests, access, revoke });
    expect(requests.unexpected).toBe(0);
    expect((await detail()).prompts).toHaveLength(0);
  } finally {
    let failed = false;
    for (const release of cleanup.reverse())
      try {
        await release();
      } catch {
        failed = true;
      }
    expect(failed, "release checkout, signed file peer, rule and contexts").toBe(false);
  }
}

async function openFiles(page: Page, mobile: boolean) {
  if (!(await surface(page).count())) await openQueue(page);
  const tab = surface(page).getByRole("tab", { name: "Files" });
  await expect(tab).toBeVisible({ timeout });
  if (mobile) await tab.tap();
  else await tab.press("Enter");
  await expect(surface(page)).toHaveAttribute("data-panel", "files");
  await expect(surface(page).getByRole("tabpanel", { name: "Files" })).toHaveCount(1);
  const panel = page.getByTestId("files-panel");
  await expect(panel).toBeVisible();
  return panel;
}

test("Files finds and validates a clean Unicode name on the current signed checkout", async ({
  browser,
}, info) => {
  test.setTimeout(150_000);
  await withCheckoutFiles(browser, info.project.name, async ({ page, mobile, width, requests }) => {
    const panel = await openFiles(page, mobile);
    const search = panel.getByRole("searchbox", { name: "Search files" });
    await expect(search).toHaveValue("");
    expect(requests).toMatchObject({ search: 0, validate: 0 });
    await search.fill("docs/");
    const choice = panel.getByRole("button", { name: cleanName, exact: true });
    await expect(choice).toBeVisible({ timeout });
    await expect(panel.getByRole("status")).toHaveText("1 file");
    await expect(panel.getByRole("link")).toHaveCount(0);
    expect(requests).toMatchObject({ search: 1, validate: 0 });
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      await expectNoSidewaysScroll(page);
      await expectTouchTargets(page, surface(page));
      await expectNoSeriousA11y(page, '[data-testid="session-panel"]', { requireAxe: true });
      await shot(page, `wz-files-${width}-${colorScheme}`);
    }
    if (mobile) await choice.tap();
    else {
      await search.focus();
      await page.keyboard.press("Tab");
      await expect(choice).toBeFocused();
      await page.keyboard.press("Enter");
    }
    await expect(panel.getByRole("status")).toHaveText("Selected file", { timeout });
    await expect(panel).toContainText(cleanName);
    await expect(panel).toContainText("Available for a prompt reference");
    await expect(choice).toHaveCount(0);
    expect(requests).toMatchObject({ search: 1, validate: 1 });
    await shot(page, `wz-files-selected-${width}`);
    await panel.getByRole("button", { name: "Clear selection" }).click();
    await expect(search).toBeFocused();
    await expect(search).toHaveValue("");
    await expect(panel).not.toContainText(cleanName);
    await search.fill("samples/");
    await expect(panel.getByRole("status")).toContainText("Refine your search", { timeout });
    await expect(panel.getByRole("button")).toHaveCount(20);
    await search.fill("missing/");
    await expect(panel.getByRole("status")).toContainText("No matching files", { timeout });
    expect(requests).toMatchObject({ search: 3, validate: 1 });
    await page.keyboard.press("Escape");
    await expect(surface(page)).toHaveCount(0);
    await expect(opener(page)).toBeFocused();
    await page.setViewportSize({ width: 320, height: 844 });
    await page.evaluate(() => {
      document.documentElement.style.fontSize = "200%";
    });
    await openFiles(page, mobile);
    await expect(search).toHaveValue("");
    expect(requests).toMatchObject({ search: 3, validate: 1 });
    await search.fill("docs/");
    await expect(choice).toBeVisible({ timeout });
    await expectNoSidewaysScroll(page);
    await expectTouchTargets(page, surface(page));
    await expectNoSeriousA11y(page, '[data-testid="session-panel"]', { requireAxe: true });
    await shot(page, `wz-files-reflow-${width}`);
    await page.keyboard.press("Escape");
    await expect(surface(page)).toHaveCount(0);
    await expect(opener(page)).toBeFocused();
    expect(requests).toMatchObject({ search: 4, validate: 1 });
  });
});

/** Hold a real, successful read after the signed device and API have both
 * answered. The browser must forget it even if the transport completes. */
async function delayFileResult(
  page: Page,
  id: string,
  kind: "search" | "validate",
  path: string,
  start: () => Promise<void>,
  supersede: () => Promise<void>,
) {
  const held = Promise.withResolvers<boolean>();
  const release = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<number>();
  let superseded = false;
  await page.route(
    (url) => url.pathname === `/api/v1/work-sessions/${id}/files/lookup`,
    async (route) => {
      let failure = 0;
      try {
        const request = route.request();
        const body = WorkSessionFileLookupRequest.safeParse(request.postDataJSON()).data;
        const response = await route.fetch({ maxRetries: 0, maxRedirects: 0 });
        try {
          const result = WorkSessionFileLookupResult.safeParse(await response.json()).data;
          held.resolve(
            request.method() === "POST" &&
              body?.kind === kind &&
              response.status() === 200 &&
              result?.files.length === 1 &&
              result.files[0]?.path === path,
          );
          await release.promise;
          try {
            await route.fulfill({ response });
          } catch {
            if (!superseded || request.failure()?.errorText !== "net::ERR_ABORTED") failure = 1;
          }
        } finally {
          await response.dispose();
        }
      } catch {
        failure = 2;
      } finally {
        held.resolve(false);
        finished.resolve(failure);
      }
    },
    { times: 1 },
  );
  try {
    await start();
    expect(await held.promise, "the signed device answered the requested read").toBe(true);
    await supersede();
    superseded = true;
  } finally {
    release.resolve();
  }
  expect(await finished.promise, "the superseded lookup finished or its reader canceled it").toBe(0);
}

test("Files discards older searches and exact selections on checkout replacement and loss", async ({
  browser,
}, info) => {
  test.setTimeout(180_000);
  await withCheckoutFiles(
    browser,
    info.project.name,
    async ({ page, id, files, mobile, access, revoke, requests }) => {
      const panel = await openFiles(page, mobile);
      const search = panel.getByRole("searchbox", { name: "Search files" });
      const status = panel.getByRole("status");
      const choice = panel.getByRole("button", { name: cleanName, exact: true });
      const readme = panel.getByRole("button", { name: "README.md", exact: true });
      const counts = (search: number, validate: number) =>
        expect(requests).toEqual({ search, validate, unexpected: 0 });
      const hidden = async (name = cleanName) => {
        const body = page.locator("body");
        expect((await body.ariaSnapshot()).includes(name)).toBe(false);
        expect(
          await body.evaluate((root, path) => {
            const fields = root.querySelectorAll("input,[title],[aria-label]");
            return (
              root.textContent?.includes(path) ||
              Array.from(fields).some(
                (field) =>
                  field.getAttribute("title")?.includes(path) ||
                  field.getAttribute("aria-label")?.includes(path) ||
                  (field instanceof HTMLInputElement && field.value.includes(path)),
              )
            );
          }, name),
        ).toBe(false);
      };
      const cleared = async () => {
        await expect(surface(page)).toHaveCount(0, { timeout });
        await expect(opener(page)).toBeFocused();
        await expect(panel).toHaveCount(0);
        await hidden();
      };
      // Phase 12: a FILES_VIEW holder keeps the panel for Session files, so a checkout change resets the
      // search in place instead of closing it. Losing FILES_VIEW still closes it (`cleared`).
      const reset = async () => {
        await expect(surface(page)).toHaveAttribute("data-panel", "files", { timeout });
        await expect(search).toHaveValue("", { timeout });
        await hidden();
      };
      const reopen = async () => {
        await openFiles(page, mobile);
        await expect(search).toHaveValue("");
        await expect(status).toContainText("Start typing");
        await expect(panel.getByRole("button")).toHaveCount(0);
        await hidden();
      };
      const find = async () => {
        await search.fill("docs/");
        await expect(choice).toBeVisible({ timeout });
      };
      const replace = async (exact: boolean) => {
        const previous = (await access())?.checkoutGeneration;
        expect(!!previous).toBe(true);
        const pending = files.holdNext();
        if (exact) await choice.click();
        else await search.fill("docs/");
        expect(await pending).toBe(true);
        await expect(status).toContainText(exact ? "Checking" : "Searching");
        await files.replaceCheckout(id);
        await expect
          .poll(
            async () => {
              const next = await access();
              return !!next?.sessionFiles && next.promptFileRefs && next.checkoutGeneration !== previous;
            },
            { timeout },
          )
          .toBe(true);
        await reset();
        await reopen();
      };
      counts(0, 0);
      await delayFileResult(
        page,
        id,
        "search",
        cleanName,
        () => search.fill("docs/"),
        async () => {
          await search.fill("README");
          await expect(readme).toBeVisible({ timeout });
        },
      );
      await expect(readme).toBeVisible();
      await expect(status).toHaveText("1 file");
      await hidden();
      counts(2, 0);
      await replace(false);
      counts(3, 0);
      await find();
      await replace(true);
      counts(4, 1);
      await find();
      await choice.click();
      await expect(status).toHaveText("Selected file", { timeout });
      await expect(panel).toContainText("Available for a prompt reference");
      counts(5, 2);
      await files.reconnect({ sessionFiles: true, promptFileRefs: false });
      await expect.poll(async () => (await access())?.promptFileRefs, { timeout }).toBe(false);
      await reset();
      await reopen();
      counts(5, 2);
      await find();
      await choice.click();
      await expect(status).toHaveText("Selected file", { timeout });
      await expect(panel).toContainText(cleanName);
      await expect(panel).not.toContainText(/mention|prompt reference|insert/iu);
      await expect(panel.getByRole("button")).toHaveCount(1);
      counts(6, 3);
      await panel.getByRole("button", { name: "Clear selection" }).click();
      await find();
      files.rename(cleanName, "docs/New name.md");
      await choice.click();
      await expect(status).toContainText("File lookup is unavailable", { timeout });
      await expect(search).toHaveValue("");
      await hidden();
      counts(7, 4);
      await files.reconnect({ sessionFiles: false, promptFileRefs: false });
      await expect.poll(async () => !!(await access()), { timeout }).toBe(false);
      // Without a checkout only Session files remain: no search box and nothing from the old checkout.
      await expect(search).toHaveCount(0, { timeout });
      await expect(surface(page)).toHaveAttribute("data-panel", "files");
      await expect(surface(page)).toContainText("Session files");
      await hidden();
      counts(7, 4);
      await files.reconnect({ sessionFiles: true, promptFileRefs: true });
      await expect.poll(async () => (await access())?.promptFileRefs, { timeout }).toBe(true);
      await reopen();
      await search.fill("README");
      await expect(readme).toBeVisible({ timeout });
      await delayFileResult(
        page,
        id,
        "validate",
        "README.md",
        () => readme.click(),
        async () => {
          await expect(status).toContainText("Checking");
          await revoke();
          await expect.poll(async () => !!(await access()), { timeout }).toBe(false);
          await cleared();
        },
      );
      await openQueue(page);
      await expect(surface(page)).toHaveAttribute("data-panel", "queue");
      await expect(surface(page).getByRole("tab", { name: "Files" })).toHaveCount(0);
      await hidden("README.md");
      await expect(panel).toHaveCount(0);
      counts(8, 5);
    },
  );
});
