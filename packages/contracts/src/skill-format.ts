import { z } from "zod";
import { type SkillFinding, scanSkillVersion } from "./skill-scan";
import { isSkillPath, STORE_SKILL_LIMITS, StoreSkillName, skillTextBytes } from "./skills";

/**
 * Phase 07.27 (D-01, D-02, D-43, D-51, D-54, D-55): the Agent Skills format as OCW reads it.
 *
 * - `parseSkillFrontmatter`: one bounded parser for `SKILL.md` frontmatter. No YAML library (D-42): a closed subset of
 *   `key: value` lines, quoted strings, `|` / `>` block scalars, one level of `metadata:` mapping and an
 *   `allowed-tools` list. Anchors, aliases, tags, flow collections, directives and a second document are refused, as
 *   data (`{ ok: false, code: "skill_invalid", reason, line? }`), never thrown and never echoing the text. Keys other
 *   than the agentskills.io ones are kept verbatim in `otherKeys` ("Other fields") and never interpreted.
 * - `skillManifestSha256`: the version identity, the `skills-lock.json` v2 `computedHash` (files sorted by UTF-8 path
 *   bytes, then `path NUL length NUL bytes` per file), through WebCrypto.
 * - `rewriteDeliveredSkillMd`: the `SKILL.md` a runtime receives keeps only `name`, `description`, `license`,
 *   `compatibility` and `metadata`, so a skill never grants tools, hooks or model overrides on any surface.
 * - `prepareSkillVersion`: normalise, check the limits, parse, scan and hash in one pure call.
 *
 * Pure: no Node APIs (WebCrypto through the global `crypto`).
 */

// ---------------------------------------------------------------- text and hash

/** CRLF and lone CR become LF (D-51: text is stored, hashed and delivered with LF only). */
export function normalizeSkillText(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

const encoder = new TextEncoder();

function hex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer), (b) => b.toString(16).padStart(2, "0")).join("");
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const d = (a[i] as number) - (b[i] as number);
    if (d !== 0) return d;
  }
  return a.length - b.length;
}

/** sha256 (lowercase hex) of some bytes. */
export async function skillSha256(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return hex(await crypto.subtle.digest("SHA-256", copy));
}

/**
 * D-51 (RESEARCH C-10): a version's identity, the `skills-lock.json` v2 `computedHash`. Files are sorted by the bytes
 * of their UTF-8 path; each contributes its path, a 0 byte, its byte length in decimal, a 0 byte and its bytes. Text
 * must already be normalised (`normalizeSkillText`). `[]` hashes to the empty-input sha256.
 */
export async function skillManifestSha256(
  files: readonly { path: string; bytes: Uint8Array }[],
): Promise<string> {
  const entries = files
    .map((f) => ({
      path: encoder.encode(f.path),
      size: encoder.encode(String(f.bytes.byteLength)),
      bytes: f.bytes,
    }))
    .sort((a, b) => compareBytes(a.path, b.path));
  let total = 0;
  for (const e of entries) total += e.path.length + 1 + e.size.length + 1 + e.bytes.length;
  const buffer = new Uint8Array(total);
  let at = 0;
  for (const e of entries) {
    buffer.set(e.path, at);
    at += e.path.length + 1; // the 0 byte is already there
    buffer.set(e.size, at);
    at += e.size.length + 1;
    buffer.set(e.bytes, at);
    at += e.bytes.length;
  }
  return hex(await crypto.subtle.digest("SHA-256", buffer));
}

// ---------------------------------------------------------------- frontmatter

/** Why a `SKILL.md` frontmatter was refused: closed codes, never the text. */
export const SKILL_FRONTMATTER_REASONS = [
  "missing_frontmatter",
  "unterminated",
  "too_large",
  "bad_line",
  "tab_indent",
  "duplicate_key",
  "anchor_or_alias",
  "tag",
  "flow_collection",
  "multi_document",
  "nested_metadata",
  "invalid_metadata",
  "missing_name",
  "invalid_name",
  "missing_description",
  "description_too_long",
  "compatibility_too_long",
  "invalid_value",
] as const;
export const SkillFrontmatterReason = z.enum(SKILL_FRONTMATTER_REASONS);
export type SkillFrontmatterReason = z.infer<typeof SkillFrontmatterReason>;

const FRONTMATTER_MAX_LINES = 400;
const LICENSE_MAX = 200;
const ALLOWED_TOOLS_MAX = 1024;
const METADATA_MAX_KEYS = 50;
const METADATA_VALUE_MAX = 1024;
const OTHER_KEYS_MAX = 50;
const OTHER_VALUE_MAX = 8192;
const KEY_MAX = 64;

const FrontmatterKey = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/);

/**
 * D-01: a parsed frontmatter. `allowedTools` is the raw `allowed-tools` string (space- or comma-separated; a YAML
 * list is joined with spaces); `otherKeys` keeps every other key's value verbatim (a nested block as its dedented
 * text), shown as "Other fields" and never interpreted.
 */
export const SkillFrontmatter = z.strictObject({
  name: StoreSkillName,
  description: z.string().min(1).max(STORE_SKILL_LIMITS.descriptionMax),
  license: z.string().max(LICENSE_MAX).optional(),
  compatibility: z.string().max(STORE_SKILL_LIMITS.compatibilityMax).optional(),
  metadata: z
    .record(FrontmatterKey, z.string().max(METADATA_VALUE_MAX))
    .refine((m) => Object.keys(m).length <= METADATA_MAX_KEYS, { message: "too many metadata keys" })
    .optional(),
  allowedTools: z.string().max(ALLOWED_TOOLS_MAX).optional(),
  otherKeys: z
    .record(FrontmatterKey, z.string().max(OTHER_VALUE_MAX))
    .refine((m) => Object.keys(m).length <= OTHER_KEYS_MAX, { message: "too many other keys" }),
});
export type SkillFrontmatter = z.infer<typeof SkillFrontmatter>;

export type ParsedSkillMd =
  | { ok: true; frontmatter: SkillFrontmatter; body: string }
  | { ok: false; code: "skill_invalid"; reason: SkillFrontmatterReason; line?: number };

type Refusal = Extract<ParsedSkillMd, { ok: false }>;

const refuse = (reason: SkillFrontmatterReason, line?: number): Refusal =>
  line === undefined
    ? { ok: false, code: "skill_invalid", reason }
    : { ok: false, code: "skill_invalid", reason, line };

/** The frontmatter block: its lines (without the fences), the 1-based line of the first, and the body after it. */
interface FrontmatterBlock {
  lines: string[];
  body: string;
}

function splitFrontmatter(input: string): FrontmatterBlock | Refusal {
  const text = input.startsWith("﻿") ? input.slice(1) : input;
  const firstBreak = text.indexOf("\n");
  const first = firstBreak === -1 ? text : text.slice(0, firstBreak);
  if (first.trimEnd() !== "---") return refuse("missing_frontmatter");
  if (firstBreak === -1) return refuse("unterminated");
  const lines: string[] = [];
  let at = firstBreak + 1;
  for (;;) {
    const lineBreak = text.indexOf("\n", at);
    const line = lineBreak === -1 ? text.slice(at) : text.slice(at, lineBreak);
    if (line.trimEnd() === "---") {
      return { lines, body: lineBreak === -1 ? "" : text.slice(lineBreak + 1) };
    }
    if (lineBreak === -1) return refuse("unterminated");
    lines.push(line);
    if (lines.length > FRONTMATTER_MAX_LINES) return refuse("too_large");
    at = lineBreak + 1;
  }
}

const isBlank = (line: string) => line.trim().length === 0;
const indentOf = (line: string) => line.length - line.trimStart().length;
const TOP_KEY = /^([A-Za-z0-9_][A-Za-z0-9_.-]*):(?:[ \t]+(.*))?$/;
const CHILD_KEY = /^([A-Za-z0-9_][A-Za-z0-9_.-]*):(?:[ \t]+(.*))?$/;
const LOOKS_LIKE_MAPPING = /^[^\s#'"][^:]*:(?:\s|$)/;

type Scalar =
  | { kind: "value"; value: string; plain: boolean }
  | { kind: "empty" }
  | { kind: "block"; style: "|" | ">"; chomp: "clip" | "strip" | "keep" }
  | { kind: "refused"; reason: SkillFrontmatterReason };

const DOUBLE_ESCAPES: Readonly<Record<string, string>> = {
  "\\": "\\",
  '"': '"',
  "/": "/",
  n: "\n",
  t: "\t",
  r: "\r",
  b: "\b",
  f: "\f",
  "0": "\0",
  " ": " ",
};

/** The rest after a closing quote may only be spaces and a comment. */
const restIsClean = (rest: string) => rest.trim().length === 0 || /^\s+#/.test(rest);

function doubleQuoted(raw: string): Scalar {
  let out = "";
  for (let i = 1; i < raw.length; i++) {
    const ch = raw[i] as string;
    if (ch === '"')
      return restIsClean(raw.slice(i + 1)) ? { kind: "value", value: out, plain: false } : bad();
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    const next = raw[i + 1];
    if (next === undefined) return bad();
    if (next === "u" || next === "x") {
      const width = next === "u" ? 4 : 2;
      const digits = raw.slice(i + 2, i + 2 + width);
      if (!new RegExp(`^[0-9A-Fa-f]{${width}}$`).test(digits)) return bad();
      out += String.fromCharCode(Number.parseInt(digits, 16));
      i += 1 + width;
      continue;
    }
    const escaped = DOUBLE_ESCAPES[next];
    if (escaped === undefined) return bad();
    out += escaped;
    i += 1;
  }
  return bad();
}

function singleQuoted(raw: string): Scalar {
  let out = "";
  for (let i = 1; i < raw.length; i++) {
    const ch = raw[i] as string;
    if (ch !== "'") {
      out += ch;
      continue;
    }
    if (raw[i + 1] === "'") {
      out += "'";
      i += 1;
      continue;
    }
    return restIsClean(raw.slice(i + 1)) ? { kind: "value", value: out, plain: false } : bad();
  }
  return bad();
}

const bad = (): Scalar => ({ kind: "refused", reason: "bad_line" });

/** One scalar after `key:` (or after a list dash). */
function scalar(input: string): Scalar {
  const raw = input.trim();
  if (raw.length === 0 || raw.startsWith("#")) return { kind: "empty" };
  const first = raw[0] as string;
  if (first === "&" || first === "*") return { kind: "refused", reason: "anchor_or_alias" };
  if (first === "!") return { kind: "refused", reason: "tag" };
  if (first === "[" || first === "{") return { kind: "refused", reason: "flow_collection" };
  if (first === '"') return doubleQuoted(raw);
  if (first === "'") return singleQuoted(raw);
  if (first === "|" || first === ">") {
    const m = /^([|>])([+-]?)(?:\s+#.*)?$/.exec(raw);
    if (!m) return bad();
    const chomp = m[2] === "-" ? "strip" : m[2] === "+" ? "keep" : "clip";
    return { kind: "block", style: m[1] as "|" | ">", chomp };
  }
  if (first === "@" || first === "`" || first === "%" || /^[-?:](?:\s|$)/.test(raw)) return bad();
  const comment = raw.search(/\s#/);
  return { kind: "value", value: (comment === -1 ? raw : raw.slice(0, comment)).trimEnd(), plain: true };
}

/** A `|` or `>` block scalar from its indented lines. */
function blockScalar(
  lines: readonly string[],
  style: "|" | ">",
  chomp: "clip" | "strip" | "keep",
): string | null {
  const firstContent = lines.find((l) => !isBlank(l));
  if (firstContent === undefined) return "";
  const indent = indentOf(firstContent);
  const body: string[] = [];
  for (const line of lines) {
    if (isBlank(line)) {
      body.push("");
      continue;
    }
    if (indentOf(line) < indent) return null;
    body.push(line.slice(indent));
  }
  let value: string;
  if (style === "|") {
    value = body.join("\n");
  } else {
    value = "";
    for (let i = 0; i < body.length; i++) {
      const line = body[i] as string;
      if (line.length === 0) value += "\n";
      else if (i > 0 && (body[i - 1] as string).length > 0) value += ` ${line}`;
      else value += line;
    }
  }
  return chomp === "strip" ? value : `${value}\n`;
}

/** Anchors, aliases and tags inside a verbatim block: refused, so no value of ours ever names another. */
function verbatimRefusal(line: string): SkillFrontmatterReason | null {
  let rest = line.trim();
  while (rest.startsWith("- ")) rest = rest.slice(2).trimStart();
  const pair = /^[^\s'"][^:]*:\s+(.*)$/.exec(rest);
  const value = (pair ? (pair[1] as string) : rest).trimStart();
  if (value.startsWith("&") || value.startsWith("*")) return "anchor_or_alias";
  if (value.startsWith("!")) return "tag";
  return null;
}

interface Draft {
  name?: string;
  description?: string;
  license?: string;
  compatibility?: string;
  metadata?: Record<string, string>;
  allowedTools?: string;
  otherKeys: Record<string, string>;
}

const STRING_KEYS = new Set(["name", "description", "license", "compatibility"]);

/** The value of a string key, from its scalar and any indented continuation lines. */
function stringValue(
  value: Scalar,
  child: readonly string[],
  childLine: number,
): { ok: true; value: string } | Refusal {
  if (value.kind === "refused") return refuse(value.reason, childLine - 1);
  if (value.kind === "block") {
    const text = blockScalar(child, value.style, value.chomp);
    return text === null ? refuse("bad_line", childLine) : { ok: true, value: text };
  }
  if (child.length === 0) return { ok: true, value: value.kind === "value" ? value.value : "" };
  if (value.kind === "value" && !value.plain) return refuse("bad_line", childLine);
  // A plain scalar continued on indented lines (folded with spaces; a blank line is a line break).
  const parts: string[] = value.kind === "value" ? [value.value] : [];
  for (let k = 0; k < child.length; k++) {
    const line = child[k] as string;
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      parts.push("\n");
      continue;
    }
    if (trimmed.startsWith("#")) continue;
    if (LOOKS_LIKE_MAPPING.test(trimmed) || /^-(?:\s|$)/.test(trimmed)) {
      return refuse(value.kind === "empty" ? "invalid_value" : "bad_line", childLine + k);
    }
    const first = trimmed[0];
    if (first === "&" || first === "*") return refuse("anchor_or_alias", childLine + k);
    if (first === "!") return refuse("tag", childLine + k);
    parts.push(trimmed);
  }
  return { ok: true, value: parts.join(" ").replace(/ ?\n ?/g, "\n") };
}

function metadataValue(
  child: readonly string[],
  childLine: number,
): { ok: true; value: Record<string, string> } | Refusal {
  const out: Record<string, string> = {};
  let indent = -1;
  for (let k = 0; k < child.length; k++) {
    const line = child[k] as string;
    const n = childLine + k;
    if (isBlank(line) || line.trim().startsWith("#")) continue;
    const at = indentOf(line);
    if (indent === -1) indent = at;
    if (at > indent) return refuse("nested_metadata", n);
    if (at < indent) return refuse("bad_line", n);
    const trimmed = line.trim();
    if (/^-(?:\s|$)/.test(trimmed)) return refuse("invalid_metadata", n);
    const m = CHILD_KEY.exec(trimmed);
    if (!m) return refuse("bad_line", n);
    const key = m[1] as string;
    if (key.length > KEY_MAX) return refuse("invalid_metadata", n);
    if (Object.hasOwn(out, key)) return refuse("duplicate_key", n);
    const value = scalar(m[2] ?? "");
    if (value.kind === "refused") return refuse(value.reason, n);
    if (value.kind === "block") return refuse("invalid_metadata", n);
    const text = value.kind === "value" ? value.value : "";
    if (text.length > METADATA_VALUE_MAX) return refuse("invalid_metadata", n);
    out[key] = text;
    if (Object.keys(out).length > METADATA_MAX_KEYS) return refuse("invalid_metadata", n);
  }
  return { ok: true, value: out };
}

function allowedToolsValue(
  child: readonly string[],
  childLine: number,
): { ok: true; value: string } | Refusal {
  const items: string[] = [];
  for (let k = 0; k < child.length; k++) {
    const line = child[k] as string;
    const n = childLine + k;
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    if (!/^-\s/.test(trimmed)) return refuse("invalid_value", n);
    const item = scalar(trimmed.slice(1));
    if (item.kind === "refused") return refuse(item.reason, n);
    if (item.kind !== "value") return refuse("invalid_value", n);
    items.push(item.value);
  }
  return { ok: true, value: items.join(" ") };
}

/** One top-level key with its raw lines (the key line and its indented child lines), for the delivered rewrite. */
interface KeyBlock {
  key: string;
  lines: string[];
}

function parseLines(lines: readonly string[]): { ok: true; draft: Draft; blocks: KeyBlock[] } | Refusal {
  const draft: Draft = { otherKeys: {} };
  const blocks: KeyBlock[] = [];
  const seen = new Set<string>();
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] as string;
    const n = i + 2; // line 1 is the opening `---`
    if (isBlank(line)) {
      i++;
      continue;
    }
    if (/^ *\t/.test(line)) return refuse("tab_indent", n);
    if (line.startsWith("#")) {
      i++;
      continue;
    }
    if (line.trimEnd() === "..." || line.startsWith("%")) return refuse("multi_document", n);
    if (line.startsWith(" ")) return refuse("bad_line", n);
    const m = TOP_KEY.exec(line);
    if (!m) return refuse("bad_line", n);
    const key = m[1] as string;
    if (key.length > KEY_MAX) return refuse("bad_line", n);
    if (seen.has(key)) return refuse("duplicate_key", n);
    seen.add(key);

    let j = i + 1;
    while (j < lines.length && (isBlank(lines[j] as string) || /^[ \t]/.test(lines[j] as string))) j++;
    let end = j;
    while (end > i + 1 && isBlank(lines[end - 1] as string)) end--;
    const child = lines.slice(i + 1, end);
    const childLine = n + 1;
    for (let k = 0; k < child.length; k++) {
      if (/^ *\t/.test(child[k] as string) && !isBlank(child[k] as string))
        return refuse("tab_indent", childLine + k);
    }
    blocks.push({ key, lines: [line, ...child] });

    const value = scalar(m[2] ?? "");
    if (STRING_KEYS.has(key)) {
      const parsed = stringValue(value, child, childLine);
      if (!parsed.ok) return parsed;
      draft[key as "name" | "description" | "license" | "compatibility"] = parsed.value;
    } else if (key === "metadata") {
      if (value.kind === "refused") return refuse(value.reason, n);
      if (value.kind !== "empty") return refuse("invalid_metadata", n);
      const parsed = metadataValue(child, childLine);
      if (!parsed.ok) return parsed;
      if (Object.keys(parsed.value).length > 0) draft.metadata = parsed.value;
    } else if (key === "allowed-tools") {
      if (value.kind === "refused") return refuse(value.reason, n);
      if (value.kind === "empty") {
        const parsed = allowedToolsValue(child, childLine);
        if (!parsed.ok) return parsed;
        if (parsed.value.length > 0) draft.allowedTools = parsed.value;
      } else {
        const parsed = stringValue(value, child, childLine);
        if (!parsed.ok) return parsed;
        if (parsed.value.trim().length > 0) draft.allowedTools = parsed.value.trim();
      }
    } else if (value.kind === "empty" && child.length > 0) {
      // An unknown key holding a nested block: kept verbatim (dedented), never interpreted.
      for (let k = 0; k < child.length; k++) {
        const refusal = verbatimRefusal(child[k] as string);
        if (refusal) return refuse(refusal, childLine + k);
      }
      const indent = Math.min(...child.filter((l) => !isBlank(l)).map(indentOf));
      draft.otherKeys[key] = child.map((l) => (isBlank(l) ? "" : l.slice(indent))).join("\n");
    } else {
      const parsed = stringValue(value, child, childLine);
      if (!parsed.ok) return parsed;
      draft.otherKeys[key] = parsed.value;
    }
    i = j;
  }
  return { ok: true, draft, blocks };
}

function validate(draft: Draft): { ok: true; frontmatter: SkillFrontmatter } | Refusal {
  if (draft.name === undefined || draft.name.length === 0) return refuse("missing_name");
  if (!StoreSkillName.safeParse(draft.name).success) return refuse("invalid_name");
  if (draft.description === undefined || draft.description.trim().length === 0)
    return refuse("missing_description");
  if (draft.description.length > STORE_SKILL_LIMITS.descriptionMax) return refuse("description_too_long");
  if ((draft.compatibility?.length ?? 0) > STORE_SKILL_LIMITS.compatibilityMax)
    return refuse("compatibility_too_long");
  const candidate: Record<string, unknown> = {
    name: draft.name,
    description: draft.description,
    otherKeys: draft.otherKeys,
  };
  if (draft.license !== undefined) candidate.license = draft.license;
  if (draft.compatibility !== undefined) candidate.compatibility = draft.compatibility;
  if (draft.metadata !== undefined) candidate.metadata = draft.metadata;
  if (draft.allowedTools !== undefined) candidate.allowedTools = draft.allowedTools;
  const parsed = SkillFrontmatter.safeParse(candidate);
  return parsed.success ? { ok: true, frontmatter: parsed.data } : refuse("invalid_value");
}

/**
 * D-01, D-43: reads a `SKILL.md`'s frontmatter and body (the text after the closing `---` line). A refusal is
 * `{ ok: false, code: "skill_invalid", reason, line? }` (the 1-based line of `SKILL.md`), never a throw and never the
 * text. Expects normalised text (LF); a leading byte-order mark is skipped.
 */
export function parseSkillFrontmatter(text: string): ParsedSkillMd {
  const block = splitFrontmatter(text);
  if ("ok" in block) return block;
  const parsed = parseLines(block.lines);
  if (!parsed.ok) return parsed;
  const valid = validate(parsed.draft);
  if (!valid.ok) return valid;
  return { ok: true, frontmatter: valid.frontmatter, body: block.body };
}

/** D-54: the only frontmatter keys a runtime ever receives, in this order. */
const DELIVERED_KEYS = ["name", "description", "license", "compatibility", "metadata"] as const;

/**
 * D-54 (RESEARCH C-13): the `SKILL.md` a runtime receives (Work Zone bundle, bot read, AI chat read). The frontmatter
 * keeps only `name`, `description`, `license`, `compatibility` and `metadata` (their original lines, in that order);
 * `allowed-tools`, `hooks`, `model`, `context`, `agent`, `shell` and every other key are dropped. The body is
 * byte-identical. A `SKILL.md` without a valid frontmatter is delivered without one (never with its keys).
 */
export function rewriteDeliveredSkillMd(text: string): string {
  const block = splitFrontmatter(text);
  if ("ok" in block) {
    if (block.reason === "missing_frontmatter") return text;
    // An unterminated block: drop the opening fence, so nothing below is read as frontmatter.
    const firstBreak = text.indexOf("\n");
    return firstBreak === -1 ? "" : text.slice(firstBreak + 1);
  }
  const parsed = parseLines(block.lines);
  if (!parsed.ok || !validate(parsed.draft).ok) return block.body;
  const kept: string[] = [];
  for (const key of DELIVERED_KEYS) {
    const found = parsed.blocks.find((b) => b.key === key);
    if (found) kept.push(...found.lines);
  }
  return ["---", ...kept, "---", ""].join("\n") + block.body;
}

/**
 * D-55 (RESEARCH C-14): `allowed-tools` as tokens. Splits on runs of spaces and commas outside parentheses (so
 * `Bash(git status, git log)` stays one token) and drops empties.
 */
export function tokenizeAllowedTools(value: string | null | undefined): string[] {
  if (!value) return [];
  const tokens: string[] = [];
  let current = "";
  let depth = 0;
  for (const ch of value) {
    if (ch === "(") depth++;
    else if (ch === ")" && depth > 0) depth--;
    if (depth === 0 && (ch === "," || /\s/.test(ch))) {
      if (current.length > 0) tokens.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.length > 0) tokens.push(current);
  return tokens;
}

// ---------------------------------------------------------------- one version

/** Why a set of files is not a version (before any scan): closed codes. */
export const SKILL_PREPARE_REASONS = [
  "no_skill_md",
  "duplicate_path",
  "too_many_files",
  "text_too_large",
  "binary_too_large",
  "version_too_large",
  "frontmatter",
] as const;
export const SkillPrepareReason = z.enum(SKILL_PREPARE_REASONS);
export type SkillPrepareReason = z.infer<typeof SkillPrepareReason>;

/** One file handed to `prepareSkillVersion`: text (any line ending) or binary bytes. */
export type SkillVersionInputFile =
  | { path: string; kind: "text"; text: string }
  | { path: string; kind: "binary"; bytes: Uint8Array };

/** One file of a prepared version: text normalised to LF, its bytes and their sha256. */
export interface PreparedSkillFile {
  path: string;
  kind: "text" | "binary";
  /** Text files only (LF). */
  text?: string;
  bytes: Uint8Array;
  sha256: string;
}

export type PreparedSkillVersion =
  | {
      ok: true;
      /** Sorted by UTF-8 path bytes (the manifest order). */
      files: PreparedSkillFile[];
      frontmatter: SkillFrontmatter;
      body: string;
      manifestSha256: string;
      findings: SkillFinding[];
      /** Any finding of block severity: the version cannot be stored. */
      blocked: boolean;
      fileCount: number;
      bytes: number;
    }
  | {
      ok: false;
      code: "skill_invalid";
      reason: SkillPrepareReason;
      /** The file at fault, when it has a store path. */
      path?: string;
      /** `frontmatter` only: why, and the `SKILL.md` line. */
      frontmatterReason?: SkillFrontmatterReason;
      line?: number;
    };

type PrepareRefusal = Extract<PreparedSkillVersion, { ok: false }>;

const prepareRefusal = (reason: SkillPrepareReason, path?: string): PrepareRefusal =>
  path !== undefined && isSkillPath(path)
    ? { ok: false, code: "skill_invalid", reason, path }
    : { ok: false, code: "skill_invalid", reason };

/**
 * D-02, D-28, D-51: one pure call from files to a version. Normalises text to LF, requires exactly one root text
 * `SKILL.md`, enforces `STORE_SKILL_LIMITS` (`files`, `textBytes`, `binaryBytes`, `versionBytes`) and unique paths
 * (ignoring case), parses the frontmatter, scans (`scanSkillVersion`, with the frontmatter's `allowed-tools` tokens)
 * and hashes. A path that is not a `SkillPath` is not a refusal here: the scan reports it as `path_escape` (blocking).
 */
export async function prepareSkillVersion(
  files: readonly SkillVersionInputFile[],
  opts: { knownOcwTools: readonly string[] },
): Promise<PreparedSkillVersion> {
  if (files.length > STORE_SKILL_LIMITS.files) return prepareRefusal("too_many_files");
  const seen = new Set<string>();
  for (const file of files) {
    const key = file.path.toLowerCase();
    if (seen.has(key)) return prepareRefusal("duplicate_path", file.path);
    seen.add(key);
  }

  const normalised = files.map((file) => {
    if (file.kind === "binary") return { path: file.path, kind: "binary" as const, bytes: file.bytes };
    const text = normalizeSkillText(file.text);
    return { path: file.path, kind: "text" as const, text, bytes: encoder.encode(text) };
  });
  let total = 0;
  for (const file of normalised) {
    if (file.kind === "text" && file.bytes.length > STORE_SKILL_LIMITS.textBytes) {
      return prepareRefusal("text_too_large", file.path);
    }
    if (file.kind === "binary" && file.bytes.length > STORE_SKILL_LIMITS.binaryBytes) {
      return prepareRefusal("binary_too_large", file.path);
    }
    total += file.bytes.length;
  }
  if (total > STORE_SKILL_LIMITS.versionBytes) return prepareRefusal("version_too_large");

  const root = normalised.find((f) => f.path === "SKILL.md");
  if (root?.kind !== "text") return prepareRefusal("no_skill_md");
  const parsed = parseSkillFrontmatter(root.text);
  if (!parsed.ok) {
    const refusal: PrepareRefusal = {
      ok: false,
      code: "skill_invalid",
      reason: "frontmatter",
      path: "SKILL.md",
      frontmatterReason: parsed.reason,
    };
    if (parsed.line !== undefined) refusal.line = parsed.line;
    return refusal;
  }

  const findings = scanSkillVersion(
    normalised.map((f) =>
      f.kind === "text"
        ? { path: f.path, kind: "text" as const, text: f.text }
        : { path: f.path, kind: "binary" as const, bytes: f.bytes },
    ),
    {
      knownOcwTools: opts.knownOcwTools,
      allowedTools: tokenizeAllowedTools(parsed.frontmatter.allowedTools),
    },
  );
  const manifestSha256 = await skillManifestSha256(normalised);
  const sorted = [...normalised].sort((a, b) => compareBytes(encoder.encode(a.path), encoder.encode(b.path)));
  const prepared: PreparedSkillFile[] = [];
  for (const file of sorted) {
    const entry: PreparedSkillFile = {
      path: file.path,
      kind: file.kind,
      bytes: file.bytes,
      sha256: await skillSha256(file.bytes),
    };
    if (file.kind === "text") entry.text = file.text;
    prepared.push(entry);
  }
  return {
    ok: true,
    files: prepared,
    frontmatter: parsed.frontmatter,
    body: parsed.body,
    manifestSha256,
    findings,
    blocked: findings.some((f) => f.severity === "block"),
    fileCount: prepared.length,
    bytes: total,
  };
}

/** UTF-8 bytes of a text, for callers sizing a drafted or edited file the way the store does. */
export const skillFileBytes = (text: string): number => skillTextBytes(normalizeSkillText(text));
