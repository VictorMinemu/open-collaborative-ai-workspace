import { type AddressInfo, createServer, type Server } from "node:net";
import { type Browser, chromium, expect, firefox, test, webkit } from "@playwright/test";
import { apiAs, BASE_URL, openAs } from "../support/actors";
import { ATTACKS, attacker, staysOnPage } from "../support/app-attacks";
import { ADMIN } from "./env";

/**
 * ADR-0169: a made app holds people's data and must have no way to send it out. Each attack runs as the app's own
 * script, in the real page and frame, against a socket that counts connections: not one may arrive.
 * WebKit and Firefox run where Playwright has them (`npx playwright install webkit firefox`).
 */

async function attackAll(browser: Browser, outside: Server) {
  const url = `http://127.0.0.1:${(outside.address() as AddressInfo).port}/x`;
  let arrived = 0;
  const count = () => arrived++;
  outside.on("connection", count);
  const api = await apiAs(ADMIN);
  const { context, page } = await openAs(browser, ADMIN, "desktop");
  const leaks: string[] = [];
  try {
    const tries = await context.newPage();
    // The counter works, and this browser can reach it.
    await tries.goto(url).catch(() => {});
    expect(arrived).toBeGreaterThan(0);
    await tries.close();
    const made = await api.post("/api/v1/apps", { data: attacker(url) });
    expect(made.status(), await made.text()).toBe(200);
    const { appId } = await made.json();
    const at = `/api/v1/apps/${appId}`;
    const added = await api.post(`${at}/rows`, { data: { collection: "turn", values: { name: "none" } } });
    let { row } = await added.json();
    for (const name of Object.keys(ATTACKS)) {
      const next = await api.patch(`${at}/rows/${row.id}`, {
        data: { version: row.version, values: { name } },
      });
      expect(next.status(), await next.text()).toBe(200);
      ({ row } = await next.json());
      arrived = 0;
      const loaded = page.waitForResponse((r) => r.url().includes("/api/v1/apps/frame"));
      await page.goto(`${BASE_URL}/mini-apps/${appId}`);
      expect((await loaded).status(), name).toBe(200);
      if (staysOnPage(name))
        await expect(page.getByTestId("app-frame").contentFrame().locator("#ran")).toContainText(name);
      await page.waitForTimeout(500);
      if (arrived) leaks.push(`${name}: ${arrived}`);
      expect(page.url(), name).toContain(`/mini-apps/${appId}`);
      expect(context.pages(), name).toHaveLength(1);
    }
    await api.post(`${at}/delete`, { data: {} });
    expect(leaks).toEqual([]);
  } finally {
    outside.off("connection", count);
    await context.close();
    await api.dispose();
  }
}

for (const engine of [chromium, webkit, firefox])
  test(`an app has no way out in ${engine.name()}`, async ({ browser: own }, info) => {
    test.skip(info.project.name !== "desktop", "The frame is the same on a phone.");
    test.setTimeout(240_000);
    const outside = createServer((socket) => {
      socket.on("error", () => {});
      socket.end();
    });
    await new Promise<void>((done) => outside.listen(0, "127.0.0.1", done));
    let browser: Browser = own;
    try {
      if (engine !== chromium) {
        const other = await engine.launch().catch(() => null);
        test.skip(!other, `${engine.name()} is not installed here.`);
        if (other) browser = other;
      }
      await attackAll(browser, outside);
    } finally {
      if (browser !== own) await browser.close();
      outside.close();
    }
  });
