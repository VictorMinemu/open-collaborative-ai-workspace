import { type APIRequestContext, expect, type Locator, type Page, request } from "@playwright/test";
import type { SavedFile, SavedQuota } from "../../packages/contracts/src/files";
import { ADMIN, API_URL } from "../tests/env";
import { type Actor, apiAs, createChannel, userIdOf } from "./actors";
import { postAs } from "./chat";
import { fakeSandboxd, organizationOf } from "./sandbox";

/**
 * 07.25-19 (§ 3.11): the helpers every Files journey spec uses, built once and frozen: seed a chat attachment, a Saved
 * file or a bot's sandbox files; pad the Saved quota; count the fake server's beacons; and find the Files page's routes,
 * tree rows and file menus. Everything goes through the API, the fake server or the fake sandboxd's controls.
 *
 * Every seeding helper fills the hostile fixture's `__OCW_BEACON_BASE__` with `OCW_E2E_FAKE_URL` and `__OCW_API_BASE__`
 * with the API's URL in the bytes it uploads, when they carry either marker (e2e/support/fixtures/hostile.html).
 */

export interface SeedFile {
  name: string;
  bytes: Buffer;
  contentType: string;
}

/** The fake server's base URL (scripts/e2e-isolated.sh sets it), or a clear failure. */
function fakeUrl(): string {
  const url = (process.env.OCW_E2E_FAKE_URL ?? "").replace(/\/+$/u, "");
  if (!url) {
    throw new Error(
      "OCW_E2E_FAKE_URL is not set: run the spec through scripts/e2e-isolated.sh (the fake server counts the beacons)",
    );
  }
  return url;
}

const BEACON_MARKER = "__OCW_BEACON_BASE__";
const API_MARKER = "__OCW_API_BASE__";

/** The bytes with the fixture markers filled (byte-safe: the markers and their values are ASCII). */
function withBases(bytes: Buffer): Buffer {
  const text = bytes.toString("latin1");
  if (!text.includes(BEACON_MARKER) && !text.includes(API_MARKER)) return bytes;
  let filled = text.replaceAll(API_MARKER, API_URL.replace(/\/+$/u, ""));
  if (filled.includes(BEACON_MARKER)) filled = filled.replaceAll(BEACON_MARKER, fakeUrl());
  return Buffer.from(filled, "latin1");
}

async function json<T>(res: { ok(): boolean; status(): number; json(): Promise<unknown> }, what: string) {
  expect(res.ok(), `${what}: HTTP ${res.status()}`).toBe(true);
  return (await res.json()) as T;
}

/**
 * Uploads one file into a conversation as the signed-in user of `api` (presign → a plain PUT to storage → complete)
 * and posts it in a message of its own. Returns the attachment and that message.
 */
export async function seedChatAttachment(
  api: APIRequestContext,
  conversationId: string,
  file: SeedFile,
): Promise<{ attachmentId: string; messageId: string }> {
  const bytes = withBases(file.bytes);
  const presign = await json<{
    attachment: { id: string };
    upload: { url: string; headers: Record<string, string> };
  }>(
    await api.post(`/api/v1/conversations/${conversationId}/attachments`, {
      data: { filename: file.name, contentType: file.contentType, size: bytes.length },
    }),
    `presign ${file.name}`,
  );
  const plain = await request.newContext();
  try {
    const stored = await plain.put(presign.upload.url, { headers: presign.upload.headers, data: bytes });
    expect(stored.ok(), `store ${file.name}: HTTP ${stored.status()}`).toBe(true);
  } finally {
    await plain.dispose();
  }
  const attachmentId = presign.attachment.id;
  const done = await api.post(`/api/v1/attachments/${attachmentId}/complete`);
  expect(done.ok(), `complete ${file.name}: HTTP ${done.status()}`).toBe(true);
  const message = await postAs(api, conversationId, "", { attachmentIds: [attachmentId] });
  return { attachmentId, messageId: message.id };
}

/**
 * A Saved file of `user`: the stack's admin client (`api`) opens a private carrier channel and adds `user`, who posts
 * the file there and saves it (`POST /me/saved-files { attachmentId }`), then moves it to `folder` when given.
 */
export async function seedSavedFile(
  api: APIRequestContext,
  user: Actor,
  file: SeedFile & { folder?: string },
  channelPrefix = "saved",
): Promise<SavedFile> {
  const userApi = await apiAs(user);
  try {
    const userId = await userIdOf(userApi);
    const name = `${channelPrefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const channelId = await createChannel(api, name, "private");
    if ((await userIdOf(api)) !== userId) {
      await json(
        await api.post(`/api/v1/channels/${channelId}/members`, { data: { kind: "user", id: userId } }),
        `add ${user.email} to ${name}`,
      );
    }
    const { attachmentId } = await seedChatAttachment(userApi, channelId, file);
    const saved = await json<SavedFile>(
      await userApi.post("/api/v1/me/saved-files", { data: { attachmentId } }),
      `save ${file.name}`,
    );
    if (file.folder === undefined || file.folder === saved.folder) return saved;
    return await json<SavedFile>(
      await userApi.patch(`/api/v1/me/saved-files/${saved.id}`, { data: { folder: file.folder } }),
      `move ${file.name} to ${file.folder}`,
    );
  } finally {
    await userApi.dispose();
  }
}

/**
 * Writes files into a bot's fake sandbox in one control call (`POST /__control/files/seed`): the sandbox is running
 * afterwards. `orgId` defaults to the stack's main organization (the admin's, where every Files spec's bot lives);
 * an organization-B bot passes its own. Refuses the real broker. Returns each file's stored size.
 */
export async function seedSandboxFiles(
  agentId: string,
  files: Array<{ path: string; bytes: Buffer | string }>,
  orgId?: string,
): Promise<number[]> {
  // Checks the environment names the fake (never the real broker, `--sandbox`) before anything is sent.
  fakeSandboxd();
  const base = (process.env.OCW_SANDBOX_URL ?? "").replace(/\/+$/u, "");
  let org = orgId;
  if (org === undefined) {
    const admin = await apiAs(ADMIN);
    try {
      org = await organizationOf(admin);
    } finally {
      await admin.dispose();
    }
  }
  const res = await fetch(`${base}/__control/files/seed`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      target: { orgId: org, agentId },
      files: files.map((f) => ({
        path: f.path,
        base64: withBases(typeof f.bytes === "string" ? Buffer.from(f.bytes, "utf8") : f.bytes).toString(
          "base64",
        ),
      })),
    }),
  });
  const text = await res.text();
  if (!res.ok)
    throw new Error(`fake sandboxd /__control/files/seed: HTTP ${res.status} ${text.slice(0, 200)}`);
  return (JSON.parse(text) as { sizes: number[] }).sizes;
}

/**
 * Pads `user`'s Saved usage by `bytes` through the test-only fill route (`POST /test/saved-files/fill`, NODE_ENV=test)
 * and returns the quota read back. `_api` (the admin client) is unused: it keeps § 3.11's signature.
 */
export async function fillSavedQuota(
  _api: APIRequestContext,
  user: Actor,
  bytes: number,
): Promise<SavedQuota> {
  const userApi = await apiAs(user);
  try {
    await json(
      await userApi.post("/api/v1/test/saved-files/fill", { data: { bytes } }),
      `fill ${bytes} bytes of Saved`,
    );
    return await json<SavedQuota>(
      await userApi.get("/api/v1/me/saved-files/quota"),
      "GET /me/saved-files/quota",
    );
  } finally {
    await userApi.dispose();
  }
}

/** How many requests reached the fake server's `/__beacon/<name>` since the last reset. */
export async function beaconHits(name: string): Promise<number> {
  const res = await fetch(`${fakeUrl()}/__beacon?name=${encodeURIComponent(name)}`);
  if (!res.ok) throw new Error(`GET /__beacon?name=${name}: HTTP ${res.status}`);
  return ((await res.json()) as { hits: number }).hits;
}

/** Resets every beacon count on the fake server. */
export async function resetBeacons(): Promise<void> {
  const res = await fetch(`${fakeUrl()}/__beacon`, { method: "DELETE" });
  if (res.status !== 204) throw new Error(`DELETE /__beacon: HTTP ${res.status}`);
}

/**
 * The Files page's route: `/agent/<botId>/files[/<root>[/<ref>]]`, each segment of `ref` URI-encoded (a folder keeps
 * its trailing `/`).
 */
export function filesUrl(
  botId: string,
  root?: "memory" | "sandbox" | "uploads" | "saved",
  ref?: string,
): string {
  const base = `/agent/${encodeURIComponent(botId)}/files`;
  if (root === undefined) return base;
  if (ref === undefined || ref === "") return `${base}/${root}`;
  return `${base}/${root}/${ref.split("/").map(encodeURIComponent).join("/")}`;
}

/** A CSS attribute value inside double quotes. */
const cssString = (value: string) => value.replace(/["\\]/gu, "\\$&").replace(/\n/gu, "\\a ");

/** The Files tree's row for one root and ref (`files-tree-row` with that `data-root` and `data-ref`). */
export function treeRow(page: Page, root: string, ref: string): Locator {
  return page.locator(
    `[data-testid="files-tree-row"][data-root="${cssString(root)}"][data-ref="${cssString(ref)}"]`,
  );
}

const MENU_TRIGGERS = ["file-viewer-menu", "file-card-menu", "lightbox-menu"]
  .map((id) => `[data-testid="${id}"]`)
  .join(", ");

/**
 * Opens a file's action menu from `scope` (a viewer, a file card, the lightbox or a tree row): the first visible menu
 * trigger inside it, else its context menu. Returns the visible `file-action-menu`.
 */
export async function openFileMenu(page: Page, scope: Locator): Promise<Locator> {
  await scope.hover();
  const triggers = scope.locator(MENU_TRIGGERS).filter({ visible: true });
  if ((await triggers.count()) > 0) await triggers.first().click();
  else await scope.click({ button: "right" });
  const menu = page.getByTestId("file-action-menu").filter({ visible: true }).first();
  await expect(menu).toBeVisible();
  return menu;
}
