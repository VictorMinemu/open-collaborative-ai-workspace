import { afterAll, beforeAll, expect, it } from "vitest";
import {
  installationHandle,
  installationPath,
  mobileUser,
  registerInstallation,
  testDevice,
} from "../../testing-native-notices";
import { ok, type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import { retireInactiveDevices } from "./installations";

let w: SandboxStack;
beforeAll(async () => {
  w = await startSandboxStack();
}, 180000);
afterAll(async () => {
  await w.stop();
});
async function current(id: string) {
  const result = await w.su.query(
    "select login_id,secret_id,revoked_at from app.native_installations where id=$1",
    [id],
  );
  expect(result.rowCount).toBe(1);
  return result.rows[0] as { login_id: string; secret_id: string | null; revoked_at: Date | null };
}
async function unavailable(id: string, secret: string | null) {
  expect(secret).toBeTruthy();
  await expect.poll(async () => (await current(id)).revoked_at !== null, { timeout: 8000 }).toBe(true);
  expect((await current(id)).secret_id).toBeNull();
  expect((await w.su.query("select id from app.secrets where id=$1", [secret])).rowCount).toBe(0);
}
it("retires only the signed-out or explicitly revoked login, including its sealed material", async () => {
  const a = await mobileUser(w.stack.baseUrl),
    b = await mobileUser(w.stack.baseUrl);
  const first = await registerInstallation(a),
    second = await registerInstallation(b);
  const old = await current(first.installationId),
    still = await current(second.installationId);
  await ok(a.request("POST", "/api/auth/sign-out", {}));
  await unavailable(first.installationId, old.secret_id);
  expect((await a.request("POST", installationPath + "/register", testDevice())).status).toBe(401);
  expect((await ok(b.request("POST", installationPath + "/status", installationHandle(second)))).active).toBe(
    true,
  );
  await ok(w.sam.request("DELETE", "/api/v1/me/sessions/" + still.login_id));
  await unavailable(second.installationId, still.secret_id);
  expect((await b.request("POST", installationPath + "/status", installationHandle(second))).status).toBe(
    401,
  );
});
it("rejects expired proof even before cleanup, sweeps after restart, and rechecks membership", async () => {
  const a = await mobileUser(w.stack.baseUrl),
    b = await mobileUser(w.stack.baseUrl, "alex");
  const expired = await registerInstallation(a),
    deactivated = await registerInstallation(b);
  const old = await current(expired.installationId),
    member = await current(deactivated.installationId);
  await w.su.query("update app.native_installations set expires_at=now()-interval '1 second' where id=$1", [
    expired.installationId,
  ]);
  expect((await a.request("POST", installationPath + "/status", installationHandle(expired))).status).toBe(
    404,
  );
  await retireInactiveDevices(w.stack.built.core);
  await unavailable(expired.installationId, old.secret_id);
  expect((await current(deactivated.installationId)).revoked_at).toBeNull();
  await ok(w.victor.request("POST", `/api/v1/members/${w.alexId}/deactivate`));
  await unavailable(deactivated.installationId, member.secret_id);
});
it("keeps the Android proof bound to the original app, platform and environment", async () => {
  const client = await mobileUser(w.stack.baseUrl);
  const device = { ...testDevice(), platform: "android", token: "synthetic:" + "a".repeat(144) } as const;
  const response = await client.request("POST", installationPath + "/register", device);
  expect(response.status).toBe(201);
  const { NativeBinding } = await import("@ocw/contracts");
  const b = NativeBinding.parse(response.body);
  const handle = installationHandle(b);
  expect(
    (await client.request("POST", installationPath + "/rotate", { ...handle, ...testDevice() })).status,
  ).toBe(404);
  for (let i = 0; i < 2; i++) await ok(client.request("POST", installationPath + "/revoke", handle));
  expect((await client.request("POST", installationPath + "/status", handle)).status).toBe(404);
});
