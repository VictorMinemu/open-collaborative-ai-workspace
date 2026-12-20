import { expect, type Page, type Route } from "@playwright/test";
import { MiniAppRpcReply } from "../../packages/contracts/src/mini-app-api";
import { ServerFrame } from "../../packages/contracts/src/realtime";
import { API_URL } from "../tests/env";

/** The upstream has already authorized and completed the call. Delay only
 * delivery to the tab. A cancellation during retirement is a valid release. */
export async function holdBoardPage(page: Page, marker: string, expected: string) {
  const pattern = "**/api/v1/mini-apps/*/rpc";
  const responseReady = Promise.withResolvers<boolean>();
  const release = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  let captured = false;
  const intercept = async (route: Route) => {
    const req = route.request();
    const action = req.method() === "POST" ? req.postDataJSON()?.call : null;
    if (
      captured ||
      action?.op !== "ocw.db.query" ||
      action.alias !== "visits" ||
      !action.query?.where?.length
    )
      return route.continue();
    captured = true;
    try {
      const actual = await route.fetch({ maxRedirects: 0, maxRetries: 0 });
      const raw = await actual.text();
      const parsed = MiniAppRpcReply.safeParse(JSON.parse(raw));
      responseReady.resolve(
        actual.status() === 200 &&
          parsed.success &&
          parsed.data.result.kind === "page" &&
          raw.includes(expected) &&
          !raw.includes(marker) &&
          !raw.includes("private_note"),
      );
      await release.promise;
      await route.fulfill({ response: actual }).catch(() => undefined);
      await actual.dispose();
    } catch {
      responseReady.resolve(false);
    } finally {
      finished.resolve();
    }
  };
  await page.route(pattern, intercept);
  return {
    async ready() {
      expect(await responseReady.promise).toBe(true);
    },
    async deliver() {
      release.resolve();
      if (captured) await finished.promise;
      await page.unroute(pattern, intercept);
    },
  };
}

/** Reconnect normally in the member's real browser. Forward the app's traffic
 * untouched and request a replay of that same member's retired cursor. */
export async function refusedAfterReconnect(page: Page, mountId: string, afterSeq: number) {
  const topic = "map:" + mountId;
  const endpoint = API_URL.replace(/^http/, "ws") + "/ws";
  let outcome: string | undefined;
  const matches = (url: URL) => url.origin + url.pathname === endpoint;
  await page.routeWebSocket(matches, (socket) => {
    const server = socket.connectToServer();
    let replayed = false;
    server.onMessage((raw) => {
      socket.send(raw);
      let value: unknown;
      try {
        value = JSON.parse(raw.toString());
      } catch {
        return;
      }
      const parsed = ServerFrame.safeParse(value);
      if (!parsed.success) return;
      const frame = parsed.data;
      if (!replayed && frame.op === "subscribed") {
        replayed = true;
        server.send(JSON.stringify({ op: "sub", topic, afterSeq }));
      }
      if ("topic" in frame && frame.topic === topic) {
        if (frame.op === "err" && frame.code === "forbidden") outcome ??= "refused";
        else outcome = "unexpected";
      }
    });
  });
  await page.reload();
  await expect.poll(() => outcome, { timeout: 15_000 }).toBe("refused");
  await expect(page.locator('iframe[title^="Mini app · "]')).toHaveCount(0);
}

export async function noAppResidue(page: Page, canaries: string[]) {
  const leaked = await page.evaluate(async (tokens) => {
    const present = (s: string) => tokens.some((t) => s.includes(t));
    if (
      present(document.body.textContent ?? "") ||
      present(JSON.stringify(localStorage)) ||
      present(JSON.stringify(sessionStorage))
    )
      return true;
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      if ((await cache.keys()).some((req) => new URL(req.url).pathname.includes("/mini-apps/"))) return true;
    }
    return false;
  }, canaries);
  expect(leaked).toBe(false);
}
