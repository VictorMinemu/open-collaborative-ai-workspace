import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { connect, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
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
const checks = Array<number>(27).fill(0);
// No addresses, credentials or response bodies go into the proof. Only route categories and outcomes.
test("installed routes, themes and lazy resources stay inside the protected document", async () => {
  test.setTimeout(120_000);
  try {
    await exercise();
  } catch {
    const base = process.env.OCW_PACKAGE_TEST_ROOT;
    if (base) {
      try {
        // Preserve a more specific in-test receipt if one was already written.
        writeFileSync(join(base, "workspace-status.json"), JSON.stringify(checks), {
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
    checks[0] = 1;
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
    const expected = `${origin}/login`;
    checks[0] = 2;
    const { application, page, close, ordinary } = await workspaceApplication(packageMode(), api);
    try {
      page.on("pageerror", () => {
        checks[1] = 1;
      });
      page.on("request", (req) => {
        if (req.isNavigationRequest() && req.url() !== expected) checks[2] = 1;
        if (
          ["script", "stylesheet", "font", "worker"].includes(req.resourceType()) &&
          !req.url().startsWith(`${origin}/`)
        )
          checks[3] = 1;
      });
      const shown = (testId: string) =>
        expect.poll(() => page.getByTestId(testId).first().isVisible(), { timeout: 15_000 }).toBe(true);
      const open = async (path: string, testId: string) => {
        await page.evaluate((href) => {
          history.pushState({ ...history.state, href }, "");
          dispatchEvent(new PopStateEvent("popstate", { state: history.state }));
        }, path);
        await shown(testId);
        expect(page.url() === expected).toBe(true);
      };
      checks[0] = 3;
      await shown("login-form");
      const form = page.getByTestId("login-form");
      await page.getByTestId("open-workspace-path").click();
      await page.getByTestId("workspace-path").fill("/settings/profile");
      await page.getByTestId("workspace-path").press("Enter");
      await expect
        .poll(() => page.evaluate(() => history.state?.href === "/login?next=%2Fsettings%2Fprofile"))
        .toBe(true);
      checks[0] = 4;
      await form.getByLabel("Email", { exact: true }).fill(email);
      await form.getByLabel("Password", { exact: true }).fill(password);
      await form.getByRole("button", { name: "Sign in", exact: true }).click();
      await shown("installed-session");
      checks[0] = 5;
      await shown("profile-form");
      await shown("settings-nav-notifications");
      const nav = page.getByTestId("settings-nav-notifications");
      await nav.focus();
      await page.keyboard.press("Enter");
      await expect.poll(() => nav.getAttribute("aria-current")).toBe("page");
      await page.evaluate(() => history.back());
      await shown("profile-form");
      checks[4] = 1;
      checks[0] = 6;
      await open("/teams", "teams-page");
      await open("/search", "search-page-input");
      await page.reload();
      await shown("search-page-input");
      checks[5] = 1;
      for (const [width, mode] of [
        [1200, "light"],
        [390, "dark"],
      ] as const) {
        checks[0] = width === 390 ? 8 : 7;
        const fits = await application.evaluate(({ BrowserWindow }, w) => {
          const win = BrowserWindow.getAllWindows()[0]!;
          win.setContentSize(w, 780);
          const [minimum] = win.getMinimumSize();
          return minimum !== undefined && minimum <= w;
        }, width);
        checks[11] = Number(fits);
        expect(fits).toBe(true);
        await page.emulateMedia({ colorScheme: mode, reducedMotion: "reduce" });
        await expect
          .poll(() =>
            page.evaluate(
              ({ w, theme }) =>
                window.innerWidth === w &&
                document.documentElement.classList.contains(theme) &&
                matchMedia("(prefers-reduced-motion: reduce)").matches,
              { w: width, theme: mode },
            ),
          )
          .toBe(true);
        await page.evaluate(() => {
          document.documentElement.style.fontSize = "200%";
        });
        const input = page.getByTestId("search-page-input");
        await input.focus();
        const layout = await input.evaluate((node) => {
          const rect = node.getBoundingClientRect();
          return (
            Number(document.activeElement === node) +
            2 * Number(parseFloat(getComputedStyle(document.documentElement).fontSize) >= 32) +
            4 * Number(rect.width > 0 && rect.left >= -1 && rect.right <= window.innerWidth + 1) +
            8 * Number(document.documentElement.scrollWidth <= window.innerWidth + 1) +
            16 * Number(!!getComputedStyle(document.body).getPropertyValue("--background"))
          );
        });
        checks[width === 390 ? 7 : 6] = layout;
        expect(layout).toBe(31);
        await page.evaluate(() => {
          document.documentElement.style.fontSize = "";
        });
      }
      checks[0] = 9;
      const resources = await page.evaluate(async () => {
        const paths = [
          "/emojibase/17.0.0/en/data.json",
          "/emojibase/17.0.0/en/messages.json",
          "/pdfjs/6.5.438/pdf.worker.min.mjs",
          "/pdfjs/6.5.438/wasm/jbig2.wasm",
          "/pdfjs/6.5.438/cmaps/Adobe-Japan1-0.bcmap",
          "/assets/workspace-icon.png",
        ];
        const values = await Promise.all(
          paths.map(async (path) => {
            const response = await fetch(path, { redirect: "error", credentials: "omit" });
            return (
              response.status === 200 &&
              response.url === `ocw-app://workspace${path}` &&
              (await response.arrayBuffer()).byteLength > 0
            );
          }),
        );
        const font = new FontFace(
          "Workspace Proof",
          "url(/pdfjs/6.5.438/standard_fonts/LiberationSans-Regular.ttf)",
        );
        await font.load();
        const denied = await fetch("/assets/not-installed.js");
        return (
          Number(values.every(Boolean)) +
          2 * Number(font.status === "loaded") +
          4 * Number(denied.status === 404 && !denied.redirected)
        );
      });
      checks[8] = resources;
      expect(resources).toBe(7);
      checks[0] = 10;
      checks[9] = await page.evaluate(async () => {
        const worker = new Worker("/pdfjs/6.5.438/pdf.worker.min.mjs", { type: "module" });
        try {
          return await new Promise<number>((resolve) => {
            const timeout = setTimeout(() => resolve(0), 6000);
            worker.onerror = () => {
              clearTimeout(timeout);
              resolve(2);
            };
            worker.onmessage = (event) => {
              clearTimeout(timeout);
              resolve(event.data?.action === "ready" ? 1 : 3);
            };
          });
        } finally {
          worker.terminate();
        }
      });
      expect(checks[9]).toBe(1);
      checks[0] = 11;
      await open("/chat", "installed-session");
      await expect
        .poll(() =>
          page.evaluate(() =>
            Array.from(document.styleSheets).some((sheet) =>
              Array.from(sheet.cssRules).some((rule) => rule.cssText.includes("chat-typing-dot")),
            ),
          ),
        )
        .toBe(true);
      checks[10] = 1;
      expect(
        await page.evaluate(
          (native) => document.cookie === "" && !("require" in window) && "ocwDesktop" in window === native,
          ordinary,
        ),
      ).toBe(true);
      const privateRenderer = await application.evaluate(async ({ BrowserWindow, session }) => {
        const active = BrowserWindow.getAllWindows()[0]!.webContents.session;
        return (
          active !== session.defaultSession &&
          !active.isPersistent() &&
          !(await active.cookies.get({})).length &&
          !(await session.defaultSession.cookies.get({})).length
        );
      });
      expect(privateRenderer).toBe(true);
      expect(checks.slice(1, 4)).toEqual([0, 0, 0]);
      checks[0] = 12;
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
