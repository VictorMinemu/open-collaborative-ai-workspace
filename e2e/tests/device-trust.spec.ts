import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type APIRequestContext, type BrowserContext, expect, type Page } from "@playwright/test";
import { DeviceList } from "../../packages/contracts/src/device.ts";
import { WorkSession } from "../../packages/contracts/src/work-session.ts";
import { type Actor, apiAs, BASE_URL, ensureMember, openAs, userIdOf } from "../support/actors";
import { test } from "../support/keys-test";
import { expectNoSidewaysScroll } from "../support/layout";
import { asSuperuser } from "../support/superuser";
import { type FakeDeviceHandle, startFakeDevice } from "../support/work-zone-device";
import { setAudience, shareDevice } from "../support/work-zone-projects";
import { ADMIN, API_URL } from "./env";

test.use({ trace: "off", screenshot: "off", video: "off" });

const owner: Actor = {
  name: "Device developer",
  email: "trust-owner@ocw.test",
  password: "developer-password-fixture",
};
const reader: Actor = {
  name: "Device reader",
  email: "trust-reader@ocw.test",
  password: "reader-password-fixture",
};
const settings = `${BASE_URL}/settings/devices`;
const devices = "/api/v1/devices";

async function opens(actor: string, device: string, session: string) {
  const result = await asSuperuser<{ count: number }>(
    "select count(*)::int as count from app.audit_events where action = 'work_session.viewed_as_admin' and actor_id=$1 and device_id=$2 and session_id=$3 and resource_id=$3::text and result='success'",
    [actor, device, session],
  );
  return result.rows[0]?.count;
}

function entry(page: Page, name: string) {
  return page.getByTestId("device-card").filter({ hasText: name });
}

const detail = (id: string) => `/api/v1/work-sessions/${id}`;
async function openFromSettings(page: Page, name: string, id: string) {
  const link = entry(page, name).getByTestId("device-sessions").getByRole("link");
  await expect(link).toHaveAttribute("href", `/work-zone/${id}`);
  await link.focus();
  await expect(link).toBeFocused();
  const requested = page.waitForResponse(
    (r) => r.url() === API_URL + detail(id) && r.request().method() === "GET",
  );
  await link.press("Enter");
  expect((await requested).status()).toBe(200);
  await expect(page.getByTestId("session-view")).toBeVisible();
  await expect(page).toHaveURL(`${BASE_URL}/work-zone/${id}`);
}

// Let a genuine, authorized device list cross a session visibility change.
// Never synthesize the old projection or the response after revocation.
async function withdraw(page: Page, ownerApi: APIRequestContext, deviceId: string, name: string, id: string) {
  const summary = entry(page, name).getByTestId("device-sessions");
  await expect(summary.getByRole("link")).toHaveAttribute("href", `/work-zone/${id}`);
  const held: (() => Promise<void>)[] = [];
  await page.route(
    `${API_URL}${devices}`,
    async (route) => {
      const response = await route.fetch({ maxRedirects: 0 });
      try {
        expect(response.status()).toBe(200);
        const list = DeviceList.parse(await response.json());
        const row = list.devices.find((d) => d.id === deviceId);
        expect(row?.activeSessionCount).toBe(1);
        expect(row?.activeSessions?.some((s) => s.id === id)).toBe(true);
      } catch (error) {
        await response.dispose();
        throw error;
      }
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
  try {
    expect((await ownerApi.patch(`${devices}/${deviceId}`, { data: { name } })).status()).toBe(200);
    await expect.poll(() => held.length).toBe(1);
    const fresh = page.waitForResponse(
      (r) => r.url() === `${API_URL}${devices}` && r.request().method() === "GET" && r.status() === 200,
    );
    await setAudience(ownerApi, id, { kind: "owner" });
    await fresh;
    await expect(summary).toContainText("No active sessions visible to you");
    await expect(summary.getByRole("link")).toHaveCount(0);
  } finally {
    for (const release of held) await release();
  }
  await expect(summary).toContainText("No active sessions visible to you");
  await expect(summary.getByRole("link")).toHaveCount(0);
}

async function liveTarget(api: APIRequestContext, deviceId: string, id: string) {
  const result = await api.get(devices);
  expect(result.ok()).toBe(true);
  const list = DeviceList.parse(await result.json());
  return list.devices.find(
    (d) =>
      d.id === deviceId &&
      d.status === "online" &&
      !d.revokedAt &&
      d.activeSessions?.some((s) => s.id === id && s.status === "running"),
  );
}

async function expectAuthorized(
  page: Page,
  api: APIRequestContext,
  name: string,
  target: string,
  id: string,
) {
  const card = entry(page, name);
  const d = await liveTarget(api, target, id);
  expect(d?.viewerCan?.includes("device.revoke")).toBe(true);
  expect(Boolean(d?.lastSeenAt && d.daemonVersion)).toBe(true);
  await expect(card.getByText("Online", { exact: true })).toBeVisible();
  await expect(card.getByRole("button", { name: `Revoke ${name}`, exact: true })).toBeVisible();
  const facts = card.getByTestId("device-sessions");
  await expect(facts).toContainText(`Daemon ${d?.daemonVersion}`);
  await expect(facts.getByText(/Last seen/u)).toBeVisible();
  await expect(facts.locator("time[datetime]")).toBeVisible();
  await expect(facts.getByRole("list", { name: `Active sessions on ${name}` })).toBeVisible();
  const version = d?.runtimes.find((r) => r.id === "claude-code")?.version;
  expect(Boolean(version)).toBe(true);
  await expect(card).toContainText("Claude Code");
  await expect(card.getByText(version ?? "", { exact: true }).first()).toBeVisible();
}

// Check only predicates over this synthetic fixture. Never return prompt contents,
// device identifiers, connection values, home paths or hidden session totals.
async function expectRevoked(device: FakeDeviceHandle, actor: string, id: string) {
  const result = await asSuperuser<{ settled: boolean }>(
    `
    select (
      d.revoked_at is not null and d.status='offline' and d.current_connection_id is null
      and s.status='failed' and s.last_error='The device was revoked'
      and (select count(*)=1 from app.work_prompts p where p.work_session_id=s.id
        and p.status='failed' and p.completed_at is not null)
      and (select count(*)=1 from app.audit_events a where a.device_id=d.id
        and a.action='device.revoked' and a.result='success' and a.actor_id=$3)
      and (select count(*)=1 from app.stream_events e where e.stream_id='ws:' || s.id
        and e.type='work_session.updated' and e.payload->>'status'='failed')
      and (select count(*)=1 from app.stream_events e where e.stream_id='ws:' || s.id
        and e.type='prompt.updated' and e.payload->>'status'='failed')
    ) as settled from app.devices d join app.work_sessions s on s.device_id=d.id and s.organization_id=d.organization_id
    where d.id=$1 and s.id=$2`,
    [device.deviceId, id, actor],
  );
  expect(result.rows[0]?.settled).toBe(true);
  await expect
    .poll(() => device.exited(), { timeout: 15000, message: "The signed runtime disconnects" })
    .toBe(true);
}

async function checkForeignWorkspace(admin: APIRequestContext, deviceId: string) {
  // Setup only runs once. Give a fresh synthetic member their own workspace
  // before opening a new API context, using the isolated DB fixture only.
  const org = randomUUID();
  const person = { name: "Other workspace", email: `other-${org}@ocw.test`, password: randomUUID() };
  const user = await ensureMember(admin, person, "standard");
  await asSuperuser("insert into auth.organization (id,name,slug) values ($1,'Second workspace',$2)", [
    org,
    `second-${org}`,
  ]);
  await asSuperuser("update auth.member set organization_id=$1, role='owner' where user_id=$2", [org, user]);
  await asSuperuser("delete from app.org_members where user_id=$1", [user]);
  await asSuperuser(
    "insert into app.org_members (organization_id,user_id,display_name,role) values ($1,$2,'Other workspace','admin')",
    [org, user],
  );
  const other = await apiAs(person);
  try {
    const me = await other.get("/api/v1/me");
    expect(me.ok() && (await me.json()).organization.id === org).toBe(true);
    const list = await other.get(devices);
    expect(list.ok()).toBe(true);
    expect(DeviceList.parse(await list.json()).devices.some((d) => d.id === deviceId)).toBe(false);
    expect((await other.delete(`${devices}/${deviceId}`)).status()).toBe(404);
  } finally {
    await other.dispose();
  }
}

async function checkDeniedAdministrator(admin: APIRequestContext, deviceId: string) {
  const denied = {
    name: "Operations reviewer",
    email: `reviewer-${randomUUID()}@ocw.test`,
    password: randomUUID(),
  };
  const subjectId = await ensureMember(admin, denied, "admin");
  const api = await apiAs(denied);
  try {
    const rule = await admin.post("/api/v1/permission-rules", {
      data: {
        scopeUnitId: null,
        subjectKind: "user",
        subjectId,
        permission: "device.revoke",
        effect: "deny",
      },
    });
    expect(rule.ok()).toBe(true);
    const { id } = await rule.json();
    try {
      const list = await api.get(devices);
      expect(list.ok()).toBe(true);
      const target = DeviceList.parse(await list.json()).devices.find((d) => d.id === deviceId);
      expect(target?.viewerCan?.includes("device.revoke")).toBe(false);
      expect((await api.delete(`${devices}/${deviceId}`)).status()).toBe(403);
    } finally {
      expect((await admin.delete(`/api/v1/permission-rules/${id}`)).ok()).toBe(true);
    }
  } finally {
    await api.dispose();
  }
}

// Delay an already-authorized list on the owner's second page. A later
// response must win both before and after the obsolete one is released.
async function revokeWhileReading(
  page: Page,
  ownerApi: APIRequestContext,
  target: FakeDeviceHandle,
  name: string,
  id: string,
  commit: () => Promise<void>,
) {
  const url = API_URL + devices;
  const card = entry(page, name);
  await expect(card.getByTestId("device-sessions").getByRole("link")).toBeVisible();
  const pending: (() => Promise<void>)[] = [];
  await page.route(
    url,
    async (route) => {
      const response = await route.fetch({ maxRedirects: 0 });
      const list = DeviceList.parse(await response.json());
      const targetVisible = list.devices.some(
        (d) => d.id === target.deviceId && d.activeSessions?.some((s) => s.id === id),
      );
      if (!response.ok() || !targetVisible) {
        await response.dispose();
        await route.abort();
        throw new Error("The initial live device read did not succeed");
      }
      pending.push(async () => {
        try {
          await route.fulfill({ response });
        } finally {
          await response.dispose();
        }
      });
    },
    { times: 1 },
  );
  try {
    expect((await ownerApi.patch(`${devices}/${target.deviceId}`, { data: { name } })).ok()).toBe(true);
    await expect.poll(() => pending.length).toBe(1);
    const replacement = page.waitForResponse(async (response) => {
      if (response.url() !== url || response.request().method() !== "GET" || !response.ok()) return false;
      const list = DeviceList.safeParse(await response.json().catch(() => null));
      return list.success && list.data.devices.every((d) => d.id !== target.deviceId);
    });
    await Promise.all([commit(), replacement]);
    await expect(card).toHaveCount(0);
  } finally {
    for (const release of pending) await release();
  }
  await expect(card).toHaveCount(0);
}

test("an owner revokes their own active device after a keyboard review", async ({ browser }, info) => {
  test.setTimeout(120_000);
  const person = { name: "Project owner", email: `host-${randomUUID()}@ocw.test`, password: randomUUID() };
  const admin = await apiAs(ADMIN);
  const home = mkdtempSync(join(tmpdir(), "ocw-revoke-owner-"));
  const name = `Project computer ${info.project.name}`;
  let api: APIRequestContext | undefined;
  let context: BrowserContext | undefined;
  let device: FakeDeviceHandle | undefined;
  try {
    const personId = await ensureMember(admin, person, "developer");
    api = await apiAs(person);
    const client = api;
    device = await startFakeDevice(client, {
      name,
      projectName: "example",
      env: {
        OCW_RUNTIME_FAKE_HOLD_FILE: join(home, "hold"),
      },
    });
    const target = device;
    const created = await client.post("/api/v1/work-sessions", {
      data: {
        projectId: target.projectId,
        runtime: "claude-code",
        permissionMode: "default",
        prompt: "Review the sample",
      },
    });
    expect(created.ok()).toBe(true);
    const { id } = WorkSession.parse(await created.json());
    await expect
      .poll(async () => Boolean(await liveTarget(client, target.deviceId, id)), { timeout: 15_000 })
      .toBe(true);
    await checkDeniedAdministrator(admin, target.deviceId);
    await checkForeignWorkspace(admin, target.deviceId);
    const actor = await openAs(browser, person, info.project.name);
    context = actor.context;
    const page = actor.page;
    await page.goto(settings);
    await expectAuthorized(page, client, name, target.deviceId, id);
    await openFromSettings(page, name, id);
    await page.goto(settings);
    const button = entry(page, name).getByTestId("revoke-device");
    await button.press("Enter");
    const confirm = page.getByTestId("confirm-revoke");
    await expect(confirm).toBeEnabled();
    const deleted = page.waitForResponse(
      (r) => r.url() === `${API_URL}${devices}/${target.deviceId}` && r.request().method() === "DELETE",
    );
    await confirm.press("Enter");
    expect((await deleted).status()).toBe(200);
    await expect(page.getByText("Device revoked.", { exact: true })).toBeVisible();
    await expect(entry(page, name)).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Your devices", exact: true })).toBeFocused();
    await expectRevoked(target, personId, id);
    expect((await client.delete(`${devices}/${target.deviceId}`)).status()).toBe(409);
    await expectRevoked(target, personId, id);
  } finally {
    await context?.close().catch(() => {});
    try {
      await device?.stop();
    } finally {
      rmSync(home, { recursive: true, force: true });
      await Promise.all([admin.dispose(), api?.dispose()]);
    }
  }
});

test("device cards withdraw old sessions and audit only administrative opens", async ({ browser }, info) => {
  test.setTimeout(150_000);
  const name = `Test workstation ${info.project.name}`;
  const projectName = `sample-${info.project.name}`;
  const title = "Restricted design draft";
  const contexts: BrowserContext[] = [];
  const admin = await apiAs(ADMIN);
  const clients = [admin];
  const workspace = mkdtempSync(join(tmpdir(), "ocw-revoke-admin-"));
  let device: FakeDeviceHandle | undefined;
  try {
    const adminId = await userIdOf(admin);
    await ensureMember(admin, owner, "developer");
    const readerId = await ensureMember(admin, reader, "developer");
    const developer = await apiAs(owner);
    clients.push(developer);
    const peer = await apiAs(reader);
    clients.push(peer);
    device = await startFakeDevice(developer, {
      name,
      projectName,
      env: { OCW_RUNTIME_FAKE_HOLD_FILE: join(workspace, "hold") },
    });
    const { deviceId, projectId } = device;
    await shareDevice(developer, deviceId, readerId);
    const result = await developer.post("/api/v1/work-sessions", {
      data: {
        projectId,
        runtime: "claude-code",
        permissionMode: "default",
        title,
        prompt: "Review the sample",
      },
    });
    expect(result.ok()).toBe(true);
    const { id } = WorkSession.parse(await result.json());
    await expect
      .poll(async () => Boolean(await liveTarget(developer, deviceId, id)), { timeout: 15_000 })
      .toBe(true);
    expect((await peer.delete(`${devices}/${deviceId}`)).status()).toBe(403);
    const signIn = async (person: Actor) => {
      const { page, context } = await openAs(browser, person, info.project.name);
      contexts.push(context);
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.goto(settings);
      await expect(entry(page, name)).toHaveAttribute("data-status", "online");
      return page;
    };
    const developerPage = await signIn(owner);
    await expect(entry(developerPage, name).getByTestId("device-sharing")).toBeVisible();
    const memberPage = await signIn(reader);
    const memberCard = entry(memberPage, name);
    await expect(memberCard.getByTestId("device-sharing")).toHaveCount(0);
    await expect(memberCard.getByTestId("revoke-device")).toHaveCount(0);
    const summary = memberCard.getByTestId("device-sessions");
    await expect(summary).toContainText(/Daemon \d/u);
    await expect(summary.locator("time[datetime]")).toBeVisible();
    await expect(summary).toContainText("1 active session visible to you");
    await expect(summary).not.toContainText(title);
    await memberPage.addStyleTag({ content: "html {font-size: 200% !important}" });
    await expectNoSidewaysScroll(memberPage, "team device at double text size");
    await openFromSettings(memberPage, name, id);
    await expect(memberPage.getByTestId("session-title")).toHaveText(title);
    await memberPage.goto(settings);
    await withdraw(memberPage, developer, deviceId, name, id);
    expect((await peer.get(detail(id))).status()).toBe(404);
    await expect(summary.getByRole("link")).toHaveCount(0);
    await expect(memberCard).not.toContainText(title);
    const operator = await signIn(ADMIN);
    const managed = entry(operator, name);
    await expectAuthorized(operator, admin, name, deviceId, id);
    await expect(managed.getByTestId("device-sessions")).toContainText("Administrator access");
    await expect(managed.getByTestId("device-sharing")).toHaveCount(0);
    await expect(managed.getByTestId("device-sessions")).not.toContainText(title);
    expect(await opens(adminId, deviceId, id)).toBe(0);
    await openFromSettings(operator, name, id);
    await expect.poll(() => opens(adminId, deviceId, id)).toBe(1);
    await operator.goto(settings);
    await expect(managed.getByTestId("revoke-device")).toBeVisible();
    const revoke = managed.getByTestId("revoke-device");
    await revoke.press("Enter");
    const confirm = operator.getByTestId("confirm-revoke");
    await expect(confirm).toBeEnabled();
    await confirm.press("Escape");
    await expect(revoke).toBeFocused();
    expect(await opens(adminId, deviceId, id)).toBe(1);
    await revokeWhileReading(developerPage, developer, device, name, id, async () => {
      await revoke.press("Enter");
      const removal = operator.waitForResponse(
        (r) => r.url() === `${API_URL}${devices}/${deviceId}` && r.request().method() === "DELETE",
      );
      await confirm.press("Enter");
      expect((await removal).status()).toBe(200);
    });
    await expectRevoked(device, adminId, id);
    await expect(operator.getByText("Device revoked.", { exact: true })).toBeVisible();
    await expect(operator.getByRole("heading", { name: "Your devices", exact: true })).toBeFocused();
    for (const page of [memberPage, developerPage, operator]) await expect(entry(page, name)).toHaveCount(0);
    expect((await peer.get(detail(id))).status()).toBe(404);
  } finally {
    await Promise.allSettled(contexts.map((context) => context.close()));
    try {
      await device?.stop();
    } finally {
      rmSync(workspace, { recursive: true, force: true });
      await Promise.all(clients.map((client) => client.dispose()));
    }
  }
});
