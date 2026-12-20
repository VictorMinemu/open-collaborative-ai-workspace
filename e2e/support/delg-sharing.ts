import { randomUUID } from "node:crypto";
import { type APIRequestContext, expect, type Locator, type Page } from "@playwright/test";
import {
  FileShareRequest,
  FileShareReview,
  FileShareRevoke,
  type FileShareRole,
  type FileShareSubject,
  SharedFileList,
} from "../../packages/contracts/src/file-sharing";
import { SavedFile } from "../../packages/contracts/src/files";

import { BASE_URL } from "./actors";
import { filesUrl, openFileMenu } from "./agent-files";

/** Check the rendered control where the layout still needs touch sizing. */
export async function checkTabletTarget(page: Page, control: Locator) {
  const original = page.viewportSize();
  if (original?.width !== 390) return;
  try {
    await page.setViewportSize({ ...original, width: 1023 });
    await expect
      .poll(async () => {
        const box = await control.boundingBox();
        return box ? Math.min(box.height, box.width) : 0;
      })
      .toBeGreaterThanOrEqual(44);
  } finally {
    await page.setViewportSize(original);
  }
  await expect(control).toBeVisible();
}

/** Both entry points resolve a current intent from the server before opening. */
export async function shareAccess(page: Page, botId: string, file: SavedFile | { folderName: string }) {
  if ("folderName" in file) {
    await page.goto(BASE_URL + filesUrl(botId, "saved"));
    const action = page.getByRole("button", { name: `Actions for ${file.folderName}`, exact: true }).first();
    await action.scrollIntoViewIfNeeded();
    await checkTabletTarget(page, action);
    await action.hover();
    await action.click();
    const start = page.getByTestId("folder-action-share");
    await expect(start).toBeEnabled();
    await start.click();
  } else {
    await page.goto(BASE_URL + filesUrl(botId, "saved", file.id));
    await expect(page.getByTestId("file-viewer-name")).toHaveText(file.name, { timeout: 20000 });
    const menu = await openFileMenu(page, page.getByTestId("file-viewer"));
    await menu.getByTestId("file-action-share").click();
  }
  const dialog = page.getByTestId("share-selection");
  await expect(dialog.getByRole("heading", { name: "Manage access" })).toBeVisible();
  return dialog;
}

export async function createReviewTeam(admin: APIRequestContext, key: string) {
  const create = async (kind: "team" | "department", name: string, parentId: string | null) => {
    const r = await admin.post("/api/v1/units", { data: { kind, name, parentId } });
    expect(r.ok(), `Create ${kind}`).toBe(true);
    return ((await r.json()) as { id: string }).id;
  };
  const name = `Dispatch ${key}`;
  const dept = await create("department", `Planning ${key}`, null);
  const id = await create("team", name, dept);
  const path = `/api/v1/units/${id}/members`;
  return {
    name,
    subject: { kind: "team" as const, id },
    async add(userId: string) {
      expect((await admin.post(path, { data: { userId } })).ok()).toBe(true);
    },
    async remove(userId: string) {
      expect((await admin.delete(`${path}/${userId}`)).ok()).toBe(true);
    },
  };
}

const shares = "/api/v1/files/shares";
export async function authoredNote(
  owner: APIRequestContext,
  content: string,
  name = `Report-${randomUUID().slice(-8)}.txt`,
  folder = "",
) {
  const created = await owner.post("/api/v1/me/saved-files", {
    data: { kind: "new", name, folder, content },
  });
  expect(created.ok(), "Saving the owner's new note").toBe(true);
  return SavedFile.parse(await created.json());
}

/** The browser actor uses ordinary review and confirmation. Choose a deliberately
 * unique title so the receiving actor can identify the approved projection. */
export async function shareNote(
  owner: APIRequestContext,
  file: SavedFile,
  subject: FileShareSubject,
  role: FileShareRole = "viewer",
) {
  const request = FileShareRequest.parse({
    subject,
    role,
    selection: { kind: "file", ref: { root: "saved", savedFileId: file.id }, version: file.version },
  });
  const preview = await owner.post(`${shares}/preview`, { data: request });
  expect(preview.ok(), "Reviewing note access").toBe(true);
  const {
    receipt: { receiptId, commitment },
    readers,
  } = FileShareReview.parse(await preview.json());
  const confirm = await owner.post(`${shares}/confirm`, { data: { ...request, receiptId, commitment } });
  expect(confirm.ok(), "Confirming note access").toBe(true);
  const grant = FileShareRevoke.parse(await confirm.json());
  async function revoke() {
    const end = await owner.post(`${shares}/revoke`, { data: grant });
    expect(end.ok(), "Revoking note access").toBe(true);
  }
  return { grant, readers, revoke };
}

export async function receivedNote(reader: APIRequestContext, name: string) {
  let cursor: string | null = null;
  do {
    const response = await reader.get("/api/v1/files/shared", {
      params: { limit: 100, ...(cursor ? { cursor } : {}) },
    });
    expect(response.ok(), "Reading the current shared files list").toBe(true);
    const list = SharedFileList.parse(await response.json());
    const item = list.items.find((row) => row.name === name);
    if (item) return item;
    cursor = list.nextCursor;
  } while (cursor);
  return null;
}

export async function provideSharedNote(
  owner: APIRequestContext,
  reader: APIRequestContext,
  readerId: string,
  content: string,
  role: FileShareRole = "viewer",
) {
  const file = await authoredNote(owner, content);
  const access = await shareNote(owner, file, { kind: "person", id: readerId }, role);
  const item = await receivedNote(reader, file.name);
  if (!item) throw new Error("The recipient could not resolve the new grant");
  return { ...access, file, item, sharedRef: item.ref };
}
