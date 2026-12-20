import {
  type APIRequestContext,
  type BrowserContext,
  expect,
  type Locator,
  type Page,
  request,
  test,
} from "@playwright/test";
import { apiAs, BASE_URL, openAs, SAM } from "../support/actors";
import {
  beaconHits,
  filesUrl,
  resetBeacons,
  seedChatAttachment,
  seedSandboxFiles,
  seedSavedFile,
} from "../support/agent-files";
import { type AgentRef, freshNamedAgent, reviewScreen, samApi, startCell } from "../support/agent-section";
import { cellToken, openPersonalAgentChat } from "../support/bot-tools";
import type { FakeCellPlugin } from "../support/fake-cell-plugin";
import { png } from "../support/files";
import { expectTouchTargets } from "../support/layout";
import { ACME, seedMemory } from "../support/memory";
import {
  brokenPdf,
  openActionJsPdf,
  PDF_JS_BEACON,
  passwordPdf,
  twelvePagePdf,
} from "../support/pdf-fixtures";
import { enableBotSandbox, enableSandboxOrg, resume } from "../support/sandbox";
import { ADMIN, API_URL } from "./env";

/**
 * The shared file viewer over a chat (07.25 D-17, D-18, D-21, D-42; AGS3-05, AGS3-07; UI-SPEC § 3.3.5, § 7, § 10.1).
 * On the real stack: Sam's personal agent Nova has a 12-page PDF in its DM; the file card's body opens the viewer
 * dialog (`file-open`, never the Download link), the PDF search finds the 14 matches of "total" one after the other,
 * Escape closes the search, then the dialog, and focus is back on the card. On a phone the dialog is the whole screen
 * and the compact toolbar's Search button opens the same search.
 *
 * The other types on Nova's Files page (07.25 D-08…D-12, D-17, D-18, D-26, D-27, D-29, D-39, D-42; AGS3-03, AGS3-05;
 * UI-SPEC § 4, § 5, § 7, § 8), each test seeding its own data through the API and the fake sandboxd: a Ventas memory
 * file Sam reads but cannot write, a JSON file with its tree and read-only numbered source, the one editor on a sandbox Python file with
 * its version conflict against a second session (Keep mine, then Use theirs), the secret warning on a Saved text file
 * (Save anyway), Edit a copy of a chat attachment, a long rendered Markdown report, the PDF viewer (Fit width, pages,
 * zoom, search, keyboard, password, broken) with scripting off (the OpenAction beacon stays at 0), and the images of a
 * sandbox folder with the lightbox and its menu.
 *
 * The 15 review screens (07.25 Task 36-2, UI-SPEC § Screenshots): each `0725-*` screen passes axe, names, no sideways
 * scroll and 44 px targets under its viewer (the dialog or the lightbox where one hosts it) in light and dark, then
 * saves `<name>-<1440|390>[-dark].png` when `OCW_E2E_SCREENSHOT_DIR` is set.
 */

test.describe.configure({ mode: "serial" });

const PDF_NAME = "q3-report.pdf";

let sam: APIRequestContext;
let admin: APIRequestContext;
let nova: AgentRef;
let cell: FakeCellPlugin | null = null;
const open: BrowserContext[] = [];

test.beforeAll(async () => {
  test.skip(!cellToken(), "OCW_CELL_TOKEN is not configured");
  const s = await samApi();
  sam = s.sam;
  // The cell acks Nova and answers Sam's file message, so the DM is a normal, ready chat.
  cell = await startCell();
  nova = await freshNamedAgent(sam, s.samId, "Nova", "rose");
  // Nova's sandbox: the organization's switch on, no kill left by another spec, and Nova's own switch (its owner).
  admin = await apiAs(ADMIN);
  await enableSandboxOrg(admin);
  await resume(admin);
  await enableBotSandbox(sam, nova.id, { sandbox: true });
});

test.afterEach(async () => {
  for (const c of open.splice(0)) await c.close();
});

test.afterAll(async () => {
  for (const c of open.splice(0)) await c.close();
  await cell?.stop();
  await sam?.dispose();
  await admin?.dispose();
});

async function signIn(browser: Parameters<typeof openAs>[0], project: string): Promise<Page> {
  const s = await openAs(browser, SAM, project);
  open.push(s.context);
  return s.page;
}

test("a PDF attachment in Sam's DM opens in the viewer dialog; searching total shows 1 of 14, next shows 2 of 14", async ({
  browser,
}, info) => {
  test.setTimeout(150_000);
  const mobile = info.project.name === "mobile";
  const { attachmentId } = await seedChatAttachment(sam, nova.dmId, {
    name: PDF_NAME,
    bytes: twelvePagePdf(),
    contentType: "application/pdf",
  });

  const page = await signIn(browser, info.project.name);
  await openPersonalAgentChat(page, nova.id, nova.dmId);

  // ---- The card: Open (its body), then the menu, then the unchanged Download link
  const card = page.locator(`[data-testid="file-card"][data-attachment-id="${attachmentId}"]`);
  await expect(card).toBeVisible({ timeout: 15_000 });
  const openButton = card.getByTestId("file-open");
  await expect(openButton).toHaveAccessibleName(`Open ${PDF_NAME}`);
  const menuButton = card.getByTestId("file-card-menu");
  await expect(menuButton).toHaveAccessibleName(`Actions for ${PDF_NAME}`);
  const download = card.getByTestId("file-download");
  await expect(download).toHaveAttribute("href", `${API_URL}/api/v1/attachments/${attachmentId}/download`);
  const order = await card.evaluate((el) =>
    [...el.querySelectorAll("[data-testid]")]
      .map((n) => n.getAttribute("data-testid"))
      .filter((id) => id === "file-open" || id === "file-card-menu" || id === "file-download"),
  );
  expect(order).toEqual(["file-open", "file-card-menu", "file-download"]);

  // ---- The body opens the shared viewer in the dialog
  await openButton.click();
  const dialog = page.getByTestId("file-viewer-dialog");
  await expect(dialog).toBeVisible();
  const viewer = dialog.getByTestId("file-viewer");
  await expect(viewer).toHaveAttribute("data-type", "pdf");
  await expect(viewer.getByTestId("file-viewer-name")).toHaveText(PDF_NAME);
  if (mobile) {
    // Full screen below 768: the dialog's box is the viewport.
    await expect
      .poll(async () => {
        const box = await dialog.boundingBox();
        return box
          ? [Math.round(box.x), Math.round(box.y), Math.round(box.width), Math.round(box.height)]
          : null;
      })
      .toEqual([0, 0, 390, 844]);
  }

  // ---- Search: 14 matches of "total", the first one current, Enter moves to the next
  if (mobile) await viewer.getByRole("button", { name: "Search in this PDF" }).click();
  const search = viewer.getByTestId("pdf-search");
  await expect(search).toBeEnabled({ timeout: 20_000 });
  await search.fill("total");
  const count = viewer.getByTestId("pdf-match-count");
  await expect(count).toHaveText("1 of 14", { timeout: 20_000 });
  await search.press("Enter");
  await expect(count).toHaveText("2 of 14");

  // ---- Escape closes the search first, then the dialog; focus is back on the card's Open button
  await search.press("Escape");
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(openButton).toBeFocused();
  // Download still goes through its own link, unchanged.
  await expect(download).toHaveAttribute("href", `${API_URL}/api/v1/attachments/${attachmentId}/download`);
});

// ---------------------------------------------------------------- the Files page's viewer (plan 36)

const SETTINGS = `{
  "name": "q3-dashboard",
  "refreshMinutes": 15,
  "sources": ["orders", "refunds"],
  "alerts": { "email": true, "threshold": 0.8 }
}
`;
const REPORT_PY = "def total(rows):\n    return sum(rows)\n";
const NOTES = "Shopping list\nmilk\n";
const DRAFT = "# Draft\n\nFirst idea.\n";
const LONG_REPORT = `# Q3 operations report

Orders grew in every month of the quarter, and refunds stayed under two percent.

## Highlights

- Shipping times fell from four days to three.
- Two new suppliers joined in August.
- The support queue stayed under one day.

## Numbers

| Month | Orders | Revenue |
| --- | ---: | ---: |
| July | 1,200 | 14,200 |
| August | 1,450 | 17,050 |
| September | 1,610 | 19,320 |

## How we counted

\`\`\`sql
select date_trunc('month', placed_at) as month, count(*) as orders
from orders
group by 1
order by 1;
\`\`\`

## Next steps

Read [the operations handbook](https://example.org/handbook) before the review.

Plan the October stock count with the warehouse team, confirm the holiday staffing and close the two open supplier
contracts before the end of the month.

## Risks

Freight prices may rise again in November. The team keeps a two-week buffer for the busiest products.
`;
/** A made-up GitHub-style token the detector flags (assembled at runtime: never a real credential). */
const TOKEN = ["ghp", "Zq7Lm2Np9Rt4Vx8Bc1Df6Gh3Jk5Wy0Ua2Sb4"].join("_");
const PDF_PASSWORD = "orchid-42";
const PHOTOS = [
  { path: "photos/1-dawn.png", color: [236, 168, 92] as const },
  { path: "photos/2-noon.png", color: [96, 165, 250] as const },
  { path: "photos/3-dusk.png", color: [124, 58, 237] as const },
];

/** One flat-coloured PNG with a lighter band, 480 × 320. */
const photo = ([r, g, b]: readonly [number, number, number]) =>
  png(480, 320, (_x, y) => (y > 200 && y < 240 ? [255, 255, 255] : [r, g, b]));

/** A screen of the viewer on Nova's Files page: axe and the touch targets under the viewer. */
const VIEWER = '[data-testid="file-viewer"]';
const ON_VIEWER = { root: VIEWER, touch: VIEWER };

/** Opens one file of Nova's Files page by its URL and waits for the viewer of `type`. */
async function openFile(page: Page, root: "memory" | "sandbox" | "saved", ref: string, type: string) {
  await page.goto(`${BASE_URL}${filesUrl(nova.id, root, ref)}`);
  const viewer = page.getByTestId("file-viewer");
  await expect(viewer).toBeVisible({ timeout: 20_000 });
  await expect(viewer).toHaveAttribute("data-type", type);
  await expect(viewer).toHaveAttribute("data-root", root);
  return viewer;
}

/** A toast with `text`. */
const toastWith = (page: Page, text: string) => page.locator("[data-sonner-toast]").filter({ hasText: text });

/** Types `text` at the very end of the open editor's document. */
async function typeAtEnd(page: Page, scope: Locator, text: string) {
  const content = scope.getByTestId("text-file-editor").locator(".cm-content");
  await expect(content).toBeVisible();
  await content.click();
  await page.keyboard.press("ControlOrMeta+End");
  // CodeMirror reads the DOM selection asynchronously: wait until its active line is the last one.
  await expect
    .poll(() =>
      content.evaluate((el) => {
        const lines = el.querySelectorAll(".cm-line");
        return lines[lines.length - 1]?.classList.contains("cm-activeLine") ?? false;
      }),
    )
    .toBe(true);
  await page.keyboard.insertText(text);
}

/** A sandbox text file's content and version as the API reads it for Sam. */
async function sandboxText(path: string): Promise<{ text: string; version: string }> {
  const res = await sam.get(
    `/api/v1/agents/${nova.id}/sandbox/files/content?path=${encodeURIComponent(path)}`,
  );
  expect(res.ok(), `read ${path}: ${res.status()}`).toBe(true);
  const body = (await res.json()) as { kind: string; text: string; version: string };
  expect(body.kind).toBe("text");
  return body;
}

/** A Saved file's bytes through its short-lived link, as Sam. */
async function savedText(id: string): Promise<string> {
  const link = await sam.get(`/api/v1/me/saved-files/${id}/link`);
  expect(link.ok(), `link ${id}: ${link.status()}`).toBe(true);
  const plain = await request.newContext();
  try {
    const res = await plain.get(((await link.json()) as { url: string }).url);
    expect(res.ok(), `read ${id}: ${res.status()}`).toBe(true);
    return await res.text();
  } finally {
    await plain.dispose();
  }
}

/** Sam's Saved files named like `stem.ext` or `stem (n).ext`. */
async function savedNamed(stem: string, ext: string): Promise<Array<{ id: string; name: string }>> {
  const res = await sam.get("/api/v1/me/saved-files");
  expect(res.ok(), `GET /me/saved-files: ${res.status()}`).toBe(true);
  const { items } = (await res.json()) as { items: Array<{ id: string; name: string }> };
  const pattern = new RegExp(`^${stem}( \\(\\d+\\))?\\.${ext}$`, "u");
  return items.filter((f) => pattern.test(f.name));
}

test("a read-only Ventas memo shows its source and a JSON file offers a tree and numbered raw code", async ({
  browser,
}, info) => {
  test.setTimeout(150_000);
  const seed = await seedMemory(admin);
  await seedSandboxFiles(nova.id, [{ path: "config/settings.json", bytes: SETTINGS }]);
  const page = await signIn(browser, info.project.name);

  // ---- (a) Read only: the badge, no Edit, View source shows the Markdown source, View formatted goes back
  const memo = await openFile(page, "memory", `${seed.ventasScopeId}/clients/acme.md`, "markdown");
  await expect(memo.getByTestId("file-viewer-name")).toHaveText("acme.md");
  await expect(memo.getByText("Read only", { exact: true })).toBeVisible();
  await expect(memo.getByTestId("file-viewer-name")).toHaveAccessibleDescription(
    "You can read this file but not change it.",
  );
  await expect(memo.getByTestId("markdown-body").getByRole("heading", { name: "Acme Corp" })).toBeVisible();
  await expect(memo.getByTestId("file-mode-edit")).toHaveCount(0);
  await expect(memo.getByTestId("file-mode-copy")).toHaveCount(0);
  await reviewScreen(page, "0725-viewer-readonly", ON_VIEWER);
  await memo.getByTestId("file-mode-source").click();
  const source = memo.getByTestId("code-view");
  await expect(source).toBeVisible();
  await expect(source).toContainText("# Acme Corp");
  await expect(source).toContainText(ACME.split("\n")[2] ?? "");
  await expect(memo.getByTestId("markdown-body")).toHaveCount(0);
  await expect(memo.getByTestId("file-mode-edit")).toHaveCount(0);
  await memo.getByTestId("file-mode-formatted").click();
  await expect(memo.getByTestId("markdown-body")).toBeVisible();

  // The JSON tree is the default. Raw preserves the exact source and its numbered, read-only code view.
  const code = await openFile(page, "sandbox", "config/settings.json", "json");
  const tree = code.getByRole("tree", { name: "settings.json as a tree" });
  await expect(tree).toContainText("q3-dashboard");
  await expect(code.getByRole("tab", { name: "Tree" })).toHaveAttribute("aria-selected", "true");
  await code.getByRole("tab", { name: "Raw" }).click();
  await expect(code.getByRole("tab", { name: "Raw" })).toHaveAttribute("aria-selected", "true");
  await expect(tree).toHaveCount(0);
  const view = code.getByTestId("json-raw").getByTestId("code-view");
  await expect(view).toHaveAccessibleName("Contents of settings.json");
  await expect(view).toContainText('"refreshMinutes": 15');
  const lines = SETTINGS.trimEnd().split("\n").length;
  await expect(view.locator("pre > span")).toHaveCount(lines);
  await expect(view.locator("pre > span").first().locator('span[aria-hidden="true"]')).toHaveText("1");
  await expect(view.locator("pre > span").last().locator('span[aria-hidden="true"]')).toHaveText(
    String(lines),
  );
  // shiki paints the tokens (more than one coloured span on the "name" line).
  await expect
    .poll(() => view.locator("pre > span").nth(1).locator("span[style]").count())
    .toBeGreaterThan(1);
  await expect(view.locator('[contenteditable="true"], [role="textbox"], textarea, input')).toHaveCount(0);
  await expect(code.getByTestId("file-mode-edit")).toBeVisible();
  await expect(code.getByTestId("text-file-editor")).toHaveCount(0);
  await reviewScreen(page, "0725-viewer-code", ON_VIEWER);
});

test("Sam edits report.py and saves; a second session's save makes the next Save a conflict: Keep mine, then Use theirs", async ({
  browser,
}, info) => {
  test.setTimeout(240_000);
  const mobile = info.project.name === "mobile";
  const path = "scripts/report.py";
  await seedSandboxFiles(nova.id, [{ path, bytes: REPORT_PY }]);
  const page = await signIn(browser, info.project.name);

  // ---- Edit, type, "● Unsaved changes", Save → "Saved report.py"
  let viewer = await openFile(page, "sandbox", path, "code");
  await viewer.getByTestId("file-mode-edit").click();
  const unsaved = page.getByRole("status").filter({ hasText: "Unsaved changes" });
  await expect(viewer.getByTestId("file-save")).toBeDisabled();
  await typeAtEnd(page, viewer, "# Sam's first change\n");
  await expect(unsaved).toBeVisible();
  await expect(viewer.getByRole("button", { name: "Cancel" })).toBeVisible();
  await reviewScreen(page, "0725-editor", ON_VIEWER);
  await viewer.getByTestId("file-save").click();
  await expect(toastWith(page, "Saved report.py")).toBeVisible();
  await expect(viewer.getByTestId("text-file-editor")).toHaveCount(0);
  await expect(viewer.getByTestId("code-view")).toContainText("# Sam's first change");
  const first = `${REPORT_PY}# Sam's first change\n`;
  expect((await sandboxText(path)).text).toBe(first);

  // ---- Round 1: Sam edits again while a second session saves the same file first
  await viewer.getByTestId("file-mode-edit").click();
  await typeAtEnd(page, viewer, "# kept by Sam\n");
  await expect(unsaved).toBeVisible();

  const other = await signIn(browser, info.project.name);
  const otherViewer = await openFile(other, "sandbox", path, "code");
  await expect(otherViewer.getByTestId("code-view")).toContainText("# Sam's first change");
  await otherViewer.getByTestId("file-mode-edit").click();
  await typeAtEnd(other, otherViewer, "# from the other session\n");
  await otherViewer.getByTestId("file-save").click();
  await expect(toastWith(other, "Saved report.py")).toBeVisible();

  await viewer.getByTestId("file-save").click();
  const conflict = viewer.getByTestId("file-conflict");
  await expect(conflict).toBeVisible();
  await expect(conflict.getByRole("alert")).toHaveText(
    "This file changed while you were editing. Nova or someone else saved it.",
  );
  await expect(conflict.getByRole("heading", { name: "Choose what to keep" })).toBeFocused();
  // The diff's sides: labelled columns side by side from 1440, one unified pane on a phone.
  const diff = conflict.getByTestId("memory-diff");
  await expect(diff).toHaveAttribute("data-layout", mobile ? "unified" : "split");
  if (mobile) {
    await expect(diff.locator('[aria-label="Current file to Your changes"]')).toHaveCount(1);
  } else {
    await expect(diff.getByText("Current file", { exact: true })).toBeVisible();
    await expect(diff.getByText("Your changes", { exact: true })).toBeVisible();
  }
  await expect(conflict.getByText("Saves your text over the current file.")).toBeVisible();
  await expect(conflict.getByText("Discards your changes and shows the current file.")).toBeVisible();
  await expect(viewer.getByTestId("file-save")).toBeDisabled();
  await reviewScreen(page, "0725-editor-conflict", ON_VIEWER);
  await conflict.getByRole("button", { name: "Keep mine" }).click();
  await expect(toastWith(page, "Saved report.py")).toBeVisible();
  await expect(conflict).toHaveCount(0);
  const kept = `${first}# kept by Sam\n`;
  expect((await sandboxText(path)).text).toBe(kept);
  await expect(viewer.getByTestId("code-view")).toContainText("# kept by Sam");
  await expect(viewer.getByTestId("code-view")).not.toContainText("# from the other session");

  // ---- Round 2: a fresh conflict, and Use theirs shows the current file
  await viewer.getByTestId("file-mode-edit").click();
  await typeAtEnd(page, viewer, "# discarded idea\n");
  await other.reload();
  const otherAgain = other.getByTestId("file-viewer");
  await expect(otherAgain.getByTestId("code-view")).toContainText("# kept by Sam", { timeout: 20_000 });
  await otherAgain.getByTestId("file-mode-edit").click();
  await typeAtEnd(other, otherAgain, "# theirs wins\n");
  await otherAgain.getByTestId("file-save").click();
  await expect(toastWith(other, "Saved report.py")).toBeVisible();
  const theirs = `${kept}# theirs wins\n`;
  expect((await sandboxText(path)).text).toBe(theirs);

  await viewer.getByTestId("file-save").click();
  await expect(viewer.getByTestId("file-conflict")).toBeVisible();
  await viewer.getByRole("button", { name: "Use theirs" }).click();
  await expect(viewer.getByTestId("file-conflict")).toHaveCount(0);
  await expect(viewer.getByTestId("text-file-editor")).toHaveCount(0);
  viewer = page.getByTestId("file-viewer");
  await expect(viewer.getByTestId("code-view")).toContainText("# theirs wins");
  await expect(viewer.getByTestId("code-view")).not.toContainText("# discarded idea");
  await expect(viewer.getByTestId("file-changed")).toHaveCount(0);
  expect((await sandboxText(path)).text).toBe(theirs);
});

test("a token in a Saved text file warns in amber with Go to line; Save anyway saves it and the strip clears", async ({
  browser,
}, info) => {
  test.setTimeout(150_000);
  const saved = await seedSavedFile(admin, SAM, {
    name: "notes.txt",
    bytes: Buffer.from(NOTES, "utf8"),
    contentType: "text/plain",
  });
  const page = await signIn(browser, info.project.name);
  const viewer = await openFile(page, "saved", saved.id, "text");
  await viewer.getByTestId("file-mode-edit").click();
  await typeAtEnd(page, viewer, `deploy key ${TOKEN}`);
  await viewer.getByTestId("file-save").click();

  const line = NOTES.split("\n").length;
  const strip = viewer.getByTestId("file-secret-notice");
  await expect(strip).toHaveAttribute("role", "alert");
  await expect(strip).toContainText(`This looks like a secret on line ${line}.`);
  await expect(strip).toContainText("Anyone who can open this file can read it. Remove it, or save anyway.");
  expect(await strip.textContent()).not.toContain(TOKEN);
  await expect(strip).toHaveClass(/amber/u);
  await expect(viewer.locator(".cm-secretLine")).toHaveCount(1);
  await expect(page.getByRole("status").filter({ hasText: "Unsaved changes" })).toBeVisible();
  expect(await savedText(saved.id)).toBe(NOTES);
  await reviewScreen(page, "0725-editor-secret", ON_VIEWER);

  await strip.getByRole("button", { name: `Go to line ${line}` }).click();
  await expect(viewer.getByTestId("text-file-editor").locator(".cm-content")).toBeFocused();

  await strip.getByTestId("file-save-anyway").click();
  await expect(toastWith(page, `Saved ${saved.name}`)).toBeVisible();
  await expect(viewer.getByTestId("file-secret-notice")).toHaveCount(0);
  await expect(viewer.getByTestId("text-file-editor")).toHaveCount(0);
  expect(await savedText(saved.id)).toBe(`${NOTES}deploy key ${TOKEN}`);
});

test("Edit a copy of a chat attachment shows the copy strip and Save copy creates a new Saved file", async ({
  browser,
}, info) => {
  test.setTimeout(150_000);
  const before = (await savedNamed("draft", "md")).map((f) => f.id);
  const { attachmentId } = await seedChatAttachment(sam, nova.dmId, {
    name: "draft.md",
    bytes: Buffer.from(DRAFT, "utf8"),
    contentType: "text/markdown",
  });
  const page = await signIn(browser, info.project.name);
  await openPersonalAgentChat(page, nova.id, nova.dmId);
  const card = page.locator(`[data-testid="file-card"][data-attachment-id="${attachmentId}"]`);
  await expect(card).toBeVisible({ timeout: 15_000 });
  await card.getByTestId("file-open").click();
  const dialog = page.getByTestId("file-viewer-dialog");
  const viewer = dialog.getByTestId("file-viewer");
  await expect(viewer).toHaveAttribute("data-type", "markdown");
  await expect(viewer.getByTestId("file-mode-edit")).toHaveCount(0);

  await viewer.getByTestId("file-mode-copy").click();
  await expect(viewer.getByText("You're editing a copy. The message keeps the original.")).toBeVisible();
  const save = viewer.getByTestId("file-save");
  await expect(save).toHaveText("Save copy");
  await typeAtEnd(page, viewer, "Second idea.\n");
  const host = '[data-testid="file-viewer-dialog"]';
  await reviewScreen(page, "0725-edit-copy", { root: host, touch: host });
  await save.click();
  await expect(toastWith(page, "Saved a copy to Files")).toBeVisible();
  await expect(viewer.getByTestId("text-file-editor")).toHaveCount(0);

  const after = await savedNamed("draft", "md");
  const created = after.filter((f) => !before.includes(f.id));
  expect(created, "one new Saved draft").toHaveLength(1);
  // A Saved draft.md already there (the other project's run): the copy takes the next free name (UI-SPEC § 4.5).
  if (before.length > 0) expect(created[0]?.name).toMatch(/^draft \(\d+\)\.md$/u);
  expect(await savedText(created[0]?.id ?? "")).toBe(`${DRAFT}Second idea.\n`);
});

test("a long Markdown report renders headings, a table, a code block and a link", async ({
  browser,
}, info) => {
  test.setTimeout(150_000);
  await seedSandboxFiles(nova.id, [{ path: "reports/q3-operations.md", bytes: LONG_REPORT }]);
  const page = await signIn(browser, info.project.name);
  const viewer = await openFile(page, "sandbox", "reports/q3-operations.md", "markdown");
  const body = viewer.getByTestId("markdown-body");
  await expect(body.getByRole("heading", { level: 3, name: "Q3 operations report" })).toBeVisible();
  await expect(body.getByRole("heading", { level: 4, name: "Numbers" })).toBeVisible();
  const table = body.getByRole("table");
  await expect(table).toBeVisible();
  await expect(table.getByRole("row")).toHaveCount(4);
  await expect(table).toContainText("September");
  await expect(body.locator("pre")).toContainText("group by 1");
  // The code block scrolls on its own: a named region a keyboard can reach.
  await expect(body.getByRole("region", { name: "Code, sql" })).toHaveAttribute("tabindex", "0");
  const link = body.getByRole("link", { name: "the operations handbook" });
  await expect(link).toHaveAttribute("href", "https://example.org/handbook");
  await expect(link).toHaveAttribute("rel", /noopener/u);
  await expect(viewer.getByTestId("file-mode-edit")).toBeVisible();
  if (info.project.name !== "mobile") {
    // The long name two folders deep truncates inside the tree: no row runs past the pane.
    const tree = page.getByTestId("files-tree");
    await expect(tree.locator('[data-testid="files-tree-row"]').first()).toBeVisible();
    expect(await tree.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  }
  // The touch targets are the viewer's bars and the code block's Copy; the handbook link sits inside a sentence, an
  // inline link WCAG 2.5.8 exempts from the target size.
  await reviewScreen(page, "0725-markdown", { root: VIEWER, touch: false });
  const bars = viewer.locator(
    ':scope > :not([data-testid="markdown-body"], :has([data-testid="markdown-body"]))',
  );
  expect(await bars.count()).toBeGreaterThan(0);
  for (const bar of await bars.all()) await expectTouchTargets(page, bar);
  await expectTouchTargets(page, body.locator('[data-streamdown="code-block"]'));
});

test("the 12-page PDF: Fit width, search total 1 → 2 of 14 by keyboard, page 3 in the pages panel, zoom steps and [ / ]", async ({
  browser,
}, info) => {
  test.setTimeout(180_000);
  const mobile = info.project.name === "mobile";
  await seedSandboxFiles(nova.id, [{ path: "reports/q3-report.pdf", bytes: twelvePagePdf() }]);
  const page = await signIn(browser, info.project.name);
  // The PDF's bytes are held until the loading screen is reviewed, then they flow.
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/sandbox/files/download**", async (route) => {
    await held;
    await route.continue();
  });
  const viewer = await openFile(page, "sandbox", "reports/q3-report.pdf", "pdf");
  const pdf = viewer.getByTestId("pdf-viewer");
  await expect(viewer.getByTestId("pdf-loading")).toBeVisible({ timeout: 20_000 });
  await reviewScreen(page, "0725-pdf-loading", ON_VIEWER);
  release();
  const pages = pdf.getByRole("group", { name: "Pages of q3-report.pdf" });
  const pageInput = pdf.getByTestId("pdf-page-input");
  const zoom = pdf.getByTestId("pdf-zoom");
  await expect(pageInput).toBeEnabled({ timeout: 20_000 });
  await expect(pageInput).toHaveValue("1");
  await expect(pageInput).toHaveAccessibleName("Page number, 12 pages");
  await expect(zoom).toHaveText("Fit width");
  await expect(pdf.getByText(mobile ? "/ 12" : "of 12", { exact: true })).toBeVisible();
  await expect(viewer.getByTestId("pdf-loading")).toHaveCount(0);
  await expect(pdf.locator(".pdfViewer canvas").first()).toBeVisible({ timeout: 20_000 });
  await reviewScreen(page, "0725-pdf", ON_VIEWER);

  // ---- ⌘/Ctrl+F from the pages area opens the search; Enter / Shift+Enter step; Escape clears
  await pages.focus();
  await page.keyboard.press("ControlOrMeta+f");
  const search = pdf.getByTestId("pdf-search");
  await expect(search).toBeFocused();
  await search.fill("total");
  const count = pdf.getByTestId("pdf-match-count");
  await expect(count).toHaveText("1 of 14", { timeout: 20_000 });
  await search.press("Enter");
  await expect(count).toHaveText("2 of 14");
  await reviewScreen(page, "0725-pdf-search", ON_VIEWER);
  await search.press("Shift+Enter");
  await expect(count).toHaveText("1 of 14");
  await search.press("Escape");
  await expect(count).toHaveText("");
  await expect(pages).toBeFocused();
  if (!mobile) await expect(search).toHaveValue("");

  // ---- Jump to page 3; from 1440 the pages panel marks it current
  await pageInput.fill("3");
  await pageInput.press("Enter");
  await expect(pageInput).toHaveValue("3");
  if (!mobile) {
    const toggle = pdf.getByTestId("pdf-pages-toggle");
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
    const panel = pdf.getByTestId("pdf-pages");
    await expect(panel).toBeVisible();
    await expect(panel.getByRole("button", { name: "Page 3" })).toHaveAttribute("aria-current", "page");
    await expect(panel.locator('[aria-current="page"]')).toHaveCount(1);
    await reviewScreen(page, "0725-pdf-pages", ON_VIEWER);
  } else {
    await expect(pdf.getByTestId("pdf-pages-toggle")).toBeHidden();
  }

  // ---- Zoom steps (the buttons from 560, the keyboard on a phone) and the zoom menu
  if (!mobile) {
    await pdf.getByRole("button", { name: "Zoom in" }).click();
    await expect(zoom).toHaveText(/^\d+%$/u);
    const zoomedIn = Number.parseInt((await zoom.textContent()) ?? "", 10);
    await pdf.getByRole("button", { name: "Zoom out" }).click();
    await expect(zoom).toHaveText(/^\d+%$/u);
    expect(Number.parseInt((await zoom.textContent()) ?? "", 10)).toBeLessThan(zoomedIn);
  } else {
    await expect(pdf.getByRole("button", { name: "Zoom in" })).toBeHidden();
    await pages.focus();
    await page.keyboard.press("ControlOrMeta+Equal");
    await expect(zoom).toHaveText(/^\d+%$/u);
    await page.keyboard.press("ControlOrMeta+0");
    await expect(zoom).toHaveText("Fit width");
  }
  await zoom.click();
  const menu = page.getByTestId("pdf-zoom-menu");
  await expect(menu).toBeVisible();
  // On a phone the pages screen is the zoom menu's sheet over page 3.
  if (mobile)
    await reviewScreen(page, "0725-pdf-pages", { root: '[data-testid="pdf-zoom-menu"]', touch: menu });
  await menu.getByText("Fit page", { exact: true }).click();
  await expect(zoom).toHaveText("Fit page");
  await zoom.click();
  await page.getByTestId("pdf-zoom-menu").getByText("Fit width", { exact: true }).click();
  await expect(zoom).toHaveText("Fit width");
  await expect(pageInput).toHaveValue("3");
  await expect(pages.locator('.page[data-page-number="3"]')).toBeInViewport();

  // ---- `]` / `[` move pages while the pages area has focus
  await pages.focus();
  await page.keyboard.press("]");
  await expect(pageInput).toHaveValue("4");
  await page.keyboard.press("[");
  await page.keyboard.press("[");
  await expect(pageInput).toHaveValue("2");
});

test("a password PDF refuses a wrong password and opens with the right one; a broken PDF offers Download", async ({
  browser,
}, info) => {
  test.setTimeout(150_000);
  await seedSandboxFiles(nova.id, [
    { path: "reports/locked.pdf", bytes: passwordPdf(PDF_PASSWORD) },
    { path: "reports/broken.pdf", bytes: brokenPdf() },
  ]);
  const page = await signIn(browser, info.project.name);

  const locked = await openFile(page, "sandbox", "reports/locked.pdf", "pdf");
  const card = locked.getByTestId("pdf-password");
  await expect(card).toBeVisible({ timeout: 20_000 });
  await expect(card.getByRole("heading", { name: "This PDF needs a password" })).toBeVisible();
  const field = card.getByLabel("Password");
  await expect(field).toBeFocused();
  await field.fill("tulip-17");
  await card.getByRole("button", { name: "Open" }).click();
  const wrong = locked.getByTestId("pdf-password");
  await expect(wrong.getByText("That password didn't work. Try again.")).toBeVisible({ timeout: 20_000 });
  await reviewScreen(page, "0725-pdf-password", ON_VIEWER);
  await wrong.getByLabel("Password").fill(PDF_PASSWORD);
  await wrong.getByRole("button", { name: "Open" }).click();
  await expect(locked.getByTestId("pdf-password")).toHaveCount(0, { timeout: 20_000 });
  await expect(locked.getByTestId("pdf-page-input")).toHaveValue("1");
  await expect(locked.getByTestId("pdf-page-input")).toHaveAccessibleName("Page number, 1 pages");
  await expect(locked.locator(".textLayer").first()).toContainText("Confidential plan", { timeout: 20_000 });

  const broken = await openFile(page, "sandbox", "reports/broken.pdf", "pdf");
  const state = broken.getByTestId("pdf-broken");
  await expect(state).toBeVisible({ timeout: 20_000 });
  await expect(state).toContainText("This PDF can't be opened");
  await expect(state).toContainText("It may be damaged or use a format the viewer doesn't support.");
  await expect(state.getByRole("button", { name: "Download" })).toBeVisible();
  await reviewScreen(page, "0725-pdf-broken", ON_VIEWER);
});

test("a PDF whose OpenAction runs JavaScript renders and does nothing: its beacon counts 0 hits", async ({
  browser,
}, info) => {
  test.setTimeout(150_000);
  await seedSandboxFiles(nova.id, [{ path: "reports/scripted.pdf", bytes: openActionJsPdf() }]);
  await resetBeacons();
  const page = await signIn(browser, info.project.name);
  const viewer = await openFile(page, "sandbox", "reports/scripted.pdf", "pdf");
  await expect(viewer.getByTestId("pdf-page-input")).toBeEnabled({ timeout: 20_000 });
  await expect(viewer.locator(".textLayer").first()).toContainText("Scripting test", { timeout: 20_000 });
  await expect(viewer.locator(".pdfViewer canvas").first()).toBeVisible();
  await page.waitForTimeout(2_000);
  expect(await beaconHits(PDF_JS_BEACON), "requests from the PDF's scripts").toBe(0);
});

test("an image opens fitted with View full screen; the lightbox steps through the folder's images with the file menu", async ({
  browser,
}, info) => {
  test.setTimeout(150_000);
  await seedSandboxFiles(
    nova.id,
    PHOTOS.map((p) => ({ path: p.path, bytes: photo(p.color) })),
  );
  const page = await signIn(browser, info.project.name);
  const viewer = await openFile(page, "sandbox", "photos/1-dawn.png", "image");
  const body = viewer.getByTestId("image-body");
  const full = body.getByRole("button", { name: "View 1-dawn.png full screen" });
  await expect(full).toBeVisible();
  const img = full.getByRole("img", { name: "1-dawn.png" });
  await expect(img).toBeVisible();
  // Fitted: the image never overflows its pane.
  const [imgBox, bodyBox] = await Promise.all([img.boundingBox(), body.boundingBox()]);
  expect(imgBox && bodyBox && imgBox.width <= bodyBox.width && imgBox.height <= bodyBox.height).toBe(true);
  // From 1440 the viewer pane beside the list; on a phone the viewer is the whole screen.
  await reviewScreen(page, "0725-image", ON_VIEWER);

  await full.click();
  const lightbox = page.getByTestId("lightbox");
  await expect(lightbox).toBeVisible();
  await expect(lightbox).toHaveAccessibleName("1-dawn.png");
  await expect(lightbox.getByText(/^1 of 3/u)).toBeVisible();
  const next = lightbox.getByTestId("lightbox-next");
  await expect(next).toBeVisible();
  await expect(lightbox.getByTestId("lightbox-prev")).toBeVisible();
  await next.click();
  await expect(lightbox).toHaveAccessibleName("2-noon.png");
  await expect(lightbox.getByText(/^2 of 3/u)).toBeVisible();
  await next.click();
  await expect(lightbox).toHaveAccessibleName("3-dusk.png");

  const menuButton = lightbox.getByTestId("lightbox-menu");
  await expect(menuButton).toHaveAccessibleName("File actions");
  await menuButton.click();
  const menu = page.getByTestId("file-action-menu").filter({ visible: true }).first();
  await expect(menu).toBeVisible();
  await expect(menu).toHaveAttribute("data-root", "sandbox");
  await reviewScreen(page, "0725-lightbox", { root: '[data-testid="lightbox"]', touch: lightbox });
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await page.keyboard.press("Escape");
  await expect(lightbox).toBeHidden();
  await expect(viewer.getByTestId("image-body")).toBeVisible();
});
