import { expect, type Page, type Request, test } from "@playwright/test";
import { PoolAlertList } from "../../packages/contracts/src/account-pool.ts";
import { expectNoSeriousA11y } from "../support/a11y";
import { fakeSetupToken, poolAccount, poolRow, resetPool } from "../support/account-pool";
import { apiAs, BASE_URL, ensureMember, openAs, SAM } from "../support/actors";
import { cellToken } from "../support/cell-token";
import { FakeCellPlugin } from "../support/fake-cell-plugin";
import { startFakeDeviceAuthServer } from "../support/fake-device-auth-server";
import { captureReview, expectNoSidewaysScroll, expectTouchTargets } from "../support/layout";
import { asSuperuser } from "../support/superuser";
import { ADMIN, API_URL } from "./env";

/**
 * Pool account health in the browser (Phase 07.13.1.1.1-08; D-07, D-08, D-11), on a FAKE OpenClaw cell and a fake
 * device-code server: no real account, no real token, no model.
 * - An admin has a Claude token account "Main" (a fake setup-token) and a ChatGPT account "Ops" for bots, signed in
 *   inside the fake cell, which keeps holding it (so the pool never drops it as "not in the cell").
 * - The keep-alive's verdicts are set as plans 05-06 set them (superuser, test database only): Ops needs a new sign-in
 *   because its renewal failed; then Main's token expires in 20 days.
 * - On any page the admin sees one calm line: "ChatGPT account “Ops” needs a new sign-in" with Reconnect, which lands on
 *   Ops's row in Settings › Account pool, scrolled into view and highlighted. With both, "2 pool accounts need
 *   attention"; a dismissed banner stays hidden after a reload.
 * - The rows tell the real health ("Renewal failed", "Expires …" in the warning style, "Renewed …") and Reconnect
 *   on Ops opens "Reconnect “Ops”" without the where-picker (cancelled: no sign-in runs).
 * - Sam, a member, sees no banner and never asks for the alerts.
 * Every screen passes axe in light and dark, never scrolls sideways and has 44 px targets on a phone, with review
 * captures `07131111-*` in both themes at 1440 and 390 (owner rule: visual quality is part of done). Every account is
 * removed again in `finally`.
 */

test.describe.configure({ mode: "serial" });

const MAIN = "Main";
const OPS = "Ops";
/** The fake OAuth device-authorization server's account (Ops approves as it). */
const CHATGPT = { email: "ops@autofylabs.test", planType: "pro" };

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

/** No focus ring or hover left from the last click in a review capture. */
async function blur(page: Page): Promise<void> {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
}

const isAlertsRequest = (r: Request) => new URL(r.url()).pathname === "/api/v1/account-pool/alerts";

test("pool health: admins are alerted on any page, see real health and reconnect the same account", async ({
  page,
  browser,
}, info) => {
  test.setTimeout(180_000);
  const mobile = info.project.name === "mobile";
  const tag = mobile ? "390" : "1440";
  const token = cellToken();
  test.skip(!token, "OCW_CELL_TOKEN is not configured");
  const adminApi = await apiAs(ADMIN);
  const cell = (await (await adminApi.get("/api/v1/agent-cell")).json()) as { connected: boolean };
  test.skip(cell.connected, "another OpenClaw cell is connected; the fake one must own the sign-ins");
  await ensureMember(adminApi, SAM, "developer");

  const deviceAuth = await startFakeDeviceAuthServer(CHATGPT);
  const plugin = new FakeCellPlugin({
    apiUrl: API_URL,
    token,
    autoAck: true,
    deviceAuth: { serverUrl: deviceAuth.url, pollMs: 150, profiles: true },
  });
  let sam: Awaited<ReturnType<typeof openAs>> | null = null;

  try {
    // Re-runnable: no sign-in, connection or pool account left by a previous run.
    await adminApi.delete("/api/v1/model-providers/openai-codex/auth");
    await adminApi.delete("/api/v1/model-providers/openai-codex");
    await resetPool(adminApi);
    await plugin.start();

    // ---- the pool: a Claude token "Main" and a ChatGPT account "Ops" signed in for bots inside the fake cell
    const added = await adminApi.post("/api/v1/account-pool/claude/accounts", {
      data: { label: MAIN, token: fakeSetupToken(41) },
    });
    expect(added.ok(), await added.text()).toBe(true);
    const started = await adminApi.post("/api/v1/model-providers/openai-codex/auth", {
      data: { poolAccount: { label: OPS } },
    });
    expect(started.ok(), await started.text()).toBe(true);
    const flowId = ((await started.json()) as { flowId: string }).flowId;
    const pending = () =>
      plugin.authReports.find(
        (r) => r.body.flowId === flowId && r.body.state === "pending" && r.status === 200,
      );
    await plugin.waitUntil(() => pending() !== undefined, 15_000);
    expect(deviceAuth.approve(String(pending()?.body.userCode))).toBe(true);
    await plugin.waitUntil(
      () => plugin.authReports.some((r) => r.body.flowId === flowId && r.body.state === "connected"),
      15_000,
    );
    await expect.poll(poolLabels, { timeout: 15_000 }).toEqual([MAIN, OPS]);
    const ops = await poolAccount(adminApi, "chatgpt", OPS);
    const main = await poolAccount(adminApi, "claude", MAIN);

    // ---- Ops's renewal failed for good: it needs a new sign-in (as the keep-alive records it, plans 05-06)
    await asSuperuser(
      `update app.account_pool_accounts
          set credential_state = 'needs_sign_in', needs_sign_in_reason = 'refresh_failed', updated_at = now()
        where id = $1`,
      [ops.id],
    );
    expect(await alertsOf()).toEqual([[OPS, "needs_sign_in"]]);

    // ---- on any page, one calm line names it, with Reconnect to its row
    await signInAdmin(page);
    const banner = page.getByTestId("pool-alert-banner");
    await expect(banner).toHaveText(/ChatGPT account “Ops” needs a new sign-in/, { timeout: 15_000 });
    await expect(banner).toHaveAttribute("role", "status");
    const reconnectLink = banner.getByTestId("pool-alert-reconnect");
    await expect(reconnectLink).toHaveAttribute("href", `/settings/account-pool#pool-account-${ops.id}`);
    await axeBothThemes(page, '[data-testid="pool-alert-banner"]');
    await expectNoSidewaysScroll(page, "the pool alert banner");
    if (mobile) await expectTouchTargets(page, '[data-testid="pool-alert-banner"]');
    // The banner takes its own row: the page below it starts under it, nothing is covered.
    const bannerBox = await banner.boundingBox();
    const mainBox = await page.locator("main").boundingBox();
    expect(bannerBox && mainBox && mainBox.y >= bannerBox.y + bannerBox.height - 1).toBe(true);
    await blur(page);
    await captureReview(page, `07131111-banner-${tag}`);

    await reconnectLink.click();
    await expect(page).toHaveURL(new RegExp(`/settings/account-pool#pool-account-${ops.id}$`));
    const opsRow = page.locator(`#pool-account-${ops.id}`);
    await expect(opsRow).toHaveAttribute("data-highlight", "", { timeout: 15_000 });
    await expect(opsRow).toBeInViewport();
    await expect(opsRow).toContainText("Renewal failed");
    // The sign-in just now is its last renewal (ADR-0048: a new sign-in sets the refresh time).
    await expect(opsRow).toContainText(/Renewed /);
    await expect(opsRow.getByTestId("pool-account-status")).toHaveText("Needs sign-in");

    // ---- Main's token now expires in 20 days: the banner counts both, the row warns
    await asSuperuser(
      `update app.account_pool_accounts set credential_expires_at = now() + interval '20 days' where id = $1`,
      [main.id],
    );
    expect(await alertsOf()).toEqual([
      [OPS, "needs_sign_in"],
      [MAIN, "expires_soon"],
    ]);
    await page.reload();
    await expect(page.getByTestId("account-pool-settings")).toBeVisible({ timeout: 15_000 });
    await expect(banner).toHaveText(/2 pool accounts need attention/);
    const mainRow = poolRow(page, "claude", MAIN);
    await expect(mainRow.getByTestId("pool-account-expiry")).toHaveText(
      /^Expires \d{1,2} [A-Z][a-z]{2} \d{4}$/,
    );
    await expect(mainRow.getByTestId("pool-account-expiry")).toHaveAttribute("data-warning", "true");
    await expect(mainRow.getByRole("button", { name: `Reconnect ${MAIN}` })).toBeVisible();
    const opsReconnect = poolRow(page, "chatgpt", OPS).getByRole("button", { name: `Reconnect ${OPS}` });
    await expect(opsReconnect).toHaveText("Reconnect");
    // Nothing existing went away: the switch, rename and remove are still there.
    await expect(page.getByRole("switch", { name: `Use ${OPS}` })).toBeVisible();
    for (const name of [`Rename ${OPS}`, `Remove ${OPS}`, `Replace the token of ${MAIN}`]) {
      await expect(page.getByRole("button", { name })).toBeVisible();
    }
    await axeBothThemes(page, '[data-testid="account-pool-settings"]');
    await expectNoSidewaysScroll(page, "Settings › Account pool with health");
    if (mobile) {
      await expectTouchTargets(page, '[data-testid="pool-section-claude"]');
      await expectTouchTargets(page, '[data-testid="pool-section-chatgpt"]');
    }
    await poolRow(page, "chatgpt", OPS).evaluate((el) => el.scrollIntoView({ block: "center" }));
    await blur(page);
    await captureReview(page, `07131111-rows-${tag}`);

    // ---- Reconnect on Ops: the same account, in the bots runtime, no where-picker (cancelled: no sign-in runs)
    await opsReconnect.click();
    const dialog = page.getByTestId("add-chatgpt-account-dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("heading", { name: `Reconnect “${OPS}”` })).toBeVisible();
    await expect(dialog.getByTestId("chatgpt-reconnect-target")).toContainText("Bots runtime");
    await expect(dialog.getByTestId("chatgpt-where-bots")).toHaveCount(0);
    await expect(dialog.getByTestId("chatgpt-account-label")).toHaveCount(0);
    await expect(dialog.getByTestId("chatgpt-account-start")).toBeEnabled();
    await axeBothThemes(page, '[data-testid="add-chatgpt-account-dialog"]');
    await expectNoSidewaysScroll(page, "Reconnect Ops");
    if (mobile) await expectTouchTargets(page, '[data-testid="add-chatgpt-account-dialog"]');
    await blur(page);
    await captureReview(page, `07131111-reconnect-${tag}`);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toBeHidden();

    // ---- a dismissed banner stays hidden for those alerts, also after a reload
    await page.goto("/chat");
    await expect(banner).toBeVisible({ timeout: 15_000 });
    await banner.getByRole("button", { name: "Dismiss" }).click();
    await expect(banner).toBeHidden();
    const reread = page.waitForResponse((r) => isAlertsRequest(r.request()) && r.ok());
    await page.reload();
    await reread;
    await expect(page.getByTestId("app-shell")).toBeVisible();
    await expect(banner).toHaveCount(0);

    // ---- Sam, a member, sees no banner and never asks for the alerts (T-07.13.1.1.1-08-01)
    sam = await openAs(browser, SAM, info.project.name);
    const s = sam.page;
    const asked: string[] = [];
    s.on("request", (r) => {
      if (isAlertsRequest(r)) asked.push(r.url());
    });
    for (const path of ["/chat", "/settings/account-pool"]) {
      const permissions = s.waitForResponse((r) => new URL(r.url()).pathname === "/api/v1/me/permissions");
      await s.goto(`${BASE_URL}${path}`);
      await permissions;
      await expect(s.getByTestId("app-shell")).toBeVisible();
      await s.waitForTimeout(500);
      await expect(s.getByTestId("pool-alert-banner")).toHaveCount(0);
    }
    expect(asked).toEqual([]);
  } finally {
    await sam?.context.close().catch(() => undefined);
    await resetPool(adminApi).catch(() => undefined);
    await adminApi.delete("/api/v1/model-providers/openai-codex/auth").catch(() => undefined);
    await adminApi.delete("/api/v1/model-providers/openai-codex").catch(() => undefined);
    await plugin.stop().catch(() => undefined);
    await deviceAuth.close().catch(() => undefined);
    await adminApi.dispose();
  }

  /** Both pools' labels, Claude first. */
  async function poolLabels(): Promise<string[]> {
    const view = (await (await adminApi.get("/api/v1/account-pool")).json()) as {
      claude: { accounts: { label: string }[] };
      chatgpt: { accounts: { label: string }[] };
    };
    return [...view.claude.accounts, ...view.chatgpt.accounts].map((a) => a.label);
  }

  /** What the admins' alert list says, as [label, reason] pairs in its order. */
  async function alertsOf(): Promise<[string, string][]> {
    const res = await adminApi.get("/api/v1/account-pool/alerts");
    expect(res.ok(), `GET /account-pool/alerts: ${res.status()}`).toBe(true);
    return PoolAlertList.parse(await res.json()).alerts.map((a) => [a.label, a.reason]);
  }
});
