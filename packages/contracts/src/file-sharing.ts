import { z } from "zod";
import { Id, IsoDateTime } from "./common";
import { FILE_LIMITS, FileRef, SavedFileName, SavedFolder, ViewerKind } from "./files";
import {
  distinctReviewIds,
  ReviewChoice,
  ReviewConfirmation,
  ReviewLabel,
  ReviewReceipt,
  ReviewRevision,
} from "./review-receipt";

export const FILE_SHARE_LIMITS = { people: 100, items: 100, edges: 2000 } as const;
export const FileShareRole = z.enum(["viewer", "editor"]);
export type FileShareRole = z.infer<typeof FileShareRole>;
export const FileShareSubject = z.strictObject({ kind: z.enum(["person", "team", "channel"]), id: Id });
export type FileShareSubject = z.infer<typeof FileShareSubject>;
export const SavedSelectionItem = z.strictObject({ savedFileId: Id, version: ReviewRevision });
export const SavedFolderSelection = z.strictObject({
  kind: z.literal("folder"),
  folderId: Id,
  generation: ReviewRevision,
  items: z
    .array(SavedSelectionItem)
    .min(1)
    .max(FILE_SHARE_LIMITS.items)
    .refine((rows) => distinctReviewIds(rows.map((r) => r.savedFileId))),
});
const shareable = FileRef.options.filter((v) => v.shape.root.value !== "sandbox");
export const FileShareSelection = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("file"), ref: z.union(shareable), version: ReviewRevision }),
  SavedFolderSelection,
]);
export type FileShareSelection = z.infer<typeof FileShareSelection>;
export const FileShareRequest = z.strictObject({
  selection: FileShareSelection,
  subject: FileShareSubject,
  role: FileShareRole,
});
export type FileShareRequest = z.infer<typeof FileShareRequest>;
export const FileShareSourceItem = z.strictObject({
  id: Id,
  name: SavedFileName,
  version: ReviewRevision,
  bytes: z.int().nonnegative(),
  relativeFolder: SavedFolder.optional(),
});
export type FileShareSourceItem = z.infer<typeof FileShareSourceItem>;
export const FileShareSourceRequest = z.strictObject({ ref: FileRef });
export const FileShareSource = z.strictObject({ item: FileShareSourceItem, canEdit: z.boolean() });
export type FileShareSource = z.infer<typeof FileShareSource>;
export const ShareFolder = z.strictObject({
  id: Id,
  path: SavedFolder.refine((s) => s !== ""),
  generation: ReviewRevision,
});
export const ShareFolders = z.strictObject({ folders: z.array(ShareFolder) });
export type ShareFolders = z.infer<typeof ShareFolders>;
export const ShareFolderContents = z.strictObject({
  folder: ShareFolder,
  items: z.array(FileShareSourceItem.extend({ canEdit: z.boolean() })).max(FILE_SHARE_LIMITS.items),
  restricted: z.boolean(),
});
export type ShareFolderContents = z.infer<typeof ShareFolderContents>;
export const FileShareChoices = z.strictObject({
  people: z.array(ReviewChoice),
  teams: z.array(ReviewChoice),
  channels: z.array(ReviewChoice),
});
export type FileShareChoices = z.infer<typeof FileShareChoices>;
export const FileShareAccessRequest = z.union([FileShareSourceRequest, z.strictObject({ folderId: Id })]);
export type FileShareAccessRequest = z.infer<typeof FileShareAccessRequest>;
export const FileShareReview = z
  .strictObject({
    request: FileShareRequest,
    receipt: ReviewReceipt,
    subjectName: ReviewLabel,
    subjectDetail: ReviewLabel.optional(),
    readers: z.array(ReviewChoice).min(1).max(FILE_SHARE_LIMITS.people),
    items: z.array(FileShareSourceItem).min(1).max(FILE_SHARE_LIMITS.items),
  })
  .refine(
    ({ request, items, readers }) =>
      items.length * readers.length <= FILE_SHARE_LIMITS.edges &&
      distinctReviewIds(items.map((item) => item.id)) &&
      distinctReviewIds(readers.map((person) => person.id)) &&
      (request.subject.kind !== "person" ||
        (readers.length === 1 && readers[0]?.id === request.subject.id)) &&
      (request.selection.kind === "file"
        ? items.length === 1
        : items.length === request.selection.items.length),
  );
export type FileShareReview = z.infer<typeof FileShareReview>;
export const FileShareConfirm = FileShareRequest.extend(ReviewConfirmation.shape);
export type FileShareConfirm = z.infer<typeof FileShareConfirm>;
export const FileShareRevoke = z.strictObject({ grantId: Id, revision: ReviewRevision });
export type FileShareRevoke = z.infer<typeof FileShareRevoke>;
export const FileAccessPath = FileShareRevoke.extend({
  role: FileShareRole,
  subject: FileShareSubject,
  subjectName: ReviewLabel,
  subjectDetail: ReviewLabel.optional(),
});
export type FileAccessPath = z.infer<typeof FileAccessPath>;
export const FileShareAccess = z.strictObject({
  grants: z.array(FileAccessPath),
  readers: z.array(ReviewChoice.extend({ via: z.array(Id) })),
});
export type FileShareAccess = z.infer<typeof FileShareAccess>;
/** A share item is an opaque projection. No original root ID, path, or independent authority. */
export const SharedFileRef = z.strictObject({
  root: z.literal("shared"),
  itemId: Id,
  generation: ReviewRevision,
  version: ReviewRevision,
});
export type SharedFileRef = z.infer<typeof SharedFileRef>;
export const FileLocator = z.union([FileRef, SharedFileRef]);
export type FileLocator = z.infer<typeof FileLocator>;
export const FilePreviewRequest = z.strictObject({ ref: FileLocator });
export const SharedFile = z
  .strictObject({
    ref: SharedFileRef,
    name: SavedFileName,
    type: z.string().min(1).max(200),
    bytes: z.int().nonnegative(),
    updatedAt: IsoDateTime,
    role: FileShareRole,
    viewer: ViewerKind,
    canEdit: z.boolean(),
    canDownload: z.boolean(),
    relativeFolder: SavedFolder.optional(),
  })
  .refine((f) => !f.canEdit || f.role === "editor");
export type SharedFile = z.infer<typeof SharedFile>;
const cursor = z.string().min(1).max(200);
export const SharedFileList = z.strictObject({ items: z.array(SharedFile), nextCursor: cursor.nullable() });
export type SharedFileList = z.infer<typeof SharedFileList>;
export const SharedFilePage = z.strictObject({
  cursor: cursor.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});
export type SharedFilePage = z.infer<typeof SharedFilePage>;
export const SharedFileVersion = z.strictObject({
  generation: z.coerce.number().int().positive().max(2147483647),
  version: z.coerce.number().int().positive().max(2147483647),
});
export const SharedFileEdit = z
  .strictObject({
    ref: SharedFileRef,
    expectedVersion: ReviewRevision,
    content: z
      .string()
      .max(FILE_LIMITS.textEditMaxBytes)
      .refine((v) => new TextEncoder().encode(v).length <= FILE_LIMITS.textEditMaxBytes),
    acknowledgeSecrets: z.boolean().optional(),
  })
  .refine((v) => v.expectedVersion === v.ref.version);
export type SharedFileEdit = z.infer<typeof SharedFileEdit>;
export const SharedFileConflict = z.strictObject({ currentVersion: ReviewRevision });
export const FileShareChanged = z.strictObject({ revision: Id });
