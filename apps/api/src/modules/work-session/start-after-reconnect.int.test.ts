import { randomUUID } from "node:crypto";
import { MeResponse, WorkSessionDetail } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { startTestStack, type TestClient, type TestStack } from "../../testing";
import { FakeDevice } from "../../testing-device";
import { setupAdmin } from "../../testing-dictation";
import { deviceBarrier } from "../../testing-work-session-core";
import {
  CLAUDE_CATALOG,
  CODEX_CATALOG,
  connectWithProject,
  createTeamProject,
  grantWorkHost,
  invite,
  linkRepo,
  pairDevice,
  settled,
  shareDevice,
  startSession,
} from "../../testing-workzone";

/**
 * What a session may do does not depend on the moment its start is sent after its device's runtime restarted, on a real
 * PostgreSQL + Redis, the full API and a contracts-level fake device. A server that works only with the company's
 * accounts holds no credential when it starts: its first `capabilities` names no catalog, and the real one follows once
 * the API's `account.sources` arrived (`Daemon.collectCatalogs`, `Daemon.onAccountSources`).
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;
type Command = { id: string; payload: Json };

const root = "/api/v1/work-sessions";
const MODES = ["default", "acceptEdits", "plan", "auto", "fullAccess"];
const HOST = {
  recovery: true,
  host: "service",
  accountPool: 1,
  modelProxy: 1,
  claudeLoggedIn: false,
  permissionModes: MODES,
  fullAccessOptIn: true,
} as const;
let stack: TestStack;
let su: pg.Client;
let admin: TestClient;
let host: TestClient;
let mate: { client: TestClient; userId: string };
let device: FakeDevice;
let token: string;
let deviceId: string;
let projectId: string;

beforeAll(async () => {
  vi.stubEnv("OCW_DEVICE_OFFLINE_GRACE_MS", "300");
  stack = await startTestStack();
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  admin = (await setupAdmin(stack)).client;
  const owner = await invite(stack, admin, "host@reconnect.example.test", "Host", "developer");
  host = owner.client;
  mate = await invite(stack, admin, "mate@reconnect.example.test", "Mate", "developer");
  const organizationId = MeResponse.parse((await host.request("GET", "/api/v1/me")).body).organization.id;
  const policy = await admin.request("PUT", "/api/v1/work-zone-policy", { allowFullAccess: true });
  expect(policy.status, JSON.stringify(policy.body)).toBe(200);
  const account = await admin.request("POST", "/api/v1/account-pool/claude/accounts", {
    label: "Company",
    // Joined at runtime: no credential-shaped literal sits whole in the repository.
    token: ["sk", "ant", "oat01", "A".repeat(48)].join("-"),
  });
  expect(account.status, JSON.stringify(account.body)).toBe(200);

  ({ token, deviceId } = await pairDevice(stack, host, "Company server"));
  ({ device, projectId } = await connectWithProject(
    stack,
    host,
    token,
    { localId: "lp_reconnect", name: "Reconnect" },
    HOST,
  ));
  await reports([CLAUDE_CATALOG]);
  const { unitId } = await createTeamProject(stack, admin, {
    name: "Reconnect team",
    members: [{ userId: owner.userId }, { userId: mate.userId }],
  });
  await linkRepo(stack, { organizationId, unitId, projectId, deviceId, linkedBy: owner.userId });
  await settled(stack, organizationId);
  await shareDevice(host, deviceId, mate.userId, "fullAccess");
  await grantWorkHost(stack, host, { deviceId, projectId, runtime: "claude-code", maxMode: "fullAccess" });
}, 180_000);
afterAll(async () => {
  await device?.close();
  await su?.end();
  await stack?.stop();
  vi.unstubAllEnvs();
});
/** Each test has its own sessions: the ones of the test before are over, and the device offers everything. */
beforeEach(async () => {
  await reports([CLAUDE_CATALOG]);
  await su.query("update app.work_sessions set status='archived' where status<>'archived'");
});

async function reports(catalogs: unknown[], fullAccessOptIn = true) {
  device.capabilities(catalogs, fullAccessOptIn);
  await deviceBarrier(device);
}
const returns = "hashtextextended('work-returns:'||$1,0)";
/** The runtime starts again with no session. `inBetween` runs after its hello and before any start is decided. */
async function restart(inBetween: () => Promise<void>, options: Json = {}) {
  await su.query(`select pg_advisory_lock(${returns})`, [deviceId]);
  try {
    await device.close();
    device = await FakeDevice.connect(stack.baseUrl, token, [], { ...HOST, ...options });
    await deviceBarrier(device);
    await inBetween();
  } finally {
    await su.query(`select pg_advisory_unlock(${returns})`, [deviceId]);
  }
}
const FULL = { worktree: true, permissionMode: "fullAccess", visibility: { kind: "project" } };
const open = () => startSession(mate.client, device, projectId, FULL, { checkout: true });
/** Started, and nobody has written to it: with no conversation to resume, its start asks for the admitted mode exactly. */
async function openUnused() {
  const res = await mate.client.request("POST", root, { projectId, ...FULL });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const id = String(res.body!.id);
  device.ack((await starting(id)).id);
  device.event(id, { type: "session.state", status: "idle" });
  await deviceBarrier(device);
  expect((await session(id)).status).toBe("idle");
  return id;
}
const session = async (id: string) =>
  WorkSessionDetail.parse((await mate.client.request("GET", `${root}/${id}`)).body).session;
const lowered = async (id: string) =>
  (
    await su.query(
      `select action from app.audit_events where session_id=$1
        and (action like '%mode_lowered' or action like '%settings_downgraded' or action like '%dispatch_denied')`,
      [id],
    )
  ).rows.map((r) => r.action as string);
const starting = async (id: string) => (await device.command("session.start", id)) as Command;
/** The end of a session's start, whichever it is. */
const outcome = (id: string) =>
  vi.waitFor(
    async () => {
      const { rows } = await su.query(
        `select status,error,payload->>'permissionMode' as mode from app.device_commands
          where work_session_id=$1 and kind='session.start' order by created_at desc limit 1`,
        [id],
      );
      expect(["sent", "failed"]).toContain(rows[0]?.status);
      return rows[0] as Json;
    },
    { timeout: 10_000 },
  );

describe("a session in Full access whose runtime restarted", () => {
  it.each([
    ["with its conversation", false],
    ["that nobody had written to", true],
  ])("starts in its mode %s, before the device named what it offers", async (_, never) => {
    const id = await (never ? openUnused() : open());
    await restart(() => reports([]));

    expect(await outcome(id)).toEqual({ status: "sent", error: null, mode: "fullAccess" });
    expect((await starting(id)).payload).toMatchObject({ permissionMode: "fullAccess" });
    await reports([CLAUDE_CATALOG]);
    expect(await lowered(id)).toEqual([]);
    expect(await session(id)).toMatchObject({ permissionMode: "fullAccess", lastError: null });
  });

  it("runs a message in its mode when it is sent in between", async () => {
    const id = await open();
    await restart(async () => {});
    const start = await starting(id);
    device.ack(start.id);
    device.event(id, { type: "session.state", status: "idle" });
    await reports([]);
    const sent = await mate.client.request("POST", `${root}/${id}/prompts`, {
      operationId: randomUUID(),
      body: "Rename the parser",
    });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    expect(((await device.command("prompt", id)) as Command).payload).toMatchObject({
      permissionMode: "fullAccess",
    });
    expect(await lowered(id)).toEqual([]);
  });

  it("starts lower when its owner did take Full access away, and Try again gives it back once they allow it", async () => {
    const id = await open();
    const fresh = await openUnused();
    await restart(() => reports([], false), { fullAccessOptIn: false });

    expect(await outcome(id)).toEqual({ status: "sent", error: null, mode: "auto" });
    // What was admitted was a start in Full access: another one is not sent in its place.
    expect(await outcome(fresh)).toEqual({ status: "failed", error: "access_revoked", mode: "auto" });
    await vi.waitFor(async () => expect((await session(fresh)).status).toBe("failed"));
    // It is lowered as a session at work is (ADR-0210).
    expect(await lowered(fresh)).toEqual([
      "work_session.settings_downgraded",
      "work_admission.dispatch_denied",
    ]);

    await reports([CLAUDE_CATALOG]);
    expect((await mate.client.request("POST", `${root}/${fresh}/continue`)).status).toBe(200);
    const again = await starting(fresh);
    expect(again.payload).toMatchObject({ permissionMode: "fullAccess" });
    device.ack(again.id);
    device.event(fresh, { type: "session.state", status: "idle" });
    await deviceBarrier(device);
    expect(await session(fresh)).toMatchObject({
      status: "idle",
      permissionMode: "fullAccess",
      lastError: null,
    });
  });
});

describe("the models a device offers", () => {
  const offered = async () =>
    (await su.query("select runtime_catalog from app.devices where id=$1", [deviceId])).rows[0]
      .runtime_catalog as Json[];
  const runtimes = async () => (await offered()).map((c) => c.runtime as string);

  it("stay while the runtime can run there, and go when it cannot", async () => {
    await reports([]);
    expect(await offered()).toEqual([CLAUDE_CATALOG]);
    // Its own report always wins over the kept one.
    const newer = { ...CLAUDE_CATALOG, runtimeVersion: "2.1.300" };
    await reports([newer, CODEX_CATALOG]);
    // Codex is signed out and no account of the company serves it.
    await reports([]);
    expect(await offered()).toEqual([newer]);

    // The company's last Claude account is gone.
    await su.query("update app.account_pool_accounts set removed_at=now()");
    try {
      await reports([]);
      expect(await runtimes()).toEqual([]);
    } finally {
      await su.query("update app.account_pool_accounts set removed_at=null");
    }
    await reports([CLAUDE_CATALOG]);
    device.send({
      type: "capabilities",
      catalogs: [],
      fullAccessOptIn: true,
      runtimeInfo: [{ id: "claude-code", installed: false, version: null, loggedIn: false }],
    });
    await deviceBarrier(device);
    expect(await runtimes()).toEqual([]);
  });
});
