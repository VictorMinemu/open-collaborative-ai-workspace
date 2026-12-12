import { createHash } from "node:crypto";
import type { JobData } from "../../lib/jobs";
import type { ObjectStorage } from "../artifact";
import type { SkillsCtx } from "./index";
import { SkillJobNotImplementedError } from "./jobs";

/**
 * Phase 07.27-06 (D-09, D-36, D-37): a skill's binary files in object storage. A key is ids and the content's sha256
 * only (`org/<org>/skills/<skillId>/<sha256>`, never a file name or path), so one object serves every version holding
 * the same bytes and a key reveals nothing. Every write is checked against the key's hash.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const SHA256 = /^[0-9a-f]{64}$/u;
const KEY = /^org\/[0-9a-f-]{36}\/skills\/[0-9a-f-]{36}\/([0-9a-f]{64})$/u;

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

/**
 * `skill_object.sweep` [07.27-27] (D-09, D-36): removes the skill objects no row references any more
 * (`app.skill_object_live`), for one deleted skill or the daily pass. Ids only. Throws until 07.27-27 fills it, so a
 * sweep queued earlier is retried then instead of being consumed without deleting anything.
 */
export async function handleSkillObjectSweep(
  _ctx: SkillsCtx,
  _data: JobData<"skill_object.sweep">,
): Promise<void> {
  throw new SkillJobNotImplementedError("skill_object.sweep");
}
