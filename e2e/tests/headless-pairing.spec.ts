import { randomUUID } from "node:crypto";
import {
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  expect,
  type Page,
} from "@playwright/test";
import { expectNoSeriousA11y } from "../support/a11y";
import { apiAs, BASE_URL, ensureMember, openAs, SAM } from "../support/actors";
import { test } from "../support/keys-test";
import { expectNoSidewaysScroll, expectTouchTargets, unnamedControls } from "../support/layout";
import { openNewSession } from "../support/new-session";
import { followPairingLink, protectedTerminal, startPairing } from "../support/pairing";
import { asSuperuser } from "../support/superuser";
import { type FakeDeviceHandle, startFakeDevice } from "../support/work-zone-device";
import { ADMIN, API_URL } from "./env";

// The owner compares a live terminal request. Never save that screen, trace, recording or error attachment.
test.use({ trace: "off", screenshot: "off", video: "off" });
test.describe.configure({ mode: "serial" });
const tagOf = (project: string) => (project === "mobile" ? "390" : "1440");

/** The layout and accessibility rules for one state, in light and in dark. */
async function checkState(page: Page, selector: string) {
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await expectNoSeriousA11y(page, selector);
    expect.soft(await unnamedControls(page), `${selector} (${scheme}): unnamed controls`).toEqual([]);
    await expectNoSidewaysScroll(page, `${selector} (${scheme})`);
    await expectTouchTargets(page, selector);
  }
  await page.emulateMedia({ colorScheme: "light" });
}

/** An isolated secondary administrator. As in the proposal suite, only fixture membership is
 * prepared with the guarded database helper. All review attempts go through authenticated routes. */
async function differentOrganization(admin: APIRequestContext) {
  const actor = {
    name: "Other Admin",
    email: "device-other-admin@ocw.test",
    password: "synthetic-device-owner-password",
  };
  const existing = await asSuperuser<{ separate: boolean }>(
    "select exists(select 1 from auth.user u join app.org_members m on m.user_id=u.id join auth.organization o on o.id=m.organization_id where u.email=$1 and o.slug=$2) as separate",
    [actor.email, "test-device-other"],
  );
  if (!existing.rows[0]?.separate) {
    const user = await ensureMember(admin, actor, "developer");
    const org = randomUUID();
    await asSuperuser("insert into auth.organization (id,name,slug) values ($1,'Other organization',$2)", [
      org,
      "test-device-other",
    ]);
    await asSuperuser("delete from auth.member where user_id=$1", [user]);
    await asSuperuser("delete from app.org_members where user_id=$1", [user]);
    await asSuperuser("insert into auth.member (organization_id,user_id,role) values ($1,$2,'owner')", [
      org,
      user,
    ]);
    await asSuperuser(
      "insert into app.org_members (organization_id,user_id,display_name,role) values ($1,$2,'Other Admin','admin')",
      [org, user],
    );
    await asSuperuser("delete from auth.session where user_id=$1", [user]);
  }
  return apiAs(actor);
}

async function confirmed(terminal: ReturnType<typeof protectedTerminal>, generation: number) {
  const active = terminal.active();
  if (!active) return false;
  const result = await asSuperuser<{ matched: boolean }>(
    `select count(*)=1 and bool_and(id=$1 and key_fingerprint=$2 and key_generation=$3 and
      identity_state='bound' and token_hash is null and owner_user_id=$4 and organization_id=$5 and revoked_at is null) as matched
      from app.devices where id=$1 or key_fingerprint=$2`,
    [active.deviceId, active.fingerprint, generation, active.ownerUserId, active.organizationId],
  );
  return result.rows[0]?.matched === true;
}

async function matchReview(page: Page, attempt: { code: string; verification: string; checksum: string }) {
  expect(attempt.verification === `${BASE_URL}/settings/devices?pair=${attempt.code}`).toBe(true);
  await followPairingLink(page, attempt.verification);
  const dialog = page.getByTestId("pair-approve-dialog");
  await expect(dialog.getByTestId("pair-key-review")).toBeVisible({ timeout: 15000 });
  expect((await dialog.getByTestId("pair-request-code").textContent()) === attempt.code).toBe(true);
  expect((await dialog.getByTestId("pair-candidate-key").textContent()) === attempt.checksum).toBe(true);
  await expect.poll(() => page.url() === `${BASE_URL}/settings/devices`).toBe(true);
  return dialog;
}

test("the owner approves a protected key, recovers a lost reply and replaces the lost key on the same device", async ({
  browser,
}, info) => {
  test.setTimeout(180000);
  const tag = tagOf(info.project.name);
  const actor = {
    name: `Device owner ${tag}`,
    email: `device-owner-${tag}@ocw.test`,
    password: "synthetic-device-owner-password",
  };
  const admin = await apiAs(ADMIN);
  const contexts: BrowserContext[] = [];
  const apis = [admin];
  const terminal = protectedTerminal(API_URL, `E2E rack ${tag}`);
  try {
    const user = await ensureMember(admin, actor, "developer");
    const ownerApi = await apiAs(actor);
    apis.push(ownerApi);
    const other = await differentOrganization(admin);
    apis.push(other);
    const owner = await openAs(browser, actor, info.project.name);
    contexts.push(owner.context);
    const { page } = owner;
    let decisions = 0;
    page.on("request", (req) => {
      if (req.method() === "POST" && req.url().endsWith("/pairings/approve")) decisions++;
    });
    expect(await terminal.requireProtection()).toBe(true);
    const first = await terminal.start("new", { issuer: ownerApi, dropResponse: true });
    const dialog = await matchReview(page, first);
    await expect(dialog.getByTestId("pair-request-name")).toHaveValue(`E2E rack ${tag}`);
    await expect(dialog.getByTestId("pair-request-platform")).not.toBeEmpty();
    await expect(dialog.getByTestId("pair-request-ip")).not.toBeEmpty();
    await expect(dialog.getByTestId("pair-request-age")).toHaveText(/just now|min ago/);
    await expect(dialog.getByTestId("pair-organization")).not.toBeEmpty();
    await expect(dialog.getByTestId("pair-request-warning")).toContainText(
      "Only approve a code you started yourself",
    );
    await checkState(page, '[data-testid="pair-approve-dialog"]');
    await expect.poll(() => first.polls(), { timeout: 15000 }).toBeGreaterThan(0);
    expect(decisions).toBe(0);
    expect(terminal.unpaired()).toBe(true);
    const name = `E2E server ${tag}`;
    await dialog.getByTestId("pair-request-name").fill(name);
    const approve = dialog.getByTestId("pair-approve");
    await approve.focus();
    await page.keyboard.press("Enter");
    await expect(dialog.getByTestId("pair-approved")).toBeVisible();
    await expect(dialog.getByTestId("pair-request-code")).toHaveCount(0);
    await checkState(page, '[data-testid="pair-approve-dialog"]');
    expect(await first.done).toBe("approved");
    expect(decisions).toBe(1);
    expect(first.recoveries()).toBe(1);
    expect(await first.replayRefused()).toBe(true);
    const original = terminal.active();
    expect(original?.ownerUserId === user && original.fingerprint === first.checksum).toBe(true);
    expect(await confirmed(terminal, 1)).toBe(true);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(page.getByTestId("device-card").filter({ hasText: name })).toBeVisible({ timeout: 15000 });

    terminal.loseKey();
    const older = await terminal.start("replace_lost_key");
    const stalePage = await owner.context.newPage();
    const stale = await matchReview(stalePage, older);
    await expect(stale.getByTestId("pair-approve")).toBeEnabled();
    const fresh = await terminal.start("replace_lost_key");
    // Neither an unrelated administrator nor another tenant can inspect or claim this target.
    for (const outsider of [admin, other]) {
      const lookup = await outsider.post("/api/v1/devices/pairings/lookup", {
        data: { userCode: fresh.code },
        maxRedirects: 0,
      });
      expect(lookup.status()).toBe(404);
    }
    const lookedUp = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().endsWith("/pairings/lookup") &&
        response.ok(),
    );
    const replace = await matchReview(page, fresh);
    const { review } = await (await lookedUp).json();
    for (const outsider of [admin, other]) {
      const rejected = await outsider.post("/api/v1/devices/pairings/approve", {
        data: { userCode: fresh.code, name, review },
        maxRedirects: 0,
      });
      expect(rejected.status()).toBe(404);
    }
    expect((await replace.getByTestId("pair-target").textContent())?.includes(original!.deviceId)).toBe(true);
    expect((await replace.getByTestId("pair-previous-key").textContent()) === first.checksum).toBe(true);
    expect(fresh.checksum !== first.checksum).toBe(true);
    await expect(replace.getByTestId("pair-replacement-warning")).toContainText("immediately");
    await expect(replace.getByTestId("pair-generation")).toHaveText("1 → 2");
    await checkState(page, '[data-testid="pair-approve-dialog"]');
    await replace.getByTestId("pair-request-name").fill(name);
    await replace.getByTestId("pair-approve").evaluate((element) => {
      const button = element as HTMLButtonElement;
      button.click();
      button.click();
    });
    await expect(replace.getByTestId("pair-approved")).toBeVisible();
    expect(await fresh.done).toBe("approved");
    expect(
      terminal.active()?.deviceId === original!.deviceId && terminal.active()?.fingerprint === fresh.checksum,
    ).toBe(true);
    expect(await confirmed(terminal, 2)).toBe(true);
    await stale.getByTestId("pair-approve").click();
    await expect(stale.getByTestId("pair-error")).toBeVisible();
    await expect(stale.getByTestId("pair-approve")).toHaveCount(0);
    older.cancel();
    expect(await older.done).toBe("cancelled");
    expect(await confirmed(terminal, 2)).toBe(true);
    expect(decisions).toBe(2);
  } finally {
    for (const context of contexts) await context.close().catch(() => undefined);
    const id = terminal.active()?.deviceId;
    await terminal.close();
    if (id) await apis[1]?.delete(`/api/v1/devices/${id}`).catch(() => undefined);
    for (const api of apis) await api.dispose();
  }
});

/** A signed-out browser sized like the Playwright project (the sizes `openAs` uses). */
async function signedOut(
  browser: Browser,
  project: string,
): Promise<{ context: BrowserContext; page: Page }> {
  const mobile = project === "mobile";
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    ...(mobile ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}),
  });
  return { context, page: await context.newPage() };
}

test("Add a device › Server shows this workspace's commands, takes the code the server shows, and Deny refuses it", async ({
  browser,
}, info) => {
  test.setTimeout(120_000);
  const tag = tagOf(info.project.name);
  const contexts: BrowserContext[] = [];
  const terminal = protectedTerminal(API_URL, `E2E denied ${tag}`);
  try {
    const start = await terminal.start("new");
    const owner = await openAs(browser, ADMIN, info.project.name);
    contexts.push(owner.context);
    const page = owner.page;
    let enrollments = 0;
    page.on("request", (req) => {
      if (req.method() === "POST" && req.url().endsWith("/api/v1/devices/enrollments")) enrollments += 1;
    });

    // The link a server prints next to its code opens Add a device on the Server tab.
    await page.goto(`${BASE_URL}/settings/devices?add=server`);
    const add = page.getByTestId("add-device-dialog");
    await expect(add.getByTestId("add-device-tab-server")).toHaveAttribute("aria-selected", "true");
    await expect(add.getByTestId("server-install-command")).toContainText(
      `curl -fsSL ${API_URL}/api/v1/runtime/install.sh | sh`,
    );
    await expect(add.getByTestId("server-setup-command")).toContainText("ocw-runtime setup");
    await expect(add).toContainText("Needs Node 24 on the server. Linux or macOS.");
    // No one-time code on this tab, and none was created for it.
    await expect(add.getByTestId("pairing-code")).toHaveCount(0);
    expect(enrollments).toBe(0);
    await expect(add.getByTestId("pair-code-continue")).toBeDisabled();
    await checkState(page, '[data-testid="add-device-dialog"]');

    // All three tabs direct the owner to review a request from the machine.
    await add.getByTestId("add-device-tab-desktop").click();
    await expect(add.getByTestId("pair-code-input")).toBeVisible();
    await add.getByTestId("add-device-tab-cli").click();
    await expect(add.getByTestId("pair-code-input")).toBeVisible();
    await expect(add).toContainText("ocw-runtime enroll --server");
    await expect(add).not.toContainText("--code");
    expect(enrollments).toBe(0);
    await add.getByTestId("add-device-tab-server").click();
    await expect(add.getByTestId("pairing-code")).toHaveCount(0);

    // Typed the way people do (lower case, no dash): Continue opens the same approve dialog.
    const field = add.getByTestId("pair-code-input");
    await field.fill(start.code.replace("-", "").toLowerCase());
    expect((await field.inputValue()) === start.code.replace("-", "")).toBe(true);
    await add.getByTestId("pair-code-continue").click();
    await expect(add).toBeHidden();
    const dialog = page.getByTestId("pair-approve-dialog");
    await expect(dialog.getByTestId("pair-key-review")).toBeVisible({ timeout: 15000 });
    expect((await dialog.getByTestId("pair-request-code").textContent()) === start.code).toBe(true);
    expect((await dialog.getByTestId("pair-candidate-key").textContent()) === start.checksum).toBe(true);
    await expect(dialog.getByTestId("pair-request-name")).toHaveValue(`E2E denied ${tag}`);
    await expect(dialog.getByTestId("pair-request-platform")).not.toBeEmpty();

    // ---- Deny: the server's next poll answers access_denied
    await dialog.getByTestId("pair-deny").click();
    await expect(page.getByText("Pairing denied")).toBeVisible();
    await expect(dialog).toBeHidden();
    expect(await start.done).toBe("denied");
    expect(terminal.unpaired()).toBe(true);
  } finally {
    await terminal.close();
    for (const c of contexts) await c.close().catch(() => undefined);
  }
});

// A separate member exercises invalid and signed-out codes within the shared per-member budget.
async function asSam() {
  const admin = await apiAs(ADMIN);
  await ensureMember(admin, SAM, "developer");
  await admin.dispose();
}

test("an unknown or expired code says so and offers another try", async ({ browser }, info) => {
  await asSam();
  const owner = await openAs(browser, SAM, info.project.name);
  try {
    const page = owner.page;
    await page.goto(`${BASE_URL}/settings/devices?pair=ZZZZ-ZZZZ`);
    const dialog = page.getByTestId("pair-approve-dialog");
    await expect(dialog.getByTestId("pair-error")).toHaveText(
      "This code is not valid or has expired. Check the code on the server, or run the command again.",
      { timeout: 15_000 },
    );
    await expect(dialog.getByTestId("pair-code-input")).toBeVisible();
    await expect(dialog.getByTestId("pair-approve")).toHaveCount(0);
    await checkState(page, '[data-testid="pair-approve-dialog"]');

    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(page).toHaveURL(`${BASE_URL}/settings/devices`);
  } finally {
    await owner.context.close();
  }
});

test("a signed-out member keeps the code through sign-in", async ({ browser }, info) => {
  const tag = tagOf(info.project.name);
  await asSam();
  const start = await startPairing(API_URL, { name: `E2E login ${tag}`, platform: "linux" });
  const { context, page } = await signedOut(browser, info.project.name);
  try {
    await followPairingLink(page, start.verificationUriComplete);
    const next = encodeURIComponent(`/settings/devices?pair=${start.userCode}`);
    await expect.poll(() => page.url() === `${BASE_URL}/login?next=${next}`, { timeout: 15000 }).toBe(true);
    await page.getByLabel("Email").fill(SAM.email);
    await page.getByLabel("Password", { exact: true }).fill(SAM.password);
    await page
      .getByTestId("login-form")
      .getByRole("button", { name: /sign in|log in/i })
      .click();
    await expect.poll(() => page.url() === `${BASE_URL}/settings/devices`, { timeout: 15000 }).toBe(true);
    const dialog = page.getByTestId("pair-approve-dialog");
    await expect(dialog.getByTestId("pair-request-code")).toBeVisible({ timeout: 15000 });
    expect((await dialog.getByTestId("pair-request-code").textContent()) === start.userCode).toBe(true);
    await expect(dialog.getByTestId("pair-request-name")).toHaveValue(`E2E login ${tag}`);
    // An open review expires without a click. No server deadline is changed.
    await page.clock.setFixedTime(Date.now() + (start.expiresIn + 1) * 1000);
    await expect(dialog.getByTestId("pair-error")).toBeVisible();
    await expect(dialog.getByTestId("pair-approve")).toHaveCount(0);
    // Closing without a decision leaves the request pending on the server and the code out of the address bar.
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(page).toHaveURL(`${BASE_URL}/settings/devices`);
  } finally {
    await context.close();
  }
});

test("Add a device › Server is one click from Settings › Devices; New session carries no console step", async ({
  browser,
}, info) => {
  test.setTimeout(120_000);
  const tag = tagOf(info.project.name);
  const admin = await apiAs(ADMIN);
  let device: FakeDeviceHandle | null = null;
  const contexts: BrowserContext[] = [];
  try {
    device = await startFakeDevice(admin, { name: `E2E laptop ${tag}`, projectName: `pairing-${tag}` });
    const owner = await openAs(browser, ADMIN, info.project.name);
    contexts.push(owner.context);
    const page = owner.page;
    // 07.22 (UI-SPEC § 1, D-12): New session leads with the task; the way to a server lives in Settings › Devices.
    const dialog = await openNewSession(page);
    await expect(dialog.getByTestId("new-session-add-server")).toHaveCount(0);
    await expect(dialog.getByText(/ocw-runtime/)).toHaveCount(0);
    await expectNoSeriousA11y(page, '[data-testid="new-session-dialog"]');
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();

    await page.goto(`${BASE_URL}/settings/devices`);
    const addDevice = page.getByTestId("add-device");
    await expectTouchTargets(page, addDevice);
    await addDevice.click();
    const add = page.getByTestId("add-device-dialog");
    await add.getByTestId("add-device-tab-server").click();
    await expect(add.getByTestId("add-device-tab-server")).toHaveAttribute("aria-selected", "true");
    await expect(add.getByTestId("server-install-command")).toContainText(
      `curl -fsSL ${API_URL}/api/v1/runtime/install.sh | sh`,
    );
    await expect(add.getByTestId("server-setup-command")).toContainText("ocw-runtime setup");
    await checkState(page, '[data-testid="add-device-dialog"]');
  } finally {
    for (const c of contexts) await c.close().catch(() => undefined);
    const id = device?.deviceId;
    await device?.stop();
    if (id) await admin.delete(`/api/v1/devices/${id}`).catch(() => undefined);
    await admin.dispose();
  }
});
