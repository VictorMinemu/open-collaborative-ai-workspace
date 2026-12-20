import { Id, miniAppLimits as limits } from "@ocw/contracts";
import { type ObjectStorage, readAttachmentBytes, readableAttachment } from "../artifact";
import { appAuthority } from "./authority";
import { type AppUser, appStorage, type MiniApps, unavailable } from "./context";
import { miniAppSourceHash } from "./mini-app-version";

type ObjectIdentity = { organizationId: string; appId: string; id: string; sourceHash: string };
export type AppObject = ObjectIdentity & { bytes: number };
const type = "application/octet-stream";

export function appObjectKeys(row: ObjectIdentity) {
  if (
    ![row.organizationId, row.appId, row.id].every((x) => Id.safeParse(x).success) ||
    !/^[a-f0-9]{64}$/.test(row.sourceHash)
  )
    throw unavailable();
  const root = "org/" + row.organizationId + "/mini-apps/" + row.appId + "/";
  const name = row.id + "/" + row.sourceHash;
  return { stage: root + "staging/" + name, version: root + "versions/" + name };
}

function check(row: AppObject, body: Uint8Array) {
  if (
    row.bytes < 1 ||
    row.bytes > limits.sourceBytes ||
    body.byteLength !== row.bytes ||
    miniAppSourceHash(body) !== row.sourceHash
  )
    throw unavailable();
  const data = Buffer.from(body);
  const text = data.toString("utf8");
  if (!Buffer.from(text).equals(data) || text.startsWith("\ufeff")) throw unavailable();
  return data;
}

export async function attachmentSource(ctx: MiniApps, user: AppUser, attachmentId: string) {
  const { userId } = user;
  const storage = appStorage(ctx);
  const row = await ctx.core.db.withTenant(user, async (tx) => {
    if (!(await appAuthority(tx, ctx.perms, { userId })).draft) throw unavailable();
    return readableAttachment(tx, { conversations: ctx.conversations, userId }, attachmentId);
  });
  if (!row?.sha256 || row.sizeBytes > limits.sourceBytes || row.sizeBytes < 1) throw unavailable();
  try {
    const body = await readAttachmentBytes(storage, row, "original", limits.sourceBytes);
    return check(
      {
        organizationId: row.organizationId,
        id: row.id,
        appId: row.conversationId,
        bytes: row.sizeBytes,
        sourceHash: row.sha256,
      },
      body,
    );
  } catch {
    throw unavailable();
  }
}

async function checkedGet(storage: ObjectStorage, row: AppObject, key: string) {
  try {
    if ((await storage.head(key))?.size !== row.bytes || row.bytes > limits.sourceBytes || row.bytes < 1)
      throw unavailable();
    return check(row, await storage.rangeGet(key, row.bytes + 1));
  } catch {
    throw unavailable();
  }
}

// Only the transaction that inserted this fresh random stage can call either writer.
// Neither key is a client upload target, and the immutable reference is created last.
export async function stageAppObject(storage: ObjectStorage, row: AppObject, body: Uint8Array) {
  const { stage, version } = appObjectKeys(row);
  try {
    if ((await storage.head(stage)) || (await storage.head(version))) throw unavailable();
    await storage.put(stage, check(row, body), type);
    await checkedGet(storage, row, stage);
  } catch {
    throw unavailable();
  }
}
export function readAppObject(storage: ObjectStorage, row: AppObject) {
  return checkedGet(storage, row, appObjectKeys(row).version);
}
export async function promoteAppObject(storage: ObjectStorage, row: AppObject) {
  const { stage, version } = appObjectKeys(row);
  try {
    const data = await checkedGet(storage, row, stage);
    if (await storage.head(version)) throw unavailable();
    // Copy the verified buffer. A later change to staging cannot affect these bytes.
    await storage.put(version, data, type);
    await checkedGet(storage, row, version);
    await storage.remove([stage]);
  } catch {
    throw unavailable();
  }
}
