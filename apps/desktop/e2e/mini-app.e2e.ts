import { join } from "node:path";
import {
  type ElectronApplication,
  expect,
  type Frame,
  type Locator,
  type Page,
  test,
} from "@playwright/test";
import { checkOpaque, isolatedEndpoints, miniAppDesktopFixture, packagedViewer } from "./support/mini-app";

type LoadFacts = { allowed: number; prevented: number; sent: number; completed: number[]; failed: number };
type Runtime = typeof globalThis & { viewerFacts?: LoadFacts };

// A cross-process subframe can be absent from the renderer's Playwright network
// events. Observe the real Electron session without intercepting the request.
async function observeViewer(app: ElectronApplication, documentURL: string) {
  await app.evaluate(({ session, BrowserWindow }, target) => {
    const facts: LoadFacts = { allowed: 0, prevented: 0, sent: 0, completed: [], failed: 0 };
    (globalThis as Runtime).viewerFacts = facts;
    const matches = (url: string) => url.split("#", 1)[0] === target;
    for (const win of BrowserWindow.getAllWindows()) {
      win.webContents.on("will-frame-navigate", (event) => {
        if (event.isMainFrame || !matches(event.url)) return;
        if (event.defaultPrevented) facts.prevented++;
        else facts.allowed++;
      });
    }
    const requests = session.defaultSession.webRequest;
    requests.onSendHeaders((details) => {
      if (matches(details.url)) facts.sent++;
    });
    requests.onCompleted((details) => {
      if (matches(details.url)) facts.completed.push(details.statusCode);
    });
    requests.onErrorOccurred((details) => {
      if (matches(details.url)) facts.failed++;
    });
  }, documentURL);
  return () => app.evaluate(() => (globalThis as Runtime).viewerFacts);
}

// Use the actual keyboard and also check the hit target in renderer CSS pixels.
// Electron's native display scale need not equal the automation viewport scale.
async function activate(control: Locator) {
  await expect(control).toBeVisible();
  await expect(control).toBeEnabled();
  await control.scrollIntoViewIfNeeded();
  await expect
    .poll(() =>
      control.evaluate((node) => {
        const { x, y, width, height } = node.getBoundingClientRect();
        return node.contains(document.elementFromPoint(x + width / 2, y + height / 2));
      }),
    )
    .toBe(true);
  await control.focus();
  await expect(control).toBeFocused();
  await control.press("Enter");
}

if (!process.env.OCW_PACKAGE_TEST_ROOT) {
  test("refuses a personal profile or non-local service before launching Electron", () => {
    for (const bad of [
      { OCW_E2E_BASE_URL: "https://workspace.example" },
      { OCW_E2E_API_URL: "http://127.0.0.1:4000/a" },
      { OCW_APP_VIEWER_ORIGIN: "http://localhost:3000" },
      { OCW_HOME: "/personal" },
      { ELECTRON_OVERRIDE_DIST_PATH: "external" },
    ])
      expect(() => isolatedEndpoints({ ...process.env, ...bad })).toThrow();
    test.info().annotations.push({ type: "mini-app-control", description: "local-fixture" });
  });

  test("a local Electron session keeps the viewer isolated and tears it down on server change", async () => {
    test.setTimeout(180_000);
    const run = await miniAppDesktopFixture();
    try {
      const { app, main, web, viewer, seed, probe } = run;
      const documentURL = `${viewer}/api/v1/mini-apps/viewer/abi-1`;
      await main.goto(`${web}/mini-apps`);
      const observe = await observeViewer(app, documentURL);
      // The full synthetic address used to extend over the viewer trigger.
      const rail = main.getByRole("complementary", { name: "Workspace navigation" });
      await expect(rail.getByTestId("user-menu")).toBeVisible();
      await expect
        .poll(() =>
          rail.evaluate((node) => {
            const menu = node.querySelector('[data-testid="user-menu"]');
            return !!menu && menu.getBoundingClientRect().right <= node.getBoundingClientRect().right;
          }),
        )
        .toBe(true);
      await main.getByRole("button", { name: "Check viewer" }).click();
      await expect.poll(observe).toMatchObject({ sent: 1, completed: [200], failed: 0 });
      const check = main.locator('iframe[title="Mini app viewer check"]');
      await expect(check.contentFrame().getByText("Viewer ready", { exact: true })).toBeVisible();
      await activate(main.getByRole("button", { name: "Close viewer" }));
      await expect(check).toHaveCount(0);
      await main.goto(`${web}/agent/${seed.botId}/c/${seed.dmId}`);
      await expect(main.getByRole("heading", { name: "Which inspection shift?", exact: true })).toBeVisible();
      const question = main.getByTestId("question-card").filter({ hasText: "Early shift" });
      await activate(question.getByTestId("question-option").filter({ hasText: "Early shift" }));
      await expect(question.getByTestId("question-answered")).toBeVisible();
      await activate(main.getByTestId("agent-entry-files"));
      await expect(main.getByTestId("agent-page")).toHaveAttribute("data-page", "files");
      await expect(main.getByRole("heading", { level: 1, name: "Files" })).toBeVisible();
      await main.goto(`${web}/mini-apps/${seed.appId}`);
      await activate(main.getByRole("button", { name: "Open app", exact: true }));
      const holder = main.locator('iframe[title^="Mini app · "]');
      await expect(holder).toHaveAttribute("sandbox", "allow-scripts");
      await expect.poll(observe).toMatchObject({ sent: 2, completed: [200, 200], failed: 0 });
      await expect(holder.contentFrame().getByText("East warehouse")).toBeVisible();
      const child = main.frames().find((f) => f.url().split("#", 1)[0] === documentURL);
      if (!child) throw new Error("The signed-in panel used an unexpected bootstrap.");
      expect(
        await child.evaluate(async () => {
          const keys = ["ocwDesktop", "ocwQuick", "ocwOnboarding", "ipcRenderer", "require", "process"];
          const exposed = keys.some((key) => key in globalThis);
          const device = await navigator.permissions.query({ name: "geolocation" }).then(
            (q) => q.state,
            () => "denied",
          );
          return { exposed, device, opaque: window.origin === "null" };
        }),
      ).toEqual({ exposed: false, device: "denied", opaque: true });
      expect(
        await main.evaluate(async () => {
          const bridge = (
            window as unknown as {
              ocwDesktop: { isDesktop: boolean; status(): Promise<{ paired: boolean }> };
            }
          ).ocwDesktop;
          return { desktop: bridge.isDesktop, paired: (await bridge.status()).paired };
        }),
      ).toEqual({ desktop: true, paired: false });
      expect(await child.evaluate((url) => window.open(url) === null, `${probe.url}/outside`)).toBe(true);
      await child.evaluate((url) => {
        location.assign(url);
      }, `${probe.url}/child`);
      await run.boundedProof();
      expect(child.url().split("#", 1)[0]).toBe(documentURL);
      expect(app.windows()).toHaveLength(1);
      expect(probe.unexpected()).toBe(0);
      // A refused navigation can retire the previous mount. Open a fresh one so
      // the switch has to destroy a working child, even in that case.
      await main.goto(`${web}/mini-apps/${seed.appId}`);
      expect(child.isDetached()).toBe(true);
      await activate(main.getByRole("button", { name: "Open app", exact: true }));
      await expect.poll(observe).toMatchObject({ sent: 3, completed: [200, 200, 200], failed: 0 });
      await expect(holder.contentFrame().getByText("East warehouse")).toBeVisible();
      const beforeSwitch = main.frames().find((frame) => frame.url().split("#", 1)[0] === documentURL);
      if (!beforeSwitch) throw new Error("The live viewer must be present before switching servers.");
      const output = process.env.OCW_E2E_SCREENSHOT_DIR;
      if (output) {
        await expect(main.locator('input[type="password"]:visible')).toHaveCount(0);
        await main.screenshot({
          path: join(output, "0737-native-panel.png"),
          animations: "disabled",
          scale: "css",
        });
      }
      await expect(holder.contentFrame().getByText("East warehouse")).toBeVisible();
      expect(beforeSwitch.isDetached()).toBe(false);
      // Closing the entire window need not emit a Playwright framedetached
      // event. Retain native handles and verify that both objects are destroyed.
      const nativeWindow = await app.browserWindow(main);
      const active = await nativeWindow.evaluateHandle((win, target) => {
        const contents: Electron.WebContents = win.webContents;
        const frame = contents.mainFrame.frames.find((f) => f.url.split("#", 1)[0] === target);
        if (!frame || frame.detached) throw new Error("Missing active viewer in the native frame tree.");
        return { contents, frame };
      }, documentURL);
      const destruction = () =>
        active.evaluate(({ contents, frame }) => ({
          contents: contents.isDestroyed(),
          frame: frame.isDestroyed(),
        }));
      expect(await destruction()).toEqual({ contents: false, frame: false });
      const next = await run.switchServer();
      expect(main.isClosed()).toBe(true);
      await expect.poll(destruction).toEqual({ contents: true, frame: true });
      await expect(beforeSwitch.evaluate(() => document.title)).rejects.toThrow();
      await active.dispose();
      await nativeWindow.dispose();
      await expect(next.getByText("Second workspace", { exact: true })).toBeVisible();
      await expect(next.locator("iframe")).toHaveCount(0);
      if (output)
        await next.screenshot({
          path: join(output, "0737-native-retired.png"),
          animations: "disabled",
          scale: "css",
        });
      const retired = await observeViewer(app, documentURL);
      await next.evaluate((url) => {
        const frame = document.createElement("iframe");
        frame.sandbox.add("allow-scripts");
        frame.src = `${url}#member.${crypto.randomUUID()}`;
        document.body.append(frame);
      }, documentURL);
      await run.boundedProof();
      await expect.poll(retired).toEqual({ prevented: 1, allowed: 0, sent: 0, completed: [], failed: 0 });
      expect(next.frames().some((f) => f.url().split("#", 1)[0] === documentURL)).toBe(false);
      expect(run.oldFrameRequests()).toBe(0);
      expect(probe.unexpected()).toBe(0);
      expect(await run.externalCalls()).toBe(0);
      test.info().annotations.push({ type: "mini-app-control", description: "native-retired" });
    } finally {
      await run.close();
    }
  });
} else {
  test("the installed viewer uses one isolated member port and retires with its grant and package", async () => {
    test.setTimeout(240000);
    let previous: Page | undefined;
    let oldFrame: Frame | undefined;
    let oldOrigin: string | undefined;
    await packagedViewer(
      async ({ main, application, seed, viewer, open, observed, checks }) => {
        checks[0] = 7;
        await open("/mini-apps");
        const rail = main.getByRole("complementary", { name: "Workspace navigation" });
        await expect(rail.getByTestId("user-menu")).toBeVisible({ timeout: 15000 });
        await expect
          .poll(() =>
            rail.evaluate((node) => {
              const menu = node.querySelector('[data-testid="user-menu"]');
              return !!menu && menu.getBoundingClientRect().right <= node.getBoundingClientRect().right;
            }),
          )
          .toBe(true);
        checks[0] = 8;
        await activate(main.getByRole("button", { name: "Check viewer", exact: true }));
        const check = main.locator('iframe[title="Mini app viewer check"]');
        checks[0] = 9;
        await expect(check.contentFrame().getByText("Viewer ready", { exact: true })).toBeVisible({
          timeout: 10000,
        });
        checks[0] = 91;
        await checkOpaque(check);
        checks[0] = 92;
        expect(main.frames().filter((frame) => frame.url().startsWith(`${viewer}#desktop.`))).toHaveLength(1);
        checks[0] = 93;
        await activate(main.getByRole("button", { name: "Close viewer" }));
        await expect(check).toHaveCount(0);
        const appPath = `/mini-apps/${seed.scope.appId}`;
        const holder = main.locator('iframe[title^="Mini app · "]');
        const mounted = async (heading: string) => {
          await activate(main.getByRole("button", { name: "Open app", exact: true }));
          await expect(holder).toHaveAttribute("credentialless", "");
          await expect(
            holder.contentFrame().getByRole("heading", { name: heading, exact: true }),
          ).toBeVisible({ timeout: 10000 });
          await expect(
            holder.contentFrame().getByText("East warehouse", { exact: true }).first(),
          ).toBeVisible();
          await checkOpaque(holder);
          const child = main.frames().find((frame) => frame.url().startsWith(`${viewer}#desktop.`));
          if (!child || child.parentFrame() !== main.mainFrame()) throw new Error();
          return child;
        };
        checks[0] = 10;
        await open(appPath);
        const first = await mounted("Inspection visits");
        checks[0] = 11;
        const changed = await seed.changeVersion();
        expect(changed.generation).toBeGreaterThan(seed.scope.generation);
        expect(changed.appId === seed.scope.appId).toBe(true);
        await expect.poll(() => first.isDetached(), { timeout: 20000 }).toBe(true);
        await expect(holder).toHaveCount(0);
        checks[0] = 12;
        const second = await mounted("Updated inspection visits");
        expect(first.url() === second.url()).toBe(false);
        await seed.access(false);
        checks[0] = 13;
        await expect.poll(() => second.isDetached(), { timeout: 20000 }).toBe(true);
        await expect(holder).toHaveCount(0);
        await expect(main.getByRole("button", { name: "Open app", exact: true })).toHaveCount(0, {
          timeout: 15000,
        });
        checks[0] = 14;
        await seed.access(true);
        await open("/mini-apps");
        await expect(main.getByRole("button", { name: "Check viewer", exact: true })).toBeVisible();
        await open(appPath);
        const third = await mounted("Updated inspection visits");
        expect(second.url() === third.url()).toBe(false);
        const counts = await observed();
        expect(counts.viewer).toBeGreaterThanOrEqual(4);
        expect(counts.files).toBe(0);
        expect(application.windows()).toHaveLength(1);
        previous = main;
        oldFrame = third;
        oldOrigin = viewer;
        checks[0] = 15;
      },
      async ({ main, open, viewer, observed, checks }) => {
        // The proof entry has no tray. A fresh launch must select a different
        // partition, login and approved viewer. Development also checks a hot switch.
        checks[0] = 16;
        if (!previous?.isClosed() || !oldFrame || oldOrigin === viewer) throw new Error();
        await expect(oldFrame.evaluate(() => document.title)).rejects.toThrow();
        await expect(main.locator("iframe")).toHaveCount(0);
        await open("/mini-apps");
        await activate(main.getByRole("button", { name: "Check viewer", exact: true }));
        const holder = main.locator('iframe[title="Mini app viewer check"]');
        await expect(holder.contentFrame().getByText("Viewer ready", { exact: true })).toBeVisible({
          timeout: 10000,
        });
        await checkOpaque(holder);
        expect(main.frames().some((frame) => frame.url().startsWith(`${viewer}#desktop.`))).toBe(true);
        expect(main.frames().some((frame) => frame.url().startsWith(`${oldOrigin}#`))).toBe(false);
        expect((await observed()).viewer).toBe(1);
        checks[0] = 17;
      },
    );
  });
}
