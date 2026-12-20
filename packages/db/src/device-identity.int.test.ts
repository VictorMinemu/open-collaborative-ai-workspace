import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createTenantDb, type TenantDb } from "./tenant";
import { startTestDatabase, type TestDatabase } from "./testing";

let db: TenantDb;
let test: TestDatabase;
const alpha = { organizationId: randomUUID(), userId: randomUUID() };
const beta = { organizationId: randomUUID(), userId: randomUUID() };

beforeAll(async () => {
  test = await startTestDatabase();
  db = createTenantDb(test.appUrl);
  const seed = new pg.Client({ connectionString: test.migratorUrl });
  await seed.connect();
  try {
    for (const { organizationId, userId } of [alpha, beta]) {
      await seed.query("insert into auth.organization (id,name,slug) values ($1, 'Test', $2)", [
        organizationId,
        organizationId,
      ]);
      await seed.query("insert into auth.user (id,name,email) values ($1, 'Owner', $2)", [
        userId,
        `${userId}@example.test`,
      ]);
      await seed.query(
        "insert into app.org_members (organization_id,user_id,display_name,role) values ($1,$2,'Owner','developer')",
        [organizationId, userId],
      );
    }
  } finally {
    await seed.end();
  }
}, 180_000);

afterAll(async () => {
  await db?.close();
  await test?.stop();
});

function key() {
  const { x } = generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" });
  if (!x) throw new Error("missing synthetic public key");
  return {
    publicKey: x,
    fingerprint: createHash("sha256").update(Buffer.from(x, "base64url")).digest("hex"),
  };
}

// Check the actual PostgreSQL failure. Keep driver parameters out of test output.
async function rejected(work: Promise<unknown>, expected = "23514") {
  const code = await work.then(
    () => null,
    (err: unknown) => {
      const cause = err instanceof Error ? (err.cause ?? err) : err;
      return cause && typeof cause === "object" && "code" in cause ? cause.code : "unexpected";
    },
  );
  expect(code).toBe(expected);
}

const query = (statement: ReturnType<typeof sql>, tenant = alpha) =>
  db.withTenant(tenant, async (tx) => (await tx.execute(statement)).rows);

function device(
  options: Partial<{
    id: string;
    org: string;
    owner: string;
    state: string;
    token: string | null;
    publicKey: string | null;
    fingerprint: string | null;
    generation: number;
    recovery: string | null;
    connection: string | null;
  }> = {},
) {
  const d = {
    id: randomUUID(),
    org: alpha.organizationId,
    owner: alpha.userId,
    state: "bound",
    token: null,
    ...key(),
    generation: 1,
    recovery: randomUUID(),
    connection: null,
    ...options,
  };
  return sql`insert into app.devices (id,organization_id,owner_user_id,name,platform,identity_state,
     token_hash,public_key,key_fingerprint,key_generation,enrollment_recovery_id,current_connection_id)
     values (${d.id},${d.org},${d.owner},'Fixture','linux',${d.state},${d.token},${d.publicKey},
     ${d.fingerprint},${d.generation},${d.recovery},${d.connection})
     returning identity_state, key_generation, token_hash is null as signed_only`;
}

it("chains exactly one identity migration after the reconciled usage snapshot", () => {
  const snapshot = (name: string) =>
    JSON.parse(readFileSync(new URL(`../drizzle/${name}/snapshot.json`, import.meta.url), "utf8")) as {
      id: string;
      prevIds: string[];
    };
  const parent = snapshot("20261216073900_chat_meetings_usage");
  const next = snapshot("20261216080000_device_identity");
  expect(next.prevIds).toEqual([parent.id]);
  expect(next.id).not.toBe(parent.id);
});

it("retains legacy rows, including revocation, and never makes an unbound device a signed device", async () => {
  const legacy = randomUUID();
  await query(sql`insert into app.devices (id, organization_id,owner_user_id,name,platform,token_hash,revoked_at)
     values (${legacy},${alpha.organizationId},${alpha.userId},'Pre-upgrade','linux',${randomUUID()},now())`);
  expect(
    await query(sql`select identity_state, key_generation, public_key, key_fingerprint, enrollment_recovery_id,
    current_connection_id, revoked_at is not null as revoked from app.devices where id=${legacy}`),
  ).toEqual([
    {
      identity_state: "unbound",
      key_generation: 0,
      public_key: null,
      key_fingerprint: null,
      enrollment_recovery_id: null,
      current_connection_id: null,
      revoked: true,
    },
  ]);
  await rejected(query(sql`update app.devices set key_generation = 1 where id=${legacy}`));
  await rejected(query(sql`update app.devices set token_hash = null where id=${legacy}`));
});

it("accepts only complete signed identities and unique active key, connection and recovery references", async () => {
  const signed = key(),
    connection = randomUUID(),
    recovery = randomUUID();
  expect(await query(device({ ...signed, connection, recovery }))).toEqual([
    { identity_state: "bound", key_generation: 1, signed_only: true },
  ]);
  for (const invalid of [
    { state: "unbound" },
    { state: "unknown" },
    { generation: 0 },
    { generation: -1 },
    { token: randomUUID() },
    { publicKey: null },
    { fingerprint: null },
    { fingerprint: "x".repeat(64) },
    { publicKey: signed.publicKey, fingerprint: key().fingerprint },
  ])
    await rejected(query(device(invalid)));
  for (const duplicate of [signed, { connection }, { recovery }])
    await rejected(query(device(duplicate)), "23505");
});

function enrollment(
  overrides: Partial<{
    owner: string;
    org: string;
    intent: string;
    target: string | null;
    expected: number | null;
    current: string | null;
    candidate: string | null;
    client: string | null;
    approval: string | null;
  }> = {},
) {
  const a = {
    org: alpha.organizationId,
    owner: alpha.userId,
    intent: "new",
    target: null,
    expected: null,
    current: null,
    candidate: key().fingerprint,
    client: "ocw-runtime",
    approval: randomUUID(),
    ...overrides,
  };
  return sql`insert into app.device_enrollments (organization_id,user_id,code_hash,intent,approval_id,client_id,
    target_device_id,expected_generation,current_fingerprint,candidate_fingerprint,expires_at)
    values (${a.org},${a.owner},${randomUUID()},${a.intent},${a.approval},${a.client},${a.target},${a.expected},
      ${a.current},${a.candidate},now()+interval '5 min') returning intent`;
}

it("requires exact signed intents, keeps prior requests isolated and prevents partial key replacement", async () => {
  expect(db.lookups).not.toHaveProperty("deviceByTokenHash");
  const lookup = await db.pool.query(`
    select to_regprocedure('app.lookup_device_token(text)') as retired,
           has_function_privilege(current_user, 'app.lookup_device_enrollment(text)', 'EXECUTE') as enroll`);
  expect(lookup.rows).toEqual([{ retired: null, enroll: true }]);
  const codeHash = randomUUID();
  await query(sql`insert into app.device_enrollments (code_hash,organization_id,user_id,expires_at)
    values (${codeHash},${alpha.organizationId},${alpha.userId}, now()+interval '1 min')`);
  expect(await db.lookups.deviceEnrollmentByCodeHash(codeHash)).toMatchObject({ ...alpha, consumedAt: null });
  expect(await db.lookups.deviceEnrollmentByCodeHash(randomUUID())).toBeNull();
  const target = randomUUID(),
    current = key();
  await query(device({ id: target, ...current }));
  const replace = { intent: "replace_lost_key", target, expected: 1, current: current.fingerprint };
  const approval = randomUUID();
  expect(await query(enrollment({ approval }))).toEqual([{ intent: "new" }]);
  await rejected(query(enrollment({ approval })), "23505");
  expect(await query(enrollment(replace))).toEqual([{ intent: "replace_lost_key" }]);
  const legacy = randomUUID(),
    legacyHash = randomUUID();
  await query(sql`insert into app.devices (id,organization_id,owner_user_id,name,platform,token_hash)
    values (${legacy},${alpha.organizationId},${alpha.userId},'Legacy','linux',${legacyHash})`);
  // ADR-0104 transition lookup: ids of an unbound live device only, never a bound one.
  expect(await db.lookups.legacyDeviceByTokenHash(legacyHash)).toEqual({
    deviceId: legacy,
    organizationId: alpha.organizationId,
    ownerUserId: alpha.userId,
  });
  expect(await db.lookups.legacyDeviceByTokenHash(randomUUID())).toBeNull();
  expect(await query(enrollment({ intent: "upgrade", target: legacy, expected: 0 }))).toEqual([
    { intent: "upgrade" },
  ]);
  for (const invalid of [
    { intent: "legacy" },
    { intent: "unknown" },
    { target },
    { expected: 0 },
    { intent: "upgrade" },
    { intent: "upgrade", target: legacy, expected: 1 },
    { ...replace, target: null },
    { ...replace, expected: null },
    { ...replace, expected: 0 },
    { ...replace, current: null },
    { ...replace, current: "invalid" },
    { ...replace, candidate: null },
    { ...replace, candidate: current.fingerprint },
    { ...replace, client: null },
    { ...replace, client: "bad client" },
    { ...replace, approval: null },
  ])
    await rejected(query(enrollment(invalid)));
});

it("enforces tenant and owner references as ocw_app and rolls the full transaction back", async () => {
  const id = randomUUID();
  await query(device({ id }));
  expect(await query(sql`select current_user`)).toEqual([{ current_user: "ocw_app" }]);
  expect(await query(sql`select id from app.devices where id=${id}`, beta)).toEqual([]);
  expect(
    await query(sql`update app.devices set name='not applied' where id=${id} returning id`, beta),
  ).toEqual([]);
  await rejected(query(device({ org: beta.organizationId, owner: beta.userId })), "42501");
  await rejected(query(enrollment({ org: beta.organizationId, owner: beta.userId })), "42501");
  await rejected(
    query(enrollment({ intent: "upgrade", target: id, expected: 0, owner: beta.userId })),
    "23503",
  );
  await rejected(
    query(
      enrollment({
        intent: "upgrade",
        target: id,
        expected: 0,
        owner: beta.userId,
        org: beta.organizationId,
      }),
      beta,
    ),
    "23503",
  );
  const approval = randomUUID();
  await expect(
    db.withTenant(alpha, async (tx) => {
      await tx.execute(enrollment({ approval }));
      await tx.execute(sql`update app.devices set name='rolled back' where id=${id}`);
      throw new Error("forced rollback");
    }),
  ).rejects.toThrow("forced rollback");
  expect(await query(sql`select name from app.devices where id=${id}`)).toEqual([{ name: "Fixture" }]);
  expect(
    await query(sql`select approval_id from app.device_enrollments where approval_id=${approval}`),
  ).toEqual([]);
});
