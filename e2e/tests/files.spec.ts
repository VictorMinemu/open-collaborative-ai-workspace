import { randomUUID } from "node:crypto";
import {
  type APIRequestContext,
  type BrowserContext,
  expect,
  type Locator,
  type Page,
  type Route,
  test,
} from "@playwright/test";
import type { SavedFile } from "../../packages/contracts/src/files";
import { MODULE_CATALOG } from "../../packages/contracts/src/module-access.ts";
import { apiAs, BASE_URL, ensureMember, expectChannelLanding, openAs, SAM } from "../support/actors";
import { filesUrl, seedChatAttachment, seedSandboxFiles, seedSavedFile } from "../support/agent-files";
import {
  type AgentRef,
  freshNamedAgent,
  newChat,
  reviewScreen,
  samApi,
  updateChat,
} from "../support/agent-section";
import { expectAgentShortcuts } from "../support/agent-shortcuts";
import { ANA } from "../support/approvals-notices";
import { freshPersonalBot } from "../support/bot-tools";
import { memoryScopes, putMemoryFile } from "../support/memory";
import { twelvePagePdf } from "../support/pdf-fixtures";
import { enableBotSandbox, enableSandboxOrg, resume } from "../support/sandbox";
import { ADMIN } from "./env";

/**
 * Files end to end (07.25, AGS3-01, AGS3-07; D-01, D-02, D-04, D-40). The web tracer of the phase: Sam opens his agent's
 * fixed Files entry, walks the Memory root to a Markdown file of his private scope with Nova and it opens rendered
 * at a stable URL, with Edit and the Ask composer; a reload opens the same file, and a ref that names nothing shows the
 * one "This file isn't available" state. On the phone project the same journey drills down one level per screen with
 * back links that name their parent (never the browser history). Plan 35 extends this file with the other roots.
 */

test.describe.configure({ mode: "serial" });

const PLAN =
  "# Q3 plan\n\nThree goals for the quarter: ship Files, keep the queue short, hire one more person.\n";

const isMobile = (project: string) => project === "mobile";

/** Sam's private memory scope with `agent` (the ensure route creates it on first use), and its id. */
async function personalScopeWith(sam: APIRequestContext, agent: AgentRef): Promise<string> {
  const scopes = (await memoryScopes(sam)) as Array<{ id: string; kind: string; agentId?: string | null }>;
  const found = scopes.find((s) => s.kind === "personal" && s.agentId === agent.id);
  if (found) return found.id;
  const res = await sam.post("/api/v1/memory/scopes", { data: { kind: "personal", agentId: agent.id } });
  expect(res.ok(), `ensure the personal scope with ${agent.name}: ${res.status()}`).toBe(true);
  return ((await res.json()) as { id: string }).id;
}

/** Sam's only personal agent recreated as Nova, with `notes/plan.md` in Sam's private scope with Nova. */
async function novaWithPlan(): Promise<{ nova: AgentRef; scopeId: string }> {
  const { sam, samId } = await samApi();
  try {
    const nova = await freshNamedAgent(sam, samId, "Nova", "rose");
    const scopeId = await personalScopeWith(sam, nova);
    await putMemoryFile(sam, scopeId, "notes/plan.md", PLAN);
    return { nova, scopeId };
  } finally {
    await sam.dispose();
  }
}

/** One row of the desktop tree by root, kind and ref (`data-ref`). */
function treeNode(page: Page, root: string, kind: string, ref: string): Locator {
  return page.locator(
    `[data-testid="files-tree-row"][data-root="${root}"][data-kind="${kind}"][data-ref="${ref}"]`,
  );
}

/** One row of the current phone level by root, kind and ref. */
function levelRow(page: Page, root: string, kind: string, ref: string): Locator {
  return page.locator(
    `[data-testid="files-level-row"][data-root="${root}"][data-kind="${kind}"][data-ref="${ref}"]`,
  );
}

/** Expands a collapsed tree row (a row already open stays open). */
async function expand(row: Locator): Promise<void> {
  await expect(row).toBeVisible();
  if ((await row.getAttribute("aria-expanded")) !== "true") await row.click();
  await expect(row).toHaveAttribute("aria-expanded", "true");
}

/** The open file, rendered: Markdown with its heading, Edit offered, the Ask composer asking in a new chat. */
async function expectPlanOpen(page: Page): Promise<void> {
  const viewer = page.getByTestId("file-viewer");
  await expect(viewer).toBeVisible({ timeout: 15_000 });
  await expect(viewer).toHaveAttribute("data-type", "markdown");
  await expect(viewer).toHaveAttribute("data-root", "memory");
  await expect(viewer.getByTestId("markdown-body").getByRole("heading", { name: "Q3 plan" })).toBeVisible();
  await expect(viewer.getByTestId("file-mode-edit")).toBeVisible();
  await expect(page.getByTestId("ask-target")).toHaveText("Asks in: a new chat with Nova");
}

test("Sam opens Files from Nova's fixed entries, expands Memory and a Markdown file opens rendered with Edit and the Ask composer", async ({
  browser,
}, info) => {
  test.setTimeout(150_000);
  const mobile = isMobile(info.project.name);
  const { nova, scopeId } = await novaWithPlan();
  const fileUrl = `${BASE_URL}${filesUrl(nova.id, "memory", `${scopeId}/notes/plan.md`)}`;

  const { context, page } = await openAs(browser, SAM, info.project.name);
  try {
    // ---- The Files shortcut opens Nova's Files page
    await page.goto(`${BASE_URL}/agent/${nova.id}`);
    // A wide screen opens the agent's newest chat first (07.23); the entry is pressed once that has happened.
    if (!mobile) await expect(page).toHaveURL(new RegExp(`/agent/${nova.id}/c/`), { timeout: 15_000 });
    await expectAgentShortcuts(page, nova.id);
    const entry = page.getByTestId("agent-entry-files");
    await expect(entry).toHaveAccessibleName("Docs");
    await entry.click();
    await expect(page).toHaveURL(`${BASE_URL}/agent/${nova.id}/files`);
    const agentPage = page.getByTestId("agent-page");
    await expect(agentPage).toHaveAttribute("data-page", "files");
    await expect(agentPage.getByRole("heading", { level: 1 })).toHaveText("Docs");

    if (!mobile) {
      // ---- Desktop: the tree, Memory → You & Nova → notes → plan.md
      await expect(page.getByTestId("agent-entry-files")).toHaveAttribute("aria-current", "page");
      await expect(page.getByTestId("files-empty")).toContainText("Pick a file to open it");
      await expand(treeNode(page, "memory", "root", ""));
      await expand(treeNode(page, "memory", "scope", `${scopeId}/`));
      await expand(treeNode(page, "memory", "folder", `${scopeId}/notes/`));
      await treeNode(page, "memory", "file", `${scopeId}/notes/plan.md`).click();
    } else {
      // ---- Phone: one level per screen, Files → Memory → You & Nova → notes → plan.md
      await expect(page.getByTestId("files-level")).toHaveAttribute("data-level", "home");
      await expect(levelRow(page, "memory", "root", "")).toBeVisible();
      await expect(levelRow(page, "uploads", "root", "")).toBeVisible();
      await levelRow(page, "memory", "root", "").click();
      await expect(page).toHaveURL(`${BASE_URL}${filesUrl(nova.id, "memory")}`);
      await levelRow(page, "memory", "scope", `${scopeId}/`).click();
      await expect(page).toHaveURL(`${BASE_URL}${filesUrl(nova.id, "memory", scopeId)}`);
      await levelRow(page, "memory", "folder", `${scopeId}/notes/`).click();
      await expect(page).toHaveURL(`${BASE_URL}${filesUrl(nova.id, "memory", `${scopeId}/notes`)}`);
      await levelRow(page, "memory", "file", `${scopeId}/notes/plan.md`).click();
    }

    // ---- The file has its own URL and opens rendered
    await expect(page).toHaveURL(fileUrl);
    await expectPlanOpen(page);
    if (!mobile) {
      await expect(page.getByTestId("agent-entry-files")).toHaveAttribute("aria-current", "page");
      await expect(treeNode(page, "memory", "file", `${scopeId}/notes/plan.md`)).toHaveAttribute(
        "aria-current",
        "page",
      );
    }

    // ---- A reload opens the same file (stable URL)
    await page.reload();
    await expect(page).toHaveURL(fileUrl);
    await expectPlanOpen(page);

    if (mobile) {
      // ---- Every back link names its parent level and goes there, never through the history
      const back = (name: string) => page.getByRole("link", { name, exact: true });
      await back("Back to notes").click();
      await expect(page).toHaveURL(`${BASE_URL}${filesUrl(nova.id, "memory", `${scopeId}/notes`)}`);
      await back("Back to You & Nova").click();
      await expect(page).toHaveURL(`${BASE_URL}${filesUrl(nova.id, "memory", scopeId)}`);
      await back("Back to Memory").click();
      await expect(page).toHaveURL(`${BASE_URL}${filesUrl(nova.id, "memory")}`);
      await back("Back to Docs").click();
      await expect(page).toHaveURL(`${BASE_URL}${filesUrl(nova.id)}`);
      await back("All chats").click();
      await expect(page).toHaveURL(`${BASE_URL}/agent/${nova.id}`);
    }

    // ---- A ref that names nothing: one "isn't available" state, and Back to Docs
    await page.goto(`${BASE_URL}${filesUrl(nova.id, "saved", randomUUID())}`);
    const unavailable = page.getByTestId("files-unavailable");
    await expect(unavailable).toBeVisible({ timeout: 15_000 });
    await expect(unavailable).toContainText("This file isn't available");
    await expect(unavailable).toContainText("It may have been deleted or moved, or you can't open it.");
    await unavailable.getByRole("link", { name: "Back to Docs" }).click();
    await expect(page).toHaveURL(`${BASE_URL}/agent/${nova.id}/files`);
  } finally {
    await context.close();
  }
});

// ================================================================ plan 35: every root, its rules, and the review screens

/**
 * Plan 35 (D-01…D-04, D-23, D-24, D-31, D-40, D-45; AGS3-01, AGS3-07, AGS3-08): the Files page end to end against the
 * real API and the fake sandboxd. Every test seeds its own world through the API (Nova recreated; Sam's Saved files
 * cleared and seeded again; Nova's sandbox seeded running), then proves one area and takes its review screens with
 * `reviewScreen` (axe, names, reflow and touch targets in light and dark; the PNGs only with OCW_E2E_SCREENSHOT_DIR).
 */

const SANDBOX_PLAN = "# Q3 plan draft\n\nRevenue targets per month, to check with finance.\n";
const SALES = "month,revenue\njul,1200\naug,1450\nsep,1610\n";
const PLAN_NOTES = "Plan notes: ask finance for the September close.\n";
const KICKOFF = "Kickoff notes\n- agree the scope\n- name an owner\n";
const LAUNCH_PLAN = "Launch plan\n1. Private beta\n2. General availability\n";
const CONTRACT = "contract-v2.pdf";
const CONTRACT_CHAT = "Supplier contract";
const SAM_NAMES = ["contract-v2.pdf", "kickoff-notes.txt", "launch-plan.txt", "nda-acme.pdf"];

let admin: APIRequestContext;
const openContexts: BrowserContext[] = [];

test.beforeAll(async () => {
  admin = await apiAs(ADMIN);
  await enableSandboxOrg(admin);
  // A kill switch left on by another spec would hide the running sandbox.
  await resume(admin);
});

test.afterEach(async () => {
  for (const c of openContexts.splice(0)) await c.close();
});

test.afterAll(async () => {
  await admin?.dispose();
});

async function signIn(
  browser: Parameters<typeof openAs>[0],
  project: string,
  who: { email: string; password: string } = SAM,
) {
  const s = await openAs(browser, who, project);
  openContexts.push(s.context);
  return s;
}

/** Deletes every Saved file of the signed-in user (names are unique per folder, so each test starts clean). */
async function clearSaved(api: APIRequestContext): Promise<void> {
  const res = await api.get("/api/v1/me/saved-files");
  expect(res.ok(), `GET /me/saved-files: ${res.status()}`).toBe(true);
  const { items } = (await res.json()) as { items: Array<{ id: string }> };
  for (const f of items) {
    const del = await api.delete(`/api/v1/me/saved-files/${f.id}`);
    expect(del.ok(), `delete saved ${f.id}: ${del.status()}`).toBe(true);
  }
}

interface World {
  sam: APIRequestContext;
  samId: string;
  nova: AgentRef;
  scopeId: string;
  chatId: string;
  kickoff: { attachmentId: string; messageId: string };
  contract: { attachmentId: string; messageId: string };
  plan: SavedFile;
  nda: SavedFile;
}

/**
 * Nova recreated with every root filled: `notes/plan.md` in Sam's private scope with Nova; a running sandbox holding
 * `reports/q3-plan.md`, `reports/sales.csv` and `data/plan-notes.txt`; In chats with `kickoff-notes.txt` in the DM and the
 * newer `contract-v2.pdf` (12 pages) in a second agent chat titled "Supplier contract"; Saved with `launch-plan.txt` at the
 * top and `contracts/nda-acme.pdf`.
 */
async function seedWorld(): Promise<World> {
  const { sam, samId } = await samApi();
  await clearSaved(sam);
  const nova = await freshNamedAgent(sam, samId, "Nova", "rose");
  const scopeId = await personalScopeWith(sam, nova);
  await putMemoryFile(sam, scopeId, "notes/plan.md", PLAN);
  await enableBotSandbox(sam, nova.id, { sandbox: true });
  await seedSandboxFiles(nova.id, [
    { path: "reports/q3-plan.md", bytes: SANDBOX_PLAN },
    { path: "reports/sales.csv", bytes: SALES },
    { path: "data/plan-notes.txt", bytes: PLAN_NOTES },
  ]);
  const kickoff = await seedChatAttachment(sam, nova.dmId, {
    name: "kickoff-notes.txt",
    bytes: Buffer.from(KICKOFF, "utf8"),
    contentType: "text/plain",
  });
  const chatId = await newChat(sam, nova.id, "Can you read the supplier contract?");
  await updateChat(sam, chatId, { title: CONTRACT_CHAT });
  const contract = await seedChatAttachment(sam, chatId, {
    name: CONTRACT,
    bytes: twelvePagePdf(),
    contentType: "application/pdf",
  });
  const plan = await seedSavedFile(admin, SAM, {
    name: "launch-plan.txt",
    bytes: Buffer.from(LAUNCH_PLAN, "utf8"),
    contentType: "text/plain",
  });
  const nda = await seedSavedFile(admin, SAM, {
    name: "nda-acme.pdf",
    folder: "contracts/",
    bytes: twelvePagePdf(),
    contentType: "application/pdf",
  });
  return { sam, samId, nova, scopeId, chatId, kickoff, contract, plan, nda };
}

/** The visible rows of either layout (desktop tree, phone level) for one root. */
const anyRow = (page: Page, root: string) =>
  page.locator(
    `[data-testid="files-tree-row"][data-root="${root}"], [data-testid="files-level-row"][data-root="${root}"]`,
  );

/** Expands a collapsed tree row by keyboard (→), which never opens a root's panel the way a click on a group does. */
async function expandByKey(page: Page, row: Locator): Promise<void> {
  await expect(row).toBeVisible({ timeout: 15_000 });
  if ((await row.getAttribute("aria-expanded")) === "true") return;
  await row.focus();
  await page.keyboard.press("ArrowRight");
  await expect(row).toHaveAttribute("aria-expanded", "true");
}

/** The open file's menu (the viewer's ⋯). */
async function viewerMenu(page: Page, scope: Locator = page.getByTestId("file-viewer")): Promise<Locator> {
  await scope.getByTestId("file-viewer-menu").first().click();
  const menu = page.getByTestId("file-action-menu").filter({ visible: true }).first();
  await expect(menu).toBeVisible();
  return menu;
}

/** Waits for the Files page of `agentId` to show its roots (the tree from 768, level 0 below). */
async function filesReady(page: Page, mobile: boolean): Promise<void> {
  await expect(page.getByTestId("agent-page")).toHaveAttribute("data-page", "files", { timeout: 15_000 });
  if (mobile) await expect(page.getByTestId("files-level")).toBeVisible();
  else await expect(page.getByTestId("files-tree")).toBeVisible();
}

/** Waits for a PDF to finish loading (its page count shown, the zoom menu usable), so a screen is taken settled. */
async function pdfSettled(scope: Locator): Promise<void> {
  await expect(scope.getByTestId("pdf-viewer")).toBeVisible({ timeout: 20_000 });
  await expect(scope.getByTestId("pdf-toolbar")).toContainText("of 12", { timeout: 20_000 });
  await expect(scope.getByTestId("pdf-zoom")).toBeEnabled();
}

/** The module-access deny rules that switch the Sandbox module off for one person (ADR-0024); their ids. */
async function sandboxModuleOff(userId: string): Promise<string[]> {
  const ids: string[] = [];
  for (const permission of MODULE_CATALOG.sandbox.patterns) {
    const res = await admin.post("/api/v1/permission-rules", {
      data: { scopeUnitId: null, subjectKind: "user", subjectId: userId, permission, effect: "deny" },
    });
    expect(res.ok(), `deny ${permission}: ${res.status()}`).toBe(true);
    ids.push(((await res.json()) as { id: string }).id);
  }
  return ids;
}

test.describe("roots and their rules", () => {
  test("Sam sees file and card roots, loses Sandbox with its module off, and keeps agent files private from Ana", async ({
    browser,
  }, info) => {
    test.setTimeout(240_000);
    const mobile = isMobile(info.project.name);
    const w = await seedWorld();
    let rules: string[] = [];
    try {
      const { page } = await signIn(browser, info.project.name);

      // ---- The fixed entries (phone: the agent's list; desktop: the list beside the Files page)
      if (mobile) {
        await page.goto(`${BASE_URL}/agent/${w.nova.id}`);
        await expect(page.getByTestId("agent-entry-files")).toBeVisible({ timeout: 15_000 });
        await reviewScreen(page, "0725-fixed-entries");
        await page.getByTestId("agent-entry-files").click();
      } else {
        await page.goto(`${BASE_URL}${filesUrl(w.nova.id)}`);
      }
      await filesReady(page, mobile);
      if (!mobile) {
        await expect(page.getByTestId("agent-entry-files")).toHaveAttribute("aria-current", "page");
        await reviewScreen(page, "0725-fixed-entries");
      }

      const recents = page.getByTestId("docs-recent");
      await expect(recents.getByRole("button", { name: /launch-plan\.txt/ })).toBeVisible();
      await expect(recents.getByRole("button", { name: /contract-v2\.pdf/ })).toBeVisible();

      // File roots and the three read-only card roots share one ordered navigation list.
      const roots = page.locator(
        mobile
          ? '[data-testid="files-level-row"][data-kind="root"]'
          : '[data-testid="files-tree-row"][data-kind="root"]',
      );
      await expect(roots).toHaveCount(6, { timeout: 15_000 });
      expect(await roots.evaluateAll((els) => els.map((e) => e.getAttribute("data-root")))).toEqual([
        "uploads",
        "sandbox",
        "memory",
        "automation",
        "connector",
        "skill-card",
      ]);
      if (!mobile) await expect(treeNode(page, "sandbox", "root", "")).toHaveAccessibleName("Sandbox");

      // ---- 0725-files: 1440 the Markdown file open beside the tree; 390 level 0
      if (mobile) {
        await expect(levelRow(page, "sandbox", "root", "")).toContainText("Files");
        await reviewScreen(page, "0725-files");
      } else {
        await page.goto(`${BASE_URL}${filesUrl(w.nova.id, "memory", `${w.scopeId}/notes/plan.md`)}`);
        await expectPlanOpen(page);
        await expect(treeNode(page, "memory", "file", `${w.scopeId}/notes/plan.md`)).toHaveAttribute(
          "aria-current",
          "page",
        );
        await expect(treeNode(page, "uploads", "root", "")).toBeVisible();
        await reviewScreen(page, "0725-files");
      }

      // ---- The Sandbox module off for Sam: the API refuses the status (404) and the root is gone, with no hint
      rules = await sandboxModuleOff(w.samId);
      const refused = page.waitForResponse(
        (r) => new URL(r.url()).pathname === `/api/v1/agents/${w.nova.id}/sandbox`,
      );
      await page.goto(`${BASE_URL}${filesUrl(w.nova.id)}`);
      expect((await refused).status()).toBe(404);
      await filesReady(page, mobile);
      await expect(anyRow(page, "uploads").first()).toBeVisible();
      await expect(page.locator('[data-testid="files-tree-row"][data-root="sandbox"]')).toHaveCount(0);
      await expect(page.locator('[data-testid="files-level-row"][data-root="sandbox"]')).toHaveCount(0);
      await expect(page.getByTestId(mobile ? "files-level" : "files-tree")).not.toContainText("Sandbox");
      for (const id of rules.splice(0)) await admin.delete(`/api/v1/permission-rules/${id}`);
      // ---- …and back on: the root returns
      await page.reload();
      await expect(anyRow(page, "sandbox").first()).toBeVisible({ timeout: 15_000 });

      // ---- Ana (another member) opening Sam's Files URL: the agent is not hers
      const anaId = await ensureMember(admin, ANA, "standard");
      const ana = await apiAs(ANA);
      try {
        await clearSaved(ana);
        const iris = await freshPersonalBot(ANA, anaId);
        const named = await ana.patch(`/api/v1/agents/${iris.id}`, {
          data: { name: "Iris", color: "emerald" },
        });
        expect(named.ok(), `name Iris: ${named.status()}`).toBe(true);
        // The API answers Ana none of Sam's files: no Saved id of his, and Nova's uploads are "not found".
        const saved = (await (await ana.get("/api/v1/me/saved-files")).json()) as {
          items: Array<{ id: string }>;
        };
        expect(saved.items.map((f) => f.id)).not.toContain(w.plan.id);
        expect(saved.items.map((f) => f.id)).not.toContain(w.nda.id);
        expect((await ana.get(`/api/v1/agents/${w.nova.id}/files/uploads`)).status()).toBe(404);

        const { page: anaPage } = await signIn(browser, info.project.name, ANA);
        await anaPage.goto(`${BASE_URL}${filesUrl(w.nova.id)}`);
        const unavailable = anaPage.getByTestId("agent-unavailable");
        await expect(unavailable).toBeVisible({ timeout: 15_000 });
        await expect(unavailable).toContainText("This agent isn't available");
        for (const name of SAM_NAMES) await expect(anaPage.locator("body")).not.toContainText(name);

        // ---- Ana's own Files: empty In chats and Saved, and none of Sam's names anywhere
        if (mobile) {
          await anaPage.goto(`${BASE_URL}${filesUrl(iris.id, "uploads")}`);
          await expect(anaPage.getByTestId("files-level")).toContainText(
            "No files in your chats with Iris yet.",
            {
              timeout: 15_000,
            },
          );
          for (const name of SAM_NAMES)
            await expect(anaPage.getByTestId("files-level")).not.toContainText(name);
          await anaPage.goto(`${BASE_URL}${filesUrl(iris.id, "saved")}`);
          await expect(anaPage.getByTestId("files-level")).toContainText("Nothing saved yet.", {
            timeout: 15_000,
          });
          await expect(anaPage.getByTestId("saved-quota")).toBeVisible();
          for (const name of SAM_NAMES)
            await expect(anaPage.getByTestId("files-level")).not.toContainText(name);
          await reviewScreen(anaPage, "0725-files-empty");
        } else {
          await anaPage.goto(`${BASE_URL}${filesUrl(iris.id)}`);
          await filesReady(anaPage, false);
          await expandByKey(anaPage, treeNode(anaPage, "attachment", "group", ""));
          await expandByKey(anaPage, treeNode(anaPage, "saved", "group", ""));
          const tree = anaPage.getByTestId("files-tree");
          await expect(tree).toContainText("No files in your chats with Iris yet.");
          await expect(tree).toContainText("Nothing saved yet.");
          await expect(anaPage.getByTestId("saved-quota")).toBeVisible();
          for (const name of SAM_NAMES) await expect(tree).not.toContainText(name);
          await expect(anaPage.getByTestId("files-empty")).toContainText("Pick a file to open it");
          await reviewScreen(anaPage, "0725-files-empty");
        }
      } finally {
        await ana.dispose();
      }
    } finally {
      for (const id of rules) await admin.delete(`/api/v1/permission-rules/${id}`);
      await w.sam.dispose();
    }
  });
});

test.describe("the sandbox asleep", () => {
  test("a stopped sandbox keeps its files listed with Asleep and its panel; Wake it brings it back to running", async ({
    browser,
  }, info) => {
    test.setTimeout(180_000);
    const mobile = isMobile(info.project.name);
    const w = await seedWorld();
    try {
      const stopped = await w.sam.post(`/api/v1/agents/${w.nova.id}/sandbox/stop`);
      expect(stopped.ok(), `stop: ${stopped.status()}`).toBe(true);
      expect(((await stopped.json()) as { state: string }).state).toBe("stopped");

      const { page } = await signIn(browser, info.project.name);
      await page.goto(`${BASE_URL}${filesUrl(w.nova.id, "sandbox")}`);
      const panel = page.getByTestId("files-root-panel");
      await expect(panel).toHaveAttribute("data-root", "sandbox", { timeout: 15_000 });
      await expect(panel).toHaveAttribute("data-state", "asleep");
      await expect(panel).toContainText("Nova's sandbox is asleep");
      await expect(panel).toContainText("own isolated computer, where it creates files and runs programs");
      const wake = panel.getByTestId("sandbox-wake");
      await expect(wake).toHaveText("Wake it");
      // Its files stay listed while it sleeps.
      if (mobile) {
        await expect(levelRow(page, "sandbox", "folder", "reports/")).toBeVisible();
        await expect(levelRow(page, "sandbox", "folder", "data/")).toBeVisible();
      } else {
        const root = treeNode(page, "sandbox", "root", "");
        await expect(root).toHaveAccessibleName("Sandbox, asleep");
        await expect(root).toContainText("Asleep");
        await expect(root).toHaveAttribute("aria-expanded", "true");
        await expect(treeNode(page, "sandbox", "folder", "reports/")).toBeVisible();
        await expect(treeNode(page, "sandbox", "folder", "data/")).toBeVisible();
      }
      await reviewScreen(page, "0725-files-asleep");

      // ---- Wake it: "Waking…" while the restart runs (held until seen), then the sandbox is running again
      const restart = `**/api/v1/agents/${w.nova.id}/sandbox/restart`;
      const held: Array<() => Promise<void>> = [];
      await page.route(restart, (route: Route) => {
        held.push(() => route.continue());
      });
      await wake.click();
      await expect(wake).toHaveText("Waking…");
      await expect(wake).toBeDisabled();
      await expect.poll(() => held.length).toBe(1);
      for (const release of held.splice(0)) await release();
      await page.unroute(restart);
      await expect(page.getByTestId("files-root-panel")).toHaveCount(0, { timeout: 15_000 });
      if (!mobile) await expect(treeNode(page, "sandbox", "root", "")).toHaveAccessibleName("Sandbox");
      // The files are still there, now in a running sandbox.
      await expect(anyRow(page, "sandbox").and(page.locator('[data-ref="reports/"]'))).toBeVisible();
      const status = (await (await w.sam.get(`/api/v1/agents/${w.nova.id}/sandbox`)).json()) as {
        state: string;
      };
      expect(status.state).toBe("running");
    } finally {
      await w.sam.dispose();
    }
  });
});

test.describe("Uploads", () => {
  test("In chats lists Sam's chat files with Nova newest first with their chat and date; Go to message lands on the message; Saved shows its folders and the quota", async ({
    browser,
  }, info) => {
    test.setTimeout(180_000);
    const mobile = isMobile(info.project.name);
    const w = await seedWorld();
    try {
      const { page } = await signIn(browser, info.project.name);
      const inChats = (p: Page) =>
        p.locator(
          `[data-testid="${mobile ? "files-level-row" : "files-tree-row"}"][data-root="attachment"][data-kind="file"]`,
        );
      const date = String.raw`(\d{2}:\d{2}|\d{1,2} [A-Z][a-z]{2}( \d{4})?)`;

      if (mobile) {
        await page.goto(`${BASE_URL}${filesUrl(w.nova.id, "uploads")}`);
        await expect(inChats(page)).toHaveCount(2, { timeout: 15_000 });
        expect(await inChats(page).evaluateAll((els) => els.map((e) => e.getAttribute("data-ref")))).toEqual([
          w.contract.attachmentId,
          w.kickoff.attachmentId,
        ]);
        await expect(inChats(page).nth(0)).toContainText(new RegExp(`in «${CONTRACT_CHAT}» · ${date}`));
        // The DM is named by its first message (ADR-0113); a file alone gives it no words.
        await expect(inChats(page).nth(1)).toContainText(new RegExp(`in «New chat» · ${date}`));
        await reviewScreen(page, "0725-files-uploads");
        // Saved: its folder, its top file, and the quota line as the level's last row
        await page.goto(`${BASE_URL}${filesUrl(w.nova.id, "saved")}`);
        await expect(levelRow(page, "saved", "folder", "contracts/")).toBeVisible({ timeout: 15_000 });
        await expect(levelRow(page, "saved", "file", w.plan.id)).toBeVisible();
        await expect(page.getByTestId("saved-quota")).toContainText("of 1 GB");
      } else {
        await page.goto(`${BASE_URL}${filesUrl(w.nova.id)}`);
        await filesReady(page, false);
        await expandByKey(page, treeNode(page, "attachment", "group", ""));
        await expect(inChats(page)).toHaveCount(2, { timeout: 15_000 });
        expect(await inChats(page).evaluateAll((els) => els.map((e) => e.getAttribute("data-ref")))).toEqual([
          w.contract.attachmentId,
          w.kickoff.attachmentId,
        ]);
        await expect(inChats(page).nth(0)).toHaveAccessibleName(
          new RegExp(`^${CONTRACT}, from «${CONTRACT_CHAT}», `),
        );
        await expect(inChats(page).nth(1)).toHaveAccessibleName(/^kickoff-notes\.txt, from «New chat», /);
        await expect(inChats(page).nth(0)).toContainText(new RegExp(date));
        await expandByKey(page, treeNode(page, "saved", "group", ""));
        await expect(treeNode(page, "saved", "folder", "contracts/")).toBeVisible();
        await expect(treeNode(page, "saved", "file", w.plan.id)).toHaveAccessibleName(/^launch-plan\.txt, /);
        await expect(page.getByTestId("saved-quota")).toContainText("of 1 GB");
        await reviewScreen(page, "0725-files-uploads");
      }

      // ---- Go to message: the newest file, opened, then its menu's Go to message lands on that chat's message
      await page.goto(`${BASE_URL}${filesUrl(w.nova.id, "uploads", w.contract.attachmentId)}`);
      const viewer = page.getByTestId("file-viewer");
      await expect(viewer).toHaveAttribute("data-root", "attachment", { timeout: 15_000 });
      await expect(viewer.getByTestId("file-viewer-name")).toHaveText(CONTRACT);
      const menu = await viewerMenu(page);
      await menu.getByTestId("file-action-go").click();
      // The agent chat's permalink (`/agent/c/<chat>?m=<message>`, 07.23): that chat, scrolled to that message.
      await expect(page).toHaveURL(
        new RegExp(`/agent/(${w.nova.id}/)?c/${w.chatId}\\?m=${w.contract.messageId}`),
        {
          timeout: 15_000,
        },
      );
      await expect(page.getByRole("heading", { name: CONTRACT_CHAT }).first()).toBeVisible();
      await expect(
        page.locator(`[data-testid="message"][data-message-id="${w.contract.messageId}"]`),
      ).toBeInViewport({ timeout: 15_000 });
    } finally {
      await w.sam.dispose();
    }
  });
});

test.describe("sandbox folders and name search", () => {
  test("a sandbox CSV opens as text beside its folder; searching plan shows Uploads, Sandbox (with its note) and Memory; Arrow Down then Enter opens the first", async ({
    browser,
  }, info) => {
    test.setTimeout(180_000);
    const mobile = isMobile(info.project.name);
    const w = await seedWorld();
    try {
      const { page } = await signIn(browser, info.project.name);
      if (mobile) {
        // ---- The Sandbox level, then each folder opened once (search covers only folders opened), back to level 0
        await page.goto(`${BASE_URL}${filesUrl(w.nova.id)}`);
        await filesReady(page, true);
        await levelRow(page, "sandbox", "root", "").click();
        await expect(levelRow(page, "sandbox", "folder", "reports/")).toBeVisible({ timeout: 15_000 });
        await expect(levelRow(page, "sandbox", "folder", "data/")).toBeVisible();
        await reviewScreen(page, "0725-files-sandbox");
        await levelRow(page, "sandbox", "folder", "reports/").click();
        await expect(levelRow(page, "sandbox", "file", "reports/sales.csv")).toContainText("B");
        await page.getByRole("link", { name: "Back to Sandbox", exact: true }).click();
        await levelRow(page, "sandbox", "folder", "data/").click();
        await expect(levelRow(page, "sandbox", "file", "data/plan-notes.txt")).toBeVisible();
        await page.getByRole("link", { name: "Back to Sandbox", exact: true }).click();
        await page.getByRole("link", { name: "Back to Docs", exact: true }).click();
        await expect(page).toHaveURL(`${BASE_URL}${filesUrl(w.nova.id)}`);
      } else {
        // ---- A deep link to the CSV reveals its folder (sizes on the rows) and opens in a table
        await page.goto(`${BASE_URL}${filesUrl(w.nova.id, "sandbox", "reports/sales.csv")}`);
        const viewer = page.getByTestId("file-viewer");
        await expect(viewer).toHaveAttribute("data-type", "table", { timeout: 15_000 });
        await expect(viewer.getByTestId("table-grid")).toContainText("1450");
        await viewer.getByTestId("file-mode-source").click();
        await expect(viewer).toContainText("aug,1450");
        await viewer.getByTestId("file-mode-table").click();
        await expect(treeNode(page, "sandbox", "folder", "reports/")).toHaveAttribute(
          "aria-expanded",
          "true",
        );
        await expect(treeNode(page, "sandbox", "file", "reports/sales.csv")).toHaveAccessibleName(
          /^sales\.csv, \d+ B$/,
        );
        await expect(treeNode(page, "sandbox", "file", "reports/q3-plan.md")).toContainText(/\d+ B/);
        await reviewScreen(page, "0725-files-sandbox");
        await treeNode(page, "sandbox", "folder", "data/").click();
        await expect(treeNode(page, "sandbox", "file", "data/plan-notes.txt")).toBeVisible({
          timeout: 15_000,
        });
      }

      // ---- Search "plan": three groups, the Sandbox group with its note
      const search = page.getByTestId("files-search");
      await search.fill("plan");
      const results = page.getByTestId("files-search-results");
      await expect(results.getByRole("group")).toHaveCount(3, { timeout: 15_000 });
      expect(
        await results.getByRole("group").evaluateAll((els) => els.map((e) => e.getAttribute("aria-label"))),
      ).toEqual(["Uploads", "Sandbox", "Memory"]);
      const sandboxGroup = results.getByRole("group", { name: "Sandbox" });
      await expect(sandboxGroup).toContainText("Only folders you've opened are searched.");
      await expect(sandboxGroup.getByRole("option")).toHaveCount(2);
      await expect(results.getByRole("group", { name: "Memory" }).getByRole("option")).toHaveCount(1);
      const uploads = results.getByRole("group", { name: "Uploads" });
      await expect(uploads.getByRole("option", { name: /launch-plan\.txt/ })).toBeVisible();
      await expect(uploads).not.toContainText("Searching chat files…", { timeout: 15_000 });
      await reviewScreen(page, "0725-files-search");

      // ---- The first result is the saved document, before sandbox and memory.
      await search.press("ArrowDown");
      await expect(search).toHaveAttribute("aria-activedescendant", "files-search-option-0");
      await search.press("Enter");
      await expect(page).toHaveURL(`${BASE_URL}${filesUrl(w.nova.id, "saved", w.plan.id)}`);
      await expect(page.getByTestId("file-viewer-name")).toHaveText("launch-plan.txt");
    } finally {
      await w.sam.dispose();
    }
  });
});

test.describe("the tree by keyboard", () => {
  test("Up and Down move, Right expands then enters, Left goes to the parent then collapses, Home and End, type-ahead, Shift+F10 and Delete", async ({
    browser,
  }, info) => {
    test.skip(
      isMobile(info.project.name),
      "the tree is the layout from 768 px; phones drill down one level per screen",
    );
    test.setTimeout(180_000);
    const w = await seedWorld();
    try {
      const { page } = await signIn(browser, info.project.name);
      await page.goto(`${BASE_URL}${filesUrl(w.nova.id)}`);
      await filesReady(page, false);
      const uploads = treeNode(page, "uploads", "root", "");
      const inChats = treeNode(page, "attachment", "group", "");
      const saved = treeNode(page, "saved", "group", "");
      const contract = treeNode(page, "attachment", "file", w.contract.attachmentId);
      await expect(treeNode(page, "sandbox", "root", "")).toBeVisible({ timeout: 15_000 });

      // ---- Down / Up
      await uploads.focus();
      await expect(uploads).toBeFocused();
      await page.keyboard.press("ArrowDown");
      await expect(inChats).toBeFocused();
      await page.keyboard.press("ArrowDown");
      await expect(saved).toBeFocused();
      await page.keyboard.press("ArrowUp");
      await expect(inChats).toBeFocused();

      // ---- Right expands, then enters; Left goes to the parent, then collapses
      await expect(inChats).toHaveAttribute("aria-expanded", "false");
      await page.keyboard.press("ArrowRight");
      await expect(inChats).toHaveAttribute("aria-expanded", "true");
      await expect(inChats).toBeFocused();
      await page.keyboard.press("ArrowRight");
      await expect(contract).toBeFocused();
      await page.keyboard.press("ArrowLeft");
      await expect(inChats).toBeFocused();
      await page.keyboard.press("ArrowLeft");
      await expect(inChats).toHaveAttribute("aria-expanded", "false");
      await expect(inChats).toBeFocused();

      // ---- Home / End: the first and the last visible rows
      await page.keyboard.press("Home");
      await expect(uploads).toBeFocused();
      const skills = treeNode(page, "skill-card", "root", "");
      await expect(skills).toBeVisible({ timeout: 15_000 });
      await page.keyboard.press("End");
      await expect(skills).toBeFocused();

      // ---- Type-ahead: "s" from In chats jumps to the next row starting with s (Saved)
      await inChats.focus();
      await page.keyboard.press("s");
      await expect(saved).toBeFocused();

      // ---- Shift+F10 opens the focused file row's menu; Delete on a Saved file asks to delete it
      await page.keyboard.press("ArrowRight");
      await expect(saved).toHaveAttribute("aria-expanded", "true");
      await page.keyboard.press("ArrowRight");
      await expect(treeNode(page, "saved", "folder", "contracts/")).toBeFocused();
      await page.keyboard.press("ArrowDown");
      const planRow = treeNode(page, "saved", "file", w.plan.id);
      await expect(planRow).toBeFocused();
      await page.keyboard.press("Shift+F10");
      const menu = page.getByTestId("file-action-menu").filter({ visible: true });
      await expect(menu).toBeVisible();
      await expect(menu.getByTestId("file-action-delete")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(menu).toHaveCount(0);
      await planRow.focus();
      await page.keyboard.press("Delete");
      const dialog = page.getByTestId("file-delete-dialog");
      await expect(dialog).toBeVisible();
      await expect(dialog).toContainText("launch-plan.txt");
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await expect(dialog).toHaveCount(0);
      // Cancel deleted nothing.
      expect((await w.sam.get(`/api/v1/me/saved-files/${w.plan.id}`)).ok()).toBe(true);
    } finally {
      await w.sam.dispose();
    }
  });
});

test.describe("deep links", () => {
  test("a deep link to a Saved file that was deleted shows This file isn't available, with Back to Docs", async ({
    browser,
  }, info) => {
    test.setTimeout(150_000);
    const w = await seedWorld();
    try {
      const { page } = await signIn(browser, info.project.name);
      const url = `${BASE_URL}${filesUrl(w.nova.id, "saved", w.plan.id)}`;
      await page.goto(url);
      const viewer = page.getByTestId("file-viewer");
      await expect(viewer).toHaveAttribute("data-root", "saved", { timeout: 15_000 });
      await expect(viewer.getByTestId("file-viewer-name")).toHaveText("launch-plan.txt");

      const del = await w.sam.delete(`/api/v1/me/saved-files/${w.plan.id}`);
      expect(del.ok(), `delete: ${del.status()}`).toBe(true);
      await page.reload();
      await expect(page).toHaveURL(url);
      const unavailable = page.getByTestId("files-unavailable");
      await expect(unavailable).toBeVisible({ timeout: 15_000 });
      await expect(unavailable).toContainText("This file isn't available");
      await expect(unavailable).toContainText("It may have been deleted or moved, or you can't open it.");
      await reviewScreen(page, "0725-files-unavailable");
      await unavailable.getByRole("link", { name: "Back to Docs" }).click();
      await expect(page).toHaveURL(`${BASE_URL}${filesUrl(w.nova.id)}`);
    } finally {
      await w.sam.dispose();
    }
  });
});

test.describe("the dock and the window", () => {
  test("Open in panel pins the PDF beside a channel as Pinned file; Open in Docs returns to it and the dock hides there", async ({
    browser,
  }, info) => {
    test.setTimeout(180_000);
    const mobile = isMobile(info.project.name);
    const w = await seedWorld();
    try {
      const { page } = await signIn(browser, info.project.name);
      const fileUrl = `${BASE_URL}${filesUrl(w.nova.id, "uploads", w.contract.attachmentId)}`;
      await page.goto(fileUrl);
      await expect(page.getByTestId("file-viewer")).toHaveAttribute("data-type", "pdf", { timeout: 15_000 });
      const menu = await viewerMenu(page);
      await menu.getByTestId("file-action-panel").click();
      // The Files page shows this very file: the dock stays hidden here (same item).
      await expect(page.getByTestId("right-dock")).toHaveCount(0);

      await page.goto(`${BASE_URL}/chat`);
      await expectChannelLanding(page);
      const dock = page.getByTestId("right-dock");
      if (mobile) {
        const button = page.getByTestId("pinned-chat-button");
        await expect(button).toHaveAccessibleName(`Open pinned file: ${CONTRACT}`);
        await button.click();
      }
      await expect(dock).toBeVisible({ timeout: 15_000 });
      await expect(dock).toHaveAttribute("data-kind", "file");
      await expect(dock).toHaveAccessibleName(`Pinned file: ${CONTRACT}`);
      await expect(dock.getByTestId("file-viewer")).toHaveAttribute("data-type", "pdf");
      await pdfSettled(dock);
      await reviewScreen(page, "0725-dock-file", { touch: '[data-testid="right-dock"]' });

      await dock.getByTestId("dock-open-files").click();
      await expect(page).toHaveURL(fileUrl, { timeout: 15_000 });
      await expect(page.getByTestId("file-viewer")).toHaveAttribute("data-type", "pdf");
      await expect(page.getByTestId("right-dock")).toHaveCount(0);
    } finally {
      await w.sam.dispose();
    }
  });

  test("Open in window opens the bare file window at ?window=1 in a 720 × 860 popup titled {name} — Nova files", async ({
    browser,
  }, info) => {
    test.setTimeout(180_000);
    const mobile = isMobile(info.project.name);
    const w = await seedWorld();
    try {
      const { context, page } = await signIn(browser, info.project.name);
      const fileUrl = `${BASE_URL}${filesUrl(w.nova.id, "uploads", w.contract.attachmentId)}`;
      if (mobile) {
        // Not offered below 768; the same route still renders the bare window at phone width.
        await page.goto(fileUrl);
        await expect(page.getByTestId("file-viewer")).toHaveAttribute("data-type", "pdf", {
          timeout: 15_000,
        });
        const menu = await viewerMenu(page);
        await expect(menu.getByTestId("file-action-panel")).toBeVisible();
        await expect(menu.getByTestId("file-action-window")).toHaveCount(0);
        await page.keyboard.press("Escape");
        await page.goto(`${fileUrl}?window=1`);
        const win = page.getByTestId("file-window");
        await expect(win).toBeVisible({ timeout: 15_000 });
        await expect(win.getByRole("heading", { level: 1 })).toHaveText(CONTRACT);
        await expect(page).toHaveTitle(`${CONTRACT} — Nova files`);
        await pdfSettled(win);
        await reviewScreen(page, "0725-window-file", {
          root: '[data-testid="file-window"]',
          touch: '[data-testid="file-window"]',
        });
        return;
      }

      // The features the page asks the browser for (the popup's size comes from them).
      await context.addInitScript(() => {
        const w = window as unknown as { __windowFeatures: string[] };
        w.__windowFeatures = [];
        const open = window.open.bind(window);
        window.open = (url?: string | URL, target?: string, features?: string) => {
          w.__windowFeatures.push(features ?? "");
          return open(url, target, features);
        };
      });
      await page.goto(fileUrl);
      await expect(page.getByTestId("file-viewer")).toHaveAttribute("data-type", "pdf", { timeout: 15_000 });
      const menu = await viewerMenu(page);
      const [popup] = await Promise.all([
        page.waitForEvent("popup"),
        menu.getByTestId("file-action-window").click(),
      ]);
      expect(
        await page.evaluate(() => (window as unknown as { __windowFeatures: string[] }).__windowFeatures),
      ).toEqual(["popup,width=720,height=860"]);
      await popup.setViewportSize({ width: 720, height: 860 });
      await expect(popup).toHaveURL(`${fileUrl}?window=1`);
      expect(await popup.evaluate(() => [window.innerWidth, window.innerHeight])).toEqual([720, 860]);
      const win = popup.getByTestId("file-window");
      await expect(win).toBeVisible({ timeout: 15_000 });
      await expect(win.getByRole("heading", { level: 1 })).toHaveText(CONTRACT);
      await expect(win).toHaveAccessibleName(CONTRACT);
      await expect(popup).toHaveTitle(`${CONTRACT} — Nova files`);
      await expect(popup.getByTestId("app-shell")).toHaveCount(0);
      await expect(popup.getByTestId("right-dock")).toHaveCount(0);
      await pdfSettled(win);
      await reviewScreen(popup, "0725-window-file", {
        root: '[data-testid="file-window"]',
        touch: '[data-testid="file-window"]',
      });
      await popup.close();
    } finally {
      await w.sam.dispose();
    }
  });
});

test.describe("the bot page's Sandbox tab", () => {
  test("the Sandbox tab opens reports/q3-plan.md rendered by the shared viewer", async ({
    browser,
  }, info) => {
    test.setTimeout(150_000);
    const mobile = isMobile(info.project.name);
    const w = await seedWorld();
    try {
      const { page } = await signIn(browser, info.project.name);
      await page.goto(`${BASE_URL}/bots/${w.nova.id}?tab=sandbox`);
      await expect(page.getByTestId("agent-tab-sandbox")).toHaveAttribute("aria-selected", "true", {
        timeout: 15_000,
      });
      await expect(page.getByTestId("sandbox-tree")).toBeVisible({ timeout: 15_000 });
      await page.getByTestId("sandbox-row-reports").click();
      await page.getByTestId("sandbox-row-reports/q3-plan.md").click();
      const where = page.getByTestId(mobile ? "sandbox-file-sheet" : "sandbox-file-pane");
      await expect(where).toBeVisible();
      await expect(
        where.getByTestId("markdown-body").getByRole("heading", { name: "Q3 plan draft" }),
      ).toBeVisible({
        timeout: 15_000,
      });
      await reviewScreen(page, "0725-sandbox-tab", {
        touch: mobile ? '[data-testid="sandbox-file-sheet"]' : '[data-testid="sandbox-tab"]',
      });
    } finally {
      await w.sam.dispose();
    }
  });
});

test.describe("loading and error screens", () => {
  test("while the roots load each shows its skeleton; a failed In chats says so with Try again while Memory and Sandbox show", async ({
    browser,
  }, info) => {
    test.setTimeout(180_000);
    const mobile = isMobile(info.project.name);
    const w = await seedWorld();
    try {
      const { page } = await signIn(browser, info.project.name);

      // ---- Loading: every root's first request is held until the screen is taken
      const rootPaths = new Set([
        "/api/v1/memory/scopes",
        `/api/v1/agents/${w.nova.id}/sandbox`,
        `/api/v1/agents/${w.nova.id}/files/uploads`,
        "/api/v1/me/saved-files",
      ]);
      const isRoot = (url: URL) => rootPaths.has(url.pathname);
      const held: Array<() => Promise<void>> = [];
      await page.route(isRoot, (route: Route) => {
        held.push(() => route.continue());
      });
      await page.goto(`${BASE_URL}${filesUrl(w.nova.id)}`);
      await filesReady(page, mobile);
      if (mobile) {
        await expect(levelRow(page, "uploads", "root", "")).toBeVisible();
      } else {
        // Only Uploads starts open: the skeleton of a closed root is one step away.
        await expandByKey(page, treeNode(page, "memory", "root", ""));
        await expect(
          page.locator('[data-testid="files-tree-row"][data-root="memory"][data-kind="status"]'),
        ).toBeVisible();
      }
      await expect.poll(() => held.length, { timeout: 15_000 }).toBeGreaterThanOrEqual(3);
      await reviewScreen(page, "0725-files-loading");
      for (const release of held.splice(0)) await release();
      await page.unroute(isRoot);
      await expect(anyRow(page, "sandbox").first()).toBeVisible({ timeout: 15_000 });

      // ---- Error: the uploads listing fails (500) while Memory and Sandbox load
      const uploadsRoute = (url: URL) => url.pathname === `/api/v1/agents/${w.nova.id}/files/uploads`;
      await page.route(uploadsRoute, (route: Route) =>
        route.fulfill({
          status: 500,
          contentType: "application/json",
          body: '{"error":{"code":"internal"}}',
        }),
      );
      if (mobile) {
        await page.goto(`${BASE_URL}${filesUrl(w.nova.id, "uploads")}`);
        const level = page.getByTestId("files-level");
        await expect(level).toContainText("Couldn't load your chat files.", { timeout: 30_000 });
        const retry = level.getByRole("button", { name: "Try again" });
        await expect(retry).toBeVisible();
        await reviewScreen(page, "0725-files-error");
        await page.unroute(uploadsRoute);
        await retry.click();
        await expect(levelRow(page, "attachment", "file", w.contract.attachmentId)).toBeVisible({
          timeout: 15_000,
        });
      } else {
        await page.goto(`${BASE_URL}${filesUrl(w.nova.id)}`);
        await filesReady(page, false);
        await expandByKey(page, treeNode(page, "attachment", "group", ""));
        const failed = page.locator(
          '[data-testid="files-tree-row"][data-root="attachment"][data-kind="status"]',
        );
        await expect(failed).toContainText("Couldn't load your chat files.", { timeout: 30_000 });
        await expect(failed).toContainText("Try again");
        await expect(failed).toHaveAccessibleName("Couldn't load your chat files. Try again");
        await expect(treeNode(page, "memory", "root", "")).toBeVisible();
        await expect(treeNode(page, "sandbox", "root", "")).toBeVisible();
        await reviewScreen(page, "0725-files-error");
        await page.unroute(uploadsRoute);
        await failed.focus();
        await page.keyboard.press("Enter");
        await expect(treeNode(page, "attachment", "file", w.contract.attachmentId)).toBeVisible({
          timeout: 15_000,
        });
      }
    } finally {
      await w.sam.dispose();
    }
  });
});
