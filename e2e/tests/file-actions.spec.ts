import { randomUUID } from "node:crypto";
import {
  type APIRequestContext,
  type BrowserContext,
  expect,
  type Locator,
  type Page,
  test,
} from "@playwright/test";
import { apiAs, BASE_URL, createChannel, openAs, SAM } from "../support/actors";
import {
  filesUrl,
  fillSavedQuota,
  openFileMenu,
  seedChatAttachment,
  seedSandboxFiles,
  seedSavedFile,
  treeRow,
} from "../support/agent-files";
import {
  type AgentRef,
  agentReply,
  freshNamedAgent,
  messagesOf,
  reviewScreen,
  samApi,
  startCell,
  waitAgentMessages,
} from "../support/agent-section";
import { captureHeld } from "../support/approvals-notices";
import { waitBotReady } from "../support/automations";
import { cellToken, openPersonalAgentChat } from "../support/bot-tools";
import { postAs } from "../support/chat";
import type { FakeCellPlugin, MentionPayload } from "../support/fake-cell-plugin";
import { mockup } from "../support/files";
import { memoryScopes, putMemoryFile } from "../support/memory";
import { twelvePagePdf } from "../support/pdf-fixtures";
import { enableBotSandbox, enableSandboxOrg, resume } from "../support/sandbox";
import { ADMIN } from "./env";

/**
 * File actions end to end (07.25-38; AGS3-02, AGS3-06, AGS3-07, AGS3-08; D-05, D-06, D-07, D-19…D-22, D-30, D-32, D-41,
 * D-43, D-44). On the isolated stack, Sam's personal agent Nova (recreated by every test) holds chat files, Saved files,
 * a memory file and sandbox files, all seeded through the API and the fake sandboxd. Covered: the one action menu on
 * every root with its disabled reasons (a sheet at 390); the Saved dialogs (rename with the live "already here" error,
 * move into a new folder, delete after the confirmation), each change in the tree at once and in the API; Save to memory
 * (and memory refusing a secret); Send to a chat (the copy waits in the composer until Send); the Saved quota (amber
 * from 90 %, the bytes refusal over the limit); Ask from Files and from the viewer dialog, answered by the fake cell
 * through `ocw_attachment_read`; and bot files (`ocw_file_send`, `ocw_sandbox_share`) shown like a person's. The 12
 * review screens are taken at 390 and 1440 in light and dark (`0725-*`, AGS3-08).
 */

test.describe.configure({ mode: "serial" });

const NOTES = "Meeting notes\n\nShip Files on Friday. Budget review next week.\n";
const BUDGET = "item,amount\nlaptops,4200\ndesks,1300\n";
const BRIEF = "Project brief\n\nThe chat file Sam sent Nova on Monday.\n";
const PLAN = "# Q3 plan\n\nThree goals for the quarter.\n";
const SUMMARY = "# Sandbox summary\n\nWritten by Nova in its sandbox.\n";
/** A made-up key in the detector's shape (never a real credential), split so no scanner reads it as one. */
const MADE_UP_KEY = ["sk", "ant", "api03", "Fq2Wn8Lp4Zr6Tx1Mc9Vb3Hd7Kj5"].join("-");

const text = (s: string) => Buffer.from(s, "utf8");
const TXT = "text/plain";

/** The mention fields this spec reads (plan 29's `aboutFile`). */
type AboutFileView = { root: string; name: string; attachmentId?: string };
type MentionWithFile = MentionPayload & { aboutFile?: AboutFileView };

let sam: APIRequestContext;
let samId: string;
let admin: APIRequestContext;
let cell: FakeCellPlugin | null = null;
let sandboxWasOn = false;
const asked: AboutFileView[] = [];
const open: BrowserContext[] = [];

test.beforeAll(async () => {
  test.skip(!cellToken(), "OCW_CELL_TOKEN is not configured");
  const s = await samApi();
  sam = s.sam;
  samId = s.samId;
  admin = await apiAs(ADMIN);
  const settings = await admin.get("/api/v1/sandbox/settings");
  sandboxWasOn =
    settings.ok() && ((await settings.json()) as { settings: { enabled: boolean } }).settings.enabled;
  await enableSandboxOrg(admin);
  await resume(admin);
  // The persona reads the file a question is about through the decided tool (D-19, D-30); every other turn answers
  // with `agentReply`, and a message's `[[call …]]` directives run as written.
  cell = await startCell({
    toolCallsFor: (m) => {
      const about = (m as MentionWithFile).aboutFile;
      if (!about) return [];
      asked.push(about);
      return about.attachmentId
        ? [{ tool: "ocw_attachment_read", args: { attachmentId: about.attachmentId } }]
        : [];
    },
    replyText: (m) =>
      (m as MentionWithFile).aboutFile ? "I read it with ocw_attachment_read." : agentReply(m),
  });
});

test.afterAll(async () => {
  for (const c of open.splice(0)) await c.close();
  await cell?.stop();
  if (admin && !sandboxWasOn) await enableSandboxOrg(admin, false);
  await admin?.dispose();
  await sam?.dispose();
});

// ---------------------------------------------------------------- seeding

/** Deletes every Saved file of Sam's (Saved is per person, across agents and tests). */
async function clearSaved(): Promise<void> {
  const res = await sam.get("/api/v1/me/saved-files");
  expect(res.ok(), `GET /me/saved-files: ${res.status()}`).toBe(true);
  for (const f of ((await res.json()) as { items: Array<{ id: string }> }).items) {
    const del = await sam.delete(`/api/v1/me/saved-files/${f.id}`);
    expect(del.ok(), `delete Saved ${f.id}: ${del.status()}`).toBe(true);
  }
}

/** Sam's Saved files as the API lists them. */
async function savedList(): Promise<Array<{ id: string; name: string; folder: string }>> {
  const res = await sam.get("/api/v1/me/saved-files");
  expect(res.ok(), `GET /me/saved-files: ${res.status()}`).toBe(true);
  return ((await res.json()) as { items: Array<{ id: string; name: string; folder: string }> }).items;
}

/** Nova recreated (no chats, files or memory from an earlier test), ready on the fake cell; Saved emptied. */
/**
 * 07.26 (D-01, D-44): a new personal agent starts its onboarding interview by itself. This spec is not about the
 * interview, so the owner skips it right after creating the agent (`POST /agents/:id/onboarding { action: "skip" }`):
 * the start job then finds no running interview and posts nothing in the first chat.
 */
async function skipInterview(api: APIRequestContext, agentId: string): Promise<void> {
  const res = await api.post(`/api/v1/agents/${agentId}/onboarding`, { data: { action: "skip" } });
  expect(res.ok(), `skip the interview: ${res.status()}`).toBe(true);
  expect(((await res.json()) as { status: string | null }).status).toBe("skipped");
}

async function freshNova(): Promise<AgentRef> {
  await clearSaved();
  const nova = await freshNamedAgent(sam, samId, "Nova", "rose");
  await skipInterview(sam, nova.id);
  await waitBotReady(sam, nova.id);
  return nova;
}

/** Sam's private memory scope with `agent` (created on first use), and its id. */
async function personalScopeWith(agent: AgentRef): Promise<string> {
  const scopes = (await memoryScopes(sam)) as Array<{ id: string; kind: string; agentId?: string | null }>;
  const found = scopes.find((s) => s.kind === "personal" && s.agentId === agent.id);
  if (found) return found.id;
  const res = await sam.post("/api/v1/memory/scopes", { data: { kind: "personal", agentId: agent.id } });
  expect(res.ok(), `ensure the personal scope with ${agent.name}: ${res.status()}`).toBe(true);
  return ((await res.json()) as { id: string }).id;
}

/** The paths of the memory scope's files. */
async function memoryPaths(scopeId: string): Promise<string[]> {
  const res = await sam.get(`/api/v1/memory/scopes/${scopeId}/files`);
  expect(res.ok(), `list memory ${scopeId}: ${res.status()}`).toBe(true);
  return ((await res.json()) as { files: Array<{ path: string }> }).files.map((f) => f.path);
}

/** Nova's sandbox on (organization switch done in beforeAll), holding `files`. */
async function sandboxWith(nova: AgentRef, files: Array<{ path: string; bytes: Buffer | string }>) {
  await enableBotSandbox(sam, nova.id, { sandbox: true });
  await seedSandboxFiles(nova.id, files);
}

/** Sam's own messages in a conversation (a channel's system lines left out), oldest first, with their files. */
async function samMessages(
  conversationId: string,
): Promise<Array<{ body: string; attachments?: Array<{ filename: string }> }>> {
  const res = await sam.get(`/api/v1/conversations/${conversationId}/messages?limit=50`);
  expect(res.ok(), `messages of ${conversationId}: ${res.status()}`).toBe(true);
  const { messages } = (await res.json()) as {
    messages: Array<{
      authorId?: string | null;
      authorKind: string;
      body: string;
      attachments?: Array<{ filename: string }>;
    }>;
  };
  return messages.filter((m) => m.authorKind === "user" && m.authorId === samId);
}

/** A private channel with Sam in it (the admin creates it), and its id and name. */
async function channelWithSam(prefix: string): Promise<{ id: string; name: string }> {
  const name = `${prefix}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
  const id = await createChannel(admin, name, "private");
  const added = await admin.post(`/api/v1/channels/${id}/members`, { data: { kind: "user", id: samId } });
  expect(added.ok(), `add Sam to ${name}: ${added.status()}`).toBe(true);
  return { id, name };
}

// ---------------------------------------------------------------- the page

const isMobile = (project: string) => project === "mobile";

async function signIn(browser: Parameters<typeof openAs>[0], project: string): Promise<Page> {
  const s = await openAs(browser, SAM, project);
  open.push(s.context);
  return s.page;
}

/** Opens a Files URL and waits for the file in the viewer. */
async function openFile(page: Page, url: string): Promise<Locator> {
  await page.goto(`${BASE_URL}${url}`);
  const viewer = page.locator('[data-testid="file-viewer"][data-host="files"]');
  await expect(viewer).toBeVisible({ timeout: 20_000 });
  return viewer;
}

/** The menu item `id` of an open file menu is disabled and says `reason` (its second line and its description). */
async function expectDisabled(menu: Locator, id: string, reason: string): Promise<void> {
  const item = menu.getByTestId(`file-action-${id}`);
  await expect(item).toBeVisible();
  await expect(item).toHaveAttribute("aria-disabled", "true");
  await expect(item).toContainText(reason);
  await expect(item).toHaveAccessibleDescription(reason);
}

async function expectEnabled(menu: Locator, id: string): Promise<void> {
  const item = menu.getByTestId(`file-action-${id}`);
  await expect(item).toBeVisible();
  await expect(item).not.toHaveAttribute("aria-disabled", "true");
}

/** Below 640 the menu is the bottom sheet titled with the file name; from 640 a dropdown. */
async function expectMenuSurface(page: Page, mobile: boolean, name: string): Promise<void> {
  const surface = page.getByTestId("file-action-surface");
  if (mobile) {
    await expect(surface).toHaveAttribute("data-surface", "sheet");
    await expect(surface.getByRole("heading", { name })).toBeVisible();
  } else {
    await expect(surface).not.toHaveAttribute("data-surface", "sheet");
    await expect(
      page
        .getByRole("region", { name: `Actions for ${name}`, exact: true })
        .getByTestId("file-action-surface"),
    ).toBeVisible();
  }
}

async function closeMenu(page: Page): Promise<void> {
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("file-action-surface")).toBeHidden();
}

/** Runs one menu item of the open file's header menu. */
async function runFromViewer(page: Page, viewer: Locator, id: string): Promise<void> {
  const menu = await openFileMenu(page, viewer);
  await menu.getByTestId(`file-action-${id}`).click();
}

/** The Saved limit as the refusal names it: binary units, one decimal at most ("1 GB", "1.5 GB"), like the web. */
function limitWords(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${unit === 0 ? Math.round(value) : value.toFixed(1).replace(/\.0$/, "")} ${units[unit]}`;
}

function toast(page: Page, message: string | RegExp): Locator {
  return page.locator("[data-sonner-toast]").filter({ hasText: message });
}

/** One row of the desktop tree by root, kind and ref. */
function treeNode(page: Page, root: string, kind: string, ref: string): Locator {
  return page.locator(
    `[data-testid="files-tree-row"][data-root="${root}"][data-kind="${kind}"][data-ref="${ref}"]`,
  );
}

/** One row of the phone level by root, kind and ref. */
function levelRow(page: Page, root: string, kind: string, ref: string): Locator {
  return page.locator(
    `[data-testid="files-level-row"][data-root="${root}"][data-kind="${kind}"][data-ref="${ref}"]`,
  );
}

async function expand(row: Locator): Promise<void> {
  await expect(row).toBeVisible();
  if ((await row.getAttribute("aria-expanded")) !== "true") await row.click();
  await expect(row).toHaveAttribute("aria-expanded", "true");
}

/**
 * Keeps a toast on screen while the phone moves to another level: the page clock (installed before navigation) pauses,
 * and zero-delay timers run on a `MessageChannel` turn so the page keeps rendering; `captureHeld` then pauses again,
 * restores the page's own `setTimeout` and resumes the clock.
 */
async function holdToasts(page: Page): Promise<void> {
  const now = await page.evaluate(() => Date.now());
  await page.clock.pauseAt(now + 100);
  await page.evaluate(() => {
    const w = window as unknown as {
      setTimeout: typeof setTimeout;
      __ocwPausedSetTimeout?: typeof setTimeout;
    };
    if (w.__ocwPausedSetTimeout) return;
    const paused = w.setTimeout;
    w.__ocwPausedSetTimeout = paused;
    w.setTimeout = ((cb: TimerHandler, ms?: number, ...args: unknown[]) => {
      if (typeof cb === "function" && !(Number(ms) > 0)) {
        const channel = new MessageChannel();
        channel.port1.onmessage = () => {
          channel.port1.close();
          (cb as (...a: unknown[]) => void)(...args);
        };
        channel.port2.postMessage(null);
        return 0;
      }
      return paused(cb, ms, ...args);
    }) as typeof setTimeout;
  });
}

// ---------------------------------------------------------------- (a) the menu on every root

test("the one menu shows each root's items: In chats and sandbox files say why they can't change, Saved can, memory copies its path", async ({
  browser,
}, info) => {
  test.setTimeout(180_000);
  const mobile = isMobile(info.project.name);
  const nova = await freshNova();
  const { attachmentId } = await seedChatAttachment(sam, nova.dmId, {
    name: "brief.txt",
    bytes: text(BRIEF),
    contentType: TXT,
  });
  const notes = await seedSavedFile(admin, SAM, { name: "notes.txt", bytes: text(NOTES), contentType: TXT });
  const scopeId = await personalScopeWith(nova);
  await putMemoryFile(sam, scopeId, "notes/plan.md", PLAN);
  await sandboxWith(nova, [{ path: "reports/summary.md", bytes: SUMMARY }]);

  const page = await signIn(browser, info.project.name);

  // ---- In chats: part of a message, so Rename…, Move… and Delete… say so; Save to Files is offered
  let viewer = await openFile(page, filesUrl(nova.id, "uploads", attachmentId));
  await expect(viewer).toHaveAttribute("data-root", "attachment");
  let menu = await openFileMenu(page, viewer);
  await expect(menu).toHaveAttribute("data-root", "attachment");
  await expectMenuSurface(page, mobile, "brief.txt");
  for (const id of ["rename", "move", "delete"]) await expectDisabled(menu, id, "Part of a message.");
  await expectEnabled(menu, "save");
  await expectEnabled(menu, "send");
  await reviewScreen(page, "0725-menu", { touch: '[data-testid="file-action-menu"]' });
  await closeMenu(page);

  // ---- Sandbox: neither saved nor sent from here, both reasons name Nova
  viewer = await openFile(page, filesUrl(nova.id, "sandbox", "reports/summary.md"));
  await expect(viewer).toHaveAttribute("data-root", "sandbox");
  menu = await openFileMenu(page, viewer);
  await expect(menu).toHaveAttribute("data-root", "sandbox");
  await expectMenuSurface(page, mobile, "summary.md");
  await expectDisabled(menu, "save", "Only chat files can be saved here. Ask Nova to send it in a chat.");
  await expectDisabled(menu, "send", "Only chat and saved files can be sent. Ask Nova to send it in a chat.");
  await reviewScreen(page, "0725-menu-sandbox", { touch: '[data-testid="file-action-menu"]' });
  await closeMenu(page);

  // ---- Saved: Sam's own file, so it changes and sends; it is already saved (no Save to Files)
  viewer = await openFile(page, filesUrl(nova.id, "saved", notes.id));
  menu = await openFileMenu(page, viewer);
  await expect(menu).toHaveAttribute("data-root", "saved");
  for (const id of ["rename", "move", "delete", "send"]) await expectEnabled(menu, id);
  await expect(menu.getByTestId("file-action-save")).toHaveCount(0);
  await closeMenu(page);

  // ---- Memory: Copy path; never saved anywhere; sending says how to share it instead
  viewer = await openFile(page, filesUrl(nova.id, "memory", `${scopeId}/notes/plan.md`));
  menu = await openFileMenu(page, viewer);
  await expect(menu).toHaveAttribute("data-root", "memory");
  await expectEnabled(menu, "copy-path");
  await expect(menu.getByTestId("file-action-save")).toHaveCount(0);
  await expect(menu.getByTestId("file-action-memory")).toHaveCount(0);
  await expectDisabled(menu, "send", "Memory files can't be sent. Open it and copy the text.");
  await closeMenu(page);
});

// ---------------------------------------------------------------- (b) rename

test("renaming a Saved file shows the live already-here error, then renames it in the tree and the API", async ({
  browser,
}, info) => {
  test.setTimeout(150_000);
  const mobile = isMobile(info.project.name);
  const nova = await freshNova();
  const notes = await seedSavedFile(admin, SAM, { name: "notes.txt", bytes: text(NOTES), contentType: TXT });
  await seedSavedFile(admin, SAM, { name: "budget.csv", bytes: text(BUDGET), contentType: "text/csv" });

  const page = await signIn(browser, info.project.name);
  const viewer = await openFile(page, filesUrl(nova.id, "saved", notes.id));
  await runFromViewer(page, viewer, "rename");
  const dialog = page.getByTestId("file-rename-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("heading", { name: "Rename “notes.txt”" })).toBeVisible();
  const field = dialog.getByLabel("Name");
  // The stem is selected, so typing replaces "notes" and keeps the extension.
  await expect(field).toBeFocused();
  expect(
    await field.evaluate((el) => [
      (el as HTMLInputElement).selectionStart,
      (el as HTMLInputElement).selectionEnd,
    ]),
  ).toEqual([0, 5]);

  // ---- A name already in the folder: the live error, and Rename can't be pressed
  await field.fill("budget.csv");
  const error = dialog.getByRole("alert");
  await expect(error).toHaveText("A file with this name is already here.");
  await expect(field).toHaveAttribute("aria-invalid", "true");
  const rename = dialog.getByRole("button", { name: "Rename", exact: true });
  await expect(rename).toBeDisabled();
  await reviewScreen(page, "0725-rename", { touch: '[data-testid="file-rename-dialog"]' });

  // ---- A free name renames it: toast, the viewer and the tree follow, the API agrees
  await field.fill("meeting-notes.txt");
  await expect(error).toBeHidden();
  await rename.click();
  await expect(dialog).toBeHidden();
  await expect(toast(page, "Renamed to “meeting-notes.txt”")).toBeVisible();
  await expect(viewer.getByTestId("file-viewer-name")).toHaveText("meeting-notes.txt");
  if (!mobile) await expect(treeRow(page, "saved", notes.id)).toContainText("meeting-notes.txt");
  else {
    await page.getByRole("link", { name: "Back to Saved", exact: true }).click();
    await expect(levelRow(page, "saved", "file", notes.id)).toContainText("meeting-notes.txt");
  }
  const res = await sam.get(`/api/v1/me/saved-files/${notes.id}`);
  expect(res.ok()).toBe(true);
  expect(((await res.json()) as { name: string }).name).toBe("meeting-notes.txt");
});

// ---------------------------------------------------------------- (c) move

test("moving a Saved file into a new folder through the folder picker shows it under contracts/2026", async ({
  browser,
}, info) => {
  test.setTimeout(150_000);
  const mobile = isMobile(info.project.name);
  const nova = await freshNova();
  const notes = await seedSavedFile(admin, SAM, { name: "notes.txt", bytes: text(NOTES), contentType: TXT });
  await seedSavedFile(admin, SAM, {
    name: "old.pdf",
    bytes: twelvePagePdf(),
    contentType: "application/pdf",
    folder: "contracts/",
  });

  const page = await signIn(browser, info.project.name);
  const viewer = await openFile(page, filesUrl(nova.id, "saved", notes.id));
  await runFromViewer(page, viewer, "move");
  const dialog = page.getByTestId("file-move-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("heading", { name: "Move “notes.txt”" })).toBeVisible();
  await expect(dialog).toContainText("Pick a folder in Saved.");
  const picker = dialog.getByTestId("folder-picker");
  const row = (folder: string) =>
    picker.locator(`[data-testid="folder-picker-row"][data-folder="${folder}"]`);
  // The file's own folder (the Saved root) is the current one: Move here waits for another folder.
  await expect(row("")).toContainText("(current)");
  const moveHere = dialog.getByRole("button", { name: "Move here" });
  await expect(moveHere).toBeDisabled();

  // ---- contracts → New folder 2026 (exists once the file moves in)
  await row("contracts/").click();
  await expect(row("contracts/")).toHaveAttribute("data-selected", "true");
  await dialog.getByRole("button", { name: "New folder" }).click();
  const folderName = dialog.getByPlaceholder("Folder name");
  await expect(folderName).toBeFocused();
  await folderName.fill("2026");
  await reviewScreen(page, "0725-move", { touch: '[data-testid="file-move-dialog"]' });
  await dialog.getByRole("button", { name: "Add", exact: true }).click();
  await expect(row("contracts/2026/")).toHaveAttribute("data-selected", "true");
  await expect(moveHere).toBeEnabled();
  await moveHere.click();
  await expect(dialog).toBeHidden();
  await expect(toast(page, "Moved to Saved › contracts › 2026")).toBeVisible();

  // ---- The API and the tree agree
  await expect
    .poll(async () => (await savedList()).find((f) => f.id === notes.id)?.folder)
    .toBe("contracts/2026/");
  if (!mobile) {
    await expand(treeNode(page, "saved", "folder", "contracts/"));
    await expand(treeNode(page, "saved", "folder", "contracts/2026/"));
    await expect(treeRow(page, "saved", notes.id)).toBeVisible();
  } else {
    await page.goto(`${BASE_URL}${filesUrl(nova.id, "saved", "contracts/2026/")}`);
    await expect(levelRow(page, "saved", "file", notes.id)).toBeVisible({ timeout: 15_000 });
  }
});

// ---------------------------------------------------------------- (d) delete

test("deleting a Saved file asks first, then it leaves the tree and the API answers 404", async ({
  browser,
}, info) => {
  test.setTimeout(150_000);
  const mobile = isMobile(info.project.name);
  const nova = await freshNova();
  const notes = await seedSavedFile(admin, SAM, { name: "notes.txt", bytes: text(NOTES), contentType: TXT });
  const budget = await seedSavedFile(admin, SAM, {
    name: "budget.csv",
    bytes: text(BUDGET),
    contentType: "text/csv",
  });

  const page = await signIn(browser, info.project.name);
  const viewer = await openFile(page, filesUrl(nova.id, "saved", budget.id));
  await runFromViewer(page, viewer, "delete");
  const dialog = page.getByTestId("file-delete-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("heading", { name: "Delete “budget.csv”?" })).toBeVisible();
  await expect(dialog).toContainText(
    "It's removed from your saved files. The message it came from keeps its copy. This can't be undone.",
  );
  // Cancel has the first focus, never the destructive button.
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
  await reviewScreen(page, "0725-delete", { touch: '[data-testid="file-delete-dialog"]' });

  await dialog.getByTestId("file-delete-confirm").click();
  await expect(dialog).toBeHidden();
  await expect(toast(page, "Deleted “budget.csv”")).toBeVisible();
  // The file leaves the URL: its folder (Saved) opens, the file gone from the tree (1440) or the level (390).
  await expect(page).toHaveURL(`${BASE_URL}${filesUrl(nova.id, "saved")}`);
  await expect(page.locator('[data-testid="file-viewer"][data-host="files"]')).toHaveCount(0);
  if (!mobile) {
    await expect(treeRow(page, "saved", budget.id)).toHaveCount(0);
    await expect(treeNode(page, "saved", "file", notes.id)).toBeVisible();
  } else {
    await expect(page.getByTestId("files-level")).toHaveAttribute("data-level", "group:saved");
    await expect(levelRow(page, "saved", "file", budget.id)).toHaveCount(0);
    await expect(levelRow(page, "saved", "file", notes.id)).toBeVisible();
  }
  expect((await sam.get(`/api/v1/me/saved-files/${budget.id}`)).status()).toBe(404);
});

// ---------------------------------------------------------------- (e) Save to memory

test("Save to memory writes notes.md into Sam's personal memory; a file holding a secret is refused with its red strip", async ({
  browser,
}, info) => {
  test.setTimeout(150_000);
  const nova = await freshNova();
  const notes = await seedSavedFile(admin, SAM, { name: "notes.txt", bytes: text(NOTES), contentType: TXT });
  const token = await seedSavedFile(admin, SAM, {
    name: "token.txt",
    bytes: text(`Deploy notes\n\nAPI token ${MADE_UP_KEY}\n`),
    contentType: TXT,
  });

  const page = await signIn(browser, info.project.name);
  let viewer = await openFile(page, filesUrl(nova.id, "saved", notes.id));
  await runFromViewer(page, viewer, "memory");
  let dialog = page.getByTestId("file-memory-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("heading", { name: "Save to memory" })).toBeVisible();
  await expect(dialog).toContainText("Saved in your personal memory. Only you can see this. Admins can't.");
  const picker = dialog.getByTestId("folder-picker");
  await expect(picker.locator('[data-testid="folder-picker-row"][data-folder=""]')).toContainText("Personal");
  await expect(dialog.getByLabel("Name")).toHaveValue("notes.md");
  await expect(dialog).toContainText("Memory files are Markdown. The text is saved as is.");
  await reviewScreen(page, "0725-save-memory", { touch: '[data-testid="file-memory-dialog"]' });

  await dialog.getByRole("button", { name: "Save to memory" }).click();
  await expect(dialog).toBeHidden();
  await expect(toast(page, "Saved to your memory as “notes.md”")).toBeVisible();
  const scopeId = await personalScopeWith(nova);
  expect(await memoryPaths(scopeId)).toContain("notes.md");

  // ---- Memory refuses a secret: the red strip in the dialog, nothing written
  viewer = await openFile(page, filesUrl(nova.id, "saved", token.id));
  await runFromViewer(page, viewer, "memory");
  dialog = page.getByTestId("file-memory-dialog");
  await expect(dialog.getByLabel("Name")).toHaveValue("token.md");
  await dialog.getByRole("button", { name: "Save to memory" }).click();
  const strip = dialog.getByTestId("file-memory-secret");
  await expect(strip).toBeVisible();
  await expect(strip).toHaveAttribute("role", "alert");
  await expect(strip).toContainText("This looks like a secret on line 3.");
  await expect(strip).toContainText("Secrets can't be stored in memory. Remove it first.");
  expect(await strip.textContent()).not.toContain(MADE_UP_KEY);
  await expect(dialog).toBeVisible();
  expect(await memoryPaths(scopeId)).not.toContain("token.md");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();
});

// ---------------------------------------------------------------- (f) Send to a chat

test("Send to a chat puts a copy in the picked chat's composer and nothing is posted until Sam presses Send", async ({
  browser,
}, info) => {
  test.setTimeout(150_000);
  const nova = await freshNova();
  const notes = await seedSavedFile(admin, SAM, { name: "notes.txt", bytes: text(NOTES), contentType: TXT });
  const drop = await channelWithSam("file-drop");

  const page = await signIn(browser, info.project.name);
  const viewer = await openFile(page, filesUrl(nova.id, "saved", notes.id));
  await runFromViewer(page, viewer, "send");
  const dialog = page.getByTestId("file-send-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("heading", { name: "Send to a chat" })).toBeVisible();
  await expect(dialog).toContainText("It's added to a message you can still edit before sending.");
  const search = dialog.getByRole("combobox", { name: "Search chats and people" });
  await expect(search).toBeFocused();
  // Part of the channel's name narrows the list to it.
  await search.fill(drop.name.slice(-9));
  const targets = dialog.getByTestId("send-target");
  await expect(targets).toHaveCount(1, { timeout: 15_000 });
  await expect(targets.first()).toHaveAttribute("data-kind", "channel");
  await expect(targets.first()).toContainText(`# ${drop.name}`);
  await reviewScreen(page, "0725-send-to-chat", { touch: '[data-testid="file-send-dialog"]' });

  await targets.first().click();
  await expect(dialog).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`/chat/${drop.id}`), { timeout: 15_000 });
  const tray = page.getByTestId("attachment-tray");
  await expect(tray.getByTestId("attachment-item")).toHaveCount(1, { timeout: 15_000 });
  await expect(tray.getByTestId("attachment-item")).toContainText("notes.txt");
  // Nothing is posted yet.
  expect(await samMessages(drop.id)).toHaveLength(0);

  await page.getByTestId("composer-send").click();
  await expect.poll(async () => (await samMessages(drop.id)).length, { timeout: 15_000 }).toBe(1);
  const [message] = await samMessages(drop.id);
  expect(message?.attachments?.map((a) => a.filename)).toEqual(["notes.txt"]);
});

// ---------------------------------------------------------------- (g) the quota

test("Saved near full reads Almost full in amber, and a Save to Files over the limit toasts the bytes sentence and saves nothing", async ({
  browser,
}, info) => {
  test.setTimeout(180_000);
  const mobile = isMobile(info.project.name);
  const nova = await freshNova();
  const { attachmentId } = await seedChatAttachment(sam, nova.dmId, {
    name: "brief.txt",
    bytes: text(BRIEF),
    contentType: TXT,
  });
  try {
    // ---- Padded to 10 bytes under the limit: past 90 %, and too full for the 70-byte chat file
    const before = await (await sam.get("/api/v1/me/saved-files/quota")).json();
    const quota0 = before as { usedBytes: number; maxBytes: number };
    const padded = await fillSavedQuota(admin, SAM, quota0.maxBytes - quota0.usedBytes - 10);
    expect(padded.usedBytes).toBe(padded.maxBytes - 10);
    const limit = limitWords(padded.maxBytes);

    const page = await signIn(browser, info.project.name);
    await page.clock.install();
    const quota = page.getByTestId("saved-quota");
    if (!mobile) {
      // The chat file opens from the tree; then Saved opens from the keyboard (a click would open its panel instead),
      // which shows its quota line under the tree (§ 12: only while Saved is expanded).
      await page.goto(`${BASE_URL}${filesUrl(nova.id, "saved")}`);
      await expect(page.getByTestId("files-tree")).toBeVisible({ timeout: 20_000 });
      await expand(treeNode(page, "attachment", "group", ""));
      const fileRow = treeRow(page, "attachment", attachmentId);
      await fileRow.click();
      const viewer = page.locator('[data-testid="file-viewer"][data-host="files"]');
      await expect(viewer).toHaveAttribute("data-root", "attachment", { timeout: 15_000 });
      const savedRow = treeNode(page, "saved", "group", "");
      if ((await savedRow.getAttribute("aria-expanded")) !== "true") {
        await fileRow.focus();
        await page.keyboard.press("ArrowDown");
        await expect(savedRow).toBeFocused();
        await page.keyboard.press("ArrowRight");
      }
      await expect(savedRow).toHaveAttribute("aria-expanded", "true");
      await expect(viewer).toHaveAttribute("data-root", "attachment");
      await expect(quota).toBeVisible();
      await expect(quota).toHaveAttribute("data-near", "true");
      await expect(quota).toContainText("Almost full: ");
      await runFromViewer(page, viewer, "save");
    } else {
      // The In chats level: the row's ⋯ (a sheet) saves; then the Saved level shows the line.
      await page.goto(`${BASE_URL}${filesUrl(nova.id, "uploads")}`);
      const row = levelRow(page, "attachment", "file", attachmentId);
      await expect(row).toBeVisible({ timeout: 20_000 });
      await page.getByRole("button", { name: "Actions for brief.txt" }).click();
      const sheet = page.getByTestId("file-action-surface");
      await expect(sheet).toHaveAttribute("data-surface", "sheet");
      await sheet.getByTestId("file-action-save").click();
    }
    const refusal = toast(page, `Your saved files are full (${limit}). Delete some to save this one.`);
    await expect(refusal).toBeVisible({ timeout: 15_000 });
    if (mobile) {
      // The sheet finishes closing first: a clock paused mid-exit keeps its backdrop over the whole page.
      await expect(page.getByTestId("file-action-surface")).toBeHidden();
      await holdToasts(page);
      // On a phone the held toast sits over the header (top-center), back link included, so a tap there lands on the
      // toast; the back link and the Saved row are taken from the keyboard instead.
      const back = page.getByRole("link", { name: "Back to Uploads", exact: true });
      await back.focus();
      await page.keyboard.press("Enter");
      const savedGroup = levelRow(page, "saved", "group", "");
      await savedGroup.focus();
      await page.keyboard.press("Enter");
      await expect(page.getByTestId("files-level")).toHaveAttribute("data-level", "group:saved");
      await expect(quota).toBeVisible();
      await expect(quota).toHaveAttribute("data-near", "true");
      await expect(refusal).toBeVisible();
    }
    // The line is amber (text-amber-800 in light) and starts with "Almost full: ".
    const line = quota.locator("p");
    await expect(line).toHaveText(/^Almost full: /);
    await expect(line).toHaveClass(/text-amber-800/);
    await captureHeld(page, "0725-quota-full", {
      touch: mobile ? '[data-testid="files-level"]' : false,
    });
    // Nothing was saved.
    expect((await savedList()).map((f) => f.name)).not.toContain("brief.txt");
  } finally {
    // The filler rows go, so later tests start with an empty Saved.
    await clearSaved();
  }
});

// ---------------------------------------------------------------- (h) Ask from Files

test("Ask from Files sends the question to a new chat with Nova, who reads the file through ocw_attachment_read", async ({
  browser,
}, info) => {
  test.setTimeout(180_000);
  const mobile = isMobile(info.project.name);
  const nova = await freshNova();
  const notes = await seedSavedFile(admin, SAM, { name: "notes.txt", bytes: text(NOTES), contentType: TXT });
  const question = `What does this file decide? ${randomUUID().slice(0, 6)}`;
  const askedBefore = asked.length;

  const page = await signIn(browser, info.project.name);
  await openFile(page, filesUrl(nova.id, "saved", notes.id));
  const target = page.getByTestId("ask-target");
  await expect(target).toHaveText("Asks in: a new chat with Nova");
  const input = page.getByTestId("ask-input");
  await expect(input).toHaveAccessibleName("Ask Nova about notes.txt");
  await input.fill(question);
  await reviewScreen(page, "0725-ask", { touch: '[data-testid="ask-input"]' });
  await page.getByTestId("ask-send").click();
  await expect(input).toHaveValue("", { timeout: 15_000 });

  // The bot was told which file the question is about, a copy it can read.
  await expect.poll(() => asked.length, { timeout: 20_000 }).toBeGreaterThan(askedBefore);
  const about = asked[asked.length - 1];
  expect(about?.root).toBe("saved");
  expect(about?.name).toBe("notes.txt");
  const answer = "Tool ocw_attachment_read: read notes.txt";

  if (!mobile) {
    // ---- 1440: the chat is pinned in the dock beside the file, with the question, its chip and the answer
    const dock = page.getByTestId("right-dock");
    await expect(dock).toBeVisible({ timeout: 15_000 });
    await expect(dock).toHaveAttribute("data-kind", "agent_chat");
    const mine = dock.locator('[data-testid="message"]').filter({ hasText: question });
    await expect(mine).toBeVisible({ timeout: 15_000 });
    await expect(mine.getByTestId("file-ref-chip")).toContainText("About «notes.txt»");
    await expect(
      dock.locator('[data-testid="message"][data-author-kind="agent"]').filter({ hasText: answer }),
    ).toBeVisible({
      timeout: 20_000,
    });
    // The target line now names the chat the question went to.
    await expect(target).toHaveText(/^Asks in: «.+»$/);
    await expect(page.locator('[data-testid="file-viewer"][data-host="files"]')).toBeVisible();
    await reviewScreen(page, "0725-ask-sent", { touch: false });
  } else {
    // ---- 390: "Sent to «…» · Open chat", which opens the chat
    await expect(target).toHaveText(/^Sent to «.+»$/);
    const openChat = page.getByTestId("ask-open-chat");
    await expect(openChat).toHaveText("Open chat");
    await reviewScreen(page, "0725-ask-sent", { touch: '[data-testid="ask-open-chat"]' });
    await openChat.click();
    await expect(page).toHaveURL(new RegExp(`/agent/${nova.id}/c/[0-9a-f-]{36}`), { timeout: 15_000 });
    const mine = page.locator('[data-testid="message"]').filter({ hasText: question });
    await expect(mine).toBeVisible({ timeout: 15_000 });
    await expect(mine.getByTestId("file-ref-chip")).toContainText("About «notes.txt»");
    await expect(
      page.locator('[data-testid="message"][data-author-kind="agent"]').filter({ hasText: answer }),
    ).toBeVisible({ timeout: 20_000 });
  }
});

// ---------------------------------------------------------------- (i) Ask from the viewer dialog

test("Ask from the viewer dialog over Nova's chat asks in that chat, and the dialog closes after sending", async ({
  browser,
}, info) => {
  test.setTimeout(180_000);
  const nova = await freshNova();
  const { attachmentId } = await seedChatAttachment(sam, nova.dmId, {
    name: "q3-report.pdf",
    bytes: twelvePagePdf(),
    contentType: "application/pdf",
  });
  await waitAgentMessages(sam, nova.dmId, 1);
  const chats = (await (await sam.get(`/api/v1/agents/${nova.id}/chats`)).json()) as {
    pinned: Array<{ id: string; title: string }>;
    chats: Array<{ id: string; title: string }>;
  };
  const title = [...chats.pinned, ...chats.chats].find((c) => c.id === nova.dmId)?.title;
  expect(title, "the DM's title").toBeTruthy();
  const question = `Which page has the totals? ${randomUUID().slice(0, 6)}`;

  const page = await signIn(browser, info.project.name);
  await openPersonalAgentChat(page, nova.id, nova.dmId);
  const card = page.locator(`[data-testid="file-card"][data-attachment-id="${attachmentId}"]`);
  await expect(card).toBeVisible({ timeout: 15_000 });
  await card.getByTestId("file-open").click();
  const dialog = page.getByTestId("file-viewer-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId("file-viewer")).toHaveAttribute("data-type", "pdf");
  await expect(dialog.getByTestId("pdf-viewer")).toBeVisible({ timeout: 20_000 });
  await expect(dialog.getByTestId("pdf-loading")).toBeHidden({ timeout: 20_000 });
  await expect(dialog.getByTestId("ask-target")).toHaveText(`Asks in: «${title}»`);
  await reviewScreen(page, "0725-attachment-viewer", { touch: '[data-testid="file-viewer-dialog"]' });

  await dialog.getByTestId("ask-input").fill(question);
  await dialog.getByTestId("ask-send").click();
  await expect(dialog).toBeHidden({ timeout: 15_000 });
  const mine = page.locator('[data-testid="message"]').filter({ hasText: question });
  await expect(mine).toBeVisible({ timeout: 15_000 });
  await expect(mine.getByTestId("file-ref-chip")).toContainText("About «q3-report.pdf»");
  // The question is the chat's newest message from Sam, in the same chat (no new chat was made).
  const rows = await messagesOf(sam, nova.dmId);
  expect(rows.filter((m) => m.authorKind !== "agent").at(-1)?.body).toBe(question);
  await expect(page).toHaveURL(new RegExp(`/agent/${nova.id}/c/${nova.dmId}`));
});

// ---------------------------------------------------------------- (j) bot files

test("files Nova sends through ocw_file_send and ocw_sandbox_share show as normal cards and tiles, and save to Files", async ({
  browser,
}, info) => {
  test.setTimeout(180_000);
  const nova = await freshNova();
  await sandboxWith(nova, [
    { path: "charts/q3.png", bytes: mockup(640, 400) },
    { path: "reports/q3-summary.pdf", bytes: twelvePagePdf() },
  ]);
  const directives = [
    `[[call ocw_file_send ${JSON.stringify({ name: "weekly-report.md", content: "# Weekly report\n\nAll green." })}]]`,
    `[[call ocw_file_send ${JSON.stringify({ name: "dashboard.html", content: "<h1>Dashboard</h1><p>Up 4 %.</p>" })}]]`,
    `[[call ocw_file_send ${JSON.stringify({ name: "numbers.csv", content: "month,total\nJuly,1300\n" })}]]`,
    `[[call ocw_sandbox_share ${JSON.stringify({ path: "charts/q3.png" })}]]`,
    `[[call ocw_sandbox_share ${JSON.stringify({ path: "reports/q3-summary.pdf" })}]]`,
  ].join(" ");
  await postAs(sam, nova.dmId, directives);
  await waitAgentMessages(sam, nova.dmId, 1);

  const page = await signIn(browser, info.project.name);
  await openPersonalAgentChat(page, nova.id, nova.dmId);
  const reply = page
    .locator('[data-testid="message"][data-author-kind="agent"]')
    .filter({ hasText: "Tool ocw_file_send: Sent weekly-report.md." });
  await expect(reply).toBeVisible({ timeout: 20_000 });
  await expect(reply).toContainText("Tool ocw_sandbox_share: shared q3.png");
  await expect(reply).toContainText("Tool ocw_sandbox_share: shared q3-summary.pdf");

  // ---- The same card as a person's file, each with its menu; the image as a tile
  const cards = reply.getByTestId("file-card");
  await expect(cards).toHaveCount(4, { timeout: 15_000 });
  for (const name of ["weekly-report.md", "dashboard.html", "numbers.csv", "q3-summary.pdf"]) {
    const card = cards.filter({ hasText: name });
    await expect(card).toHaveCount(1);
    await expect(card.getByTestId("file-open")).toHaveAccessibleName(`Open ${name}`);
    await expect(card.getByTestId("file-card-menu")).toHaveAccessibleName(`Actions for ${name}`);
    await expect(card.getByTestId("file-download")).toBeVisible();
  }
  const tile = reply.getByTestId("attachment-tile");
  await expect(tile).toHaveCount(1);
  const img = tile.locator("img");
  await expect
    .poll(() => img.evaluate((el) => (el as HTMLImageElement).naturalWidth), { timeout: 15_000 })
    .toBeGreaterThan(0);
  // A reply taller than the screen scrolls inside the message list: the composer stays on screen (1440 too).
  const composer = page.getByRole("textbox", { name: "Message Nova" });
  await expect(composer).toBeInViewport();
  // The last card into view: it fits the message list, so only the list scrolls (never the page shell).
  await cards.last().scrollIntoViewIfNeeded();
  expect(await page.getByTestId("app-shell").evaluate((el) => el.scrollTop)).toBe(0);
  await expect(composer).toBeInViewport();
  await reviewScreen(page, "0725-bot-attachments", { touch: reply.getByTestId("message-attachments") });

  // ---- Save to Files from the bot's file: toast, and the API lists it in Saved
  const report = cards.filter({ hasText: "weekly-report.md" });
  const menu = await openFileMenu(page, report);
  await expect(menu).toHaveAttribute("data-root", "attachment");
  await menu.getByTestId("file-action-save").click();
  await expect(toast(page, "Saved to Files")).toBeVisible({ timeout: 15_000 });
  await expect.poll(async () => (await savedList()).map((f) => f.name)).toContain("weekly-report.md");
});
