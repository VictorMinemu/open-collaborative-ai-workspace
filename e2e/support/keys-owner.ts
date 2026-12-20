import { type APIRequestContext, type Browser, expect, type Page } from "@playwright/test";
import type { ApprovalScope } from "../../packages/contracts/src/approval-consent";
import { type KeyUseRequest, keyUseAction } from "../../packages/contracts/src/key-use";
import { ADMIN, API_URL } from "../tests/env";
import { apiAs, BASE_URL, ensureMember, openAs } from "./actors";
import { clearApprovalPolicies, setApprovalPolicy } from "./approvals";
import { continueArgs } from "./bot-tasks";
import { FAKE_MCP_HOST, freshPersonalBot, openPersonalAgentChat } from "./bot-tools";
import { cellToken } from "./cell-token";
import { FakeCellPlugin } from "./fake-cell-plugin";
import { currentUses, localKeyCalls } from "./keychain-journey";
import { checkPrivateBrowser, installCopyGuard } from "./keys-browser";
import { evidencePair } from "./keys-private";
import { checkedControl } from "./keys-test";
import { confirmChange, createFixtureKey, markerAbsent, ownerProof } from "./owner-actions";

const labels = { once: "Once", hour: "One hour", always: "Until revoked", task: "This task" };
const tool = "ocw_http_request";
const value = "fake-kc-token";
type Action = { id: string; actionHash: string };
export async function openToolReviews(api: APIRequestContext): Promise<Action[]> {
  const response = await api.get("/api/v1/approvals?role=decider&status=pending&kinds=tool.call");
  if (!response.ok()) throw new Error("Action review unavailable");
  return ((await response.json()) as { items: Action[] }).items;
}
export async function decideToolReview(
  api: APIRequestContext,
  row: Action,
  outcome: "approved" | "denied" = "approved",
) {
  return api.post(`/api/v1/approvals/${row.id}/decision`, { data: { outcome, actionHash: row.actionHash } });
}
const path = (row: KeyUseRequest) => `/api/v1/keychain/uses/${row.id}/decision`;

async function review(page: Page, row: KeyUseRequest) {
  const panel = page.getByRole("region", { name: "Key use" });
  await page.goto(`${BASE_URL}/settings/keychain`);
  await panel
    .getByRole("listitem")
    .filter({ hasText: row.item.name })
    .getByRole("button", { name: "Review", exact: true })
    .click();
  const dialog = page.getByRole("dialog", { name: "Review key use" });
  await expect(dialog).toContainText(row.destination.origin);
  await expect(dialog.getByRole("radio", { name: "Once" })).toBeChecked();
  return dialog;
}

export async function exerciseKeyOwner(browser: Browser, project: string) {
  const member = {
    name: "Casey Jones",
    email: `keys-${project}@ocw.test`,
    password: "private-journey-key-2026",
  };
  const admin = await apiAs(ADMIN);
  const memberId = await ensureMember(admin, member, "developer");
  const api = await apiAs(member);
  const me = await openAs(browser, member, project);
  const peer = await openAs(browser, ADMIN, project);
  const { page } = me;
  await page.addInitScript(installCopyGuard);
  const { id: agentId, dmId } = await freshPersonalBot(member, memberId);
  let handle = "";
  const cell = new FakeCellPlugin({
    apiUrl: API_URL,
    token: cellToken(),
    autoAck: true,
    autoReply: true,
    autoDone: true,
    toolCallsFor: (m) => {
      if (m.agent.id !== agentId || !m.message.text.startsWith("Check the local report")) return [];
      const run = { tool, args: { handle, method: "GET", url: `http://${FAKE_MCP_HOST}/kc/whoami` } };
      return m.message.text.endsWith("on a task")
        ? [
            { tool: "ocw_task_start", args: { goal: "Check the sample report" } },
            run,
            { tool: "ocw_task_continue", args: continueArgs(1, { of: 2, afterSeconds: 600 }) },
          ]
        : [run];
    },
  });
  const rule = async (broad: boolean) => {
    await clearApprovalPolicies(admin);
    await setApprovalPolicy(admin, {
      scopeUnitId: null,
      toolPattern: tool,
      mode: "always",
      approverKind: "requester",
      reusableScopes: broad ? ["task", "hour", "always"] : [],
    });
  };
  const started = async (label: string) => {
    const data = {
      kind: "api_key",
      scope: "personal",
      name: label,
      value,
      agentIds: [agentId],
      allowedHosts: [FAKE_MCP_HOST],
    };
    const denied = await api.post("/api/v1/keychain", { data });
    checkedControl("refused", denied.status() === 403);
    const created = await createFixtureKey(api, member.password, { data });
    expect(created.status()).toBe(201);
    const row = (await created.json()) as { id: string; handle: string };
    handle = row.handle;
    return row.id;
  };
  const attempt = async (task: boolean) => {
    const initial = cell.connectorRequests.length;
    await openPersonalAgentChat(page, agentId, dmId);
    const box = page.getByTestId("composer");
    await box.fill(`Check the local report${task ? " on a task" : ""}`);
    await box.press("Enter");
    await cell.waitUntil(() => cell.connectorRequests.length > initial, 30000);
    const result = cell.connectorRequests[initial];
    expect(result?.route).toBe("/http-requests");
    expect(result?.status).toBe(409);
    return result?.body;
  };
  const request = async (id: string, task: boolean) => {
    const before = await localKeyCalls();
    const known = new Set((await openToolReviews(api)).map((row) => row.id));
    expect(await attempt(task)).toEqual({ error: { code: "key_use_pending" } });
    const item = (await currentUses(api)).pending.find((row) => row.item.id === id);
    if (!item) throw new Error("No private use was created");
    const actions = (await openToolReviews(api)).filter((r) => !known.has(r.id));
    expect(actions.length).toBe(1);
    const action = actions[0];
    if (!action) throw Error("Missing independent action");
    expect(action.actionHash === item.actionHash).toBe(false);
    expect(JSON.stringify(cell.events).includes(item.id)).toBe(false);
    expect(JSON.stringify(cell.events).includes(value)).toBe(false);
    expect(await localKeyCalls()).toEqual(before);
    return { before, item, action };
  };
  const decline = async (row: KeyUseRequest) => {
    const dialog = await review(page, row);
    await dialog.getByRole("button", { name: "Decline" }).click();
    await expect(dialog).toBeHidden();
    expect((await currentUses(api)).pending.some((x) => x.id === row.id)).toBe(false);
  };
  try {
    await cell.start();
    await cell.ackAll();
    await rule(false);
    const first = await started("Local reports");
    const denied = await request(first, false);
    expect(denied.item.reusableScopes).toEqual([]);
    await peer.page.goto(`${BASE_URL}/settings/keychain`);
    await expect(peer.page.getByRole("region", { name: "Key use" })).toContainText("No requests are waiting");
    await markerAbsent(peer.page, denied.item.item.name);
    const declineAction = { decision: "decline", actionHash: denied.item.actionHash };
    expect((await admin.post(path(denied.item), { data: declineAction })).status()).toBe(404);
    const header = await ownerProof(
      api,
      member.password,
      await keyUseAction(denied.item.id, denied.item.item.revision, denied.item.actionHash, "once"),
    );
    expect(
      (
        await api.post(path(denied.item), {
          headers: header,
          data: { decision: "allow", scope: "hour", actionHash: denied.item.actionHash },
        })
      ).status(),
    ).toBe(409);
    await decline(denied.item);
    expect(
      (
        await api.post(path(denied.item), {
          headers: header,
          data: { decision: "allow", scope: "once", actionHash: denied.item.actionHash },
        })
      ).status(),
    ).toBe(409);
    expect((await decideToolReview(api, denied.action, "denied")).status()).toBe(200);
    expect(await localKeyCalls()).toEqual(denied.before);
    await rule(true);
    const cycle = async (scope: ApprovalScope, id: string) => {
      const { item, action, before } = await request(id, scope === "task");
      const dialog = await review(page, item);
      await expect(dialog.getByRole("radio", { name: "This task" })).toHaveCount(scope === "task" ? 1 : 0);
      await dialog.getByRole("radio", { name: labels[scope] }).check();
      if (scope === "once") await evidencePair(dialog, "keys-request", project);
      const reruns = cell.grantReruns.length;
      if (scope === "hour") {
        expect((await decideToolReview(api, action)).status()).toBe(200);
        expect(await localKeyCalls()).toEqual(before);
      }
      await dialog.getByRole("button", { name: "Allow use" }).click();
      await confirmChange(page, member.password);
      if (scope !== "hour") {
        expect(await localKeyCalls()).toEqual(before);
        expect((await decideToolReview(api, action)).status()).toBe(200);
      }
      await cell.waitUntil(() => cell.grantReruns.length > reruns, 30000);
      expect(cell.grantReruns[reruns]?.lines).toEqual([
        'Tool ocw_http_request: 200 {"authorized":true,"method":"bearer"}',
      ]);
      expect(await localKeyCalls()).toEqual({ ...before, authorized: before.authorized + 1 });
      expect((await decideToolReview(api, action)).ok()).toBe(false);
      expect(await localKeyCalls()).toEqual({ ...before, authorized: before.authorized + 1 });
      checkedControl("permitted", cell.grantReruns.length === reruns + 1);
      await checkPrivateBrowser(page, [member.password]);
      await page.reload();
      const panel = page.getByRole("region", { name: "Key use" });
      if (scope === "once") {
        await panel.getByRole("tab", { name: /History/ }).click();
        await expect(panel).toContainText("Used");
        await expect(panel).toContainText("Declined");
        await evidencePair(panel, "keys-history", project);
      } else {
        const granted = (await currentUses(api)).allowed.find((row) => row.item.id === id);
        expect(granted?.scope).toBe(scope);
        if (scope === "task") {
          if (!item.task) throw Error("Missing task context");
          expect((await api.post(`/api/v1/bot-tasks/${item.task.id}/stop`)).ok()).toBe(true);
        } else {
          await panel.getByRole("tab", { name: /Allowed/ }).click();
          await panel
            .getByRole("listitem")
            .filter({ hasText: item.item.name })
            .getByRole("button", { name: "Revoke access" })
            .click();
          const withdrawal = page.getByRole("dialog", { name: "Revoke access?" });
          await withdrawal.getByRole("button", { name: "Revoke access" }).click();
          await expect(withdrawal).toBeHidden();
        }
        expect((await currentUses(api)).allowed.some((row) => row.item.id === id)).toBe(false);
      }
      await markerAbsent(page, "fake-kc-");
      await checkPrivateBrowser(page, [member.password]);
    };
    // A denied exact action stays denied even when a new rule permits more scopes.
    expect(await attempt(false)).toEqual({ error: { code: "approval_denied" } });
    expect((await currentUses(api)).pending).toHaveLength(0);
    expect(await localKeyCalls()).toEqual(denied.before);
    await cycle("once", await started("Daily reports"));
    await cycle("hour", await started("Hourly reports"));
    await cycle("always", await started("Ongoing reports"));
    await cycle("task", await started("Task reports"));
    expect((await currentUses(admin)).total).toBe(0);
  } finally {
    await cell.stop();
    await clearApprovalPolicies(admin);
    await me.context.close();
    await peer.context.close();
    await api.dispose();
    await admin.dispose();
  }
}
