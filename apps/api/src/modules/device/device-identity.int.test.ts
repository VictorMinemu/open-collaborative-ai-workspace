import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { deviceEnrollments, devices } from "@ocw/db";
import {
  type DeviceEnrollmentChallenge,
  type DeviceProofChallenge,
  type DeviceRecoveryChallenge,
  deviceProofBytes,
} from "@ocw/protocol";
import { eq } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { eventually } from "../../testing-device";
import { seedDeviceReferences } from "../../testing-device-references";
import { invite } from "../../testing-workzone";
import { type DeviceBinding, recoverDeviceIdentity, type SupersededIdentity } from "./device-identity";
import { type VerifiedEnrollmentProof, verifyEnrollmentProof, verifyRecoveryProof } from "./device-proof";
import { enrollWithCodeHash } from "./enroll";

let stack: TestStack;
let su: pg.Client;
let organizationId: string;
let ownerUserId: string;
let other: string;
const core = () => stack.built.core;
const clientId = "ocw-runtime";

beforeAll(async () => {
  stack = await startTestStack();
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  const admin = new TestClient(stack.baseUrl);
  const setup = await admin.request("POST", "/api/v1/setup", {
    token: TEST_SETUP_TOKEN,
    name: "Approver",
    email: "admin@example.test",
    password: "a-test-only-password",
    orgName: "Identity fixtures",
  });
  expect(setup.status).toBe(200);
  organizationId = (setup.body!.organization as { id: string }).id;
  ownerUserId = (await invite(stack, admin, "owner@example.test", "Owner", "developer")).userId;
  other = (await invite(stack, admin, "other@example.test", "Peer", "developer")).userId;
}, 180_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

function keypair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const { x } = publicKey.export({ format: "jwk" });
  if (!x) throw new Error("missing synthetic public key");
  return {
    publicKey: x,
    privateKey,
    fingerprint: createHash("sha256").update(Buffer.from(x, "base64url")).digest("hex"),
  };
}

const header = () => ({
  version: 1 as const,
  algorithm: "Ed25519" as const,
  audience: "ocw-device" as const,
  origin: new URL(core().env.OCW_PUBLIC_API_URL).origin,
  organizationId,
  ownerUserId,
  clientId,
  challengeId: randomUUID(),
  nonce: randomBytes(32).toString("base64url"),
  approvalId: randomUUID(),
  expiresAt: Date.now() + 60_000,
});

type Key = ReturnType<typeof keypair>;
type Intent =
  | { purpose: "new" }
  | { purpose: "upgrade"; deviceId: string }
  | { purpose: "replace_lost_key"; deviceId: string; generation: number; oldFingerprint: string };
function signature(challenge: DeviceProofChallenge, key: Key) {
  return {
    version: 1,
    algorithm: "Ed25519",
    signature: sign(null, deviceProofBytes(challenge), key.privateKey).toString("base64url"),
  };
}
function prove(challenge: DeviceEnrollmentChallenge, key: Key) {
  const proof = verifyEnrollmentProof(challenge, key.publicKey, signature(challenge, key));
  if (!proof) throw new Error("synthetic proof failed");
  return proof;
}
async function approve(intent: Intent = { purpose: "new" }, key = keypair()) {
  const h = header(),
    codeHash = createHash("sha256").update(randomUUID()).digest("hex");
  const challenge: DeviceEnrollmentChallenge = {
    ...h,
    fingerprint: key.fingerprint,
    ...(intent.purpose === "new"
      ? { ...intent, enrollmentId: h.approvalId, generation: 1 as const }
      : intent.purpose === "upgrade"
        ? { ...intent, generation: 1 as const }
        : { ...intent, nextGeneration: intent.generation + 1 }),
  };
  await core().db.withTenant({ organizationId, userId: ownerUserId }, async (tx) => {
    await tx.insert(deviceEnrollments).values({
      codeHash,
      organizationId,
      userId: ownerUserId,
      intent: intent.purpose,
      clientId,
      approvalId: h.approvalId,
      candidateFingerprint: key.fingerprint,
      expiresAt: new Date(h.expiresAt).toISOString(),
      targetDeviceId: intent.purpose === "new" ? null : intent.deviceId,
      expectedGeneration:
        intent.purpose === "new" ? null : intent.purpose === "upgrade" ? 0 : intent.generation,
      currentFingerprint: intent.purpose === "replace_lost_key" ? intent.oldFingerprint : null,
    });
  });
  return { codeHash, key, proof: prove(challenge, key) };
}

function bind(
  a: { codeHash: string; proof: VerifiedEnrollmentProof },
  onSuperseded?: (v: SupersededIdentity) => Promise<void>,
) {
  return enrollWithCodeHash(core(), a.codeHash, {
    ...options,
    via: "signed",
    proof: a.proof,
    ...(onSuperseded ? { onSuperseded } : {}),
  });
}

function recover(binding: DeviceBinding, key: Key, extra: Partial<DeviceRecoveryChallenge> = {}) {
  const challenge: DeviceRecoveryChallenge = {
    ...header(),
    purpose: "recovery",
    deviceId: binding.deviceId,
    approvalId: binding.recoveryId,
    generation: binding.generation,
    fingerprint: key.fingerprint,
    ...extra,
  };
  const proof = verifyRecoveryProof(challenge, key.publicKey, signature(challenge, key));
  if (!proof) throw new Error("synthetic recovery proof failed");
  return recoverDeviceIdentity(core(), proof);
}

const invalid = async (work: Promise<unknown>) => {
  const code = await work.then(
    () => null,
    (err: unknown) => (err && typeof err === "object" && "code" in err ? err.code : "unexpected"),
  );
  expect(code).toBe("invalid_grant");
};
const replace = (bound: DeviceBinding, previous: Key) =>
  approve({
    purpose: "replace_lost_key",
    deviceId: bound.deviceId,
    generation: bound.generation,
    oldFingerprint: previous.fingerprint,
  });
const activations = async (id: string) =>
  (
    await su.query(
      "select actor_kind, actor_id, user_id, result, metadata, resource_id from app.audit_events where device_id=$1 and action='device.identity_bound' order by occurred_at",
      [id],
    )
  ).rows;

const options = { name: "Fixture", platform: "linux" as const };
const state = (deviceId: string) =>
  core().db.withTenant(
    { organizationId },
    async (tx) => (await tx.select().from(devices).where(eq(devices.id, deviceId)))[0],
  );
const consumed = (codeHash: string) =>
  core().db.withTenant(
    { organizationId },
    async (tx) =>
      !!(
        await tx
          .select({ value: deviceEnrollments.consumedAt })
          .from(deviceEnrollments)
          .where(eq(deviceEnrollments.codeHash, codeHash))
      )[0]?.value,
  );

it("binds a valid candidate once without issuing a bearer or copying credentials to audit", async () => {
  const a = await approve();
  const result = await enrollWithCodeHash(core(), a.codeHash, { ...options, via: "signed", proof: a.proof });
  expect("deviceToken" in result).toBe(false);
  expect(result).toEqual({
    deviceId: expect.any(String),
    organizationId,
    generation: 1,
    recoveryId: a.proof.challenge.approvalId,
  });
  const row = await state(result.deviceId);
  expect(row?.identityState).toBe("bound");
  expect(row?.publicKey === a.key.publicKey).toBe(true);
  expect(row?.keyFingerprint === a.key.fingerprint).toBe(true);
  expect(row?.tokenHash).toBeNull();
  expect(await consumed(a.codeHash)).toBe(true);
  expect(await activations(result.deviceId)).toEqual([
    {
      actor_kind: "user",
      actor_id: ownerUserId,
      user_id: ownerUserId,
      result: "success",
      resource_id: result.deviceId,
      metadata: { intent: "new", generation: 1 },
    },
  ]);
});

it("cannot consume a signed enrollment through the legacy bearer path", async () => {
  const a = await approve();
  // @ts-expect-error Retired callers cannot submit this shape even before runtime validation.
  const accepted = await enrollWithCodeHash(core(), a.codeHash, { ...options, via: "device_code" }).then(
    () => true,
    () => false,
  );
  expect(accepted).toBe(false);
  expect(await consumed(a.codeHash)).toBe(false);
});

it("has exactly one winner for one enrollment and never treats copied or changed proof objects as authority", async () => {
  const a = await approve();
  await invalid(bind({ ...a, proof: { ...a.proof } }));
  const proof = a.proof.challenge;
  for (const mismatch of [
    { clientId: "different" },
    { approvalId: randomUUID() },
    { ownerUserId: other },
    { organizationId: randomUUID() },
    { origin: "https://other.example.test" },
  ]) {
    await invalid(bind({ ...a, proof: prove({ ...proof, ...mismatch }, a.key) }));
  }
  const changed = keypair();
  await invalid(bind({ ...a, proof: prove({ ...proof, fingerprint: changed.fingerprint }, changed) }));
  expect(await consumed(a.codeHash)).toBe(false);
  const results = await Promise.allSettled([bind(a), bind(a)]);
  const winners = results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  expect(winners.length).toBe(1);
  expect(await activations(winners[0]!.deviceId)).toHaveLength(1);
  await invalid(bind(a));
});

it("leaves a second approval unclaimed if its candidate key already belongs to a device", async () => {
  const a = await approve();
  const active = await bind(a);
  const duplicate = await approve({ purpose: "new" }, a.key);
  await invalid(bind(duplicate));
  expect(await consumed(duplicate.codeHash)).toBe(false);
  expect(await recover(active, a.key)).toEqual(active);
  expect(await activations(active.deviceId)).toHaveLength(1);
});

it("rechecks a verified proof's deadline even when the enrollment is still live", async () => {
  const a = await approve();
  const challenge = { ...a.proof.challenge, expiresAt: Date.now() - 1000 };
  const proof = verifyEnrollmentProof(
    challenge,
    a.key.publicKey,
    signature(challenge, a.key),
    challenge.expiresAt - 1,
  );
  if (!proof) throw new Error("expected a receipt just before expiry");
  await invalid(bind({ codeHash: a.codeHash, proof }));
  expect(await consumed(a.codeHash)).toBe(false);
  expect((await bind(a)).generation).toBe(1);
});

it("rejects stale membership, permission, expiry, and attempts to attach a key with legacy approval", async () => {
  const a = await approve();
  const deny = await su.query(
    "insert into app.permission_rules (organization_id,subject_kind,subject_id,permission,effect) values ($1,'user',$2,'device.pair','deny') returning id",
    [organizationId, ownerUserId],
  );
  try {
    await invalid(bind(a));
    expect(await consumed(a.codeHash)).toBe(false);
  } finally {
    await su.query("delete from app.permission_rules where id=$1", [deny.rows[0].id]);
  }
  await su.query("update app.org_members set deactivated_at=now() where organization_id=$1 and user_id=$2", [
    organizationId,
    ownerUserId,
  ]);
  try {
    await invalid(bind(a));
    expect(await consumed(a.codeHash)).toBe(false);
  } finally {
    await su.query("update app.org_members set deactivated_at=null where organization_id=$1 and user_id=$2", [
      organizationId,
      ownerUserId,
    ]);
  }
  await su.query("update app.device_enrollments set expires_at=now() where code_hash=$1", [a.codeHash]);
  await invalid(bind(a));
  expect(await consumed(a.codeHash)).toBe(false);

  const codeHash = randomUUID();
  await su.query(
    "insert into app.device_enrollments (organization_id,user_id,code_hash,expires_at) values ($1,$2,$3,now()+interval '5 minutes')",
    [organizationId, ownerUserId, codeHash],
  );
  await invalid(bind({ ...a, codeHash }));
  expect(await consumed(codeHash)).toBe(false);
});

async function withReferences() {
  const id = randomUUID();
  const oldHash = createHash("sha256").update(randomUUID()).digest("hex");
  await su.query(
    "insert into app.devices (id,organization_id,owner_user_id,name,platform,token_hash) values ($1,$2,$3,'Original','linux',$4)",
    [id, organizationId, ownerUserId, oldHash],
  );
  const read = await seedDeviceReferences(su, id, organizationId, ownerUserId, other);
  return { id, oldHash, read };
}

it("upgrades in place, replaces only the approved current generation and permits read-only same-key recovery", async () => {
  const { id, oldHash, read } = await withReferences();
  const before = await read();
  expect(before).toHaveLength(1);
  expect(core().db.lookups).not.toHaveProperty("deviceByTokenHash");
  expect((await state(id))?.tokenHash === oldHash).toBe(true);
  const a = await approve({ purpose: "upgrade", deviceId: id });
  const bound = await bind(a);
  expect(bound).toMatchObject({ deviceId: id, generation: 1 });
  expect((await state(id))?.name).toBe("Original");
  expect((await state(id))?.tokenHash).toBeNull();
  expect(await read()).toEqual(before);
  expect(await recover(bound, a.key)).toEqual(bound);
  await invalid(bind(await approve({ purpose: "upgrade", deviceId: id })));
  await invalid(recover(bound, keypair()));
  await invalid(recover(bound, a.key, { clientId: "other" }));
  const connectionId = randomUUID();
  await su.query("update app.devices set current_connection_id=$2 where id=$1", [id, connectionId]);

  const b = await replace(bound, a.key);
  const afterCommit: SupersededIdentity[] = [];
  const next = await bind(b, async (old) => {
    if ((await state(id))?.keyGeneration === 2) afterCommit.push(old);
  });
  expect(next).toStrictEqual({
    deviceId: id,
    organizationId,
    generation: 2,
    recoveryId: b.proof.challenge.approvalId,
  });
  expect(afterCommit).toEqual([{ organizationId, deviceId: id, generation: 1, connectionId }]);
  const snapshot = await state(id);
  expect(snapshot?.publicKey === b.key.publicKey).toBe(true);
  expect(snapshot?.currentConnectionId).toBeNull();
  expect(snapshot?.tokenHash).toBeNull();
  await invalid(recover(bound, a.key));
  await invalid(recover(next, a.key));
  await invalid(recover(next, b.key, { approvalId: bound.recoveryId }));
  expect(await recover(next, b.key)).toEqual(next);
  expect(await state(id)).toEqual(snapshot);
  expect(await activations(id)).toHaveLength(2);
  expect(await read()).toEqual(before);
});

it("serializes two approved replacements of the same generation", async () => {
  const first = await approve();
  const bound = await bind(first);
  const candidates = await Promise.all([replace(bound, first.key), replace(bound, first.key)]);
  const results = await Promise.allSettled(candidates.map((a) => bind(a)));
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  const won = results[0]?.status === "fulfilled" ? 0 : 1;
  const candidate = candidates[won]!;
  const next = await state(bound.deviceId);
  expect(next?.publicKey === candidate.key.publicKey).toBe(true);
  expect(next?.keyGeneration).toBe(2);
  expect(await consumed(candidate.codeHash)).toBe(true);
  expect(await consumed(candidates[1 - won]!.codeHash)).toBe(false);
  expect(await activations(bound.deviceId)).toHaveLength(2);
});

it("will not replace another owner's, revoked, changed or mismatched device", async () => {
  const first = await approve();
  const bound = await bind(first);
  const a = await replace(bound, first.key);
  const challenge = a.proof.challenge;
  if (challenge.purpose !== "replace_lost_key") throw new Error("wrong fixture");
  for (const extra of [
    { deviceId: randomUUID() },
    { ownerUserId: other },
    { organizationId: randomUUID() },
    { generation: 2, nextGeneration: 3 },
    { oldFingerprint: keypair().fingerprint },
    { clientId: "different" },
  ]) {
    await invalid(bind({ ...a, proof: prove({ ...challenge, ...extra }, a.key) }));
  }
  const changed = keypair();
  await invalid(bind({ ...a, proof: prove({ ...challenge, fingerprint: changed.fingerprint }, changed) }));
  const wrongIntent: DeviceEnrollmentChallenge = {
    ...header(),
    purpose: "upgrade",
    generation: 1,
    deviceId: bound.deviceId,
    approvalId: challenge.approvalId,
    fingerprint: a.key.fingerprint,
  };
  await invalid(bind({ ...a, proof: prove(wrongIntent, a.key) }));
  expect(await consumed(a.codeHash)).toBe(false);
  expect((await state(bound.deviceId))?.publicKey === first.key.publicKey).toBe(true);
  await su.query("update app.devices set revoked_at=now() where id=$1", [bound.deviceId]);
  await invalid(bind(a));
  await invalid(recover(bound, first.key));
  expect(await consumed(a.codeHash)).toBe(false);
});

it("rechecks a revocation that commits while binding waits on the live row", async () => {
  const first = await approve();
  const bound = await bind(first);
  const a = await replace(bound, first.key);
  await su.query("begin");
  let outcome: Promise<boolean> | undefined;
  try {
    await su.query("update app.devices set revoked_at=now() where id=$1", [bound.deviceId]);
    outcome = bind(a).then(
      () => true,
      () => false,
    );
    await eventually(async () => {
      const result = await su.query(
        "select exists (select 1 from pg_locks where not granted and pg_backend_pid() = any(pg_blocking_pids(pid))) as blocked",
      );
      return result.rows[0].blocked === true;
    });
    await su.query("commit");
  } finally {
    await su.query("rollback");
    await outcome;
  }
  expect(await outcome).toBe(false);
  expect(await consumed(a.codeHash)).toBe(false);
  expect((await state(bound.deviceId))?.keyGeneration).toBe(1);
  expect(await activations(bound.deviceId)).toHaveLength(1);
});

it("rolls back the identity, consumed claim, audit and dismissal when the real audit insert fails", async () => {
  const first = await approve();
  const bound = await bind(first);
  const a = await replace(bound, first.key);
  await su.query("update app.devices set current_connection_id=$2 where id=$1", [
    bound.deviceId,
    randomUUID(),
  ]);
  const original = await state(bound.deviceId);
  const callbacks: SupersededIdentity[] = [];
  await su.query(
    "alter table app.audit_events add constraint fixture_deny_activation check (action <> 'device.identity_bound') not valid",
  );
  try {
    const success = await bind(a, async (old) => {
      callbacks.push(old);
    }).then(
      () => true,
      () => false,
    );
    expect(success).toBe(false);
  } finally {
    await su.query("alter table app.audit_events drop constraint fixture_deny_activation");
  }
  expect(callbacks).toHaveLength(0);
  expect(await state(bound.deviceId)).toEqual(original);
  expect(await consumed(a.codeHash)).toBe(false);
  expect(await activations(bound.deviceId)).toHaveLength(1);
  const retry = await bind(a);
  expect(retry.generation).toBe(2);
});
