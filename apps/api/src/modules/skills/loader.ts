import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseSkillFrontmatter, SKILL_LIMITS, SkillFileName, SkillName } from "@ocw/contracts";
import { z } from "zod";

/**
 * Phase 07.26 (D-21): system skills are shipped with the API, loaded once, read-only; no route writes them; the version
 * is the content hash. The skill name, the file name and the file cap are the contracts' (`SkillName`, `SkillFileName`,
 * `SKILL_LIMITS.fileBytes`, 07.26-12), so what the loader accepts is exactly what `ocw_skill_read` can name.
 *
 * A skill is a folder `system/<name>/` in the Agent Skills format: `SKILL.md` with a strict frontmatter (`name`,
 * `description`, optional `version`; read by the store's shared parser since 07.27-11) plus optional sibling `.md`
 * files. The folder lives beside this source file (never under a folder named `docs`, which the image build leaves
 * out) and is found through `import.meta.url`. Anything unexpected (a stray file, a subfolder, a non-`.md` file, a
 * file over the cap, invalid UTF-8, a bad frontmatter) fails the whole load with an error naming the folder and at
 * most a file name, never a file's text.
 *
 * After the load no path ever reaches the file system: `read` matches the requested file against the skill's own loaded
 * list (exact, case-sensitive). Internal skills (`INTERNAL_SKILL_NAMES`) are never listed and never readable through
 * `read`; only `internal()` returns them (D-03: the interview turns inject `onboarding`).
 */

/** Per-file cap in bytes (D-22: 32 KiB per file a bot reads). */
export const DEFAULT_SKILL_FILE_BYTES: number = SKILL_LIMITS.fileBytes;

/** Skills injected by the API only (never listed, never readable through `ocw_skill_read`). */
export const INTERNAL_SKILL_NAMES = ["onboarding"] as const;

const SKILL_ENTRY = "SKILL.md";
const MAX_FILES = 20;
const DESCRIPTION_MAX = 300;

/** The frontmatter keys, each at most once; anything else is refused. */
const Frontmatter = z.strictObject({
  name: SkillName,
  description: z.string().min(1).max(DESCRIPTION_MAX),
  version: z
    .string()
    .regex(/^\d+(\.\d+){0,2}$/)
    .optional(),
});

export interface SkillFile {
  name: string;
  text: string;
}

export interface SystemSkill {
  name: string;
  description: string;
  /** sha256 (lowercase hex) over every file in name order as `name`, NUL, content, NUL. */
  version: string;
  internal: boolean;
  /** Sorted by name; `SKILL.md` is one of them. */
  files: readonly SkillFile[];
}

/** The answer to `read(name, file?)`: the text as loaded (frontmatter included), so the version describes it. */
export type SkillRead =
  | { ok: true; name: string; file: string; version: string; text: string; files: readonly string[] }
  | { ok: false; code: "skill_not_found" };

export interface SystemSkills {
  /** The listed (non-internal) skills, sorted by name. */
  listed(): { name: string; description: string; version: string }[];
  /** A listed skill's file (`SKILL.md` by default); an unknown or internal name, or a file not in its list, is refused. */
  read(name: string, file?: string): SkillRead;
  /** An internal skill's `SKILL.md`, else null. */
  internal(name: string): { name: string; version: string; text: string } | null;
}

export interface LoadSystemSkillsOptions {
  /** The folder holding one sub-folder per skill; defaults to the shipped `system/` beside this file. */
  dir?: URL | string;
  maxFileBytes: number;
}

const NOT_FOUND: SkillRead = Object.freeze({ ok: false, code: "skill_not_found" });

class SkillLoadError extends Error {
  constructor(folder: string, reason: string) {
    super(`system skill ${folder}: ${reason}`);
    this.name = "SkillLoadError";
  }
}

const byName = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function isInternal(name: string): boolean {
  return (INTERNAL_SKILL_NAMES as readonly string[]).includes(name);
}

/**
 * Reads `SKILL.md`'s frontmatter through the store's one parser (contracts `parseSkillFrontmatter`, 07.27-11), then
 * keeps the system skills' strict rules: only `name`, `description` (at most 300 characters) and an optional `version`;
 * the store's optional keys (`license`, `compatibility`, `metadata`, `allowed-tools`) and every other key are refused.
 * An error names the reason or the keys, never the text.
 */
function systemFrontmatter(folder: string, text: string): z.infer<typeof Frontmatter> {
  const parsed = parseSkillFrontmatter(text);
  if (!parsed.ok) throw new SkillLoadError(folder, `SKILL.md frontmatter is invalid (${parsed.reason})`);
  const { name, description, license, compatibility, metadata, allowedTools, otherKeys } = parsed.frontmatter;
  const extra = [
    ...(license !== undefined ? ["license"] : []),
    ...(compatibility !== undefined ? ["compatibility"] : []),
    ...(metadata !== undefined ? ["metadata"] : []),
    ...(allowedTools !== undefined ? ["allowed-tools"] : []),
  ];
  const candidate: Record<string, unknown> = { name, description };
  for (const [key, value] of Object.entries(otherKeys)) candidate[key] = value;
  const checked = Frontmatter.safeParse(candidate);
  if (extra.length > 0 || !checked.success) {
    const keys = checked.success
      ? extra
      : [...new Set([...extra, ...checked.error.issues.map((i) => String(i.path[0] ?? i.code))])];
    throw new SkillLoadError(folder, `SKILL.md frontmatter is invalid (${keys.join(", ")})`);
  }
  return checked.data;
}

function versionOf(files: readonly { name: string; bytes: Uint8Array }[]): string {
  const hash = createHash("sha256");
  for (const file of files) {
    hash.update(file.name);
    hash.update("\0");
    hash.update(file.bytes);
    hash.update("\0");
  }
  return hash.digest("hex");
}

async function loadSkill(root: string, folder: string, maxFileBytes: number): Promise<SystemSkill> {
  if (!SkillName.safeParse(folder).success)
    throw new SkillLoadError(folder, "the folder name is not a valid skill name");
  const entries = await readdir(path.join(root, folder), { withFileTypes: true });
  if (entries.length > MAX_FILES) throw new SkillLoadError(folder, `more than ${MAX_FILES} files`);
  const names: string[] = [];
  for (const entry of entries) {
    // A symbolic link is neither a plain file nor a folder here, so it is refused like any other stray entry.
    if (!entry.isFile()) throw new SkillLoadError(folder, `${entry.name} is not a plain file`);
    if (!SkillFileName.safeParse(entry.name).success)
      throw new SkillLoadError(folder, `${entry.name} is not an allowed .md file name`);
    names.push(entry.name);
  }
  names.sort(byName);
  if (!names.includes(SKILL_ENTRY)) throw new SkillLoadError(folder, `${SKILL_ENTRY} is missing`);

  const decoder = new TextDecoder("utf-8", { fatal: true });
  const loaded: { name: string; bytes: Uint8Array; text: string }[] = [];
  for (const name of names) {
    const bytes = await readFile(path.join(root, folder, name));
    if (bytes.byteLength > maxFileBytes)
      throw new SkillLoadError(folder, `${name} is over ${maxFileBytes} bytes`);
    let text: string;
    try {
      text = decoder.decode(bytes);
    } catch {
      throw new SkillLoadError(folder, `${name} is not valid UTF-8`);
    }
    loaded.push({ name, bytes, text });
  }

  const main = loaded.find((f) => f.name === SKILL_ENTRY) as { text: string };
  const frontmatter = systemFrontmatter(folder, main.text);
  if (frontmatter.name !== folder)
    throw new SkillLoadError(folder, "the frontmatter name differs from the folder");

  return Object.freeze({
    name: folder,
    description: frontmatter.description,
    version: versionOf(loaded),
    internal: isInternal(folder),
    files: Object.freeze(loaded.map((f) => Object.freeze({ name: f.name, text: f.text }))),
  });
}

/** Loads and validates every system skill; any broken skill rejects the whole load. */
export async function loadSystemSkills(options: LoadSystemSkillsOptions): Promise<SystemSkills> {
  const { dir = new URL("./system/", import.meta.url), maxFileBytes } = options;
  const root = typeof dir === "string" ? dir : fileURLToPath(dir);
  let entries: Dirent[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (cause) {
    throw new Error("system skills: the skills folder cannot be read", { cause });
  }
  const folders: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) throw new SkillLoadError(entry.name, "not a folder");
    folders.push(entry.name);
  }
  folders.sort(byName);

  const skills = new Map<string, SystemSkill>();
  for (const folder of folders) skills.set(folder, await loadSkill(root, folder, maxFileBytes));

  const listed = [...skills.values()].filter((s) => !s.internal);

  return Object.freeze({
    listed() {
      return listed.map((s) => ({ name: s.name, description: s.description, version: s.version }));
    },
    read(name: string, file: string = SKILL_ENTRY): SkillRead {
      const skill = skills.get(name);
      if (!skill || skill.internal) return NOT_FOUND;
      const found = skill.files.find((f) => f.name === file);
      if (!found) return NOT_FOUND;
      return Object.freeze({
        ok: true as const,
        name: skill.name,
        file: found.name,
        version: skill.version,
        text: found.text,
        files: Object.freeze(skill.files.map((f) => f.name)),
      });
    },
    internal(name: string) {
      const skill = skills.get(name);
      if (!skill?.internal) return null;
      const main = skill.files.find((f) => f.name === SKILL_ENTRY) as SkillFile;
      return { name: skill.name, version: skill.version, text: main.text };
    },
  });
}
