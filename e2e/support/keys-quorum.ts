import { randomUUID } from "node:crypto";
import { type APIRequestContext, type Browser, expect, type Page } from "@playwright/test";
import { ApprovalDetail, ApprovalSummary } from "../../packages/contracts/src/approvals";
import { ADMIN, API_URL } from "../tests/env";
import { apiAs, BASE_URL, ensureMember, openAs, SAM } from "./actors";
import { clearApprovalPolicies, LUIS, MARTA, seedApprovalPeople, setApprovalPolicy } from "./approvals";
import { FAKE_MCP_HOST, FAKE_URL, freshPersonalBot, freshTeamBot } from "./bot-tools";
import { clearSessions, signInThroughBot } from "./browser-signin";
import { cellToken } from "./cell-token";
import { freshChannel, postAs } from "./chat";
import { type CardActionPayload, FakeCellPlugin, type MentionPayload } from "./fake-cell-plugin";
import { allowPendingKey, localKeyCalls } from "./keychain-journey";
import { decideToolReview, openToolReviews } from "./keys-owner";
import { evidencePair } from "./keys-private";
import { checkedControl } from "./keys-test";
import { createFixtureKey, markerAbsent } from "./owner-actions";
import { enableBotSandbox, enableSandboxOrg, fakeSandboxd, resume } from "./sandbox";
import { asSuperuser } from "./superuser";

const policyPath = "/api/v1/tool-approval-policies";
const serverPath = "/api/v1/mcp-servers";
const operation = "submit_payment";
const outsider = { name: "Jules Gray", email: "jules-review@ocw.test", password: "review-local-test-2026" };
type Pointer = { id: string; actionHash: string };
type Result = { reviewedEffects: number; mcpCalls: number };
type Sample = { recipientId: string; amountMinor: number; currency: string };
const path = (row: Pointer) => `/api/v1/approvals/${row.id}`;
async function detail(api: APIRequestContext, row: Pointer) {
  const response = await api.get(path(row));
  expect(response.status()).toBe(200);
  const data = ApprovalDetail.parse(await response.json());
  expect(data.id === row.id && data.actionHash === row.actionHash).toBe(true);
  return data;
}
async function decide(api: APIRequestContext, row: Pointer, outcome: "approved" | "denied" = "approved") {
  const response = await decideToolReview(api, row, outcome);
  expect(response.status()).toBe(200);
  return ApprovalSummary.parse(await response.json());
}
async function counter(): Promise<Result> {
  const response = await fetch(`${FAKE_URL}/mcp-oauth/__stats`);
  expect(response.ok).toBe(true);
  const { reviewedEffects, mcpCalls } = (await response.json()) as Result;
  expect(Number.isInteger(reviewedEffects) && Number.isInteger(mcpCalls)).toBe(true);
  return { reviewedEffects, mcpCalls };
}
async function oneEffect(before: Result) {
  await expect
    .poll(counter, { timeout: 30000 })
    .toEqual({ reviewedEffects: before.reviewedEffects + 1, mcpCalls: before.mcpCalls + 1 });
}
const progress = (page: Page) => page.getByRole("region", { name: "Review progress" });
const policy = (toolPattern: string, luisId: string, threshold = 100) => {
  const selectors = [
    { kind: "org_role", role: "lead" },
    { kind: "user", userId: luisId },
  ];
  return {
    scopeUnitId: null,
    toolPattern,
    mode: "always",
    approverKind: "requester",
    quorum: {
      version: 1,
      groups: [{ seats: 1, selectors }],
      amount: {
        descriptorId: "payment-usd-v1",
        tiers: [{ atLeastMinor: threshold, groups: [{ seats: 2, selectors }] }],
      },
    },
  };
};
async function register(admin: APIRequestContext, project: string) {
  const response = await fetch(`${FAKE_URL}/mcp-oauth/__scenario`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ reviewedPayment: true }),
  });
  expect(response.ok).toBe(true);
  const data = {
    name: `Sample ledger ${project}`,
    transport: "streamable-http",
    url: `http://${FAKE_MCP_HOST}/mcp-oauth/mcp`,
    authMode: "org_client_credentials",
    oauthScopes: ["records:read", "records:write"],
  };
  const created = await admin.post(serverPath, { data });
  expect(created.status()).toBe(200);
  const { id, safeName } = (await created.json()) as { id: string; safeName: string };
  const connection = await admin.put(`/api/v1/connectors/${id}/org-connection/client-credentials`, {
    data: { clientId: "ocw-e2e-cc", clientSecret: "e2e-cc-secret-canary" },
  });
  expect(connection.status()).toBe(200);
  const saved = (await connection.json()) as { status: string };
  expect(saved.status).toBe("ready");
  return { id, safeName, tool: `${safeName}__${operation}` };
}
async function ledger(project: string) {
  const admin = await apiAs(ADMIN);
  const samId = await ensureMember(admin, SAM, "developer");
  const { martaId, luisId } = await seedApprovalPeople(admin);
  await ensureMember(admin, outsider, "standard");
  const sam = await apiAs(SAM),
    marta = await apiAs(MARTA),
    luis = await apiAs(LUIS),
    other = await apiAs(outsider);
  await clearApprovalPolicies(admin);
  const { id, safeName, tool } = await register(admin, project);
  const agentId = await freshTeamBot(admin, "Clerk");
  const assigned = await admin.patch(`/api/v1/agents/${agentId}/capabilities`, {
    data: { tools: [{ sourceKind: "mcp", sourceId: id, tool }] },
  });
  expect(assigned.ok()).toBe(true);
  const rule = await admin.post(policyPath, { data: policy(tool, luisId) });
  expect(rule.status()).toBe(201);
  const current = (await rule.json()) as { id: string; version: number };
  const channel = await freshChannel(admin, [sam, marta, luis, other], "receipts");
  const joined = await admin.post(`/api/v1/channels/${channel.id}/members`, {
    data: { kind: "agent", id: agentId },
  });
  expect(joined.ok()).toBe(true);
  const samples = new Map<string, Sample>();
  const holdAgents = new Set<string>();
  const cell = new FakeCellPlugin({
    holdAgents,
    apiUrl: API_URL,
    token: cellToken(),
    autoAck: true,
    autoReply: true,
    autoDone: true,
    reviewedConnector: safeName,
    toolCallsFor: (m) => {
      if (m.agent.id !== agentId) return [];
      const input = samples.get(m.message.text);
      return input
        ? [{ tool: "ocw_connector_call", args: { connector: safeName, tool: operation, arguments: input } }]
        : [];
    },
  });
  await cell.start();
  await cell.ackAll();
  const send = async (amountMinor: number, currency = "USD", held = false) => {
    const text = `@Clerk review sample ${samples.size + 1}`;
    const args = { recipientId: randomUUID(), amountMinor, currency };
    samples.set(text, args);
    const before = await counter();
    const index = cell.connectorRequests.length;
    if (held) holdAgents.add(agentId);
    const posted = await postAs(sam, channel.id, text, { mentions: [{ kind: "agent", id: agentId }] });
    if (held) {
      const turn = await mention(cell, posted.id);
      await cell.simulateToolCalls(turn, [
        { tool: "ocw_connector_call", args: { connector: safeName, tool: operation, arguments: args } },
      ]);
      holdAgents.delete(agentId);
    }
    await cell.waitUntil(() => cell.connectorRequests.length > index, 30000);
    const result = cell.connectorRequests[index];
    if (!result) throw Error("No sample was submitted");
    expect(result.route).toBe("/connectors/call");
    expect(await counter()).toEqual(before);
    return { eventId: result.eventId, status: result.status, before, args };
  };
  const request = async (amountMinor: number, held = false) => {
    const seen = new Set((await openToolReviews(marta)).map((r) => r.id));
    const sample = await send(amountMinor, "USD", held);
    expect(sample.status).toBe(409);
    const rows = (await openToolReviews(marta)).filter((r) => !seen.has(r.id));
    expect(rows).toHaveLength(1);
    const row = rows[0];
    if (!row) throw Error("No new action");
    return { ...sample, row };
  };
  const close = async () => {
    await cell.stop();
    await clearApprovalPolicies(admin);
    await admin.delete(`${serverPath}/${id}?clearConnections=true`);
    for (const api of [sam, marta, luis, other, admin]) await api.dispose();
  };
  return {
    admin,
    sam,
    samId,
    marta,
    martaId,
    luis,
    luisId,
    other,
    current,
    channel,
    tool,
    agentId,
    cell,
    send,
    request,
    close,
  };
}
async function inspectRule(page: Page, tool: string, project: string) {
  await page.goto(`${BASE_URL}/settings/approval-policies`);
  const header = page.getByRole("button", { name: /^Sample ledger/ });
  if ((await header.getAttribute("aria-expanded")) !== "true") await header.click();
  await page.getByTestId(`policy-edit-${tool}`).filter({ visible: true }).click();
  const dialog = page.getByTestId("policy-dialog");
  await expect(dialog.getByRole("checkbox", { name: "Require multiple reviewers" })).toBeChecked();
  const threshold = dialog.getByLabel("At least (USD)");
  await expect(threshold).toHaveValue("1.00");
  await expect(dialog.getByLabel("Distinct reviewers").last()).toHaveValue("2");
  await threshold.focus();
  await expect(threshold).toBeFocused();
  if (project === "mobile") {
    const controls = threshold.locator("../..").locator('input:not([type="checkbox"]),button');
    expect(
      await controls.evaluateAll(
        (nodes) => nodes.length >= 3 && nodes.every((n) => n.getBoundingClientRect().height >= 44),
      ),
    ).toBe(true);
  }
  await evidencePair(threshold.locator("../.."), "quorum-rule", project);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
}
async function inPlace(page: Page, decision: "Approve" | "Reject" | "Confirm") {
  await page.getByTestId("private-quorum-open").last().click();
  const dialog = page.getByRole("dialog", { name: "Review this action" });
  await expect(dialog.getByRole("region", { name: "Review progress" })).toBeVisible();
  await expect(dialog.getByText("One hour", { exact: true })).toHaveCount(0);
  const response = page.waitForResponse(
    (r) =>
      r.request().method() === "POST" &&
      /\/api\/v1\/approvals\/[^/]+\/decision$/u.test(new URL(r.url()).pathname),
  );
  await dialog.getByRole("button", { name: decision, exact: true }).click();
  expect((await response).status()).toBe(200);
  return dialog;
}

export async function exerciseQuorum(browser: Browser, project: string) {
  const f = await ledger(project);
  const editor = await openAs(browser, ADMIN, project);
  try {
    await inspectRule(editor.page, f.tool, project);
  } finally {
    await editor.context.close();
  }
  const reader = await openAs(browser, MARTA, project),
    voter = await openAs(browser, LUIS, project),
    neutral = await openAs(browser, outsider, project);
  const { page } = reader;
  const url = `${BASE_URL}/chat/${f.channel.id}`;
  try {
    const invalid = await f.send(99, "EUR");
    expect(invalid.status).toBeGreaterThanOrEqual(400);
    expect((await openToolReviews(f.marta)).length).toBe(0);
    const base = await f.request(99);
    const simple = await detail(f.marta, base.row);
    expect(simple.quorum).toMatchObject({
      required: 1,
      completed: 0,
      amount: { amountMinor: 99, currency: "USD" },
    });
    expect((await decide(f.marta, base.row)).status).toBe("approved");
    await oneEffect(base.before);

    await page.goto(url);
    await expect(page.getByTestId("composer")).toBeVisible();
    const exact = await f.request(100);
    const pending = await detail(f.marta, exact.row);
    expect(pending.quorum).toMatchObject({
      required: 2,
      completed: 0,
      canDecide: true,
      amount: { amountMinor: 100, currency: "USD" },
    });
    expect((await decideToolReview(f.sam, exact.row)).ok()).toBe(false);
    expect((await f.other.get(path(exact.row))).status()).toBe(404);
    await neutral.page.goto(url);
    await expect(neutral.page.getByTestId("agent-card").last()).toBeVisible();
    await expect(progress(neutral.page)).toHaveCount(0);
    await expect(neutral.page.getByTestId("private-quorum-open")).toHaveCount(0);
    await markerAbsent(neutral.page, exact.args.recipientId);
    await expect(progress(page).last()).toContainText("Payment amount · USD 1.00");
    const dialog = await inPlace(page, "Approve");
    await expect(dialog).toContainText("Your approval was recorded");
    await expect(dialog.getByRole("button", { name: "Approve", exact: true })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(progress(page).last()).toContainText("1 of 2 reviewers");
    await evidencePair(progress(page).last(), "quorum-progress", project);
    expect((await detail(f.marta, exact.row)).quorum).toMatchObject({
      completed: 1,
      ownDecision: "approved",
      state: "pending",
    });
    expect(await counter()).toEqual(exact.before);
    await voter.page.goto(`${BASE_URL}/agent/approvals`);
    await expect(progress(voter.page).last()).toContainText("1 of 2 reviewers");
    await inPlace(voter.page, "Approve");
    await oneEffect(exact.before);
    // Private quorum responses must not identify a voter. The durable
    // decision still records the final affirmative reviewer for the claim.
    expect((await detail(f.luis, exact.row)).decidedBy).toBeNull();
    expect(
      (
        await asSuperuser(
          "select 1 from app.approval_requests where id=$1 and decided_by=$2 and status='applied'",
          [exact.row.id, f.luisId],
        )
      ).rowCount,
    ).toBe(1);
    checkedControl("permitted", f.cell.grantReruns.length === 2);
    checkedControl("refused", !(await decideToolReview(f.luis, exact.row)).ok());
    await oneEffect(exact.before);
    const high = await f.request(101);
    await expect(progress(page).last()).toContainText("USD 1.01");
    await inPlace(page, "Reject");
    expect((await detail(f.marta, high.row)).quorum).toMatchObject({ state: "denied", required: 2 });
    await page.reload();
    await expect(progress(page).last()).toContainText("Rejected");
    await evidencePair(progress(page).last(), "quorum-rejected", project);
    expect(await counter()).toEqual(high.before);
    await clearApprovalPolicies(f.admin);
    await setApprovalPolicy(f.admin, {
      toolPattern: f.tool,
      scopeUnitId: null,
      mode: "always",
      approverKind: "users",
      approverUserIds: [f.martaId],
    });
    const legacy = await f.request(102);
    expect((await detail(f.marta, legacy.row)).quorum).toBeUndefined();
    expect((await decide(f.marta, legacy.row)).status).toBe("approved");
    await oneEffect(legacy.before);
  } finally {
    for (const session of [reader, voter, neutral]) await session.context.close();
    await f.close();
  }
}

type Ledger = Awaited<ReturnType<typeof ledger>>;
async function mention(cell: FakeCellPlugin, id: string) {
  const ev = await cell.waitFor(
    (e) => e.type === "agent.mention.v1" && (e.data as unknown as MentionPayload).message?.id === id,
    30000,
  );
  return ev.data as unknown as MentionPayload;
}
async function setSeats(admin: APIRequestContext, toolPattern: string, people: string[]) {
  const selectors = people.map((userId) => ({ kind: "user", userId }));
  const response = await admin.post(policyPath, {
    data: {
      scopeUnitId: null,
      toolPattern,
      mode: "always",
      approverKind: "requester",
      quorum: { version: 1, groups: [{ seats: 2, selectors }] },
    },
  });
  expect(response.status()).toBe(201);
}

/** A real browser request waits at the network boundary until the competing
 * route has committed. Its original body and session are always used. */
async function lastVote(page: Page, row: Pointer, competing: () => Promise<void>) {
  await page.goto(`${BASE_URL}/approvals/${row.id}`);
  await expect(progress(page)).toContainText("1 of 2 reviewers");
  const endpoint = `**${path(row)}/decision`;
  const ready = Promise.withResolvers<void>(),
    go = Promise.withResolvers<void>();
  await page.route(
    endpoint,
    async (route) => {
      ready.resolve();
      await go.promise;
      await route.continue();
    },
    { times: 1 },
  );
  const response = page.waitForResponse(
    (r) => new URL(r.url()).pathname === `${path(row)}/decision` && r.request().method() === "POST",
  );
  try {
    await page.getByTestId("approval-review").getByRole("button", { name: "Approve", exact: true }).click();
    await Promise.race([
      ready.promise,
      response.then(() => {
        throw Error("The final decision did not wait");
      }),
    ]);
    await competing();
  } finally {
    go.resolve();
  }
  const status = (await response).status();
  expect([403, 404, 409]).toContain(status);
  await page.reload();
  await expect(
    page.getByTestId("approval-review").getByRole("button", { name: "Approve", exact: true }),
  ).toHaveCount(0);
}
async function heldKey(f: Ledger) {
  const { id, dmId } = await freshPersonalBot(SAM, f.samId);
  await f.cell.ackAll();
  await setSeats(f.admin, "ocw_http_request", [f.martaId, f.luisId]);
  const response = await createFixtureKey(f.sam, SAM.password, {
    data: {
      kind: "api_key",
      scope: "personal",
      name: "Local record source",
      value: "fake-kc-token",
      agentIds: [id],
      allowedHosts: [FAKE_MCP_HOST],
    },
  });
  expect(response.status()).toBe(201);
  const key = (await response.json()) as { id: string; handle: string };
  const known = new Set((await openToolReviews(f.marta)).map((row) => row.id));
  const counts = await localKeyCalls();
  const manual = new FakeCellPlugin({ apiUrl: API_URL, token: cellToken(), autoAck: true, autoReply: false });
  // Stop the ledger cell before the private turn. Only one plugin may handle a delivery.
  await f.cell.stop();
  await manual.start();
  try {
    await manual.ackAll();
    const posted = await postAs(f.sam, dmId, "Check my local sample");
    const turn = await mention(manual, posted.id);
    const lines = await manual.simulateToolCalls(turn, [
      {
        tool: "ocw_http_request",
        args: { handle: key.handle, method: "GET", url: `http://${FAKE_MCP_HOST}/kc/whoami` },
      },
    ]);
    expect(lines).toEqual(["Tool ocw_http_request: refused (key_use_pending)"]);
    await manual.reply(turn, "The action is waiting for review.");
    await manual.turnDone(turn, "replied");
    const row = (await openToolReviews(f.marta)).find((r) => !known.has(r.id));
    if (!row) throw Error("Missing key review");
    expect((await decide(f.marta, row)).status).toBe("pending");
    await allowPendingKey(f.sam, SAM.password, key.id);
    expect((await detail(f.luis, row)).quorum).toMatchObject({ state: "pending", completed: 1, required: 2 });
    expect(await localKeyCalls()).toEqual(counts);
    expect((await decide(f.luis, row, "denied")).status).toBe("denied");
    expect(await localKeyCalls()).toEqual(counts);
  } finally {
    await manual.stop();
  }
}
export async function exerciseReviewRaces(browser: Browser, project: string) {
  const f = await ledger(project);
  const current = await openAs(browser, LUIS, project);
  const reader = await openAs(browser, SAM, project);
  const role = async (next: "standard" | "lead") => {
    const response = await f.admin.patch(`/api/v1/members/${f.martaId}/role`, { data: { role: next } });
    expect(response.status()).toBe(200);
  };
  const url = `${BASE_URL}/chat/${f.channel.id}`;
  try {
    await reader.page.goto(url);
    await expect(reader.page.getByTestId("composer")).toBeVisible();
    let amount = 200;
    for (const race of ["rejection", "expiry", "stop", "lost role", "policy revision"] as const) {
      const sample = await f.request(++amount, race === "stop");
      const { row } = sample;
      const active = progress(reader.page).filter({
        hasText: `USD 2.${String(amount % 100).padStart(2, "0")}`,
      });
      await expect(active).toHaveCount(1, { timeout: 20000 });
      await expect(active).toContainText("0 of 2 reviewers");
      checkedControl("permitted", (await decide(f.marta, row)).status === "pending");
      await expect(active).toContainText("1 of 2 reviewers", { timeout: 20000 });
      await lastVote(current.page, row, async () => {
        switch (race) {
          case "rejection":
            expect((await decide(f.luis, row, "denied")).status).toBe("denied");
            break;
          case "expiry":
            expect(
              (
                await asSuperuser(
                  "update app.approval_requests set expires_at=now()-interval '1 second' where id=$1 and status='pending'",
                  [row.id],
                )
              ).rowCount,
            ).toBe(1);
            break;
          case "stop":
            expect((await f.sam.post(`/api/v1/agent-turns/${sample.eventId}/stop`)).ok()).toBe(true);
            break;
          case "lost role":
            await role("standard");
            break;
          case "policy revision": {
            const changed = await f.admin.patch(`${policyPath}/${f.current.id}`, {
              data: { expectedVersion: f.current.version, quorum: policy(f.tool, f.luisId, 102).quorum },
            });
            expect(changed.status()).toBe(200);
            break;
          }
        }
      });
      const state = (await detail(f.sam, row)).quorum?.state;
      expect(state).toBe(
        race === "rejection"
          ? "denied"
          : race === "expiry"
            ? "expired"
            : race === "stop"
              ? "cancelled"
              : "review_again",
      );
      checkedControl("refused", !(await decideToolReview(f.luis, row)).ok());
      expect(await counter()).toEqual(sample.before);
      await reader.page.reload();
      await expect(progress(reader.page).last()).toContainText(
        /Rejected|Expired|Cancelled|Review required again/,
      );
      await markerAbsent(reader.page, sample.args.recipientId);
      if (race === "lost role") await role("lead");
    }
    await heldKey(f);
  } finally {
    await reader.context.close();
    await current.context.close();
    await f.close();
  }
}

async function signedInCalls() {
  const info = await fakeSandboxd().stats();
  const calls = info.calls as Record<string, number>;
  return calls.contextAct ?? 0;
}
export async function exerciseIndependentConsent(browser: Browser, project: string) {
  const admin = await apiAs(ADMIN);
  const { martaId, luisId } = await seedApprovalPeople(admin);
  await ensureMember(admin, SAM, "developer");
  const sam = await apiAs(SAM),
    marta = await apiAs(MARTA),
    luis = await apiAs(LUIS);
  await clearApprovalPolicies(admin);
  await enableSandboxOrg(admin);
  await resume(admin);
  const botId = await freshTeamBot(admin, "Navigator");
  await enableBotSandbox(admin, botId, { sandbox: true, browser: true });
  await setSeats(admin, "ocw_browser_act", [martaId, luisId]);
  const dm = await sam.post(`/api/v1/agents/${botId}/dm`);
  expect(dm.ok()).toBe(true);
  const { dmId } = (await dm.json()) as { dmId: string };
  const owner = await openAs(browser, SAM, project);
  const cell = new FakeCellPlugin({ apiUrl: API_URL, token: cellToken(), autoAck: true, autoReply: false });
  const site = "shop.fake.test";
  const tool = "ocw_browser_act";
  const mentionOf = (id: string) => mention(cell, id);
  const page = owner.page;
  try {
    await cell.start();
    await cell.ackAll();
    await clearSessions(sam);
    let opening: MentionPayload | undefined;
    const sealed = await signInThroughBot(
      {
        cell,
        botId,
        dmId,
        page,
        member: sam,
        mentionOf: async (id) => {
          opening = await mentionOf(id);
          return opening;
        },
      },
      site,
    );
    if (!opening) throw Error("No opening turn");
    expect(sealed.status).toBe("active");
    await cell.turnDone(opening, "replied");
    const scenarios = [
      { first: "member", veto: false, act: { action: "scroll", direction: "down" } },
      { first: "reviewers", veto: false, act: { action: "scroll", direction: "up" } },
      { first: "member", veto: true, act: { action: "press", key: "Tab" } },
      { first: "reviewers", veto: true, act: { action: "press", key: "Escape" } },
    ] as const;
    for (const [index, { first, veto, act }] of scenarios.entries()) {
      const previous = new Set((await openToolReviews(sam)).map((row) => row.id));
      const message = await postAs(sam, dmId, `Check the sample dashboard ${index + 1}`);
      const turn = await mentionOf(message.id);
      await cell.browser(turn, "ocw_browser_close", {});
      expect(await cell.browser(turn, "ocw_browser_open", { url: `https://${site}/` })).toBe(
        `opened ${site} (signed in)`,
      );
      const before = await signedInCalls();
      expect(await cell.browser(turn, tool, act)).toBe("refused (approval_required)");
      await cell.reply(turn, "The sample action is waiting.");
      await cell.turnDone(turn, "replied");
      const row = (await openToolReviews(sam)).find((item) => !previous.has(item.id));
      if (!row) throw Error("No independent confirmation");
      const self = await detail(sam, row);
      expect(self.quorum?.requesterConfirmation).toEqual({ canConfirm: true, confirmed: false });
      const review = await detail(marta, row);
      expect(review.quorum?.requesterConfirmation).toBeUndefined();
      expect(review.quorum).toMatchObject({ completed: 0, required: 2, canDecide: true });
      expect(await signedInCalls()).toBe(before);
      const offset = cell.events.length;
      if (first === "member") {
        await page.goto(`${BASE_URL}/approvals/${row.id}`);
        await expect(progress(page)).toContainText("Confirm use of your signed-in session");
        await page
          .getByTestId("approval-review")
          .getByRole("button", { name: "Confirm", exact: true })
          .click();
        await expect(progress(page)).toContainText("Your personal confirmation was recorded");
        expect((await detail(luis, row)).quorum?.completed).toBe(0);
      }
      expect((await decide(marta, row)).status).toBe("pending");
      expect(await signedInCalls()).toBe(before);
      const votes = await decide(luis, row, veto && first === "member" ? "denied" : "approved");
      if (first === "reviewers") {
        expect(votes.status).toBe("pending");
        const own = await detail(sam, row);
        expect(own.quorum).toMatchObject({
          required: 2,
          completed: 2,
          requesterConfirmation: { canConfirm: true, confirmed: false },
        });
        expect(await signedInCalls()).toBe(before);
        expect((await decide(sam, row, veto ? "denied" : "approved")).status).toBe(
          veto ? "denied" : "approved",
        );
      } else expect(votes.status).toBe(veto ? "denied" : "approved");
      const closed = await detail(sam, row);
      expect(closed.status).toBe(veto ? "denied" : "approved");
      checkedControl("refused", !(await decideToolReview(sam, row)).ok());
      expect(await signedInCalls()).toBe(before);
      if (veto) {
        expect(
          cell.events
            .slice(offset)
            .some(
              (e) =>
                e.type === "agent.card_action.v1" &&
                (e.data as unknown as CardActionPayload).cardAction?.grant?.tool === tool,
            ),
        ).toBe(false);
        continue;
      }
      const delivered = await cell.waitFor(
        (e) =>
          cell.events.indexOf(e) >= offset &&
          e.type === "agent.card_action.v1" &&
          (e.data as unknown as CardActionPayload).cardAction?.grant?.tool === tool,
        30000,
      );
      const rerun = delivered.data as unknown as CardActionPayload;
      expect(await cell.browser(rerun, tool, act)).toBe(`acted on ${site}`);
      expect(await cell.browser(rerun, tool, act)).toBe("refused (approval_used)");
      checkedControl("permitted", (await signedInCalls()) === before + 1);
      await cell.reply(rerun, "The sample action finished.");
      await cell.turnDone(rerun, "replied");
      expect((await detail(sam, row)).status).toBe("applied");
    }
  } finally {
    await cell.stop();
    await clearSessions(sam);
    await clearApprovalPolicies(admin);
    await owner.context.close();
    for (const api of [sam, marta, luis, admin]) await api.dispose();
  }
}
