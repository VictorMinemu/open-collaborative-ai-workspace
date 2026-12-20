import { expect, type Page, test } from "@playwright/test";
import { privatePrompt, runProbes, syntheticAnswer } from "../../scripts/chmu-probes";
import { BASE_URL, openAs } from "../support/actors";
import { ADMIN, API_URL, shot } from "./env";

// The only persisted browser evidence is a reviewed, empty control state.
test.use({ trace: "off", screenshot: "off", video: "off" });
test.setTimeout(120000);
async function clean(page: Page, marks: string[]) {
  const retained = await page.evaluate(async (needles) => {
    const has = (value: unknown) => needles.some((x) => JSON.stringify(value ?? "").includes(x));
    if (has([location.href, history.state, document.cookie, localStorage, sessionStorage, window.name]))
      return true;
    for (const key of await caches.keys()) {
      const cache = await caches.open(key);
      for (const req of await cache.keys()) {
        if (has(req.url) || has(await (await cache.match(req))?.text())) return true;
      }
    }
    for (const { name } of await indexedDB.databases()) {
      if (!name) continue;
      const found = await new Promise<boolean>((resolve, reject) => {
        const db = indexedDB.open(name);
        db.onerror = () => reject(new Error("Storage unavailable"));
        db.onsuccess = () => {
          const stores = [...db.result.objectStoreNames];
          if (!stores.length) {
            db.result.close();
            resolve(false);
            return;
          }
          const tx = db.result.transaction(stores, "readonly");
          let hit = false;
          for (const store of stores) {
            const request = tx.objectStore(store).openCursor();
            request.onsuccess = () => {
              const c = request.result;
              if (c) {
                if (has([c.key, c.value])) hit = true;
                c.continue();
              }
            };
          }
          tx.oncomplete = () => {
            db.result.close();
            resolve(hit);
          };
          tx.onerror = () => reject(new Error("Storage unavailable"));
        };
      });
      if (found) return true;
    }
    return false;
  }, marks);
  expect(retained).toBe(false);
  const jar = await page.context().cookies();
  expect(marks.some((m) => JSON.stringify(jar).includes(m))).toBe(false);
}

test("the initiating tab alone sees private text and releases it on departure", async ({ browser }, info) => {
  const { page, context } = await openAs(browser, ADMIN, info.project.name);
  const route = `${BASE_URL}/chat/ai/incognito`;
  try {
    await page.goto(`${BASE_URL}/chat/ai`);
    await page.getByTestId("ai-new-incognito").click();
    await expect(page).toHaveURL(route);
    await expect(page.getByText("Synthetic local engine")).toBeVisible({ timeout: 20000 });
    await shot(page, `I/disclosure-${info.project.name}`);
    const offer = page.waitForResponse((r) => r.url().endsWith("/me/incognito/open"));
    await page.getByRole("button", { name: "Start", exact: true }).click();
    const { leaseId } = (await (await offer).json()) as { leaseId: string };
    const input = page.getByRole("textbox", { name: "Private message" });
    const signals = runProbes();
    const mark = privatePrompt(signals.prompt);
    const row = page.getByTestId("private-dialogue");
    await input.fill(`[[private:${mark}]]`);
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect
      .poll(async () => Boolean((await row.textContent())?.includes("response-")), { timeout: 12000 })
      .toBe(true);
    const output = (await row.textContent())?.match(/response-[a-f0-9]+/u)?.[0] ?? "";
    expect(output === syntheticAnswer(signals.prompt)).toBe(true);
    expect(await row.locator("img, a, button, iframe, [contenteditable]").count()).toBe(0);
    await clean(page, [mark, output, leaseId]);
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })));
    const closed = page.getByText("This incognito chat has ended. Its messages are gone.", { exact: true });
    await expect(closed).toBeVisible();
    expect((await page.locator("body").textContent())?.includes(mark)).toBe(false);
    await shot(page, `I/ended-${info.project.name}`);
    await page.reload();
    await expect(page.getByRole("button", { name: "Start", exact: true })).toBeEnabled();
    expect((await page.locator("body").textContent())?.includes(output)).toBe(false);
    await clean(page, [mark, output, leaseId]);
  } finally {
    await context.close();
  }
});

test("a hidden or idle reader cannot keep stale private text, even without a broadcast", async ({
  browser,
}, info) => {
  const { page, context } = await openAs(browser, ADMIN, info.project.name);
  try {
    await page.addInitScript(() => Object.defineProperty(window, "BroadcastChannel", { value: undefined }));
    await page.goto(`${BASE_URL}/chat/ai/incognito`);
    await page.getByRole("button", { name: "Start", exact: true }).click();
    const input = page.getByRole("textbox", { name: "Private message" });
    await input.fill("only in this tab");
    await page.route("**/me/incognito/status", async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 5700));
      await route.abort().catch(() => {});
    });
    const began = Date.now();
    await expect(input).toHaveCount(0, { timeout: 5400 });
    expect(Date.now() - began).toBeLessThan(5400);
    await expect(
      page.getByText("This incognito chat has ended. Its messages are gone.", { exact: true }),
    ).toBeVisible();
  } finally {
    await context.close();
  }
});

test("a second window can revoke the lease and a stale Stop never acts as End", async ({ browser }, info) => {
  const { page, context } = await openAs(browser, ADMIN, info.project.name);
  try {
    await page.goto(`${BASE_URL}/chat/ai/incognito`);
    const opened = page.waitForResponse((r) => r.url().endsWith("/me/incognito/open"));
    await page.getByRole("button", { name: "Start", exact: true }).click();
    const { leaseId } = (await (await opened).json()) as { leaseId: string };
    await page.getByRole("textbox", { name: "Private message" }).fill("[[slow]]");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    const stop = page.getByRole("button", { name: "Stop", exact: true });
    await expect(stop).toBeEnabled();
    await stop.click();
    await expect(stop).toHaveCount(0);
    await expect(page.getByRole("textbox", { name: "Private message" })).toBeEnabled();
    const other = await context.newPage();
    const result = await other.request.post(`${API_URL}/api/v1/me/incognito/end`, {
      data: { leaseId },
      headers: { origin: BASE_URL },
    });
    expect(result.ok()).toBe(true);
    await expect(
      page.getByText("This incognito chat has ended. Its messages are gone.", { exact: true }),
    ).toBeVisible({ timeout: 5300 });
  } finally {
    await context.close();
  }
});
