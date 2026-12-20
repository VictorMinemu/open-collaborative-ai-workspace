import { setTimeout as waitForWindow } from "node:timers/promises";
import { expect, type Page, test } from "@playwright/test";
import { miniAppLimits } from "../../packages/contracts/src/mini-app-limits";
import { MINI_APP_ACTION_PATH } from "../../packages/contracts/src/mini-app-origin";
import { appThemes, captureApp } from "../support/mini-app-captures";
import { appClient } from "../support/mini-app-client";
import {
  anonymousPost,
  approvePublic,
  hiddenResponse,
  preparePublic,
  publicOrigin,
  revealLink,
  revokeLink,
  visitPublic,
} from "../support/mini-app-public";
import { appPath, changeAccess, requestAs, startAppWorkspace } from "../support/mini-apps";

test.use({ trace: "off", screenshot: "off", video: "off" });

async function prepareAnswer(visitor: Awaited<ReturnType<typeof visitPublic>>, note: string) {
  await visitor.content.getByLabel("Message (required)", { exact: true }).fill(note);
  await visitor.content.getByRole("button", { name: "Review answers", exact: true }).click();
  const panel = visitor.page.getByRole("dialog", { name: "Submit your answers?" });
  await expect(panel).toContainText(note);
  return panel.getByRole("button", { name: "Submit", exact: true });
}

/** Pause a real successful response in Chromium. Replaying the request in the
 * HTTP client would change browser-generated origin and fetch metadata. */
async function holdResponse(page: Page, op: "check" | "submit", attempt?: string) {
  const endpoint = publicOrigin() + MINI_APP_ACTION_PATH;
  const session = await page.context().newCDPSession(page);
  const accepted = Promise.withResolvers<boolean>();
  let calls = 0,
    unchanged = true;
  let resume: (() => Promise<void>) | undefined;
  const timer = setTimeout(() => accepted.resolve(false), 8000);
  session.on("Fetch.requestPaused", (event) => {
    const send = async () => {
      await session.send("Fetch.continueResponse", { requestId: event.requestId });
    };
    let target = false;
    try {
      const body: unknown = JSON.parse(event.request.postData ?? "null");
      if (body && typeof body === "object" && "op" in body && body.op === op) {
        target = true;
        if (attempt) unchanged &&= "attempt" in body && body.attempt === attempt;
      }
    } catch {
      accepted.resolve(false);
    }
    if (!target || ++calls !== 1) {
      void send().catch(() => accepted.resolve(false));
      return;
    }
    if (event.responseStatusCode !== 200) {
      accepted.resolve(false);
      void send().catch(() => undefined);
      return;
    }
    resume = send;
    accepted.resolve(true);
  });
  await session.send("Fetch.enable", { patterns: [{ urlPattern: endpoint, requestStage: "Response" }] });
  return {
    accepted: accepted.promise,
    count: () => calls,
    sameAttempt: () => unchanged,
    async release() {
      const send = resume;
      resume = undefined;
      if (send) await send();
    },
    async done() {
      clearTimeout(timer);
      // After a lost receipt the browser may already have aborted this fetch.
      await resume?.().catch(() => undefined);
      await session.detach();
    },
  };
}

test("a pending visitor cannot submit after revocation or rotate an attempt into another grant", async ({
  browser,
}, info) => {
  test.setTimeout(135_000);
  const w = await startAppWorkspace(browser, info.project.name);
  try {
    const p = await preparePublic(w, true);
    await approvePublic(w, p);
    const first = await revealLink(w, p);
    const before = await visitPublic(w, first.handle);
    const rotated = await revealLink(w, p, "rotate");
    const visitor = await visitPublic(w, rotated.handle);
    const answer = "Uncommitted request";
    expect(
      await anonymousPost(visitor.page, rotated.handle, {
        op: "submit",
        attempt: before.attempt,
        values: { message: answer },
      }),
    ).toEqual(hiddenResponse);
    const submit = await prepareAnswer(visitor, answer);
    // The visitor has already passed the live access check. Revoke before
    // the original browser receives that successful answer and posts its data.
    const verified = await holdResponse(visitor.page, "check");
    try {
      await submit.click();
      expect(await verified.accepted).toBe(true);
      await revokeLink(w, p);
      const blocked = visitor.page.waitForResponse(
        (r) => r.url().endsWith(MINI_APP_ACTION_PATH) && r.request().postDataJSON()?.op === "submit",
        { timeout: 9000 },
      );
      await verified.release();
      const res = await blocked;
      expect(res.status()).toBe(404);
      expect(res.headers()["cache-control"]).toBe("no-store");
    } finally {
      await verified.done();
    }
    await expect(visitor.page.getByText("This link is unavailable.")).toBeVisible();
    await expect(visitor.page.locator("body")).not.toContainText(answer);
    // The shell aborts its fetch on losing authority. An independent read of
    // the same denied action must have exactly the generic refusal body.
    expect(
      await anonymousPost(visitor.page, rotated.handle, {
        op: "submit",
        attempt: visitor.attempt,
        values: { message: answer },
      }),
    ).toEqual(hiddenResponse);
    const client = await appClient(w.owner, p.scope);
    const inbox = await client.run({ op: "ocw.db.query", alias: "contact", query: { count: true } });
    expect(inbox).toMatchObject({ kind: "page", rows: [], count: 0 });
    await client.close();
    test.info().annotations.push({ type: "mini-app-control", description: "revoked-submit" });
  } finally {
    await w.close();
  }
});

test("bounds the anonymous client in its own rolling window", async ({ browser }, info) => {
  test.setTimeout(180_000);
  const w = await startAppWorkspace(browser, info.project.name);
  try {
    const p = await preparePublic(w, true);
    await approvePublic(w, p);
    const link = await revealLink(w, p);
    const visitor = await visitPublic(w, link.handle);
    let accepted = 0,
      refused = 0;
    for (let i = 0; i <= miniAppLimits.publicClientPerMinute; i++) {
      const check = await anonymousPost(visitor.page, link.handle, { op: "check" });
      if (check.status === 200) accepted++;
      else {
        expect(check).toEqual(hiddenResponse);
        refused++;
        break;
      }
    }
    expect(accepted).toBeGreaterThan(0);
    expect(refused).toBe(1);
    expect((await requestAs(w.owner, "GET", appPath(p.appId))).status()).toBe(200);
    // All browser contexts share the loopback IP. Use the real 60-second
    // window, including this case's final accepted request, so the two themes
    // below start with enough capacity for their positive and refusal checks.
    await waitForWindow(60_250);
    expect((await anonymousPost(visitor.page, link.handle, { op: "check" })).status).toBe(200);
    await visitor.page.close();
    test.info().annotations.push({ type: "mini-app-control", description: "anonymous-cap" });
  } finally {
    await w.close();
  }
});

for (const theme of appThemes)
  test("retains a single submission through a lost receipt in " + theme, async ({ browser }, info) => {
    test.setTimeout(145_000);
    expect(process.env.OCW_APP_PUBLIC_ENABLED).toBe("on");
    const w = await startAppWorkspace(browser, info.project.name, theme);
    try {
      const p = await preparePublic(w, true);
      await approvePublic(w, p);
      const link = await revealLink(w, p);
      const visitor = await visitPublic(w, link.handle, [
        p.appId,
        p.scope.digest,
        p.scope.releaseId,
        w.owner.userId,
      ]);
      const { page, frame, attempt } = visitor;
      if (!attempt) throw new Error("Expected an anonymous form.");
      await expect(page.getByText("Submit-only form", { exact: true })).toBeVisible();
      await expect(visitor.content.getByLabel("Message (required)")).toBeEditable();
      await captureApp(page, "public-form", theme);
      const note = "Please arrange a site visit on Friday.";
      const submit = await prepareAnswer(visitor, note);
      const lost = await holdResponse(page, "submit", attempt);
      try {
        // Two consecutive activation events may not start two independent writes.
        await submit.evaluate((button) => {
          (button as HTMLButtonElement).click();
          (button as HTMLButtonElement).click();
        });
        expect(await lost.accepted).toBe(true);
        const retry = page.getByRole("button", { name: "Retry submission" });
        await expect(retry).toBeEnabled({ timeout: 9500 });
        expect(lost.count()).toBe(1);
        const response = page.waitForResponse(
          (r) => r.url().endsWith(MINI_APP_ACTION_PATH) && r.request().postDataJSON()?.op === "submit",
        );
        await retry.click();
        const actual = await response;
        expect(actual.status()).toBe(200);
        expect((await actual.text()) === JSON.stringify({ submitted: true })).toBe(true);
        expect(lost.count()).toBe(2);
        expect(lost.sameAttempt()).toBe(true);
      } finally {
        await lost.done();
      }
      await expect(frame).toHaveCount(0);
      await expect(page.getByRole("status")).toHaveText("Submitted");
      await expect(page.locator("body")).not.toContainText(note);
      await captureApp(page, "submitted", theme);
      const recipient = await appClient(w.owner, p.scope);
      const query = { op: "ocw.db.query" as const, alias: "contact", query: { count: true } };
      const inbox = await recipient.run(query);
      if (inbox.kind !== "page") throw new Error("Missing the recipient-only inbox.");
      expect(inbox.count).toBe(1);
      expect(inbox.rows).toHaveLength(1);
      expect(inbox.rows[0]).toMatchObject({
        own: false,
        editable: false,
        untrusted: true,
        values: { message: note },
      });
      const never = await anonymousPost(page, "Z".repeat(43), { op: "open" });
      expect(never).toEqual(hiddenResponse);
      for (const op of ["query", "export", "subscribe"])
        expect(await anonymousPost(page, link.handle, { op })).toEqual(never);
      expect(
        await anonymousPost(page, link.handle, { op: "submit", attempt, values: { message: "Different" } }),
      ).toEqual(never);
      // A refusal must not merely be a client already over its rolling quota.
      expect((await anonymousPost(page, link.handle, { op: "check" })).status).toBe(200);
      const peer = await requestAs(w.reader, "POST", appPath(p.appId) + "/mounts", { scope: p.scope });
      expect(peer.status()).toBe(404);
      expect((await peer.text()).includes(note)).toBe(false);
      await changeAccess(w.admin, p.appId, { kind: "person", id: w.owner.userId }, null);
      const denied = await recipient.send(query);
      expect([404, 409]).toContain(denied.status());
      expect((await denied.text()).includes(note)).toBe(false);
      expect(visitor.observations.privateTraffic).toBe(false);
      test.info().annotations.push({ type: "mini-app-control", description: "one-receipt" });
    } finally {
      await w.close();
    }
  });
