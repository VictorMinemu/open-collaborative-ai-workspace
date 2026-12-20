import { Id, parseMemoryFolder, parseMemoryPath, SandboxFilePath, SharedFileRef } from "@ocw/contracts";

/**
 * File references in URLs, the dock and windows (07.25 D-01, D-24; UI-SPEC § Routes, R1). A file is named by its root
 * and a ref made only of ids and root-relative paths (principle 7: never a host path):
 *
 * - `memory`: `<scopeId>/<path>` (a file ends in `.md`, a folder in `/`, `<scopeId>/` is the scope itself);
 * - `sandbox`: `<path>` inside the bot's `/workspace` (a folder ends in `/`);
 * - `attachment`: `<attachmentId>`;
 * - `saved`: `<savedFileId>`, or `<folder…>/` for a Saved folder.
 *
 * One more root names a file for the viewers only (07.27 UI-SPEC R6): `skill`, `<skillId>/<seq|working>/<relPath>` (a
 * version number or the maintainer's working copy, then a path inside the skill with the store's SkillPath rule). It is
 * not a Files root: it never appears in a Files URL, the dock or a window (`FILE_ROOT_KEYS` and `decodeFileRoute` keep the
 * four), only in the skill page's own viewer (`ViewerRootKey`, `SkillFileLocator`).
 *
 * Everything read back from a URL or from storage is untrusted (T-0725-11-T): `isValidFileRef` checks the structure
 * strictly and refuses anything else. The server stays the authority on whether the viewer may read the file.
 */

/** Viewer-only coordinates. Neither an owner root nor a persisted desktop path. */
export interface SharedFileLocator {
  root: "shared";
  agentId: null;
  ref: string;
  sharedRef: SharedFileRef;
  scope: string;
}
export function sharedFilePath(ref: SharedFileRef) {
  const row = SharedFileRef.parse(ref);
  return `/agent/files/shared/${row.itemId}/${row.generation}/${row.version}`;
}
export function parseSharedRoute(slug: readonly string[] | undefined): SharedFileRef | null {
  if (
    slug?.length !== 5 ||
    slug[0] !== "files" ||
    slug[1] !== "shared" ||
    !slug[3] ||
    !slug[4] ||
    !/^[1-9][0-9]{0,9}$/u.test(slug[3]) ||
    !/^[1-9][0-9]{0,9}$/u.test(slug[4])
  )
    return null;
  const check = SharedFileRef.safeParse({
    root: "shared",
    itemId: slug[2],
    generation: Number(slug[3]),
    version: Number(slug[4]),
  });
  return check.success ? check.data : null;
}

/** The four roots (equal to contracts' `FileRoot`). */
export type FileRootKey = "memory" | "sandbox" | "attachment" | "saved";
export const FILE_ROOT_KEYS: readonly FileRootKey[] = Object.freeze([
  "memory",
  "sandbox",
  "attachment",
  "saved",
]);

/** One file or folder. `agentId` is the agent whose Files view names it; null only on the `/memory` page. */
export interface FileLocator {
  root: FileRootKey;
  agentId: string | null;
  ref: string;
}

/** The skill page's own root (07.27 R6): a viewer root, never a Files root (no Files URL, dock item or window). */
export type SkillRootKey = "skill";

/** Every root a file viewer can name: the four Files roots and the skill root. */
export type ViewerRootKey = FileRootKey | SkillRootKey;

/** One file of a skill version (or of the working copy): `ref` is `<skillId>/<seq|working>/<relPath>`. */
export interface SkillFileLocator {
  root: SkillRootKey;
  agentId: null;
  ref: string;
}

/** The longest ref (mirrors contracts' `FILE_LIMITS.refMaxChars` and `SANDBOX_LIMITS.pathMaxChars`). */
export const REF_MAX_CHARS = 1024;

/** A root as the URL names it: the attachment root is the `uploads` segment. */
export type FileRouteRoot = "memory" | "sandbox" | "uploads" | "saved";

/** What a Files URL names: the Files home (all null), a root, or a file or folder in it. */
export interface FileTarget {
  root: FileRootKey | null;
  locator: FileLocator | null;
  folder: boolean | null;
}

const ROUTE_OF: Readonly<Record<FileRootKey, FileRouteRoot>> = {
  memory: "memory",
  sandbox: "sandbox",
  attachment: "uploads",
  saved: "saved",
};

const ROOT_OF: Readonly<Record<FileRouteRoot, FileRootKey>> = {
  memory: "memory",
  sandbox: "sandbox",
  uploads: "attachment",
  saved: "saved",
};

const isRootKey = (v: unknown): v is FileRootKey => typeof v === "string" && Object.hasOwn(ROUTE_OF, v);
/** Whether a URL segment is one of the four Files roots (`memory`, `sandbox`, `uploads`, `saved`). */
export const isFileRouteRoot = (v: unknown): v is FileRouteRoot =>
  typeof v === "string" && Object.hasOwn(ROOT_OF, v);
const isId = (v: unknown): v is string => Id.safeParse(v).success;

/** C0/C1 controls and DEL. */
const CONTROL = /\p{Cc}/u;

/** A Saved folder: `/`-ended, non-empty segments, never `.` or `..`, no backslash or control character. */
function isSavedFolder(ref: string): boolean {
  if (!ref.endsWith("/") || ref.includes("\\") || CONTROL.test(ref)) return false;
  return ref
    .slice(0, -1)
    .split("/")
    .every((seg) => seg !== "" && seg !== "." && seg !== "..");
}

/** A memory ref: a scope id, then a canonical memory path (file) or folder; `<scopeId>/` is the scope. */
function isMemoryRef(ref: string): boolean {
  const slash = ref.indexOf("/");
  if (slash < 0 || !isId(ref.slice(0, slash))) return false;
  const rest = ref.slice(slash + 1);
  if (rest === "") return true;
  if (rest.endsWith("/")) {
    const folder = parseMemoryFolder(rest);
    return folder.ok && folder.folder === rest;
  }
  const file = parseMemoryPath(rest);
  return file.ok && file.path === rest;
}

/** A sandbox ref: a workspace path (a trailing `/` marks a folder), never the workspace root itself. */
function isSandboxRef(ref: string): boolean {
  const path = ref.endsWith("/") ? ref.slice(0, -1) : ref;
  return SandboxFilePath.safeParse(path).success;
}

/** A skill version number in a ref: a positive integer, no leading zero (the store's `seq`). */
const SKILL_SEQ = /^[1-9][0-9]{0,8}$/u;
/** One segment of a skill file path (the store's SkillPath rule, D-49): no leading dot, no space, at most 100. */
const SKILL_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/u;
/** A file at most 4 folders deep: 1 to 5 segments. */
const SKILL_PATH_SEGMENTS_MAX = 5;

/** A path inside a skill: 1–5 SkillPath segments, the last one a file (no trailing `/`, no `.`/`..`, no `\`). */
function isSkillPath(path: string): boolean {
  const segments = path.split("/");
  return segments.length <= SKILL_PATH_SEGMENTS_MAX && segments.every((seg) => SKILL_SEGMENT.test(seg));
}

/**
 * A skill file ref split into its parts (the id lowercased), or null for anything that is not exactly
 * `<skillId>/<seq|working>/<relPath>` (T-0727-09-T).
 */
export function parseSkillFileRef(
  ref: string,
): { skillId: string; version: number | "working"; path: string } | null {
  if (ref.length === 0 || ref.length > REF_MAX_CHARS) return null;
  const first = ref.indexOf("/");
  const second = first < 0 ? -1 : ref.indexOf("/", first + 1);
  if (second < 0) return null;
  const skillId = ref.slice(0, first);
  const version = ref.slice(first + 1, second);
  const path = ref.slice(second + 1);
  if (!isId(skillId) || !(version === "working" || SKILL_SEQ.test(version)) || !isSkillPath(path))
    return null;
  return {
    skillId: skillId.toLowerCase(),
    version: version === "working" ? "working" : Number(version),
    path,
  };
}

/** The canonical ref of a skill file (lowercase id). The parts are the caller's; `isValidFileRef` checks the result. */
export function skillFileRef(skillId: string, version: number | "working", path: string): string {
  return `${skillId.toLowerCase()}/${version}/${path}`;
}

/**
 * Whether `ref` is a well-formed reference in `root` (T-0725-11-T): a Files root or the `skill` viewer root
 * (`ViewerRootKey`; the value is untrusted, so any input is taken). Unknown roots and non-strings are refused.
 */
export function isValidFileRef(root: unknown, ref: unknown): boolean {
  if (typeof ref !== "string" || ref.length === 0 || ref.length > REF_MAX_CHARS) return false;
  if (root === "skill") return parseSkillFileRef(ref) !== null;
  if (!isRootKey(root)) return false;
  switch (root) {
    case "memory":
      return isMemoryRef(ref);
    case "sandbox":
      return isSandboxRef(ref);
    case "attachment":
      return isId(ref);
    case "saved":
      return isId(ref) || isSavedFolder(ref);
  }
}

/** A ref that names a folder (it ends in `/`); a dock item or a window always names a file. */
export const isFolderRef = (ref: string) => ref.endsWith("/");

/**
 * A locator as route parts: the URL root and the ref's segments, not encoded (a folder keeps a final empty segment, so
 * the path ends in `/`). `filesPath` encodes them.
 */
export function encodeFileRoute(locator: FileLocator): { root: FileRouteRoot; ref: string[] } {
  return { root: ROUTE_OF[locator.root], ref: locator.ref.split("/") };
}

/**
 * The target of `/agent/<botId>/files[/<root>[/<segments>]]`. `segments` are already decoded (`resolveAgentRoute` and
 * `fileInPath` decode the URL once). Null for anything malformed: an unknown root, a ref that fails `isValidFileRef`,
 * an attachment ref of more than one segment, a malformed agent id.
 */
export function decodeFileRoute(
  botId: string,
  root: string | null,
  segments: readonly string[],
): FileTarget | null {
  if (!isId(botId)) return null;
  if (root === null) return segments.length === 0 ? { root: null, locator: null, folder: null } : null;
  if (!isFileRouteRoot(root)) return null;
  const key = ROOT_OF[root];
  if (segments.length === 0) return { root: key, locator: null, folder: null };
  if (key === "attachment" && segments.length !== 1) return null;
  const ref = segments.join("/");
  if (!isValidFileRef(key, ref)) return null;
  return { root: key, locator: { root: key, agentId: botId, ref }, folder: isFolderRef(ref) };
}

/** `/agent/<botId>/files[/<root>[/<ref segments>]]`, each segment encoded. */
export function filesPath(botId: string, root?: FileRootKey, ref?: string): string {
  const base = `/agent/${encodeURIComponent(botId)}/files`;
  if (!root) return base;
  const head = `${base}/${ROUTE_OF[root]}`;
  if (ref === undefined || ref === "") return head;
  return `${head}/${ref.split("/").map(encodeURIComponent).join("/")}`;
}

/** The ref with its ids lowercased (ids compare case-insensitively; paths do not). */
function canonicalRef(root: ViewerRootKey, ref: string): string {
  switch (root) {
    case "skill": {
      const slash = ref.indexOf("/");
      return slash < 0 ? ref.toLowerCase() : `${ref.slice(0, slash).toLowerCase()}${ref.slice(slash)}`;
    }
    case "attachment":
      return ref.toLowerCase();
    case "saved":
      return isId(ref) ? ref.toLowerCase() : ref;
    case "memory": {
      const slash = ref.indexOf("/");
      return slash < 0 ? ref : `${ref.slice(0, slash).toLowerCase()}${ref.slice(slash)}`;
    }
    case "sandbox":
      return ref;
  }
}

/** One string per file: equal for equal locators, different per root, agent and ref. */
export function locatorKey(
  locator: { root: ViewerRootKey; agentId: string | null; ref: string } | SharedFileLocator,
): string {
  if (locator.root === "shared")
    return JSON.stringify(["shared", locator.scope, sharedFilePath(locator.sharedRef)]);
  return JSON.stringify([
    locator.root,
    locator.agentId?.toLowerCase() ?? null,
    canonicalRef(locator.root, locator.ref),
  ]);
}

/**
 * The file or folder a pathname shows in the Files page (`/agent/<botId>/files/<root>/<ref…>`), else null. The path is
 * untrusted: segments are decoded once (a malformed escape is null) and the ref is validated.
 */
export function fileInPath(pathname: string): FileLocator | null {
  const parts = pathname.replace(/^\/+/, "").split("/");
  if (parts[0] !== "agent" || parts[2] !== "files" || parts.length < 5) return null;
  let decoded: string[];
  try {
    decoded = parts.slice(4).map((s) => decodeURIComponent(s));
  } catch {
    return null;
  }
  let botId: string;
  try {
    botId = decodeURIComponent(parts[1] ?? "");
  } catch {
    return null;
  }
  return decodeFileRoute(botId, parts[3] ?? null, decoded)?.locator ?? null;
}
