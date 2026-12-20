import pg from "pg";
import { afterAll, beforeAll, expect, vi } from "vitest";
import { TEST_SETUP_TOKEN, TestClient } from "../../testing";
import { eventually, FakeDevice } from "../../testing-device";
import { changeDevice, type DeviceChange } from "../../testing-device-change";
import { type DeviceReplicas, startDeviceReplicas } from "../../testing-device-replicas";
import { pairDevice } from "../../testing-workzone";
import { holdFrame } from "../device/testing-frame-order";

export function poolEnvironment() {
  let stack: DeviceReplicas;
  let sql: pg.Client;
  let admin: TestClient;
  let org: string;
  beforeAll(async () => {
    stack = await startDeviceReplicas();
    sql = new pg.Client({ connectionString: stack.db.superuserUrl });
    await sql.connect();
    admin = new TestClient(stack.baseUrl);
    const setup = await admin.request("POST", "/api/v1/setup", {
      token: TEST_SETUP_TOKEN,
      name: "Ada",
      email: "ada@example.test",
      password: "correct-horse-battery",
      orgName: "Pool test",
    });
    expect(setup.status).toBe(200);
    org = (setup.body as { organization: { id: string } }).organization.id;
  }, 60_000);
  afterAll(async () => {
    await sql?.end();
    await stack?.stop();
  }, 60_000);
  return async (change: DeviceChange) => {
    const options = { host: "service" as const, accountPool: 1 as const };
    const paired = await pairDevice(stack, admin, `Server ${change}`);
    const { deviceId } = paired;
    const device = await FakeDevice.connect(stack.baseUrl, paired.token, undefined, options);
    let other: FakeDevice | undefined;
    await eventually(
      async () =>
        (await sql.query("select status from app.devices where id=$1", [deviceId])).rows[0]?.status ===
        "online",
    );
    const core = stack.built.core;
    const handler = stack.built.deviceHub.accountHandler!;
    const signal = vi.spyOn(core.realtime, "publishEphemeral");
    async function snapshot() {
      const accounts = await sql.query(
        "select id, slot_id, usage, credential_state, removed_at from app.account_pool_accounts where device_id=$1 order by id",
        [deviceId],
      );
      const audit = await sql.query(
        "select id from app.audit_events where device_id=$1 and action like 'account_pool.%' order by id",
        [deviceId],
      );
      return {
        accounts: accounts.rows,
        audit: audit.rows,
        signals: signal.mock.calls.filter(([, type]) => type.startsWith("account_pool.")).length,
      };
    }
    const gate = holdFrame();
    return {
      stack,
      device,
      deviceId,
      admin,
      org,
      core,
      handler,
      sql,
      snapshot,
      gate,
      async replace() {
        other = await changeDevice(stack, admin, paired, change, options);
      },
      async close() {
        gate.release();
        signal.mockRestore();
        await other?.close();
        await device.close();
      },
    };
  };
}
