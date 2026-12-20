import { randomUUID } from "node:crypto";
import {
  type APIRequestContext,
  type Browser,
  expect,
  type Locator,
  type Page,
  test,
} from "@playwright/test";
import { ApprovalDetail, ApprovalList } from "../../packages/contracts/src/approvals";
import { InboxList } from "../../packages/contracts/src/approvals-inbox";
import {
  DelegationMandate,
  DelegationMandates,
  type DelegationProposal,
  type DelegationSelection,
} from "../../packages/contracts/src/delegation";
import {
  CreatePermissionRuleRequest,
  PermissionRule,
  PermissionRuleList,
} from "../../packages/contracts/src/organization";
import { ToolApprovalPolicy } from "../../packages/contracts/src/tool-approvals";
import { apiAs, BASE_URL, ensureMember, openAs, userIdOf } from "../support/actors";
import { screenChecks } from "../support/agent-section";
import { openAgentSettings, openPersonalAgentChat } from "../support/bot-tools";
import { cellToken } from "../support/cell-token";
import { compactNavigation, recordState } from "../support/delg-evidence";
import {
  neededRules,
  proposeDelegatedChange,
  requireFreshActors,
  sameGrant,
  verifyRuleRemoval,
} from "../support/delg-mandate";
import { FakeCellPlugin } from "../support/fake-cell-plugin";
import { member, newAgent } from "../support/files-activity";
import { expectTouchTargets } from "../support/layout";
import { asSuperuser } from "../support/superuser";
import { ADMIN, API_URL } from "./env";

test.use({ trace: "off", video: "off", screenshot: "off" });
test.setTimeout(240000);
const grants = "/api/v1/permission-rules",
  mandates = "/api/v1/delegations",
  policies = "/api/v1/tool-approval-policies",
  approvals = "/api/v1/approvals";
const settings = '[data-testid="delegation-settings"]';
const detail = '[data-testid="delegated-change-review"]';
const row = (id: string) => `[data-testid="delegation-pair"][data-id="${id}"]`;
const actions = (scope: Locator | Page, name: string) => scope.getByRole("button", { name, exact: true });
const response = (page: Page, path: string, method = "POST") =>
  page.waitForResponse((r) => r.url() === API_URL + path && r.request().method() === method, {
    timeout: 20_000,
  });
const current = (api: APIRequestContext) =>
  api.get(grants).then(async (r) => PermissionRuleList.parse(await r.json()).rules);
const pairFor = (api: APIRequestContext, id: string) =>
  api
    .get(`${mandates}/review`)
    .then(async (r) => DelegationMandates.parse(await r.json()).items.find((p) => p.id === id));
async function scenario(browser: Browser, organization = false) {
  const run = randomUUID().slice(-7),
    project = test.info().project.name;
  const admin = await apiAs(ADMIN);
  const administrator = await userIdOf(admin);
  const person = member(`orchard-${run}`, "Mira Landon");
  const voter = member(`signer-${run}`, "Sofia Cole");
  const requester = await ensureMember(admin, person, organization ? "admin" : "lead");
  const reviewerId = await ensureMember(admin, voter, "standard");
  const setupOwner = await apiAs(person),
    reviewer = await apiAs(voter);
  const unitName = organization ? "This organization" : `Harvest ${run}`;
  let unitId: string | null = null;
  if (!organization) {
    const unit = await admin.post("/api/v1/units", {
      data: { name: unitName, parentId: null, kind: "department" },
    });
    expect(unit.ok(), "Creating a department").toBe(true);
    unitId = ((await unit.json()) as { id: string }).id;
    expect(
      (
        await admin.post(`/api/v1/units/${unitId}/members`, { data: { userId: requester, role: "lead" } })
      ).ok(),
    ).toBe(true);
  }
  const bot = await newAgent(setupOwner, person, requester, "Cedar");
  const cell = new FakeCellPlugin({
    apiUrl: API_URL,
    token: cellToken(),
    autoReply: true,
    autoAck: true,
    autoDone: true,
  });
  const actors = { agent: bot.id, unitId, administrator, requester, reviewer: reviewerId };
  const initial = await current(admin);
  requireFreshActors(actors, initial);
  const policy = await admin.post(policies, {
    data: {
      scopeUnitId: null,
      toolPattern: "ocw_delegate_bot",
      mode: "always",
      approverKind: "requester",
      quorum: { version: 1, groups: [{ seats: 1, selectors: [{ kind: "user", userId: reviewerId }] }] },
    },
  });
  expect(policy.status(), "Independent named reviewer policy").toBe(201);
  const { id: policyId, version } = ToolApprovalPolicy.parse(await policy.json());
  const clients: Awaited<ReturnType<typeof openAs>>[] = [];
  const open = async (a: typeof person) => {
    const bundle = await openAs(browser, a, project);
    clients.push(bundle);
    return bundle.page;
  };
  const close = async () => {
    for (const { context } of clients) await context.close();
    await cell.stop();
    const removed = await admin.delete(`${policies}/${policyId}?expectedVersion=${version}`);
    await reviewer.dispose();
    await setupOwner.dispose();
    await admin.dispose();
    expect.soft(removed.status(), "Removing the exact temporary review policy").toBe(204);
  };
  try {
    await cell.start();
    await cell.ackAll();
    const actor = await open(person),
      manager = await open(ADMIN),
      signer = await open(voter);
    const owner = actor.request;
    const source = { actors, dmId: bot.dmId, owner, reviewer, cell };
    return {
      actors,
      run,
      person,
      bot,
      unitName,
      cell,
      actor,
      manager,
      signer,
      admin,
      owner,
      reviewer,
      close,
      propose: async (proposal: DelegationProposal) => {
        const result = await proposeDelegatedChange(source, proposal, "proposed");
        if (!result) throw new Error("Expected an independent change review");
        // A second session for the same member is intentionally insufficient.
        expect((await setupOwner.get(`${approvals}/${result.id}`)).status()).toBe(404);
        return result;
      },
      refused: async (proposal: DelegationProposal) => {
        const before = await decisionCount(requester);
        await proposeDelegatedChange(source, proposal, "refused");
        expect(await decisionCount(requester)).toBe(before);
      },
    };
  } catch (e) {
    await close();
    throw e;
  }
}
type Scenario = Awaited<ReturnType<typeof scenario>>;
type Proposed = Awaited<ReturnType<Scenario["propose"]>>;
async function decisionCount(userId: string) {
  const result = await asSuperuser<{ n: number }>(
    "select count(*)::int as n from app.delegated_actions where requester_id=$1",
    [userId],
  );
  return result.rows[0]?.n;
}
async function ownerSheet(s: Scenario) {
  await openPersonalAgentChat(s.actor, s.bot.id, s.bot.dmId);
  await compactNavigation(s.actor);
  await openAgentSettings(s.actor);
  const form = s.actor.locator(settings);
  await expect(form.getByRole("combobox", { name: "Task", exact: true })).toBeVisible({ timeout: 20_000 });
  return form;
}
async function requestPair(s: Scenario, selection: DelegationSelection, capture = false) {
  const form = await ownerSheet(s),
    name = selection.operation === "create" ? "Organization or unit" : "Team bot";
  const operation = form.getByRole("combobox", { name: "Task", exact: true });
  await expect(operation).toHaveValue("");
  await expect(actions(form, "Request pairing")).toBeDisabled();
  await operation.selectOption(selection.operation);
  const target = form.getByRole("combobox", { name });
  await expect(target).toHaveValue("");
  await target.selectOption(
    selection.operation === "create" ? (selection.unitId ?? "organization") : selection.targetId,
  );
  if (selection.operation === "configure" || selection.unitId) {
    const destination = form.getByRole("status", { name: "Selected destination" });
    const label = await target.locator("option:checked").innerText();
    await expect(destination).toHaveText(label);
    await expect(destination).toBeVisible();
  }
  if (selection.operation === "configure")
    await form.getByRole("checkbox", { name: "Name", exact: true }).check();
  await form.getByRole("checkbox", { name: "Description" }).check();
  const deadline = await s.actor.evaluate(() => {
    const time = new Date(Date.now() + 86400000);
    return new Date(time.getTime() - time.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
  });
  await form.getByLabel("End time").fill(deadline);
  await expect(form).toContainText("Each change still needs your approval.");
  const consequence = form.getByText("Each successful edit ends this pairing. Pair again for the next edit.");
  if (selection.operation === "configure") await expect(consequence).toBeVisible();
  else await expect(consequence).toHaveCount(0);
  if (capture)
    await recordState(s.actor, "mandate", "pair", settings, () =>
      expect(actions(form, "Request pairing")).toBeEnabled(),
    );
  const currentRules = await current(s.admin);
  const alreadyGranted = neededRules(s.actors, selection.operation).every((grant) =>
    currentRules.some((candidate) => sameGrant(candidate, grant)),
  );
  const pending = response(s.actor, mandates);
  await actions(form, "Request pairing").click();
  const sent = await pending;
  expect(sent.status()).toBe(200);
  const pair = DelegationMandate.parse(await sent.json());
  expect(pair).toMatchObject({
    actor: { id: s.bot.id },
    selection,
    requester: { id: s.actors.requester },
    status: "requested",
    permissions: [],
    permissionsReady: alreadyGranted,
  });
  await expect(form).toContainText(alreadyGranted ? "Waiting for confirmation" : "Waiting for permissions");
  await s.actor.keyboard.press("Escape");
  await expect(s.actor.getByTestId("bot-settings-sheet")).toBeHidden();
  return pair.id;
}

async function protectedChange(page: Page, path: string, review: string) {
  const verify = page.getByTestId("private-confirmation");
  await expect(verify).toContainText(review);
  const confirmed = response(page, path);
  await verify.getByLabel("Current password").fill(ADMIN.password);
  await actions(verify, "Confirm").click();
  const answer = await confirmed;
  expect(answer.status(), "A separately confirmed change").toBe(200);
  await expect(verify).toBeHidden();
  return answer;
}
async function openReview(s: Scenario, id: string) {
  const manager = s.manager;
  await manager.goto(`${BASE_URL}/settings/bot-policy`);
  await compactNavigation(manager);
  const item = manager.locator(row(id));
  await expect(item).toContainText(s.person.name);
  await expect(item).toContainText("Cedar");
  await expect(item).toContainText(s.unitName);
  await actions(item, "Review permission").click();
  return item;
}
async function reviewPair(
  s: Scenario,
  id: string,
  operation: DelegationSelection["operation"],
  capture = false,
) {
  const { admin, manager, actors } = s;
  const item = await openReview(s, id);
  const needed = neededRules(actors, operation);
  const inserted: PermissionRule[] = [];
  for (const rule of needed) {
    const before = await current(admin);
    if (before.some((r) => sameGrant(r, rule))) continue;
    const scope = item.getByTestId(`delegation-rule-${rule.subjectKind}-${rule.permission}`);
    await expect(scope).toContainText(rule.permission);
    await expect(scope).toContainText(rule.subjectKind === "agent" ? "Cedar" : s.person.name);
    await expect(scope).toContainText(s.unitName);
    await expect(actions(item, "Confirm pairing")).toHaveCount(0);
    await actions(scope, "Grant permission").click();
    const result = await protectedChange(manager, grants, rule.permission);
    expect(CreatePermissionRuleRequest.parse(result.request().postDataJSON())).toEqual(rule);
    const saved = PermissionRule.parse(await result.json());
    expect(saved).toMatchObject({ ...rule, createdBy: actors.administrator });
    const after = await current(admin);
    expect(after.map((r) => r.id).sort()).toEqual([...before.map((r) => r.id), saved.id].sort());
    inserted.push(saved);
    await expect(actions(item, "Review permission")).toBeEnabled();
    await actions(item, "Review permission").click();
    await expect(actions(scope, "Remove permission")).toBeEnabled();
  }
  const observed = await current(admin);
  expect(needed.every((grant) => observed.some((actual) => sameGrant(actual, grant)))).toBe(true);
  const live = await pairFor(admin, id);
  if (!live?.permissionsReady || live.status !== "requested") throw new Error("Pairing cannot be confirmed");
  await expect(item).toContainText("Waiting for confirmation");
  await actions(item, "Confirm pairing").click();
  const confirm = item.getByRole("button", { name: /^Allow until / });
  await expect(confirm).toBeEnabled();
  if (capture) {
    await actions(item, "Close review").click();
    await recordState(manager, "mandate", "admin", row(id), () =>
      expect(item).toContainText("Waiting for confirmation"),
    );
    await actions(item, "Review permission").click();
    await actions(item, "Confirm pairing").click();
  }
  await confirm.click();
  const paired = await protectedChange(manager, `${mandates}/${id}/confirm`, "Cedar");
  expect(paired.request().postDataJSON()).toEqual({ revision: live.revision, commitment: live.commitment });
  await expect(item).toContainText("Active");
  expect((await current(admin)).map((r) => r.id).sort()).toEqual(observed.map((r) => r.id).sort());
  return inserted;
}
/** Hold the actual Actions response while the already visible All count changes. */
async function holdSignerList(page: Page, expectedId: string) {
  const held: (() => Promise<void>)[] = [];
  await page.route(
    (url) =>
      url.origin === new URL(API_URL).origin &&
      url.pathname === approvals &&
      url.searchParams.get("role") === "decider" &&
      url.searchParams.get("status") === "pending" &&
      url.searchParams.get("kinds") === "tool.call,agent.delegate_change",
    async (route) => {
      const response = await route.fetch({ maxRedirects: 0 });
      expect(response.status()).toBe(200);
      expect(ApprovalList.parse(await response.json()).items.map((r) => r.id)).toEqual([expectedId]);
      held.push(async () => {
        try {
          await route.fulfill({ response });
        } finally {
          await response.dispose();
        }
      });
    },
    { times: 1 },
  );
  await page.getByTestId("approvals-kind-action").click();
  await expect.poll(() => held.length).toBe(1);
  const [deliver] = held;
  if (!deliver) throw new Error("The signed-in action response did not arrive");
  return deliver;
}

async function removeExact(s: Scenario, pairId: string, remove: PermissionRule) {
  const before = await current(s.admin);
  const item = await openReview(s, pairId);
  const scope = item.getByTestId(`delegation-rule-${remove.subjectKind}-${remove.permission}`);
  await scope.locator("summary").click();
  await expect(scope).toContainText(remove.id);
  await actions(scope, "Remove permission").click();
  const pending = response(s.manager, `${grants}/${remove.id}`, "DELETE");
  await actions(item, "Remove allow rule").click();
  expect((await pending).status()).toBe(200);
  verifyRuleRemoval(before, remove, await current(s.admin));
  await expect(item).toContainText("Ended");
}
async function ownerReview(s: Scenario, r: Proposed) {
  await openPersonalAgentChat(s.actor, s.bot.id, s.bot.dmId);
  const card = s.actor.locator(`[data-testid="agent-card-open"][href="/approvals/${r.id}"]`);
  await expect(card).toHaveText("Review change");
  await card.click();
  const view = s.actor.locator(detail);
  await expect(view).toContainText(`Cedar, acting on behalf of ${s.person.name}`);
  await expect(view).toContainText("Once only");
  await compactNavigation(s.actor);
  return view;
}
async function voterReview(s: Scenario, r: Proposed, target: string) {
  const page = s.signer;
  await page.goto(`${BASE_URL}/agent/approvals`);
  await compactNavigation(page);
  const item = page.locator(`[data-testid="approval-item"][data-id="${r.id}"]`);
  await expect(item).toBeVisible({ timeout: 15_000 });
  await expect(item.getByTestId("approval-item-go")).toHaveCount(0);
  await expect(item).not.toContainText(target);
  await expect(item).not.toContainText("Cedar");
  await expect(item).not.toContainText(s.person.name);
  expect((await s.reviewer.get(`/api/v1/conversations/${s.bot.dmId}/messages`)).ok()).toBe(false);
  await item.getByTestId("approval-item-open").click();
  await expect(page.locator(detail)).toContainText(target);
  await expect(page.locator(detail).locator(`a[href*="${s.bot.dmId}"]`)).toHaveCount(0);
}
const decide = (api: APIRequestContext, r: Proposed, outcome: "approved" | "denied" = "approved") =>
  api.post(`${API_URL}${approvals}/${r.id}/decision`, {
    headers: { origin: BASE_URL },
    data: { scope: "once", actionHash: r.hash, outcome },
  });
async function decideOnPage(page: Page, r: Proposed, reject = false) {
  const label = reject ? "Reject" : "Approve this change";
  await actions(page.locator(detail), label).click();
  const confirmation = page.getByRole("dialog");
  await expect(actions(confirmation, label)).toBeVisible();
  await expectTouchTargets(page, confirmation);
  const before = response(page, `${approvals}/${r.id}/decision`);
  await actions(confirmation, label).click();
  const answer = await before;
  expect(answer.status()).toBe(200);
  expect(answer.request().postDataJSON()).toMatchObject({
    scope: "once",
    actionHash: r.hash,
    outcome: reject ? "denied" : "approved",
  });
  await expect(confirmation).toBeHidden();
}
async function effect(s: Scenario, r: Proposed) {
  const record = await asSuperuser<{
    owner: boolean;
    bots: number;
    applied: number;
    notices: number;
    reviewer: string | null;
    created: number;
  }>(
    `
 select (select count(*)::int from app.agents where id=$1::uuid) bots,
 (select count(*)::int from app.stream_events where type='cell.config.changed' and payload->>'agentId'=$1::text) notices,
 (select count(*)::int from app.audit_events where action='agent.created' and resource_id=$1::text) created,
 count(*)::int applied,
 bool_and(agent_id=$2::uuid and metadata->>'requesterId'=$3::text) owner,
 (array_agg(metadata->>'reviewerId' order by occurred_at desc))[1] reviewer
 from app.audit_events where action='delegation.apply' and metadata->>'targetId'=$1::text and result='success'
 `,
    [r.target, s.actors.agent, s.actors.requester],
  );
  return record.rows[0];
}
async function inspect(api: APIRequestContext, r: Proposed) {
  return ApprovalDetail.parse(
    await (await api.get(`${API_URL}${approvals}/${r.id}`, { headers: { origin: BASE_URL } })).json(),
  );
}

test("a lead pairs a personal bot from zero grants, co-signs a single creation and reviews a separate edit", async ({
  browser,
}) => {
  const s = await scenario(browser);
  try {
    const { actor, signer, owner, reviewer, admin, actors } = s;
    const selection = { operation: "create" as const, unitId: actors.unitId };
    const name = `Atlas ${s.run}`;
    const request = { ...selection, name, description: "Sort requests for the harvest team." };
    await s.refused(request);
    const id = await requestPair(s, selection, true);
    requireFreshActors(actors, await current(admin));
    const grants = await reviewPair(s, id, "create", true);
    expect(grants).toHaveLength(5);
    const change = await s.propose(request);
    const view = await ownerReview(s, change);
    await expect(view).toContainText(`Create ${name} in ${s.unitName}`);
    const username = await view
      .getByText("Username", { exact: true })
      .locator("..")
      .locator("dd")
      .innerText();
    expect(username).toMatch(/^@[a-z0-9][a-z0-9_-]+$/);
    await expect(view).toContainText("CapabilitiesNone");
    await expect(view).toContainText("Provisioning");
    await expect(view.getByRole("link", { name: "View bot" })).toHaveCount(0);
    const scroll = view.getByTestId("approval-scroll");
    await expect(scroll).toHaveAccessibleName("Review bot change");
    await expect(scroll).toHaveAttribute("tabindex", "0");
    await scroll.focus();
    await expect(scroll).toBeFocused();
    if (await scroll.evaluate((el) => el.scrollHeight > el.clientHeight)) {
      await actor.keyboard.press("PageDown");
      await expect.poll(() => scroll.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
      await actor.keyboard.press("Home");
      await expect.poll(() => scroll.evaluate((el) => el.scrollTop)).toBe(0);
    }
    await scroll.blur();
    await recordState(actor, "mandate", "create", detail, async () => {
      await expect(actions(view, "Approve this change")).toBeEnabled();
      if ([390, 1440].includes(actor.viewportSize()?.width ?? 0)) {
        await expect(view.getByText("Provisioning", { exact: true })).toBeInViewport({ ratio: 0.95 });
        await expect(view.getByText(username, { exact: true })).toBeInViewport({ ratio: 0.95 });
      }
    });
    const reject = actions(view, "Reject");
    await reject.focus();
    await actor.keyboard.press("Enter");
    await expect(actor.getByRole("dialog")).toBeVisible();
    await actor.keyboard.press("Escape");
    await expect(actor.getByRole("dialog")).toBeHidden();
    await actions(view, "Approve this change").click();
    const cancel = actions(actor.getByRole("dialog"), "Cancel");
    if (test.info().project.name === "mobile") await cancel.tap();
    else await cancel.click();
    await expect(actor.getByRole("dialog")).toBeHidden();
    expect((await inspect(owner, change)).quorum?.requesterConfirmation?.confirmed).toBe(false);
    // The mutation response alone only supplies a summary. Observe the
    // original browser's refreshed detail before checking the stable view.
    const refreshed = response(actor, `${approvals}/${change.id}`, "GET");
    await decideOnPage(actor, change);
    const pending = await refreshed;
    expect(pending.status()).toBe(200);
    const latest = ApprovalDetail.parse(await pending.json());
    expect(latest.id).toBe(change.id);
    expect(latest.status).toBe("pending");
    expect(latest.quorum?.requesterConfirmation).toEqual({ confirmed: true, canConfirm: false });
    expect(latest.viewerCan).not.toContain("decide");
    await expect(view).toContainText("Your approval was recorded. Waiting for 1 reviewer.", {
      timeout: 20_000,
    });
    expect(await effect(s, change)).toMatchObject({ bots: 0, applied: 0, created: 0, notices: 0 });
    await recordState(actor, "mandate", "waiting", detail, () =>
      expect(view).toContainText("Waiting for 1 reviewer."),
    );
    await voterReview(s, change, name);
    await decideOnPage(signer, change);
    expect((await decide(reviewer, change)).status()).toBe(409);
    await actor.goto(`${BASE_URL}/approvals/${change.id}`);
    await compactNavigation(actor);
    await expect(view).toContainText("Applied. You confirmed this change.");
    await expect(view).not.toContainText("Sofia Cole");
    await expect(view.getByRole("link", { name: "View bot" })).toHaveAttribute(
      "href",
      `/bots/${change.target}`,
    );
    await expect(actions(view, "Approve this change")).toHaveCount(0);
    for (const api of [owner, reviewer]) {
      const applied = await inspect(api, change);
      expect(applied).toMatchObject({ status: "applied", actionHash: change.hash, decidedBy: null });
      expect(applied.viewerCan).not.toContain("decide");
    }
    const actualSigner = signer.locator(detail);
    await signer.goto(`${BASE_URL}/approvals/${change.id}`);
    await compactNavigation(signer);
    await expect(actualSigner).toContainText(`Create ${name} in ${s.unitName}`);
    await expect(actions(actualSigner, "Approve this change")).toHaveCount(0);
    await expect(actualSigner.getByRole("link", { name: "View bot" })).toHaveCount(0);
    await recordState(signer, "mandate", "applied", detail, () =>
      expect(actualSigner).toContainText("Applied. You approved this change."),
    );
    expect(await effect(s, change)).toEqual({
      bots: 1,
      created: 1,
      applied: 1,
      notices: 1,
      owner: true,
      reviewer: actors.reviewer,
    });
    const result = await asSuperuser(
      "select name,description,unit_id,created_by,owner_user_id from app.agents where id=$1",
      [change.target],
    );
    expect(result.rows).toEqual([
      {
        name,
        description: request.description,
        unit_id: actors.unitId,
        created_by: actors.requester,
        owner_user_id: actors.requester,
      },
    ]);
    await s.cell.ackAll();
    const edit = { operation: "configure" as const, targetId: change.target };
    const configured = {
      ...edit,
      changes: {
        name: `Harvest Atlas ${s.run}`,
        description: "Sort and summarize incoming harvest requests.",
      },
    };
    await s.refused(configured);
    await s.refused({ ...configured, targetId: actors.agent });
    const nextPair = await requestPair(s, edit);
    const edits = await reviewPair(s, nextPair, "configure");
    expect(edits).toHaveLength(3);
    await s.refused({ ...configured, targetId: actors.agent });
    const draft = await s.propose(configured);
    const compare = await ownerReview(s, draft);
    for (const text of [
      `Username${username}`,
      `Scope${s.unitName}`,
      `Owner${s.person.name}`,
      "Current",
      "Proposed",
      name,
      request.description,
      configured.changes.name,
      configured.changes.description,
      "Applying this edit ends all pairings for this team bot. Other pending edits cannot go ahead.",
    ])
      await expect(compare).toContainText(text);
    await recordState(actor, "mandate", "configure", detail, async () => {
      await expect(compare).toContainText(configured.changes.name);
      if ([390, 1440].includes(actor.viewportSize()?.width ?? 0)) {
        await expect(compare.getByText(s.person.name, { exact: true })).toBeInViewport({ ratio: 0.95 });
        await expect(compare.getByText(configured.changes.description, { exact: true })).toBeInViewport({
          ratio: 0.95,
        });
        await expect(compare.getByText(/Applying this edit ends all pairings/)).toBeInViewport({
          ratio: 0.95,
        });
      }
    });
    const authorized = await inspect(reviewer, draft);
    expect(authorized.view).toMatchObject({
      type: "delegation",
      review: {
        change: {
          operation: "configure",
          username: username.slice(1),
          unitName: s.unitName,
          ownerAssignment: "requester",
        },
      },
    });
    expect(authorized.view).not.toHaveProperty("canViewTarget");
    expect((await decide(reviewer, draft)).status()).toBe(200);
    const again = await actor.context().newPage();
    try {
      // A new tab has to load its workspace before the draft. Check the
      // fresh requester projection after the independent vote, then race.
      const [opened] = await Promise.all([
        response(again, `${approvals}/${draft.id}`, "GET"),
        again.goto(`${BASE_URL}/approvals/${draft.id}`),
      ]);
      expect(opened.status()).toBe(200);
      expect(ApprovalDetail.parse(await opened.json())).toMatchObject({
        id: draft.id,
        actionHash: draft.hash,
        status: "pending",
        viewerCan: ["decide"],
        quorum: {
          required: 1,
          completed: 1,
          requesterConfirmation: { confirmed: false, canConfirm: true },
        },
      });
      const secondReview = again.locator(detail);
      await expect(secondReview).toContainText(configured.changes.description);
      await expect(secondReview).toContainText("Waiting for the member’s approval.");
      await expect(actions(secondReview, "Approve this change")).toBeEnabled();
      const second = again.request.post(`${API_URL}${approvals}/${draft.id}/decision`, {
        headers: { origin: BASE_URL },
        data: { scope: "once", outcome: "approved", actionHash: draft.hash },
      });
      const repeated = await Promise.all([second, decide(owner, draft)]);
      expect(repeated.map((r) => r.status()).sort()).toEqual([200, 409]);
    } finally {
      await again.close();
    }
    const changed = await asSuperuser("select name,description from app.agents where id=$1", [draft.target]);
    expect(changed.rows).toEqual([configured.changes]);
    const proposal = { ...configured, changes: { description: "Prepare a weekly digest." } };
    // An edit provisions the target again. The status transition retires its
    // old mandate. A ready report cannot restore it or confirm a new one.
    await s.cell.ackAll();
    expect((await pairFor(admin, nextPair))?.status).toBe("revoked");
    await s.refused(proposal);
    const replacement = await requestPair(s, edit);
    expect(replacement).not.toBe(nextPair);
    expect(await reviewPair(s, replacement, "configure")).toEqual([]);
    const lose = await s.propose(proposal);
    expect((await decide(owner, lose)).status()).toBe(200);
    const direct = edits.find((r) => r.permission === "bot.configure" && r.subjectKind === "agent");
    if (!direct) throw new Error("Missing independent configuration authority");
    await signer.goto(`${BASE_URL}/approvals/${lose.id}`);
    await compactNavigation(signer);
    await expect(actualSigner).toContainText(proposal.changes.description);
    await expect(actions(actualSigner, "Approve this change")).toBeEnabled();
    const listRow = signer.getByTestId(`approval-row-${lose.id}`);
    const tabCount = signer.getByTestId("approvals-review-count");
    const phoneCount = signer.getByTestId("mobile-topbar-count");
    if (test.info().project.name === "mobile") await expect(phoneCount).toHaveText("1", { timeout: 15_000 });
    else {
      await expect(listRow).toContainText(s.person.name, { timeout: 15_000 });
      await expect(tabCount).toHaveText("1", { timeout: 15_000 });
    }
    const pendingForSigner = async () => {
      const request = await reviewer.get(
        `${approvals}?role=decider&status=pending&kinds=agent.delegate_change`,
      );
      const inbox = await reviewer.get("/api/v1/approvals-inbox");
      expect(request.status()).toBe(200);
      expect(inbox.status()).toBe(200);
      return {
        list: ApprovalList.parse(await request.json()).items.map((item) => item.id),
        aggregate: InboxList.parse(await inbox.json()).items.flatMap((item) =>
          item.type === "approval" ? [item.approval.id] : [],
        ),
      };
    };
    expect(await pendingForSigner()).toEqual({ list: [lose.id], aggregate: [lose.id] });
    const deliver = test.info().project.name === "desktop" ? await holdSignerList(signer, lose.id) : null;
    const list = signer.getByTestId("approvals-inbox");
    const confirmation = signer.getByRole("dialog");
    try {
      await actions(actualSigner, "Approve this change").press("Enter");
      await expect(actions(confirmation, "Approve this change")).toBeEnabled();
      await removeExact(s, replacement, direct);
      await expect(signer.getByTestId("approval-review")).toHaveAttribute("data-state", "not-found", {
        timeout: 15_000,
      });
      // A second live GET must clear the list before the old response is released.
      if (deliver) await expect(list).toContainText("No actions here.", { timeout: 15_000 });
    } finally {
      await deliver?.();
    }
    await expect(signer.getByText(proposal.changes.description)).toHaveCount(0);
    await expect(actions(signer.locator("main"), "Approve this change")).toHaveCount(0);
    expect((await reviewer.get(`${approvals}/${lose.id}`)).status()).toBe(404);
    expect(await pendingForSigner()).toEqual({ list: [], aggregate: [] });
    const ended = s.manager.locator(row(replacement));
    await expect(ended).toContainText("Ended");
    await expect(actions(ended, "Confirm pairing")).toHaveCount(0);
    await expect(actions(ended, "End permission")).toHaveCount(0);
    await screenChecks(s.manager, "ended pairing", { root: row(replacement) });
    const unavailable = signer.getByTestId("approval-review");
    const unavailableTitle = unavailable.getByRole("heading", {
      name: "This approval doesn't exist or you can't open it",
    });
    // The former signer has lost access. Keep the neutral recovery state
    // in the evidence and check the exact ended pairing on the other tab.
    await expect(confirmation).toBeHidden();
    await expect(unavailableTitle).toBeFocused();
    await recordState(signer, "mandate", "revoked", '[data-testid="approval-review"]', async () => {
      await expect(ended).toContainText("Ended");
      await expect(unavailable).toHaveAttribute("data-state", "not-found");
      await expect(unavailableTitle).toBeVisible();
      await expect(unavailable.getByRole("link", { name: "Back to approvals" })).toBeVisible();
      await expect(signer.getByText(proposal.changes.description)).toHaveCount(0);
      await expect(actions(signer, "Approve this change")).toHaveCount(0);
      await expect(listRow).toHaveCount(0);
      await expect(tabCount).toHaveCount(0);
      await expect(phoneCount).toHaveCount(0);
      if (signer.viewportSize()?.width === 1440) await expect(list).toContainText("No actions here.");
    });
    await unavailable.getByRole("link", { name: "Back to approvals" }).click();
    if (deliver) {
      await expect(list).toContainText("No actions here.");
      await signer.getByTestId("approvals-kind-all").click();
    }
    await expect(list).toContainText("Nothing to review");
    await expect(listRow).toHaveCount(0);
    await expect(tabCount).toHaveCount(0);
    await expect(phoneCount).toHaveCount(0);
    expect((await decide(reviewer, lose)).ok()).toBe(false);
    await s.refused(proposal);
    expect(
      (await asSuperuser("select name,description from app.agents where id=$1", [draft.target])).rows,
    ).toEqual([configured.changes]);
    // The approval records what happened. Its link still depends on live bot.read.
    await actor.goto(`${BASE_URL}/approvals/${change.id}`);
    await compactNavigation(actor);
    const currentLink = view.getByRole("link", { name: "View bot" });
    await expect(currentLink).toHaveAttribute("href", `/bots/${change.target}`);
    const afterRemoval = response(actor, `${approvals}/${change.id}`, "GET");
    expect((await admin.delete(`/api/v1/agents/${change.target}`)).status()).toBe(200);
    expect((await afterRemoval).ok()).toBe(true);
    await expect(view).toContainText("Applied. You confirmed this change.");
    await expect(currentLink).toHaveCount(0);
  } finally {
    await s.close();
  }
});

test("organization scope needs explicit narrow rights and a separate administrator, with veto, expiry and deny precedence", async ({
  browser,
}) => {
  const s = await scenario(browser, true);
  try {
    const { owner, admin, reviewer, actors } = s;
    const select = { operation: "create" as const, unitId: null };
    const request = { ...select, name: `Clover ${s.run}` };
    const id = await requestPair(s, select);
    expect((await pairFor(admin, id))?.permissionsReady).toBe(false);
    const exact = await reviewPair(s, id, "create");
    expect(exact).toHaveLength(4);
    const expired = await s.propose({ ...request, name: `Later ${s.run}` });
    const age = await asSuperuser(
      "update app.approval_requests set expires_at=clock_timestamp()-interval '1 second' where id=$1 and status='pending'",
      [expired.id],
    );
    expect(age.rowCount).toBe(1);
    expect((await decide(owner, expired)).ok()).toBe(false);
    expect(await effect(s, expired)).toMatchObject({ bots: 0, applied: 0 });
    const veto = await s.propose({ ...request, name: `Poppy ${s.run}` });
    await ownerReview(s, veto);
    await decideOnPage(s.actor, veto, true);
    expect((await inspect(owner, veto)).status).toBe("denied");
    expect((await decide(reviewer, veto)).ok()).toBe(false);
    expect(await effect(s, veto)).toMatchObject({ bots: 0, applied: 0 });
    const ok = await s.propose(request);
    expect((await decide(owner, ok)).status()).toBe(200);
    expect((await decide(reviewer, ok)).status()).toBe(200);
    expect(await effect(s, ok)).toMatchObject({ bots: 1, created: 1, notices: 1, applied: 1, owner: true });
    expect((await asSuperuser("select unit_id from app.agents where id=$1", [ok.target])).rows).toEqual([
      { unit_id: null },
    ]);
    const deny = await admin.post(grants, {
      data: {
        subjectKind: "agent",
        subjectId: actors.agent,
        permission: "bot.delegate_create",
        effect: "deny",
        scopeUnitId: null,
      },
    });
    expect(deny.status()).toBe(200);
    await s.refused({ ...request, name: `No grant ${s.run}` });
    const blocked = PermissionRule.parse(await deny.json());
    expect((await admin.delete(`${grants}/${blocked.id}`)).status()).toBe(403);
    expect((await current(admin)).some((r) => r.id === blocked.id && r.effect === "deny")).toBe(true);
    await s.refused({ ...request, name: `No revival ${s.run}` });
  } finally {
    await s.close();
  }
});
