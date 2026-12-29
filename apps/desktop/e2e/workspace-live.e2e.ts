import { once } from "node:events";
import { connect, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { hardenedApplication } from "./support/hardened-application";
import { installedPath, installedSignIn } from "./support/workspace-application";

/**
 * The live view of a bot's browser in the installed app (ADR-0153). The app's document has no network of its own, so
 * the view must reach the API through the main process, exactly like the realtime socket: watch, take control, type,
 * a cut network, and hand back. Real API, PostgreSQL and Redis; the in-memory sandboxd draws the page.
 */

type Json = Record<string, unknown>;
interface LiveFixture {
  s: {
    sam: {
      request(method: string, path: string, body?: unknown): Promise<{ status: number; body: Json | null }>;
    };
    sandboxd: {
      stats(): {
        browser: {
          contexts: Array<{ contextId: string; takeover: boolean; inputs: Record<string, number> }>;
        };
      };
    };
    stack: { baseUrl: string };
  };
  ops: string;
  turnIn(who: unknown): Promise<Json>;
  open(event: Json): Promise<string>;
  stop(): Promise<void>;
}

test("a member watches, controls and hands back a bot's page, through a network cut", async () => {
  const { startLiveStack }: { startLiveStack(opts: { env: Record<string, string> }): Promise<LiveFixture> } =
    await import(new URL("../../api/src/modules/browser/live-testing.ts", import.meta.url).href);
  const host = "127.0.0.1";
  const sockets = new Set<Socket>();
  let apiPort = 0;
  // The app connects here, so the test can cut the network without touching the API.
  const relay = createServer((client) => {
    if (!apiPort) {
      client.destroy();
      return;
    }
    const upstream = connect({ host, port: apiPort });
    const release = () => {
      client.destroy();
      upstream.destroy();
      sockets.delete(client);
      sockets.delete(upstream);
    };
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.once("error", release);
      socket.once("close", release);
    }
    client.pipe(upstream).pipe(client);
  });
  relay.listen({ host, port: 0, exclusive: true });
  await once(relay, "listening");
  const address = relay.address();
  if (!address || typeof address === "string") throw new Error("No relay port");
  const api = `http://${host}:${address.port}`;
  let live: LiveFixture | undefined;
  try {
    live = await startLiveStack({ env: { OCW_PUBLIC_API_URL: api } });
    const fixture = live;
    const port = Number(new URL(fixture.s.stack.baseUrl).port);
    apiPort = port;
    const contextId = await fixture.open(await fixture.turnIn(fixture.s.sam));
    const page = () => {
      const found = fixture.s.sandboxd.stats().browser.contexts.find((c) => c.contextId === contextId);
      if (!found) throw new Error("The page closed");
      return found;
    };
    const { page: app, close } = await hardenedApplication(api);
    const shot = async (name: string) => {
      const dir = process.env.OCW_LIVE_SHOTS;
      if (dir) await app.screenshot({ path: join(dir, `desktop-${name}.png`) });
    };
    try {
      await installedSignIn(app, { email: "sam@example.test", password: "another-long-password" });
      await installedPath(app, `/chat/${fixture.ops}`);
      const visible = (id: string) => app.getByTestId(id).filter({ visible: true }).first();
      const state = (value: string) =>
        expect(visible("live-view")).toHaveAttribute("data-state", value, { timeout: 20_000 });

      await visible("live-chip").click({ timeout: 20_000 });
      await state("live");
      await expect(visible("live-frame").locator("img")).toBeVisible();
      await shot("watch");

      await visible("live-window").getByRole("button", { name: "Take control" }).click();
      await state("controlling");
      await expect.poll(() => page().takeover).toBe(true);
      await visible("live-frame").click();
      await app.keyboard.type("hola");
      await expect.poll(() => (page().inputs.key ?? 0) >= 8 && (page().inputs.mouse ?? 0) >= 2).toBe(true);
      await shot("control");

      // The network drops for a while and comes back: the same page, still in control.
      apiPort = 0;
      for (const socket of sockets) socket.destroy();
      await state("reconnecting");
      await shot("reconnecting");
      await app.waitForTimeout(4_000);
      expect(page().takeover).toBe(true);
      apiPort = port;
      await state("controlling");
      const before = page().inputs.key ?? 0;
      await visible("live-frame").click();
      await app.keyboard.type("si");
      await expect.poll(() => (page().inputs.key ?? 0) - before).toBeGreaterThanOrEqual(4);

      await visible("live-hand-back").click();
      await state("live");
      await expect.poll(() => page().takeover).toBe(false);
      await shot("handed-back");
      await expectNoNetwork(app);
    } finally {
      await close();
    }
  } finally {
    apiPort = 0;
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => relay.close(() => resolve()));
    await live?.stop();
  }
});

/** The installed document still has no route to the network: the view went through the main process only. */
async function expectNoNetwork(app: Page) {
  const remote = await app.evaluate(() =>
    performance
      .getEntriesByType("resource")
      .map((entry) => entry.name)
      .filter((name) => /^(https?|wss?):/.test(name)),
  );
  expect(remote).toEqual([]);
}
