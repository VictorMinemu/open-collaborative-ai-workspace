import { expect, test } from "@playwright/test";
import { BoardCard } from "../../packages/contracts/src/board";
import { inspectionExample } from "../../packages/contracts/src/mini-app-examples";
import { MiniAppDraft, MiniAppReview } from "../../packages/contracts/src/mini-app-review";
import { BASE_URL } from "../support/actors";
import {
  applyReviewedAccess,
  appThemes,
  captureApp,
  openPanel,
  reviewPersonAccess,
  saveNote,
} from "../support/mini-app-captures";
import {
  apiBody,
  appDetails,
  appPath,
  apps,
  changeAccess,
  requestAs,
  startAppWorkspace,
  startInspectionExample,
} from "../support/mini-apps";
import { shot } from "./env";

for (const theme of appThemes)
  test(
    "an independent inspection release keeps the board projection and audience in " + theme,
    async ({ browser }, info) => {
      test.setTimeout(180_000);
      const w = await startInspectionExample(browser, info.project.name, theme);
      const { owner, reader, admin, source } = w;
      try {
        const { ask } = await w.agent();
        const page = owner.page;
        const calls: string[] = [];
        page.on("request", (r) => {
          const path = new URL(r.url()).pathname;
          if (path.startsWith("/api/v1/cards/") || path.endsWith("/mounts") || path.includes("/viewer/"))
            calls.push(path.split("/").at(-2) ?? "");
        });
        const turn = await ask(
          "Prepare an inspection panel with a monthly visit filter and shared follow-ups.",
        );
        const draft = await turn.tools.draft({ kind: "draft", ...source });
        expect(draft.ok).toBe(true);
        if (!draft.ok || draft.kind !== "draft") throw new Error("The agent did not post a draft.");
        await turn.done();
        const card = page.locator('[data-testid="agent-card"][data-kind="mini_app_draft"]').last();
        await expect(card).toContainText("App draft");
        await expect(card).not.toContainText("Inspection planner");
        await expect(page.locator("iframe")).toHaveCount(0);
        await page.reload();
        await expect(card).toBeVisible();
        await card.scrollIntoViewIfNeeded();
        await captureApp(page, "draft-card", theme);
        expect(calls).toEqual([]);
        const view = page.waitForResponse((r) => r.url().endsWith("/cards/" + draft.messageId));
        await card.getByRole("button", { name: "Review draft" }).press("Enter");
        expect((await view).status()).toBe(200);
        await expect(page).toHaveURL(BASE_URL + "/mini-apps/" + draft.appId + "?draft=" + draft.versionId);
        const mine = MiniAppDraft.parse(await apiBody(owner, "GET", apps + "/drafts/" + draft.versionId));
        await expect(
          page.locator("summary:visible").filter({ hasText: mine.digest.slice(0, 12) }),
        ).toBeVisible();
        await expect(page.locator("iframe")).toHaveCount(0);
        expect((await requestAs(reader, "GET", apps + "/drafts/" + draft.versionId)).status()).toBe(404);
        await page.getByRole("tab", { name: "Source" }).click();
        await expect(page.getByLabel("Candidate source")).toHaveValue(source.source);
        const download = page.waitForEvent("download");
        await page.getByRole("link", { name: "Download source" }).click();
        expect((await download).suggestedFilename()).toMatch(/\.txt$/);
        const previewTab = page.getByRole("tab", { name: "Preview" });
        await previewTab.click();
        const preview = page.frameLocator('iframe[title="Private preview"]');
        await expect(preview.getByText("Inspection visits")).toBeVisible();
        await expect(preview.getByText("Garden centre")).toBeVisible();
        await expect(preview.locator("body")).not.toContainText("North loading bay");
        await captureApp(page, "private-preview", theme);
        await page.getByRole("button", { name: "Close", exact: true }).click();
        await expect(previewTab).toBeFocused();
        await expect(page.locator("iframe")).toHaveCount(0);
        await page.getByRole("button", { name: "Review changes" }).click();
        const impact = page.getByRole("dialog", { name: "Review changes" });
        await expect(impact.getByRole("region", { name: "Release impact" })).toBeVisible();
        await expect(impact.getByRole("button", { name: "Request review" })).toBeEnabled();
        await captureApp(page, "review-impact", theme);
        const requested = page.waitForResponse(
          (r) => r.url().endsWith(appPath(draft.appId) + "/reviews") && r.request().method() === "POST",
        );
        await impact.getByRole("button", { name: "Request review" }).click();
        const review = MiniAppReview.parse(await (await requested).json());
        expect(review.digest).toBe(mine.digest);
        await impact.getByRole("link", { name: "Review request" }).click();
        const releaseLink = BASE_URL + "/approvals/" + review.approvalId;
        await expect(page).toHaveURL(releaseLink);
        await expect(page.getByRole("heading", { name: "Review request" })).toBeVisible();
        await expect(page.getByRole("button", { name: "Approve release" })).toHaveCount(0);
        await admin.page.goto(releaseLink);
        const approve = admin.page.getByRole("button", { name: "Approve release" });
        await expect(approve).toBeEnabled();
        const decision = admin.page.waitForResponse((r) =>
          r.url().endsWith("/approvals/" + review.approvalId + "/decision"),
        );
        await approve.click();
        expect((await decision).status()).toBe(200);
        await expect.poll(async () => (await appDetails(admin, draft.appId)).active).toBe(true);
        const details = await appDetails(admin, draft.appId);
        expect(details.summary.scope.digest).toBe(mine.digest);
        await admin.page.goto(BASE_URL + "/mini-apps/" + draft.appId);
        await expect(admin.page.getByRole("button", { name: "Manage access" })).toBeVisible();
        await captureApp(admin.page, "published", theme);
        expect((await requestAs(reader, "GET", appPath(draft.appId))).status()).toBe(404);
        const share = await reviewPersonAccess(admin.page, reader);
        await applyReviewedAccess(share, appPath(draft.appId));
        await changeAccess(
          admin,
          draft.appId,
          { kind: "person", id: owner.userId },
          details.collections.map((c) => ({
            id: c.id,
            read: true,
            write: c.writable,
            export: false,
            recipient: false,
          })),
        );
        const one = await openPanel(owner, details);
        const two = await openPanel(reader, details);
        expect(one.mountId).not.toEqual(two.mountId);
        await expect(two.frame.getByText("South workshop")).toBeVisible();
        await two.frame.getByLabel("Month").fill("2026-12");
        await expect(two.frame.getByText("South workshop")).toHaveCount(0);
        await expect(two.frame.getByText("Pre-report missing", { exact: true })).toHaveCount(1);
        await expect(two.frame.getByText("East warehouse")).toBeVisible();
        await expect(two.frame.locator("body")).not.toContainText(w.marker);
        const boardPath = w.cards + "/" + w.ids[0];
        const original = BoardCard.parse(await apiBody(owner, "GET", boardPath));
        const site = "North loading bay · Gate 2";
        const changed = BoardCard.parse(
          await apiBody(owner, "PATCH", boardPath, {
            expectedVersion: original.version,
            fields: { ...original.fields, site },
          }),
        );
        expect(changed.version).toBe(original.version + 1);
        expect(changed.fields.private_note === w.marker).toBe(true);
        await expect(two.frame.getByText(site, { exact: true })).toBeVisible();
        await expect(two.frame.getByLabel("Month")).toHaveValue("2026-12");
        await expect(two.frame.locator("body")).not.toContainText(w.marker);
        await saveNote(one.frame, page, "Confirm access with reception");
        await expect(
          two.frame.getByText("Confirm access with reception", { exact: true }).first(),
        ).toBeVisible();
        await captureApp(reader.page, "inspection", theme);
        await two.frame.getByLabel("Month").fill("2027-02");
        await expect(two.frame.getByText("No visits this month.")).toBeVisible();
        await captureApp(reader.page, "empty", theme);
        test.info().annotations.push({ type: "mini-app-control", description: "inspected-release" });
      } finally {
        await w.close();
      }
    },
  );

test("reports unsupported input as a plain reply and never creates a draft", async ({ browser }, info) => {
  test.setTimeout(120_000);
  const w = await startAppWorkspace(browser, info.project.name);
  try {
    const { cell, ask } = await w.agent();
    const turn = await ask("Add a rotating globe to the inspection schedule.");
    const result = await turn.tools.draft({
      kind: "draft",
      manifest: inspectionExample.manifest,
      source: "<ocw-globe></ocw-globe>",
    });
    if (result.ok || result.code !== "app_invalid")
      throw new Error("Expected a fixed unsupported-content refusal.");
    await cell.reply(turn.turn, result.sentence);
    await turn.done();
    const { page } = w.owner;
    await expect(
      page.getByText("This mini app contains unsupported content.", { exact: true }),
    ).toBeVisible();
    await expect(page.locator('iframe,[data-kind="mini_app_draft"]')).toHaveCount(0);
    await expect(page.locator("body")).not.toContainText("ocw-globe");
    expect(await apiBody(w.owner, "GET", apps + "/drafts")).toEqual({ drafts: [] });
    await shot(page, "0737-unsupported-" + info.project.name, "css");
    test.info().annotations.push({ type: "mini-app-control", description: "unsupported-input" });
  } finally {
    await w.close();
  }
});
