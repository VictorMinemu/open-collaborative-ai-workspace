import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { connect, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { WS_AUTH_PROTOCOL_PREFIX, WS_PROTOCOL } from "@ocw/contracts";
import { expect, test } from "@playwright/test";
import { viewerProbe } from "./support/preview-probe";
import { packageMode, workspaceApplication } from "./support/workspace-application";

// Load the API fixture only inside this protected test. Keep the server's Node-only
// type graph separate from the desktop's DOM build.
interface LocalFixture {
  startTestStack(opts: {
    env: { OCW_PUBLIC_API_URL: string };
  }): Promise<{ baseUrl: string; built: { app: { server: Server } }; stop(): Promise<void> }>;
  TEST_SETUP_TOKEN: string;
  WEB_ORIGIN: string;
}
// No addresses, credentials or response bodies go into the proof. Only route categories and outcomes.
test("installed login reaches the real API while all documents and cookies stay isolated", async () => {
  try {
    await exercise();
  } catch {
    const base = process.env.OCW_PACKAGE_TEST_ROOT;
    if (base) {
      try {
        // Preserve a more specific in-test receipt if one was already written.
        writeFileSync(join(base, "workspace-status.json"), JSON.stringify([91, ...Array(26).fill(0)]), {
          flag: "wx",
          mode: 0o600,
        });
      } catch {
        /* Never return fixture errors or paths to the reporter. */
      }
    }
    throw new Error();
  }
});

async function exercise() {
  if (!process.env.OCW_PACKAGE_TEST_ROOT) throw new Error("A protected directory package is required");
  const fixture = new URL("../../api/src/testing.ts", import.meta.url).href;
  const { startTestStack, TEST_SETUP_TOKEN, WEB_ORIGIN }: LocalFixture = await import(fixture);
  // The test server allocates its own random port after signing is configured.
  // Reserve the advertised loopback origin first. This TCP relay cannot select a
  // destination from client data and never parses or stores a request.
  const sockets = new Set<Socket>();
  let apiPort = 0;
  let stopped = false;
  const host = "127.0.0.1";
  const relay = createServer((client) => {
    if (!apiPort || stopped || sockets.size >= 32) {
      client.destroy();
      return;
    }
    const upstream = connect({ host, port: apiPort });
    const release = () => {
      sockets.delete(upstream);
      sockets.delete(client);
      client.destroy();
      upstream.destroy();
    };
    for (const socket of [upstream, client]) {
      sockets.add(socket);
      socket.once("error", release);
      socket.once("close", release);
    }
    client.pipe(upstream).pipe(client);
  });
  let stack: Awaited<ReturnType<typeof startTestStack>> | undefined;
  try {
    relay.listen({ host, port: 0, exclusive: true });
    await once(relay, "listening");
    relay.on("error", () => {
      stopped = true;
    });
    const address = relay.address();
    if (!address || typeof address === "string" || address.address !== host || !address.port)
      throw new Error();
    const api = `http://${host}:${address.port}`;
    stack = await startTestStack({ env: { OCW_PUBLIC_API_URL: api } });
    const email = "member@example.test";
    const password = randomUUID();
    if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(stack.baseUrl))
      throw new Error("Expected a local fixture");
    apiPort = Number(new URL(stack.baseUrl).port);
    if (!apiPort || apiPort === address.port) throw new Error();
    const setup = await fetch(`${stack.baseUrl}/api/v1/setup`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: WEB_ORIGIN },
      redirect: "error",
      body: JSON.stringify({
        name: "Member",
        orgName: "Workspace",
        email,
        password,
        token: TEST_SETUP_TOKEN,
      }),
    });
    await setup.body?.cancel();
    expect(setup.status).toBe(200);
    const origin = "ocw-app://workspace";
    const observed = {
      signedIn: false,
      me: false,
      httpOnly: false,
      foreign: false,
      issued: 0,
      upgrades: 0,
      signedOut: false,
      setup: 0,
      signinStatus: 0,
      meStatus: 0,
      tokenStatus: 0,
      signoutStatus: 0,
      stage: 1,
      pageError: 0,
    };
    let rejectedUpgrade = 0;
    let cut: () => void = () => {
      throw new Error("No active socket");
    };
    stack.built.app.server.prependListener("upgrade", (req, socket) => {
      if (req.url !== "/ws" || req.headers.origin !== origin || !req.headers.cookie) {
        rejectedUpgrade =
          Number(req.url !== "/ws") +
          2 * Number(req.headers.origin !== origin) +
          4 * Number(!req.headers.cookie);
        observed.foreign = true;
        return;
      }
      const offers = req.headers["sec-websocket-protocol"]?.split(",").map((p) => p.trim()) ?? [];
      if (
        offers.length !== 2 ||
        !offers.includes(WS_PROTOCOL) ||
        !offers.some((p) => p.startsWith(WS_AUTH_PROTOCOL_PREFIX))
      )
        return;
      observed.upgrades++;
      cut = () => {
        socket.destroy();
      };
    });
    const metadata = viewerProbe(api, packageMode() === "ordinary");
    stack.built.app.server.prependListener("request", (req, res) => {
      if (metadata.accepts(req)) {
        res.once("finish", () => {
          if (res.statusCode !== 200) observed.foreign = true;
        });
        return;
      }
      if (req.headers.origin !== origin) {
        observed.foreign = true;
        return;
      }
      res.once("finish", () => {
        if (req.url === "/api/v1/setup/status") observed.setup = res.statusCode;
        if (req.url === "/api/auth/sign-in/email") observed.signinStatus = res.statusCode;
        if (req.url === "/api/v1/me") observed.meStatus = res.statusCode;
        if (req.url === "/api/auth/token") observed.tokenStatus = res.statusCode;
        if (req.url === "/api/auth/sign-out") observed.signoutStatus = res.statusCode;
      });
      if (req.url === "/api/auth/token")
        res.once("finish", () => {
          if (req.headers.cookie && res.statusCode === 200) observed.issued++;
        });
      if (req.url === "/api/auth/sign-out")
        res.once("finish", () => {
          if (req.headers.cookie && res.statusCode === 200) observed.signedOut = true;
        });
      if (req.url === "/api/auth/sign-in/email") {
        res.once("finish", () => {
          observed.signedIn = res.statusCode === 200;
          const cookies = res.getHeader("set-cookie");
          observed.httpOnly = [cookies]
            .flat()
            .some((value) => typeof value === "string" && /;\s*HttpOnly\b/i.test(value));
        });
      }
      if (req.url === "/api/v1/me")
        res.once("finish", () => {
          if (res.statusCode === 200 && req.headers.cookie) observed.me = true;
        });
    });
    const { application, page, close, ordinary } = await workspaceApplication(packageMode(), api);
    try {
      let remote = false;
      page.on("request", (req) => {
        if (req.isNavigationRequest() && req.url() !== `${origin}/login`) remote = true;
      });
      page.on("pageerror", () => {
        observed.pageError = 1;
      });
      const form = page.getByTestId("login-form");
      await expect.poll(() => form.isVisible(), { timeout: 15000 }).toBe(true);
      observed.stage = 2;
      await form.getByLabel("Email", { exact: true }).fill(email);
      await form.getByLabel("Password", { exact: true }).fill(password);
      await form.getByRole("button", { name: "Sign in", exact: true }).click();
      await expect
        .poll(() => observed.signedIn && observed.httpOnly && observed.me, { timeout: 15000 })
        .toBe(true);
      observed.stage = 3;
      await expect.poll(() => page.getByTestId("installed-session").isVisible()).toBe(true);
      expect(
        await page.evaluate(
          (native) => document.cookie === "" && "ocwDesktop" in window === native && !("require" in window),
          ordinary,
        ),
      ).toBe(true);
      const clean = await application.evaluate(async ({ BrowserWindow, session }) => {
        const contents = BrowserWindow.getAllWindows()[0]?.webContents;
        if (!contents || contents.session === session.defaultSession || contents.session.isPersistent())
          return false;
        return (
          (await contents.session.cookies.get({})).length === 0 &&
          (await session.defaultSession.cookies.get({})).length === 0
        );
      });
      expect(clean).toBe(true);
      const blocked = await page.evaluate(async () => {
        const bridge = (
          window as Window & {
            ocwWorkspace?: { request: (input: unknown) => Promise<{ status: number; data: unknown }> };
          }
        ).ocwWorkspace;
        if (!bridge) return false;
        for (const path of ["/api/auth/token", "https://foreign.invalid/api/v1/me"]) {
          const result = await bridge.request({ method: "GET", path });
          if (result.status !== 400 || result.data !== null) return false;
        }
        return true;
      });
      expect(blocked).toBe(true);
      const connected = async (count: number) =>
        observed.issued === count &&
        observed.upgrades === count &&
        (await page.getByTestId("workspace-status").getAttribute("data-state")) === "open";
      observed.stage = 4;
      await expect.poll(() => connected(1), { timeout: 15000 }).toBe(true);
      observed.stage = 5;
      cut();
      await expect.poll(() => connected(2), { timeout: 15000 }).toBe(true);
      observed.stage = 6;
      await page.getByTestId("user-menu").filter({ visible: true }).first().click();
      await page.getByTestId("sign-out").click();
      await expect
        .poll(async () => observed.signedOut && (await form.isVisible()), { timeout: 15000 })
        .toBe(true);
      observed.stage = 7;
      await page.reload();
      await expect.poll(() => form.isVisible(), { timeout: 15000 }).toBe(true);
      expect(observed.upgrades).toBe(2);
      expect(metadata.seen()).toBe(true);
      expect(page.url() === `${origin}/login` && !remote && !observed.foreign).toBe(true);
    } catch {
      const main = await application
        .evaluate(({ app, BrowserWindow }) => {
          const counters = (
            app as typeof app & {
              workspaceCounters?: {
                preload: number;
                crash: number;
                consoleError: number;
                sent: number;
                failed: number;
                network: number;
              };
            }
          ).workspaceCounters;
          const contents = BrowserWindow.getAllWindows()[0]?.webContents;
          return [
            counters?.preload ?? 0,
            counters?.crash ?? 0,
            counters?.consoleError ?? 0,
            Number(contents?.mainFrame.origin === "ocw-app://workspace"),
            Number(contents?.getURL() === "ocw-app://workspace/login"),
            counters?.sent ?? 0,
            counters?.failed ?? 0,
            counters?.network ?? 0,
          ];
        })
        .catch(() => [0, 0, 0, 0, 0, 0, 0, 0]);
      const view = await page
        .evaluate(async () => {
          const bridge = (
            window as Window & { ocwWorkspace?: { request(input: unknown): Promise<{ status: number }> } }
          ).ocwWorkspace;
          const status = bridge
            ? await Promise.race([
                bridge.request({ method: "GET", path: "/api/v1/setup/status" }).then(
                  (x) => x.status,
                  () => 1,
                ),
                new Promise<number>((resolve) => setTimeout(() => resolve(2), 1500)),
              ])
            : 0;
          return [
            Number(!!bridge),
            Number(!!document.getElementById("workspace")?.childElementCount),
            Number(!!document.querySelector("form")),
            status,
          ];
        })
        .catch(() => [0, 0, 0, 0]);
      const numbers = [
        ...Object.values(observed).map(Number),
        ...main.slice(0, 5),
        ...view,
        ...main.slice(5),
        rejectedUpgrade,
      ];
      writeFileSync(
        join(process.env.OCW_PACKAGE_TEST_ROOT, "workspace-status.json"),
        JSON.stringify(numbers),
        { flag: "wx", mode: 0o600 },
      );
      throw new Error();
    } finally {
      await close();
    }
  } finally {
    apiPort = 0;
    try {
      for (const socket of sockets) socket.destroy();
      if (relay.listening)
        await new Promise<void>((resolve, reject) =>
          relay.close((error) => (error ? reject(error) : resolve())),
        );
    } finally {
      await stack?.stop();
    }
  }
  if (stopped) throw new Error();
}
