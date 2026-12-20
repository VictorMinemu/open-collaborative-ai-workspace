import { expect, type Locator, type Page } from "@playwright/test";
import {
  CreateWorkSessionRequest,
  WorkAdmissionStatus,
  WorkSessionDetail,
  WorkSessionDraft,
} from "../../packages/contracts/src/work-session";
import { apiAs, BASE_URL, ensureMember, openAs, SAM } from "../support/actors";
import { test } from "../support/keys-test";
import { expectNoSidewaysScroll, expectTouchTargets } from "../support/layout";
import {
  newSessionDialog,
  openNewSession,
  pickAgentModel,
  pickFolder,
  pickMode,
  typeFirstPrompt,
} from "../support/new-session";
import { type FakeDeviceHandle, startFakeDevice } from "../support/work-zone-device";
import { shareDevice } from "../support/work-zone-projects";
import { ADMIN, API_URL } from "./env";

test.use({ trace: "off", screenshot: "off", video: "off" });
test.describe.configure({ mode: "serial" });
const timeout = 20_000;
const instruction = "List the steps for a sample release.";
const settings = `${BASE_URL}/settings/devices`;
const path = "/api/v1/work-admissions";

async function start(page: Page, folder: string) {
  await page.bringToFront();
  const dialog = await openNewSession(page);
  await pickFolder(page, folder);
  await pickAgentModel(page, "claude-code");
  await pickMode(page, "Ask first");
  await typeFirstPrompt(page, instruction);
  const response = page.waitForResponse(
    (r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/api/v1/work-sessions",
  );
  await dialog.getByTestId("start-session").press("Enter");
  const reply = await response;
  expect(reply.status()).toBe(202);
  const { operationId } = CreateWorkSessionRequest.parse(reply.request().postDataJSON());
  if (!operationId) throw new Error("Missing operation handle");
  const receipt = WorkSessionDraft.parse(await reply.json());
  expect(receipt.state).toBe("pending");
  await expect(dialog.getByTestId("launch-request")).toContainText("Waiting for the device owner", {
    timeout,
  });
  await expect(page).toHaveURL(/\/work-zone$/u);
  await expect(page.getByTestId("session-view")).toHaveCount(0);
  const retained = await page.evaluate(
    ({ id, privateText }) => {
      const keys = Object.keys(sessionStorage).filter((key) => key.startsWith("ocw.workZone.admission."));
      return (
        keys.length === 1 &&
        sessionStorage.getItem(keys[0]!) === id &&
        !Object.values(sessionStorage).some((value) => String(value).includes(privateText))
      );
    },
    { id: operationId, privateText: instruction },
  );
  expect(retained).toBe(true);
  return { receipt, operationId };
}

async function review(panel: Locator, folder: string, reserved: string) {
  await panel.page().bringToFront();
  const row = panel.getByTestId("host-request");
  await expect(row).toHaveCount(1, { timeout });
  await expect(row).toContainText(folder, { timeout });
  await expect(row).toContainText(SAM.name);
  await expect(row).toContainText("Ask first");
  await expect(row).toContainText("Claude Code");
  const text = await panel.innerHTML();
  for (const hidden of [instruction, reserved]) expect(text.includes(hidden)).toBe(false);
  return row;
}

async function inspect(page: Page, target: Locator) {
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ reducedMotion: "reduce", colorScheme });
    await expect
      .poll(() => page.evaluate(() => document.documentElement.classList.contains("dark")))
      .toBe(colorScheme === "dark");
    await expectNoSidewaysScroll(page);
    await expectTouchTargets(page, target);
  }
  await target.evaluate((element) => {
    element.style.zoom = "1.25";
  });
  try {
    await expectNoSidewaysScroll(page);
    expect(await target.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  } finally {
    await target.evaluate((element) => {
      element.style.removeProperty("zoom");
    });
  }
}

async function choose(page: Page, popup: Locator, field: string, option: string) {
  await popup.getByLabel(field, { exact: true }).click();
  await page.getByRole("option", { name: option, exact: true }).click();
}

async function gone(page: Page) {
  await expect
    .poll(() =>
      page.evaluate(() =>
        Object.keys(sessionStorage).some((key) => key.startsWith("ocw.workZone.admission.")),
      ),
    )
    .toBe(false);
}

async function committedSession(page: Page, id: string, member: string, device: FakeDeviceHandle) {
  // Read through the requester's own browser context. Report only a fixed category or a validated status.
  const reply = await page.request.get(`${API_URL}/api/v1/work-sessions/${id}`, {
    headers: { origin: BASE_URL },
  });
  expect(reply.status(), "requester session access").toBe(200);
  const result = WorkSessionDetail.safeParse(await reply.json());
  if (!result.success) throw new Error("Invalid session detail");
  const { session, prompts } = result.data;
  expect(
    session.id === id &&
      session.createdBy === member &&
      session.projectId === device.projectId &&
      session.deviceId === device.deviceId &&
      session.runtime === "claude-code" &&
      session.permissionMode === "default",
    "committed requester session",
  ).toBe(true);
  expect(
    prompts.length === 1 &&
      prompts[0]?.workSessionId === id &&
      prompts[0].authorUserId === member &&
      prompts[0].body === instruction,
    "one original instruction",
  ).toBe(true);
  return result.data;
}

test("device owner sees one pending project and zero prompt text", async ({ browser }, info) => {
  test.setTimeout(180_000);
  const tag = info.project.name;
  const name = `Consent host ${tag}`;
  const folder = `consent-${tag}`;
  const ownerApi = await apiAs(ADMIN);
  let device: FakeDeviceHandle | undefined;
  let owner: Awaited<ReturnType<typeof openAs>> | undefined;
  let requester: Awaited<ReturnType<typeof openAs>> | undefined;
  let sessionId: string | undefined;
  try {
    const member = await ensureMember(ownerApi, SAM, "developer");
    device = await startFakeDevice(ownerApi, { name, projectName: folder });
    await shareDevice(ownerApi, device.deviceId, member);
    owner = await openAs(browser, ADMIN, tag);
    requester = await openAs(browser, SAM, tag);
    const page = requester.page;
    const host = owner.page;
    const panel = (window: Page) =>
      window.getByTestId("device-card").filter({ hasText: name }).getByTestId("host-consent");
    await host.goto(settings);
    await expect(panel(host)).toBeVisible({ timeout });
    await page.goto(settings);
    const shared = page.getByTestId("device-card").filter({ hasText: name });
    await expect(shared).toBeVisible({ timeout });
    await expect(shared.getByTestId("host-consent")).toHaveCount(0);

    // Exercise an actual new grant, refresh it from the server and then revoke it before requesting.
    await panel(host).getByRole("button", { name: "Add permission" }).press("Enter");
    const form = host.getByTestId("add-host-permission");
    await choose(host, form, "Project folder", folder);
    await choose(host, form, "Runtime", "Claude Code");
    await choose(host, form, "Who can start", "Everyone with access");
    await form.getByRole("button", { name: "Allow future starts" }).press("Enter");
    const grant = panel(host).getByTestId("host-grant");
    await expect(grant).toContainText(folder, { timeout });
    await host.reload();
    await expect(grant).toContainText("Ask first", { timeout });
    await expect(grant.locator("time")).toHaveCount(0);
    await grant.getByRole("button", { name: "Revoke permission" }).press("Enter");
    await expect(panel(host)).toContainText("Project permission revoked.", { timeout });
    await expect(grant).toHaveCount(0);

    const first = await start(page, folder);
    const firstRow = await review(panel(host), folder, first.receipt.sessionId);
    await inspect(host, firstRow);
    await page.bringToFront();
    await inspect(page, newSessionDialog(page));
    // Reconnecting can supersede the first lookup after its headers arrive.
    // Verify the completed read that delivered the pending request to the page.
    const lookup = `${API_URL}${path}/by-operation/${first.operationId}`;
    const [recovered] = await Promise.all([
      page.waitForEvent("requestfinished", {
        predicate: (request) => request.method() === "GET" && request.url() === lookup,
        timeout,
      }),
      page.reload(),
    ]);
    const response = await recovered.response();
    if (!response) throw new Error("Missing completed admission response");
    expect(response.status()).toBe(200);
    const current = WorkAdmissionStatus.parse(await response.json());
    expect(
      current.sessionId === first.receipt.sessionId && current.requestId === first.receipt.requestId,
    ).toBe(true);
    const dialog = newSessionDialog(page);
    await dialog.getByRole("button", { name: "Withdraw request" }).press("Enter");
    await expect(dialog).toContainText("You withdrew this request", { timeout });
    await gone(page);
    await host.bringToFront();
    await expect(firstRow).toHaveCount(0, { timeout });
    await page.keyboard.press("Escape");

    const second = await start(page, folder);
    expect(second.operationId !== first.operationId).toBe(true);
    const decline = await review(panel(host), folder, second.receipt.sessionId);
    await decline.getByRole("button", { name: "Decline" }).press("Enter");
    await page.bringToFront();
    await expect(dialog).toContainText("declined", { timeout });
    await expect(page).toHaveURL(/\/work-zone$/u);
    await gone(page);
    await page.keyboard.press("Escape");

    const last = await start(page, folder);
    expect(new Set([last.operationId, second.operationId, first.operationId]).size).toBe(3);
    const stale = await review(panel(host), folder, last.receipt.sessionId);
    const other = await owner.context.newPage();
    await other.goto(settings);
    const approval = await review(panel(other), folder, last.receipt.sessionId);
    await approval.getByRole("button", { name: "Approve once" }).press("Enter");
    await expect(panel(other)).toContainText("Session approved once.", { timeout });
    await page.bringToFront();
    await expect(page).toHaveURL(`${BASE_URL}/work-zone/${last.receipt.sessionId}`, { timeout });
    sessionId = last.receipt.sessionId;
    // The synthetic Ask first turn asks separately before writing. Launch consent cannot answer that request.
    const detail = () => committedSession(page, last.receipt.sessionId, member, device!);
    await expect.poll(async () => (await detail()).session.status, { timeout }).toBe("waiting_approval");
    const pending = (await detail()).approvals.filter((approval) => approval.status === "pending");
    expect(pending.length === 1 && pending[0]?.request.tool === "Write", "pending tool approval").toBe(true);
    const banner = page.getByTestId("approval-banner");
    await banner.getByTestId("deny").press("Enter");
    await banner.getByTestId("confirm-deny").press("Enter");
    await expect.poll(async () => (await detail()).session.status, { timeout: 30_000 }).toBe("idle");
    await expect(page.getByTestId("session-view")).toHaveAttribute("data-status", "idle", {
      timeout: 30_000,
    });
    await gone(page);
    await other.close();
    await host.bringToFront();
    await expect(stale).toHaveCount(0, { timeout });
    await host.reload();
    await expect(panel(host)).toContainText("No pending requests.", { timeout });
    await expect(panel(host).getByRole("button", { name: "Approve once" })).toHaveCount(0);
  } finally {
    try {
      if (sessionId) {
        const memberApi = await apiAs(SAM);
        try {
          const archived = await memberApi.post(`/api/v1/work-sessions/${sessionId}/archive`, { data: {} });
          expect(archived.status()).toBe(200);
        } finally {
          await memberApi.dispose();
        }
      }
    } finally {
      try {
        await Promise.all([requester?.context.close(), owner?.context.close()]);
      } finally {
        try {
          await device?.stop();
        } finally {
          await ownerApi.dispose();
        }
      }
    }
  }
});
