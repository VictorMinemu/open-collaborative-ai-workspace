import { createHash } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import { checkOpaque, packagedViewer } from "./support/mini-app";
import {
  expectWindowFocus,
  packageMode,
  packageResources,
  runtimeCommand,
} from "./support/workspace-application";

const deadline = { timeout: 20000 };
type Main = Window & {
  ocwDesktop: {
    openChatWindow(id: string): Promise<{ ok: boolean; focused: boolean }>;
    openFileWindow(ref: {
      agentId: string;
      root: "saved";
      ref: string;
    }): Promise<{ ok: boolean; focused: boolean }>;
  };
};

async function role(page: Page, expected: "main" | "quick" | "chat" | "file") {
  await expect(page.getByTestId("installed-session")).toBeVisible(deadline);
  await packageResources(page);
  expect(
    await page.evaluate((expected) => {
      return (
        document.cookie === "" &&
        "ocwWorkspace" in window &&
        "ocwDesktop" in window === (expected === "main") &&
        "ocwQuick" in window === (expected === "quick") &&
        !("ocwOnboarding" in window) &&
        !("require" in window) &&
        !("process" in window)
      );
    }, expected),
  ).toBe(true);
  if (expected !== "main") await expect(page.getByTestId("user-menu")).toHaveCount(0);
}

test("four ordinary windows stay local, keep their own roles and retire together", async () => {
  test.setTimeout(240000);
  expect(packageMode()).toBe("ordinary");
  await packagedViewer(async ({ main, application, seed, open, checks, server }) => {
    checks[0] = 7;
    await role(main, "main");
    const chat = () =>
      main.evaluate((id) => (window as unknown as Main).ocwDesktop.openChatWindow(id), seed.dmId);
    const file = () =>
      main.evaluate(
        ({ agentId, id }) =>
          (window as unknown as Main).ocwDesktop.openFileWindow({ agentId, root: "saved", ref: id }),
        { agentId: seed.agentId, id: seed.htmlId },
      );
    const launch = async (action: typeof chat) => {
      const [page, result] = await Promise.all([application.waitForEvent("window"), action()]);
      expect(result).toEqual({ ok: true, focused: false });
      return page;
    };
    checks[0] = 8;
    const conversation = await launch(chat);
    await role(conversation, "chat");
    await expect(conversation.getByTestId("agent-window")).toBeVisible(deadline);
    expect(await chat()).toEqual({ ok: true, focused: true });
    checks[0] = 9;
    const saved = await launch(file);
    await role(saved, "file");
    await expect(saved.getByTestId("file-window")).toBeVisible(deadline);
    expect(await file()).toEqual({ ok: true, focused: true });
    const preview = saved.getByTestId("html-preview");
    await expect(
      preview.contentFrame().getByRole("heading", { name: "Quarter review", exact: true }),
    ).toBeVisible(deadline);
    await checkOpaque(preview);
    await expect(saved).toHaveTitle(/^Review\.html — .+ files$/u, deadline);
    checks[0] = 10;
    const popup = application.waitForEvent("window");
    expect(await runtimeCommand(application, "Quick chat", true)).toBe(true);
    const quick = await popup;
    await role(quick, "quick");
    await expect(quick.getByTestId("quick-chat")).toBeVisible(deadline);
    expect(
      await application.evaluate(({ BrowserWindow, session }) => {
        const all = BrowserWindow.getAllWindows().map((win) => win.webContents);
        return (
          all.length === 4 &&
          new Set(all.map((item) => item.session)).size === 4 &&
          all.every(
            (item) =>
              item.getURL() === "ocw-app://workspace/login" &&
              !item.session.isPersistent() &&
              item.session !== session.defaultSession,
          )
        );
      }),
    ).toBe(true);
    checks[0] = 11;
    const primary = await application.browserWindow(main);
    const reused = async () => {
      const id = `ocw-workspace-${createHash("sha256").update(server).digest("hex")}`;
      await expectWindowFocus(application, checks, async () => {
        const current = application.windows();
        const retained = [main, conversation, saved, quick].reduce(
          (mask, page, i) => mask | (current.includes(page) ? 1 << i : 0),
          0,
        );
        checks.splice(16, 10, 9, 9, 9, current.length, retained, 9, 9, 9, 9, 9);
        const snapshot = await application.evaluate(({ BrowserWindow, session }, id) => {
          const wins = BrowserWindow.getAllWindows();
          const selected = session.fromPartition(id, { cache: false });
          const first = wins.find((w) => w.webContents.session === selected);
          return [
            wins.length,
            Number(!!first && BrowserWindow.getFocusedWindow() === first),
            Number(wins.some((win) => win.isAlwaysOnTop() && win.isVisible())),
            Number(!!BrowserWindow.getFocusedWindow()),
            Number(!!first && first.isVisible()),
          ];
        }, id);
        checks.splice(21, 5, ...snapshot);
        const view = await primary.evaluate((w) =>
          !w || w.isDestroyed() ? [0, 0, 0] : [1, Number(w.isVisible()), Number(w.isFocused())],
        );
        checks.splice(16, 3, ...view);
        return view[0] === 1 && view[1] === 1 && view[2] === 1 && snapshot[0] === 4 && snapshot[1] === 1;
      });
      const pages = application.windows();
      expect(
        pages.length === 4 && [main, conversation, saved, quick].every((page) => pages.includes(page)),
      ).toBe(true);
    };
    checks[0] = 110;
    expect(await runtimeCommand(application, "Open workspace", true)).toBe(true);
    checks[0] = 111;
    await reused();
    checks[0] = 112;
    await application.evaluate(({ app }) => {
      app.emit("activate", {}, true);
    });
    await reused();
    checks[0] = 113;
    await application.evaluate(({ app }) => {
      app.emit("second-instance", {}, [], "", {});
    });
    await reused();
    // Exercise the same Files page and preview controls as the dedicated viewer check.
    checks[0] = 114;
    const path = `/agent/${seed.agentId}/files/saved`;
    await open(path);
    await expect(main.getByTestId("agent-page")).toHaveAttribute("data-page", "files", deadline);
    await expect(main.getByRole("heading", { level: 1, name: "Files" })).toBeVisible(deadline);
    checks[0] = 115;
    await open(`${path}/${seed.htmlId}`);
    checks[0] = 116;
    const other = main.getByTestId("html-preview");
    await expect(other).toBeVisible(deadline);
    checks[0] = 117;
    await expect(
      other.contentFrame().getByRole("heading", { name: "Quarter review", exact: true }),
    ).toBeVisible(deadline);
    checks[0] = 118;
    await checkOpaque(other);
    checks[0] = 12;
    await seed.withdrawHtml();
    for (const page of [main, saved]) {
      checks[0] = page === main ? 120 : 121;
      await expect(page.getByTestId("files-unavailable")).toBeVisible(deadline);
      await expect(page.getByTestId("html-preview")).toHaveCount(0);
    }
    await expect(saved).toHaveTitle("File", deadline);
    checks[0] = 13;
    await main.getByTestId("user-menu").filter({ visible: true }).first().click();
    await main.getByTestId("sign-out").click();
    await expect(main.getByTestId("login-form")).toBeVisible(deadline);
    await expect.poll(() => [saved, quick, conversation].every((page) => page.isClosed())).toBe(true);
    expect(await runtimeCommand(application, "Quick chat")).toBe(false);
    checks[0] = 14;
  });
});
