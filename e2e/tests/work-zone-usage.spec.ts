import { randomUUID } from "node:crypto";
import { type APIRequestContext, expect, type Page } from "@playwright/test";
import {
  type EventFrame,
  PromptPayload,
  SessionConfigurePayload,
} from "../../packages/contracts/src/device-link";
import { WORK_SESSION_GRAINS as G } from "../../packages/contracts/src/permissions";
import type { RuntimeUsageReceipt } from "../../packages/contracts/src/runtime-usage";
import { SessionControls } from "../../packages/contracts/src/session-settings";
import { WorkSessionDetail } from "../../packages/contracts/src/work-session";
import { expectNoSeriousA11y } from "../support/a11y";
import { apiAs, BASE_URL, ensureMember, openAs } from "../support/actors";
import { test } from "../support/keys-test";
import { expectNoSidewaysScroll, expectTouchTargets } from "../support/layout";
import { onPhone, sessionActions, showDetails } from "../support/session-controls";
import { asSuperuser } from "../support/superuser";
import { grantSessionAction } from "../support/work-zone-actions";
import {
  type FakeDeviceHandle,
  releaseFixtureCheckout,
  startFakeDevice,
  type UsageFixturePeer,
} from "../support/work-zone-device";
import {
  createTeamProject,
  linkRepo,
  removeTeamProject,
  setAudience,
  shareDevice,
} from "../support/work-zone-projects";
import { ADMIN, shot } from "./env";

const timeout = 30000;
const upgrade = { model: "claude-opus-4-6", contextWindow: 1_000_000 };
function usagePeer() {
  let send: Parameters<UsageFixturePeer["ready"]>[0] | undefined;
  let sessionId = "";
  let localSeq = 2;
  let receipt: RuntimeUsageReceipt | undefined;
  let accepted = 0;
  let configured = false;
  let completed = false;
  function event(event: EventFrame["event"]) {
    if (!sessionId || !send) throw Error("Usage peer offline");
    send({ type: "event", sessionId, localSeq: ++localSeq, event });
  }
  const peer: UsageFixturePeer = {
    ready(channel) {
      send = channel;
    },
    disconnected() {
      send = undefined;
    },
    started(id) {
      sessionId = id;
      event({
        type: "session.settings",
        model: "claude-opus-5-5",
        contextWindow: 200000,
        permissionMode: "plan",
      });
    },
    accept(kind, payload, ack) {
      if (kind === "session.configure") {
        const settings = SessionConfigurePayload.safeParse(payload).data?.settings;
        configured = settings?.model === upgrade.model && settings.contextWindow === upgrade.contextWindow;
        return ack(configured);
      }
      const prompt = PromptPayload.safeParse(payload).data;
      if (!prompt?.executionGrant || receipt || prompt.files?.length || prompt.images?.length)
        return ack(false);
      const {
        promptId,
        executionGrant: { id, model },
      } = prompt;
      receipt = {
        version: 1,
        id,
        grantId: id,
        runtime: "claude-code",
        sessionId,
        promptId,
        ordinal: 1,
        result: "completed",
        model,
        evidence: { coverage: "aggregate", inputTokens: 71, outputTokens: 20 },
      };
      ack(true);
      event({ type: "prompt.started", promptId });
    },
    received(id, ok) {
      if (ok && receipt?.id === id) accepted++;
    },
  };
  return {
    peer,
    ready: () => !!receipt,
    configured: () => configured,
    offerModels() {
      if (!send) throw Error("Missing usage peer");
      send({
        type: "capabilities",
        fullAccessOptIn: false,
        catalogs: [
          {
            runtime: "claude-code",
            runtimeVersion: "2.1.287",
            permissionModes: ["plan", "default"],
            fastModeCost: null,
            collectedAt: new Date().toISOString(),
            models: ["claude-opus-5-5", upgrade.model].map((id, i) => ({
              id,
              displayName: id,
              description: null,
              badge: null,
              legacy: false,
              isDefault: i === 0,
              defaultEffort: null,
              efforts: [],
              defaultContextWindow: 200000,
              contextWindows: i === 0 ? [] : [200000, 1_000_000],
              fastMode: { supported: false, reason: "model_not_allowed" },
              supportsAutoMode: false,
            })),
          },
        ],
      });
    },
    confirm() {
      if (!configured || !completed) throw Error("Expected a queued model change after the turn");
      event({ type: "session.settings", ...upgrade, permissionMode: "plan" });
    },
    next() {
      if (!completed || accepted === 0) throw Error("Missing settled previous prompt");
      completed = false;
      accepted = 0;
      receipt = undefined;
    },
    async settle() {
      if (!receipt || !send) throw Error("Missing signed usage attempt");
      const next = accepted + 1;
      send({ type: "usage.receipt", receipt });
      await expect.poll(() => accepted, { timeout }).toBe(next);
    },
    complete() {
      if (!receipt) throw Error("Missing usage prompt");
      event({
        type: "prompt.completed",
        promptId: receipt.promptId,
        usage: { inputTokens: 100, outputTokens: 40 },
      });
      event({ type: "session.state", status: "idle" });
      completed = true;
    },
  };
}

async function detail(api: APIRequestContext, id: string) {
  const response = await api.get(`/api/v1/work-sessions/${id}`);
  expect(response.status()).toBe(200);
  return WorkSessionDetail.parse(await response.json());
}
const ledger = async (id: string) =>
  (
    await asSuperuser<{ n: number }>(
      "select count(*)::int n from app.ai_usage_records where work_session_id=$1",
      [id],
    )
  ).rows[0]!.n;
async function prompt(api: APIRequestContext, id: string) {
  const response = await api.post(`/api/v1/work-sessions/${id}/prompts`, {
    data: { operationId: randomUUID(), body: "Summarize the example" },
  });
  expect(response.status()).toBe(200);
}
async function start(api: APIRequestContext, device: FakeDeviceHandle, shared = false) {
  const created = await api.post("/api/v1/work-sessions", {
    data: {
      projectId: device.projectId,
      runtime: "claude-code",
      permissionMode: "plan",
      title: "Review usage",
      ...(shared ? { visibility: { kind: "project" } } : {}),
    },
  });
  expect(created.status()).toBe(200);
  const id = (await created.json()).id as string;
  await expect
    .poll(async () => (await detail(api, id)).session.settings.effective?.contextWindow, { timeout })
    .toBe(200000);
  return id;
}

async function openPanel(page: Page, touch = false) {
  await showDetails(page);
  const trigger = page.getByTestId("session-usage");
  if (touch) await trigger.tap();
  else await trigger.press("Enter");
  const panel = page.getByTestId("session-panel");
  await expect(panel).toHaveCount(1);
  await expect(panel).toHaveAttribute("data-panel", "context");
  await expect(panel.getByTestId("context-heading")).toBeFocused();
  return panel;
}

async function closePanel(page: Page) {
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("session-panel")).toHaveCount(0);
  await expect(onPhone(page) ? sessionActions(page) : page.getByTestId("session-usage")).toBeFocused();
}

test("Context shows one accepted receipt and distinguishes an unknown price from a measured zero", async ({
  browser,
}, info) => {
  test.setTimeout(170000);
  const mobile = info.project.name === "mobile",
    width = mobile ? 390 : 1440;
  const owner = await apiAs(ADMIN);
  const { context, page } = await openAs(browser, ADMIN, info.project.name);
  let device: FakeDeviceHandle | undefined;
  let session: string | undefined;
  const control = usagePeer();
  try {
    device = await startFakeDevice(owner, {
      name: "Usage fixture",
      projectName: `usage-${randomUUID().slice(0, 8)}`,
      usagePeer: control.peer,
    });
    const id = await start(owner, device);
    session = id;
    expect(await ledger(id)).toBe(0);
    await prompt(owner, id);
    await expect.poll(control.ready, { timeout }).toBe(true);
    await control.settle();
    await control.settle();
    control.complete();
    await expect
      .poll(async () => (await detail(owner, id)).prompts[0]?.status, { timeout })
      .toBe("completed");
    const recorded = (await detail(owner, id)).sessionUsage;
    expect(recorded).toMatchObject({
      inputTokens: 71,
      outputTokens: 20,
      completeness: "aggregate",
      yourCost: { costMicrosUsd: null, estimatedMicrosUsd: null },
    });
    expect(await ledger(id)).toBe(1);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(`${BASE_URL}/work-zone/${id}`);
    await showDetails(page);
    const trigger = page.getByTestId("session-usage");
    await expect(trigger).toHaveAccessibleName(/Context.*91 tokens.*200,000 window.*Your cost Unpriced/u, {
      timeout,
    });
    await expect(trigger).not.toContainText(/140|\$|%/);
    await trigger.focus();
    const panel = await openPanel(page);
    await expect(panel.getByTestId("context-panel")).toContainText("91 tokens");
    for (const [label, value] of [
      ["Input", "71"],
      ["Output", "20"],
      ["Context window", "200,000 tokens"],
    ] as const)
      await expect(
        panel
          .locator("dt")
          .filter({ hasText: new RegExp(`^${label}$`) })
          .locator("xpath=following-sibling::dd[1]"),
      ).toHaveText(value);
    await expect(panel).toContainText("Your cost");
    await expect(panel).toContainText("Unpriced");
    await expect(panel).not.toContainText(/\$|%/);
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      await expectNoSidewaysScroll(page);
      await expectTouchTargets(page, panel);
      await expectNoSeriousA11y(page, '[data-testid="session-panel"]', { requireAxe: true });
      await shot(page, `wz-usage-unknown-${width}-${colorScheme}`);
    }
    await closePanel(page);
    expect(await ledger(id)).toBe(1);

    // A direct aggregate never carries a price. Add one historical measured-zero
    // fixture to this isolated session so the two UI states are distinguishable.
    const fixture = await asSuperuser(
      `insert into app.ai_usage_records(
      organization_id,requester_user_id,kind,subject_id,work_session_id,backend,provider,model_id,
      input_tokens,output_tokens,cost_micros_usd,estimated)
      select organization_id,created_by,'work_zone',uuidv7(),id,'org_key','anthropic','historical',0,0,0,false
      from app.work_sessions where id=$1 and device_id=$2`,
      [id, device.deviceId],
    );
    expect(fixture.rowCount).toBe(1);
    expect((await detail(owner, id)).sessionUsage?.yourCost?.costMicrosUsd).toBe(0);
    expect(await ledger(id)).toBe(2);
    await page.reload();
    await showDetails(page);
    await expect(trigger).toContainText("$0 measured", { timeout });
    await openPanel(page, mobile);
    await expect(panel).toContainText("$0 measured");
    await shot(page, `wz-usage-zero-${width}`);
    await closePanel(page);
    await page.setViewportSize({ width: 320, height: 844 });
    await page.evaluate(() => {
      document.documentElement.style.fontSize = "200%";
    });
    await expectNoSidewaysScroll(page);
    await showDetails(page);
    expect(
      await trigger.evaluate(
        (node) => node.scrollWidth <= node.clientWidth && node.getBoundingClientRect().height >= 44,
      ),
    ).toBe(true);
    await openPanel(page, mobile);
    await expectNoSidewaysScroll(page);
    await expectTouchTargets(page, panel);
    await expectNoSeriousA11y(page, '[data-testid="session-panel"]', { requireAxe: true });
    await shot(page, `wz-usage-reflow-${width}`);
    await page.keyboard.press("Tab");
    await expect(panel.getByRole("button", { name: "Close panel" })).toBeFocused();
    await page.keyboard.press("Tab");
    const details = panel.getByRole("region", { name: "Usage details" });
    await expect(details).toBeFocused();
    await page.keyboard.press("PageDown");
    await expect.poll(() => details.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
    await closePanel(page);
    expect(await ledger(id)).toBe(2);
  } finally {
    try {
      if (session && device) await releaseFixtureCheckout(owner, session, device.deviceId);
    } finally {
      try {
        await device?.stop({ requireRevoke: true });
      } finally {
        await context.close();
        await owner.dispose();
      }
    }
  }
});

async function waitForCompletion(api: APIRequestContext, id: string, count: number) {
  await expect
    .poll(
      async () => {
        const state = await detail(api, id);
        return (
          state.session.status === "idle" &&
          state.prompts.filter((item) => item.status === "completed").length === count
        );
      },
      { timeout },
    )
    .toBe(true);
}

/** Delay the already authorized GET, never the permission decision or a mutation. */
async function withdrawDuringRead(
  page: Page,
  admin: APIRequestContext,
  member: APIRequestContext,
  id: string,
) {
  const path = `/api/v1/work-sessions/${id}`;
  const held = Promise.withResolvers<boolean>();
  const release = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<number>();
  let revoked = false;
  await page.route(
    (url) => url.pathname === path,
    async (route) => {
      let failure = 0;
      try {
        const response = await route.fetch({ maxRetries: 0, maxRedirects: 0 });
        try {
          const usage = WorkSessionDetail.safeParse(await response.json()).data?.sessionUsage;
          held.resolve(response.status() === 200 && usage?.yourCost?.coverage.includes("pending") === true);
          await release.promise;
          try {
            await route.fulfill({ response });
          } catch {
            // Revocation aborts the former reader's in-flight detail. Accept
            // cancellation only for that exact request after the loss screen.
            if (!revoked || route.request().failure()?.errorText !== "net::ERR_ABORTED") failure = 1;
          }
        } finally {
          await response.dispose();
        }
      } catch {
        failure = 2;
      } finally {
        held.resolve(false);
        finished.resolve(failure);
      }
    },
    { times: 1 },
  );
  try {
    await page.getByRole("button", { name: "Refresh usage" }).click();
    expect(await held.promise).toBe(true);
    await setAudience(admin, id, { kind: "owner" });
    await expect(page.getByTestId("session-access-lost")).toBeVisible({ timeout });
    revoked = true;
  } finally {
    release.resolve();
  }
  expect(await finished.promise, "the held read was delivered or canceled by the revoked reader").toBe(0);
  expect((await member.get(path)).status()).toBe(404);
  await expect(page.getByTestId("session-usage")).toHaveCount(0);
  await expect(page.getByTestId("context-panel")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Context.*tokens|Your cost/ })).toHaveCount(0);
}

test("A late receipt settles after reconnect, a confirmed model takes effect and a new payer loses access during a read", async ({
  browser,
}, info) => {
  test.setTimeout(180_000);
  const mobile = info.project.name === "mobile";
  const width = mobile ? 390 : 1440;
  const tag = randomUUID().slice(0, 8);
  const reader = { name: "Usage reader", email: `usage-${tag}@ocw.test`, password: randomUUID() };
  const admin = await apiAs(ADMIN);
  const cleanup: Array<() => Promise<unknown>> = [() => admin.dispose()];
  const control = usagePeer();
  try {
    const userId = await ensureMember(admin, reader, "developer");
    cleanup.push(async () =>
      expect((await admin.post(`/api/v1/members/${userId}/deactivate`)).status()).toBe(200),
    );
    const member = await apiAs(reader);
    cleanup.push(() => member.dispose());
    const device = await startFakeDevice(admin, {
      name: "Usage handoff",
      projectName: `usage-${tag}`,
      usagePeer: control.peer,
    });
    cleanup.push(() => device.stop({ requireRevoke: true }));
    const team = await createTeamProject(admin, { name: `Usage ${tag}`, members: [{ userId }] });
    cleanup.push(() => removeTeamProject(admin, team));
    await linkRepo(admin, team.unitId, device.projectId);
    await shareDevice(admin, device.deviceId, userId, "plan");
    const grant = await grantSessionAction(admin, userId, G.PROMPT);
    cleanup.push(async () =>
      expect((await admin.delete(`/api/v1/permission-rules/${grant}`)).ok()).toBe(true),
    );
    const id = await start(admin, device, true);
    cleanup.push(() => releaseFixtureCheckout(admin, id, device.deviceId));
    const path = `/api/v1/work-sessions/${id}`;
    const url = `${BASE_URL}/work-zone/${id}`;
    const owner = await openAs(browser, ADMIN, info.project.name);
    cleanup.push(() => owner.context.close());
    const page = owner.page;
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(url);
    await showDetails(page);
    const trigger = page.getByTestId("session-usage");
    await expect(trigger).toContainText("200,000 window", { timeout });
    await prompt(admin, id);
    await expect.poll(control.ready, { timeout }).toBe(true);
    await expect.poll(async () => (await detail(admin, id)).session.status, { timeout }).toBe("running");
    control.offerModels();
    await expect
      .poll(
        async () => {
          const response = await admin.get(`${path}/controls`);
          const controls = SessionControls.parse(await response.json());
          return controls.models.some(
            (model) =>
              model.id === upgrade.model &&
              model.available &&
              model.contextWindows.some((item) => item.value === upgrade.contextWindow && item.available),
          );
        },
        { timeout },
      )
      .toBe(true);
    expect((await admin.patch(`${path}/settings`, { data: upgrade })).status()).toBe(200);
    await expect.poll(control.configured, { timeout }).toBe(true);
    expect((await detail(admin, id)).session.settings).toMatchObject({
      requested: upgrade,
      pending: true,
      effective: { model: "claude-opus-5-5", contextWindow: 200000 },
    });
    await expect(trigger).toContainText("Settings pending", { timeout });
    await expect(trigger).toContainText("200,000 window");
    await expect(trigger).not.toContainText("1,000,000");
    if (mobile) await trigger.tap();
    else await trigger.click();
    const panel = page.getByTestId("context-panel");
    await expect(panel).toContainText("Pending runtime confirmation");
    await expect(panel).toContainText("claude-opus-5-5");
    await expect(panel).toContainText(upgrade.model);
    await expect(panel).toContainText("1,000,000 tokens");
    await shot(page, `wz-usage-requested-${width}`);
    control.complete();
    await waitForCompletion(admin, id, 1);
    control.confirm();
    await expect
      .poll(async () => (await detail(admin, id)).session.settings, { timeout })
      .toMatchObject({
        pending: false,
        effective: upgrade,
      });
    await expect(panel).not.toContainText("Pending runtime confirmation", { timeout });
    await expect(panel).not.toContainText("claude-opus-5-5");
    await expect(panel).toContainText(upgrade.model);
    await expect(panel).toContainText("1,000,000 tokens");
    await expect(panel).toContainText("Usage pending");
    expect((await detail(admin, id)).sessionUsage).toMatchObject({
      completeness: "pending",
      inputTokens: 0,
      outputTokens: 0,
    });
    expect(await ledger(id)).toBe(0);
    await shot(page, `wz-usage-confirmed-${width}`);

    await owner.context.setOffline(true);
    try {
      await expect(panel).toContainText("Usage unavailable", { timeout });
      await expect(panel).not.toContainText("Your cost");
      await expect(panel.getByRole("button", { name: "Refresh usage" })).toHaveCount(0);
    } finally {
      await owner.context.setOffline(false);
    }
    const retry = panel.getByRole("button", { name: "Refresh usage" });
    await expect(retry).toBeVisible({ timeout });
    const fresh = page.waitForResponse(
      (r) => new URL(r.url()).pathname === path && r.request().method() === "GET" && r.status() === 200,
    );
    await retry.click();
    await fresh;
    await expect(panel).toContainText("Usage pending");
    expect(await ledger(id)).toBe(0);
    await retry.focus();
    await expect(retry).toBeFocused();
    await shot(page, `wz-usage-waiting-${width}`);
    await control.settle();
    await control.settle();
    expect((await detail(admin, id)).sessionUsage).toMatchObject({
      inputTokens: 71,
      outputTokens: 20,
      completeness: "aggregate",
    });
    await expect(panel).toContainText("91 tokens", { timeout: 35_000 });
    await expect(retry).toHaveCount(0);
    await expect(page.getByRole("region", { name: "Usage details" })).toBeFocused();
    await expect(panel).toContainText("Unpriced");
    await expectNoSeriousA11y(page, '[data-testid="session-panel"]', { requireAxe: true });
    await shot(page, `wz-usage-settled-${width}`);
    await closePanel(page);
    await showDetails(page);
    await expect(trigger).toHaveAccessibleName(/91 tokens.*1,000,000 window.*Your cost Unpriced/);
    expect(await ledger(id)).toBe(1);

    const viewer = await openAs(browser, reader, info.project.name);
    cleanup.push(() => viewer.context.close());
    await viewer.page.goto(url);
    await showDetails(viewer.page);
    const other = viewer.page.getByTestId("session-usage");
    await expect(other).toContainText("91 tokens", { timeout });
    expect((await detail(member, id)).sessionUsage?.yourCost).toBeNull();
    await expect(other).not.toHaveAccessibleName(/Your cost|Unpriced|\$/);
    const otherPanel = await openPanel(viewer.page, mobile);
    await expect(otherPanel).toContainText("Cost is unavailable");
    await expect(otherPanel).not.toContainText(/Your cost|Unpriced|\$/);
    control.next();
    await prompt(member, id);
    await expect.poll(control.ready, { timeout }).toBe(true);
    await expect.poll(async () => (await detail(member, id)).session.status, { timeout }).toBe("running");
    // Outlive the sum of all fallback polling intervals on a real running turn.
    const issued = performance.now();
    await expect
      .poll(
        async () => {
          const running = await detail(member, id);
          expect(running.session.status).toBe("running");
          expect(running.sessionUsage?.yourCost?.coverage).toContain("pending");
          expect(await ledger(id)).toBe(1);
          return performance.now() - issued;
        },
        { timeout: 45_000, intervals: [5000] },
      )
      .toBeGreaterThan(31_000);
    control.complete();
    await waitForCompletion(admin, id, 2);
    const secondary = await detail(member, id);
    expect(secondary.prompts.some((item) => item.authorUserId === userId)).toBe(true);
    expect(secondary.sessionUsage?.yourCost?.coverage).toContain("pending");
    expect((await detail(admin, id)).sessionUsage?.yourCost?.coverage).not.toContain("pending");
    await expect(otherPanel).toContainText("Receipts pending", { timeout });
    await expect(otherPanel).toContainText("Your cost");
    await expect(otherPanel).not.toContainText("Unpriced");
    await expect(trigger).toContainText("Your cost Unpriced");
    await expect(trigger).not.toContainText("pending");
    // Keep both windows open on the confirmed post-turn totals. The first
    // payer has no pending receipt and therefore has no polling fallback.
    await expect(trigger).toContainText("91 tokens");
    await expect(otherPanel).toContainText("91 tokens");
    expect(await ledger(id)).toBe(1);
    await control.settle();
    await control.settle();
    expect(await ledger(id)).toBe(2);
    expect((await detail(admin, id)).sessionUsage).toMatchObject({ inputTokens: 142, outputTokens: 40 });
    await expect(trigger).toHaveAccessibleName(/182 tokens.*1,000,000 window.*Your cost Unpriced/, {
      timeout,
    });
    await expect(otherPanel).toContainText("182 tokens", { timeout });
    await expect(otherPanel).not.toContainText("Receipts pending");
    await expect(otherPanel).toContainText("Unpriced");
    expect(await ledger(id)).toBe(2);

    // A different, still pending read loses access before its response arrives.
    control.next();
    await prompt(member, id);
    await expect.poll(control.ready, { timeout }).toBe(true);
    control.complete();
    await waitForCompletion(admin, id, 3);
    await expect(otherPanel).toContainText("Receipts pending", { timeout });
    await withdrawDuringRead(viewer.page, admin, member, id);
    expect(await ledger(id)).toBe(2);
    await control.settle();
    await control.settle();
    await expect(trigger).toHaveAccessibleName(/273 tokens.*1,000,000 window.*Your cost Unpriced/, {
      timeout,
    });
    expect((await detail(admin, id)).sessionUsage).toMatchObject({ inputTokens: 213, outputTokens: 60 });
    await expect(viewer.page.getByTestId("session-access-lost")).toBeVisible();
    await expect(other).toHaveCount(0);
    await expect(otherPanel).toHaveCount(0);
    expect(await ledger(id)).toBe(3);
  } finally {
    let failed = false;
    for (const release of cleanup.reverse())
      try {
        await release();
      } catch {
        failed = true;
      }
    expect(failed, "usage fixture cleanup").toBe(false);
  }
});
