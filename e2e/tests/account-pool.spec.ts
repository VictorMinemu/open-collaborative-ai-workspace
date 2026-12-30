import { type APIRequestContext, expect, type Page, test } from "@playwright/test";
import { poolProfileId } from "../../packages/contracts/src/agent-channel.ts";
import { expectNoSeriousA11y } from "../support/a11y";
import {
  addClaudeAccountInUi,
  fakeSetupToken,
  poolAccount,
  poolAs,
  poolRow,
  resetPool,
} from "../support/account-pool";
import { apiAs, ensureMember, openAs, SAM } from "../support/actors";
import { cellToken } from "../support/cell-token";
import { FakeCellPlugin } from "../support/fake-cell-plugin";
import { startFakeDeviceAuthServer } from "../support/fake-device-auth-server";
import { captureReview, expectNoSidewaysScroll, expectTouchTargets } from "../support/layout";
import {
  closeSurface,
  openNewSession,
  openSurface,
  pickAgentModel,
  pickFolder,
  pickMode,
  startSession,
  typeFirstPrompt,
} from "../support/new-session";
import { inDetails } from "../support/session-controls";
import { type FakeDeviceHandle, startFakeDevice } from "../support/work-zone-device";
import { authorizeProjectLaunch, shareDevice } from "../support/work-zone-projects";
import { ADMIN, API_URL } from "./env";

/**
 * Subscription account pool in the browser (Phase 07.18-16; D-02 … D-05, D-07, D-08, D-10 … D-12, D-15), on the REAL
 * daemon in fake-runtime mode and a FAKE OpenClaw cell: no model, no real account, fake setup-tokens and a fake
 * device-code server only.
 * - Claude: an admin adds two accounts in Settings › Account pool ("limited-a", then "b"). Sam, a member, opens the
 *   New session dialog for a device he may use: with a ready pool it says nothing about accounts and asks him nothing
 *   (D-15; 07.22 D-11: the account line shows only on a problem). The device runs with
 *   `OCW_RUNTIME_FAKE_LIMIT_PREFIX=limited-`, so the first turn on limited-a hits a five-hour limit (as a Claude
 *   subscription does); the platform cools it and re-runs the same turn on b: the timeline says "Switched to account b:
 *   limited-a reached its limit until <time>", the answer comes from b, the session's details read "Account b", and Settings
 *   shows limited-a cooling. With b turned off and no fallback to the device's login, nothing is free: the dialog
 *   moves to Codex and Claude Code's group in the Model surface says "No pool account is ready".
 * - ChatGPT for bots: the organization's existing ChatGPT sign-in (Settings › Models) is the pool's first account
 *   (adopted, E14), also after the cell restarts and lists the profiles it holds; the admin adds "bots-2" for bots with
 *   the device code; removing it signs out only its profile in the cell, and the adopted one stays (E15).
 * Every screen (Settings with accounts, both add dialogs, the New session dialog, the session after the switch) passes
 * axe in light and dark, never scrolls sideways and has 44 px targets on a phone, with review captures `0718-*` in both
 * themes at 1440 and 390 (owner rule: visual quality is part of done).
 * Every account is removed again in `finally`, so later specs on the stack run on the device's own login.
 */

test.describe.configure({ mode: "serial" });

/** The fake runtime limits every account whose label starts with this (apps/local-runtime/src/fake/fake-runtime.ts). */
const LIMIT_PREFIX = "limited-";
const LIMITED = `${LIMIT_PREFIX}a`;
const NEXT = "b";

async function signInAdmin(page: Page): Promise<void> {
  await page.goto("/login");
  await page.getByLabel("Email").fill(ADMIN.email);
  await page.getByLabel("Password", { exact: true }).fill(ADMIN.password);
  await page
    .getByTestId("login-form")
    .getByRole("button", { name: /sign in|log in/i })
    .click();
  await expect(page).toHaveURL(/\/agent/, { timeout: 15_000 });
}

/** axe on `selector` in light and dark (serious and critical findings fail). */
async function axeBothThemes(page: Page, selector: string): Promise<void> {
  await expectNoSeriousA11y(page, selector);
  await page.emulateMedia({ colorScheme: "dark" });
  await expectNoSeriousA11y(page, selector);
  await page.emulateMedia({ colorScheme: "light" });
}

/**
 * Every `GET /account-pool/preview` answer the page receives, with its device: proof that the New session dialog had
 * the API's answer before the spec asserts what it shows (or doesn't) for it.
 */
function previewsSeen(page: Page): Array<{ deviceId: string | null; preview: unknown }> {
  const seen: Array<{ deviceId: string | null; preview: unknown }> = [];
  page.on("response", (res) => {
    const url = new URL(res.url());
    if (url.pathname !== "/api/v1/account-pool/preview" || !res.ok()) return;
    void res
      .json()
      .then((preview: unknown) => seen.push({ deviceId: url.searchParams.get("deviceId"), preview }))
      .catch(() => undefined);
  });
  return seen;
}

/** D-06: whether a session with no usable pool account falls back to the device's own login (the default). */
async function setFallback(api: APIRequestContext, on: boolean): Promise<void> {
  const res = await api.put("/api/v1/account-pool/claude/policy", { data: { fallbackToDeviceLogin: on } });
  expect(res.ok(), `fallback ${on}: ${res.status()} ${await res.text()}`).toBe(true);
}

/** No focus ring or hover left from the last click in a review capture. */
async function blur(page: Page): Promise<void> {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
}

async function openPoolSettings(page: Page): Promise<void> {
  await page.goto("/settings/account-pool");
  await expect(page.getByTestId("account-pool-settings")).toBeVisible({ timeout: 15_000 });
}

test("Claude pool: a member's session moves to the next account when the first one reaches its limit", async ({
  page,
  browser,
}, info) => {
  test.setTimeout(300_000);
  const mobile = info.project.name === "mobile";
  const tag = mobile ? "390" : "1440";
  const adminApi: APIRequestContext = await apiAs(ADMIN);
  const samId = await ensureMember(adminApi, SAM, "developer");
  let device: FakeDeviceHandle | null = null;
  let sam: Awaited<ReturnType<typeof openAs>> | null = null;
  let fallbackChanged = false;
  const tokens = [fakeSetupToken(1), fakeSetupToken(2)];

  try {
    await resetPool(adminApi);
    // Re-runnable: the default (fall back to the device's login), whatever a stopped run left.
    await setFallback(adminApi, true);
    device = await startFakeDevice(adminApi, {
      name: `E2E Pool ${tag}`,
      projectName: `pool-${tag}`,
      // 07.18.1 D-02: this journey is the 07.18 path (setup-token in the frame, the device reports the limit), so the
      // fake plays a daemon without the model proxy; the proxied path is covered by the API's model-proxy suites.
      env: { OCW_RUNTIME_FAKE_LIMIT_PREFIX: LIMIT_PREFIX, OCW_RUNTIME_FAKE_NO_PROXY: "1" },
    });
    // Sam may use the admin's device (ADR-0012 grant); he gets no pool rights: only admins write the pool (PD-19).
    await shareDevice(adminApi, device.deviceId, samId);
    await authorizeProjectLaunch(adminApi, device, "claude-code", "plan");

    // ---- the admin adds two Claude accounts with their setup-tokens (D-02, D-10)
    await signInAdmin(page);
    await openPoolSettings(page);
    await expect(page.getByTestId("pool-empty-claude")).toBeVisible();
    await addClaudeAccountInUi(page, LIMITED, tokens[0] as string, async () => {
      // The Add Claude dialog, filled in: the token is masked (password field) in every capture.
      await axeBothThemes(page, '[data-testid="add-claude-account-dialog"]');
      await expectNoSidewaysScroll(page, "Add Claude account");
      if (mobile) await expectTouchTargets(page, '[data-testid="add-claude-account-dialog"]');
      await blur(page);
      await captureReview(page, `0718-add-claude-${tag}`);
    });
    await addClaudeAccountInUi(page, NEXT, tokens[1] as string);
    for (const label of [LIMITED, NEXT]) {
      await expect(poolRow(page, "claude", label).getByTestId("pool-account-status")).toHaveText("Ready");
      await expect(poolRow(page, "claude", label)).toContainText("Sealed on the server");
    }
    // Settings › Account pool with two ready accounts: row actions, switches and selects are 44 px on a phone.
    await axeBothThemes(page, '[data-testid="account-pool-settings"]');
    await expectNoSidewaysScroll(page, "Settings › Account pool");
    if (mobile) await expectTouchTargets(page, '[data-testid="pool-section-claude"]');
    await blur(page);
    await captureReview(page, `0718-pool-${tag}`);
    const view = await poolAs(adminApi);
    // The order is the order they were added in: failover takes limited-a first (D-04).
    expect(view.claude.accounts.map((a) => a.label)).toEqual([LIMITED, NEXT]);
    expect(view.claude.policy.strategy).toBe("failover");
    // Sealed on the server, never sent back (D-13): no response and no page carries a token.
    const viewText = JSON.stringify(view);
    for (const t of tokens) {
      expect(viewText).not.toContain(t);
      expect(await page.content()).not.toContain(t);
    }

    // ---- Sam starts a session: a ready pool needs nothing from him, so the dialog says nothing about accounts
    // (D-11, D-15; 07.22 D-11: the account line shows only on a problem)
    sam = await openAs(browser, SAM, info.project.name);
    const s = sam.page;
    const previews = previewsSeen(s);
    const dialog = await openNewSession(s);
    await pickFolder(s, device.projectName);
    await pickAgentModel(s, "claude-code");
    // The dialog has the API's answer for this device (the pool, two accounts ready) and shows no line for it.
    await expect
      .poll(() => previews.find((p) => p.deviceId === device?.deviceId)?.preview, { timeout: 15_000 })
      .toMatchObject({ "claude-code": { source: "pool", strategy: "failover", ready: 2 } });
    await expect(dialog.getByTestId("new-session-account")).toHaveCount(0);
    await expect(dialog).not.toContainText("Account:");
    await axeBothThemes(s, '[data-testid="new-session-dialog"]');
    await expectNoSidewaysScroll(s, "New session dialog");
    if (mobile) await expectTouchTargets(s, '[data-testid="new-session-dialog"]');
    await blur(s);
    await captureReview(s, `0718-new-session-${tag}`);
    // Plan only: the fake answers without asking to write a file, so the turn runs straight through.
    await pickMode(s, "Plan only");
    await typeFirstPrompt(s, "Summarise the README for a new teammate");
    await startSession(s);

    // ---- limited-a reaches its limit on the first turn; the same turn finishes on b (D-07, D-08)
    const switchLine = s.getByTestId("account-switch-line");
    await expect(switchLine).toBeVisible({ timeout: 45_000 });
    await expect(switchLine).toContainText(`Switched to account ${NEXT}: ${LIMITED} reached its limit until`);
    // … and a time: the reset the runtime reported, in Sam's own clock.
    await expect(switchLine).toHaveText(/reached its limit until .*\d/);
    await expect(s.getByTestId("assistant-message").last()).toContainText(`(account: ${NEXT})`, {
      timeout: 30_000,
    });
    await expect(s.getByTestId("assistant-message").filter({ hasText: `(account: ${LIMITED})` })).toHaveCount(
      0,
    );
    // The account is with the rest of the session's details, behind ⋯.
    await inDetails(s, () =>
      expect(s.getByTestId("session-account")).toHaveAttribute(
        "title",
        new RegExp(`^Pool account ${NEXT} `, "u"),
      ),
    );
    // The session after the switch: the header chip and the switch line, readable in both themes.
    await axeBothThemes(s, '[data-testid="session-header"]');
    await axeBothThemes(s, '[data-testid="event-stream"]');
    await expectNoSidewaysScroll(s, "session after the switch");
    await switchLine.scrollIntoViewIfNeeded();
    await blur(s);
    await captureReview(s, `0718-session-switch-${tag}`);

    // ---- back in Settings, limited-a cools down until its reset (D-08, D-10)
    await openPoolSettings(page);
    await expect(poolRow(page, "claude", LIMITED).getByTestId("pool-account-status")).toContainText(
      "Cooling until",
      { timeout: 15_000 },
    );
    await expect(poolRow(page, "claude", NEXT).getByTestId("pool-account-status")).toHaveText("Ready");
    await axeBothThemes(page, '[data-testid="account-pool-settings"]');
    await expectNoSidewaysScroll(page, "Settings › Account pool, an account cooling");
    if (mobile) await expectTouchTargets(page, '[data-testid="pool-section-claude"]');
    await blur(page);
    await captureReview(page, `0718-pool-cooling-${tag}`);
    const limited = await poolAccount(adminApi, "claude", LIMITED);
    expect(limited.status).toBe("cooling");
    expect(limited.limitReason).toBe("five_hour");
    expect(Date.parse(limited.cooldownUntil ?? "")).toBeGreaterThan(Date.now());
    expect((await poolAccount(adminApi, "claude", NEXT)).status).toBe("ready");

    // ---- nothing free: b turned off, limited-a cooling, no fallback to the device's login → the dialog moves to the
    // agent that can start, and Claude Code says why it can't in the Model surface, with no model to pick. The line with
    // the reset time (UI-SPEC § 1.6) is only for a device where no agent can start (account-problem-line's unit tests).
    await setFallback(adminApi, false);
    fallbackChanged = true;
    const off = await adminApi.patch(
      `/api/v1/account-pool/accounts/${(await poolAccount(adminApi, "claude", NEXT)).id}`,
      {
        data: { enabled: false },
      },
    );
    expect(off.ok(), `turn ${NEXT} off: ${off.status()} ${await off.text()}`).toBe(true);
    previews.length = 0;
    const again = await openNewSession(s);
    await pickFolder(s, device.projectName);
    await expect
      .poll(() => previews.find((p) => p.deviceId === device?.deviceId)?.preview, { timeout: 15_000 })
      .toMatchObject({ "claude-code": { source: "none" } });
    await expect(again.getByTestId("chip-model")).toHaveAccessibleName(/, Codex$/);
    await expect(again.getByTestId("new-session-account")).toHaveCount(0);
    const claude = (await openSurface(s, "model")).getByRole("group", { name: "Claude Code", exact: true });
    await expect(claude.getByTestId("model-agent-note")).toHaveText("No pool account is ready");
    await expect(claude.getByTestId("model-option")).toHaveCount(0);
    await captureReview(s, `0722-new-session-account-problem-${tag}`);
    await closeSurface(s, "model");
    await axeBothThemes(s, '[data-testid="new-session-dialog"]');
    await expectNoSidewaysScroll(s, "New session dialog, no account free");
    if (mobile) await expectTouchTargets(s, '[data-testid="new-session-dialog"]');
  } finally {
    if (fallbackChanged) await setFallback(adminApi, true).catch(() => undefined);
    await sam?.context.close().catch(() => undefined);
    await resetPool(adminApi).catch(() => undefined);
    await device?.stop().catch(() => undefined);
    await adminApi.dispose();
  }
});

/** The fake OAuth device-authorization server's account (the existing sign-in and "bots-2" both approve as it). */
const CHATGPT = { email: "ops@autofylabs.test", planType: "pro" };
/** The profile OpenClaw stores a sign-in under when none is asked for (apps/openclaw-channel/src/openclaw-auth.ts). */
const EXISTING_PROFILE = `openai:${CHATGPT.email}`;
const BOTS_2 = "bots-2";

test("ChatGPT for bots: the existing sign-in is the pool's first account; one added and removed in the cell", async ({
  page,
}, info) => {
  test.setTimeout(180_000);
  const mobile = info.project.name === "mobile";
  const tag = mobile ? "390" : "1440";
  const token = cellToken();
  test.skip(!token, "OCW_CELL_TOKEN is not configured");
  const adminApi = await apiAs(ADMIN);
  const cell = (await (await adminApi.get("/api/v1/agent-cell")).json()) as { connected: boolean };
  test.skip(cell.connected, "another OpenClaw cell is connected; the fake one must own the sign-ins");

  const deviceAuth = await startFakeDeviceAuthServer(CHATGPT);
  // A 07.18 cell: one profile per sign-in, profile ids on `connected`, the profile list in credential state reports.
  const newCell = () =>
    new FakeCellPlugin({
      apiUrl: API_URL,
      token,
      autoAck: true,
      deviceAuth: { serverUrl: deviceAuth.url, pollMs: 150, profiles: true },
    });
  let plugin = newCell();
  /** The device code the fake cell reported for `flowId`, once it did. */
  const codeOf = async (flowId: string) => {
    const pending = () =>
      plugin.authReports.find(
        (r) => r.body.flowId === flowId && r.body.state === "pending" && r.status === 200,
      );
    await plugin.waitUntil(() => pending() !== undefined, 15_000);
    return String(pending()?.body.userCode);
  };

  try {
    // Re-runnable: no sign-in, connection or pool account left by a previous run.
    await adminApi.delete("/api/v1/model-providers/openai-codex/auth");
    await adminApi.delete("/api/v1/model-providers/openai-codex");
    await resetPool(adminApi);
    await plugin.start();

    // ---- the organization's ChatGPT sign-in from Settings › Models joins the pool as its first account (D-03, E14)
    const started = await adminApi.post("/api/v1/model-providers/openai-codex/auth", { data: {} });
    expect(started.ok(), await started.text()).toBe(true);
    const flowId = ((await started.json()) as { flowId: string }).flowId;
    expect(deviceAuth.approve(await codeOf(flowId))).toBe(true);
    await plugin.waitUntil(
      () => plugin.authReports.some((r) => r.body.flowId === flowId && r.body.state === "connected"),
      15_000,
    );
    await expect
      .poll(async () => (await poolAs(adminApi)).chatgpt.accounts.map((a) => [a.label, a.kind, a.origin]), {
        timeout: 15_000,
      })
      .toEqual([[CHATGPT.email, "cell_profile", "adopted"]]);

    // The cell restarts with the same auth store and lists what it holds: still that one account, no duplicate.
    await plugin.stop();
    plugin = newCell();
    plugin.holdProfile("openai-codex", EXISTING_PROFILE, CHATGPT);
    await plugin.start();
    expect(
      plugin.authReports.find((r) => r.body.flowId === null && Array.isArray(r.body.profiles)),
      "the profile list reported at start",
    ).toMatchObject({ status: 200, body: { profiles: [{ profileId: EXISTING_PROFILE, usable: true }] } });
    const adopted = (await poolAs(adminApi)).chatgpt.accounts;
    expect(adopted.map((a) => a.label)).toEqual([CHATGPT.email]);

    // ---- Settings › Account pool lists it under ChatGPT, in the bots runtime
    await signInAdmin(page);
    await openPoolSettings(page);
    const existingRow = poolRow(page, "chatgpt", CHATGPT.email);
    await expect(existingRow).toContainText("Bots runtime");
    await expect(existingRow.getByTestId("pool-account-status")).toHaveText("Ready");

    // ---- the admin adds "bots-2" for bots: the device code, then Connected (D-02, D-10)
    await page.getByTestId("pool-add-chatgpt").click();
    const dialog = page.getByTestId("add-chatgpt-account-dialog");
    await expect(dialog).toBeVisible();
    await dialog.getByTestId("chatgpt-where-bots").click();
    await dialog.getByTestId("chatgpt-account-label").fill(BOTS_2);
    await axeBothThemes(page, '[data-testid="add-chatgpt-account-dialog"]');
    await expectNoSidewaysScroll(page, "Add ChatGPT account");
    if (mobile) await expectTouchTargets(page, '[data-testid="add-chatgpt-account-dialog"]');
    await blur(page);
    await captureReview(page, `0718-add-chatgpt-form-${tag}`);
    await dialog.getByTestId("chatgpt-account-start").click();
    await expect(dialog.getByTestId("chatgpt-sign-in-pending")).toBeVisible({ timeout: 15_000 });
    const shownCode = (await dialog.getByTestId("chatgpt-user-code").textContent())?.trim() ?? "";
    expect(shownCode).toMatch(/^[0-9A-F]{4}-[0-9A-F]{6}$/);
    await expect(dialog.getByTestId("chatgpt-verification-url")).toHaveAttribute(
      "href",
      `${deviceAuth.url}/codex/device`,
    );
    // The code view: the link, the code and its Copy buttons, Cancel.
    await axeBothThemes(page, '[data-testid="add-chatgpt-account-dialog"]');
    await expectNoSidewaysScroll(page, "Add ChatGPT account, the code");
    if (mobile) await expectTouchTargets(page, '[data-testid="add-chatgpt-account-dialog"]');
    await blur(page);
    await captureReview(page, `0718-add-chatgpt-${tag}`);
    expect(deviceAuth.approve(shownCode)).toBe(true);
    await expect(dialog.getByTestId("chatgpt-sign-in-connected")).toBeVisible({ timeout: 15_000 });
    await expect(dialog).toBeHidden({ timeout: 10_000 });

    const bots2 = await poolAccount(adminApi, "chatgpt", BOTS_2);
    expect([bots2.kind, bots2.origin]).toEqual(["cell_profile", "admin"]);
    // The cell signed it in under the profile the API asked for (PD-12).
    expect(plugin.profiles("openai-codex").map((p) => p.profileId)).toEqual([
      EXISTING_PROFILE,
      poolProfileId(bots2.id),
    ]);
    const chatgptRows = page.getByTestId("pool-section-chatgpt").getByTestId("pool-account");
    await expect(chatgptRows).toHaveCount(2);
    await expect(chatgptRows.filter({ hasText: "Bots runtime" })).toHaveCount(2);
    await expect(poolRow(page, "chatgpt", BOTS_2).getByTestId("pool-account-status")).toHaveText("Ready");
    await axeBothThemes(page, '[data-testid="account-pool-settings"]');
    await expectNoSidewaysScroll(page, "Settings › Account pool, ChatGPT for bots");
    if (mobile) await expectTouchTargets(page, '[data-testid="pool-section-chatgpt"]');
    await page.getByTestId("pool-section-chatgpt").scrollIntoViewIfNeeded();
    await blur(page);
    await captureReview(page, `0718-pool-chatgpt-${tag}`);

    // ---- removing bots-2 signs out only its profile in the cell; the adopted account stays (PD-25, E15)
    const revokesBefore = plugin.revokes.length;
    await poolRow(page, "chatgpt", BOTS_2)
      .getByRole("button", { name: `Remove ${BOTS_2}` })
      .click();
    const confirm = page.getByRole("dialog").filter({ hasText: `Remove ${BOTS_2}?` });
    await expect(confirm).toBeVisible();
    await confirm.getByRole("button", { name: "Remove", exact: true }).click();
    await expect(confirm).toBeHidden({ timeout: 10_000 });
    await plugin.waitUntil(() => plugin.revokes.length > revokesBefore, 15_000);
    expect(plugin.revokes.slice(revokesBefore)).toEqual([
      { provider: "openai-codex", profileIds: [poolProfileId(bots2.id)] },
    ]);
    expect(plugin.profiles("openai-codex").map((p) => p.profileId)).toEqual([EXISTING_PROFILE]);
    await expect(chatgptRows).toHaveCount(1);
    await expect(poolRow(page, "chatgpt", CHATGPT.email)).toBeVisible();
    expect((await poolAs(adminApi)).chatgpt.accounts.map((a) => [a.label, a.origin])).toEqual([
      [CHATGPT.email, "adopted"],
    ]);
  } finally {
    await resetPool(adminApi).catch(() => undefined);
    await adminApi.delete("/api/v1/model-providers/openai-codex/auth").catch(() => undefined);
    await adminApi.delete("/api/v1/model-providers/openai-codex").catch(() => undefined);
    await plugin.stop().catch(() => undefined);
    await deviceAuth.close().catch(() => undefined);
    await adminApi.dispose();
  }
});
