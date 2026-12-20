import { expect, test } from "@playwright/test";
import { contactExample } from "../../packages/contracts/src/mini-app-examples";
import { MINI_APP_VIEWER_PATH } from "../../packages/contracts/src/mini-app-origin";
import { MiniAppDraft } from "../../packages/contracts/src/mini-app-review";
import { BASE_URL } from "./actors";
import { agentProfiles, observed, profileName } from "./chmu-agent-world";
import { applyProfile, expectAgentFit, expectAgentFocus, keyboardRoundTrip } from "./chmu-responsive";
import { apps, requestAs, startAppWorkspace } from "./mini-apps";

/** A real Agent Channel card, draft and sandboxed sample. A preview never
 * publishes a release, changes live data or asks another member to approve. */
export function appScenarios() {
  test("open a private form from the agent, correct an error, and dismiss the isolated preview", async ({
    browser,
  }, info) => {
    const viewer = process.env.OCW_APP_VIEWER_ORIGIN;
    if (!viewer || viewer !== "http://viewer.localhost:" + process.env.OCW_E2E_API_PORT)
      throw new Error("Expected the dedicated loopback viewer.");
    const w = await startAppWorkspace(browser, info.project.name);
    try {
      const page = w.owner.page;
      const { ask, bot } = await w.agent();
      const turn = await ask("Draft a small form to collect a question.");
      const draft = await turn.tools.draft({ kind: "draft", ...contactExample });
      if (!draft.ok || draft.kind !== "draft") throw new Error("Expected a private draft.");
      await turn.done();
      const url = BASE_URL + "/agent/" + bot.id + "/c/" + bot.dmId;
      const card = page.locator('[data-testid="agent-card"][data-kind="mini_app_draft"]').last();
      const open = card.getByRole("button", { name: "Review draft" });
      const frame = page.locator('iframe[title="Private preview"]');
      let changes = 0;
      page.on("request", (r) => {
        const path = new URL(r.url()).pathname;
        if (/\/mini-apps\/.*(?:mounts|rpc|renew|reviews)|\/p\/action/u.test(path)) changes++;
      });
      for (const profile of agentProfiles(info.project.name))
        await test.step(profileName(profile), async () => {
          await page.setViewportSize({ width: profile.width, height: profile.height });
          await page.goto(url);
          await applyProfile(page, profile);
          await expect(open).toBeVisible();
          await expect(card).not.toContainText("Contact the team");
          await expect(frame).toHaveCount(0);
          await expectAgentFit(page, card);
          await open.focus();
          await keyboardRoundTrip(page, open);
          const load = page.waitForResponse(
            (response) =>
              response.url().endsWith("/cards/" + draft.messageId) && response.request().method() === "GET",
          );
          await open.press("Enter");
          expect((await load).status()).toBe(200);
          await expect(page).toHaveURL(BASE_URL + "/mini-apps/" + draft.appId + "?draft=" + draft.versionId);
          await expect(frame).toHaveCount(0);
          expect((await requestAs(w.reader, "GET", apps + "/drafts/" + draft.versionId)).status()).toBe(404);
          const preview = page.getByRole("tab", { name: "Preview" });
          await expectAgentFit(page, page.getByRole("tablist", { name: "Review draft" }));
          const opened = page.waitForResponse((r) => r.url() === viewer + MINI_APP_VIEWER_PATH);
          await preview.press("Enter");
          const document = await opened;
          expect(document.status()).toBe(200);
          const headers = await document.request().allHeaders();
          for (const key of ["cookie", "authorization", "referer"]) expect(key in headers).toBe(false);
          expect("set-cookie" in document.headers()).toBe(false);
          await expect(frame).toHaveAttribute("sandbox", "allow-scripts");
          await expect(frame).toHaveAttribute("referrerpolicy", "no-referrer");
          expect(await frame.evaluate((node) => (node as HTMLIFrameElement).contentDocument === null)).toBe(
            true,
          );
          const form = frame.contentFrame();
          await expect(form.getByRole("heading", { name: "Contact the team" })).toBeVisible();
          const message = form.getByLabel("What can we help with?");
          const send = form.getByRole("button", { name: "Send message" });
          await message.focus();
          await keyboardRoundTrip(page, message);
          await send.press("Enter");
          await expect(form.getByRole("alert")).toContainText("Check your entries.");
          await form.getByRole("button", { name: "Check Message" }).press("Enter");
          await expectAgentFocus(message);
          await message.fill("Please confirm the visit time.");
          await send.press("Enter");
          await expect(form.getByRole("status")).toHaveText("This example does not send answers.");
          await expectAgentFocus(send);
          await send.press("Escape");
          await expect(frame).toHaveCount(0);
          await expectAgentFocus(preview);
          expect(changes).toBe(0);
          observed(info, profile, "rich-replies", "forms", "isolated-preview");
        });
    } finally {
      await w.close();
    }
  });
}

import { ApprovalDetail } from "../../packages/contracts/src/approvals";
import { requireTwoPublishers, vote } from "./mini-app-reviews";
import { apiBody, appPath, type MemberSession, requestRelease } from "./mini-apps";

/** Two real people review a member's request. No persona participates and
 * rejection leaves this draft private. Neither reader is its requester. */
export function publisherScenarios() {
  test("inspect a human-only release from Agent and decline it after the first vote", async ({
    browser,
  }, info) => {
    const w = await startAppWorkspace(browser, info.project.name);
    let restore: (() => Promise<void>) | undefined;
    try {
      restore = await requireTwoPublishers(w.admin, w.reviewer, "publish");
      for (const profile of agentProfiles(info.project.name))
        await test.step(profileName(profile), async () => {
          const proposal = await requestRelease(w.owner, contactExample);
          const id = proposal.approvalId;
          if (!id) throw new Error("Expected a reviewable release.");
          const path = "/api/v1/approvals/" + id;
          const read = async (actor: MemberSession) =>
            ApprovalDetail.parse(await apiBody(actor, "GET", path));
          const initial = await read(w.admin);
          expect(initial.mode).toBe("server_apply");
          // The quorum projection deliberately hides both requester and voter identity.
          expect(initial.requestedBy).toEqual({ agentId: null, userId: null, displayName: "Action request" });
          expect((await requestAs(w.reader, "GET", path)).status()).toBe(404);
          expect(initial.quorum).toMatchObject({ completed: 0, required: 2, canDecide: true });
          expect((await read(w.owner)).viewerCan).not.toContain("decide");
          const inspect = async (person: MemberSession, n: number) => {
            const { page } = person;
            await page.setViewportSize({ width: profile.width, height: profile.height });
            await page.goto(BASE_URL + "/agent/approvals");
            await applyProfile(page, profile);
            const item = page.locator('[data-testid="approval-item"][data-id="' + id + '"]');
            await expectAgentFit(page, item);
            const open = item.getByTestId("approval-item-open");
            await expect(item.getByTestId("approval-item-go")).toHaveCount(0);
            await expect(item.getByTestId("approval-item-confirm-submit")).toHaveCount(0);
            await open.focus();
            await keyboardRoundTrip(page, open);
            await open.press("Enter");
            await expect(page).toHaveURL(BASE_URL + "/approvals/" + id);
            const review = page.getByRole("region", { name: "Review request" });
            await expect(review.getByRole("region", { name: "Release impact" })).toBeVisible();
            await expect(review).toContainText(n + " of 2 approvals");
            await expect(review).toContainText(proposal.digest.slice(0, 12));
            const reject = review.getByRole("button", { name: "Reject", exact: true });
            await expect(review.getByRole("button", { name: "Approve release" })).toBeEnabled();
            await expectAgentFit(page, review);
            await reject.focus();
            await keyboardRoundTrip(page, reject);
            const current = await read(person);
            expect(current.actionHash === initial.actionHash).toBe(true);
            expect(current.quorum).toMatchObject({ completed: n, required: 2, canDecide: true });
            return review;
          };
          const first = await inspect(w.admin, 0);
          await vote(w.admin, proposal, "Approve release", "pending");
          await expect(first.getByRole("button", { name: "Approve release" })).toHaveCount(0);
          await expect(first).toContainText("Waiting for other reviewers.");
          const heading = (person: MemberSession) =>
            person.page.getByRole("heading", { name: "Review request", exact: true });
          await expect(heading(w.admin)).toHaveAttribute("tabindex", "-1");
          await expect(heading(w.admin)).toBeFocused();
          expect((await read(w.admin)).viewerCan).not.toContain("decide");
          const second = await inspect(w.reviewer, 1);
          await vote(w.reviewer, proposal, "Reject", "denied");
          await expect(second).toContainText("Rejected.");
          await expect(heading(w.reviewer)).toHaveAttribute("tabindex", "-1");
          await expect(heading(w.reviewer)).toBeFocused();
          expect((await read(w.admin)).status).toBe("denied");
          expect((await requestAs(w.reader, "GET", appPath(proposal.appId))).status()).toBe(404);
          // Rejected releases remain private and count against the author's ten drafts.
          // Only that author may discard this synthetic draft after review.
          const pathToDraft = apps + "/drafts/" + proposal.versionId;
          const rejected = MiniAppDraft.parse(await apiBody(w.owner, "GET", pathToDraft));
          expect(rejected).toMatchObject({ appId: proposal.appId, state: "rejected", canDiscard: true });
          expect(await apiBody(w.owner, "POST", pathToDraft + "/discard", {})).toEqual({ ok: true });
          expect((await requestAs(w.owner, "GET", pathToDraft)).status()).toBe(404);
          observed(info, profile, "human-only", "quorum");
        });
    } finally {
      try {
        await restore?.();
      } finally {
        await w.close();
      }
    }
  });
}
