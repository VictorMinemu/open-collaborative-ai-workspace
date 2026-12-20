import { createHash, randomUUID } from "node:crypto";
import { NativeBinding } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  installationHandle,
  installationPath,
  mobileUser,
  registerInstallation,
  retirementHandle,
  retirementPath,
  testDevice,
} from "../../testing-native-notices";
import { ok, type SandboxStack, startSandboxStack } from "../../testing-sandbox";

let w: SandboxStack;
beforeAll(async () => {
  w = await startSandboxStack();
}, 180000);
afterAll(async () => {
  await w.stop();
});
const path = installationPath;
it("keeps two current mobile logins independent and never reveals device material to another tenant, an admin or a log", async () => {
  const url = w.stack.baseUrl;
  const one = await mobileUser(url),
    two = await mobileUser(url),
    other = await mobileUser(url, "eve"),
    peer = await mobileUser(url, "alex");
  const device = testDevice();
  expect((await w.sam.request("POST", path + "/register", device)).status).toBe(403);
  const b = await registerInstallation(one, device);
  const b2 = await registerInstallation(two);
  const outside = await registerInstallation(other);
  expect(b.installationId).not.toBe(b2.installationId);
  expect(b.generation).not.toBe(b2.generation);
  expect(b.proof).not.toBe(b.retireProof);
  expect((await ok(other.request("POST", path + "/status", installationHandle(outside)))).active).toBe(true);
  for (const client of [two, peer, other]) {
    expect((await client.request("POST", path + "/register", device)).status).toBe(409);
    expect((await client.request("POST", path + "/status", installationHandle(b))).status).toBe(404);
    expect((await client.request("POST", path + "/revoke", installationHandle(b))).status).toBe(404);
  }
  expect((await w.victor.request("POST", path + "/status", installationHandle(b))).status).toBe(403);
  expect((await ok(one.request("POST", path + "/status", installationHandle(b)))).active).toBe(true);
  const sql = await w.su.query(
    "select i.*,to_jsonb(s) sealed from app.native_installations i join app.secrets s on s.id=i.secret_id where i.id=$1",
    [b.installationId],
  );
  expect(sql.rowCount).toBe(1);
  expect(sql.rows[0].sealed.kind).toBe("native_push");
  expect(sql.rows[0].token_key).not.toBe(createHash("sha256").update(device.token).digest("hex"));
  const audit = await w.su.query("select metadata from app.audit_events where resource_id=$1", [
    b.installationId,
  ]);
  expect(audit.rows.length).toBeGreaterThan(0);
  const stored = JSON.stringify([sql.rows, audit.rows, w.logs]);
  for (const value of [device.token, b.proof, b.retireProof]) expect(stored.includes(value)).toBe(false);
  for (const actor of [
    { organizationId: w.orgA, userId: w.victorId },
    { organizationId: w.orgB, userId: w.eveId },
  ]) {
    const read = await w.stack.built.core.db.withTenant(actor, async (tx) => {
      const { nativeInstallations } = await import("@ocw/db");
      return tx.select({ id: nativeInstallations.id }).from(nativeInstallations);
    });
    expect(read.some((row) => row.id === b.installationId)).toBe(false);
    if (actor.organizationId === w.orgB)
      expect(read.some((row) => row.id === outside.installationId)).toBe(true);
  }
});
it("rotates only with the current proof, invalidates old retirement and retires offline without reauthentication", async () => {
  const one = await mobileUser(w.stack.baseUrl);
  const old = await registerInstallation(one);
  const oldHandle = installationHandle(old);
  const rotate = (changes: Record<string, unknown> = {}) =>
    one.request("POST", path + "/rotate", { ...testDevice(), ...oldHandle, ...changes });
  expect((await rotate({ generation: randomUUID() })).status).toBe(404);
  expect((await rotate({ proof: old.retireProof })).status).toBe(404);
  const pair = await Promise.all([rotate(), rotate()]);
  expect(pair.map((x) => x.status).sort()).toEqual([200, 404]);
  const current = NativeBinding.parse(pair.find((x) => x.status === 200)?.body);
  expect(current.installationId).toBe(old.installationId);
  expect(current.revision).toBe(old.revision + 1);
  expect(current.proof).not.toBe(old.proof);
  const revoke = (data: unknown) => one.request("POST", retirementPath, data, { noCookies: true });
  expect((await revoke(retirementHandle(old))).status).toBe(204);
  expect((await revoke({ ...retirementHandle(current), retireProof: current.proof })).status).toBe(204);
  expect((await ok(one.request("POST", path + "/status", installationHandle(current)))).active).toBe(true);
  for (let i = 0; i < 2; i++) expect((await revoke(retirementHandle(current))).status).toBe(204);
  expect((await one.request("POST", path + "/status", installationHandle(current))).status).toBe(404);
  const retired = (
    await w.su.query(
      "select revoked_at,secret_id,proof_digest,retire_digest from app.native_installations where id=$1",
      [current.installationId],
    )
  ).rows[0];
  expect(retired.revoked_at).not.toBeNull();
  expect(retired).toMatchObject({ secret_id: null, proof_digest: null, retire_digest: null });
});
