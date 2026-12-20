import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WORK_SESSION_GRAINS as G, Id, MeResponse, ProjectList, WorkSessionDetail } from "@ocw/contracts";
import { type APIRequestContext, type ElectronApplication, expect, type Page } from "@playwright/test";
import { grantSessionAction } from "../../../e2e/support/work-zone-actions";
import { type EditorContext, editorFileUri, SessionEditor } from "../../local-runtime/src/session-editor";
import { SessionInventory } from "../../local-runtime/src/session-inventory";
import { installedPath } from "./support/workspace-application";

const name = "Design 文 #25.md";
const timeout = 20_000;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

/** Exercise loss between the real daemon decision steps with a separate synthetic
 * checkout. No login material or challenge is obtained from the installed app. */
async function localDecisions(home: string) {
  const root = join(home, "editor-checks");
  mkdirSync(root);
  writeFileSync(join(root, name), "Synthetic file\n", { flag: "wx" });
  const lease = { revision: { kind: "non_git" as const }, assertCurrent: async () => {} };
  const inventory = new SessionInventory(root, lease);
  const replacement = new SessionInventory(root, lease);
  let launches = 0;
  let registered = true;
  const identity = Symbol();
  const service = new SessionEditor(async (editor) =>
    registered
      ? {
          application: editor,
          scheme: editor,
          identity,
          current: () => registered,
          open: async () => {
            launches++;
            return true;
          },
        }
      : null,
  );
  try {
    const signal = new AbortController().signal;
    const result = await inventory.lookup({ kind: "search", prefix: "Design" }, signal, () => true);
    if (!result.ok || result.files.length !== 1 || result.files[0]?.path !== name) throw Error();
    const owner = {
      ownerUserId: randomUUID(),
      organizationId: randomUUID(),
      deviceId: randomUUID(),
      generation: 1,
    };
    const serverUrl = "https://example.invalid";
    const instanceId = randomUUID(),
      sessionId = randomUUID();
    let claims = 0;
    for (const mode of [
      "wrong-host",
      "expired",
      "account",
      "checkout",
      "revoke",
      "drop",
      "unregistered",
    ] as const) {
      const operation = {
        cmd: "sessionEditor" as const,
        kind: "editorOpen" as const,
        editor: "cursor" as const,
        workspaceHash: hash(serverUrl),
        ...owner,
        instanceId,
        sessionId,
        path: name,
        operationId: randomUUID(),
        challengeId: randomUUID(),
        viewerDigest: hash(randomUUID()),
        checkoutGeneration: inventory.generation,
        selectionExpiresAt: result.files[0].expiresAt,
        expiresAt: Date.now() + (mode === "expired" ? -1 : 10_000),
      };
      const connection = new AbortController();
      let current = true;
      const ctx: EditorContext = {
        root,
        inventory,
        serverUrl,
        instanceId,
        recovery: { ...owner },
        signal,
        connection: connection.signal,
        current: () => current,
        send(frame) {
          claims++;
          if (mode === "drop") {
            connection.abort();
            return true;
          }
          if (mode === "revoke") current = false;
          if (mode === "account") ctx.recovery.ownerUserId = randomUUID();
          if (mode === "checkout") ctx.inventory = replacement;
          if (mode === "unregistered") registered = false;
          service.receipt({ ...frame, type: "session.editor.receipt", accepted: true }, connection.signal);
          return true;
        },
      };
      if (mode === "wrong-host") ctx.recovery.deviceId = randomUUID();
      const before = claims;
      expect(await service.request(operation, ctx)).toEqual({ status: "unavailable" });
      const sent = mode === "expired" || mode === "wrong-host" ? 0 : 1;
      expect(claims - before).toBe(sent);
      if (mode === "account") {
        ctx.recovery = { ...owner };
        expect(await service.request(operation, ctx)).toEqual({ status: "unavailable" });
        expect(claims - before).toBe(1);
      }
      expect(launches).toBe(0);
    }
    expect(
      editorFileUri("cursor", "C:\\Team A\\文 #25.md", "win32") ===
        "cursor://file/C:/Team%20A/%E6%96%87%20%2325.md",
    ).toBe(true);
    return claims;
  } finally {
    inventory.retire();
    replacement.retire();
  }
}

type Layout = { repo: string; deviceId: string; home: string; apiUrl: string };
/** The existing alerts scenario opens the real chat, file and quick windows.
 * Observe those exact windows and keep its assertions and cleanup intact. */
async function secondaryWindows(app: ElectronApplication, run: () => Promise<void>) {
  const checks: Promise<boolean>[] = [];
  const see = (page: Page) => {
    checks.push(
      page
        .getByTestId("installed-session")
        .waitFor({ state: "visible", timeout })
        .then(() => page.evaluate(() => !("ocwDesktop" in window)))
        .catch(() => false),
    );
  };
  app.on("window", see);
  try {
    await run();
  } finally {
    app.off("window", see);
  }
  expect(await Promise.all(checks)).toEqual([true, true, true]);
}

export async function checkWorkZoneEditor(
  app: ElectronApplication,
  main: Page,
  owner: APIRequestContext,
  { repo, deviceId, home, apiUrl }: Layout,
  alerts: () => Promise<void>,
) {
  if (
    process.env.OCW_CHMU_EVIDENCE === "1" ||
    !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(apiUrl) ||
    readFileSync(join(home, "editor-smoke"), "utf8") !== "OCW_TEST_ONLY_SESSION_EDITOR_V1"
  )
    throw Error("An isolated editor fixture is required");
  await secondaryWindows(app, alerts);
  let step = 1;
  const rules: string[] = [];
  let session: string | undefined;
  const dispatches = join(home, "editor-dispatches");
  const received = () => (existsSync(dispatches) ? readFileSync(dispatches, "utf8").trim().split("\n") : []);
  const expected: string[] = [];
  const matches = () =>
    received().length === expected.length && expected.every((target, index) => received()[index] === target);
  try {
    const refusedClaims = await localDecisions(home);
    step = 2;
    const me = MeResponse.parse(await (await owner.get("/api/v1/me")).json());
    for (const permission of [G.FILES_VIEW, G.DIFF_VIEW])
      rules.push(await grantSessionAction(owner, me.user.id, permission));
    const list = ProjectList.parse(await (await owner.get("/api/v1/projects")).json());
    const project = list.projects.find(
      (p) => p.deviceId === deviceId && p.name === "demo-repo" && p.available,
    );
    if (!project) throw Error();
    const response = await owner.post("/api/v1/work-sessions", {
      data: { projectId: project.id, runtime: "claude-code", permissionMode: "plan", title: "Editor check" },
    });
    expect(response.status()).toBe(200);
    const id = Id.parse((await response.json()).id);
    session = `/api/v1/work-sessions/${id}`;
    step = 3;
    await expect
      .poll(
        async () => {
          const details = WorkSessionDetail.parse(
            await (await owner.get(`/api/v1/work-sessions/${id}`)).json(),
          );
          return (
            details.session.status === "idle" &&
            details.session.deviceId === deviceId &&
            details.fileAccess?.sessionFiles === true &&
            details.viewerCan?.includes(G.DIFF_VIEW) === true
          );
        },
        { timeout },
      )
      .toBe(true);
    const filename = join(repo, name);
    writeFileSync(filename, "Synthetic edit\n", { flag: "wx" });
    await main.bringToFront();
    // A previous auxiliary window can still own the native keyboard even
    // after Playwright has brought the primary document to the front.
    const primary = await app.browserWindow(main);
    await app.evaluate(({ app }) => app.focus());
    await primary.evaluate((win) => {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
      win.webContents.focus();
    });
    await expect
      .poll(() => primary.evaluate((win) => win.isFocused() && win.webContents.isFocused()), { timeout })
      .toBe(true);
    await installedPath(main, `/work-zone/${id}`);
    const panel = main.getByTestId("session-panel");
    // The alert probe just opened another session. History can change before
    // React commits the new view, so do not operate on its predecessor.
    await expect(main.getByTestId("session-title")).toHaveText("Editor check", { timeout });
    await expect(main.getByTestId("session-view")).toHaveAttribute("data-status", "idle", { timeout });
    if (!(await panel.count()))
      await main
        .getByTestId("session-header")
        .getByTestId(/^(?:tab|open)-queue$/u)
        .press("Enter", { timeout });
    step = 4;
    await expect(panel).toBeVisible({ timeout });
    const filesTab = panel.getByRole("tab", { name: "Files" });
    await expect(filesTab).toBeVisible({ timeout });
    await filesTab.press("Enter", { timeout });
    await expect(panel).toHaveAttribute("data-panel", "files", { timeout });
    const files = main.getByTestId("files-panel");
    await files.getByRole("searchbox").fill("Design");
    await files.getByRole("button", { name, exact: true }).press("Enter", { timeout });
    const trigger = panel.getByRole("button", { name: "Open in editor", exact: true });
    const choose = async (editor: "cursor" | "vscode") => {
      await expect(trigger).toBeVisible({ timeout });
      await expect(trigger).toHaveAttribute("aria-busy", "false", { timeout });
      await trigger.press("Enter");
      const button = main.locator(`button[data-ocw-session-editor="${editor}"]`);
      await expect(button).toBeVisible();
      await expect(button).toHaveText(editor === "cursor" ? "Cursor" : "VS Code");
      return button;
    };
    const verify = async (editor: "cursor" | "vscode") => {
      expected.push(hash(editorFileUri(editor, filename)));
      await expect.poll(matches, { timeout }).toBe(true);
      await expect(trigger).toHaveAttribute("aria-busy", "false", { timeout });
      await expect(trigger).toBeFocused();
      const safe = await panel.evaluate(
        (element) =>
          !/(?:file:|vscode:|cursor:|\/Users\/|\/private\/|\/tmp\/|[A-Z]:\\)/u.test(
            element.textContent ?? "",
          ),
      );
      expect(safe && matches()).toBe(true);
    };
    const vscode = await choose("vscode");
    await main.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
    expect(matches()).toBe(true);
    await expect(vscode).toHaveCount(0);
    await choose("vscode");
    await vscode.press("Enter");
    await verify("vscode");
    step = 5;
    await panel.getByRole("tab", { name: /^Changes/ }).click();
    const changes = main.getByTestId("changes-panel");
    const row = changes.getByTestId("changed-file").filter({ hasText: name });
    await row.locator("a,button").first().click({ timeout });
    const cursor = await choose("cursor");
    await cursor.click();
    await verify("cursor");
    step = 6;
    // Retire the synthetic registration after eligibility but before activation.
    await choose("vscode");
    writeFileSync(join(home, "editor-unavailable"), "1", { flag: "wx", mode: 0o600 });
    await vscode.click();
    await expect(changes.getByText("Editor unavailable.", { exact: false })).toBeVisible({ timeout });
    await expect(trigger).toHaveCount(0, { timeout });
    expect(matches()).toBe(true);
    console.log(
      JSON.stringify({
        editorDispatches: expected.length,
        editorLateClaims: refusedClaims,
        editorSecondary: 3,
      }),
    );
  } catch (error) {
    const lines =
      error instanceof Error
        ? Array.from((error.stack ?? "").matchAll(/work-zone-editor\.ts:(\d+):/g), (hit) => hit[1]).slice(
            0,
            3,
          )
        : [];
    // Report bounded UI counters only. Never surface Playwright's trace,
    // DOM text, file identities, paths or application data in diagnostics.
    const counts = await main
      .evaluate(() => {
        const count = (selector: string) => Math.min(99, document.querySelectorAll(selector).length);
        return [
          Number(document.querySelector('[data-testid="session-title"]')?.textContent === "Editor check"),
          count('[data-testid="session-panel"]'),
          count('[data-testid="session-panel"] [role="tab"]'),
          count('[data-testid="session-panel"] [data-testid$="tab-files"]'),
          count('[data-testid="session-panel"] [data-testid$="tab-changes"]'),
          count('[data-testid="files-panel"]'),
          count('[data-testid="files-panel"] button'),
          count('[data-testid="changed-file"]'),
          Number(typeof window.ocwDesktop?.sessionEditor === "function"),
          count("button[data-ocw-session-editor]"),
          Number(document.hasFocus()),
        ];
      })
      .catch(() => []);
    throw Error(
      `Desktop editor check ${step} failed (${lines.join("/")}, ${counts.join(",")}, ${received().length})`,
    );
  } finally {
    if (session) expect((await owner.post(`${session}/archive`, { data: {} })).status()).toBe(200);
    for (const rule of rules)
      expect((await owner.delete(`/api/v1/permission-rules/${rule}`)).ok()).toBe(true);
  }
}
