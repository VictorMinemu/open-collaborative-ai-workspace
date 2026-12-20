import { z } from "zod";
import { Attachment, MAX_ATTACHMENTS_PER_MESSAGE } from "./attachments";
import { Id, IsoDateTime } from "./common";
import { type MemoryPathError, parseMemoryFolder, SensitiveFinding } from "./memory";
import { SandboxFilePath } from "./sandbox";

/**
 * Phase 07.25 Files: one name per shared concept (outline § 3.2); no file name, path or content ever goes to audit or
 * realtime. A file is named by stable ids in one of four roots, each listed, read and changed only through the module
 * that owns it (D-02): memory (memory module), sandbox (the bot's sandbox, repo-relative paths only, principle 7),
 * attachment (a chat attachment, artifact module) and saved (the viewer's own Saved files, D-07). The viewer for a file
 * is picked from its extension alone against the closed lists here (D-14, UI-SPEC § 3.2), never from a content type.
 *
 * Pure: no Node APIs (the web, the API and the OpenClaw plugin import it). Never imports `./chat` (chat imports this).
 */

// ---------------------------------------------------------------- roots and references (D-02, D-38)

export const FILE_ROOTS = ["memory", "sandbox", "attachment", "saved"] as const;
export const FileRoot = z.enum(FILE_ROOTS);
export type FileRoot = z.infer<typeof FileRoot>;
// Virtual records have separate references. They can never be uploaded, edited, attached or sent to a bot as files.
export const CARD_ROOTS = ["automation", "connector", "skill-card"] as const;
export const CardRoot = z.enum(CARD_ROOTS);
export type CardRoot = z.infer<typeof CardRoot>;
export const CardFileRef = z.strictObject({ root: CardRoot, agentId: Id, id: Id });
export type CardFileRef = z.infer<typeof CardFileRef>;

/**
 * A file by stable ids: a memory file id, a bot's sandbox path (relative to its workspace: no `..`, no leading `/`, not
 * empty, at most 1024 characters, `SandboxFilePath`), an attachment id or a Saved file id. Strict: any other key is
 * refused, never ignored. It names a file; every reader still decides access through the owning module.
 */
export const FileRef = z.discriminatedUnion("root", [
  z.strictObject({ root: z.literal("memory"), fileId: Id }),
  z.strictObject({ root: z.literal("sandbox"), agentId: Id, path: SandboxFilePath }),
  z.strictObject({ root: z.literal("attachment"), attachmentId: Id }),
  z.strictObject({ root: z.literal("saved"), savedFileId: Id }),
]);
export type FileRef = z.infer<typeof FileRef>;

// ---------------------------------------------------------------- viewer kinds (D-14, UI-SPEC § 3.2, F3)

export const ViewerKind = z.enum([
  "markdown",
  "html",
  "code",
  "text",
  "pdf",
  "image",
  "other",
  "table",
  "audio",
  "video",
  "document",
  "json",
  "card",
]);
export type ViewerKind = z.infer<typeof ViewerKind>;

export const TABLE_EXTENSIONS = ["csv", "tsv", "xlsx", "xlsm", "xls", "ods"] as const;
export const JSON_EXTENSIONS = ["json", "jsonl", "ndjson", "geojson"] as const;
export const AUDIO_EXTENSIONS = ["mp3", "m4a", "aac", "wav", "ogg", "oga", "opus", "flac"] as const;
export const VIDEO_EXTENSIONS = ["mp4", "m4v", "webm", "mov", "ogv"] as const;
export const DOCUMENT_EXTENSIONS = ["docx", "doc", "odt", "rtf"] as const;
export const MediaUrlAnswer = z.strictObject({
  url: z.string().min(1),
  expiresAt: IsoDateTime,
  contentType: z.string().regex(/^(audio|video)\/[a-z0-9.+-]+$/),
});
export type MediaUrlAnswer = z.infer<typeof MediaUrlAnswer>;
export const DocumentPreviewPending = z.strictObject({ status: z.literal("converting") });
export const DOCUMENT_REFUSAL_CODES = [
  "unavailable",
  "timeout",
  "too_large",
  "failed",
  "busy",
  "update_pending",
  "rate_limited",
] as const;
export const FILE_RENDITION_KINDS = ["table_json", "document_pdf", "workbook_xlsx"] as const;
export const MARKDOWN_EXTENSIONS = ["md", "markdown"] as const;
export const HTML_EXTENSIONS = ["html", "htm"] as const;
/** Highlighted, read-only CodeMirror. `svg` is text here and is never rendered as an image (F3). */
export const CODE_EXTENSIONS = [
  "json",
  "js",
  "mjs",
  "cjs",
  "jsx",
  "ts",
  "tsx",
  "css",
  "py",
  "rb",
  "go",
  "rs",
  "java",
  "kt",
  "sql",
  "sh",
  "yaml",
  "yml",
  "toml",
  "xml",
  "svg",
] as const;
export const PLAIN_TEXT_EXTENSIONS = ["txt", "log", "csv", "tsv", "ini", "cfg"] as const;
export const PDF_EXTENSIONS = ["pdf"] as const;
export const IMAGE_EXTENSIONS = ["png", "jpg", "jpeg", "gif", "webp", "avif"] as const;
/** Every extension a text viewer (and, where the root allows it, the editor) opens. */
export const TEXT_FILE_EXTENSIONS = [
  ...MARKDOWN_EXTENSIONS,
  ...HTML_EXTENSIONS,
  ...CODE_EXTENSIONS,
  ...PLAIN_TEXT_EXTENSIONS,
  "jsonl",
  "ndjson",
  "geojson",
] as const;

/**
 * The lowercase text after the last dot of the name's last `/` segment; `""` when there is no dot, when the dot is the
 * last character, or when the only dot starts the name (`.env`).
 */
export function extensionOf(name: string): string {
  const base = name.slice(name.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "";
  return base.slice(dot + 1).toLowerCase();
}

/**
 * `name`, else `stem (2).ext`, `stem (3).ext` … : the first name not in `taken`, never longer than a Saved name may be
 * (the stem is shortened, the extension kept). The one rule for a taken Saved name: the API's Save to Files and the web's
 * Edit a copy retry both use it (UI-SPEC § 4.5, CD-10).
 */
export function nextFreeName(name: string, taken: ReadonlySet<string>): string {
  if (!taken.has(name)) return name;
  const ext = extensionOf(name);
  const cut = ext && name.length > ext.length + 1 ? name.length - ext.length - 1 : name.length;
  const stem = name.slice(0, cut);
  const tail = name.slice(cut);
  for (let n = 2; ; n++) {
    const suffix = ` (${n})${tail}`;
    const candidate = `${stem.slice(0, Math.max(1, 255 - suffix.length)).trimEnd()}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}

const KIND_ORDER: readonly (readonly [ViewerKind, readonly string[]])[] = [
  ["table", TABLE_EXTENSIONS],
  ["json", JSON_EXTENSIONS],
  ["audio", AUDIO_EXTENSIONS],
  ["video", VIDEO_EXTENSIONS],
  ["document", DOCUMENT_EXTENSIONS],
  ["markdown", MARKDOWN_EXTENSIONS],
  ["html", HTML_EXTENSIONS],
  ["pdf", PDF_EXTENSIONS],
  ["image", IMAGE_EXTENSIONS],
  ["code", CODE_EXTENSIONS],
  ["text", PLAIN_TEXT_EXTENSIONS],
];

/** The one place that picks a file's viewer: by extension only, case-insensitive, never by content type. */
export function viewerKindOf(name: string): ViewerKind {
  const ext = extensionOf(name);
  if (ext === "") return "other";
  for (const [kind, list] of KIND_ORDER) if (list.includes(ext)) return kind;
  return "other";
}

const EDITABLE_EXTENSIONS: ReadonlySet<string> = new Set(TEXT_FILE_EXTENSIONS);
/** CSV and JSON have structured viewers and remain editable as source. */
export function isTextFile(name: string): boolean {
  return EDITABLE_EXTENSIONS.has(extensionOf(name));
}

// ---------------------------------------------------------------- limits (D-07, D-09, D-13, D-14)

export const FILE_LIMITS = {
  /** UTF-8 bytes a person may edit as text (memory keeps its own 256 KB rule). */
  textEditMaxBytes: 1_048_576,
  /** Bytes the isolated HTML preview serves. */
  previewMaxBytes: 2_097_152,
  /** Lifetime of one HTML preview capability token. */
  previewTokenTtlSeconds: 120,
  /** The viewer mints a fresh token after this long. */
  previewReMintSeconds: 100,
  uploadsPageSize: 50,
  /** Characters of one serialised file reference in a route. */
  refMaxChars: 1024,
} as const;

/** One person's Saved files: 1 GiB (`OCW_SAVED_FILES_MAX_BYTES` overrides it) and 2,000 files (D-07). */
export const SAVED_FILES_MAX_BYTES = 1_073_741_824;
export const SAVED_FILES_MAX_COUNT = 2000;

const utf8Bytes = (s: string) => new TextEncoder().encode(s).length;

// ---------------------------------------------------------------- Saved places (D-07, D-38)

const SAVED_NAME_MAX = 255;
// C0 and C1 controls plus the bidi embeddings, overrides and isolates: the set `sanitizeFilename` strips, so a saved
// attachment always keeps its (already sanitised) name.
// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point
const SAVED_NAME_UNSAFE = /[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/u;

/**
 * A Saved file's name: NFC, trimmed, 1-255 characters, no `/` or `\`, no control or bidi characters, not starting with
 * a dot. Parentheses and any other printable character are allowed ("offer (2).pdf", the duplicate rule). Every output
 * of `sanitizeFilename` is accepted. Display only: storage keys are ids.
 */
export const SavedFileName = z
  .string()
  .normalize("NFC")
  .trim()
  .min(1)
  .max(SAVED_NAME_MAX)
  .refine((s) => !s.includes("/") && !s.includes("\\"), { message: "a name can't contain / or \\" })
  .refine((s) => !SAVED_NAME_UNSAFE.test(s), { message: "a name can't contain control characters" })
  .refine((s) => !s.startsWith("."), { message: "a name can't start with a dot" });
export type SavedFileName = z.infer<typeof SavedFileName>;

/**
 * A Saved folder: `""` (the top) or `seg/…/` with memory's segment grammar (`parseMemoryFolder`: letters, digits,
 * space, `.`, `_`, `-`, 1-64 characters a segment, no dot-only or empty segment), at most 7 segments so a name still
 * fits within memory's depth of 8. NFC.
 */
export const SavedFolder = z
  .string()
  .normalize("NFC")
  .refine((s) => s === "" || parseMemoryFolder(s).ok, { message: "not a valid folder" });
export type SavedFolder = z.infer<typeof SavedFolder>;

export type SavedPathErrorCode = "invalid_folder" | "invalid_name";

/** The refusal of `parseSavedPath`: a fixed code, plus memory's reason for a folder. Never carries the input. */
export class SavedPathError extends Error {
  readonly code: SavedPathErrorCode;
  readonly reason: MemoryPathError | "missing_slash" | null;
  constructor(code: SavedPathErrorCode, reason: MemoryPathError | "missing_slash" | null = null) {
    super(code);
    this.name = "SavedPathError";
    this.code = code;
    this.reason = reason;
  }
}

/**
 * The one parser of a Saved place (folder + name) for the API and the web: returns the normalised pair or throws
 * `SavedPathError` (`invalid_folder` / `invalid_name`). It rejects, never repairs.
 */
export function parseSavedPath(folder: string, name: string): { folder: string; name: string } {
  const f = SavedFolder.safeParse(folder);
  if (!f.success) {
    const parsed = parseMemoryFolder(folder.normalize("NFC"));
    throw new SavedPathError("invalid_folder", parsed.ok ? null : parsed.reason);
  }
  const n = SavedFileName.safeParse(name);
  if (!n.success) throw new SavedPathError("invalid_name");
  return { folder: f.data, name: n.data };
}

// ---------------------------------------------------------------- Saved DTOs (D-07, D-09, D-27)

const Sha256 = z.string().regex(/^[0-9a-f]{64}$/, "a sha256 hex digest");

export const SavedFile = z.object({
  id: Id,
  folder: SavedFolder,
  name: z.string().min(1).max(SAVED_NAME_MAX),
  size: z.number().int().nonnegative(),
  contentType: z.string(),
  sha256: Sha256,
  version: z.number().int().positive(),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type SavedFile = z.infer<typeof SavedFile>;

export const SavedFileList = z.object({ items: z.array(SavedFile) });
export type SavedFileList = z.infer<typeof SavedFileList>;

/** The limits come from the server (the bytes limit is overridable). */
export const SavedQuota = z.object({
  usedBytes: z.number().int().nonnegative(),
  maxBytes: z.number().int().positive(),
  usedCount: z.number().int().nonnegative(),
  maxCount: z.number().int().positive(),
});
export type SavedQuota = z.infer<typeof SavedQuota>;

/** Text a person saves: at most `FILE_LIMITS.textEditMaxBytes` UTF-8 bytes. */
const EditedText = z.string().refine((s) => utf8Bytes(s) <= FILE_LIMITS.textEditMaxBytes, {
  message: `text over ${FILE_LIMITS.textEditMaxBytes} bytes`,
});

/**
 * `POST /me/saved-files`: Save to Files copies a readable attachment (`{ attachmentId }`, the bytes copied server-side);
 * Edit a copy saves edited text of a readable text attachment. New starts a blank document.
 */
export const CreateSavedFileRequest = z.union([
  z.strictObject({
    kind: z.literal("new"),
    content: EditedText,
    name: SavedFileName,
    folder: SavedFolder.optional(),
    acknowledgeSecrets: z.boolean().optional(),
  }),
  z.strictObject({ attachmentId: Id }),
  z.strictObject({
    fromAttachmentId: Id,
    content: EditedText,
    name: SavedFileName,
    folder: SavedFolder.optional(),
    acknowledgeSecrets: z.boolean().optional(),
  }),
]);
export type CreateSavedFileRequest = z.infer<typeof CreateSavedFileRequest>;

/** `PATCH /me/saved-files/:id`: rename, move and/or edit; new content is conditional on the version it was based on. */
export const UpdateSavedFileRequest = z
  .strictObject({
    name: SavedFileName.optional(),
    folder: SavedFolder.optional(),
    content: EditedText.optional(),
    expectedVersion: z.number().int().positive().optional(),
    acknowledgeSecrets: z.boolean().optional(),
  })
  .refine((v) => v.content === undefined || v.expectedVersion !== undefined, {
    message: "content needs expectedVersion",
    path: ["expectedVersion"],
  })
  .refine((v) => v.name !== undefined || v.folder !== undefined || v.content !== undefined, {
    message: "nothing to change",
  });
export type UpdateSavedFileRequest = z.infer<typeof UpdateSavedFileRequest>;

// ---------------------------------------------------------------- Uploads › In chats (D-02)

export const UploadItem = z.object({
  attachmentId: Id,
  filename: z.string(),
  contentType: z.string(),
  size: z.number().int().nonnegative(),
  createdAt: IsoDateTime,
  conversationId: Id,
  /** The chat's title as the viewer sees it; `null` for the DM. */
  conversationTitle: z.string().nullable(),
  messageId: Id,
});
export type UploadItem = z.infer<typeof UploadItem>;

export const UploadsList = z.object({ items: z.array(UploadItem), nextCursor: z.string().nullable() });
export type UploadsList = z.infer<typeof UploadsList>;

export const UploadsQuery = z.strictObject({
  cursor: z.string().min(1).max(256).optional(),
  q: z.string().trim().max(200).optional(),
});
export type UploadsQuery = z.infer<typeof UploadsQuery>;

// ---------------------------------------------------------------- HTML preview, send to a chat (D-13, D-14, D-44)

export const PreviewTokenRequest = z.strictObject({ ref: FileRef });
export type PreviewTokenRequest = z.infer<typeof PreviewTokenRequest>;

/** The frame's URL carries the short-lived capability token (never the session). */
export const PreviewTokenResponse = z.object({ url: z.string().min(1), expiresAt: IsoDateTime });
export type PreviewTokenResponse = z.infer<typeof PreviewTokenResponse>;

export const SendToChatRequest = z.strictObject({ ref: FileRef, conversationId: Id });
export type SendToChatRequest = z.infer<typeof SendToChatRequest>;

export const SendToChatResponse = z.object({ attachment: Attachment });
export type SendToChatResponse = z.infer<typeof SendToChatResponse>;

// ---------------------------------------------------------------- secrets, conflicts (D-26, D-27)

/**
 * 422 `secret_detected` on a sandbox or Saved text write (D-26): the detector's findings (kinds, 1-based lines, masked
 * samples), never a value; `acknowledgeable` says whether re-sending with `acknowledgeSecrets: true` may save it.
 */
export const SecretWarning = z.strictObject({
  code: z.literal("secret_detected"),
  findings: z.array(z.strictObject(SensitiveFinding.shape)),
  acknowledgeable: z.boolean(),
});
export type SecretWarning = z.infer<typeof SecretWarning>;

/** 409 on a stale write: the Saved row's version, or the sandbox file's sha256. The text is fetched by a read. */
export const VersionConflict = z.object({
  code: z.enum(["saved_version_conflict", "sandbox_version_conflict"]),
  currentVersion: z.union([z.string().min(1), z.number().int().positive()]),
});
export type VersionConflict = z.infer<typeof VersionConflict>;

// ---------------------------------------------------------------- the file a question is about (D-19, D-30)

/**
 * Per viewer, on REST message snapshots only: the file a question is about when the viewer may open it (`ref` points
 * at what they can read; `agentId` is the agent whose Files view opens it), else `{ readable: false }` with nothing
 * else, so an unreadable file's name never leaks.
 */
export const MessageFileRefView = z
  .discriminatedUnion("readable", [
    z.strictObject({
      readable: z.literal(true),
      root: FileRoot,
      name: z.string().min(1).max(SAVED_NAME_MAX),
      ref: FileRef,
      agentId: Id.nullable(),
    }),
    z.strictObject({ readable: z.literal(false) }),
  ])
  .refine((v) => !v.readable || v.root === v.ref.root, { message: "root must be the ref's root" });
export type MessageFileRefView = z.infer<typeof MessageFileRefView>;

// ---------------------------------------------------------------- realtime (D-07)

/** Durable `saved_file.created|updated|deleted` on `user:<owner>` only: the id, never a name or folder. */
export const SavedFileEvent = z.strictObject({ savedFileId: Id });
export type SavedFileEvent = z.infer<typeof SavedFileEvent>;

// ---------------------------------------------------------------- sentences (UI-SPEC § 12, outline § 3.4)

/** The person-facing sentence per code; `{…}` are runtime values the client fills. */
export const FILE_SENTENCES = {
  saved_files_full_bytes: "Your saved files are full ({limit}). Delete some to save this one.",
  saved_files_full_count: "You have 2,000 saved files, the most you can keep. Delete some to save this one.",
  file_not_found: "This file isn't available anymore.",
  save_failed: "Couldn't save to Files. Try again.",
  saved_name_taken: "A file with this name is already here.",
  saved_version_conflict: "You saved this file somewhere else while editing it here.",
  secret_detected: "Anyone who can open this file can read it. Remove it, or save anyway.",
  text_too_large: "Text files can be up to 1 MB here.",
  sandbox_version_conflict: "This file changed while you were editing. {Agent} or someone else saved it.",
  sandbox_target_exists: "A file with this name is already here.",
  sandbox_update_pending: "{Agent}'s sandbox is being updated. Try again in a minute.",
  copy_not_supported: "Only chat and saved files can be sent. Ask {Agent} to send it in a chat.",
} as const satisfies Record<string, string>;
export type FileSentenceCode = keyof typeof FILE_SENTENCES;

// ---------------------------------------------------------------- ocw_file_send (D-06, D-46)

export const FILE_SEND_LIMITS = {
  perTurn: 5,
  perDay: 50,
  /** UTF-8 bytes of one file. */
  maxBytes: 1_048_576,
  /** The route's body limit: 1 MiB of text can take up to 6 bytes a byte as escaped JSON. */
  bodyLimitBytes: 6_291_456,
} as const;

/** The closed list a bot may send as text (binary formats come from the sandbox toolkit, ADR-0043). */
export const FILE_SEND_EXTENSIONS = ["md", "markdown", "txt", "csv", "tsv", "json", "html", "htm"] as const;
export type FileSendExtension = (typeof FILE_SEND_EXTENSIONS)[number];

/**
 * `POST /agent-channel/v1/files/send` (`ocw_file_send`): one small text file the bot wrote, attached to the turn's
 * reply. Bound to the delivered turn (`eventId`, `agentId`); name and content are untrusted model output. `content` is
 * capped in UTF-16 units here; the route re-checks UTF-8 bytes and sanitises the name.
 */
export const AgentChannelFileSend = z.strictObject({
  eventId: Id,
  agentId: Id,
  name: z
    .string()
    .trim()
    .min(1)
    .max(SAVED_NAME_MAX)
    .refine((s) => !s.includes("/") && !s.includes("\\"), { message: "a plain file name, without / or \\" }),
  content: z.string().max(FILE_SEND_LIMITS.maxBytes),
});
export type AgentChannelFileSend = z.infer<typeof AgentChannelFileSend>;

export const FileSendRefusal = z.enum([
  "not_in_turn",
  "turn_stopped",
  "not_offered",
  "invalid_name",
  "invalid_extension",
  "not_utf8",
  "too_large",
  "turn_limit",
  "daily_limit",
  "message_attachment_limit",
  "service_unavailable",
]);
export type FileSendRefusal = z.infer<typeof FileSendRefusal>;

/** The one fixed sentence per refusal the model reads: no placeholders, no ids. */
export const FILE_SEND_SENTENCES: Readonly<Record<FileSendRefusal, string>> = {
  not_in_turn: "Sending a file is not available on this turn.",
  turn_stopped: "This turn was stopped, so the file was not sent.",
  not_offered: "Sending files is not available to you here.",
  invalid_name: "Give the file a plain name of up to 255 characters, without / or \\, such as report.md.",
  invalid_extension: `Only text files can be sent this way: ${FILE_SEND_EXTENSIONS.map((e) => `.${e}`).join(", ")}. Other formats come from your sandbox.`,
  not_utf8: "The file content must be plain UTF-8 text.",
  too_large: "A file can be up to 1 MB. Send a shorter file.",
  turn_limit: `You can send up to ${FILE_SEND_LIMITS.perTurn} files in one turn.`,
  daily_limit: `You already sent ${FILE_SEND_LIMITS.perDay} files today. Put the content in your reply instead.`,
  message_attachment_limit: `Your reply already carries ${MAX_ATTACHMENTS_PER_MESSAGE} files, the most one message can.`,
  service_unavailable: "Files can't be sent right now. Try again later.",
};

export const AgentChannelFileSendResponse = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    attachmentId: Id,
    name: z.string().min(1).max(SAVED_NAME_MAX),
    size: z.number().int().nonnegative(),
  }),
  z.object({ ok: z.literal(false), code: FileSendRefusal, sentence: z.string().max(300) }),
]);
export type AgentChannelFileSendResponse = z.infer<typeof AgentChannelFileSendResponse>;
