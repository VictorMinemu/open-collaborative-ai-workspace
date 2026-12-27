import { randomUUID } from "node:crypto";
import { type APIRequestContext, type Browser, expect, type Page } from "@playwright/test";
import { WORK_PROMPT_MAX_IMAGES } from "../../packages/contracts/src/device-link";
import { WORK_SESSION_GRAINS as G } from "../../packages/contracts/src/permissions";
import {
  CreatePromptRequest,
  UpdatePromptRequest,
  WorkSessionDetail,
  WorkSessionFileLookupRequest,
} from "../../packages/contracts/src/work-session";
import { expectNoSeriousA11y } from "../support/a11y";
import { apiAs, BASE_URL, openAs, userIdOf } from "../support/actors";
import { mockup, pasteFiles } from "../support/files";
import { test } from "../support/keys-test";
import { expectNoSidewaysScroll } from "../support/layout";
import { onPhone, openPhonePanel } from "../support/session-controls";
import { grantSessionAction } from "../support/work-zone-actions";
import { type FakeDeviceHandle, releaseFixtureCheckout, startFakeDevice } from "../support/work-zone-device";
import { ADMIN, shot } from "./env";

const timeout = 30_000;
const file = "docs/Design 文.md";
const box = (page: Page) => page.getByRole("textbox", { name: "Prompt", exact: true });
const choice = (page: Page) => page.getByRole("option", { name: file, exact: true });
const chip = (page: Page) => page.getByRole("button", { name: `Remove reference ${file}`, exact: true });
const openQueue = (page: Page) =>
  onPhone(page)
    ? openPhonePanel(page, "queue")
    : page
        .getByTestId("session-header")
        .getByTestId(/^(?:tab|open)-queue$/u)
        .click();
type Files = NonNullable<FakeDeviceHandle["files"]>;
interface Fixture {
  page: Page;
  admin: APIRequestContext;
  mobile: boolean;
  id: string;
  files: Files;
  prompts: NonNullable<Files["prompts"]>;
  detail: () => Promise<WorkSessionDetail>;
  reads: { search: number; validate: number };
  sent: CreatePromptRequest[];
  revoke: () => Promise<void>;
}
async function withMentions(browser: Browser, project: string, check: (fixture: Fixture) => Promise<void>) {
  const admin = await apiAs(ADMIN);
  const cleanup: Array<() => Promise<unknown>> = [() => admin.dispose()];
  try {
    const host = await userIdOf(admin);
    const allow = async (action: Parameters<typeof grantSessionAction>[2]) => {
      let rule: string | undefined = await grantSessionAction(admin, host, action);
      const remove = async () => {
        if (!rule) return;
        expect((await admin.delete(`/api/v1/permission-rules/${rule}`)).status()).toBe(200);
        rule = undefined;
      };
      cleanup.push(remove);
      return remove;
    };
    const revoke = await allow(G.FILES_VIEW);
    for (const action of [G.FILES_SHARE, G.QUEUE, G.STEER]) await allow(action);
    const device = await startFakeDevice(admin, {
      name: "File mentions fixture",
      projectName: `mentions-${randomUUID().slice(0, 8)}`,
      filePeer: {
        sessionFiles: true,
        promptFileRefs: true,
        capturePrompts: true,
        paths: [file, "docs/Notes.md", "README.md"],
      },
    });
    cleanup.push(() => device.stop({ requireRevoke: true }));
    const files = device.files;
    const prompts = files?.prompts;
    if (!files || !prompts) throw Error("Missing signed prompt fixture");
    const created = await admin.post("/api/v1/work-sessions", {
      data: {
        projectId: device.projectId,
        runtime: "claude-code",
        permissionMode: "plan",
        visibility: { kind: "owner" },
        title: "Select a file",
      },
    });
    expect(created.status()).toBe(200);
    const id = (await created.json()).id as string;
    const path = `/api/v1/work-sessions/${id}`;
    cleanup.push(() => releaseFixtureCheckout(admin, id, device.deviceId));
    const detail = async () => {
      const response = await admin.get(path);
      expect(response.status()).toBe(200);
      return WorkSessionDetail.parse(await response.json());
    };
    await expect.poll(async () => !!(await detail()).fileAccess?.promptFileRefs, { timeout }).toBe(true);
    const { page, context } = await openAs(browser, ADMIN, project);
    cleanup.push(() => context.close());
    const reads = { search: 0, validate: 0 };
    const sent: CreatePromptRequest[] = [];
    let invalid = 0;
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (request.method() === "OPTIONS") return;
      if (url.pathname === `${path}/prompts` && request.method() === "POST") {
        const body = CreatePromptRequest.safeParse(request.postDataJSON()).data;
        if (body) sent.push(body);
        else invalid++;
      }
      if (!url.pathname.startsWith(`${path}/files/`)) return;
      if (url.pathname !== `${path}/files/lookup` || request.method() !== "POST" || url.search) {
        invalid++;
        return;
      }
      const body = WorkSessionFileLookupRequest.safeParse(request.postDataJSON()).data;
      if (body) reads[body.kind]++;
      else invalid++;
    });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(`${BASE_URL}/work-zone/${id}`);
    await expect(page.getByTestId("session-view")).toHaveAttribute("data-status", "idle", { timeout });
    await expect(box(page)).toBeEnabled();
    await check({
      page,
      admin,
      mobile: project === "mobile",
      id,
      files,
      prompts,
      detail,
      reads,
      sent,
      revoke,
    });
    expect(invalid).toBe(0);
  } finally {
    let failed = false;
    for (const release of cleanup.reverse())
      try {
        await release();
      } catch {
        failed = true;
      }
    expect(failed, "release the signed checkout, device, grants and contexts").toBe(false);
  }
}
async function confirm(f: Fixture, text: string, paths: string[], count: number, images = 0, uploads = 0) {
  await expect.poll(f.prompts.count, { timeout }).toBe(count);
  const row = async () => (await f.detail()).prompts.find((p) => p.body === text && p.status === "running");
  await expect.poll(async () => !!(await row()), { timeout }).toBe(true);
  const running = await row();
  expect(!!running && f.prompts.matches(running.id, text, paths, images, uploads)).toBe(true);
  await expect(f.page.getByTestId("session-view")).toHaveAttribute("data-status", "running", { timeout });
  await expect(box(f.page)).toHaveValue("");
}
async function finish(f: Fixture) {
  f.prompts.complete();
  await expect
    .poll(async () => (await f.detail()).prompts.every((p) => p.status === "completed"), { timeout })
    .toBe(true);
}

test("a chosen Unicode file reaches the signed host once and a lookup-only host can still browse", async ({
  browser,
}, info) => {
  test.setTimeout(180_000);
  await withMentions(browser, info.project.name, async (f) => {
    const { page, mobile, reads, sent, prompts, detail, files } = f;
    const input = box(page);
    const ordinary = "Reply to mail@example.test";
    await input.fill(ordinary);
    await input.press("Enter");
    await confirm(f, ordinary, [], 1);
    expect(reads).toEqual({ search: 0, validate: 0 });
    expect(!!sent[0]?.hostFileRefs).toBe(false);
    const text = "Read  before release";
    await input.fill(text);
    await input.evaluate((field: HTMLTextAreaElement) => field.setSelectionRange(5, 5));
    await page.keyboard.insertText("@docs/De");
    await expect(choice(page)).toBeVisible({ timeout });
    const list = page.getByRole("listbox", { name: "Files in this checkout" });
    await expect(list).toBeVisible();
    await expect(input).toBeFocused();
    await expect(input).toHaveAttribute("aria-controls", (await list.getAttribute("id"))!);
    await expect(input).toHaveAttribute("aria-activedescendant", (await choice(page).getAttribute("id"))!);
    await expect(choice(page)).toHaveAttribute("aria-selected", "true");
    await expect(
      page.getByTestId("composer-form").getByRole("status").filter({ hasText: "1 file" }),
    ).toBeVisible();
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      await expectNoSidewaysScroll(page);
      await expectNoSeriousA11y(page, '[data-testid="composer-form"]', { requireAxe: true });
      await shot(page, `wz-mentions-${mobile ? 390 : 1440}-${colorScheme}`);
    }
    if (mobile) await choice(page).tap();
    else await input.press("Enter");
    await expect(chip(page)).toBeVisible({ timeout });
    await expect(input).toBeFocused();
    await expect(input).toHaveValue(text);
    expect(await input.evaluate((field: HTMLTextAreaElement) => field.selectionStart)).toBe(5);
    await expect(list).toHaveCount(0);
    expect(reads).toEqual({ search: 1, validate: 1 });
    expect(sent.length).toBe(1);
    await page.getByTestId("send-prompt").click();
    await expect
      .poll(
        async () =>
          (await detail()).prompts.some(
            (p) => p.body === text && p.status === "queued" && p.hostFileRefs?.files[0]?.path === file,
          ),
        { timeout },
      )
      .toBe(true);
    await expect(chip(page)).toHaveCount(0);
    expect(sent.length).toBe(2);
    expect(reads).toEqual({ search: 1, validate: 2 });
    const queued = sent[1]!;
    expect(
      queued.body === text && !queued.body.includes(file) && queued.learningInput?.kind === "excluded",
    ).toBe(true);
    expect(!!queued.operationId && queued.hostFileRefs?.handles.length === 1).toBe(true);
    expect(queued.hostFileRefs?.checkoutGeneration === (await detail()).fileAccess?.checkoutGeneration).toBe(
      true,
    );
    expect(prompts.count()).toBe(1);
    prompts.complete();
    await confirm(f, text, [file], 2);
    await finish(f);
    await files.reconnect({ sessionFiles: true, promptFileRefs: false });
    await expect.poll(async () => (await detail()).fileAccess?.promptFileRefs, { timeout }).toBe(false);
    await openQueue(page);
    await page.getByRole("tab", { name: "Files", exact: true }).click({ timeout });
    const panel = page.getByTestId("files-panel");
    await panel.getByRole("searchbox").fill("docs/De");
    await expect(panel.getByRole("button", { name: file })).toBeVisible({ timeout });
    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0);
    const literal = "Explain @docs/name.md";
    await input.fill(literal);
    await input.press("Enter");
    await confirm(f, literal, [], 3);
    await finish(f);
    expect(reads).toEqual({ search: 2, validate: 2 });
    expect(sent.length).toBe(3);
    expect(!!sent[2]?.hostFileRefs).toBe(false);
    expect(prompts.count()).toBe(3);
  });
});

/** Wait for the member's own fresh detail. A device reconnect alone is not
 * authorization and a stale response from this same session cannot suffice. */
async function refreshFiles(
  f: Fixture,
  act: () => Promise<void>,
  accept: (proof: WorkSessionDetail["fileAccess"]) => boolean,
) {
  const ready = f.page.waitForResponse(
    async (res) => {
      if (
        res.request().method() !== "GET" ||
        res.status() !== 200 ||
        new URL(res.url()).pathname !== `/api/v1/work-sessions/${f.id}`
      )
        return false;
      try {
        const detail = WorkSessionDetail.safeParse(await res.json()).data;
        return !!detail && detail.session.id === f.id && accept(detail.fileAccess);
      } catch {
        return false;
      }
    },
    { timeout },
  );
  await Promise.all([ready, act()]);
  await expect.poll(async () => accept((await f.detail()).fileAccess), { timeout }).toBe(true);
  await expect(box(f.page)).toBeEnabled({ timeout });
}

async function selectFile(f: Fixture, text: string) {
  const input = box(f.page);
  await input.fill(`${text} @docs/De`);
  await expect(choice(f.page)).toBeVisible({ timeout });
  if (f.mobile) await choice(f.page).tap();
  else await input.press("Enter");
  await expect(chip(f.page)).toBeVisible({ timeout });
  await expect(input).toHaveValue(`${text} `);
}

test("keyboard selection, downgrade, replacement and revocation preserve only the safe draft", async ({
  browser,
}, info) => {
  test.setTimeout(180_000);
  await withMentions(browser, info.project.name, async (f) => {
    const { page, files, reads, sent, prompts } = f;
    const input = box(page);
    const send = page.getByTestId("send-prompt");
    const list = page.getByRole("listbox", { name: "Files in this checkout" });
    const safe = async (text: string) => {
      await expect(list).toHaveCount(0);
      await expect(chip(page)).toHaveCount(0);
      await expect(input).toHaveValue(text);
      expect((await page.getByTestId("composer-form").ariaSnapshot()).includes(file)).toBe(false);
      expect(sent.length).toBe(0);
      expect(prompts.count()).toBe(0);
    };
    await input.fill("Do not send");
    await input.dispatchEvent("compositionstart");
    await input.dispatchEvent("keydown", { key: "Enter", code: "Enter", isComposing: true, bubbles: true });
    await input.dispatchEvent("compositionend");
    await input.press("Shift+Enter");
    await expect(input).toHaveValue("Do not send\n");
    await input.fill("Draft @docs/");
    await expect(list.getByRole("option")).toHaveCount(2, { timeout });
    await input.press("ArrowDown");
    await expect(list.getByRole("option", { name: "docs/Notes.md" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await input.press("ArrowUp");
    await expect(choice(page)).toHaveAttribute("aria-selected", "true");
    await input.press("Escape");
    await safe("Draft @docs/");
    await expect(input).toBeFocused();
    await input.fill("Draft @docs/N");
    await expect(list).toBeVisible({ timeout });
    await input.press("Tab");
    await expect(input).not.toBeFocused();
    await safe("Draft @docs/N");
    await selectFile(f, "Draft");
    await input.fill("/model sonnet");
    await expect(send).toBeDisabled();
    await input.press("Enter");
    await expect(page.getByTestId("composer-hint")).toContainText("/ command");
    await chip(page).click();
    await safe("/model sonnet");
    const pending = files.holdNext();
    await input.fill("Partial @doc");
    expect(await pending).toBe(true);
    await refreshFiles(
      f,
      () => files.reconnect({ sessionFiles: true, promptFileRefs: false }),
      (proof) => !!proof?.sessionFiles && !proof.promptFileRefs,
    );
    await safe("Partial @doc");
    await input.fill("Safe draft");
    await refreshFiles(
      f,
      () => files.reconnect({ sessionFiles: true, promptFileRefs: true }),
      (proof) => !!proof?.promptFileRefs,
    );
    await selectFile(f, "Safe draft");
    const before = (await f.detail()).fileAccess?.checkoutGeneration;
    expect(!!before).toBe(true);
    const validating = files.holdNext();
    await input.press("Enter");
    expect(await validating).toBe(true);
    await expect(send).toBeDisabled();
    await refreshFiles(
      f,
      () => files.replaceCheckout(f.id),
      (proof) => !!proof?.promptFileRefs && proof.checkoutGeneration !== before,
    );
    await safe("Safe draft ");
    await selectFile(f, "Changed");
    files.rename(file, "docs/Moved.md");
    await send.click();
    await expect(chip(page)).toHaveCount(0, { timeout });
    await safe("Changed ");
    files.rename("docs/Moved.md", file);
    await selectFile(f, "Final");
    const revoking = files.holdNext();
    await input.press("Enter");
    expect(await revoking).toBe(true);
    try {
      await refreshFiles(f, f.revoke, (proof) => !proof);
    } finally {
      files.release();
    }
    await safe("Final ");
    expect(reads).toEqual({ search: 7, validate: 7 });
    expect((await f.detail()).prompts).toHaveLength(0);
  });
});

test("a body-only retry preserves the selected file and ordered inline and overflow images", async ({
  browser,
}, info) => {
  test.setTimeout(180_000);
  await withMentions(browser, info.project.name, async (f) => {
    const { page, admin, detail, sent, prompts } = f;
    const input = box(page);
    const send = page.getByTestId("send-prompt");
    await input.fill("Hold for review");
    await input.press("Enter");
    await confirm(f, "Hold for review", [], 1);
    await selectFile(f, "Review");
    await expect(page.getByTestId("steer-send")).toBeDisabled();
    await input.press("Control+Shift+Enter");
    await expect(input).toHaveValue("Review ");
    expect(sent.length).toBe(1);

    const form = page.getByTestId("composer-form");
    const items = form.getByTestId("attachment-item");
    const ready = items.and(page.locator('[data-status="ready"]'));
    const image = (n: number) => ({
      name: `review-${n}.png`,
      type: "image/png",
      bytes: mockup(128 + n, 96),
    });
    expect(WORK_PROMPT_MAX_IMAGES).toBe(4);
    const images = Array.from({ length: WORK_PROMPT_MAX_IMAGES + 1 }, (_, i) => image(i));
    // Interrupt one real upload. All successful responses must come from the application.
    await page.route(
      /\/api\/v1\/conversations\/[0-9a-f-]{36}\/attachments$/u,
      (route) => route.abort("failed"),
      { times: 1 },
    );
    await pasteFiles(input, [images[0]!]);
    await expect(items.getByTestId("attachment-error")).toBeVisible({ timeout });
    await expect(send).toBeDisabled();
    await input.press("Enter");
    expect(sent.length).toBe(1);
    await expect(chip(page)).toBeVisible();
    await items.getByTestId("attachment-retry").click();
    await expect(ready).toHaveCount(1, { timeout });
    await pasteFiles(input, [image(9)]);
    await expect(ready).toHaveCount(2, { timeout });
    await items.last().getByTestId("attachment-remove").click();
    await expect(items).toHaveCount(1);
    await pasteFiles(input, images.slice(1));
    await expect(ready).toHaveCount(images.length, { timeout });
    await expect(chip(page)).toBeVisible();
    await expect(send).toBeEnabled();
    await send.click();

    const queued = async () => (await detail()).prompts.find((p) => p.status === "queued");
    await expect
      .poll(async () => (await queued())?.hostFileRefs?.files[0]?.path === file, { timeout })
      .toBe(true);
    await expect(items).toHaveCount(0);
    const ids = sent[1]?.attachmentIds ?? [];
    expect(sent.length).toBe(2);
    expect(ids.length === images.length && new Set(ids).size === images.length).toBe(true);
    expect(sent[1]?.learningInput?.kind === "excluded" && sent[1]?.body === "Review").toBe(true);
    const preserved = async (text: string) => {
      const row = await queued();
      return (
        row?.body === text &&
        row.hostFileRefs?.files.length === 1 &&
        row.hostFileRefs.files[0]?.path === file &&
        row.attachments.length === images.length &&
        row.attachments.every((a, i) => a.id === ids[i] && a.filename === images[i]?.name)
      );
    };
    expect(await preserved("Review")).toBe(true);
    const bubble = page.getByTestId("timeline-queued");
    await expect(bubble.getByTestId("prompt-file-reference")).toHaveText(file, { timeout });
    await expect(bubble.getByTestId("prompt-thumb")).toHaveCount(images.length);
    await expect(bubble.getByTestId("timeline-steer")).toHaveCount(0);
    await expect(bubble.getByTestId("timeline-steer-files")).toBeVisible();
    await input.press("Control+Shift+Enter");
    expect(sent.length).toBe(2);
    expect(prompts.count()).toBe(1);

    await page.reload();
    await expect(bubble.getByTestId("prompt-file-reference")).toHaveText(file, { timeout });
    await openQueue(page);
    const panel = page.getByTestId("queue-panel");
    const row = panel.getByTestId("queued-prompt");
    const reference = row.getByTestId("prompt-file-reference");
    await expect(reference).toHaveText(file);
    await expect(row.getByTestId("steer-prompt")).toHaveCount(0);
    for (const [i, image] of images.entries())
      await expect(row.getByTestId("prompt-thumb").nth(i)).toHaveAttribute("alt", image.name);
    await row.getByRole("button", { name: /^Edit prompt 1 by / }).press("Enter");
    const editor = row.getByRole("textbox");
    await expect(editor).toHaveValue("Review");
    const edited = "Review the spacing";
    await editor.fill(edited);
    await expect(reference).toHaveText(file);
    const before = await detail();
    const initial = before.prompts.find((p) => p.status === "queued")!;
    const path = `/api/v1/work-sessions/${f.id}/prompts/${initial.id}`;
    const other = await admin.patch(path, {
      data: {
        body: "Review the color",
        expectedVersion: initial.version,
        expectedQueueRevision: before.session.queueRevision,
        operationId: randomUUID(),
      },
    });
    expect(other.status()).toBe(200);
    const save = async (status: number) => {
      const [result] = await Promise.all([
        page.waitForResponse(
          (res) => res.request().method() === "PATCH" && new URL(res.url()).pathname === path,
        ),
        row.getByRole("button", { name: /Save/ }).press("Enter"),
      ]);
      expect(result.status()).toBe(status);
      const request = UpdatePromptRequest.parse(result.request().postDataJSON());
      expect(Object.keys(request).sort()).toEqual([
        "body",
        "expectedQueueRevision",
        "expectedVersion",
        "operationId",
      ]);
      expect(request.body === edited).toBe(true);
      return request;
    };
    const stale = await save(409);
    await expect(editor).toHaveValue(edited);
    await expect(row).toContainText("Review the color");
    await expect(reference).toHaveText(file, { timeout });
    expect(await preserved("Review the color")).toBe(true);
    await row.getByRole("button", { name: "Retry edit" }).press("Enter");
    await expect(editor).toHaveValue(edited);
    const saved = await save(200);
    expect(saved.operationId !== stale.operationId && saved.expectedVersion! > stale.expectedVersion!).toBe(
      true,
    );
    await expect(editor).toHaveCount(0);
    await expect(reference).toHaveText(file, { timeout });
    expect(await preserved(edited)).toBe(true);
    await expect(row.getByTestId("prompt-thumb")).toHaveCount(images.length);
    await expectNoSidewaysScroll(page);
    await expectNoSeriousA11y(page, '[data-testid="queue-panel"]', { requireAxe: true });
    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0);
    prompts.complete();
    await confirm(f, edited, [file], 2, WORK_PROMPT_MAX_IMAGES, 1);
    await finish(f);
    expect(sent.length).toBe(2);
    expect(f.reads).toEqual({ search: 1, validate: 2 });
  });
});

test("disconnect keeps plain text until an explicit send and loss during an edit removes the file", async ({
  browser,
}, info) => {
  test.setTimeout(180_000);
  await withMentions(browser, info.project.name, async (f) => {
    const { page, detail, files, prompts, sent } = f;
    const input = box(page);
    await selectFile(f, "Offline draft");
    const original = page.viewportSize()!;
    await page.setViewportSize({ width: 320, height: 844 });
    await page.evaluate(() => {
      document.documentElement.style.fontSize = "200%";
    });
    await expect(chip(page)).toBeVisible();
    await expectNoSidewaysScroll(page);
    await expectNoSeriousA11y(page, '[data-testid="composer-form"]', { requireAxe: true });
    await shot(page, `wz-mentions-${f.mobile ? "phone" : "desktop"}-reflow`);
    await page.evaluate(() => {
      document.documentElement.style.removeProperty("font-size");
    });
    await page.setViewportSize(original);

    await files.disconnect();
    try {
      await expect(page.getByTestId("session-view")).toHaveAttribute("data-status", "host_offline", {
        timeout,
      });
      await expect(chip(page)).toHaveCount(0);
      await expect(input).toHaveValue("Offline draft ");
      await expect(input).toBeEnabled({ timeout });
      expect(sent.length).toBe(0);
      expect((await detail()).prompts.length).toBe(0);
      await input.press("Enter");
      await expect
        .poll(
          async () =>
            (await detail()).prompts.some(
              (row) => row.body === "Offline draft" && row.status === "queued" && !row.hostFileRefs,
            ),
          { timeout },
        )
        .toBe(true);
      expect(sent.length).toBe(1);
      expect(!!sent[0]?.hostFileRefs).toBe(false);
      expect(prompts.count()).toBe(0);
    } finally {
      await files.reconnect();
    }
    await confirm(f, "Offline draft", [], 1);
    await selectFile(f, "Check the edit");
    await input.press("Enter");
    const bubble = page.getByTestId("timeline-queued");
    await expect(bubble.getByTestId("prompt-file-reference")).toHaveText(file, { timeout });
    await expect(bubble.getByTestId("timeline-steer")).toHaveCount(0);
    await expect(bubble.getByTestId("timeline-steer-files")).toBeVisible();
    await bubble.getByTestId("timeline-edit").click();
    const editor = bubble.getByRole("textbox");
    await expect(editor).toHaveValue("Check the edit");
    await editor.fill("Keep this draft private");
    await refreshFiles(f, f.revoke, (proof) => !proof);
    await expect(page.getByTestId("prompt-file-reference")).toHaveCount(0);
    await expect(page.getByRole("list", { name: "Checkout references" })).toHaveCount(0);
    expect((await page.getByTestId("session-view").ariaSnapshot()).includes(file)).toBe(false);
    const queued = (await detail()).prompts.find((row) => row.status === "queued");
    expect(!!queued && !queued.hostFileRefs && queued.body === "Check the edit").toBe(true);
    prompts.complete();
    await expect
      .poll(async () => (await detail()).prompts.find((row) => row.id === queued?.id)?.status, { timeout })
      .toBe("failed");
    await expect(bubble).toHaveCount(0);
    expect(prompts.count()).toBe(1);
    expect(sent.length).toBe(2);
    expect(f.reads).toEqual({ search: 2, validate: 3 });
  });
});
