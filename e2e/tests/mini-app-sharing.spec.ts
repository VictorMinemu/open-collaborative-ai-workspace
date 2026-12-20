import { expect, test } from "@playwright/test";
import { BASE_URL } from "../support/actors";
import {
  applyReviewedAccess,
  appThemes,
  captureApp,
  openPanel,
  reviewPersonAccess,
} from "../support/mini-app-captures";
import { appClient } from "../support/mini-app-client";
import { noAppResidue, refusedAfterReconnect } from "../support/mini-app-revocation";
import {
  apiBody,
  appDetails,
  appPath,
  changeAccess,
  idOf,
  publishFor,
  requestAs,
  startInspectionExample,
} from "../support/mini-apps";

for (const theme of appThemes)
  test(
    "explains overlapping grants, preserves board boundaries and clears a retired app in " + theme,
    async ({ browser }, info) => {
      test.setTimeout(180_000);
      const w = await startInspectionExample(browser, info.project.name, theme);
      const { admin, owner, reader } = w;
      try {
        const details = await publishFor(w, w.source, [owner]);
        const { scope, title } = details.summary;
        const path = appPath(scope.appId);
        await admin.page.goto(BASE_URL + "/mini-apps/" + scope.appId);
        const share = await reviewPersonAccess(admin.page, reader);
        await expect(share).toContainText("1 eligible person");
        await expect(share).toContainText("Sharing an app does not grant access to its board.");
        await captureApp(admin.page, "share-preview", theme);
        const foreign = await requestAs(reader, "GET", path);
        expect(foreign.status()).toBe(404);
        expect((await foreign.text()).includes(title)).toBe(false);
        await applyReviewedAccess(share, path);
        const person = { kind: "person" as const, id: reader.userId };
        const team = { kind: "team" as const, id: w.unitId };
        const organization = { kind: "organization" as const, id: owner.organizationId };
        const rights = details.collections.map((c) => ({
          id: c.id,
          read: true,
          write: false,
          export: false,
          recipient: false,
        }));
        const teamView = await changeAccess(admin, scope.appId, team, rights);
        expect(teamView.retained).toBeGreaterThan(0);
        const overlap = await changeAccess(admin, scope.appId, person, null);
        expect(overlap.retained).toBe(1);
        const throughTeam = await appDetails(reader, scope.appId);
        expect(throughTeam.summary.audience).toBe("team");
        const through = await openPanel(reader, throughTeam);
        await expect(through.frame.getByText("East warehouse")).toBeVisible();
        await expect(through.frame.getByRole("button", { name: "Add note" })).toHaveCount(0);
        const memberPath = "/api/v1/permission-rules";
        const deny = idOf(
          await apiBody(admin, "POST", memberPath, {
            subjectKind: "user",
            subjectId: reader.userId,
            permission: "mini_app.use",
            effect: "deny",
          }),
        );
        await expect(through.holder).toHaveCount(0);
        expect([403, 404]).toContain((await requestAs(reader, "GET", path)).status());
        await apiBody(admin, "DELETE", memberPath + "/" + deny);
        await changeAccess(admin, scope.appId, organization, rights);
        await changeAccess(admin, scope.appId, team, null);
        expect((await appDetails(reader, scope.appId)).summary.audience).toBe("organization");
        const hiddenBoard = await requestAs(w.reviewer, "GET", w.cards + "/" + w.ids[0]);
        expect(hiddenBoard.status()).toBe(404);
        expect((await hiddenBoard.text()).includes(w.marker)).toBe(false);
        const active = await openPanel(reader, details);
        await expect(active.frame.getByText("East warehouse")).toBeVisible();
        const old = await appClient(reader, scope);
        await changeAccess(admin, scope.appId, organization, null);
        await expect(active.holder).toHaveCount(0);
        await expect(
          reader.page.getByText("This app is unavailable.", { exact: true }).first(),
        ).toBeVisible();
        await noAppResidue(reader.page, [title, "East warehouse", w.marker]);
        await captureApp(reader.page, "grant-revoked", theme);
        const expired = await old.send({ op: "ocw.db.query", alias: "visits", query: {} });
        expect([404, 409]).toContain(expired.status());
        const revoked = await requestAs(reader, "GET", path);
        expect(revoked.status()).toBe(404);
        const body = await revoked.text();
        expect(
          [scope.digest, scope.releaseId, title, w.marker, "count", "version"].some((t) => body.includes(t)),
        ).toBe(false);
        expect((await requestAs(reader, "GET", w.cards + "/" + w.ids[0])).status()).toBe(200);
        await refusedAfterReconnect(reader.page, active.mountId, 0);
        await changeAccess(admin, scope.appId, person, rights);
        const back = await openPanel(reader, details);
        expect(back.mountId).not.toBe(active.mountId);
        await expect(back.frame.getByText("East warehouse")).toBeVisible();
        const { bot, ask } = await w.agent();
        const turn = await ask("Link this inspection in the conversation.");
        const linked = await turn.tools.draft({ kind: "reference", scope });
        expect(linked.ok).toBe(true);
        await turn.done();
        const author = await openPanel(owner, details);
        await expect(author.frame.getByText("East warehouse")).toBeVisible();
        await admin.page.goto(BASE_URL + "/mini-apps/" + scope.appId);
        await admin.page.getByRole("button", { name: "Unpublish", exact: true }).click();
        await admin.page
          .getByRole("dialog", { name: /Unpublish release/ })
          .getByRole("button", { name: "Unpublish", exact: true })
          .click();
        await expect(author.holder).toHaveCount(0);
        await expect(back.holder).toHaveCount(0);
        await owner.page.goto(BASE_URL + "/agent/" + bot.id + "/c/" + bot.dmId);
        const card = owner.page.locator('[data-testid="agent-card"][data-kind="mini_app"]').last();
        await expect(card).not.toContainText(title);
        await card.getByRole("button", { name: "Open app" }).click();
        await expect(card).toContainText("This app is unavailable.");
        await expect(owner.page.locator("iframe")).toHaveCount(0);
        test.info().annotations.push({ type: "mini-app-control", description: "overlap-retired" });
      } finally {
        await w.close();
      }
    },
  );
