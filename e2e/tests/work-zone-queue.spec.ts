import { randomUUID } from "node:crypto";
import { expect, type Page, type Request } from "@playwright/test";
import { Id } from "../../packages/contracts/src/common";
import { WORK_SESSION_GRAINS as G } from "../../packages/contracts/src/permissions";
import {
  UpdatePromptRequest,
  WorkPrompt,
  WorkSession,
  WorkSessionDetail,
} from "../../packages/contracts/src/work-session";
import { expectNoSeriousA11y } from "../support/a11y";
import { apiAs, BASE_URL, ensureMember, openAs, SAM, userIdOf } from "../support/actors";
import { test } from "../support/keys-test";
import {
  captureReview,
  expectNoSidewaysScroll,
  expectTouchTargets,
  unnamedControls,
} from "../support/layout";
import { onPhone, openPhonePanel } from "../support/session-controls";
import { startReplayDevice } from "../support/work-zone-device";
import { createTeamProject, linkRepo, removeTeamProject, shareDevice } from "../support/work-zone-projects";
import { ADMIN, API_URL } from "./env";

test.use({ trace: "off", screenshot: "off", video: "off" });
const timeout = 30_000;
const headers = { origin: BASE_URL };
const panel = (page: Page) => page.getByTestId("queue-panel");
const rows = (page: Page) => panel(page).locator('[data-testid="queued-prompt"][data-prompt-id]');
const row = (page: Page, id: string) => rows(page).and(page.locator(`[data-prompt-id="${id}"]`));
const toggle = (page: Page) =>
  page.getByTestId("session-header").getByRole("button", { name: "Queue", exact: true });

async function showQueue(page: Page) {
  if (await panel(page).isVisible()) return;
  if (onPhone(page)) return openPhonePanel(page, "queue");
  await expect(toggle(page)).toBeVisible({ timeout });
  if (!(await panel(page).isVisible())) await toggle(page).press("Enter");
  await expect(panel(page)).toBeVisible({ timeout });
}

async function submit(page: Page, path: string, body: string) {
  const field = page.getByTestId("composer");
  await field.fill(body);
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.request().method() === "POST" && r.url() === `${path}/prompts`),
    page.getByTestId("send-prompt").press("Enter"),
  ]);
  expect(response.status()).toBe(200);
  const saved = WorkPrompt.parse(await response.json());
  expect(saved.body === body && saved.status === "queued").toBe(true);
  await expect(field).toHaveValue("");
  return saved;
}

async function detail(page: Page, path: string) {
  const response = await page.request.get(path, { headers });
  expect(response.status()).toBe(200);
  return WorkSessionDetail.parse(await response.json());
}

async function order(page: Page, expected: WorkPrompt[]) {
  await expect
    .poll(
      async () => {
        const ids = await rows(page).evaluateAll((items) =>
          items.map((el) => el.getAttribute("data-prompt-id")),
        );
        return ids.length === expected.length && ids.every((id, i) => id === expected[i]?.id);
      },
      { timeout, message: "both controllers see the same waiting order" },
    )
    .toBe(true);
  // A phone says the number in the session's sheet, never beside the open queue.
  if (!onPhone(page)) await expect(page.getByTestId("queue-count")).toHaveText(String(expected.length));
}

async function change(page: Page, path: string, prompt: WorkPrompt, action: () => Promise<unknown>) {
  await expect(row(page, prompt.id).locator("button:enabled").first()).toBeEnabled({ timeout });
  const before = await detail(page, path);
  const target = before.prompts.find((p) => p.id === prompt.id);
  const [response] = await Promise.all([
    page.waitForResponse(
      (r) => r.request().method() === "PATCH" && r.url() === `${path}/prompts/${prompt.id}`,
      { timeout },
    ),
    action(),
  ]);
  expect(response.status()).toBe(200);
  const patch = UpdatePromptRequest.parse(response.request().postDataJSON());
  expect(
    !!patch.operationId &&
      patch.expectedVersion === target?.version &&
      patch.expectedQueueRevision === before.session.queueRevision,
  ).toBe(true);
  const after = await detail(page, path);
  expect(after.session.queueRevision).toBe(before.session.queueRevision! + 1);
  return patch;
}

/** Hold only transport. The real API decides between two operations against the same snapshot. */
async function loseRace(
  page: Page,
  path: string,
  prompt: WorkPrompt,
  act: () => Promise<unknown>,
  win: () => Promise<void>,
) {
  const url = `${path}/prompts/${prompt.id}`;
  const before = await detail(page, path);
  const release = Promise.withResolvers<void>();
  let attempts = 0;
  await page.route(url, async (route) => {
    if (route.request().method() === "PATCH") {
      attempts++;
      await release.promise;
    }
    await route.continue();
  });
  try {
    await act();
    await expect.poll(() => attempts, { timeout }).toBe(1);
    await win();
    const refused = page.waitForResponse((r) => r.url() === url && r.request().method() === "PATCH", {
      timeout,
    });
    release.resolve();
    const response = await refused;
    expect(response.status()).toBe(409);
    const rejected = UpdatePromptRequest.parse(response.request().postDataJSON());
    expect(rejected.expectedQueueRevision).toBe(before.session.queueRevision);
    const after = await detail(page, path);
    expect(attempts).toBe(1);
    return { before, after, rejected };
  } finally {
    release.resolve();
    await page.unroute(url);
  }
}

async function checkShortcut(page: Page, path: string, count: number) {
  const destination = `${path}/prompts`;
  const writes: string[] = [];
  const watch = (request: Request) => {
    if (request.method() === "POST" && request.url().startsWith(destination)) writes.push(request.method());
  };
  page.on("request", watch);
  try {
    const revision = (await detail(page, path)).session.queueRevision;
    const composer = page.getByTestId("composer");
    await expect(page.getByTestId("timeline-queued")).toHaveCount(count, { timeout });
    // A phone keeps the empty composer to one row: the hint arrives with the text.
    if (onPhone(page)) await composer.fill("Draft");
    await expect(page.getByTestId("composer-hint")).toContainText(`#${count + 1} in queue`);
    if (onPhone(page)) await composer.fill("");
    await expect(page.getByTestId("timeline-steer")).toHaveCount(0);
    await composer.press("ControlOrMeta+Shift+Enter");
    await page.getByTestId("timeline-queued").first().press("ControlOrMeta+Shift+Enter");
    expect((await detail(page, path)).session.queueRevision).toBe(revision);
    expect(writes).toHaveLength(0);
  } finally {
    page.off("request", watch);
  }
}

async function loseDrag(
  host: Page,
  peer: Page,
  path: string,
  own: WorkPrompt,
  other: WorkPrompt,
  last: WorkPrompt,
) {
  const [wide, phone] = host.viewportSize()!.width > 768 ? [host, peer] : [peer, host];
  const { before, after, rejected } = await loseRace(
    wide,
    path,
    last,
    () => row(wide, last.id).getByTestId("queue-handle").dragTo(row(wide, own.id)),
    async () => {
      await change(phone, path, other, () =>
        row(phone, other.id).getByTestId("queue-priority").selectOption("high"),
      );
    },
  );
  expect(rejected.index).toBe(0);
  expect(after.session.queueRevision).toBe(before.session.queueRevision! + 1);
  for (const page of [wide, phone]) await order(page, [other, own, last]);
  await change(phone, path, other, () =>
    row(phone, other.id).getByTestId("queue-priority").selectOption("normal"),
  );
  await change(phone, path, own, () =>
    row(phone, own.id)
      .getByRole("button", { name: /Move up/ })
      .tap(),
  );
  for (const page of [wide, phone]) await order(page, [own, other, last]);
}

async function layout(page: Page) {
  const viewport = page.viewportSize()!;
  const mobile = viewport.width < 768;
  const root = panel(page);
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    await expect
      .poll(() =>
        page.evaluate(() => [
          document.documentElement.classList.contains("dark"),
          matchMedia("(prefers-reduced-motion: reduce)").matches,
        ]),
      )
      .toEqual([colorScheme === "dark", true]);
    await expectNoSeriousA11y(page, '[data-testid="queue-panel"]', { requireAxe: true });
    await expectTouchTargets(page, root);
    expect(await unnamedControls(page)).toEqual([]);
    const picker = root.getByTestId("queue-priority").first();
    await picker.focus();
    await page.keyboard.press("Tab");
    const pin = root.getByTestId("queue-run-next").first();
    await expect(pin).toBeFocused();
    await expect
      .poll(() =>
        pin.evaluate((button) => {
          const style = getComputedStyle(button);
          return (
            button.matches(":focus-visible") && (style.boxShadow !== "none" || style.outlineStyle !== "none")
          );
        }),
      )
      .toBe(true);
    await page.keyboard.press("Shift+Tab");
    await expect(picker).toBeFocused();
    for (const [width, scale] of [
      [viewport.width, 100],
      [viewport.width, 200],
      ...(mobile ? [[320, 100]] : []),
    ] as const) {
      await page.setViewportSize({ width: width!, height: viewport.height });
      await page.evaluate((percent) => {
        document.documentElement.style.fontSize = `${percent}%`;
      }, scale);
      await expectNoSidewaysScroll(page, "Queue");
      await expect.poll(() => root.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      await expect(root.getByTestId("queue-priority").first()).toBeVisible();
    }
    await page.evaluate(() => {
      document.documentElement.style.removeProperty("font-size");
    });
    await page.setViewportSize(viewport);
  }
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  await captureReview(page, `1107-queue-${viewport.width}`);
}

async function placed(page: Page, p: WorkPrompt, position: number) {
  await expect(row(page, p.id)).toBeFocused({ timeout });
  await expect(panel(page).getByTestId("queue-result")).toHaveText(`Prompt is now #${position} in queue.`);
}

async function reconcile(
  host: Page,
  peer: Page,
  path: string,
  own: WorkPrompt,
  other: WorkPrompt,
  last: WorkPrompt,
) {
  const mine = row(host, own.id);
  const theirs = row(peer, own.id);
  await expect(theirs.getByRole("button", { name: /^Edit\b/ })).toHaveCount(0);
  const before = await detail(peer, path);
  const denied = await peer.request.patch(`${path}/prompts/${own.id}`, {
    headers,
    data: {
      body: "Unauthorized change",
      operationId: randomUUID(),
      expectedVersion: before.prompts.find((p) => p.id === own.id)!.version,
      expectedQueueRevision: before.session.queueRevision,
    },
  });
  expect(denied.status()).toBe(403);
  expect((await detail(host, path)).session.queueRevision).toBe(before.session.queueRevision);

  await mine.getByRole("button", { name: /^Edit prompt 1 by / }).press("Enter");
  const text = "Proofread the revised notes";
  await mine.getByRole("textbox").fill(text);
  const moved = await change(peer, path, other, () =>
    row(peer, other.id)
      .getByRole("button", { name: /Move up/ })
      .press("Enter"),
  );
  expect(moved.index).toBe(0);
  await placed(peer, other, 1);
  await order(host, [other, own, last]);
  const [stale] = await Promise.all([
    host.waitForResponse((r) => r.request().method() === "PATCH" && r.url() === `${path}/prompts/${own.id}`),
    mine.getByRole("button", { name: /Save/ }).press("Enter"),
  ]);
  expect(stale.status()).toBe(409);
  const previous = UpdatePromptRequest.parse(stale.request().postDataJSON());
  expect(previous.expectedQueueRevision).toBe(before.session.queueRevision);
  await expect(mine.getByRole("textbox")).toHaveValue(text, { timeout });
  await expect(mine).toContainText(own.body);
  await expect(mine.getByRole("button", { name: /Save/ })).toBeDisabled();
  await mine.getByRole("button", { name: "Retry edit" }).press("Enter");
  await expect(mine.getByRole("textbox")).toHaveValue(text);
  const saved = await change(host, path, own, () =>
    mine.getByRole("button", { name: /Save/ }).press("Enter"),
  );
  expect(
    saved.operationId !== previous.operationId &&
      saved.expectedQueueRevision! > previous.expectedQueueRevision!,
  ).toBe(true);
  await expect(theirs).toContainText(text, { timeout });
  await expect(mine.getByRole("textbox")).toHaveCount(0);

  const wide = host.viewportSize()!.width > 768 ? host : peer;
  const pointer = await change(wide, path, own, () =>
    row(wide, own.id).getByTestId("queue-handle").dragTo(row(wide, other.id)),
  );
  expect(pointer.index).toBe(0);
  await placed(wide, own, 1);
  for (const page of [host, peer]) await order(page, [own, other, last]);

  for (const priority of ["low", "high", "normal"] as const) {
    const choice = row(host, other.id).getByTestId("queue-priority");
    const patch = await change(host, path, other, () => choice.selectOption(priority));
    expect(patch.priority).toBe(priority);
    const low = priority === "low";
    await placed(host, other, low ? 3 : 1);
    for (const page of [host, peer]) {
      await order(page, low ? [own, last, other] : [other, own, last]);
      await expect(row(page, other.id).getByTestId("queue-priority")).toHaveValue(priority, { timeout });
    }
    if (low) {
      await expect(row(host, other.id).getByRole("button", { name: /Move up/ })).toBeDisabled();
      const old = (await detail(wide, path)).session.queueRevision;
      await row(wide, other.id).getByTestId("queue-handle").dragTo(row(wide, last.id));
      await expect(panel(wide).getByTestId("queue-result")).toContainText("within the same priority");
      expect((await detail(wide, path)).session.queueRevision).toBe(old);
    }
  }
  const down = await change(host, path, other, () =>
    row(host, other.id)
      .getByRole("button", { name: /Move down/ })
      .press("Enter"),
  );
  expect(down.index).toBe(1);
  await placed(host, other, 2);
  for (const page of [host, peer]) await order(page, [own, other, last]);
}

test("two controllers replace the next slot without interrupting the running prompt", async ({
  browser,
}, info) => {
  test.setTimeout(240_000);
  const admin = await apiAs(ADMIN);
  const cleanup: Array<() => Promise<unknown>> = [() => admin.dispose()];
  const mobile = info.project.name === "mobile";
  const tag = `queue-${info.project.name}-${Date.now().toString(36)}`;
  try {
    const owner = await userIdOf(admin);
    const member = await ensureMember(admin, SAM, "developer");
    const device = await startReplayDevice(admin, tag);
    cleanup.push(device.stop);
    const team = await createTeamProject(admin, { name: tag, members: [{ userId: member }] });
    cleanup.push(() => removeTeamProject(admin, team));
    await linkRepo(admin, team.unitId, device.projectId);
    await shareDevice(admin, device.deviceId, member);
    for (const subjectId of [owner, member]) {
      // Whoever may write may also steer (ADR-0176): only a deny takes it away, and with it the shortcut.
      for (const permission of [G.PROMPT, G.QUEUE, G.REORDER_QUEUE, G.CANCEL, G.STEER]) {
        const effect = permission === G.STEER ? "deny" : "allow";
        const rule = await admin.post("/api/v1/permission-rules", {
          data: { effect, permission, subjectKind: "user", subjectId, scopeUnitId: team.unitId },
        });
        expect(rule.status()).toBe(200);
        const ruleId = Id.parse((await rule.json()).id);
        cleanup.push(async () =>
          expect((await admin.delete(`/api/v1/permission-rules/${ruleId}`)).ok()).toBe(true),
        );
      }
    }
    const created = await admin.post("/api/v1/work-sessions", {
      data: {
        projectId: device.projectId,
        runtime: "claude-code",
        permissionMode: "default",
        visibility: { kind: "project" },
        title: tag,
        prompt: "Check the draft",
        operationId: randomUUID(),
      },
    });
    expect(created.status()).toBe(200);
    const id = WorkSession.parse(await created.json()).id;
    const path = `${API_URL}/api/v1/work-sessions/${id}`;
    const url = `${BASE_URL}/work-zone/${id}`;
    cleanup.push(async () =>
      expect((await admin.post(`/api/v1/work-sessions/${id}/archive`, { data: {} })).ok()).toBe(true),
    );
    const a = await openAs(browser, ADMIN, info.project.name);
    cleanup.push(() => a.context.close());
    const b = await openAs(browser, SAM, mobile ? "desktop" : "mobile");
    cleanup.push(() => b.context.close());
    const host = a.page;
    const peer = b.page;
    const both = [host, peer];
    for (const page of both) {
      await page.goto(url);
      await expect(page.getByTestId("session-view")).toHaveAttribute("data-status", "running", { timeout });
    }
    const first = (await detail(host, path)).prompts[0]!;
    const second = await submit(host, path, "Proofread the notes");
    const third = await submit(peer, path, "Review the examples");
    const fourth = await submit(host, path, "Check the index");
    await checkShortcut(peer, path, 3);
    expect(second.authorUserId === owner && third.authorUserId === member).toBe(true);
    for (const page of both) {
      await showQueue(page);
      await order(page, [second, third, fourth]);
    }
    await layout(host);
    await reconcile(host, peer, path, second, third, fourth);
    await loseDrag(host, peer, path, second, third, fourth);
    const revision = (await detail(host, path)).session.queueRevision!;
    await peer.context().setOffline(true);
    try {
      await expect(panel(peer).getByTestId("queue-run-next")).toHaveCount(0, { timeout });
      const removed = await change(host, path, fourth, () =>
        row(host, fourth.id)
          .getByRole("button", { name: /^Remove prompt 3 by / })
          .press("Enter"),
      );
      expect(removed.status).toBe("cancelled");
      await expect(row(host, third.id)).toBeFocused({ timeout });
    } finally {
      await peer.context().setOffline(false);
    }
    for (const page of both) {
      await showQueue(page);
      await order(page, [second, third]);
      await expect(panel(page).getByTestId("queue-run-next")).toHaveCount(2, { timeout });
      expect((await detail(page, path)).session.queueRevision).toBe(revision + 1);
    }
    const pin = async (page: Page, target: WorkPrompt, next: boolean) => {
      const button = row(page, target.id).getByTestId("queue-run-next");
      await expect(button).toHaveText(next ? "Run next" : "Unpin", { timeout });
      const patch = await change(page, path, target, () =>
        page.viewportSize()!.width < 768 ? button.tap() : button.press("Enter"),
      );
      expect(patch.runNext).toBe(next);
      return patch.operationId;
    };
    const ids = new Set<string | undefined>();
    const race = await loseRace(
      peer,
      path,
      second,
      () => row(peer, second.id).getByTestId("queue-priority").selectOption("high"),
      async () => {
        await expect(row(peer, second.id).getByTestId("queue-priority")).toBeDisabled();
        await expect(
          peer.getByTestId("timeline-queued").first().getByTestId("timeline-run-next"),
        ).toBeDisabled();
        ids.add(await pin(host, third, true));
      },
    );
    expect(race.rejected.priority).toBe("high");
    expect(race.after.session.queueRevision).toBe(race.before.session.queueRevision! + 1);
    expect(race.after.prompts.find((p) => p.id === second.id)?.priority).toBe("normal");
    for (const page of both) {
      await order(page, [third, second]);
      await expect(rows(page).first()).toContainText("Runs next");
    }
    ids.add(await pin(peer, second, true));
    for (const page of both) {
      await order(page, [second, third]);
      await expect(rows(page).last()).not.toContainText("Runs next");
    }
    ids.add(await pin(host, second, false));
    for (const page of both)
      await expect(row(page, second.id).getByTestId("queue-run-next")).toHaveText("Run next", { timeout });
    ids.add(await pin(peer, third, true));
    expect(ids.size).toBe(4);
    for (const page of both) {
      await page.reload();
      await showQueue(page);
      await order(page, [third, second]);
      await expect(rows(page).first()).toContainText("Runs next");
      await expect(panel(page)).toContainText(first.body);
      const snapshot = await detail(page, path);
      expect(snapshot.prompts.filter((p) => p.runNext).length).toBe(1);
      expect(snapshot.prompts.find((p) => p.status === "running")?.id === first.id).toBe(true);
    }
    const dispatching = row(peer, third.id);
    await dispatching.getByRole("button", { name: /^Edit prompt 1 by / }).press("Enter");
    await dispatching.getByRole("textbox").fill("A draft that missed dispatch");
    const late = await loseRace(
      peer,
      path,
      third,
      () => dispatching.getByRole("button", { name: /Save/ }).press("Enter"),
      async () => {
        device.advance(1);
        device.complete(1);
        await expect
          .poll(async () => (await detail(host, path)).prompts.find((p) => p.id === third.id)?.status, {
            timeout,
          })
          .toBe("running");
      },
    );
    expect(late.after.prompts.find((p) => p.id === third.id)?.body === third.body).toBe(true);
    await expect(panel(peer).getByRole("textbox")).toHaveCount(0, { timeout });
    for (const [turn, target] of [
      [2, third],
      [3, second],
    ] as const) {
      for (const page of both) {
        await expect
          .poll(
            async () => {
              const snapshot = await detail(page, path);
              const active = snapshot.prompts.filter((p) => p.status === "running");
              return (
                active.length === 1 &&
                active[0]?.id === target.id &&
                snapshot.prompts.filter((p) => p.status === "completed").length === turn - 1
              );
            },
            { timeout, message: "the selected item starts once, only after the preceding turn" },
          )
          .toBe(true);
      }
      device.advance(turn);
      device.complete(turn);
    }
    for (const page of both) {
      await expect(page.getByTestId("session-view")).toHaveAttribute("data-status", "idle", { timeout });
      const final = await detail(page, path);
      expect(
        final.prompts.length === 4 &&
          final.prompts.every((p) => p.status === (p.id === fourth.id ? "cancelled" : "completed")),
      ).toBe(true);
      expect(final.events.filter((e) => e.event.type === "assistant.message")).toHaveLength(3);
    }
  } finally {
    let failures = 0;
    for (const step of cleanup.reverse())
      await step().catch(() => {
        failures++;
      });
    expect.soft(failures, "all synthetic fixtures released").toBe(0);
  }
});
