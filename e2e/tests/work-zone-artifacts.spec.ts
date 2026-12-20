import { randomUUID } from "node:crypto";
import { type APIRequestContext, expect, type Request, type Route, request, test } from "@playwright/test";
import { Invitation, MeResponse } from "../../packages/contracts/src/identity";
import { WORK_SESSION_GRAINS as G } from "../../packages/contracts/src/permissions";
import {
  type SessionArtifactItem,
  SessionArtifactPublishRequest,
  SessionArtifactTransferStatus,
} from "../../packages/contracts/src/session-artifacts";
import { ok } from "../support/artifact-actors";
import {
  type ArtifactBrowser,
  artifactAxeCode,
  artifactList,
  artifactPath,
  artifactRead,
  artifactRule,
  assertCollaborator,
  assertHeldRead,
  assertPublication,
  checkOriginalDownload,
  enterSession,
  openArtifactFiles,
  publishArtifact,
  selectArtifact,
  withArtifactBrowser,
} from "../support/artifact-browser";
import { withArtifactReadHeld } from "../support/artifact-pause";
import { assertArtifactProof } from "../support/artifact-proof";
import {
  artifactCounts,
  artifactTransferCount,
  isolateArtifactActor,
  releaseArtifactActor,
} from "../support/artifact-receipts";

const timeout = { timeout: 30_000 };
function check(value: unknown): asserts value {
  if (!value) throw Error("Invalid artifact observation");
}
function width(project: string) {
  check(project === "mobile" || project === "desktop");
  return project === "mobile" ? 390 : 1440;
}
async function linkStatus(
  api: APIRequestContext,
  f: ArtifactBrowser,
  item: SessionArtifactItem,
  action: "preview" | "download",
) {
  const response = await api.post(`${artifactPath(f)}/${item.artifactId}/links`, {
    data: { version: item.version, action },
    maxRedirects: 0,
  });
  try {
    return response.status();
  } finally {
    await response.dispose();
  }
}

async function foreignReader(f: ArtifactBrowser) {
  const tag = randomUUID();
  const email = `access-${tag}@ocw.test`;
  const password = randomUUID();
  const { apiAs } = await import("../support/actors");
  const { API_URL } = await import("./env");
  const invite = Invitation.parse(
    await ok(await f.admin.post("/api/v1/invitations", { data: { role: "developer", email } })),
  );
  check(invite.email === email && invite.status === "pending" && invite.role === "developer");
  const api = await request.newContext({
    baseURL: API_URL,
    extraHTTPHeaders: { origin: process.env.OCW_E2E_BASE_URL! },
    maxRedirects: 0,
  });
  let accepted: string | undefined;
  let moved = false;
  f.defer(async () => {
    if (!accepted) await ok(await f.admin.delete(`/api/v1/invitations/${invite.id}`));
    else if (moved) await releaseArtifactActor(accepted, tag);
    else await ok(await f.admin.post(`/api/v1/members/${accepted}/deactivate`, { data: {} }));
  });
  try {
    const joined = MeResponse.parse(
      await ok(
        await api.post(`/api/v1/invitations/${invite.id}/accept`, {
          data: { name: "Elsewhere", password },
        }),
      ),
    );
    accepted = joined.user.id;
    check(
      joined.user.email === email &&
        joined.organization.id === f.organizationId &&
        joined.organization.role === "developer",
    );
    check((await api.post("/api/auth/sign-out", { data: {} })).status() === 200);
  } finally {
    await api.dispose();
  }
  await isolateArtifactActor(accepted, tag);
  moved = true;
  const other = await apiAs({ email, password });
  f.defer(async () => {
    try {
      check((await other.post("/api/auth/sign-out", { data: {} })).status() === 200);
    } finally {
      await other.dispose();
    }
  });
  const me = MeResponse.parse(await ok(await other.get("/api/v1/me")));
  check(me.user.id === accepted && me.organization.id === tag && me.organization.role === "standard");
  return other;
}

async function mentionOnly(f: ArtifactBrowser) {
  const { page } = f.owner;
  const box = page.getByRole("textbox", { name: "Prompt", exact: true });
  await box.fill("Review @repo", timeout);
  const choice = page.getByRole("option", { name: f.file, exact: true });
  await expect(choice).toBeVisible(timeout);
  if (f.width === 390) await choice.tap();
  else await box.press("Enter");
  const remove = page.getByRole("button", { name: `Remove reference ${f.file}`, exact: true });
  await expect(remove).toBeVisible(timeout);
  await remove.press("Enter");
  await box.fill("");
  check(
    (await artifactTransferCount(f.sessionId)) === 0 && (await artifactList(f, f.owner)).items.length === 0,
  );
}

// Pin the first browser poll while the real device is still completing. A refresh
// loses the terminal GET reply. A replacement signed device would invalidate the selection.
async function shareAcrossReload(f: ArtifactBrowser) {
  const { owner, alex } = f;
  const { page } = owner;
  const confirm = await selectArtifact(f);
  const path = artifactPath(f);
  const poll = `**${path}/transfers/*`;
  let requests = 0;
  let received: string | undefined;
  let published: string | undefined;
  let observed: string | undefined;
  const count = (req: Request) => {
    if (req.method() === "POST" && new URL(req.url()).pathname === path) requests++;
  };
  const resume = Promise.withResolvers<void>();
  const dismiss = Promise.withResolvers<void>();
  let reading: Promise<void> | undefined;
  let failed = false;
  const intercept = async (route: Route) => {
    if (route.request().method() !== "GET" || reading) return route.continue();
    received = new URL(route.request().url()).pathname.split("/").at(-1);
    reading = (async () => {
      await resume.promise;
      const reply = await route.fetch({ maxRedirects: 0, maxRetries: 0, timeout: 15_000 });
      try {
        const status = SessionArtifactTransferStatus.parse(await ok(reply));
        check(status.status === "published" && status.transferId === received);
        published = status.artifactId;
        await dismiss.promise;
      } finally {
        await reply.dispose();
      }
    })().catch(() => {
      failed = true;
    });
    await reading;
    await route.abort("failed");
  };
  page.on("request", count);
  await page.route(poll, intercept);
  try {
    const receipt = await withArtifactReadHeld(1, async ({ held, release }) => {
      const pending = page.waitForResponse(
        (r) => new URL(r.url()).pathname === path && r.request().method() === "POST",
        timeout,
      );
      await confirm.press("Enter", timeout);
      const reply = await pending;
      const command = SessionArtifactPublishRequest.parse(reply.request().postDataJSON());
      check(
        reply.status() === 202 &&
          command.recipientIds.length === 1 &&
          command.recipientIds[0] === alex.userId,
      );
      const transfer = SessionArtifactTransferStatus.parse(await reply.json());
      check(transfer.status === "pending");
      await held();
      await expect.poll(() => received === transfer.transferId, { timeout: 10_000 }).toBe(true);
      await release();
      return { operationId: command.operationId, transferId: transfer.transferId };
    });
    const lookup = async () =>
      SessionArtifactTransferStatus.parse(
        await ok(await owner.api.get(`${path}/transfers/${receipt.transferId}`)),
      );
    await expect.poll(async () => (await lookup()).status, timeout).toBe("published");
    resume.resolve();
    await expect.poll(() => failed || !!published, timeout).toBe(true);
    check(!failed && published);
    observed = published;
    await page.reload({ waitUntil: "domcontentloaded" });
    dismiss.resolve();
    await reading;
    const files = await openArtifactFiles(page);
    await expect(files.getByRole("heading", { name: f.file, exact: true })).toBeVisible(timeout);
    const current = await lookup();
    check(
      current.status === "published" && current.transferId === received && current.artifactId === observed,
    );
    const { items } = await artifactList(f, owner);
    const item = items[0];
    check(
      items.length === 1 &&
        item &&
        item.artifactId === observed &&
        item.canDownload &&
        item.canShare &&
        item.sizeBytes === f.sizeBytes &&
        item.shares?.some((s) => s.recipientId === alex.userId && s.state === "active"),
    );
    const counts = await artifactCounts({
      ...receipt,
      sessionId: f.sessionId,
      artifactId: item.artifactId,
      ownerId: owner.userId,
      recipientId: alex.userId,
    });
    assertPublication({ ...counts, ...receipt, requests }, receipt.operationId, current.transferId);
    return item;
  } finally {
    resume.resolve();
    dismiss.resolve();
    await reading;
    await page.unroute(poll, intercept);
    page.off("request", count);
  }
}

async function previewOnly(f: ArtifactBrowser, item: SessionArtifactItem) {
  const { alex } = f;
  await enterSession(f, alex);
  const files = await openArtifactFiles(alex.page);
  await expect(files.getByRole("heading", { name: f.file, exact: true })).toBeVisible(timeout);
  const trigger = files.getByRole("button", { name: "Preview", exact: true });
  await trigger.press("Enter");
  const close = files.getByRole("button", { name: "Close preview", exact: true });
  await expect(close).toBeFocused(timeout);
  await expect(files.locator("pre")).toContainText("Project report item");
  await close.press("Escape");
  await expect(trigger).toBeFocused();
  await expect(files.getByRole("button", { name: "Download", exact: true })).toHaveCount(0);
  await expect(files.getByText("Manage access", { exact: true })).toHaveCount(0);
  check((await linkStatus(alex.api, f, item, "download")) === 404);
}

async function downloadControls(f: ArtifactBrowser, item: SessionArtifactItem) {
  const { grantArtifactFiles } = await import("../support/artifact-desktop");
  const { alex, owner, reviewer } = f;
  const refuse = async () => check((await linkStatus(alex.api, f, item, "download")) === 404);
  const removeWildcard = await artifactRule(f, alex.userId, f.unitId, "work_session.*");
  await refuse();
  await removeWildcard();
  await grantArtifactFiles({
    profile: "web",
    admin: f.admin,
    defer: f.defer,
    subjectId: alex.userId,
    unitId: f.unitId,
    permissions: [G.FILES_DOWNLOAD],
  });
  await enterSession(f, alex);
  await checkOriginalDownload(owner, f);
  await checkOriginalDownload(alex, f);
  for (const permission of [G.FILES_VIEW, G.FILES_DOWNLOAD] as const) {
    const restore = await artifactRule(f, alex.userId, null, permission, "deny");
    await refuse();
    check((await linkStatus(alex.api, f, item, "preview")) === (permission === G.FILES_VIEW ? 404 : 200));
    await restore();
    check((await linkStatus(alex.api, f, item, "download")) === 200);
  }
  await assertCollaborator(f);
  const other = await foreignReader(f);
  check(
    (await linkStatus(other, f, item, "preview")) === 404 &&
      (await linkStatus(other, f, item, "download")) === 404,
  );
  const unrelated = await publishArtifact(f, { file: "private.txt", recipient: reviewer });
  check(
    unrelated.artifactId !== item.artifactId &&
      (await linkStatus(reviewer.api, f, unrelated, "preview")) === 200,
  );
  check(
    (await linkStatus(alex.api, f, unrelated, "download")) === 404 &&
      (await linkStatus(alex.api, f, item, "download")) === 200,
  );
}

test("a selected checkout report remains one publication across a lost status reply", async ({
  browser,
}, info) => {
  assertArtifactProof("web");
  test.setTimeout(180_000);
  await withArtifactBrowser(browser, width(info.project.name), async (f) => {
    await mentionOnly(f);
    const item = await shareAcrossReload(f);
    await previewOnly(f, item);
    await downloadControls(f, item);
  });
});

async function changeShare(f: ArtifactBrowser, item: SessionArtifactItem, target: string, grant: boolean) {
  const files = await openArtifactFiles(f.owner.page);
  const menu = files.getByText("Manage access", { exact: true });
  const select = files.getByRole("combobox", { name: new RegExp(item.version.toString(), "u") });
  if (!(await select.isVisible())) await menu.press("Enter", timeout);
  await select.selectOption(target, timeout);
  const button = files.getByRole("button", { name: grant ? "Grant access" : "Revoke access", exact: true });
  await button.press("Enter", timeout);
  const share = async () => {
    const items = (await artifactList(f, f.owner)).items;
    return items
      .find((i) => i.artifactId === item.artifactId && i.version === item.version)
      ?.shares?.find((s) => s.recipientId === target);
  };
  await expect.poll(async () => (await share())?.state, { timeout: 8500 }).toBe(grant ? "active" : "revoked");
  const current = await share();
  check(current);
  return current;
}

async function heldDelivery(
  f: ArtifactBrowser,
  item: SessionArtifactItem,
  action: "preview" | "download",
  nth: 1 | 2,
) {
  const { owner, alex } = f;
  const files = await openArtifactFiles(alex.page);
  const heading = files.getByRole("heading", { name: f.file, exact: true });
  await expect(heading).toBeVisible(timeout);
  await expect(files.locator("pre")).toHaveCount(0);
  const link = await artifactRead(f, alex, item, action);
  await link.permitted();
  await link.refused(owner);
  await files.getByRole("button", { name: "Preview", exact: true }).press("Enter", timeout);
  await expect(files.getByRole("button", { name: "Close preview", exact: true })).toBeFocused(timeout);
  await expect(files.locator("pre")).toContainText("Project report item");
  const prior = await withArtifactReadHeld(nth, async ({ held, release }) => {
    const delivery = await link.start(alex);
    let complete = false;
    try {
      await held();
      const expected = nth === 1 ? 0 : 256 * 1024;
      await expect.poll(async () => (await delivery.snapshot()).bytes, { timeout: 3000 }).toBe(expected);
      const before = await delivery.snapshot();
      check(!before.done);
      const revoked = await changeShare(f, item, alex.userId, false);
      await release();
      complete = true;
      assertHeldRead(nth, before.bytes, await delivery.finish());
      return revoked;
    } finally {
      if (!complete) await delivery.close();
    }
  });
  await expect(files.locator("pre")).toHaveCount(0, timeout);
  await expect(heading).toHaveCount(0, timeout);
  await expect(files.getByRole("heading", { name: "Session files", exact: true })).toBeFocused(timeout);
  check((await artifactList(f, alex)).items.length === 0);
  await assertCollaborator(f);
  await link.refused(alex);
  const next = await changeShare(f, item, alex.userId, true);
  check(
    next.generation === prior.generation + 1 && next.shareId !== prior.shareId && Date.now() < link.expiresAt,
  );
  await link.refused(alex);
  await expect(heading).toBeVisible(timeout);
  await expect(files.locator("pre")).toHaveCount(0);
  await (await artifactRead(f, alex, item, action)).permitted();
}

test("withdrawal stops a pending preview and the next original chunk across readers", async ({
  browser,
}, info) => {
  assertArtifactProof("web");
  test.setTimeout(240_000);
  const { grantArtifactFiles } = await import("../support/artifact-desktop");
  const { expectNoSidewaysScroll } = await import("../support/layout");
  const { waitForTransitions } = await import("../support/a11y");
  const { default: AxeBuilder } = await import("@axe-core/playwright");
  await withArtifactBrowser(browser, width(info.project.name), async (f) => {
    const { alex, reviewer } = f;
    const item = await publishArtifact(f);
    await changeShare(f, item, reviewer.userId, true);
    await grantArtifactFiles({
      profile: "web",
      admin: f.admin,
      defer: f.defer,
      unitId: f.unitId,
      subjectId: alex.userId,
      permissions: [G.FILES_DOWNLOAD],
    });
    await enterSession(f, alex);
    await enterSession(f, reviewer);
    const retained = await artifactRead(f, reviewer, item, "preview");
    await retained.permitted();
    const reviewFiles = await openArtifactFiles(reviewer.page);
    await expect(reviewFiles.getByRole("heading", { name: f.file, exact: true })).toBeVisible(timeout);
    for (const colorScheme of ["light", "dark"] as const) {
      await alex.page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      await alex.page.evaluate(() => {
        document.documentElement.style.fontSize = "200%";
      });
      const files = await openArtifactFiles(alex.page);
      await expect(files.getByRole("button", { name: "Download", exact: true })).toBeVisible(timeout);
      const panel = '[data-testid="session-panel"]';
      await alex.page.evaluate(async () => {
        await document.fonts.ready;
      });
      await waitForTransitions(alex.page.locator(panel));
      await expectNoSidewaysScroll(alex.page);
      // Keep the complete panel and all axe rules at 200%. The isolated reporter
      // retains only the source position of the first blocking category.
      const scan = async (selector: string) =>
        artifactAxeCode((await new AxeBuilder({ page: alex.page }).include(selector).analyze()).violations);
      const code = await scan(panel);
      const inFiles = code === 1 && (await scan(`${panel} [aria-label="Session files"]`)) === 1;
      if (colorScheme === "light") {
        check(!inFiles);
        check(code !== 1);
        check(code !== 2);
        check(code !== 3);
        check(code !== 4);
        check(code !== 5);
        check(code === 0);
      } else {
        check(!inFiles);
        check(code !== 1);
        check(code !== 2);
        check(code !== 3);
        check(code !== 4);
        check(code !== 5);
        check(code === 0);
      }
    }
    await heldDelivery(f, item, "preview", 1);
    await heldDelivery(f, item, "download", 1);
    await heldDelivery(f, item, "download", 2);
    await retained.permitted();
    await expect(reviewFiles.getByRole("heading", { name: f.file, exact: true })).toBeVisible(timeout);
    await expect
      .poll(() => Date.now() > retained.expiresAt + 250, { timeout: 65_000, intervals: [500, 1000] })
      .toBe(true);
    await retained.refused(reviewer);
    await (await artifactRead(f, reviewer, item, "preview")).permitted();
    await enterSession(f, alex);
    await checkOriginalDownload(alex, f);
  });
});
