import { z } from "zod";
import { Id, IsoDateTime } from "./common";
import { UnitKind } from "./permissions";

/**
 * Scoped memory files (Phase 07.2, D-01, ADR-0023). Memory is platform-owned Markdown: virtual `.md` files in
 * PostgreSQL per scope (personal, agent, unit = department/team/project, org), with folders derived from paths and a
 * `MEMORY.md` at every scope root. Pure: no Node APIs (the web and the OpenClaw plugin import it too).
 */

export const MemoryScopeKind = z.enum(["personal", "agent", "unit", "org"]);
export type MemoryScopeKind = z.infer<typeof MemoryScopeKind>;

/** The root file of every scope: created with the scope, never deleted or renamed (only edited). */
export const MEMORY_ROOT_FILE = "MEMORY.md";
export const MEMORY_ROOT_TEMPLATE = "# Memory\n";

export const MEMORY_LIMITS = {
  /** UTF-8 bytes of one file's content. */
  fileBytes: 262_144,
  /** Characters (code points) of a whole path. */
  pathChars: 255,
  /** Characters (code points) of one path segment. */
  segmentChars: 64,
  /** Segments of a path, the file name included. */
  depth: 8,
  /** Live (not deleted) files per scope. */
  filesPerScope: 2_000,
  /** UTF-8 bytes of one `MEMORY.md` injected into a bot turn (truncated beyond). */
  turnFileBytes: 8_192,
  proposalTtlDays: 14,
  pendingProposalsPerRequester: 20,
  /** Characters of a proposal's reason (the bot's note). */
  reasonChars: 280,
  /**
   * 07.26 (D-07), raised to 6 KiB by Phase 33 (D-03): UTF-8 bytes of the root `PROFILE.md` of a personal scope (the
   * owner's profile the agent proposes and the person confirms on the profile card); refused over it, never truncated.
   */
  profileBytes: 6_144,
} as const;

/** Capacity applies only at the scope root. Text is never normalized. */
export function memoryRootUsage(path: string, value: string | number) {
  if (memoryPathKey(path) !== memoryPathKey(MEMORY_ROOT_FILE)) return null;
  const bytes = typeof value === "string" ? utf8Size(value) : value;
  const remaining = MEMORY_LIMITS.turnFileBytes - bytes;
  return {
    bytes,
    remaining: Math.max(0, remaining),
    status: remaining < 0 ? "overflow" : remaining === 0 ? "full" : bytes >= 7_168 ? "near" : "normal",
  } as const;
}

/** Reserve room for the server's authorized reference. Never include it in the editable Markdown. */
export const MEMORY_REFERENCE_RESERVE = 256;

/** Server and editor agree on the exact UTF-8 boundary, including CRLF and supplementary characters. */
export function memorySplitPreview(path: string, content: string) {
  if (memoryRootUsage(path, content)?.status !== "overflow") return null;
  const max = MEMORY_LIMITS.turnFileBytes - MEMORY_REFERENCE_RESERVE;
  let offset = 0;
  let bytes = 0;
  for (const point of content) {
    const cp = point.codePointAt(0) ?? 0;
    bytes += cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (bytes > max) break;
    offset += point.length;
  }
  let boundary = 0;
  for (const match of content.slice(0, offset).matchAll(/(?:\r?\n){2,}/gu))
    boundary = match.index + match[0].length;
  // A saved head is also the source of legacy notes. Never promote a prefix
  // of a list item to a complete fact when there is no paragraph break.
  if (!boundary && !/^\r?\n/u.test(content.slice(offset))) {
    const line = content.lastIndexOf("\n", offset - 1) + 1;
    if (/^[-*+][ \t]/u.test(content.slice(line))) offset = line;
  }
  const head = content.slice(0, boundary || offset);
  const rest = content.slice(head.length);
  return { head, rest, movedBytes: utf8Size(rest) };
}

// ---------------------------------------------------------------- paths (MEM-01, Pitfall 4)

/** Why a path or folder was refused. The parser rejects; it never repairs input. */
export const MemoryPathError = z.enum([
  "empty",
  "absolute",
  "backslash",
  "percent",
  "control",
  "dot_segment",
  "empty_segment",
  "trailing_slash",
  "segment_space",
  "segment_charset",
  "segment_length",
  "depth",
  "length",
  "extension",
]);
export type MemoryPathError = z.infer<typeof MemoryPathError>;

export type MemoryPathResult = { ok: true; path: string } | { ok: false; reason: MemoryPathError };
export type MemoryFolderResult =
  | { ok: true; folder: string }
  | { ok: false; reason: MemoryPathError | "missing_slash" };

/** C0/C1 controls (Cc) and format characters (Cf: bidi overrides, zero-width, BOM). */
const CONTROL = /[\p{Cc}\p{Cf}]/u;
/** Letters, digits, space, dot, underscore and hyphen. */
const SEGMENT_CHARSET = /^[\p{L}\p{N} ._-]+$/u;
const DOTS_ONLY = /^\.+$/;

const codePoints = (s: string) => [...s].length;

/** Checks shared by files and folders, on the NFC form, before splitting. */
function checkWhole(s: string): MemoryPathError | null {
  if (s.length === 0) return "empty";
  if (CONTROL.test(s)) return "control";
  if (s.startsWith("/")) return "absolute";
  if (s.includes("\\")) return "backslash";
  if (s.includes("%")) return "percent";
  return null;
}

function checkSegments(segments: readonly string[]): MemoryPathError | null {
  for (const seg of segments) {
    if (seg.length === 0) return "empty_segment";
    if (DOTS_ONLY.test(seg)) return "dot_segment";
    if (seg.startsWith(" ") || seg.endsWith(" ")) return "segment_space";
    if (!SEGMENT_CHARSET.test(seg)) return "segment_charset";
    if (codePoints(seg) > MEMORY_LIMITS.segmentChars) return "segment_length";
  }
  return null;
}

/**
 * A memory file path: repo-style, relative, `/`-separated, NFC. Accepts letters, digits, space, `.`, `_` and `-` in
 * segments of 1-64 characters, at most 8 segments and 255 characters, ending in a lowercase `.md` file name. Rejects
 * (never fixes) absolute paths, backslashes, any `%` (no decoding), control and bidi characters, empty and dot-only
 * segments, trailing slashes and edge spaces; returns the first failing reason.
 */
export function parseMemoryPath(input: string): MemoryPathResult {
  const s = input.normalize("NFC");
  const whole = checkWhole(s);
  if (whole) return { ok: false, reason: whole };
  if (s.endsWith("/")) return { ok: false, reason: "trailing_slash" };
  const segments = s.split("/");
  const seg = checkSegments(segments);
  if (seg) return { ok: false, reason: seg };
  if (segments.length > MEMORY_LIMITS.depth) return { ok: false, reason: "depth" };
  if (codePoints(s) > MEMORY_LIMITS.pathChars) return { ok: false, reason: "length" };
  const name = segments[segments.length - 1] ?? "";
  if (!name.endsWith(".md") || name.length <= ".md".length) return { ok: false, reason: "extension" };
  return { ok: true, path: s };
}

/**
 * A folder prefix for per-folder rules: the same grammar for its segments, always ending in `/` (so `hr/` can never
 * match `hr-public/`), at most `depth - 1` segments (a file still fits below it).
 */
export function parseMemoryFolder(input: string): MemoryFolderResult {
  const s = input.normalize("NFC");
  const whole = checkWhole(s);
  if (whole) return { ok: false, reason: whole };
  if (!s.endsWith("/")) return { ok: false, reason: "missing_slash" };
  const segments = s.slice(0, -1).split("/");
  const seg = checkSegments(segments);
  if (seg) return { ok: false, reason: seg };
  if (segments.length > MEMORY_LIMITS.depth - 1) return { ok: false, reason: "depth" };
  if (codePoints(s) > MEMORY_LIMITS.pathChars) return { ok: false, reason: "length" };
  return { ok: true, folder: s };
}

/** The case-insensitive uniqueness key of a path or folder (two files never differ only in case). */
export function memoryPathKey(path: string): string {
  return path.normalize("NFC").toLowerCase();
}

/**
 * True when `path` lies under `folder`, compared case-insensitively on segment boundaries: `hr/` covers `HR/a.md` and
 * `hr/x/b.md`, never `hr-public/a.md` nor `hr.md`. A folder without its trailing `/` is read as if it had one.
 */
export function isUnderFolder(path: string, folder: string): boolean {
  const prefix = folder.endsWith("/") ? folder : `${folder}/`;
  return memoryPathKey(path).startsWith(memoryPathKey(prefix));
}

function pathSchema<R extends { ok: true } | { ok: false; reason: string }>(parse: (s: string) => R) {
  return z
    .string()
    .max(1024)
    .overwrite((s) => s.normalize("NFC"))
    .superRefine((s, ctx) => {
      const r = parse(s);
      if (!r.ok) ctx.addIssue({ code: "custom", message: (r as { reason: string }).reason });
    });
}

/** A memory file path (canonical NFC output); the issue message is the `MemoryPathError`. */
export const MemoryPath = pathSchema(parseMemoryPath);
export type MemoryPath = z.infer<typeof MemoryPath>;

/** A folder prefix ending in `/` (canonical NFC output); the issue message is the reason. */
export const MemoryFolder = pathSchema(parseMemoryFolder);
export type MemoryFolder = z.infer<typeof MemoryFolder>;

/** Content of one file, limited in UTF-8 bytes (never characters). */
export const MemoryContent = z
  .string()
  .refine((s) => new TextEncoder().encode(s).length <= MEMORY_LIMITS.fileBytes, {
    message: "memory_file_too_large",
  });
export type MemoryContent = z.infer<typeof MemoryContent>;

// ---------------------------------------------------------------- scopes and files (MEM-01, MEM-02)

/** What the viewer may do in a scope or on a file (the resolver's decision; the web only renders it). */
export const MemoryCapability = z.enum(["read", "write", "promote"]);
export type MemoryCapability = z.infer<typeof MemoryCapability>;

export const MemoryScope = z.object({
  id: Id,
  kind: MemoryScopeKind,
  label: z.string(),
  agentId: Id.nullable(),
  unitId: Id.nullable(),
  unitKind: UnitKind.nullable(),
  viewerCan: z.array(MemoryCapability),
});
export type MemoryScope = z.infer<typeof MemoryScope>;

export const MemoryScopeList = z.object({ scopes: z.array(MemoryScope) });
export type MemoryScopeList = z.infer<typeof MemoryScopeList>;

/** Opens (creating on first use) the caller's personal scope with a bot, or a bot's own scope. */
export const EnsureMemoryScopeRequest = z.object({ kind: z.enum(["personal", "agent"]), agentId: Id });
export type EnsureMemoryScopeRequest = z.infer<typeof EnsureMemoryScopeRequest>;

/** Who changed a file: a person, an agent on behalf of a person, or the workspace itself. */
export const MemoryActor = z.object({
  kind: z.enum(["user", "agent", "system"]),
  id: Id.nullable(),
  displayName: z.string(),
  onBehalfOf: z.object({ id: Id, displayName: z.string() }).nullable(),
});
export type MemoryActor = z.infer<typeof MemoryActor>;

export const MemoryFileMeta = z.object({
  id: Id,
  scopeId: Id,
  path: MemoryPath,
  version: z.number().int().positive(),
  bytes: z.number().int().nonnegative(),
  updatedAt: IsoDateTime,
  updatedBy: MemoryActor,
  /**
   * 07.26 (D-17): the file holds content from outside the workspace (an assistant import); reading it through a memory
   * tool taints the turn and the turn loader never injects it. Absent reads as false until plan 24's routes always send
   * it.
   */
  outsideContent: z.boolean().optional(),
});
export type MemoryFileMeta = z.infer<typeof MemoryFileMeta>;

/** Metadata only; folders are derived from paths (a folder shows iff it holds a visible file). */
export const MemoryFileList = z.object({ scope: MemoryScope, files: z.array(MemoryFileMeta) });
export type MemoryFileList = z.infer<typeof MemoryFileList>;

export const MemoryReference = z
  .strictObject({
    kind: z.enum(["continuation", "index", "file", "person"]),
    path: MemoryPath,
    label: z.string().min(1).max(255),
    personId: Id.optional(),
  })
  .refine((value) =>
    value.kind === "person"
      ? value.personId !== undefined && value.path.toLowerCase() === `people/${value.personId}.md`
      : !value.personId,
  );
export const MemoryReferences = z.array(MemoryReference).max(50);
export type MemoryReferences = z.infer<typeof MemoryReferences>;

export const MemorySpill = z.strictObject({
  path: MemoryPath.refine(
    (p) => /^topics\/main-[0-9a-f-]+\.md$/u.test(p) && Id.safeParse(p.slice(12, -3)).success,
  ),
  content: MemoryContent.min(1),
});
export type MemorySpill = z.infer<typeof MemorySpill>;

export const MemoryFile = MemoryFileMeta.extend({
  references: MemoryReferences.optional(),
  overflow: z.boolean().optional(),
  content: z.string(),
  viewerCan: z.array(MemoryCapability),
});
export type MemoryFile = z.infer<typeof MemoryFile>;

export const CreateMemoryFileRequest = z.object({ path: MemoryPath, content: MemoryContent });
export type CreateMemoryFileRequest = z.infer<typeof CreateMemoryFileRequest>;

const ExpectedVersion = z.number().int().positive();

export const UpdateMemoryFileRequest = z.object({ content: MemoryContent, expectedVersion: ExpectedVersion });
export type UpdateMemoryFileRequest = z.infer<typeof UpdateMemoryFileRequest>;

export const RenameMemoryFileRequest = z.object({ path: MemoryPath, expectedVersion: ExpectedVersion });
export type RenameMemoryFileRequest = z.infer<typeof RenameMemoryFileRequest>;

export const DeleteMemoryFileQuery = z.object({ expectedVersion: z.coerce.number().int().positive() });
export type DeleteMemoryFileQuery = z.infer<typeof DeleteMemoryFileQuery>;

export const RestoreMemoryRevisionRequest = z.object({
  version: z.number().int().positive(),
  expectedVersion: ExpectedVersion,
});
export type RestoreMemoryRevisionRequest = z.infer<typeof RestoreMemoryRevisionRequest>;

// ---------------------------------------------------------------- history (MEM-02)

export const MemoryRevisionOp = z.enum(["create", "update", "append", "rename", "delete", "restore"]);
export type MemoryRevisionOp = z.infer<typeof MemoryRevisionOp>;

export const MemoryRevisionMeta = z.object({
  version: z.number().int().positive(),
  op: MemoryRevisionOp,
  path: MemoryPath,
  linesAdded: z.number().int().nonnegative(),
  linesRemoved: z.number().int().nonnegative(),
  author: MemoryActor,
  /** Set when an approved proposal wrote this revision. */
  approvalRequestId: Id.nullable(),
  /** Who approved that proposal (07.2-13: "Approved by {person}"); null or absent otherwise. */
  approvedBy: z.object({ id: Id, displayName: z.string() }).nullable().optional(),
  createdAt: IsoDateTime,
});
export type MemoryRevisionMeta = z.infer<typeof MemoryRevisionMeta>;

export const MemoryRevision = MemoryRevisionMeta.extend({ content: z.string() });
export type MemoryRevision = z.infer<typeof MemoryRevision>;

export const MemoryRevisionList = z.object({ revisions: z.array(MemoryRevisionMeta) });
export type MemoryRevisionList = z.infer<typeof MemoryRevisionList>;

// ---------------------------------------------------------------- search (D-03)

/** `GET /api/v1/memory/search`: always restricted to the files the caller may read. */
export const MemorySearchQuery = z.object({ q: z.string().trim().min(1).max(200), scopeId: Id.optional() });
export type MemorySearchQuery = z.infer<typeof MemorySearchQuery>;

export const MemorySearchHit = z.object({ fileId: Id, scopeId: Id, path: MemoryPath, snippet: z.string() });
export type MemorySearchHit = z.infer<typeof MemorySearchHit>;

export const MemorySearchResult = z.object({ hits: z.array(MemorySearchHit) });
export type MemorySearchResult = z.infer<typeof MemorySearchResult>;

// ---------------------------------------------------------------- sensitive data (MEM-05, D-06)

/** What the detector found. Secrets block every write; the rest is shown to the approver (never auto-approved). */
export const SensitiveFindingKind = z.enum([
  "secret",
  "iban",
  "payment_card",
  "es_nif",
  "es_nie",
  "email",
  "phone",
  "person",
  "location",
  "ip_address",
  /** The extended (Presidio) scan did not answer in time: the human still decides, with this warning shown. */
  "extended_scan_unavailable",
  "extended_scan_partial",
]);
export type SensitiveFindingKind = z.infer<typeof SensitiveFindingKind>;

/** Never a raw value: `samples` are masked by `maskSample`, `lines` are 1-based line numbers. */
export const SensitiveFinding = z.object({
  kind: SensitiveFindingKind,
  severity: z.enum(["block", "warn", "info"]),
  source: z.enum(["builtin", "presidio"]),
  count: z.number().int().nonnegative(),
  samples: z.array(z.string().max(80)).max(3),
  lines: z.array(z.number().int().positive()).max(20),
});
export type SensitiveFinding = z.infer<typeof SensitiveFinding>;

/** A highlighted finding: UTF-16 offsets `[start, end)` into the scanned text. */
export const SensitiveSpan = z
  .object({
    kind: SensitiveFindingKind,
    start: z.number().int().nonnegative(),
    end: z.number().int().positive(),
  })
  .refine((s) => s.end > s.start, { message: "end must be after start" });
export type SensitiveSpan = z.infer<typeof SensitiveSpan>;

const DOT = "•";
const HIDDEN = DOT.repeat(4);

function maskWord(w: string): string {
  const first = [...w][0] ?? "";
  return `${first}${DOT.repeat(3)}`;
}

function maskRaw(kind: SensitiveFindingKind, value: string): string {
  const v = value.trim();
  switch (kind) {
    case "iban": {
      const c = v.replace(/\s+/g, "").toUpperCase();
      return c.length >= 15 ? `${c.slice(0, 4)} ${HIDDEN} ${c.slice(-4)}` : HIDDEN;
    }
    case "payment_card": {
      const d = v.replace(/\D/g, "");
      return d.length >= 12 ? `${HIDDEN} ${d.slice(-4)}` : HIDDEN;
    }
    case "es_nif":
    case "es_nie": {
      const c = v.replace(/[\s-]/g, "").toUpperCase();
      return c.length >= 8 ? `${DOT.repeat(c.length - 4)}${c.slice(-4)}` : HIDDEN;
    }
    case "email": {
      const at = v.lastIndexOf("@");
      if (at < 1 || at === v.length - 1) return HIDDEN;
      return `${maskWord(v.slice(0, at))}${v.slice(at)}`;
    }
    case "phone": {
      const d = v.replace(/\D/g, "");
      if (d.length < 8) return HIDDEN;
      const prefix = v.startsWith("+") ? `+${d.slice(0, 2)} ` : "";
      return `${prefix}${DOT.repeat(3)} ${DOT.repeat(3)} ${d.slice(-3)}`;
    }
    case "person":
    case "location":
      return v.length === 0 ? HIDDEN : v.split(/\s+/).map(maskWord).join(" ");
    case "ip_address": {
      const m = /^(\d{1,3})\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.exec(v);
      return m ? `${m[1]}.${DOT.repeat(3)}.${DOT.repeat(3)}.${DOT.repeat(3)}` : HIDDEN;
    }
    case "secret":
      return v.length >= 16 ? `${v.slice(0, 4)}${HIDDEN}` : HIDDEN;
    case "extended_scan_unavailable":
    case "extended_scan_partial":
      return "";
  }
}

/**
 * The masked sample a finding shows: `ES91 •••• 1332`, `•••• 1111`, `•••••678Z`, `a•••@acme.com`, `+34 ••• ••• 678`,
 * `A••• P•••`, `sk-a••••`. Never the full value: a value too short to mask meaningfully becomes `••••`. Shared by
 * detector layer 1 (contracts) and the Presidio client (API).
 */
export function maskSample(kind: SensitiveFindingKind, value: string): string {
  const out = maskRaw(kind, value);
  const raw = value.trim();
  return raw.length > 0 && out.includes(raw) ? HIDDEN : out;
}

// ---------------------------------------------------------------- proposals (MEM-05, MEM-06)

export const MemoryProposalOp = z.enum(["create", "replace", "append"]);
export type MemoryProposalOp = z.infer<typeof MemoryProposalOp>;

const NamedRef = z.object({ id: Id, displayName: z.string() });

/** What an approver sees for a `memory.write` approval (the kind's view; filtered for the viewer by the API). */
export const MemoryProposalView = z.object({
  spill: MemorySpill.optional(),
  stale: z.boolean().optional(),
  proposalId: Id,
  scope: z.object({ id: Id, kind: MemoryScopeKind, label: z.string() }),
  path: MemoryPath,
  op: MemoryProposalOp,
  /** The version the agent based its proposal on; null for a new file. */
  baseVersion: z.number().int().positive().nullable(),
  /** The file's live version now; differs from `baseVersion` when someone edited it meanwhile. */
  currentVersion: z.number().int().positive().nullable(),
  base: z.string().nullable(),
  proposed: z.string(),
  linesAdded: z.number().int().nonnegative(),
  linesRemoved: z.number().int().nonnegative(),
  findings: z.array(SensitiveFinding).max(50),
  /** Highlighted findings point into the entire change (main text followed by any continuation). */
  spans: z.array(SensitiveSpan).max(200),
  /** How many people could read the file once applied. */
  readerCount: z.number().int().nonnegative(),
  /** The agent read web or tool content during the turn that proposed this. */
  tainted: z.boolean(),
  reason: z.string().max(MEMORY_LIMITS.reasonChars).nullable(),
  requestedBy: z.object({ agent: NamedRef, forUser: NamedRef }),
});
export type MemoryProposalView = z.infer<typeof MemoryProposalView>;

// ---------------------------------------------------------------- realtime and errors

/**
 * `memory.changed`: ids and a version, never a path or content. Private memory: its owner's `user:<id>` stream only.
 * Shared memory: the `user:<id>` stream of each person who may read the file, or once the `org:<id>` stream when the
 * whole organization may (WINDOWS 157).
 */
export const MemoryChangedEvent = z.object({ scopeId: Id, fileId: Id, version: z.number().int().positive() });
export type MemoryChangedEvent = z.infer<typeof MemoryChangedEvent>;

export const MemoryErrorCode = z.enum([
  "memory_path_invalid",
  "memory_version_conflict",
  "memory_path_exists",
  "memory_root_file",
  "memory_file_too_large",
  "memory_scope_full",
  "secret_detected",
  "memory_not_found",
  // 07.26 (D-56): an agent route targets (or renames onto) the root PROFILE.md, which only the profile card writes.
  "profile_card_only",
  // 07.26 (D-49): a rename or write would put outside content in a root file (MEMORY.md, PROFILE.md).
  "outside_content_root",
  // 07.26 (D-07, D-54): a root PROFILE.md of a personal scope over `MEMORY_LIMITS.profileBytes`.
  "profile_too_large",
]);
export type MemoryErrorCode = z.infer<typeof MemoryErrorCode>;

// ---------------------------------------------------------------- the profile (Phase 07.26, D-06, D-07, D-47, D-56)

/** 07.26 (D-07): the owner's profile, at the root of their personal memory scope for one agent. */
export const PROFILE_FILE_NAME = "PROFILE.md";

/**
 * 07.26 (D-07): the profile's ten sections, each optional, always rendered in this order with these headings. Phase 33
 * (D-03) added `people`, `howYouWrite` and `whenToReachYou` and moved `goals`; the seven older keys and headings are
 * unchanged, so a profile saved before still parses (parsing accepts any order).
 */
export const PROFILE_SECTIONS = [
  { key: "whoYouAre", heading: "Who you are" },
  { key: "whatYouDo", heading: "What you do" },
  { key: "people", heading: "People you work with" },
  { key: "toolsYouUse", heading: "Tools you use" },
  { key: "goals", heading: "Goals" },
  { key: "howToTalkToYou", heading: "How to talk to you" },
  { key: "howYouWrite", heading: "How you write" },
  { key: "onMyOwn", heading: "What I may do on my own" },
  { key: "alwaysAskFirst", heading: "What I always ask first" },
  { key: "whenToReachYou", heading: "When I reach out" },
] as const;

export type ProfileSectionKey = (typeof PROFILE_SECTIONS)[number]["key"];
export const ProfileSectionKey = z.enum(
  PROFILE_SECTIONS.map((s) => s.key) as [ProfileSectionKey, ...ProfileSectionKey[]],
);

/** Characters of one profile section. */
export const PROFILE_SECTION_MAX = 1_500;

/** The sections' text, by key; absent or empty sections are not rendered. */
export type ProfileSectionsValue = Partial<Record<ProfileSectionKey, string>>;

const utf8Size = (s: string) => new TextEncoder().encode(s).length;

/**
 * The profile as Markdown (D-07): `## <heading>` and the section's text for each present section, in the fixed order,
 * separated by one blank line and ending with a newline. Nothing else (no title, no date).
 */
export function renderProfileMarkdown(sections: ProfileSectionsValue): string {
  const blocks: string[] = [];
  for (const { key, heading } of PROFILE_SECTIONS) {
    const text = sections[key]?.trim();
    if (text) blocks.push(`## ${heading}\n${text}\n`);
  }
  return blocks.join("\n");
}

const HEADING_TO_KEY: ReadonlyMap<string, ProfileSectionKey> = new Map(
  PROFILE_SECTIONS.map((s) => [`## ${s.heading}`, s.key]),
);
/** A level-two heading line, indented or not: the same rule as `ProfileSectionText`'s refinement (IN-01). */
const LEVEL_TWO_HEADING = /^\s*##\s/u;

/**
 * Reads a `PROFILE.md` back into sections (the card's Edit and re-run paths). A line equal to a known `## <heading>`
 * (trimmed, exact case) opens that section; a section repeated keeps the first. Text before the first known heading,
 * every unknown `##` block and every repeated section go to `other` verbatim (trimmed), never dropped. Section texts are
 * trimmed; an empty section is absent. Not a validator: `ProfileSections` decides sizes.
 */
export function parseProfileMarkdown(md: string): { sections: ProfileSectionsValue; other: string } {
  const sections: ProfileSectionsValue = {};
  const other: string[] = [];
  /** The open section and its lines; null while the lines belong to `other`. */
  const open: { key: ProfileSectionKey | null; lines: string[] } = { key: null, lines: [] };
  const close = () => {
    const text = open.lines.join("\n").trim();
    if (open.key !== null && text) sections[open.key] = text;
    open.key = null;
    open.lines = [];
  };
  for (const line of md.replace(/\r\n?/gu, "\n").split("\n")) {
    const key = HEADING_TO_KEY.get(line.trim());
    if (key !== undefined && sections[key] === undefined && open.key !== key) {
      close();
      open.key = key;
      continue;
    }
    if (key !== undefined || LEVEL_TWO_HEADING.test(line)) {
      // A repeated known section or an unknown `##` heading: its block is kept as other text.
      close();
      other.push(line);
      continue;
    }
    if (open.key === null) other.push(line);
    else open.lines.push(line);
  }
  close();
  return { sections, other: other.join("\n").trim() };
}

/**
 * Phase 33 (security): a section's text may not hold a level-two heading line (optional whitespace, then `##` and a
 * space or tab), after `\r\n` and `\r` become `\n`. Such a line would render into PROFILE.md and re-parse as another
 * section (or as other text), so the card would show the person something they did not approve. Refused, never
 * rewritten. `###` and a `##` mid-line stay allowed.
 */
const PROFILE_SECTION_HEADING_LINE = /^\s*##\s/u;
/**
 * Phase 33 IN-02: a C0 control character or DEL other than tab, line feed and carriage return. Such a character is
 * invisible on the card or rewrites the terminal and log it reaches, and the person never sees what it does. Refused,
 * never stripped.
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this refuses.
const PROFILE_CONTROL_CHARACTER = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;
/** True when `text` holds a character `ProfileSectionText` refuses as a control character (IN-02). */
export const hasProfileControlCharacter = (text: string): boolean => PROFILE_CONTROL_CHARACTER.test(text);
const ProfileSectionText = z
  .string()
  .trim()
  .min(1)
  .max(PROFILE_SECTION_MAX)
  .refine(
    (text) =>
      !text
        .replace(/\r\n?/gu, "\n")
        .split("\n")
        .some((line) => PROFILE_SECTION_HEADING_LINE.test(line)),
    { message: "heading line" },
  )
  .refine((text) => !hasProfileControlCharacter(text), { message: "control character" })
  .optional();

/**
 * The ten sections (D-07, Phase 33 D-03): a strict object, each at most 1,500 characters; at least one present, and the
 * rendered Markdown at most `MEMORY_LIMITS.profileBytes` (6 KiB) UTF-8 bytes.
 */
export const ProfileSections = z
  .strictObject({
    whoYouAre: ProfileSectionText,
    whatYouDo: ProfileSectionText,
    people: ProfileSectionText,
    toolsYouUse: ProfileSectionText,
    goals: ProfileSectionText,
    howToTalkToYou: ProfileSectionText,
    howYouWrite: ProfileSectionText,
    onMyOwn: ProfileSectionText,
    alwaysAskFirst: ProfileSectionText,
    whenToReachYou: ProfileSectionText,
  })
  .superRefine((value, ctx) => {
    if (!PROFILE_SECTIONS.some((s) => value[s.key] !== undefined)) {
      ctx.addIssue({ code: "custom", message: "at least one section" });
      return;
    }
    if (utf8Size(renderProfileMarkdown(value)) > MEMORY_LIMITS.profileBytes) {
      ctx.addIssue({ code: "custom", message: "too large" });
    }
  });
export type ProfileSections = z.infer<typeof ProfileSections>;

/**
 * `POST /agent-channel/v1/profile/propose` (`ocw_profile_propose`, D-06): a personal agent proposes its owner's profile
 * and, optionally, a name for itself. The owner is the stored turn's human, never a field (strict).
 */
export const AgentChannelProfilePropose = z.strictObject({
  eventId: Id,
  agentName: z.string().trim().min(1).max(40).optional(),
  sections: ProfileSections,
});
export type AgentChannelProfilePropose = z.infer<typeof AgentChannelProfilePropose>;

/** Why a profile proposal or save was refused (the model reads `PROFILE_SENTENCES`). */
export const PROFILE_REFUSAL_CODES = [
  "profile_too_large",
  "secret_detected",
  "profile_daily_limit",
  "profile_not_allowed",
  "memory_version_conflict",
  "already_decided",
  "profile_heading_line",
] as const;
export const ProfileRefusalCode = z.enum(PROFILE_REFUSAL_CODES);
export type ProfileRefusalCode = z.infer<typeof ProfileRefusalCode>;

/** Fixed model-facing sentences per refusal (no placeholders). */
export const PROFILE_SENTENCES: Record<ProfileRefusalCode, string> = {
  profile_too_large: "The profile is over 6 KB. Shorten the sections and propose it again.",
  secret_detected: "The profile looks like it contains a password or key. Remove it and propose again.",
  profile_daily_limit: "You already proposed a profile 5 times today. Try again tomorrow.",
  profile_not_allowed: "Only a personal agent can propose its owner's profile, in a turn its owner started.",
  memory_version_conflict: "The profile changed since you read it. Read it again first.",
  already_decided: "This profile was already decided.",
  profile_heading_line:
    'Section text can\'t contain a line starting with "## ". Use plain lines, or "###" for a sub-heading, and propose again.',
};

export const AgentChannelProfileProposeResponse = z.union([
  z.strictObject({ ok: z.literal(true), messageId: Id, approvalId: Id }),
  z.strictObject({ ok: z.literal(false), code: ProfileRefusalCode, sentence: z.string() }),
]);
export type AgentChannelProfileProposeResponse = z.infer<typeof AgentChannelProfileProposeResponse>;

/**
 * The profile card's Save and Edit (D-47): `content` = the edited Markdown (absent = save the card as proposed), and
 * the version of `PROFILE.md` the person saw (null = none yet). No `agentName`: the web renames the agent through
 * `PATCH /agents/:id` after the save (D-09).
 */
export const ProfileSaveRequest = z.strictObject({
  content: z
    .string()
    .refine((s) => utf8Size(s) <= MEMORY_LIMITS.profileBytes, { message: "too large" })
    .optional(),
  baseVersion: z.number().int().positive().nullable(),
});
export type ProfileSaveRequest = z.infer<typeof ProfileSaveRequest>;

export const ProfileSaveResponse = z.strictObject({
  scopeId: Id,
  path: MemoryPath,
  version: z.number().int().positive(),
});
export type ProfileSaveResponse = z.infer<typeof ProfileSaveResponse>;
