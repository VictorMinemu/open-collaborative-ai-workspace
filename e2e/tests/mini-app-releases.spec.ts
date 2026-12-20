import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { inspectionExample, sampleVisit } from "../../packages/contracts/src/mini-app-examples";
import { MiniAppDraft, MiniAppHistory, MiniAppReview } from "../../packages/contracts/src/mini-app-review";
import { BASE_URL } from "../support/actors";
import { appThemes, captureApp, openPanel } from "../support/mini-app-captures";
import { appClient } from "../support/mini-app-client";
import { requireTwoPublishers, showReview, vote } from "../support/mini-app-reviews";
import {
  apiBody,
  appDetails,
  appPath,
  apps,
  publishFor,
  requestAs,
  requestReview,
  startAppWorkspace,
} from "../support/mini-apps";

for (const theme of appThemes)
  test(
    "rejects stale votes, enforces independent migration seats and recovers later edits in " + theme,
    async ({ browser }, info) => {
      test.setTimeout(190_000);
      const w = await startAppWorkspace(browser, info.project.name, theme);
      const { admin, reviewer, owner, reader } = w;
      let restore: (() => Promise<void>) | undefined;
      try {
        const first = await publishFor(w, inspectionExample);
        const scope = first.summary.scope;
        const { appId } = scope;
        const path = appPath(appId);
        const client = await appClient(owner, scope);
        const saved = await client.run({ op: "ocw.db.create", alias: "visits", values: sampleVisit });
        if (saved.kind !== "saved") throw new Error("Expected one test record.");
        const old = await openPanel(reader, first);
        await expect(old.frame.getByText("West annex")).toBeVisible();
        const source = structuredClone(inspectionExample);
        const visits = source.manifest.collections[0]!;
        visits.fields = visits.fields.filter((f) => f.id !== "priority");
        restore = await requireTwoPublishers(admin, reviewer, "migration");
        // Withdrawals and denials leave the immutable draft available for a new impact.
        const draft = MiniAppDraft.parse(
          await apiBody(owner, "POST", apps + "/drafts", {
            ...source,
            base: scope,
            requestId: randomUUID(),
          }),
        );
        async function propose() {
          const review = await requestReview(owner, appId, {
            kind: "release",
            versionId: draft.versionId,
            transforms: [{ kind: "retain", field: "priority", collectionId: visits.id }],
          });
          expect(review.impact).toMatchObject({ kind: "migration", retained: 1, rejected: 0 });
          expect(review.base).toEqual(scope);
          expect(review.digest).toBe(draft.digest);
          expect(review.digest).not.toBe(scope.digest);
          return review;
        }
        const stale = await propose();
        const reviewView = await showReview(admin, stale);
        await expect(reviewView).not.toContainText("West annex");
        await expect(reviewView).toContainText("0 of 2 approvals");
        const changed = await client.run({
          op: "ocw.db.update",
          alias: "visits",
          id: saved.id,
          version: saved.version,
          values: { site: "Updated appointment" },
          unset: [],
        });
        expect(changed).toEqual({ kind: "saved", id: saved.id, version: 2 });
        await vote(admin, stale, "Approve migration", "stale");
        await captureApp(admin.page, "stale-review", theme);
        expect((await appDetails(owner, appId)).summary.scope).toEqual(scope);
        const stalePath = path + "/reviews/" + stale.previewId;
        const check = await requestAs(owner, "GET", stalePath);
        expect(check.status()).toBe(409);
        expect((await check.json()).error.code).toBe("mini_app_stale");
        await owner.page.goto(BASE_URL + "/approvals/" + stale.approvalId);
        const withdraw = owner.page.getByRole("button", { name: "Withdraw request", exact: true });
        await expect(withdraw).toBeEnabled();
        await expect(owner.page.getByRole("button", { name: "Approve migration" })).toHaveCount(0);
        const withdrawn = owner.page.waitForResponse(
          (r) => r.url().endsWith(stalePath + "/withdraw") && r.request().method() === "POST",
        );
        await withdraw.click();
        expect((await withdrawn).status()).toBe(200);
        await expect(withdraw).toHaveCount(0);
        const refused = await propose();
        expect(refused.previewId).not.toBe(stale.previewId);
        expect(refused.approvalId).not.toBe(stale.approvalId);
        const partial = await showReview(admin, refused);
        await vote(admin, refused, "Approve migration", "pending");
        await expect(partial.getByText("1 of 2 approvals", { exact: true })).toBeVisible();
        await expect(admin.page.getByRole("button", { name: "Approve migration" })).toHaveCount(0);
        await showReview(reviewer, refused);
        await vote(reviewer, refused, "Reject", "denied");
        expect((await appDetails(owner, appId)).summary.scope).toEqual(scope);
        const proposal = await propose();
        expect(new Set([stale.previewId, refused.previewId, proposal.previewId]).size).toBe(3);
        expect(new Set([stale.approvalId, refused.approvalId, proposal.approvalId]).size).toBe(3);
        await showReview(reviewer, proposal);
        await vote(reviewer, proposal, "Approve migration", "pending");
        await showReview(admin, proposal);
        await vote(admin, proposal, "Approve migration", "applied");
        await expect(old.holder).toHaveCount(0);
        const second = await appDetails(reader, appId);
        expect(second.summary.scope).toMatchObject({
          digest: proposal.digest,
          generation: scope.generation + 1,
        });
        expect(second.summary.scope.releaseId).not.toBe(scope.releaseId);
        // A retired generation is indistinguishable from an inaccessible app.
        const retired = await requestAs(reader, "POST", path + "/mounts", { scope });
        expect(retired.status()).toBe(404);
        const denied = await retired.text();
        expect([scope.digest, "Updated appointment", "handle"].some((value) => denied.includes(value))).toBe(
          false,
        );
        const oldReply = await client.send({ op: "ocw.db.query", alias: "visits", query: {} });
        expect([404, 409]).toContain(oldReply.status());
        expect((await oldReply.text()).includes("Updated appointment")).toBe(false);
        const next = await appClient(reader, second.summary.scope);
        const migrated = await next.run({ op: "ocw.db.get", id: saved.id, alias: "visits" });
        if (migrated.kind !== "page" || !migrated.rows[0])
          throw new Error("Expected the released projection.");
        expect(migrated.rows[0].values).not.toHaveProperty("priority");
        expect(migrated.rows[0].values.site).toBe("Updated appointment");
        const later = await next.run({
          op: "ocw.db.update",
          alias: "visits",
          id: saved.id,
          version: migrated.rows[0].version,
          values: { site: "Appointment after migration" },
          unset: [],
        });
        expect(later.kind).toBe("saved");
        await admin.page.goto(BASE_URL + "/mini-apps/" + appId);
        const history = admin.page.getByRole("region", { name: "Release history" });
        await history.getByRole("button", { name: "Review recovery", exact: true }).click();
        const recover = admin.page.getByRole("dialog", { name: "Review recovery" });
        await expect(recover.getByRole("button", { name: "Request review" })).toBeEnabled();
        await expect(recover).not.toContainText("Appointment after migration");
        await captureApp(admin.page, "recovery", theme);
        const request = admin.page.waitForResponse(
          (r) => r.url().endsWith(path + "/reviews") && r.request().method() === "POST",
        );
        await recover.getByRole("button", { name: "Request review" }).click();
        const recovery = MiniAppReview.parse(await (await request).json());
        expect(recovery.request).toMatchObject({ kind: "recovery", releaseId: scope.releaseId });
        expect(recovery.digest).toBe(scope.digest);
        await showReview(reviewer, recovery);
        await vote(reviewer, recovery, "Approve recovery", "applied");
        const restored = await appDetails(reader, appId);
        expect(restored.summary.scope.digest).toBe(scope.digest);
        expect(restored.summary.scope.generation).toBe(second.summary.scope.generation + 1);
        const releases = MiniAppHistory.parse(await apiBody(admin, "GET", path + "/releases"));
        expect(new Set(releases.releases.map((r) => r.scope.releaseId)).size).toBe(3);
        const fresh = await openPanel(reader, restored);
        await expect(fresh.frame.getByText("Appointment after migration")).toBeVisible();
        const final = await appClient(owner, restored.summary.scope);
        const result = await final.run({ op: "ocw.db.get", id: saved.id, alias: "visits" });
        expect(result).toMatchObject({
          kind: "page",
          rows: [{ id: saved.id, values: { site: "Appointment after migration", priority: 2 } }],
        });
        await final.close();
        expect((await requestAs(reader, "GET", path + "/releases")).status()).toBe(404);
        test.info().annotations.push({ type: "mini-app-control", description: "live-review" });
      } finally {
        try {
          await restore?.();
        } finally {
          await w.close();
        }
      }
    },
  );
