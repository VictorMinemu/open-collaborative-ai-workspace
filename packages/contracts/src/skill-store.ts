import { z } from "zod";
import { Id, IsoDateTime } from "./common";
import { UnitKind } from "./permissions";
import { SkillFrontmatterReason } from "./skill-format";
import { SKILL_BLOCKING_CODES, SkillFinding } from "./skill-scan";
import {
  SkillChannel,
  SkillName,
  SkillPath,
  SkillScope,
  STORE_SKILL_LIMITS,
  StoreSkillName,
  skillTextBytes,
} from "./skills";

/**
 * Phase 07.27 (D-04, D-08, D-14, D-21, D-48, D-51, D-54, D-59, D-63): the skill store's HTTP DTOs (UI-SPEC routes
 * R3-R18), its refusal codes and the `skill_draft` card view.
 *
 * Every view carries ids, names and `SkillPath`s only: never an absolute host path, a bundle or object storage key, a
 * message text or a matched finding text. Every schema is strict, so a field the API adds by mistake fails here.
 */

// ---------------------------------------------------------------- shared pieces

/** A skill version's semantic version: `major.minor.patch` (a save bumps one of the three, D-04). */
export const SkillSemver = z
  .string()
  .max(32)
  .regex(/^(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})$/, "a version such as 1.2.0");
export type SkillSemver = z.infer<typeof SkillSemver>;

const Sha256Hex = z.string().regex(/^[0-9a-f]{64}$/, "64 lowercase hex characters");
const Cursor = z.string().min(1).max(512);
const Seq = z.number().int().min(1);
const Count = z.number().int().nonnegative();
const Title = z.string().min(1).max(STORE_SKILL_LIMITS.titleMax);
const Description = z.string().min(1).max(STORE_SKILL_LIMITS.descriptionMax);
const ListingDescription = z.string().max(STORE_SKILL_LIMITS.listingDescription);
const UnitName = z.string().min(1).max(200);

/** A person (or a bot) as a view names them: their id and display name. */
export const SkillPersonRef = z.strictObject({ id: Id, name: z.string().min(1).max(200) });
export type SkillPersonRef = z.infer<typeof SkillPersonRef>;

/** One version as rows and menus name it. */
export const SkillVersionRef = z.strictObject({ seq: Seq, version: SkillSemver });
export type SkillVersionRef = z.infer<typeof SkillVersionRef>;

const textWithin = (bytes: number) =>
  z.string().refine((s) => skillTextBytes(s) <= bytes, { message: `at most ${bytes} bytes` });

const distinct = (keys: readonly string[]): boolean => new Set(keys).size === keys.length;

// ---------------------------------------------------------------- lists (R3)

/** UI-SPEC R3 (D-15, D-17): the five tabs of the Skills section. */
export const SKILL_LIST_TABS = ["mine", "shared", "team", "company", "explore"] as const;
export const SkillListTab = z.enum(SKILL_LIST_TABS);
export type SkillListTab = z.infer<typeof SkillListTab>;

/** `GET /skills?tab=&q=&cursor=`. */
export const SkillListQuery = z.strictObject({
  tab: SkillListTab.default("mine"),
  q: z.string().max(100).optional(),
  cursor: Cursor.optional(),
});
export type SkillListQuery = z.infer<typeof SkillListQuery>;

/**
 * Where a row's skill lives, as the person reads it (`builtin` = shipped with OCW, D-17). Phase 07.45 (D-20): `ocw` is a
 * catalog skill, a company row published by OCW (it has an id, unlike `builtin`).
 */
export const SKILL_OPTION_SCOPES = ["personal", "team", "company", "project", "builtin", "ocw"] as const;
export const SkillOptionScope = z.enum(SKILL_OPTION_SCOPES);
export type SkillOptionScope = z.infer<typeof SkillOptionScope>;

/** The viewer's relation to a row's skill (D-04, D-09, D-17, D-19, D-20). */
export const SKILL_ROW_STATES = ["none", "installed", "required", "builtin", "hidden", "archived"] as const;
export const SkillRowState = z.enum(SKILL_ROW_STATES);
export type SkillRowState = z.infer<typeof SkillRowState>;

/**
 * D-20: why another skill with the same name wins for the viewer. Phase 07.45 (D-17): `replaced_by_own` is a catalog
 * skill hidden by a same-name skill of the person or the company.
 */
export const SKILL_HIDDEN_REASONS = [
  "required_unit",
  "required_company",
  "more_recent",
  "replaced_by_own",
] as const;
export const SkillHiddenReason = z.enum(SKILL_HIDDEN_REASONS);
export type SkillHiddenReason = z.infer<typeof SkillHiddenReason>;

/** Phase 07.45 (D-09): a built-in pack's id (`packs.json`), stable across builds. */
export const SkillPackId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
export type SkillPackId = z.infer<typeof SkillPackId>;

/** A built-in pack as views name it: its id and title from the loaded catalog. */
export const SkillPackRef = z.strictObject({ id: SkillPackId, title: z.string().min(1).max(120) });
export type SkillPackRef = z.infer<typeof SkillPackRef>;

/** At most this many packs list one catalog skill (D-20 "Part of"). */
export const SKILL_PACKS_PER_SKILL_MAX = 19;

/** Why the viewer cannot install a row's skill (a subset of `SKILL_HTTP_REFUSAL_CODES`). */
export const SKILL_INSTALL_REASONS = ["skill_install_cap", "skill_archived"] as const;
export const SkillInstallReason = z.enum(SKILL_INSTALL_REASONS);
export type SkillInstallReason = z.infer<typeof SkillInstallReason>;

/** D-18: an install offer's state (the `skill_share_offers.state` list). */
export const SKILL_OFFER_STATES = ["offered", "installed", "rejected"] as const;
export const SkillOfferState = z.enum(SKILL_OFFER_STATES);
export type SkillOfferState = z.infer<typeof SkillOfferState>;

/** `POST /skill-offers/:skillId/install | reject` (R8): the recipient's offer after the act. */
export const SkillOfferDecision = z.strictObject({ skillId: Id, state: SkillOfferState });
export type SkillOfferDecision = z.infer<typeof SkillOfferDecision>;

/** A skill's scope with the names the row shows (no unit or project for personal, company and built-in skills). */
export const SkillRowScope = z.strictObject({
  kind: SkillOptionScope,
  unitId: Id.optional(),
  unitName: UnitName.optional(),
  projectId: Id.optional(),
  projectName: UnitName.optional(),
});
export type SkillRowScope = z.infer<typeof SkillRowScope>;

/** Who requires a skill for the viewer (D-19): the company, or a unit by id. */
export const SkillRequiredBy = z.strictObject({
  kind: z.enum(["org", "unit"]),
  unitId: Id.optional(),
  unitName: UnitName.optional(),
});
export type SkillRequiredBy = z.infer<typeof SkillRequiredBy>;

/** The viewer's side of a row: state, channel, pin, why it is required or hidden, and whether they may install. */
export const SkillRowViewer = z.strictObject({
  state: SkillRowState,
  channel: SkillChannel,
  pinnedVersion: SkillVersionRef.optional(),
  requiredBy: SkillRequiredBy.optional(),
  /** The same-name winner (D-20); `unitName` names the unit whose rule requires it (`required_unit`). */
  hiddenBy: z
    .strictObject({ skillId: Id, title: Title, reason: SkillHiddenReason, unitName: UnitName.optional() })
    .optional(),
  maintainer: z.boolean(),
  canInstall: z.boolean(),
  installReason: SkillInstallReason.optional(),
});
export type SkillRowViewer = z.infer<typeof SkillRowViewer>;

/**
 * UI-SPEC R3: one row of a Skills list. `id`, `owner` and `stable` are null only for built-in rows. Row badges derive
 * from `stable`, `archived` and `viewer`; there is no separate badges field.
 */
export const SkillRowView = z
  .strictObject({
    id: Id.nullable(),
    name: SkillName,
    title: Title,
    description: ListingDescription,
    scope: SkillRowScope,
    owner: SkillPersonRef.nullable(),
    viewer: SkillRowViewer,
    stable: z
      .strictObject({ seq: Seq, version: SkillSemver, outsideContent: z.boolean(), warnings: Count })
      .nullable(),
    archived: z.boolean(),
    sharedCount: Count.optional(),
    offer: z.strictObject({ by: SkillPersonRef, at: IsoDateTime, state: SkillOfferState }).optional(),
  })
  .refine((row) => (row.id === null) === (row.scope.kind === "builtin"), {
    message: "only a built-in row has no id",
    path: ["id"],
  });
export type SkillRowView = z.infer<typeof SkillRowView>;

/** The fixed group keys of the five tabs; Team groups use `unit:<uuid>` instead. */
export const SKILL_LIST_GROUP_KEYS = [
  "yours",
  "in_use",
  "offers",
  "shared",
  "company",
  "available",
  "builtin",
] as const;
export const SkillListGroupKey = z
  .string()
  .refine(
    (key) =>
      (SKILL_LIST_GROUP_KEYS as readonly string[]).includes(key) ||
      (key.startsWith("unit:") && Id.safeParse(key.slice(5)).success),
    { message: "a fixed group key or unit:<uuid>" },
  );
export type SkillListGroupKey = z.infer<typeof SkillListGroupKey>;

/** One group of a tab: up to 50 rows, `cursor` present while more rows remain. */
export const SkillListGroup = z.strictObject({
  key: SkillListGroupKey,
  label: z.string().min(1).max(120),
  unit: z.strictObject({ id: Id, kind: UnitKind }).optional(),
  rows: z.array(SkillRowView).max(50),
  cursor: Cursor.optional(),
});
export type SkillListGroup = z.infer<typeof SkillListGroup>;

/** `GET /skills` answer: the tab and its groups (never a flat list). */
export const SkillListResponse = z.strictObject({
  tab: SkillListTab,
  groups: z.array(SkillListGroup).max(100),
});
export type SkillListResponse = z.infer<typeof SkillListResponse>;

// ---------------------------------------------------------------- one skill (R4)

/** The tabs a skill page may show (Access only for maintainers; built-in skills Overview and Files only). */
export const SKILL_PAGE_TABS = ["overview", "files", "versions", "usage", "access"] as const;
export const SkillPageTab = z.enum(SKILL_PAGE_TABS);
export type SkillPageTab = z.infer<typeof SkillPageTab>;

/** Where an imported skill came from (D-29): host, repository path, ref and a short commit, as plain text. */
export const SkillSourceView = z.strictObject({
  kind: z.enum(["zip", "git"]),
  host: z.string().min(1).max(253).optional(),
  path: z.string().min(1).max(500).optional(),
  ref: z.string().min(1).max(100).optional(),
  commit: z
    .string()
    .regex(/^[0-9a-f]{7,40}$/)
    .optional(),
  filename: z.string().min(1).max(255).optional(),
});
export type SkillSourceView = z.infer<typeof SkillSourceView>;

/** UI-SPEC § 2.3: the "About this skill" facts of the shown version. */
export const SkillFactsView = z.strictObject({
  license: z.string().max(200).optional(),
  compatibility: z.string().max(STORE_SKILL_LIMITS.compatibilityMax).optional(),
  metadata: z.record(z.string().max(64), z.string().max(1024)).optional(),
  /** `allowed-tools` as tokens (D-55): the skill narrows a turn's tools to these, never adds any. */
  allowedTools: z.array(z.string().min(1).max(200)).max(100),
  otherKeys: z.record(z.string().max(64), z.string().max(8192)),
  fileCount: Count,
  scriptCount: Count,
  source: SkillSourceView.optional(),
});
export type SkillFactsView = z.infer<typeof SkillFactsView>;

/** Why Delete is disabled on a skill page (UI-SPEC § 2.8). */
export const SKILL_DELETE_REASONS = ["installed_by_others", "scoped"] as const;
export const SkillDeleteReason = z.enum(SKILL_DELETE_REASONS);
export type SkillDeleteReason = z.infer<typeof SkillDeleteReason>;

/**
 * `GET /skills/:id` (R4): the header, the facts and body of the shown version, the strips (outside content, archived,
 * offer, hidden by) and the tabs and acts the viewer may use. `running` is the version the viewer runs (null when not
 * installed); `shown` is the version this answer describes (`?v=`).
 */
export const SkillDetailView = z.strictObject({
  id: Id,
  name: StoreSkillName,
  title: Title,
  description: Description,
  scope: SkillRowScope,
  /** The person who owns the skill; null for a catalog skill (scope `ocw`), whose publisher is OCW (07.45 D-07). */
  owner: SkillPersonRef.nullable(),
  /** Present exactly when the skill is a catalog skill: the built-in packs that list it (07.45 D-20). */
  catalog: z.strictObject({ packs: z.array(SkillPackRef).max(SKILL_PACKS_PER_SKILL_MAX) }).optional(),
  viewer: SkillRowViewer,
  stable: SkillVersionRef.nullable(),
  candidate: SkillVersionRef.nullable(),
  running: SkillVersionRef.nullable(),
  shown: SkillVersionRef,
  /** The shown version's `SKILL.md` body, frontmatter removed. */
  body: textWithin(STORE_SKILL_LIMITS.textBytes),
  facts: SkillFactsView,
  outsideContent: z.boolean(),
  archived: z.boolean(),
  published: z.strictObject({ at: IsoDateTime, by: SkillPersonRef }).optional(),
  offer: z.strictObject({ by: SkillPersonRef, at: IsoDateTime, state: SkillOfferState }).optional(),
  pendingReview: z.strictObject({ reviewId: Id, seq: Seq, mayDecide: z.boolean() }).optional(),
  workingCopy: z.strictObject({ baseSeq: Seq, changedFiles: Count }).optional(),
  updatedAt: IsoDateTime,
  tabs: z.array(SkillPageTab).min(1).max(SKILL_PAGE_TABS.length),
  acts: z.strictObject({
    share: z.boolean(),
    publish: z.boolean(),
    enforce: z.boolean(),
    archive: z.boolean(),
    delete: z.boolean(),
    deleteReason: SkillDeleteReason.optional(),
  }),
});
export type SkillDetailView = z.infer<typeof SkillDetailView>;

/** `GET /skills/builtin/:name`: a skill shipped with OCW (Overview and Files only). */
export const BuiltinSkillView = z.strictObject({
  name: SkillName,
  title: Title,
  description: Description,
  body: textWithin(STORE_SKILL_LIMITS.textBytes),
  files: z.array(SkillPath).max(STORE_SKILL_LIMITS.files),
});
export type BuiltinSkillView = z.infer<typeof BuiltinSkillView>;

/**
 * How a version was made (`skill_versions.origin`). Phase 07.45 (D-06): `catalog` is a built-in OCW skill's version,
 * written only by the catalog sync and authored by nobody.
 */
export const SKILL_VERSION_ORIGINS = ["editor", "agent", "import", "catalog"] as const;
export const SkillVersionOrigin = z.enum(SKILL_VERSION_ORIGINS);
export type SkillVersionOrigin = z.infer<typeof SkillVersionOrigin>;

/** The badges of a Versions row (UI-SPEC § 2.6). */
export const SKILL_VERSION_LABELS = [
  "stable",
  "candidate",
  "pinned",
  "required",
  "in_review",
  "not_approved",
] as const;
export const SkillVersionLabel = z.enum(SKILL_VERSION_LABELS);
export type SkillVersionLabel = z.infer<typeof SkillVersionLabel>;

/** One row of `GET /skills/:id/versions`: who made it, how, the flag, the review and the finding counts. */
export const SkillVersionView = z.strictObject({
  id: Id,
  seq: Seq,
  version: SkillSemver,
  changelog: z.string().max(STORE_SKILL_LIMITS.changelogMax).nullable(),
  origin: SkillVersionOrigin,
  /** `user` is null only for an `origin: "catalog"` version, published by OCW (07.45 D-07). */
  author: z.strictObject({ user: SkillPersonRef.nullable(), agent: SkillPersonRef.nullable() }),
  createdAt: IsoDateTime,
  outsideContent: z.boolean(),
  reviewed: z.strictObject({ by: SkillPersonRef, at: IsoDateTime }).nullable(),
  findings: z.strictObject({ block: Count, warn: Count }),
  labels: z.array(SkillVersionLabel).max(SKILL_VERSION_LABELS.length),
  fileCount: Count,
  bytes: Count,
  manifestSha256: Sha256Hex,
});
export type SkillVersionView = z.infer<typeof SkillVersionView>;

/** A working-copy file's change, or `none` for an unchanged file / a saved version. */
export const SKILL_FILE_CHANGES = ["none", "changed", "new", "deleted", "conflict"] as const;
export const SkillFileChange = z.enum(SKILL_FILE_CHANGES);
export type SkillFileChange = z.infer<typeof SkillFileChange>;

/** Which tree a file answer describes: a saved version or the viewer's working copy. */
export const SkillTreeSource = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("version"), seq: Seq }),
  z.strictObject({ kind: z.literal("working"), baseSeq: Seq }),
]);
export type SkillTreeSource = z.infer<typeof SkillTreeSource>;

const SkillFileKind = z.enum(["text", "binary"]);

/** `GET /skills/:id/versions/:seq/files`: the tree of one version (or of the working copy). */
export const SkillFileTreeView = z.strictObject({
  source: SkillTreeSource,
  files: z
    .array(
      z.strictObject({
        path: SkillPath,
        kind: SkillFileKind,
        bytes: Count,
        sha256: Sha256Hex,
        change: SkillFileChange,
      }),
    )
    .max(STORE_SKILL_LIMITS.files),
});
export type SkillFileTreeView = z.infer<typeof SkillFileTreeView>;

/**
 * `GET /skills/:id/versions/:seq/files/*`: one file. Text comes in pages of up to `textBytes` from `offset` (a stored
 * text file is never larger, so it answers whole; agents page at `readBytes` through `ocw_skill_read`), `nextOffset`
 * present while more remains; a binary file has no text, only a short-lived presigned `downloadUrl` (07.27-11: issued
 * after the read decision, forced attachment, an id-only key).
 */
export const SkillFileContentView = z
  .strictObject({
    path: SkillPath,
    kind: SkillFileKind,
    bytes: Count,
    sha256: Sha256Hex,
    text: textWithin(STORE_SKILL_LIMITS.textBytes).optional(),
    downloadUrl: z
      .url({ protocol: /^https?$/ })
      .max(4096)
      .optional(),
    offset: Count,
    nextOffset: z.number().int().min(1).optional(),
    readOnly: z.boolean(),
  })
  .refine((f) => (f.kind === "text") === (f.text !== undefined), {
    message: "text files carry text, binary files none",
    path: ["text"],
  })
  .refine((f) => f.kind === "binary" || f.downloadUrl === undefined, {
    message: "only binary files carry a download URL",
    path: ["downloadUrl"],
  });
export type SkillFileContentView = z.infer<typeof SkillFileContentView>;

/** `GET /skills/:id/diff?from=&to=`: changed files between two versions, text bodies for text files. */
export const SkillDiffView = z.strictObject({
  from: SkillVersionRef,
  to: SkillVersionRef,
  files: z
    .array(
      z.strictObject({
        path: SkillPath,
        status: z.enum(["added", "modified", "removed"]),
        kind: SkillFileKind,
        before: textWithin(STORE_SKILL_LIMITS.textBytes).optional(),
        after: textWithin(STORE_SKILL_LIMITS.textBytes).optional(),
        bytesBefore: Count.optional(),
        bytesAfter: Count.optional(),
      }),
    )
    .max(STORE_SKILL_LIMITS.files * 2),
  added: Count,
  modified: Count,
  removed: Count,
});
export type SkillDiffView = z.infer<typeof SkillDiffView>;

/** `GET /skills/:id/usage` (D-16): counts per surface over 30 days and install counts; never who or what was said. */
export const SkillUsageView = z.strictObject({
  days: z.literal(30),
  uses: z.strictObject({ bot: Count, work_zone: Count, ai_chat: Count }),
  installedBy: Count,
  installedOnBots: Count,
  requiredFor: Count,
});
export type SkillUsageView = z.infer<typeof SkillUsageView>;

// ---------------------------------------------------------------- installs and the working copy (R4, R5, R7)

/** `POST /skills/:id/install`: stable by default; a pin names the version id. */
export const InstallSkillRequest = z.strictObject({
  channel: SkillChannel.optional(),
  pinnedVersionId: Id.optional(),
});
export type InstallSkillRequest = z.infer<typeof InstallSkillRequest>;

/** `PATCH /skills/:id/install` (and a bot install): the channel and the pin (null = follow the channel). */
export const PatchInstallRequest = z.strictObject({
  channel: SkillChannel,
  pinnedVersionId: Id.nullable(),
});
export type PatchInstallRequest = z.infer<typeof PatchInstallRequest>;

/** `POST /skills/:id/rollback`: make an older version stable again. */
export const RollbackRequest = z.strictObject({ seq: Seq });
export type RollbackRequest = z.infer<typeof RollbackRequest>;

/** A working-copy change (`skill_working_files.change`). */
export const SKILL_WORKING_CHANGES = ["added", "modified", "deleted", "renamed"] as const;
export const SkillWorkingChange = z.enum(SKILL_WORKING_CHANGES);
export type SkillWorkingChange = z.infer<typeof SkillWorkingChange>;

/** `GET /skills/:id/working` (D-59): the viewer's own working copy, its base and its changed files. */
export const WorkingCopyView = z.strictObject({
  skillId: Id,
  base: SkillVersionRef,
  draftId: Id.nullable(),
  files: z
    .array(
      z.strictObject({
        path: SkillPath,
        change: SkillWorkingChange,
        fromPath: SkillPath.optional(),
        kind: SkillFileKind,
        bytes: Count,
        sha256: Sha256Hex.nullable(),
        conflict: z.boolean(),
      }),
    )
    .max(STORE_SKILL_LIMITS.files * 2),
  updatedAt: IsoDateTime,
});
export type WorkingCopyView = z.infer<typeof WorkingCopyView>;

/** `PUT /skills/:id/working/files/*`: the new text and the sha the editor started from (null for a new file). */
export const PutWorkingFileRequest = z.strictObject({
  text: textWithin(STORE_SKILL_LIMITS.textBytes),
  baseSha: Sha256Hex.nullable(),
});
export type PutWorkingFileRequest = z.infer<typeof PutWorkingFileRequest>;

/** `POST /skills/:id/working/rename`: `SKILL.md` is never renamed, and nothing is renamed to it. */
export const RenameWorkingFileRequest = z
  .strictObject({ from: SkillPath, to: SkillPath })
  .refine((r) => r.from !== "SKILL.md" && r.to.toLowerCase() !== "skill.md" && r.from !== r.to, {
    message: "every skill keeps its SKILL.md",
  });
export type RenameWorkingFileRequest = z.infer<typeof RenameWorkingFileRequest>;

/** `POST /skills/:id/working/save` (D-04): which part of the version moves, and what changed. */
export const SaveVersionRequest = z.strictObject({
  bump: z.enum(["patch", "minor", "major"]),
  changelog: z.string().min(STORE_SKILL_LIMITS.changelogMin).max(STORE_SKILL_LIMITS.changelogMax),
});
export type SaveVersionRequest = z.infer<typeof SaveVersionRequest>;

/** The 409 of a save: the version saved meanwhile and the files changed on both sides. */
export const SaveVersionConflict = z.strictObject({
  code: z.literal("skill_base_moved"),
  current: SkillVersionRef,
  conflicts: z.array(SkillPath).min(1).max(STORE_SKILL_LIMITS.files),
});
export type SaveVersionConflict = z.infer<typeof SaveVersionConflict>;

/** `POST /skills` (R7, D-13): a new personal skill, optionally from an agent's draft. */
export const CreateSkillRequest = z.strictObject({
  title: Title,
  name: StoreSkillName,
  description: Description,
  body: textWithin(STORE_SKILL_LIMITS.textBytes),
  allowedTools: z.string().max(1024).optional(),
  license: z.string().max(200).optional(),
  draftId: Id.optional(),
});
export type CreateSkillRequest = z.infer<typeof CreateSkillRequest>;

/** `POST /skills` 201 (R7): the new personal skill, already installed for its creator. */
export const CreateSkillResponse = z.strictObject({ skillId: Id });
export type CreateSkillResponse = z.infer<typeof CreateSkillResponse>;

/** `POST /skills/:id/working/save` 201 (D-04): the version the working copy became. */
export const SaveVersionResponse = SkillVersionRef;
export type SaveVersionResponse = z.infer<typeof SaveVersionResponse>;

/** A MIME type as an upload declares it (`image/png`); signed into the presigned PUT. */
const ContentType = z
  .string()
  .max(127)
  .regex(/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i, "a content type such as image/png");

/**
 * `POST /skills/:id/working/upload` (D-02): one binary file of the working copy, by its size and sha256. The bytes go
 * to object storage through the presigned PUT; Save version reads them back and checks size, hash and program headers.
 */
export const StartWorkingUploadRequest = z
  .strictObject({
    path: SkillPath,
    bytes: z.number().int().min(1).max(STORE_SKILL_LIMITS.binaryBytes),
    contentType: ContentType,
    sha256: Sha256Hex,
  })
  .refine((r) => r.path.toLowerCase() !== "skill.md", { message: "SKILL.md is a text file" });
export type StartWorkingUploadRequest = z.infer<typeof StartWorkingUploadRequest>;

/**
 * The upload's answer: a short-lived PUT URL and the headers it was signed with, or `uploadUrl: null` when object
 * storage already holds exactly these bytes (nothing to send).
 */
export const WorkingUploadView = z.strictObject({
  uploadUrl: z
    .url({ protocol: /^https?$/ })
    .max(4096)
    .nullable(),
  headers: z.record(z.string().max(100), z.string().max(1024)),
  expiresAt: IsoDateTime.nullable(),
});
export type WorkingUploadView = z.infer<typeof WorkingUploadView>;

/** `POST /skills/:id/working/load-draft` (D-12, the card's Edit): the person's own update draft of this skill. */
export const LoadDraftRequest = z.strictObject({ draftId: Id });
export type LoadDraftRequest = z.infer<typeof LoadDraftRequest>;

// ---------------------------------------------------------------- sharing and rules (R8, R9)

/** D-18: what a grantee may do with a personal skill. */
export const SKILL_GRANT_LEVELS = ["use", "edit"] as const;
export const SkillGrantLevel = z.enum(SKILL_GRANT_LEVELS);
export type SkillGrantLevel = z.infer<typeof SkillGrantLevel>;

/** One grant of `GET /skills/:id/grants`: a person (with the offer's state) or a unit (with its install count). */
export const SkillGrantView = z.discriminatedUnion("kind", [
  z.strictObject({
    id: Id,
    kind: z.literal("user"),
    grantee: SkillPersonRef,
    level: SkillGrantLevel,
    offer: SkillOfferState.nullable(),
    createdAt: IsoDateTime,
  }),
  z.strictObject({
    id: Id,
    kind: z.literal("unit"),
    grantee: z.strictObject({ id: Id, name: UnitName, unitKind: UnitKind }),
    level: SkillGrantLevel,
    members: Count,
    installed: Count,
    createdAt: IsoDateTime,
  }),
]);
export type SkillGrantView = z.infer<typeof SkillGrantView>;

/** `POST /skills/:id/grants`: up to `shareGrantees` people or units (a unit counts once), each once. */
export const ShareSkillRequest = z.strictObject({
  grants: z
    .array(z.strictObject({ kind: z.enum(["user", "unit"]), id: Id, level: SkillGrantLevel }))
    .min(1)
    .max(STORE_SKILL_LIMITS.shareGrantees)
    .refine((grants) => distinct(grants.map((g) => `${g.kind}:${g.id}`)), { message: "each grantee once" }),
});
export type ShareSkillRequest = z.infer<typeof ShareSkillRequest>;

/** Who a rule requires a skill for (D-19). */
export const SkillRuleTarget = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("org") }),
  z.strictObject({ kind: z.literal("unit"), unitId: Id }),
]);
export type SkillRuleTarget = z.infer<typeof SkillRuleTarget>;

/** One rule of `GET /skills/:id/rules` (a mandatory install row; `id` is its id). */
export const SkillRuleView = z.strictObject({
  id: Id,
  target: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("org") }),
    z.strictObject({ kind: z.literal("unit"), unitId: Id, unitName: UnitName, unitKind: UnitKind }),
  ]),
  /** null = follows stable. */
  pinned: SkillVersionRef.nullable(),
  createdAt: IsoDateTime,
  createdBy: SkillPersonRef,
  canChange: z.boolean(),
});
export type SkillRuleView = z.infer<typeof SkillRuleView>;

/** `POST /skills/:id/rules`: the target and `stable` or a version seq to keep. */
export const CreateSkillRuleRequest = z.strictObject({
  target: SkillRuleTarget,
  version: z.union([z.literal("stable"), Seq]),
});
export type CreateSkillRuleRequest = z.infer<typeof CreateSkillRuleRequest>;

/** `GET /skills/:id/rules/impact?target=`: people newly covered, whether all of them read it, and who is at the cap. */
export const SkillRuleImpactView = z.strictObject({
  target: SkillRuleTarget,
  people: Count,
  readable: z.boolean(),
  atCap: Count,
});
export type SkillRuleImpactView = z.infer<typeof SkillRuleImpactView>;

/**
 * A unit or project the viewer may publish to or enforce on (Access tab, dialogs). `readable` (enforce targets): every
 * person a rule there covers reads the skill. 07.27-27: a publish target also carries how many people may review a
 * publish there (`reviewers`) and whether the viewer is the only one (`selfOnly`, the dialog's self-review line, § 6.1).
 * 07.27-39: and whether a skill there already has this skill's name (`nameTaken`, the dialog's name-clash check; the
 * publish route refuses it with `skill_name_taken` either way).
 */
const SkillTargetUnit = z.strictObject({
  id: Id,
  name: UnitName,
  kind: UnitKind,
  readable: z.boolean(),
  reviewers: Count.optional(),
  selfOnly: z.boolean().optional(),
  nameTaken: z.boolean().optional(),
});

/**
 * `GET /skills/:id/access` (maintainers): scope, grants, rules and the targets the viewer may use. `reviewers` counts who
 * may review a promote in the skill's own scope (0 for a personal skill, which has none), `reviewersSelfOnly` when the
 * viewer is the only one; `publishTargets.orgReviewers` / `orgSelfOnly` say the same for a publish to the company, and
 * `orgNameTaken` whether a company skill already has this name. 07.27-39 (UI-SPEC § 6.1 Checks): a personal skill with a
 * stable version also answers that version's scan as the publish review will rescan it (`publishFindings`: code,
 * severity, path and line, never the matched text).
 */
export const SkillAccessView = z.strictObject({
  scope: SkillRowScope,
  published: z.strictObject({ at: IsoDateTime, by: SkillPersonRef }).nullable(),
  grants: z.array(SkillGrantView).max(STORE_SKILL_LIMITS.shareGrantees),
  rules: z.array(SkillRuleView).max(500),
  publishTargets: z.strictObject({
    org: z.boolean(),
    units: z.array(SkillTargetUnit).max(500),
    orgReviewers: Count.optional(),
    orgSelfOnly: z.boolean().optional(),
    orgNameTaken: z.boolean().optional(),
  }),
  enforceTargets: z.strictObject({ org: z.boolean(), units: z.array(SkillTargetUnit).max(500) }),
  reviewers: Count,
  reviewersSelfOnly: z.boolean().optional(),
  publishFindings: z.array(SkillFinding).max(500).optional(),
});
export type SkillAccessView = z.infer<typeof SkillAccessView>;

// ---------------------------------------------------------------- built-in packs (07.45-08; D-18, D-19, D-21)

/**
 * A built-in pack as the viewer sees it: its catalog facts (`packs.json`) and, in her organization, how many of its
 * skills are there (active catalog rows she reads) and how many of those are in use for her (installed or Required).
 */
export const SkillPackView = z.strictObject({
  id: SkillPackId,
  title: z.string().min(1).max(120),
  description: z.string().min(1).max(300),
  roles: z.array(z.string().min(1).max(60)).max(20),
  skillCount: Count,
  installedCount: Count,
});
export type SkillPackView = z.infer<typeof SkillPackView>;

/** `GET /skills/packs?q=`: `q` (≤ 100 characters) also matches packs and catalog skills (D-18). */
export const SkillPackListQuery = z.strictObject({ q: z.string().max(100).optional() });
export type SkillPackListQuery = z.infer<typeof SkillPackListQuery>;

/** `GET /skills/packs`: the packs (in catalog order) and, with `q`, the matching catalog skills as standard rows. */
export const SkillPackListResponse = z.strictObject({
  packs: z.array(SkillPackView).max(100),
  skills: z.array(SkillRowView).max(50),
});
export type SkillPackListResponse = z.infer<typeof SkillPackListResponse>;

/**
 * `GET /skills/packs/:packId`: the pack, its skills in pack order as standard rows, and where the viewer may require it
 * (the shape of `SkillAccessView.enforceTargets`: the company, and the units where she holds `skill.enforce`).
 */
export const SkillPackDetailResponse = z.strictObject({
  pack: SkillPackView,
  skills: z.array(SkillRowView).max(STORE_SKILL_LIMITS.installs),
  requireTargets: SkillAccessView.shape.enforceTargets,
});
export type SkillPackDetailResponse = z.infer<typeof SkillPackDetailResponse>;

/** `POST /skills/packs/:packId/install`: what this call installed (the Undo's ids) and what an own skill replaces. */
export const InstallSkillPackResponse = z.strictObject({
  packId: SkillPackId,
  installedSkillIds: z.array(Id).max(STORE_SKILL_LIMITS.installs),
  replacedSkillIds: z.array(Id).max(STORE_SKILL_LIMITS.installs),
});
export type InstallSkillPackResponse = z.infer<typeof InstallSkillPackResponse>;

/** `DELETE /skills/packs/:packId/install`: with `skillIds`, exactly those (Undo); without, every own install of the pack. */
export const UninstallSkillPackRequest = z.strictObject({
  skillIds: z.array(Id).max(STORE_SKILL_LIMITS.installs).optional(),
});
export type UninstallSkillPackRequest = z.infer<typeof UninstallSkillPackRequest>;

/**
 * What the uninstall removed, the pack skills a rule keeps Required for the viewer and (07.45 WR-02, Uninstall pack
 * only) the pack skills it kept because another pack the viewer has fully installed also holds them.
 */
export const UninstallSkillPackResponse = z.strictObject({
  uninstalledSkillIds: z.array(Id).max(STORE_SKILL_LIMITS.installs),
  keptRequiredSkillIds: z.array(Id).max(STORE_SKILL_LIMITS.installs),
  keptInOtherPackSkillIds: z.array(Id).max(STORE_SKILL_LIMITS.installs),
});
export type UninstallSkillPackResponse = z.infer<typeof UninstallSkillPackResponse>;

/** `POST /skills/packs/:packId/require` (D-19): one Required rule per pack skill on the company or a unit. */
export const RequireSkillPackRequest = z.strictObject({ target: SkillRuleTarget });
export type RequireSkillPackRequest = z.infer<typeof RequireSkillPackRequest>;

/** The pack's rules on that target, in pack order (an existing rule is answered as it is). */
export const RequireSkillPackResponse = z.strictObject({
  packId: SkillPackId,
  ruleIds: z.array(Id).max(STORE_SKILL_LIMITS.installs),
});
export type RequireSkillPackResponse = z.infer<typeof RequireSkillPackResponse>;

// ---------------------------------------------------------------- publish and review (R10)

/** Where a personal skill is published (D-26). */
export const SkillPublishTarget = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("unit"), unitId: Id }),
  z.strictObject({ kind: z.literal("org") }),
  z.strictObject({ kind: z.literal("project"), projectId: Id }),
]);
export type SkillPublishTarget = z.infer<typeof SkillPublishTarget>;

/** `POST /skills/:id/publish`. */
export const PublishSkillRequest = z.strictObject({ target: SkillPublishTarget, seq: Seq });
export type PublishSkillRequest = z.infer<typeof PublishSkillRequest>;

/** `POST /skills/:id/promote`: make a candidate stable. */
export const PromoteSkillRequest = z.strictObject({ seq: Seq });
export type PromoteSkillRequest = z.infer<typeof PromoteSkillRequest>;

/** The answer of publish and promote. */
export const SkillReviewStarted = z.strictObject({ reviewId: Id, selfReview: z.boolean() });
export type SkillReviewStarted = z.infer<typeof SkillReviewStarted>;

/**
 * `GET /skill-reviews/by-approval/:approvalId` (07.27-35, UI-SPEC § 6.4): the review a `skill.publish` approval request
 * stands for, so the Approvals page can open its sheet in place. Ids only; the engine's visibility rule decides.
 */
export const SkillReviewRef = z.strictObject({ reviewId: Id });
export type SkillReviewRef = z.infer<typeof SkillReviewRef>;

/** `skill_reviews.status`. */
export const SKILL_REVIEW_STATUSES = ["pending", "approved", "rejected", "withdrawn", "expired"] as const;
export const SkillReviewStatus = z.enum(SKILL_REVIEW_STATUSES);
export type SkillReviewStatus = z.infer<typeof SkillReviewStatus>;

/**
 * `GET /skill-reviews/:id` (D-27): the header, and, while the review is pending, `details` (scan, allowed tools,
 * changes, files) for the people the approval engine shows it to (its deciders and its requester). [07.27-32] Every
 * file is listed scripts first (under `scripts/` or a script extension), then `SKILL.md`, then the rest alphabetically;
 * a text file carries its whole `text` (a reviewer may not read a personal skill through the files route), a binary
 * its size only. Findings never carry the matched text. A decided, withdrawn or expired review has no `details`.
 */
export const SkillReviewView = z.strictObject({
  id: Id,
  growthSuggestionId: Id.optional(),
  skillId: Id,
  title: Title,
  name: StoreSkillName,
  version: SkillVersionRef,
  kind: z.enum(["publish", "promote"]),
  target: z.strictObject({
    kind: z.enum(["unit", "org", "project"]),
    id: Id.optional(),
    name: UnitName.optional(),
  }),
  requestedBy: SkillPersonRef,
  createdAt: IsoDateTime,
  expiresAt: IsoDateTime,
  status: SkillReviewStatus,
  selfReview: z.boolean(),
  mayDecide: z.boolean(),
  manifestSha: Sha256Hex,
  details: z
    .strictObject({
      findings: z.array(SkillFinding).max(500),
      allowedTools: z.array(z.string().min(1).max(200)).max(100),
      hasScripts: z.boolean(),
      changes: z.strictObject({
        base: SkillVersionRef.nullable(),
        added: Count,
        changed: Count,
        removed: Count,
      }),
      files: z
        .array(
          z
            .strictObject({
              path: SkillPath,
              kind: SkillFileKind,
              bytes: Count,
              findings: Count,
              script: z.boolean().optional(),
              text: textWithin(STORE_SKILL_LIMITS.textBytes).optional(),
            })
            .refine((f) => f.kind === "text" || f.text === undefined, {
              message: "binary files carry no text",
              path: ["text"],
            }),
        )
        .max(STORE_SKILL_LIMITS.files),
    })
    .optional(),
  decision: z
    .strictObject({
      by: SkillPersonRef,
      at: IsoDateTime,
      outcome: z.enum(["approve", "reject"]),
      selfReviewed: z.boolean(),
      reason: z.string().max(500).optional(),
    })
    .optional(),
});
export type SkillReviewView = z.infer<typeof SkillReviewView>;

/**
 * [07.27-32] A rejection's reason (D-27): 3–280 characters once trimmed (the approval engine's decision note holds at
 * most 280), stored on the review and shown to its author only. The server decides the bounds and answers its own codes
 * (`skill_reason_required` below, `skill_invalid` above); the review sheet keeps people to the same 280.
 */
export const SKILL_REVIEW_REASON_LIMITS = { min: 3, max: 280 } as const;

/**
 * `POST /skill-reviews/:id/decision`: bound to the reviewed manifest (a moved version is `skill_review_stale`). A
 * rejection needs a `reason` (`SKILL_REVIEW_REASON_LIMITS`, checked by the server so it answers its own codes; the
 * schema only caps the transport); approving a version with scripts needs `readScripts: true` (`skill_scripts_unread`).
 */
export const ReviewDecisionRequest = z.strictObject({
  outcome: z.enum(["approve", "reject"]),
  readScripts: z.boolean().optional(),
  reason: z.string().max(2000).optional(),
  manifestSha: Sha256Hex,
});
export type ReviewDecisionRequest = z.infer<typeof ReviewDecisionRequest>;

// ---------------------------------------------------------------- refusal codes (§ 3.4)

/** Person routes answer 4xx `{ code }` from this list; the web maps each code to UI-SPEC words. */
export const SKILL_HTTP_REFUSAL_CODES = [
  "skill_not_found",
  "skill_invalid",
  "skill_blocked",
  "skill_name_taken",
  "skill_name_reserved",
  "skill_cap_reached",
  "skill_install_cap",
  "skill_mandatory",
  "skill_mandatory_cap",
  "skill_share_cap",
  "skill_outside_content",
  "skill_not_maintainer",
  "skill_base_moved",
  "skill_version_cap",
  "skill_shared_with_others",
  "skill_archived",
  "skill_review_pending",
  "skill_review_stale",
  "skill_review_decided",
  "skill_review_expired",
  "skill_scripts_unread",
  "skill_reason_required",
  "skill_bot_scope",
  "skill_audience_too_wide",
  "skill_turn_limit",
  "skill_draft_turn_limit",
  "skill_draft_daily_limit",
  "skill_draft_stale",
  "skill_draft_expired",
  "sandbox_unavailable",
  "compact_busy",
  "compact_not_allowed",
  /** Phase 07.45 (D-14): a content write on a built-in OCW skill. */
  "skill_catalog_read_only",
  /** Phase 07.45-08 (D-18): an unknown pack id, or a pack with no skill in this organization. */
  "skill_pack_not_found",
] as const;
export const SkillHttpRefusalCode = z.enum(SKILL_HTTP_REFUSAL_CODES);
export type SkillHttpRefusalCode = z.infer<typeof SkillHttpRefusalCode>;

/** Import refusals (UI-SPEC § 8.3 words). */
export const SKILL_IMPORT_REFUSAL_CODES = [
  "no_skills",
  "too_large",
  "zip_bomb",
  "encrypted",
  "unsafe_archive",
  "too_many_skills",
  "host_not_allowed",
  "repo_unavailable",
  "forge_unsupported",
  "daily_limit",
  "one_at_a_time",
  "timeout",
  "failed",
  "stale_preview",
  "name_conflict",
  "skill_blocked_in_import",
] as const;
export const SkillImportRefusalCode = z.enum(SKILL_IMPORT_REFUSAL_CODES);
export type SkillImportRefusalCode = z.infer<typeof SkillImportRefusalCode>;

// ---------------------------------------------------------------- import (R13)

const httpsUrl = z
  .string()
  .max(2048)
  .refine(
    (value) => {
      if (!URL.canParse(value)) return false;
      const url = new URL(value);
      return (
        url.protocol === "https:" && url.hostname.length > 0 && url.username === "" && url.password === ""
      );
    },
    { message: "an https address" },
  );

/** `POST /skill-imports` (D-29): a ZIP of at most `importBytes`, or a public Git repository over https. */
export const SkillImportRequest = z.discriminatedUnion("source", [
  z.strictObject({
    source: z.literal("zip"),
    filename: z.string().min(1).max(255),
    bytes: z.number().int().min(1).max(STORE_SKILL_LIMITS.importBytes),
    updateSkillId: Id.optional(),
  }),
  z.strictObject({
    source: z.literal("git"),
    url: httpsUrl,
    ref: z.string().min(1).max(100).optional(),
    updateSkillId: Id.optional(),
  }),
]);
export type SkillImportRequest = z.infer<typeof SkillImportRequest>;

/** `skill_imports.status`. */
export const SKILL_IMPORT_STATUSES = [
  "uploading",
  "parsing",
  "ready",
  "applied",
  "failed",
  "discarded",
  "expired",
] as const;
export const SkillImportStatus = z.enum(SKILL_IMPORT_STATUSES);
export type SkillImportStatus = z.infer<typeof SkillImportStatus>;

/** Why one found skill cannot be imported (UI-SPEC § 8.4). */
export const SkillImportBlock = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("finding"), finding: SkillFinding }),
  z.strictObject({ kind: z.literal("frontmatter"), reason: SkillFrontmatterReason }),
  z.strictObject({ kind: z.literal("limits") }),
]);
export type SkillImportBlock = z.infer<typeof SkillImportBlock>;

/** One skill found by an import. `folder` is its folder inside the archive or repository ("" = the root). */
export const SkillImportItemView = z.strictObject({
  name: z.string().min(1).max(64),
  folder: z.union([z.literal(""), SkillPath]),
  title: Title,
  description: z.string().max(STORE_SKILL_LIMITS.descriptionMax),
  fileCount: Count,
  scriptCount: Count,
  bytes: Count,
  findings: z.array(SkillFinding).max(50),
  status: z.enum(["ok", "warnings", "blocked", "conflict"]),
  blockedBy: SkillImportBlock.optional(),
  conflictSkillId: Id.nullable(),
  appliedSkillId: Id.nullable(),
});
export type SkillImportItemView = z.infer<typeof SkillImportItemView>;

/** `GET /skill-imports/:id`: status, refusal, origin and the found skills with the preview hash to apply. */
export const SkillImportView = z.strictObject({
  id: Id,
  source: z.enum(["zip", "git"]),
  status: SkillImportStatus,
  refusal: SkillImportRefusalCode.optional(),
  origin: SkillSourceView.omit({ kind: true }).optional(),
  updateSkillId: Id.nullable(),
  previewHash: Sha256Hex.nullable(),
  skills: z.array(SkillImportItemView).max(STORE_SKILL_LIMITS.importSkills + 1),
  createdAt: IsoDateTime,
  expiresAt: IsoDateTime,
});
export type SkillImportView = z.infer<typeof SkillImportView>;

/** `POST /skill-imports/:id/apply`: the chosen names, bound to the preview the person saw. */
export const ApplySkillImportRequest = z.strictObject({
  names: z
    .array(StoreSkillName)
    .min(1)
    .max(STORE_SKILL_LIMITS.importSkills)
    .refine(distinct, { message: "each name once" }),
  previewHash: Sha256Hex,
});
export type ApplySkillImportRequest = z.infer<typeof ApplySkillImportRequest>;

const ImportText = z.string().min(1).max(200);

/**
 * The `POST /skill-imports/:id/apply` answer (UI-SPEC § 8.5): the new skills, the new version of the updated one, or no
 * change. The import view itself is read again afterwards (`GET /skill-imports/:id`), now `applied`.
 */
export const ApplySkillImportResponse = z.discriminatedUnion("outcome", [
  z.strictObject({
    outcome: z.literal("created"),
    skills: z
      .array(z.strictObject({ skillId: Id, name: ImportText, title: ImportText }))
      .max(STORE_SKILL_LIMITS.importSkills),
  }),
  z.strictObject({
    outcome: z.literal("version"),
    skillId: Id,
    versionId: Id,
    seq: Count,
    semver: ImportText,
    title: ImportText,
  }),
  z.strictObject({ outcome: z.literal("unchanged"), skillId: Id }),
]);
export type ApplySkillImportResponse = z.infer<typeof ApplySkillImportResponse>;

// ---------------------------------------------------------------- bots (R14)

/** `GET /agents/:id/skills` (D-22): the bot's required skills, its installs and whether the viewer may configure. */
export const BotSkillsView = z.strictObject({
  agentId: Id,
  /** A personal agent uses its owner's skills; its section links to Skills instead of listing. */
  personal: z.boolean(),
  inUse: Count.optional(),
  canConfigure: z.boolean(),
  required: z
    .array(
      z.strictObject({
        skillId: Id,
        name: StoreSkillName,
        title: Title,
        scope: SkillRowScope,
        requiredBy: SkillRequiredBy,
        version: SkillVersionRef.optional(),
      }),
    )
    .max(STORE_SKILL_LIMITS.mandatoryEffective * 10),
  installed: z
    .array(
      z.strictObject({
        skillId: Id,
        name: StoreSkillName,
        title: Title,
        scope: SkillRowScope,
        channel: SkillChannel,
        pinnedVersion: SkillVersionRef.nullable(),
        archived: z.boolean(),
      }),
    )
    .max(STORE_SKILL_LIMITS.installs),
  installedCount: Count,
});
export type BotSkillsView = z.infer<typeof BotSkillsView>;

/** Why a skill cannot be installed on a bot (UI-SPEC § 9). */
export const BOT_SKILL_CANDIDATE_REASONS = [
  "audience_too_wide",
  "personal_scope",
  "outside_content",
  "already_installed",
  "archived",
  "install_cap",
] as const;
export const BotSkillCandidateReason = z.enum(BOT_SKILL_CANDIDATE_REASONS);
export type BotSkillCandidateReason = z.infer<typeof BotSkillCandidateReason>;

/** One row of `GET /agents/:id/skills/candidates?q=`. */
export const BotSkillCandidate = z.strictObject({
  skillId: Id,
  name: StoreSkillName,
  title: Title,
  scope: SkillRowScope,
  owner: SkillPersonRef.nullable(),
  canInstall: z.boolean(),
  reason: BotSkillCandidateReason.optional(),
});
export type BotSkillCandidate = z.infer<typeof BotSkillCandidate>;

/** `POST /agents/:id/skills`. */
export const InstallOnBotRequest = z.strictObject({ skillId: Id, channel: SkillChannel.optional() });
export type InstallOnBotRequest = z.infer<typeof InstallOnBotRequest>;

// ---------------------------------------------------------------- conversations and sessions (R16, R18)

/** One skill of the `/` menu (07.27-09 `SlashSkillOption` reads these fields). */
export const SkillOption = z.strictObject({
  name: SkillName,
  title: Title,
  description: ListingDescription,
  version: z.string().min(1).max(32),
  required: z.boolean(),
  scope: SkillOptionScope,
  lastUsedAt: IsoDateTime.nullable(),
});
export type SkillOption = z.infer<typeof SkillOption>;

/** `GET /conversations/:id/skills` (D-21): the skills every reader of the conversation may use. */
export const ConversationSkillsResponse = z.strictObject({ skills: z.array(SkillOption).max(200) });
export type ConversationSkillsResponse = z.infer<typeof ConversationSkillsResponse>;

/**
 * `GET /work-sessions/:id/skills` (UI-SPEC R18, D-23, D-24), per viewer: `pending` = the device has not acked the new
 * bundle yet; an item has no `id` when the viewer cannot read that skill (it is counted in `hidden`).
 */
export const SessionSkillsView = z.strictObject({
  state: z.enum(["loaded", "none", "runtime_too_old", "pending"]),
  skills: z
    .array(
      z.strictObject({
        id: Id.optional(),
        title: Title,
        scope: SkillScope,
        version: z.string().min(1).max(32),
        /** Only the creator sees this after its exact bundle was applied. */
        feedbackVersionId: Id.optional(),
        required: z.boolean(),
      }),
    )
    .max(200),
  hidden: Count,
  shared: z.boolean(),
  deviceOwner: z.boolean(),
});
export type SessionSkillsView = z.infer<typeof SessionSkillsView>;

/** `POST /skills/export`: 1 to 50 distinct skills. */
export const ExportSkillsRequest = z.strictObject({
  ids: z.array(Id).min(1).max(50).refine(distinct, { message: "each skill once" }),
});
export type ExportSkillsRequest = z.infer<typeof ExportSkillsRequest>;

// ---------------------------------------------------------------- the skill_draft card (R11)

/** UI-SPEC § 7: the six states of a `skill_draft` card. */
export const SKILL_DRAFT_CARD_STATES = [
  "pending",
  "saved",
  "discarded",
  "expired",
  "stale",
  "blocked",
] as const;
export const SkillDraftCardState = z.enum(SKILL_DRAFT_CARD_STATES);
export type SkillDraftCardState = z.infer<typeof SkillDraftCardState>;

/** Why a draft cannot be saved as it is: a blocking finding, a taken name or the personal cap. */
export const SKILL_DRAFT_BLOCK_CODES = ["name_taken", "cap_reached", ...SKILL_BLOCKING_CODES] as const;
export const SkillDraftBlockCode = z.enum(SKILL_DRAFT_BLOCK_CODES);
export type SkillDraftBlockCode = z.infer<typeof SkillDraftBlockCode>;

/**
 * D-11, D-12, D-14 (UI-SPEC § 7): the `skill_draft` card as its reader sees it, composed by the API from the draft and
 * its `skill.save` approval (the `AgentCardProfileView` shape). `findings` are warnings only (a blocking one is
 * `blocked`, with its path and line, never its text); `current` is the version an update starts from (null for a new
 * skill; `skillId` is set once saved); `decided.edited` = saved with changes through Edit.
 */
export const SkillDraftCardView = z
  .strictObject({
    draftId: Id,
    mode: z.enum(["new", "update"]),
    state: SkillDraftCardState,
    title: Title,
    name: StoreSkillName,
    description: Description,
    body: textWithin(STORE_SKILL_LIMITS.draftFileBytes),
    files: z
      .array(
        z.strictObject({
          path: SkillPath,
          bytes: Count,
          text: textWithin(STORE_SKILL_LIMITS.draftFileBytes).optional(),
        }),
      )
      .max(STORE_SKILL_LIMITS.draftFiles + 1),
    current: SkillVersionRef.nullable(),
    next: SkillSemver,
    changelog: z.string().max(STORE_SKILL_LIMITS.changelogMax).nullable(),
    changedFiles: Count.nullable(),
    findings: z
      .array(SkillFinding)
      .max(50)
      .refine((findings) => findings.every((f) => f.severity === "warn"), { message: "warnings only" }),
    blocked: z
      .strictObject({
        code: SkillDraftBlockCode,
        path: SkillPath.optional(),
        line: z.number().int().min(1).optional(),
      })
      .optional(),
    outsideContent: z.boolean(),
    expiresAt: IsoDateTime,
    skillId: Id.nullable(),
    mayDecide: z.boolean(),
    /**
     * `edited`: saved through Edit (the New skill form or the working copy), not the card's own Save: "Saved by you
     * with changes" (UI-SPEC § 7).
     */
    decided: z
      .strictObject({ by: z.string().min(1).max(200), at: IsoDateTime, edited: z.boolean() })
      .optional(),
    /**
     * Where the draft came from, for the New skill form's strip "From {agentName}'s draft in «{chatTitle}»." (UI-SPEC
     * § 3): the drafting agent's name and the chat's title (null when the conversation has none the asker can read).
     */
    source: z
      .strictObject({
        agentName: z.string().min(1).max(200),
        chatTitle: z.string().min(1).max(200).nullable(),
      })
      .optional(),
    /** ADR-0160: the person's own copy of a skill somebody else maintains. */
    copy: z.boolean().optional(),
    /** ADR-0160: `files` lists only what changes. The other files of the skill stay. */
    partial: z.boolean().optional(),
    /** ADR-0160: a saved one. `undone`: it went back since. `mayUndo`: what it saved is still in use. */
    undone: z.boolean().optional(),
    mayUndo: z.boolean().optional(),
  })
  .refine(
    (card) =>
      card.mode === "update" ? card.current !== null && card.skillId !== null : card.current === null,
    {
      message: "an update names its skill and current version; a new skill has no current version",
      path: ["current"],
    },
  );
export type SkillDraftCardView = z.infer<typeof SkillDraftCardView>;
