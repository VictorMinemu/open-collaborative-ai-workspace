import { expect, type Page } from "@playwright/test";
import { apiAs, BASE_URL, openAs } from "../support/actors";
import { test } from "../support/keys-test";
import { type FakeDeviceHandle, startFakeDevice } from "../support/work-zone-device";
import { ADMIN, shot } from "./env";

/**
 * The Work Zone never looks like a page reload: while a REAL daemon goes offline and comes back, and while the browser
 * loses its connection, the lists and the open session stay on screen. A DOM observer records every placeholder and
 * every moment without the session's title, however short.
 */

/** Records each time `root` leaves the page, loses `text`, or a placeholder shows anywhere. */
async function watch(page: Page, root: string, text: string) {
  await expect(page.locator(root)).toContainText(text, { timeout: 30_000 });
  await expect(page.locator('[data-slot="skeleton"]')).toHaveCount(0, { timeout: 30_000 });
  await page.evaluate(
    ([root, text]) => {
      const state = window as unknown as { gaps: string[]; steady?: MutationObserver };
      state.steady?.disconnect();
      state.gaps = [];
      const note = (gap: string) => {
        if (state.gaps.at(-1) !== gap) state.gaps.push(gap);
      };
      state.steady = new MutationObserver(() => {
        if (document.querySelector('[data-slot="skeleton"]')) note("placeholder");
        if (!document.querySelector(root!)?.textContent?.includes(text!)) note("content left");
      });
      state.steady.observe(document.body, { childList: true, subtree: true, characterData: true });
    },
    [root, text],
  );
  return () => page.evaluate(() => (window as unknown as { gaps: string[] }).gaps);
}

/** Resolves with the next session list the page reads: the refresh really happened. */
const listRead = (page: Page) =>
  page.waitForResponse((r) => new URL(r.url()).pathname === "/api/v1/work-sessions" && r.ok(), {
    timeout: 30_000,
  });

test("a device or the connection dropping never blanks the Work Zone", async ({ browser }, info) => {
  test.setTimeout(180_000);
  const tag = info.project.name;
  const api = await apiAs(ADMIN);
  let device: FakeDeviceHandle | undefined;
  let id: string | undefined;
  const { context, page } = await openAs(browser, ADMIN, tag);
  try {
    device = await startFakeDevice(api, { name: `Steady ${tag}`, projectName: `steady-${tag}` });
    const title = `Steady session ${tag}`;
    const made = await api.post("/api/v1/work-sessions", {
      data: { projectId: device.projectId, runtime: "claude-code", permissionMode: "plan", title },
    });
    expect(made.ok(), await made.text()).toBe(true);
    id = ((await made.json()) as { id: string }).id;
    const status = async () =>
      (
        (await (await api.get("/api/v1/work-sessions")).json()) as {
          sessions: { id: string; status: string }[];
        }
      ).sessions.find((s) => s.id === id)?.status;
    await expect.poll(status, { timeout: 30_000 }).toBe("idle");

    await page.goto(`${BASE_URL}/work-zone/people`);
    const lists = await watch(page, '[data-testid="people-view"]', title);
    const [down] = await Promise.all([listRead(page), device.shutdown()]);
    expect(down.ok()).toBe(true);
    await shot(page, `steady-${tag}-device-offline`);
    await Promise.all([listRead(page), device.restart()]);
    expect.soft(await lists(), "a device going offline and coming back").toEqual([]);

    await context.setOffline(true);
    // Longer than the first reconnection attempts, so nothing hides a list that empties until the socket is back.
    await page.waitForTimeout(3000);
    await shot(page, `steady-${tag}-connection-lost`);
    expect.soft(await lists(), "while the connection is down").toEqual([]);
    await Promise.all([listRead(page), context.setOffline(false)]);
    expect.soft(await lists(), "after reconnecting").toEqual([]);

    await page.goto(`${BASE_URL}/work-zone/${id}`);
    // A phone keeps the title in the top bar, above the session itself.
    const session = await watch(
      page,
      tag === "mobile" ? 'body:has([data-testid="session-view"]) header' : '[data-testid="session-view"]',
      title,
    );
    const composer = page.getByTestId("composer");
    await composer.fill("A note I have not sent");
    await context.setOffline(true);
    await page.waitForTimeout(3000);
    await expect.soft(composer).toHaveValue("A note I have not sent");
    // Writing goes on: a message sent now waits in view, another can be edited, and each is queued once on return.
    await page.getByTestId("send-prompt").click();
    await expect(composer).toHaveValue("");
    await composer.fill("Second message");
    await composer.press("Enter");
    const held = page.getByTestId("held-prompt");
    await expect(held).toHaveCount(2);
    await expect(held.first()).toContainText("Waiting for the connection");
    await shot(page, `steady-${tag}-session-connection-lost`);
    await held.last().getByRole("button", { name: "Edit message" }).click();
    await expect(composer).toHaveValue("Second message");
    await Promise.all([listRead(page), context.setOffline(false)]);
    await expect(held).toHaveCount(0, { timeout: 30_000 });
    await expect
      .poll(async () => {
        const detail = (await (await api.get(`/api/v1/work-sessions/${id}`)).json()) as {
          prompts: { body: string }[];
        };
        return detail.prompts.map((p) => p.body);
      })
      .toEqual(["A note I have not sent"]);
    await expect(composer).toHaveValue("Second message");
    await composer.fill("A note I have not sent");
    await Promise.all([listRead(page), device.shutdown()]);
    await expect.soft(composer).toHaveValue("A note I have not sent");
    expect.soft(await session(), "the open session").toEqual([]);

    // An open transcript stays through an interruption and a device update.
    if (tag === "mobile") await page.getByTestId("mobile-nav-trigger").click();
    await page.getByTestId("work-history-open").click();
    await page.getByTestId("work-history-query").fill(title);
    await page.getByRole("button", { name: "Search", exact: true }).click();
    await page.getByTestId("work-history-hit").first().click();
    const transcript = await watch(page, '[data-testid="event-stream"]', "Session history");
    await context.setOffline(true);
    await page.waitForTimeout(3000);
    await Promise.all([listRead(page), context.setOffline(false)]);
    await Promise.all([listRead(page), device.restart()]);
    expect.soft(await transcript(), "the open transcript").toEqual([]);
  } finally {
    await context.close();
    if (id) await api.post(`/api/v1/work-sessions/${id}/archive`, { data: {} });
    await device?.stop();
    await api.dispose();
  }
});
