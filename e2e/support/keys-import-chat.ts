import { randomUUID } from "node:crypto";
import { type APIRequestContext, type Browser, expect, type Page } from "@playwright/test";
import {
  KEY_IMPORT_RECEIPT,
  KEY_IMPORT_SELECTION,
  KeyImportPreview,
  keyImportAction,
} from "../../packages/contracts/src/key-import";
import { SignInProfiles } from "../../packages/contracts/src/signin-profile";
import { ADMIN } from "../tests/env";
import { apiAs, BASE_URL, ensureMember, openAs, SAM } from "./actors";
import { openNewAiChat, seedPlan } from "./ai-chat";
import { freshChannel, messageRow, openMessageActions, postAs } from "./chat";
import { checkPrivateBrowser, installCopyGuard } from "./keys-browser";
import { evidencePair } from "./keys-private";
import { checkedControl } from "./keys-test";
import { confirmChange, markerAbsent, ownerProof } from "./owner-actions";

const root = "/api/v1/keychain/import";
const privatePrefix = "ocw-test-private-";
function generatedFile() {
  const first = "https://reports.example.test",
    second = "https://purchasing.department.finance.workspace.portal.example.test:8443";
  const markers = Array.from({ length: 3 }, () => privatePrefix + randomUUID());
  const row = (uri: string) => ({
    name: markers[0],
    type: 1,
    login: { username: markers[1], password: markers[2], uris: [{ uri }] },
  });
  const bytes = (last: string) =>
    Buffer.from(
      JSON.stringify({ encrypted: false, items: [row(first), { type: 2, name: "Unsupported" }, row(last)] }),
    );
  return { first, second, source: bytes(second), changed: bytes("https://other.example.test") };
}
async function profiles(api: APIRequestContext) {
  const result = await api.get("/api/v1/browser/sign-ins");
  const items = SignInProfiles.safeParse(await result.json());
  if (!result.ok() || !items.success) throw Error("No safe profile list");
  return items.data.items;
}
async function checkChangedFile(api: APIRequestContext, peer: APIRequestContext, password: string) {
  const { source, changed } = generatedFile();
  const type = { "content-type": "application/octet-stream" };
  const preview = await api.post(`${root}/preview`, { data: source, headers: type });
  const parsed = KeyImportPreview.safeParse(await preview.json());
  if (!parsed.success) throw Error("No safe import preview");
  const chosen = parsed.data.rows.flatMap((row) => ("id" in row ? [row.id] : [])).slice(0, 1);
  const choice = await keyImportAction(parsed.data, chosen);
  const confirm = async (session: APIRequestContext, bytes: Buffer) => {
    const proof = await ownerProof(api, password, choice);
    return (
      await session.post(`${root}/confirm`, {
        data: bytes,
        headers: {
          ...type,
          ...proof,
          [KEY_IMPORT_RECEIPT]: parsed.data.receiptId,
          [KEY_IMPORT_SELECTION]: chosen.join(","),
        },
      })
    ).status();
  };
  expect(await confirm(peer, source)).toBe(409);
  expect(await confirm(api, changed)).toBe(409);
  await api.delete(`${root}/${parsed.data.receiptId}`);
  expect(await confirm(api, source)).toBe(409);
}
export async function exerciseSelectedImport(browser: Browser, project: string) {
  const admin = await apiAs(ADMIN);
  const person = {
    email: `reports-${project}@ocw.test`,
    name: "Taylor Owen",
    password: "private-example-2026",
  };
  await ensureMember(admin, person, "developer");
  const api = await apiAs(person);
  const me = await openAs(browser, person, project);
  const { page } = me;
  await page.addInitScript(installCopyGuard);
  const { source, first, second } = generatedFile();
  try {
    await checkChangedFile(api, admin, person.password);
    expect((await profiles(api)).length).toBe(0);
    let confirms = 0,
      cancelled = 0;
    page.on("request", (req) => {
      const path = new URL(req.url()).pathname;
      if (req.method() === "POST" && path === `${root}/confirm`) confirms++;
      if (req.method() === "DELETE" && path.startsWith(`${root}/`)) cancelled++;
    });
    await page.goto(`${BASE_URL}/settings/keychain`);
    const begin = page.getByRole("button", { name: "Import from Bitwarden", exact: true });
    const dialog = page.getByTestId("key-import-dialog");
    const upload = async (buffer: Buffer) =>
      dialog
        .getByLabel("Bitwarden JSON export")
        .setInputFiles({ buffer, name: "fixture.json", mimeType: "application/json" });
    await begin.click();
    await upload(Buffer.from('{"encrypted":true,"items":[]}'));
    await expect(dialog.getByRole("alert")).toBeVisible();
    await upload(source);
    await expect(dialog.getByRole("checkbox")).toHaveCount(2);
    await dialog.getByRole("checkbox").first().check();
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect.poll(() => cancelled).toBe(1);
    expect((await profiles(api)).length).toBe(0);
    await begin.click();
    await upload(source);
    await expect(dialog.getByText(/Skipped/)).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Import selected entries" })).toBeDisabled();
    await expect(dialog.getByRole("checkbox").first()).not.toBeChecked();
    await dialog.getByRole("checkbox", { name: /portal[.]example/ }).check();
    await markerAbsent(page, privatePrefix);
    await checkPrivateBrowser(page, [person.password]);
    // At double zoom, the layout has half the CSS viewport. Restore the
    // exact project dimensions before the approved preview crops.
    const size = page.viewportSize();
    if (!size) throw Error("Missing private viewport");
    try {
      await page.setViewportSize({ width: size.width / 2, height: size.height / 2 });
      const selected = dialog.getByRole("checkbox", { name: /portal[.]example/ });
      await expect(selected).toBeChecked();
      await expect(selected).toHaveAccessibleName(`3. ${second}`);
      await selected.scrollIntoViewIfNeeded({ timeout: 5000 });
      await expect(selected).toBeInViewport();
      const action = dialog.getByRole("button", { name: "Import selected entries" });
      await action.scrollIntoViewIfNeeded({ timeout: 5000 });
      await expect(action).toBeInViewport();
      await expect
        .poll(() =>
          dialog.evaluate((root) =>
            [root, ...root.querySelectorAll("li, label, button, ul")].every(
              (node) => node.scrollWidth <= node.clientWidth + 1 && node.getBoundingClientRect().height > 0,
            ),
          ),
        )
        .toBe(true);
    } finally {
      await page.setViewportSize(size);
    }
    await evidencePair(dialog, "keys-import-preview", project);
    await dialog.getByRole("button", { name: "Import selected entries" }).click();
    await confirmChange(page, person.password);
    await expect.poll(async () => (await profiles(api)).length).toBe(1);
    checkedControl("permitted", confirms === 1);
    const items = await profiles(api);
    expect(items[0]).toMatchObject({ origin: second, access: "personal", factorEnabled: false });
    checkedControl("refused", !items.some((row) => row.origin === first));
    expect((await profiles(admin)).length).toBe(0);
    await checkPrivateBrowser(page, [person.password]);
    await page.reload();
    await expect(page.getByText(second, { exact: false }).first()).toBeVisible();
    await markerAbsent(page, privatePrefix);
    await checkPrivateBrowser(page, [person.password]);
  } finally {
    await me.context.close();
    await api.dispose();
    await admin.dispose();
  }
}

// Observe counts only. No body, cookie, URL query or field value is captured.
function sendCounts(page: Page) {
  const counts = { create: 0, edit: 0, ai: 0 };
  page.on("request", (req) => {
    const path = new URL(req.url()).pathname;
    if (req.method() === "POST" && /^\/api\/v1\/conversations\/[^/]+\/messages$/.test(path)) counts.create++;
    if (req.method() === "PATCH" && /^\/api\/v1\/messages\/[^/]+$/.test(path)) counts.edit++;
    if (req.method() === "POST" && /^\/api\/v1\/ai-chats(?:\/[^/]+\/messages)?$/.test(path)) counts.ai++;
  });
  return counts;
}
export async function exerciseChatWarning(browser: Browser, project: string) {
  const admin = await apiAs(ADMIN);
  await ensureMember(admin, SAM, "developer");
  const sam = await apiAs(SAM);
  const me = await openAs(browser, ADMIN, project);
  const { page } = me;
  await page.addInitScript(installCopyGuard);
  const sample = ["sk", "x".repeat(20)].join("-");
  const warning = page.getByTestId("chat-secret-warning");
  const remove = warning.getByRole("button", { name: "Remove detected text" });
  try {
    const channel = await freshChannel(admin, [sam], "reports");
    const original = await postAs(admin, channel.id, "Weekly reports");
    await page.goto(`${BASE_URL}/chat/${channel.id}`);
    const counts = sendCounts(page);
    const box = page.getByTestId("composer");
    await box.fill(`Please read the report ${sample}`);
    await box.press("Enter");
    await expect(warning).toBeVisible();
    await expect(warning.getByRole("link", { name: "Open Keychain" })).toHaveAttribute(
      "href",
      "/settings/keychain",
    );
    await warning.getByRole("button", { name: "Edit message" }).click();
    await expect(box).toBeFocused();
    await box.press("Enter");
    await expect(warning).toBeVisible();
    checkedControl("refused", counts.create === 0);
    expect((await warning.innerText()).includes(sample)).toBe(false);
    await remove.focus();
    await evidencePair(warning, "keys-warning", project);
    await remove.click();
    expect((await box.inputValue()).includes(sample)).toBe(false);
    await box.press("Enter");
    await expect(page.getByTestId("message").filter({ hasText: "Please read the report" })).toHaveCount(1);
    expect(counts.create).toBe(1);
    await box.pressSequentially("@sam");
    await page.getByTestId("mention-option").filter({ hasText: SAM.name }).first().click();
    await box.pressSequentially(`Review this ${sample}`);
    await box.press("Enter");
    await expect(warning).toBeVisible();
    expect(counts.create).toBe(1);
    await remove.click();
    await box.press("Enter");
    const posted = page.getByTestId("message").filter({ hasText: "Review this" });
    await expect(posted.getByTestId("mention")).toBeVisible();
    expect(counts.create).toBe(2);
    const actions = await openMessageActions(page, original.id, project);
    await actions.getByTestId("edit-message").click();
    const row = messageRow(page, original.id);
    await row.getByTestId("edit-input").fill(`Updated reports ${sample}`);
    await row.getByTestId("edit-save").click();
    await expect(warning).toBeVisible();
    expect(counts.edit).toBe(0);
    await remove.click();
    await row.getByTestId("edit-save").click();
    await expect(row.getByTestId("edit-input")).toHaveCount(0);
    await expect(row).toContainText("Updated reports");
    expect(counts.edit).toBe(1);
    await checkPrivateBrowser(page, [sample]);
    await seedPlan(admin);
    await openNewAiChat(page);
    const ai = page.getByTestId("ai-composer");
    await ai.fill(`Summarize the report ${sample}`);
    await ai.press("Enter");
    await expect(warning).toBeVisible();
    await ai.press("Enter");
    await expect(warning).toBeVisible();
    expect(counts.ai).toBe(0);
    await remove.click();
    await ai.press("Enter");
    await expect(page.locator('[data-testid="ai-message"][data-role="user"]')).toHaveCount(1, {
      timeout: 30000,
    });
    checkedControl("permitted", counts.ai === 1);
    await markerAbsent(page, sample);
    await checkPrivateBrowser(page, [sample]);
  } finally {
    await me.context.close();
    await sam.dispose();
    await admin.dispose();
  }
}
