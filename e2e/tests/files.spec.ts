import { randomUUID } from "node:crypto";
import { type APIRequestContext, expect, type Locator, type Page, test } from "@playwright/test";
import { BASE_URL, openAs, SAM } from "../support/actors";
import { filesUrl } from "../support/agent-files";
import { type AgentRef, freshNamedAgent, samApi } from "../support/agent-section";
import { memoryScopes, putMemoryFile } from "../support/memory";

/**
 * Files end to end (07.25, AGS3-01, AGS3-07; D-01, D-02, D-04, D-40). The web tracer of the phase: Sam opens his agent's
 * fourth fixed entry, Files, walks the Memory root to a Markdown file of his private scope with Nova and it opens rendered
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
    // ---- The fourth fixed entry, after Approvals, Notices and Scheduled, opens Nova's Files page
    await page.goto(`${BASE_URL}/agent/${nova.id}`);
    // A wide screen opens the agent's newest chat first (07.23); the entry is pressed once that has happened.
    if (!mobile) await expect(page).toHaveURL(new RegExp(`/agent/${nova.id}/c/`), { timeout: 15_000 });
    const entries = page.getByTestId("agent-fixed-entries").locator('[data-testid^="agent-entry-"]');
    await expect(entries).toHaveCount(4, { timeout: 15_000 });
    expect(await entries.evaluateAll((els) => els.map((e) => e.getAttribute("data-testid")))).toEqual([
      "agent-entry-approvals",
      "agent-entry-notices",
      "agent-entry-scheduled",
      "agent-entry-files",
    ]);
    const entry = page.getByTestId("agent-entry-files");
    await expect(entry).toHaveAccessibleName("Files");
    await entry.click();
    await expect(page).toHaveURL(`${BASE_URL}/agent/${nova.id}/files`);
    const agentPage = page.getByTestId("agent-page");
    await expect(agentPage).toHaveAttribute("data-page", "files");
    await expect(agentPage.getByRole("heading", { level: 1 })).toHaveText("Files");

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
      await back("Back to Files").click();
      await expect(page).toHaveURL(`${BASE_URL}${filesUrl(nova.id)}`);
      await back("All chats").click();
      await expect(page).toHaveURL(`${BASE_URL}/agent/${nova.id}`);
    }

    // ---- A ref that names nothing: one "isn't available" state, and Back to Files
    await page.goto(`${BASE_URL}${filesUrl(nova.id, "saved", randomUUID())}`);
    const unavailable = page.getByTestId("files-unavailable");
    await expect(unavailable).toBeVisible({ timeout: 15_000 });
    await expect(unavailable).toContainText("This file isn't available");
    await expect(unavailable).toContainText("It may have been deleted or moved, or you can't open it.");
    await unavailable.getByRole("link", { name: "Back to Files" }).click();
    await expect(page).toHaveURL(`${BASE_URL}/agent/${nova.id}/files`);
  } finally {
    await context.close();
  }
});
