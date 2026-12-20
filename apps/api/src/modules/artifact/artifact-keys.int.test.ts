import { createHash, randomBytes, randomUUID } from "node:crypto";
import { auditEvents, createTenantDb, secrets, type TenantCtx, type Tx } from "@ocw/db";
import { startTestDatabase } from "@ocw/db/testing";
import { eq } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createEnvFileSecretStore } from "../../lib/secret-store";
import { encryptArtifact, startArtifactStorage } from "../../testing-artifact-storage";
import { createAuditService } from "../audit";
import { createSecretsService } from "../secrets";
import { createSessionArtifactKeys } from "./artifact-keys";
import {
  createSessionArtifactStorage,
  type SessionArtifactScope,
  sessionArtifactAad,
  sessionArtifactKeyAad,
} from "./session-storage";

let database: Awaited<ReturnType<typeof startTestDatabase>>;
const actor = { organizationId: randomUUID(), userId: randomUUID() };
const other = { organizationId: randomUUID(), userId: randomUUID() };
const colleague = { ...actor, userId: randomUUID() };
beforeAll(async () => {
  database = await startTestDatabase();
  const seed = new pg.Client({ connectionString: database.migratorUrl });
  try {
    await seed.connect();
    for (const member of [actor, other, colleague]) {
      await seed.query(
        "insert into auth.organization(id,name,slug) values($1,'Fixture',$2) on conflict do nothing",
        [member.organizationId, `org-${member.organizationId}`],
      );
      await seed.query("insert into auth.user(id,name,email) values($1,'Fixture',$2)", [
        member.userId,
        `${member.userId}@example.test`,
      ]);
      await seed.query(
        "insert into app.org_members(organization_id,user_id,display_name,role) values($1,$2,'Fixture','standard')",
        [member.organizationId, member.userId],
      );
    }
  } finally {
    await seed.end();
  }
});
afterAll(async () => {
  await database?.stop();
});

it("refuses direct reopening of an artifact seal by another actor in the same tenant", async () => {
  const db = createTenantDb(database.appUrl);
  const key = randomBytes(32);
  const data = randomBytes(32);
  const service = createSecretsService({ key, audit: createAuditService() });
  const aad = randomUUID();
  try {
    const ref = await db.withTenant(actor, (tx) =>
      service.putSealed(tx, {
        name: "Session artifact",
        kind: "session_artifact_key",
        value: data.toString("base64"),
        aad,
      }),
    );
    const opens = (userId: string) =>
      db.withTenant({ ...actor, userId }, async (tx) => {
        const opened = await service.revealSealed(tx, ref, aad);
        return opened === data.toString("base64");
      });
    expect(await opens(actor.userId)).toBe(true);
    await expect(opens(colleague.userId)).rejects.toThrow();
    await expect(db.withTenant(actor, (tx) => service.revealSealed(tx, ref, randomUUID()))).rejects.toThrow();
    await expect(
      db.withTenant(actor, (tx) => service.replaceSealed(tx, ref, randomUUID(), aad)),
    ).rejects.toThrow();
    await db.withTenant(colleague, (tx) => service.remove(tx, ref, "session_artifact_key"));
    await db.withTenant(actor, (tx) => service.remove(tx, ref));
    expect(await opens(actor.userId)).toBe(true);
    await db.withTenant(actor, (tx) => service.remove(tx, ref, "session_artifact_key"));
  } finally {
    data.fill(0);
    key.fill(0);
    await db.close();
  }
});

type Fixture = Awaited<ReturnType<typeof startArtifactStorage>>;
const digest = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
const purpose = "session_artifact_key";
const refused = "Protected session artifact unavailable";
function scopeFor(input: Uint8Array): SessionArtifactScope {
  return {
    organizationId: actor.organizationId,
    sessionId: randomUUID(),
    transferId: randomUUID(),
    sizeBytes: input.byteLength,
    sha256: digest(input),
  };
}
function service(fixture: Fixture, root: Buffer) {
  const db = createTenantDb(database.appUrl);
  const store = createEnvFileSecretStore({ OCW_ENCRYPTION_KEY: root.toString("base64") });
  const key = Buffer.from(store.resolveSync({ provider: "env", key: "OCW_ENCRYPTION_KEY" }), "base64");
  const custody = createSecretsService({ key, store, audit: createAuditService() });
  const access = <T>(
    fn: (
      storage: NonNullable<ReturnType<typeof createSessionArtifactStorage>>,
      keys: ReturnType<typeof createSessionArtifactKeys>,
      tx: Tx,
    ) => Promise<T>,
    who: TenantCtx = actor,
    owner = actor.userId,
  ) =>
    db.withTenant(who, async (tx) => {
      const keys = createSessionArtifactKeys(tx, custody, owner);
      const storage = createSessionArtifactStorage(fixture.env, fixture.secrets, {
        mode: "encrypted_only",
        maxBytes: 1024,
        keys,
      });
      if (!storage) throw Error("Missing test storage");
      return fn(storage, keys, tx);
    });
  return {
    db,
    custody,
    access,
    async close() {
      key.fill(0);
      await db.close();
    },
  };
}

it("uses reserved object identities and a durable sealed reference after service restart", async () => {
  const fixture = await startArtifactStorage();
  const root = randomBytes(32);
  let server = service(fixture, root);
  const input = randomBytes(96),
    scope = scopeFor(input);
  const stagingId = randomUUID(),
    candidateId = randomUUID();
  const raw = fixture.objects();
  const source = `session-artifacts/staging/${stagingId}`;
  const dest = `session-artifacts/candidate/${candidateId}`;
  const cleanup = new Set([source, dest]);
  try {
    const stage = await server.access((storage) => storage.prepare(scope, stagingId));
    expect(stage.id === stagingId).toBe(true);
    expect(Object.keys(stage).sort()).toEqual(["id", "keyRef", "kind"]);
    let wiped: Buffer | undefined;
    let keyDigest = "";
    await server.access((storage) =>
      storage.issue(scope, stage, 60, async (put, key) => {
        keyDigest = digest(key);
        wiped = key;
        const body = encryptArtifact(key, sessionArtifactAad(scope), input);
        expect(await fixture.put(put.url, body, put.headers["content-type"])).toBe(200);
      }),
    );
    expect(wiped?.every((byte) => byte === 0)).toBe(true);
    const candidate = await server.access((storage) =>
      storage.freeze(
        scope,
        stage,
        async (record) => {
          cleanup.add(`session-artifacts/candidate/${record.id}`);
          expect(
            record.id === candidateId && record.stagingId === stagingId && record.keyRef === stage.keyRef,
          ).toBe(true);
          expect(await raw.head(dest)).toBeNull();
        },
        candidateId,
      ),
    );
    expect(await raw.head(dest)).not.toBeNull();
    await server.access((storage) => storage.remove(stage));
    await server.close();
    server = service(fixture, root);
    const reopened = await server.access((storage) => storage.read(scope, candidate));
    expect(digest(reopened) === scope.sha256).toBe(true);
    reopened.fill(0);
    const rows = await server.db.withTenant(actor, (tx) =>
      tx.select().from(secrets).where(eq(secrets.id, stage.keyRef)),
    );
    expect(rows.length).toBe(1);
    expect(rows[0]?.kind === purpose && rows[0].createdBy === actor.userId).toBe(true);
    expect(JSON.stringify(rows).includes(scope.sha256)).toBe(false);
    const changedRoot = randomBytes(32);
    const rotated = service(fixture, changedRoot);
    try {
      await expect(rotated.access((storage) => storage.read(scope, candidate))).rejects.toThrow(refused);
    } finally {
      await rotated.close();
      changedRoot.fill(0);
    }
    const retry = await server.access((storage) => storage.prepare(scope));
    await server.access((storage) =>
      storage.issue(scope, retry, 60, async (_put, key) => {
        expect(digest(key) === keyDigest).toBe(false);
      }),
    );
    await expect(
      server.access((storage) => storage.read(scope, { ...candidate, keyRef: retry.keyRef })),
    ).rejects.toThrow(refused);
    for (const altered of [
      { organizationId: other.organizationId },
      { sessionId: randomUUID() },
      { transferId: randomUUID() },
      { sizeBytes: input.length - 1 },
      { sha256: digest(randomBytes(1)) },
    ]) {
      await expect(
        server.access((storage) => storage.read({ ...scope, ...altered }, candidate)),
      ).rejects.toThrow(refused);
    }
    for (const who of [other, colleague, { organizationId: actor.organizationId, userId: null }]) {
      await expect(server.access((storage) => storage.read(scope, candidate), who)).rejects.toThrow(refused);
    }
    await expect(
      server.access((storage) => storage.read(scope, candidate), colleague, colleague.userId),
    ).rejects.toThrow(refused);
    await expect(
      server.access(
        (storage) => storage.read({ ...scope, organizationId: other.organizationId }, candidate),
        other,
        other.userId,
      ),
    ).rejects.toThrow(refused);
    await expect(
      server.access((storage) => storage.read(scope, { ...candidate, stagingId: randomUUID() })),
    ).rejects.toThrow(refused);
    await expect(
      server.access((storage) => storage.read(scope, { ...candidate, keyRef: randomUUID() })),
    ).rejects.toThrow(refused);
    await expect(
      server.access((storage) => storage.freeze(scope, stage, async () => {}, stagingId)),
    ).rejects.toThrow(refused);
    const binding = sessionArtifactKeyAad(scope, stagingId);
    for (const bad of [
      binding.replace("session_artifact_key", "vault_item"),
      binding.replace(",1,", ",2,"),
      binding.replace("aes-256-gcm", "unknown"),
    ]) {
      await expect(server.access((_storage, keys) => keys.get(bad, stage.keyRef))).rejects.toThrow(refused);
    }
    const unrelated = await server.db.withTenant(actor, (tx) =>
      server.custody.putSealed(tx, {
        name: "Other",
        kind: "vault_item",
        value: randomBytes(32).toString("base64"),
        aad: binding,
      }),
    );
    await expect(server.access((_storage, keys) => keys.get(binding, unrelated))).rejects.toThrow(refused);
    await server.access((_storage, keys) => keys.remove(unrelated));
    expect(
      await server.db.withTenant(
        actor,
        async (tx) =>
          (await tx.select({ id: secrets.id }).from(secrets).where(eq(secrets.id, unrelated))).length,
      ),
    ).toBe(1);
    await server.access((_storage, keys) => keys.remove(retry.keyRef));
    await server.access((_storage, keys) => keys.remove(stage.keyRef));
    await server.access((_storage, keys) => keys.remove(stage.keyRef));
    await expect(server.access((storage) => storage.read(scope, candidate))).rejects.toThrow(refused);
    const events = await server.db.withTenant(actor, (tx) =>
      tx.select().from(auditEvents).where(eq(auditEvents.resourceId, stage.keyRef)),
    );
    expect(events.map((e) => e.action).sort()).toEqual(["secret.created", "secret.deleted"]);
    expect(events.every((e) => e.actorId === actor.userId && e.organizationId === actor.organizationId)).toBe(
      true,
    );
    expect(
      events.every((e) =>
        [scope.sha256, stagingId, scope.transferId, keyDigest, fixture.origin].every(
          (token) => !JSON.stringify(e).includes(token),
        ),
      ),
    ).toBe(true);
  } finally {
    root.fill(0);
    input.fill(0);
    await server.close();
    try {
      await raw.remove([...cleanup]);
    } finally {
      await fixture.stop();
    }
  }
});

it("rolls back interrupted key creation together with the owner and its audit", async () => {
  const db = createTenantDb(database.appUrl);
  const key = randomBytes(32);
  const service = createSecretsService({ key, audit: createAuditService() });
  const material = randomBytes(32);
  const scope = scopeFor(material);
  let ref = "";
  try {
    await expect(
      db.withTenant(actor, async (tx) => {
        ref = await createSessionArtifactKeys(tx, service, actor.userId).put(
          sessionArtifactKeyAad(scope, randomUUID()),
          material,
        );
        throw Error("Interrupted");
      }),
    ).rejects.toThrow("Interrupted");
    expect(ref.length > 0).toBe(true);
    await db.withTenant(actor, async (tx) => {
      const rows = await tx.select({ id: secrets.id }).from(secrets).where(eq(secrets.id, ref));
      const events = await tx
        .select({ id: auditEvents.id })
        .from(auditEvents)
        .where(eq(auditEvents.resourceId, ref));
      expect(rows.length + events.length).toBe(0);
    });
  } finally {
    key.fill(0);
    material.fill(0);
    await db.close();
  }
});
