import { randomUUID } from "node:crypto";
import { expect, type Page } from "@playwright/test";
import { WORK_SESSION_GRAINS as G } from "../../packages/contracts/src/permissions";
import { WorkSession, WorkSessionDetail } from "../../packages/contracts/src/work-session";
import { apiAs, BASE_URL, ensureMember, openAs, SAM, userIdOf } from "../support/actors";
import { test } from "../support/keys-test";
import { grantSessionAction } from "../support/work-zone-actions";
import { startReplayDevice } from "../support/work-zone-device";
import { createTeamProject, linkRepo, removeTeamProject, setAudience } from "../support/work-zone-projects";
import { ADMIN, API_URL } from "./env";

test.use({ trace: "off", screenshot: "off", video: "off" });
const timeout = 30_000;
async function searchBox(page: Page) {
  const trigger = page.getByTestId("work-history-open");
  if (test.info().project.name === "mobile" && !(await trigger.isVisible()))
    await page.getByTestId("mobile-nav-trigger").click();
  await expect.poll(() => trigger.isVisible(), { timeout }).toBe(true);
  await trigger.focus();
  await page.keyboard.press("Enter");
  const input = page.getByTestId("work-history-query");
  await expect.poll(() => input.evaluate((el) => el === document.activeElement), { timeout }).toBe(true);
  return input;
}

test("open an archived match and load the preceding page", async ({ browser }) => {
  test.setTimeout(200_000);
  const tag = `${test.info().project.name}-${Date.now().toString(36)}`;
  const probe = `history${randomUUID().replaceAll("-", "")}`;
  const admin = await apiAs(ADMIN);
  const cleanup: (() => Promise<unknown>)[] = [() => admin.dispose()];
  try {
    const member = await ensureMember(admin, SAM, "developer");
    const writer = await userIdOf(admin);
    for (const action of [G.QUEUE, G.COMMENT]) {
      const rule = await grantSessionAction(admin, writer, action);
      cleanup.push(async () =>
        expect((await admin.delete(`/api/v1/permission-rules/${rule}`)).status()).toBe(200),
      );
    }
    const device = await startReplayDevice(admin, tag);
    cleanup.push(device.stop);
    const team = await createTeamProject(admin, { name: `History ${tag}`, members: [{ userId: member }] });
    cleanup.push(() => removeTeamProject(admin, team));
    await linkRepo(admin, team.unitId, device.projectId);
    const created = await admin.post("/api/v1/work-sessions", {
      data: {
        projectId: device.projectId,
        runtime: "claude-code",
        permissionMode: "plan",
        title: "Review",
        visibility: { kind: "project" },
      },
    });
    expect(created.status()).toBe(200);
    const id = WorkSession.parse(await created.json()).id;
    const path = `/api/v1/work-sessions/${id}`;
    let archived = false;
    const archive = async () => {
      if (!archived) {
        expect((await admin.post(`${path}/archive`, { data: {} })).status()).toBe(200);
        archived = true;
      }
    };
    cleanup.push(archive);
    const detail = async () => {
      const result = await admin.get(path);
      expect(result.status()).toBe(200);
      return WorkSessionDetail.parse(await result.json());
    };
    await expect.poll(async () => (await detail()).session.status === "idle", { timeout }).toBe(true);
    for (let n = 0; n < 34; n++) {
      const note = await admin.post(`${path}/comments`, {
        data: { operationId: randomUUID(), text: `Note ${n}` },
      });
      expect(note.status()).toBe(200);
    }
    const first = (await detail()).lastSeq;
    const prompt = await admin.post(`${path}/prompts`, { data: { operationId: randomUUID(), body: probe } });
    expect(prompt.status()).toBe(200);
    await expect.poll(async () => (await detail()).assistantPrefixes?.items.length ?? 0, { timeout }).toBe(1);
    device.advance(1, true);
    device.complete(1);
    await expect
      .poll(
        async () => {
          const current = await detail();
          return (
            current.session.status === "idle" &&
            current.prompts[0]?.status === "completed" &&
            current.events.length === 1500
          );
        },
        { timeout: 90_000, intervals: [250, 500, 1000] },
      )
      .toBe(true);
    await archive();
    const floor = (await detail()).events[0]!.seq;
    expect(floor).toBeGreaterThan(first + 1);
    const { page, context } = await openAs(browser, SAM, test.info().project.name);
    cleanup.push(() => context.close());
    await page.goto(`${BASE_URL}/work-zone`);
    const input = await searchBox(page);
    await input.fill(`${probe}absent`);
    await input.press("Enter");
    await expect.poll(() => page.getByTestId("work-history-empty").isVisible(), { timeout }).toBe(true);
    await input.press("Escape");
    await expect
      .poll(() => page.getByTestId("work-history-open").evaluate((el) => el === document.activeElement), {
        timeout,
      })
      .toBe(true);
    const next = await searchBox(page);
    await next.fill(probe);
    await next.press("Enter");
    const hit = page.getByTestId("work-history-hit");
    await expect.poll(() => hit.count(), { timeout }).toBe(1);
    await hit.focus();
    await page.keyboard.press("Enter");
    const selected = page.getByTestId("work-history-match");
    await expect.poll(() => selected.isVisible(), { timeout }).toBe(true);
    expect(
      await selected.evaluate((el, q) => el.textContent?.includes(q) && el === document.activeElement, probe),
    ).toBe(true);
    const seq = Number(await selected.getAttribute("data-history-seq"));
    expect(seq).toBeGreaterThan(first);
    expect(seq).toBeLessThan(floor);
    expect(new URL(page.url()).pathname === `/work-zone/${id}`).toBe(true);
    expect(new URL(page.url()).search.length).toBe(0);
    const positions = () =>
      page
        .locator("[data-history-seq]")
        .evaluateAll((rows) => rows.map((el) => Number(el.getAttribute("data-history-seq"))));
    const initial = await positions();
    const older = page.getByTestId("work-history-before");
    await older.focus();
    await page.keyboard.press("Enter");
    await expect.poll(async () => (await positions()).length, { timeout }).toBeGreaterThan(initial.length);
    const expanded = await positions();
    expect(expanded[0]!).toBeLessThan(initial[0]!);
    expect(expanded.every((n, i) => !i || n > expanded[i - 1]!)).toBe(true);
    expect(expanded.filter((n) => n === seq).length).toBe(1);

    // Hold a previously authorized HTTP reply until the live audience removes this reader.
    const seen = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();
    await page.route(
      `${API_URL}${path}/transcript?*`,
      async (route) => {
        const response = await route.fetch({ maxRetries: 0, maxRedirects: 0 });
        try {
          expect(response.status()).toBe(200);
          seen.resolve();
          await release.promise;
          await route.fulfill({ response }).catch(() => {});
        } finally {
          await response.dispose();
          finished.resolve();
        }
      },
      { times: 1 },
    );
    try {
      await page.getByTestId("work-history-after").click();
      await seen.promise;
      expect(await page.getByTestId("work-history-pending").count()).toBe(1);
      await setAudience(admin, id, { kind: "owner" });
      await expect.poll(() => selected.count(), { timeout }).toBe(0);
    } finally {
      release.resolve();
    }
    await finished.promise;
    expect((await positions()).length).toBe(0);
    expect(await page.evaluate((q) => document.body.textContent?.includes(q), probe)).toBe(false);
    const fresh = await openAs(browser, SAM, test.info().project.name);
    cleanup.push(() => fresh.context.close());
    await fresh.page.goto(`${BASE_URL}/work-zone`);
    const query = await searchBox(fresh.page);
    expect((await query.inputValue()).length).toBe(0);
    await query.fill(probe);
    await query.press("Enter");
    await expect.poll(() => fresh.page.getByTestId("work-history-empty").isVisible(), { timeout }).toBe(true);
    expect(await fresh.page.getByTestId("work-history-hit").count()).toBe(0);
  } finally {
    let failed = 0;
    for (const step of cleanup.reverse())
      await step().catch(() => {
        failed++;
      });
    expect.soft(failed).toBe(0);
  }
});
