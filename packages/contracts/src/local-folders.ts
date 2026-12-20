import { z } from "zod";
import { Id, IsoDateTime } from "./common";
import {
  FolderAlias,
  FolderPath,
  FolderSha256,
  folderTextAllowed,
  FOLDER_LIMITS as L,
} from "./folder-policy";

export const FolderRight = z.enum(["list", "read", "search", "write"]);
export type FolderRight = z.infer<typeof FolderRight>;
export const FolderRights = z
  .array(FolderRight)
  .min(1)
  .max(4)
  .refine((r) => new Set(r).size === r.length);
export const FolderGrant = z.strictObject({ agentId: Id, requesterId: Id, rights: FolderRights });
export type FolderGrant = z.infer<typeof FolderGrant>;
export const FolderGrants = z
  .array(FolderGrant)
  .max(64)
  .refine((g) => new Set(g.map((x) => x.agentId)).size === g.length);
export const FolderRevision = z.int().positive();
export const FolderRegistration = z.strictObject({
  folderId: Id,
  alias: FolderAlias,
  revision: FolderRevision,
  nonce: Id,
  grants: FolderGrants,
});
export type FolderRegistration = z.infer<typeof FolderRegistration>;
export const FolderReduction = z.strictObject({
  revision: FolderRevision,
  agentId: Id,
  rights: FolderRights.nullable(),
});
export type FolderReduction = z.infer<typeof FolderReduction>;
export const FolderTombstone = z.strictObject({
  folderId: Id,
  revision: FolderRevision,
  revokedAt: IsoDateTime,
});
export const FolderView = z.strictObject({
  folderId: Id,
  alias: FolderAlias,
  deviceId: Id,
  revision: FolderRevision,
  grants: FolderGrants,
  pendingSync: z.boolean(),
  online: z.boolean(),
  writeSupported: z.boolean(),
});
export type FolderView = z.infer<typeof FolderView>;
export const FolderRefusal = z.enum([
  "invalid",
  "unsupported",
  "conflict",
  "missing",
  "limit",
  "busy",
  "io",
  "denied",
  "offline",
  "stale",
  "cancelled",
  "expired",
  "review_required",
  "stopped",
  "changed",
  "unavailable",
]);
export type FolderRefusal = z.infer<typeof FolderRefusal>;
export const FolderBefore = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("absent") }),
  z.strictObject({ kind: z.literal("existing"), sha256: FolderSha256 }),
]);
export type FolderBefore = z.infer<typeof FolderBefore>;
export const FolderDirectory = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("root") }),
  z.strictObject({ kind: z.literal("directory"), path: FolderPath }),
]);
const bounded = (max: number) =>
  z
    .string()
    .max(max)
    .refine((t) => folderTextAllowed(t, max));
export const FolderWrite = z.strictObject({
  op: z.literal("write"),
  folderId: Id,
  path: FolderPath,
  text: bounded(L.write),
  before: FolderBefore,
});
export type FolderWrite = z.infer<typeof FolderWrite>;
export const localFolderCall = z.union([
  z.strictObject({ op: z.literal("list") }),
  z.strictObject({
    op: z.literal("list"),
    folderId: Id,
    target: FolderDirectory,
    continuation: Id.optional(),
  }),
  z.strictObject({ op: z.literal("read"), folderId: Id, path: FolderPath }),
  z.strictObject({
    op: z.literal("search"),
    folderId: Id,
    target: FolderDirectory,
    query: bounded(L.query).min(1),
  }),
  FolderWrite,
]);
export type LocalFolderCall = z.infer<typeof localFolderCall>;
export const LocalFolderCall = localFolderCall;
export const FolderCallResult = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("roots"),
    folders: z.array(z.strictObject({ folderId: Id, alias: FolderAlias, rights: FolderRights })).max(L.list),
  }),
  z.strictObject({
    kind: z.literal("list"),
    entries: z.array(z.strictObject({ path: FolderPath, directory: z.boolean() })).max(L.list),
    limited: z.boolean(),
    continuation: Id.optional(),
  }),
  z.strictObject({ kind: z.literal("read"), path: FolderPath, text: bounded(L.read), sha256: FolderSha256 }),
  z.strictObject({
    kind: z.literal("search"),
    matches: z.array(z.strictObject({ path: FolderPath, snippet: bounded(L.snippet) })).max(L.matches),
    limited: z.boolean(),
  }),
  z.strictObject({ kind: z.literal("write"), path: FolderPath, sha256: FolderSha256 }),
  z.strictObject({ kind: z.literal("refused"), code: FolderRefusal }),
]);
export type FolderCallResult = z.infer<typeof FolderCallResult>;

export function narrowerFolderGrants(current: FolderGrant[], next: FolderGrant[]) {
  return next.every((g) =>
    current.some(
      (c) =>
        c.agentId === g.agentId &&
        c.requesterId === g.requesterId &&
        g.rights.every((right) => c.rights.includes(right)),
    ),
  );
}
export function intersectFolderGrants(local: FolderGrant[], cloud: FolderGrant[]): FolderGrant[] {
  return local.flatMap((g) => {
    const allowed = cloud.find((c) => g.agentId === c.agentId && g.requesterId === c.requesterId);
    const rights = g.rights.filter((right) => allowed?.rights.includes(right));
    return rights.length ? [{ ...g, rights }] : [];
  });
}

// Device-only reconciliation. A consent update compares both the revision
// and the prior nonce. The browser never sees either nonce.
export const FolderSyncRequest = FolderRegistration.extend({
  previousNonce: Id.optional(),
  revoke: z.literal(true).optional(),
});
export type FolderSyncRequest = z.infer<typeof FolderSyncRequest>;
export const FolderSyncState = FolderRegistration.extend({ revokedAt: IsoDateTime.nullable() });
export type FolderSyncState = z.infer<typeof FolderSyncState>;
export const FolderSyncList = z.strictObject({ folders: z.array(FolderSyncState).max(128) });
export const FolderList = z.strictObject({ folders: z.array(FolderView).max(128) });
export type FolderList = z.infer<typeof FolderList>;
export const FolderRevoke = z.strictObject({ revision: FolderRevision });

export const FolderWriteDetail = z.strictObject({
  alias: FolderAlias,
  deviceName: z
    .string()
    .max(128)
    .refine((s) => folderTextAllowed(s)),
  revision: FolderRevision,
  call: FolderWrite,
  sha256: FolderSha256,
});
export type FolderWriteDetail = z.infer<typeof FolderWriteDetail>;
