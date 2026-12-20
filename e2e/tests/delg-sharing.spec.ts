import { randomUUID } from "node:crypto";
import { type APIRequestContext, expect, type Locator, type Page, test } from "@playwright/test";
import {
  type FileShareRole,
  type FileShareSubject,
  type SharedFile,
  SharedFileEdit,
  SharedFileList,
} from "../../packages/contracts/src/file-sharing";
import { SearchFilesResult } from "../../packages/contracts/src/search";
import { apiAs, BASE_URL, createChannel, ensureMember, openAs } from "../support/actors";
import { compactNavigation, recordState } from "../support/delg-evidence";
import { authoredNote, createReviewTeam, receivedNote, shareAccess } from "../support/delg-sharing";
import { member, workspace } from "../support/files-activity";
import { openSearchKind } from "../support/search";

test.use({ trace: "off", video: "off", screenshot: "off" });

const incoming = "/api/v1/files/shared";
const root = '[data-testid="share-selection"]';
const collection = `${BASE_URL}/agent/files/shared`;
const download = (f: SharedFile) =>
  `${incoming}/${f.ref.itemId}/download?generation=${f.ref.generation}&version=${f.ref.version}`;
const edit = (api: APIRequestContext, f: SharedFile, content: string) =>
  api.patch(`${incoming}/${f.ref.itemId}`, { data: { ref: f.ref, expectedVersion: f.ref.version, content } });
async function review(
  page: Page,
  dialog: Locator,
  subject: FileShareSubject,
  role: FileShareRole,
  people: number,
  state: "person" | "channel" | "folder",
) {
  await dialog.getByRole("combobox", { name: "Share with" }).selectOption(subject.kind);
  const recipient = dialog.getByRole("combobox", { name: "Recipient" });
  await expect(recipient).toHaveValue("");
  await recipient.selectOption(subject.id);
  const access = dialog.getByRole("combobox", { name: "Role" });
  await expect(access).toHaveValue("viewer");
  if (role === "editor") await access.selectOption("editor");
  await dialog.getByRole("button", { name: "Review access", exact: true }).click();
  const apply = dialog.getByRole("button", {
    name: `Share with ${people} ${people === 1 ? "person" : "people"}`,
  });
  await expect(apply).toBeEnabled();
  await expect(
    dialog
      .getByText("New people and files need another review. People who leave lose access.", { exact: true })
      .filter({ visible: true }),
  ).toBeVisible();
  await recordState(page, "sharing", state, root, async () => {
    await expect(apply).toBeEnabled();
    if (state === "folder") {
      await expect(dialog.getByText("Folder · Reports/", { exact: true })).toBeVisible();
      await expect(dialog.getByText("1 of 2 eligible files selected.", { exact: true })).toBeVisible();
      await expect(dialog.getByText("Team plan.txt · Version 1", { exact: true })).toBeVisible();
      await expect(
        dialog.getByText("Personal draft.txt", { exact: false }).filter({ visible: true }),
      ).toHaveCount(0);
    }
  });
  await apply.click();
  await expect(dialog).toContainText("Access shared.");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
}
async function removePath(dialog: Locator, path: string) {
  const section = dialog.getByRole("region", { name: "Manage access" });
  const row = section.getByText(path, { exact: true }).locator("../..");
  await row.getByRole("button", { name: "Remove access" }).click();
  await expect(section).toContainText("Copies already received cannot be removed.");
  await section
    .getByText(/This stops future access/)
    .locator("..")
    .getByRole("button", { name: "Remove access" })
    .click();
}
async function openForEdit(page: Page, name: string, replacement: string) {
  await page.goto(collection);
  await page.getByRole("link").filter({ hasText: name }).filter({ hasText: "Editor" }).click();
  const viewer = page.getByTestId("file-viewer");
  await expect(viewer.getByTestId("file-viewer-name")).toHaveText(name);
  await viewer.getByTestId("file-mode-edit").click();
  const code = viewer.getByTestId("text-file-editor").locator(".cm-content");
  await code.click();
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.insertText(replacement);
  await expect(code).toHaveText(replacement);
  await expect(viewer.getByTestId("file-save")).toBeEnabled();
  return viewer;
}
async function results(api: APIRequestContext, q: string) {
  const reply = await api.get("/api/v1/search/files", { params: { q } });
  expect(reply.ok()).toBe(true);
  return SearchFilesResult.parse(await reply.json());
}
async function readable(api: APIRequestContext, name: string) {
  const row = await receivedNote(api, name);
  if (!row) throw new Error("The reviewed item was not visible to its recipient");
  return row;
}
test("independent grants, folder editors, live search and immediate withdrawal", async ({ browser }) => {
  test.setTimeout(240_000);
  const owner = await workspace(browser, "delg-share");
  const { api, bot, page, admin, project } = owner;
  const key = randomUUID().slice(-6);
  const first = member(`routes-a-${key}`, "Jo Mills"),
    second = member(`routes-b-${key}`, "Nora Park"),
    late = member(`routes-c-${key}`, "Ray Wells");
  const firstId = await ensureMember(admin, first, "developer"),
    secondId = await ensureMember(admin, second, "developer"),
    lateId = await ensureMember(admin, late, "developer");
  const one = await apiAs(first),
    two = await apiAs(second),
    more = await apiAs(late);
  const reader = await openAs(browser, first, project),
    other = await openAs(browser, second, project);
  const warm = reader.page;
  try {
    for (const client of [page, warm, other.page]) await compactNavigation(client);
    const team = await createReviewTeam(admin, key);
    await team.add(firstId);
    await team.add(secondId);
    const channel = await createChannel(api, `dispatch-${key}`, "private");
    expect(
      (await api.post(`/api/v1/channels/${channel}/members`, { data: { kind: "user", id: firstId } })).ok(),
    ).toBe(true);
    // The local embedding fixture maps all three words to their synonyms.
    // Use a genuinely word-disjoint query with enough evidence for the live score threshold.
    const original = "Delivery invoice contract.";
    const byMeaning = "shipment billing agreement";
    const note = await authoredNote(api, original, "October.txt");
    const update = await authoredNote(api, "Team notes are ready.", "Team plan.txt", "Reports/");
    const excluded = await authoredNote(api, "Keep this with me.", "Personal draft.txt", "Reports/");
    await warm.goto(collection);
    await expect(warm.getByText("No files have been shared with you.")).toBeVisible();
    const direct = await shareAccess(page, bot.id, note);
    await review(page, direct, { kind: "person", id: firstId }, "viewer", 1, "person");
    const viewer = await readable(one, note.name);
    expect(viewer).toMatchObject({ role: "viewer", canEdit: false });
    expect((await edit(one, viewer, "No edit")).status()).toBe(404);
    expect(await (await one.get(download(viewer))).text()).toBe(original);
    const folder = await shareAccess(page, bot.id, { folderName: "Reports" });
    await expect(folder.getByRole("checkbox", { checked: true })).toHaveCount(0);
    await folder.getByRole("checkbox", { name: /Team plan/ }).check();
    await review(page, folder, team.subject, "editor", 2, "folder");
    const unselected = await authoredNote(
      api,
      "Not in the approved folder set.",
      "Late addition.txt",
      "Reports/",
    );
    await team.add(lateId);
    expect(await receivedNote(more, update.name)).toBeNull();
    const available = SharedFileList.parse(await (await two.get(incoming)).json());
    expect(available.items.map((row) => row.name)).toEqual([update.name]);
    await warm.goto(collection);
    const rows = 'ul:has(>li>a[href^="/agent/files/shared/"])';
    await recordState(warm, "sharing", "received", rows, async () => {
      const list = warm.locator(rows);
      await expect(list).toContainText(note.name);
      await expect(list).toContainText(update.name);
      await expect(list).not.toContainText(excluded.name);
      await expect(list).not.toContainText("Reports/");
      await expect(list).not.toContainText(unselected.name);
      await expect(list).toContainText("Editor");
      await expect(list).toContainText("Viewer");
    });
    // A phone with larger text still needs every row and its effective role.
    // Check the links themselves because the page shell clips excess width.
    if (warm.viewportSize()?.width === 390) {
      const font = await warm.evaluate(() => {
        const root = document.documentElement;
        const before = {
          size: root.style.fontSize,
          priority: root.style.getPropertyPriority("font-size"),
          pixels: Number.parseFloat(getComputedStyle(root).fontSize),
        };
        root.style.setProperty("font-size", `${2 * before.pixels}px`, "important");
        return before;
      });
      try {
        const links = warm.locator(rows).locator("li > a");
        await expect(links).toHaveCount(2);
        expect(
          await warm.evaluate(() => Number.parseFloat(getComputedStyle(document.documentElement).fontSize)),
        ).toBe(font.pixels * 2);
        expect(
          await links.evaluateAll((elements) =>
            elements.every((element) => {
              const bounds = element.getBoundingClientRect();
              return (
                bounds.left >= 0 &&
                bounds.right <= innerWidth + 1 &&
                bounds.height >= 44 &&
                element.scrollWidth <= element.clientWidth + 1
              );
            }),
          ),
        ).toBe(true);
        for (const role of ["Editor", "Viewer"])
          await expect(warm.locator(rows).getByText(role, { exact: true })).toBeVisible();
      } finally {
        await warm.evaluate(({ size, priority }) => {
          const root = document.documentElement;
          if (size) root.style.setProperty("font-size", size, priority);
          else root.style.removeProperty("font-size");
        }, font);
      }
    }
    await expect
      .poll(
        async () => {
          const lexical = await results(one, "October"),
            semantic = await results(one, byMeaning);
          return (
            lexical.sharedFiles?.some((h) => h.name === note.name) &&
            semantic.meaning &&
            semantic.sharedFiles?.some((h) => h.name === note.name)
          );
        },
        { timeout: 90000, intervals: [500, 1000, 2500] },
      )
      .toBe(true);
    const hits = await openSearchKind(warm, "files", "October");
    const hit = hits.filter({ hasText: note.name });
    await recordState(warm, "sharing", "search", '[data-testid="search-page-hit"]', () =>
      expect(hit).toBeVisible(),
    );
    await hit.click();
    await expect(warm.getByTestId("file-viewer-name")).toHaveText(note.name);
    await expect(warm.getByTestId("file-mode-edit")).toHaveCount(0);
    const channelDialog = await shareAccess(page, bot.id, note);
    await review(page, channelDialog, { kind: "channel", id: channel }, "viewer", 1, "channel");
    const initial = await readable(one, update.name);
    const current = await readable(two, update.name);
    const mine = await openForEdit(warm, update.name, "Schedule from Jo.");
    const theirs = await openForEdit(other.page, update.name, "Schedule from Nora.");
    // The committed update may invalidate both leases before the PATCH
    // response reaches the editor. Verify the single write at the browser
    // boundary, then independently prove the new version and actual bytes.
    const path = `${incoming}/${initial.ref.itemId}`;
    let writes = 0;
    warm.on("request", (r) => {
      if (r.method() === "PATCH" && new URL(r.url()).pathname === path) writes++;
    });
    const post = warm.waitForRequest((r) => r.method() === "PATCH" && new URL(r.url()).pathname === path, {
      timeout: 15_000,
    });
    await mine.getByTestId("file-save").click();
    const write = await post;
    expect(SharedFileEdit.parse(write.postDataJSON())).toEqual({
      ref: initial.ref,
      expectedVersion: initial.ref.version,
      content: "Schedule from Jo.",
    });
    const response = await write.response();
    if (response) expect(response.status()).toBe(200);
    else expect(write.failure()?.errorText).toBe("net::ERR_ABORTED");
    await expect
      .poll(async () => (await readable(one, update.name)).ref.version)
      .toBe(initial.ref.version + 1);
    await expect(theirs).toHaveCount(0);
    const collision = other.page.getByRole("alert").filter({ hasText: "A newer version was saved." });
    await expect(collision).toBeVisible();
    await recordState(other.page, "sharing", "conflict", '[role="alert"]:has(button)', () =>
      expect(collision.getByRole("button", { name: "Reload current version" })).toBeVisible(),
    );
    expect((await edit(two, current, "Stale write")).status()).toBe(409);
    await collision.getByRole("button", { name: "Reload current version" }).click();
    await expect(other.page.getByTestId("file-viewer")).toContainText("Schedule from Jo.");
    const latest = await readable(two, update.name);
    expect(latest.ref.version).toBe(current.ref.version + 1);
    expect(latest.ref.generation).toBeGreaterThan(current.ref.generation);
    expect(await (await two.get(download(latest))).text()).toBe("Schedule from Jo.");
    expect(writes).toBe(1);
    await team.remove(secondId);
    await expect(other.page.getByText("This file is unavailable.")).toBeVisible();
    expect((await two.get(download(latest))).status()).toBe(404);
    expect((await edit(two, latest, "Lost membership")).status()).toBe(404);
    await team.add(secondId);
    expect(await receivedNote(two, update.name)).toBeNull();
    const access = await shareAccess(page, bot.id, note);
    await removePath(access, "Channel · Viewer");
    await recordState(page, "sharing", "remaining", root, () =>
      expect(access).toContainText("Still has access through a direct grant"),
    );
    await warm.goto(collection);
    await warm.getByRole("link").filter({ hasText: note.name }).click();
    await expect(warm.getByTestId("file-viewer")).toContainText(original);
    await removePath(access, "Person · Viewer");
    await expect(access).toContainText("Access removed");
    await expect(warm.getByText("This file is unavailable.")).toBeVisible();
    await recordState(
      warm,
      "sharing",
      "revoked",
      'div:has(> p[role="status"] + a[href="/agent/files/shared"])',
      async () => {
        await expect(warm.getByTestId("file-viewer")).toHaveCount(0);
        await expect(warm.getByText(original)).toHaveCount(0);
        const recovery = warm.getByRole("link", { name: "Back to Files", exact: true });
        await expect(recovery).toHaveCount(1);
        await expect(recovery).toBeFocused();
        await expect(recovery).toHaveAttribute("href", "/agent/files/shared");
        expect(await recovery.evaluate((node) => getComputedStyle(node).boxShadow !== "none")).toBe(true);
      },
    );
    expect((await one.get(download(viewer))).status()).toBe(404);
    for (const q of ["October", byMeaning])
      expect((await results(one, q)).sharedFiles?.some((h) => h.name === note.name) ?? false).toBe(false);
  } finally {
    await reader.context.close();
    await other.context.close();
    await more.dispose();
    await two.dispose();
    await one.dispose();
    await owner.close();
  }
});
