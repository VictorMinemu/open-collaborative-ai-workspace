import { randomUUID } from "node:crypto";
import { expect, type Locator, test } from "@playwright/test";
import { BASE_URL } from "../support/actors";
import { FAKE_MCP_HOST } from "../support/bot-tools";
import type { CardActionPayload, MentionPayload } from "../support/fake-cell-plugin";
import { workspace } from "../support/files-activity";
import { connectLedger } from "../support/files-connectors";
import { askAgent, controlledCell } from "../support/files-turns";
import { grantErp } from "../support/watched";

test.use({ trace: "off", video: "off", screenshot: "off" });
test.setTimeout(120_000);

test("a real reviewed action explains a historical hold only to its owner", async ({ browser }) => {
  const owner = await workspace(browser, "delg-history");
  const peer = await workspace(browser, "delg-neighbor");
  const cell = await controlledCell();
  try {
    const { bot, page, api } = owner;
    await compactNavigation(page);
    const registered = await owner.admin.post("/api/v1/mcp-servers", {
      data: {
        name: `Test documents ${randomUUID().slice(-6)}`,
        transport: "streamable-http",
        url: `http://${FAKE_MCP_HOST}/publication/mcp`,
        authMode: "per_member_secret",
        memberHeaderName: "Authorization",
        memberHeaderPrefix: "Bearer ",
        personalAllowed: true,
        accountChoice: "default",
        audience: { kind: "user", userId: owner.userId },
      },
    });
    expect(registered.ok()).toBe(true);
    const server = await registered.json();
    await connectLedger(api, server.id, "Home");
    await grantErp(api, bot.id, server, ["publish_document"]);
    await cell.ackAll();
    const call = (turn: MentionPayload, id = 17) =>
      cell.request<{ error?: { code: string }; content?: string }>("POST", "/connectors/call", {
        agentId: bot.id,
        eventId: turn.eventId,
        connector: server.safeName,
        tool: "publish_document",
        arguments: { id },
        toolCallId: randomUUID(),
      });
    const turn = await askAgent(cell, api, bot.dmId, "Mark sample 17 as published.");
    expect((await call(turn)).body.error?.code).toBe("approval_required");
    await cell.reply(turn, "Please confirm this sample.");
    await cell.turnDone(turn, "replied");
    const pending = await api.get("/api/v1/approvals?role=decider&status=pending");
    const { items } = (await pending.json()) as { items: { id: string; actionHash: string }[] };
    expect(items).toHaveLength(1);
    const [item] = items;
    if (!item) throw new Error("Expected the owner's request");
    const path = `/api/v1/approvals/${item.id}`;
    const approved = await api.post(`${path}/decision`, {
      data: { outcome: "approved", actionHash: item.actionHash },
    });
    expect(approved.ok()).toBe(true);
    const event = await cell.waitFor(
      (e) =>
        e.type === "agent.card_action.v1" && (e.data as unknown as CardActionPayload).agent.id === bot.id,
      25000,
    );
    const action = event.data as unknown as CardActionPayload;
    expect(action.cardAction.outcome).toBe("approved");
    const applied = await call(action);
    expect(applied.status).toBe(200);
    expect(applied.body.content).toContain("Sample marked as published");
    expect((await call(action)).body.error?.code).toBe("approval_used");
    await cell.reply(action, "The sample was processed.");
    await cell.turnDone(action, "replied");
    const feedback = { data: { actionHash: item.actionHash, kind: "undone" } };
    expect((await peer.api.post(`${path}/feedback`, feedback)).status()).toBe(404);
    expect((await api.post(`${path}/feedback`, feedback)).ok()).toBe(true);
    for (const viewer of [peer, owner]) {
      await viewer.page.goto(`${BASE_URL}/agent/approvals`);
      await viewer.page.reload();
      await viewer.page.getByRole("tab", { name: "Reliability" }).click();
      await viewer.page.getByRole("combobox", { name: "Filter by agent" }).selectOption(viewer.bot.id);
      const panel = viewer.page.getByTestId("my-approval-reliability");
      if (viewer === peer) {
        await expect(panel).toContainText("Decide a request");
        expect(
          (await (await peer.api.get(`/api/v1/me/approval-reliability?agentId=${bot.id}`)).json()).items,
        ).toEqual([]);
      }
    }
    const outcomes = page.getByTestId("approval-outcomes");
    await expect(outcomes).toContainText("1 undone");
    await expect(outcomes).toContainText("Past incidents still require review.");
    await expect(outcomes).toContainText("external action");
    await expect(page.getByTestId("approval-observation")).toContainText("Simulation only");
    await recordState(page, "learning", "history", '[data-testid="approval-outcomes"]', () =>
      expect(outcomes).toContainText("Past incidents still require review."),
    );
    const current = await askAgent(cell, api, bot.dmId, "Check sample 18.");
    expect((await call(current, 18)).body.error?.code).toBe("approval_required");
    await cell.reply(current, "Still waiting for review.");
    await cell.turnDone(current, "replied");
  } finally {
    await cell.stop();
    await peer.close();
    await owner.close();
  }
});

import type { APIRequestContext, Page } from "@playwright/test";
import { AdaptiveList, AdaptiveOutcomes } from "../../packages/contracts/src/adaptive-review";
import { MeResponse } from "../../packages/contracts/src/identity";
import { apiAs, ensureMember, openAs } from "../support/actors";
import { setApprovalPolicy } from "../support/approvals";
import { compactNavigation, recordState } from "../support/delg-evidence";
import { assertAdaptiveTarget, seedAdaptiveWindow } from "../support/delg-learning";
import { member } from "../support/files-activity";
import { ADMIN } from "./env";

const lookups = "/api/v1/adaptive";
async function confirmAdmin(page: Page) {
  const dialog = page.getByTestId("private-confirmation");
  await dialog.getByLabel("Current password").fill(ADMIN.password);
  await dialog.getByRole("button", { name: "Confirm", exact: true }).click();
  await expect(dialog).toBeHidden();
}
async function rules(api: APIRequestContext) {
  const response = await api.get(lookups);
  expect(response.ok()).toBe(true);
  const current = AdaptiveList.parse(await response.json());
  expect(current.items).toHaveLength(1);
  const [item] = current.items;
  if (!item) throw new Error("No active enrollment");
  return item;
}
async function pendingReviews(api: APIRequestContext) {
  const response = await api.get("/api/v1/approvals?status=pending&role=decider&kinds=tool.call");
  expect(response.ok()).toBe(true);
  const body = (await response.json()) as {
    items: { id: string; actionHash: string; requestedBy: { agentId: string | null } }[];
  };
  return body.items;
}
async function nextReview(api: APIRequestContext) {
  const before = new Set((await pendingReviews(api)).map(({ id }) => id));
  return async () => {
    const added = (await pendingReviews(api)).filter(({ id }) => !before.has(id));
    expect(added).toHaveLength(1);
    const [item] = added;
    if (!item) throw new Error("Missing approval");
    return item;
  };
}
async function inventoryStats(name: string) {
  const reply = await fetch(`${process.env.OCW_E2E_FAKE_URL}/inventory/${name}/stats`);
  expect(reply.ok).toBe(true);
  const data = (await reply.json()) as { calls: number };
  return data.calls;
}

test("independent lookup review, protected activation, current incident and a separate recovery decision", async ({
  browser,
}) => {
  test.setTimeout(480000);
  // The synthetic historical population has a narrower isolation requirement
  // than the standard E2E project. No other environment is allowed to write it.
  test.skip(
    process.env.COMPOSE_PROJECT_NAME !== "ocw-delegation-0738",
    "Requires the isolated 68xx historical-evidence project",
  );
  assertAdaptiveTarget(process.env);
  const project = test.info().project.name;
  const cell = await controlledCell();
  const admin = await apiAs(ADMIN);
  const control = await openAs(browser, ADMIN, project);
  const key = randomUUID().slice(0, 7);
  const first = member(`lookup-1-${key}`, `Mila ${key}`),
    second = member(`lookup-2-${key}`, `Jordan ${key}`);
  const reviewers = [
    await ensureMember(admin, first, "developer"),
    await ensureMember(admin, second, "developer"),
  ];
  const reviewerA = await apiAs(first),
    reviewerB = await apiAs(second);
  const me = MeResponse.parse(await (await admin.get("/api/v1/me")).json());
  const server = async (name: "a" | "b") => {
    const url = `http://${FAKE_MCP_HOST}/inventory/${name}/mcp`;
    const res = await admin.post("/api/v1/mcp-servers", {
      data: {
        name: `Stock ${name.toUpperCase()} ${key}`,
        transport: "streamable-http",
        url,
        authMode: "inventory_public",
        orgEnabled: true,
        personalAllowed: true,
        trustedChaining: false,
      },
    });
    expect(res.ok(), `register ${name} (${res.status()})`).toBe(true);
    return { ...((await res.json()) as { id: string; safeName: string; name: string }), url };
  };
  try {
    await compactNavigation(control.page);
    const target = await server("a"),
      twin = await server("b");
    let testedUI = false;
    for (const series of ["fresh", "eligible", "recovery"] as const) {
      const owner = await workspace(browser, `lookup-${series}-${key}`);
      const { api, page, bot } = owner;
      const recordId = { fresh: 17, eligible: 18, recovery: 24 }[series];
      page.setDefaultTimeout(20000);
      control.page.setDefaultTimeout(20000);
      const mine = page.getByTestId("my-lookup-review"),
        op = control.page.getByTestId("adaptive-review-panel");
      const row = op
        .getByTestId("managed-lookup")
        .filter({ hasText: target.name })
        .filter({ hasText: `record ${recordId}` });
      const rule = mine.getByTestId("my-lookup-rule");
      const inspect = async (...points: Locator[]) => {
        for (const point of points) await expect(point).toBeVisible();
        // Check the actual framing on both capture projects. Supplementary
        // reflow checks also run in a 450px-high viewport and can scroll.
        const width = page.viewportSize()?.width;
        if (width !== 1440 && width !== 390) return;
        await rule.evaluate((node) => node.scrollIntoView({ block: "start", behavior: "instant" }));
        for (const point of points) await expect(point).toBeInViewport({ ratio: 0.8 });
      };
      const refresh = async () => {
        await mine.getByRole("button", { name: "Refresh review status" }).click();
        await expect(mine.getByRole("button", { name: "Refresh review status" })).toBeEnabled();
      };
      try {
        await compactNavigation(page);
        await grantErp(api, bot.id, twin, ["read_record"]);
        await grantErp(api, bot.id, target, ["read_record"]);
        await cell.ackAll();
        await page.goto(`${BASE_URL}/agent/approvals`);
        await page.getByRole("tab", { name: "Reliability" }).click();
        await mine.getByText("Choose a lookup", { exact: true }).click();
        await mine.getByLabel("Personal bot").selectOption(bot.id);
        await mine.getByLabel("Read-only installation").selectOption(target.id);
        await mine.getByLabel("Inventory record number").fill(String(recordId));
        await mine.getByRole("button", { name: "Request lookup review" }).click();
        await expect(mine).toContainText("Waiting for an administrator");
        await control.page.goto(`${BASE_URL}/settings/approval-policies`);
        const candidate = op.getByTestId("review-lookup-request").filter({ hasText: target.name });
        await expect(candidate).toContainText(target.name);
        if (series === "eligible") {
          // The fresh member and this requester have the same public name.
          // Only the other member may be selected, with a distinguishing label.
          await expect(
            candidate.getByRole("checkbox", { name: `${owner.actor.name} · Developer · joined` }).first(),
          ).toBeVisible();
          await expect(candidate.getByRole("checkbox", { name: owner.actor.name, exact: true })).toHaveCount(
            0,
          );
        }
        for (const reviewer of [first, second])
          await candidate.getByRole("checkbox", { name: reviewer.name, exact: true }).check();
        if (series === "fresh")
          await recordState(control.page, "learning", "enroll", '[data-testid="review-lookup-request"]', () =>
            expect(candidate.getByRole("checkbox", { checked: true })).toHaveCount(2),
          );
        await candidate.getByRole("button", { name: "Invite member to enroll" }).click();
        await confirmAdmin(control.page);
        await expect(row).toContainText("Waiting for member consent");
        await refresh();
        const enroll = mine.getByRole("button", { name: "Enroll this lookup" });
        await expect(enroll).toBeDisabled();
        await expect(mine).toContainText(first.name);
        await expect(mine).toContainText(second.name);
        await mine.getByRole("checkbox", { name: /I agree to disclose/ }).check();
        await enroll.click();
        await expect(mine).toContainText("A person still reviews each matching request.");
        const enrolled = await rules(api);
        expect(enrolled.state).toBe("learning");
        const call = (turn: MentionPayload, installation = target) =>
          cell.request<{ error?: { code: string }; content?: string }>("POST", "/connectors/call", {
            agentId: bot.id,
            eventId: turn.eventId,
            connector: installation.safeName,
            tool: "read_record",
            arguments: { id: recordId },
            toolCallId: randomUUID(),
          });
        const complete = async (turn: MentionPayload, text: string) => {
          await cell.reply(turn, text);
          await cell.turnDone(turn, "replied");
        };
        const lookup = async (installation = target) => {
          const turn = await askAgent(cell, api, bot.dmId, `Check inventory record ${recordId}.`);
          const result = await call(turn, installation);
          await complete(turn, result.status === 200 ? "Lookup finished." : "The lookup needs a review.");
          return result;
        };
        for (const reviewer of [reviewerA, reviewerB]) {
          const requested = await nextReview(reviewer);
          const count = await inventoryStats("a");
          expect((await lookup()).body.error?.code).toBe("approval_required");
          expect(await inventoryStats("a")).toBe(count);
          const item = await requested();
          expect(item.requestedBy).toEqual({ agentId: null, userId: null, displayName: "Action request" });
          const detail = await reviewer.get(`/api/v1/approvals/${item.id}`);
          expect(detail.ok()).toBe(true);
          const description = await detail.text();
          expect(description).toContain("read_record");
          expect(description).not.toContain(bot.dmId);
          const since = cell.events.length;
          if (!testedUI) {
            const review = await openAs(browser, first, project);
            try {
              await compactNavigation(review.page);
              await review.page.goto(`${BASE_URL}/approvals/${item.id}`);
              const view = review.page.getByTestId("adaptive-lookup-review");
              await expect(view).toContainText("Once only");
              await recordState(
                review.page,
                "learning",
                "manual",
                '[data-testid="adaptive-lookup-review"]',
                () => expect(view).toContainText("Once only"),
              );
              await view.getByRole("button", { name: "Approve this lookup", exact: true }).click();
              const decision = review.page.waitForResponse(
                (r) =>
                  r.request().method() === "POST" &&
                  new URL(r.url()).pathname === `/api/v1/approvals/${item.id}/decision`,
              );
              await review.page
                .getByRole("dialog")
                .getByRole("button", { name: "Approve this lookup", exact: true })
                .click();
              expect((await decision).status()).toBe(200);
              await expect(view).toContainText("Approved. Waiting for the lookup.");
              await expect(
                view.getByRole("button", { name: "Approve this lookup", exact: true }),
              ).toBeHidden();
            } finally {
              await review.context.close();
            }
            testedUI = true;
          } else {
            const res = await reviewer.post(`/api/v1/approvals/${item.id}/decision`, {
              data: { outcome: "approved", scope: "once", actionHash: item.actionHash },
            });
            expect(res.ok()).toBe(true);
          }
          const event = await cell.waitFor(
            (e) =>
              cell.events.indexOf(e) >= since &&
              e.type === "agent.card_action.v1" &&
              (e.data as unknown as CardActionPayload).agent.id === bot.id,
            25000,
          );
          const returned = event.data as unknown as CardActionPayload;
          const actual = await call(returned);
          expect(actual.status).toBe(200);
          expect(actual.body.content).toBe(JSON.stringify({ available: recordId % 2 === 1 }));
          await complete(returned, "Lookup completed with independent review.");
          expect(await inventoryStats("a")).toBe(count + 1);
        }
        const measured = await rules(api);
        expect(measured.evidence.cases).toBe(2);
        expect(measured.activationId).toBeNull();
        const preview = (v: typeof measured) => ({ ruleId: v.ruleId, revision: v.revision, durationDays: 1 });
        expect((await admin.post(`${lookups}/activate/preview`, { data: preview(measured) })).status()).toBe(
          409,
        );
        if (series === "fresh") {
          await refresh();
          await recordState(page, "learning", "insufficient", '[data-testid="my-lookup-review"]', () =>
            inspect(
              rule.getByText("A person still reviews each matching request."),
              rule.getByText(/More completed human reviews|14 different UTC dates|14 days apart/),
            ),
          );
          const requested = await nextReview(reviewerA);
          expect((await lookup()).body.error?.code).toBe("approval_required");
          const deny = await requested();
          const since = cell.events.length;
          expect(
            (
              await reviewerA.post(`/api/v1/approvals/${deny.id}/decision`, {
                data: { outcome: "denied", actionHash: deny.actionHash },
              })
            ).ok(),
          ).toBe(true);
          expect((await rules(api)).state).toBe("held");
          const decision = await cell.waitFor(
            (event) =>
              event.type === "agent.card_action.v1" &&
              cell.events.indexOf(event) >= since &&
              (event.data as unknown as CardActionPayload).agent.id === bot.id,
            25000,
          );
          const refused = decision.data as unknown as CardActionPayload;
          expect(refused.cardAction.outcome).toBe("denied");
          await complete(refused, "A reviewer declined the lookup.");
          // The existing denial window still suppresses an immediate repeated ask.
          expect((await lookup()).body.error?.code).toBe("approval_denied");
          continue;
        }
        await refresh();
        await mine.getByRole("button", { name: "End enrollment" }).click();
        await mine.getByRole("button", { name: "Confirm end" }).click();
        await expect(mine).toContainText("Enrollment ended.");
        const retired = await seedAdaptiveWindow(
          {
            organizationId: me.organization.id,
            requesterId: owner.userId,
            agentId: bot.id,
            ruleId: measured.ruleId,
            installationId: target.id,
            recordId,
            reviewers,
            endpoint: target.url,
          },
          series,
        );
        const passive = await rules(api);
        expect(passive.ruleId).toBe(retired.ruleId);
        expect(passive.state).toBe(series === "eligible" ? "learning" : "held");
        expect(passive.evidence).toMatchObject({ reason: "eligible", cases: 120, reviewers: 2 });
        expect(passive.activationId).toBeNull();
        expect((await api.post(`${lookups}/activate/preview`, { data: preview(passive) })).status()).toBe(
          403,
        );
        await op.getByRole("button", { name: "Refresh review status" }).click();
        await row.getByRole("button", { name: "Review activation" }).click();
        const confirmation = op.getByTestId("activation-detail");
        await expect(confirmation).toContainText("120 qualifying decisions");
        expect(await confirmation.evaluate((node) => node.getBoundingClientRect().width)).toBeLessThanOrEqual(
          640,
        );
        const activate = confirmation.getByRole("button", {
          name: series === "eligible" ? /^Activate until/ : "Review incident and activate",
        });
        await expect(activate).toBeDisabled();
        if (series === "recovery") await expect(confirmation).toContainText("The lookup failed.");
        await confirmation.getByRole("checkbox").check();
        await recordState(
          control.page,
          "learning",
          series === "eligible" ? "review" : "recover",
          '[data-testid="activation-detail"]',
          async () => {
            const effect = confirmation.getByTestId("activation-effect");
            await expect(activate).toBeEnabled();
            await expect(effect).toContainText(target.name);
            await expect(effect).toContainText(`read_record · record ${recordId}`);
            await expect(effect).toContainText("Mandatory approvals still apply.");
            const w = control.page.viewportSize()?.width;
            if (w !== 1440 && w !== 390) return;
            await activate.evaluate((n) => n.scrollIntoView({ block: "end", behavior: "instant" }));
            await expect(activate).toBeInViewport({ ratio: 0.98 });
            await expect(effect).toBeInViewport({ ratio: 0.98 });
            if (series === "eligible") {
              await expect(
                confirmation.getByText("120 qualifying decisions", { exact: false }),
              ).toBeInViewport();
            } else {
              await expect(
                confirmation.getByRole("listitem").filter({ hasText: "The lookup failed." }),
              ).toBeInViewport();
            }
          },
        );
        await activate.click();
        await confirmAdmin(control.page);
        await expect(row).toContainText("Active for this lookup");
        const active = await rules(api);
        expect(active.activationId).not.toBeNull();
        if (!active.approvedBy) throw new Error("The lookup did not name its independent signer");
        const signer = active.approvedBy;
        expect(signer.id).toBe(me.user.id);
        expect(active.activationReason).toBe(
          series === "eligible" ? "verified_history" : "reviewed_incidents",
        );
        const before = await inventoryStats("a");
        const automatic = await lookup();
        expect(automatic.status, automatic.body.error?.code).toBe(200);
        expect(automatic.body.content).toBe(JSON.stringify({ available: recordId % 2 === 1 }));
        expect(await inventoryStats("a")).toBe(before + 1);
        const outcomes = AdaptiveOutcomes.parse(
          await (await api.get(`${lookups}/outcomes?ruleId=${retired.ruleId}`)).json(),
        );
        expect(outcomes.items).toMatchObject([{ mode: "automatic", result: "succeeded", reported: false }]);
        expect(await rules(api)).toMatchObject({
          state: "active",
          activationId: active.activationId,
          evidence: { reason: "eligible", cases: 120 },
        });
        await refresh();
        await expect(mine).toContainText("Active for this lookup");
        await expect(mine).not.toContainText("Enrollment ended.");
        await mine.getByRole("button", { name: "Show lookup history" }).click();
        await expect(mine).toContainText("Automatic lookup");
        if (series === "eligible")
          await recordState(page, "learning", "active", '[data-testid="my-lookup-review"]', () =>
            inspect(
              rule.getByText(`${signer.name} lifted the additional review`, { exact: false }),
              rule.getByText("Automatic lookup · Completed"),
              rule.getByRole("button", { name: "Undo activation" }),
              rule.getByRole("button", { name: "Report incorrect result" }),
            ),
          );
        if (series === "eligible") {
          await mine.getByRole("button", { name: "Report incorrect result" }).click();
          await mine.getByRole("button", { name: "Confirm incorrect result" }).click();
        } else {
          await mine.getByRole("button", { name: "Undo activation" }).click();
          await mine.getByRole("button", { name: "Confirm undo activation" }).click();
        }
        await expect(mine).toContainText("Review required again");
        const after = await rules(api);
        expect(after.holdReason).toBe(series === "eligible" ? "reported" : "undone");
        expect(after.evidence.cases).toBe(0);
        expect((await admin.post(`${lookups}/activate/preview`, { data: preview(after) })).status()).toBe(
          409,
        );
        const manual = await nextReview(reviewerA);
        expect((await lookup()).body.error?.code).toBe("approval_required");
        const waiting = await manual();
        expect(await inventoryStats("a")).toBe(before + 1);
        if (series === "eligible") {
          await refresh();
          await rule.getByRole("button", { name: "Show lookup history" }).click();
          await recordState(page, "learning", "held", '[data-testid="my-lookup-review"]', () =>
            inspect(
              rule.getByText("The member reported an incorrect result.", { exact: false }),
              rule.getByText("Human review · Awaiting result"),
            ),
          );
          expect((await pendingReviews(reviewerA)).some((item) => item.id === waiting.id)).toBe(true);
          expect(await inventoryStats("a")).toBe(before + 1);
        }
        const countB = await inventoryStats("b");
        expect((await lookup(twin)).body.error?.code).toBe("approval_required");
        expect(await inventoryStats("b")).toBe(countB);
        if (series === "recovery") {
          await setApprovalPolicy(admin, {
            scopeUnitId: null,
            toolPattern: `${target.safeName}__read_record`,
            mode: "always",
            approverKind: "admins",
          });
          const requested = await nextReview(admin);
          expect((await lookup()).body.error?.code).toBe("approval_required");
          expect((await requested()).id).toBeTruthy();
          expect(await inventoryStats("a")).toBe(before + 1);
        }
      } finally {
        await owner.close();
      }
    }
  } finally {
    await cell.stop();
    await control.context.close();
    await reviewerB.dispose();
    await reviewerA.dispose();
    await admin.dispose();
  }
});
