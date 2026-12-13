import { createHash, randomUUID } from "node:crypto";
import { ListObjectsV2Command } from "@aws-sdk/client-s3";
import { sql } from "drizzle-orm";
import type { Core } from "../../core";
import type { JobData } from "../../lib/jobs";
import { type ObjectStorage, s3Client } from "../artifact";
import type { SkillsCtx } from "./index";

/**
 * Phase 07.27-06 (D-09, D-36, D-37): a skill's binary files in object storage. A key is ids and the content's sha256
 * only (`org/<org>/skills/<skillId>/<sha256>`, never a file name or path), so one object serves every version holding
 * the same bytes and a key reveals nothing. Every write is checked against the key's hash.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const SHA256 = /^[0-9a-f]{64}$/u;
/** A content key, or a one-off staging key (`…/staging/<uuid>/<sha256>`) a presigned upload writes before Save. */
const KEY = /^org\/[0-9a-f-]{36}\/skills\/[0-9a-f-]{36}\/(?:staging\/[0-9a-f-]{36}\/)?([0-9a-f]{64})$/u;

/** Thrown when a skill's binary is needed and no object storage is configured; callers answer their closed code. */
export class SkillStorageUnavailableError extends Error {
  readonly code = "storage_unavailable";
  constructor() {
    super("skills: object storage is not configured");
  }
}

/** The object key of a skill's binary: lower-case ids and the hex sha256 of its bytes, anything else throws. */
export function skillObjectKey(organizationId: string, skillId: string, sha256: string): string {
  if (!UUID.test(organizationId) || !UUID.test(skillId))
    throw new Error("skills: object keys take uuids only");
  if (!SHA256.test(sha256)) throw new Error("skills: object keys take a hex sha256 only");
  return `org/${organizationId}/skills/${skillId}/${sha256}`;
}

/**
 * Security review: where a person's presigned PUT may write a working-copy binary. Never the content key a version reads
 * (`skillObjectKey`): a presigned URL can be replayed until it expires, so it gets a fresh random key per upload; Save
 * re-reads and checks those bytes and the server alone writes the content key (`putSkillObject`). The sweep removes a
 * staging key once no working copy names it.
 */
export function skillStagingKey(organizationId: string, skillId: string, sha256: string): string {
  const content = skillObjectKey(organizationId, skillId, sha256);
  return content.replace(/\/([0-9a-f]{64})$/u, `/staging/${randomUUID()}/$1`);
}

function hashOfKey(key: string): string {
  const m = KEY.exec(key);
  if (!m?.[1]) throw new Error("skills: not a skill object key");
  return m[1];
}

/** Stores the bytes under their key, refusing bytes whose sha256 is not the key's. */
export async function putSkillObject(storage: ObjectStorage, key: string, bytes: Uint8Array): Promise<void> {
  const expected = hashOfKey(key);
  if (createHash("sha256").update(bytes).digest("hex") !== expected) {
    throw new Error("skills: the bytes do not match the object key's sha256");
  }
  await storage.put(key, bytes, "application/octet-stream");
}

/** The object's bytes, or null when it does not exist. */
export async function getSkillObject(storage: ObjectStorage, key: string): Promise<Uint8Array | null> {
  hashOfKey(key);
  const head = await storage.head(key);
  if (!head) return null;
  return storage.rangeGet(key, head.size);
}

/** Deletes the objects (missing ones are not an error). Only the sweep calls this, for keys no row references. */
export async function deleteSkillObject(storage: ObjectStorage, keys: string[]): Promise<void> {
  for (const key of keys) hashOfKey(key);
  if (keys.length > 0) await storage.remove(keys);
}

// ---------------------------------------------------------------- the object sweep (07.27-27)

const UUID_PREFIX = /^org\/[0-9a-f-]{36}\/(skills|skill-imports)\/([0-9a-f-]{36}\/)?$/u;
/** Dead keys younger than this stay (an upload or a version may be on its way to the row that names them). */
const SWEEP_GRACE_MS = 60 * 60 * 1000;
/** The organization-wide sweep runs again a day later, at most once per organization a day. */
const SWEEP_EVERY_SECONDS = 24 * 60 * 60;
/** Keys checked against `app.skill_object_live` per query. */
const LIVE_BATCH = 500;

/** One listed object: its key and when it was last written (null when the store does not say). */
export interface SkillObjectListing {
  key: string;
  lastModified: Date | null;
}

/**
 * Every object under `prefix` (`org/<org>/skills/[<skill>/]` or `org/<org>/skill-imports/[<user>/]`), paged through
 * `ListObjectsV2` with the credentials `createObjectStorage` uses (the `cli/object-store.ts` loop). Anything else
 * throws: the sweep never lists outside the skills prefixes of one organization.
 */
export async function* listSkillObjectKeys(
  core: Pick<Core, "env" | "secretStore">,
  prefix: string,
): AsyncGenerator<SkillObjectListing> {
  if (!UUID_PREFIX.test(prefix))
    throw new Error("skills: the sweep lists one organization's skill prefixes only");
  const { env } = core;
  if (!env.OCW_S3_ENDPOINT || !env.OCW_S3_ACCESS_KEY_ID) return;
  const s3 = s3Client(env.OCW_S3_ENDPOINT, env.OCW_S3_REGION, {
    accessKeyId: env.OCW_S3_ACCESS_KEY_ID,
    secretAccessKey: core.secretStore.resolveSync({ provider: "env", key: "OCW_S3_SECRET_ACCESS_KEY" }),
  });
  try {
    let token: string | undefined;
    do {
      const page = await s3.send(
        new ListObjectsV2Command({ Bucket: env.OCW_S3_BUCKET, Prefix: prefix, ContinuationToken: token }),
      );
      for (const o of page.Contents ?? []) {
        if (o.Key) yield { key: o.Key, lastModified: o.LastModified ?? null };
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
  } finally {
    s3.destroy();
  }
}

/**
 * Removes the keys under `prefix` that no row of the organization references (`app.skill_object_live`, read in a
 * user-less tenant transaction: the function is organization-scoped and answers keys only). With `olderThan`, a dead
 * key written after it stays for a later run. Answers how many keys it removed and how many are left.
 */
async function removeDeadKeys(
  ctx: SkillsCtx,
  storage: ObjectStorage,
  p: { organizationId: string; prefix: string; olderThan: Date | null },
): Promise<{ removed: number; left: number }> {
  let removed = 0;
  let left = 0;
  const sweepBatch = async (batch: SkillObjectListing[]) => {
    if (batch.length === 0) return;
    const keys = batch.map((o) => o.key);
    const live = await ctx.core.db.withTenant(
      { organizationId: p.organizationId, userId: null },
      async (tx) => {
        const list = sql.join(
          keys.map((k) => sql`${k}`),
          sql`, `,
        );
        const res = await tx.execute(sql`select k from app.skill_object_live(array[${list}]::text[]) as k`);
        return new Set((res.rows as { k: string }[]).map((r) => r.k));
      },
    );
    const dead = batch.filter(
      (o) =>
        !live.has(o.key) &&
        (p.olderThan === null || (o.lastModified !== null && o.lastModified < p.olderThan)),
    );
    if (dead.length > 0) await storage.remove(dead.map((o) => o.key));
    removed += dead.length;
    left += batch.length - dead.length;
  };
  let batch: SkillObjectListing[] = [];
  for await (const o of listSkillObjectKeys(ctx.core, p.prefix)) {
    batch.push(o);
    if (batch.length >= LIVE_BATCH) {
      await sweepBatch(batch);
      batch = [];
    }
  }
  await sweepBatch(batch);
  return { removed, left };
}

/**
 * Closes the organization's expired imports (`app.skill_expire_staged`, which also expires pending agent drafts past
 * their time): each import in its owner's own transaction (the owner-only policies hide it from anyone else), its raw
 * and staged object keys collected, its items deleted (their files cascade), its raw key cleared; the objects are
 * removed after that commit. Answers how many imports it closed.
 */
async function closeExpiredImports(
  ctx: SkillsCtx,
  storage: ObjectStorage,
  organizationId: string,
  now: Date,
): Promise<number> {
  const due = await ctx.core.db.withTenant({ organizationId, userId: null }, async (tx) => {
    const res = await tx.execute(
      sql`select kind, id, owner_user_id from app.skill_expire_staged(${now.toISOString()}::timestamptz)`,
    );
    return (res.rows as { kind: string; id: string; owner_user_id: string }[]).filter(
      (r) => r.kind === "import",
    );
  });
  let closed = 0;
  for (const row of due) {
    const keys = await ctx.core.db.withTenant({ organizationId, userId: row.owner_user_id }, async (tx) => {
      const found = await tx.execute(sql`
        select i.raw_object_key as key from app.skill_imports i
         where i.id = ${row.id}::uuid and i.status = 'expired' and i.raw_object_key is not null
        union
        select f.object_key from app.skill_import_files f
          join app.skill_import_items it on it.organization_id = f.organization_id and it.id = f.item_id
         where it.import_id = ${row.id}::uuid and f.object_key is not null`);
      await tx.execute(sql`delete from app.skill_import_items where import_id = ${row.id}::uuid`);
      await tx.execute(sql`
        update app.skill_imports set raw_object_key = null
         where id = ${row.id}::uuid and status = 'expired'`);
      return (found.rows as { key: string | null }[]).flatMap((r) => (r.key ? [r.key] : []));
    });
    // Only keys of this organization's import prefix are ever removed here.
    const own = keys.filter((k) => k.startsWith(`org/${organizationId}/skill-imports/`));
    if (own.length > 0) await storage.remove(own);
    closed += 1;
  }
  return closed;
}

/** Sends the organization-wide sweep a day after `now`; one per organization a day (`singletonKey` + seconds). */
async function scheduleOrganizationSweep(ctx: SkillsCtx, organizationId: string, now: Date): Promise<void> {
  await ctx.core.db.withTenant({ organizationId, userId: null }, (tx) =>
    ctx.core.jobs.sendInTx(
      tx,
      "skill_object.sweep",
      { organizationId },
      {
        singletonKey: `skills-sweep:${organizationId}`,
        singletonSeconds: SWEEP_EVERY_SECONDS,
        startAfter: new Date(now.getTime() + SWEEP_EVERY_SECONDS * 1000),
      },
    ),
  );
}

/**
 * `skill_object.sweep` [07.27-27] (D-09, D-36): removes the skill objects no row references any more
 * (`app.skill_object_live`). Ids only in the payload and in every log line (counts, never a key or a name).
 *
 * - With `skillId` (sent by `DELETE /skills/:id` in the deleting transaction): every unreferenced key under
 *   `org/<org>/skills/<skillId>/`, with no grace (the skill is gone, so nothing can name them again), then the
 *   organization-wide sweep is sent a day later (which starts the daily chain on the first delete).
 * - Without it (organization-wide): expired imports are closed and their objects removed, then dead keys under the
 *   organization's skills and imports prefixes older than an hour are removed, and the sweep sends itself again a day
 *   later while the organization still holds any skill or import object. Sends are one per organization a day, so two
 *   chains merge into one.
 *
 * `opts.now` (tests) stands for the clock of the age check, the import expiry and the next run.
 */
export async function handleSkillObjectSweep(
  ctx: SkillsCtx,
  data: JobData<"skill_object.sweep">,
  opts: { now?: Date } = {},
): Promise<void> {
  const storage = ctx.storage;
  if (!storage) return;
  const { organizationId } = data;
  const now = opts.now ?? new Date();
  const log = ctx.core.log;

  if (data.skillId) {
    const { removed } = await removeDeadKeys(ctx, storage, {
      organizationId,
      prefix: `org/${organizationId}/skills/${data.skillId}/`,
      olderThan: null,
    });
    log.info({ organizationId, skillId: data.skillId, removed }, "skills: objects of a deleted skill swept");
    await scheduleOrganizationSweep(ctx, organizationId, now);
    return;
  }

  const closedImports = await closeExpiredImports(ctx, storage, organizationId, now);
  const olderThan = new Date(now.getTime() - SWEEP_GRACE_MS);
  const skills = await removeDeadKeys(ctx, storage, {
    organizationId,
    prefix: `org/${organizationId}/skills/`,
    olderThan,
  });
  const imports = await removeDeadKeys(ctx, storage, {
    organizationId,
    prefix: `org/${organizationId}/skill-imports/`,
    olderThan,
  });
  log.info(
    {
      organizationId,
      closedImports,
      removed: skills.removed + imports.removed,
      left: skills.left + imports.left,
    },
    "skills: organization objects swept",
  );
  if (skills.left + imports.left > 0) await scheduleOrganizationSweep(ctx, organizationId, now);
}
