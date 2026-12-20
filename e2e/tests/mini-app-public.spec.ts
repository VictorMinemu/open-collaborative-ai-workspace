import { expect, test } from "@playwright/test";
import { appThemes, captureApp } from "../support/mini-app-captures";
import { appClient } from "../support/mini-app-client";
import {
  anonymousPost,
  approvePublic,
  hiddenResponse,
  preparePublic,
  revealLink,
  revokeLink,
  visitPublic,
} from "../support/mini-app-public";
import { appPath, requestAs, startAppWorkspace } from "../support/mini-apps";
import { shot } from "./env";

test.use({ trace: "off", screenshot: "off", video: "off" });

for (const theme of appThemes)
  test(
    "serves only approved immutable fields and retires public links in " + theme,
    async ({ browser }, info) => {
      test.setTimeout(170_000);
      expect(process.env.OCW_APP_PUBLIC_ENABLED).toBe("on");
      const w = await startAppWorkspace(browser, info.project.name, theme);
      try {
        const p = await preparePublic(w);
        if (!p.row || p.request.proposal.mode !== "read") throw new Error("Expected read-only test source.");
        const path = appPath(p.appId);
        const proposal = { ...p.request.proposal, fields: ["site", "report"] };
        const bad = await requestAs(w.admin, "POST", path + "/impact", { ...p.request, proposal });
        expect(bad.ok()).toBe(false);
        const approved = await approvePublic(w, p);
        const first = await revealLink(w, p);
        const again = await requestAs(w.admin, "POST", path + "/public/activate", {
          scope: p.scope,
          previewId: approved.previewId,
        });
        expect(again.ok()).toBe(false);
        const revised = "Current internal address";
        const writer = await appClient(w.owner, p.scope);
        const edit = await writer.run({
          op: "ocw.db.update",
          alias: "visits",
          id: p.row,
          version: 1,
          values: { site: revised },
          unset: [],
        });
        expect(edit.kind).toBe("saved");
        const now = await writer.run({ op: "ocw.db.get", alias: "visits", id: p.row });
        expect(JSON.stringify(now).includes(revised)).toBe(true);
        await writer.close();
        const privateFields = [
          p.row,
          p.scope.appId,
          p.scope.digest,
          p.scope.releaseId,
          p.privateText,
          p.hiddenSite,
          revised,
          "private_note",
        ];
        const visitor = await visitPublic(w, first.handle, privateFields);
        const { page, content, frame } = visitor;
        await expect(page.getByText("Public copy", { exact: true })).toBeVisible();
        await expect(content.getByText("West annex", { exact: true })).toBeVisible();
        await expect(content.locator("input,button,textarea,select")).toHaveCount(0);
        await expect(content.locator("body")).not.toContainText(revised);
        await captureApp(page, "public-copy", theme);
        if (theme === "light") {
          for (const op of ["query", "subscribe", "export", "update", "submit"]) {
            expect(await anonymousPost(page, first.handle, { op })).toEqual(hiddenResponse);
          }
        }
        const rotated = await revealLink(w, p, "rotate");
        expect(rotated.handle === first.handle).toBe(false);
        expect(rotated.link.expiresAt).toBe(first.link.expiresAt);
        await expect(frame).toHaveCount(0, { timeout: 18_000 });
        await expect(page.getByText("This link is unavailable.")).toBeVisible();
        expect(await anonymousPost(page, first.handle, { op: "open" })).toEqual(hiddenResponse);
        const replacement = await visitPublic(w, rotated.handle, privateFields);
        await expect(replacement.content.getByText("West annex", { exact: true })).toBeVisible();
        await revokeLink(w, p);
        await expect(replacement.frame).toHaveCount(0, { timeout: 18_000 });
        await expect(replacement.page.getByText("This link is unavailable.")).toBeVisible();
        await shot(replacement.page, "0737-public-revoked-" + info.project.name + "-" + theme, "css");
        expect(await anonymousPost(replacement.page, rotated.handle, { op: "open" })).toEqual(hiddenResponse);
        expect(replacement.observations.privateTraffic).toBe(false);
        test.info().annotations.push({ type: "mini-app-control", description: "snapshot-retired" });
      } finally {
        await w.close();
      }
    },
  );
