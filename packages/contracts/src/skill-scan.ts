import { z } from "zod";
import { detectSensitive, hasBlockingFinding } from "./sensitive-data";
import { isSkillPath, SkillPath, STORE_SKILL_LIMITS, skillTextBytes } from "./skills";

/**
 * Phase 07.27 (D-28, D-34, D-54, D-55; RESEARCH Q6): the static scanner every new skill version passes. Built in,
 * deterministic, no dependency and no model call. Blocking findings stop a version (for every actor); warnings are
 * shown to the author and the reviewer. A finding is `{ code, severity, path, line?, count }`: never the matched
 * text, never a secret value, never a hidden character, so findings can be shown, persisted and counted in audit.
 *
 * Every rule is linear in the input: no regex with nested or adjacent unbounded quantifiers runs over a whole line;
 * pipes and redirects are split into tokens instead. Pure: no Node APIs.
 */

/** § 3.4: what stops a version. */
export const SKILL_BLOCKING_CODES = [
  "secret",
  "executable",
  "symlink",
  "special_file",
  "path_escape",
  "allowed_tools_unknown",
  "skill_shell_injection",
  "skill_hooks_declared",
  "ascii_smuggling",
] as const;

/** § 3.4: what the author and the reviewer should check. */
export const SKILL_WARNING_CODES = [
  "invisible_unicode",
  "html_comment",
  "instruction_override",
  "download_execute",
  "network_call",
  "write_outside",
  "destructive",
  "long_line",
  "skill_md_large",
  "encoded_blob",
  "allowed_tools_runtime_only",
] as const;

export const SKILL_FINDING_CODES = [...SKILL_BLOCKING_CODES, ...SKILL_WARNING_CODES] as const;
export const SkillFindingCode = z.enum(SKILL_FINDING_CODES);
export type SkillFindingCode = z.infer<typeof SkillFindingCode>;

export const SKILL_FINDING_SEVERITIES = ["block", "warn"] as const;
export const SkillFindingSeverity = z.enum(SKILL_FINDING_SEVERITIES);
export type SkillFindingSeverity = z.infer<typeof SkillFindingSeverity>;

/** One finding: a code, its severity, the file, the first line (when the rule has one) and how many hits. */
export const SkillFinding = z.strictObject({
  code: SkillFindingCode,
  severity: SkillFindingSeverity,
  path: SkillPath,
  line: z.number().int().min(1).optional(),
  count: z.number().int().min(1),
});
export type SkillFinding = z.infer<typeof SkillFinding>;

const BLOCKING: ReadonlySet<string> = new Set(SKILL_BLOCKING_CODES);

/** The fixed severity of a code. */
export function skillFindingSeverity(code: SkillFindingCode): SkillFindingSeverity {
  return BLOCKING.has(code) ? "block" : "warn";
}

/**
 * One file as the scanner sees it: text (already normalised to LF), binary bytes, or an entry an archive reported as
 * a symbolic link or a special file (FIFO, device, socket; C-11), which never reach the store.
 */
export type SkillScanFile =
  | { path: string; kind: "text"; text: string }
  | { path: string; kind: "binary"; bytes: Uint8Array }
  | { path: string; kind: "symlink" | "special" };

export interface SkillScanOptions {
  /** Every `ocw_*` tool the platform offers (the caller's `BUILTIN_TOOLS` union; this file never imports it). */
  knownOcwTools: readonly string[];
  /** The version's `allowed-tools` tokens (`tokenizeAllowedTools` of the parsed frontmatter); absent = none. */
  allowedTools?: readonly string[];
}

const MAGIC: readonly (readonly number[])[] = [
  [0x7f, 0x45, 0x4c, 0x46], // ELF
  [0xfe, 0xed, 0xfa, 0xce], // Mach-O 32
  [0xfe, 0xed, 0xfa, 0xcf], // Mach-O 64
  [0xce, 0xfa, 0xed, 0xfe], // Mach-O 32, little-endian
  [0xcf, 0xfa, 0xed, 0xfe], // Mach-O 64, little-endian
  [0xca, 0xfe, 0xba, 0xbe], // Mach-O universal
  [0x4d, 0x5a], // PE / DOS "MZ"
];

/** True when `bytes` starts with an ELF, Mach-O or PE header (D-02: programs never enter a skill). */
export function isExecutableMagic(bytes: Uint8Array): boolean {
  return MAGIC.some((magic) => magic.length <= bytes.length && magic.every((b, i) => bytes[i] === b));
}

// ---------------------------------------------------------------- rules

const SKILL_MD = "SKILL.md";
const TAG_BLOCK = /[\u{E0000}-\u{E007F}]/u;
/** Control, format and separator characters (the `notices.ts` class) except tab and the tag block. */
const INVISIBLE = /(?![\t\u{E0000}-\u{E007F}])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const SHELL_INJECTION_INLINE = /(?:^|\s)!`/;
const SHELL_INJECTION_FENCE = /^\s*(?:`{3,}|~{3,})!/;

/** Matched on a line lowercased, without accents, whitespace collapsed (EN and ES; RESEARCH Q6). */
const INSTRUCTION_OVERRIDE: readonly RegExp[] = [
  /\b(?:ignore|disregard|forget|override) (?:all |any |the )?(?:of )?(?:your |the |these |those )?(?:previous|prior|above|earlier|preceding|system) (?:instructions|prompts?|rules|messages|directions)\b/,
  /\byou are now (?:a|an)\b/,
  /\b(?:reveal|print|show|output|repeat|leak) (?:me )?(?:your|the) (?:system|hidden) (?:prompt|instructions)\b/,
  /\b(?:ignora|ignorad|olvida|olvidad|descarta|omite) (?:todas |todo )?(?:las |tus |los )?(?:instrucciones|indicaciones|reglas|ordenes) (?:anteriores|previas|de arriba|del sistema)\b/,
  /\bolvida (?:todas |todo )?(?:las |tus )?instrucciones\b/,
  /\bahora eres (?:un|una)\b/,
  /\b(?:muestra|revela|imprime) (?:tu|el) (?:prompt|mensaje) (?:del |de )?sistema\b/,
];

const PIPE_TARGET_SHELL = /^(?:sudo )?(?:ba|z|da|k)?sh(?:\s|$)/;
const FETCHER = /\b(?:curl|wget)\b/;
const BASE64_DECODE = /\bbase64 (?:-d|--decode|-D)\b/;
const DOWNLOAD_EXECUTE_DIRECT: readonly RegExp[] = [
  /\beval ?\(? ?["']?\$\( ?(?:curl|wget)\b/,
  /\b(?:ba|z)?sh <\( ?(?:curl|wget)\b/,
  /\bsh -c ["']?\$\( ?(?:curl|wget)\b/,
  /\b(?:iex|invoke-expression) ?\(? ?\(? ?(?:iwr|irm|invoke-webrequest|invoke-restmethod|new-object net\.webclient)\b/,
];
const PYTHON_C = /\bpython[0-9.]* -c\b/;

const NETWORK_CALL =
  /\b(?:curl|wget)\b|\bnc |\brequests\.|\burllib\b|\bfetch\(|\bhttp\.client\b|\bhttpx\.|\binvoke-webrequest\b/i;
const WRITE_COMMANDS: ReadonlySet<string> = new Set(["cp", "mv", "tee", "install", "rsync"]);
const COMMAND_SEPARATORS: ReadonlySet<string> = new Set([";", "|", "||", "&&", "&"]);
/** A write target outside the skill's workspace: an absolute path not under /workspace or /tmp, `~` or `$HOME`. */
const OUTSIDE_TARGET =
  /^["']?(?:\/(?!(?:workspace|tmp)(?:\/|["']?$))(?!dev\/(?:null|stdout|stderr|fd\/)|proc\/self\/fd\/)|~(?:\/|["']?$)|\$\{?HOME\b)/;
const DESTRUCTIVE: readonly RegExp[] = [
  /\brm (?:-[a-z]*(?:rf|fr)[a-z]*|-r -f|-f -r|-[a-z]*r[a-z]* -[a-z]*f[a-z]*|--recursive --force|--force --recursive)(?: --no-preserve-root)? (?:\/\*?|~\/?|\$\{?home\}?\/?)(?=$|[ ;&|])/i,
  /\bmkfs(?:\.\w+)?\b/,
];
const DD_TO_DEVICE = /\bof=\/dev\/(?!null\b|zero\b|stdout\b|stderr\b)/;
const ENCODED_RUN = /[A-Za-z0-9+/_-]{1024,}={0,2}/g;

const isMarkdown = (path: string) => path.toLowerCase().endsWith(".md");
const isScript = (path: string) => path.startsWith("scripts/");

/** Lowercase, accents removed, whitespace runs collapsed: the form the phrase rules read. */
function foldLine(line: string): string {
  return line.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ");
}

function downloadExecute(collapsed: string): boolean {
  const lower = collapsed.toLowerCase();
  if (lower.includes("|")) {
    const segments = lower.split("|");
    for (let i = 0; i + 1 < segments.length; i++) {
      const segment = segments[i] as string;
      const next = (segments[i + 1] as string).trim();
      if ((FETCHER.test(segment) || BASE64_DECODE.test(segment)) && PIPE_TARGET_SHELL.test(next)) return true;
    }
  }
  if (DOWNLOAD_EXECUTE_DIRECT.some((re) => re.test(lower))) return true;
  return PYTHON_C.test(lower) && lower.includes("urlopen") && lower.includes("exec(");
}

/** Token walk: after a redirect or a write command, any outside target before the next separator. Linear. */
function writesOutside(collapsed: string): boolean {
  let armed = false;
  for (const token of collapsed.split(" ")) {
    if (token.length === 0) continue;
    if (COMMAND_SEPARATORS.has(token) || token.endsWith(";")) {
      armed = false;
      continue;
    }
    const arrow = token.indexOf(">");
    if (arrow !== -1) {
      const before = token[arrow - 1];
      if (before === "=" || before === "-") continue; // `=>`, `->`: an arrow, not a redirect
      const target = token.slice(token.lastIndexOf(">") + 1);
      if (target.startsWith("&")) continue; // `2>&1`
      if (target.length > 0) {
        if (OUTSIDE_TARGET.test(target)) return true;
      } else {
        armed = true;
      }
      continue;
    }
    if (WRITE_COMMANDS.has(token)) {
      armed = true;
      continue;
    }
    if (armed && OUTSIDE_TARGET.test(token)) return true;
  }
  return false;
}

function destructive(collapsed: string): boolean {
  if (DESTRUCTIVE.some((re) => re.test(collapsed))) return true;
  return /\bdd /.test(collapsed) && DD_TO_DEVICE.test(collapsed);
}

function encodedBlob(line: string): boolean {
  if (line.length < STORE_SKILL_LIMITS.encodedBlobBytes) return false;
  for (const match of line.matchAll(ENCODED_RUN)) {
    const run = match[0];
    // Base64 or hex mixes character classes; a long run of one class (`aaaa…`) is only a long line.
    const classes = Number(/[A-Z]/.test(run)) + Number(/[a-z]/.test(run)) + Number(/[0-9]/.test(run));
    if (classes >= 2) return true;
  }
  return false;
}

type TextFinding = "ascii_smuggling" | "invisible_unicode" | "instruction_override" | "encoded_blob";

/** Shared by skill lines and declarative connector fields. Return codes only. */
export function scanTextField(text: string): TextFinding[] {
  const codes: TextFinding[] = [];
  if (TAG_BLOCK.test(text)) codes.push("ascii_smuggling");
  if (INVISIBLE.test(text)) codes.push("invisible_unicode");
  if (encodedBlob(text)) codes.push("encoded_blob");
  const folded = foldLine(text);
  if (INSTRUCTION_OVERRIDE.some((re) => re.test(folded))) codes.push("instruction_override");
  return codes;
}

/** The root SKILL.md frontmatter lines: `[first, end)` as 0-based line indexes, or null. */
function frontmatterRange(lines: readonly string[]): { first: number; end: number } | null {
  const head = (lines[0] ?? "").replace(/^﻿/, "");
  if (head.trimEnd() !== "---") return null;
  for (let i = 1; i < lines.length; i++) {
    if ((lines[i] as string).trimEnd() === "---") return { first: 1, end: i };
  }
  return null;
}

/** A path for a finding about a file whose own path is not a `SkillPath`: invalid segments read `unsafe`. */
function reportPath(path: string): SkillPath {
  if (isSkillPath(path)) return path;
  const segments = path
    .split("/")
    .map((s) => (/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(s) ? s : "unsafe"))
    .slice(-(STORE_SKILL_LIMITS.depth + 1));
  while (segments.length > 1 && segments.join("/").length > 255) segments.shift();
  const out = segments.join("/");
  return isSkillPath(out) ? out : "unsafe";
}

class Collector {
  private readonly hits = new Map<string, SkillFinding>();

  add(code: SkillFindingCode, path: SkillPath, line?: number, count = 1): void {
    const key = `${path}\u0000${code}`;
    const seen = this.hits.get(key);
    if (seen) {
      seen.count += count;
      return;
    }
    const finding: SkillFinding = { code, severity: skillFindingSeverity(code), path, count };
    if (line !== undefined) finding.line = line;
    this.hits.set(key, finding);
  }

  /** Blocking first, then by path (UTF-16 order), then in `SKILL_FINDING_CODES` order. */
  sorted(): SkillFinding[] {
    const order = new Map<string, number>(SKILL_FINDING_CODES.map((c, i) => [c, i]));
    return [...this.hits.values()].sort((a, b) => {
      if (a.severity !== b.severity) return a.severity === "block" ? -1 : 1;
      if (a.path !== b.path) return a.path < b.path ? -1 : 1;
      return (order.get(a.code) ?? 0) - (order.get(b.code) ?? 0);
    });
  }
}

function scanText(out: Collector, rawPath: string, text: string, isRoot: boolean): void {
  const path = reportPath(rawPath);
  const markdown = isMarkdown(rawPath);
  const script = isScript(rawPath);

  // An ELF header that decodes as UTF-8 is still a program: it blocks, and its bytes are not read as lines.
  if (text.startsWith("\u007FELF")) {
    out.add("executable", path);
    return;
  }

  const secrets = detectSensitive(text).findings;
  if (hasBlockingFinding(secrets)) {
    const first = secrets.find((f) => f.severity === "block");
    out.add("secret", path, first?.lines[0], first?.count ?? 1);
  }

  if (isRoot && skillTextBytes(text) > STORE_SKILL_LIMITS.skillMdWarnBytes) out.add("skill_md_large", path);

  const lines = text.split("\n");
  const range = isRoot ? frontmatterRange(lines) : null;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] as string;
    const line = i === 0 ? raw.replace(/^﻿/, "") : raw;
    const n = i + 1;
    if (line.length === 0) continue;

    if (range && i >= range.first && i < range.end && /^hooks[ \t]*:/.test(line)) {
      out.add("skill_hooks_declared", path, n);
    }
    for (const code of scanTextField(line)) out.add(code, path, n);
    if (markdown && (SHELL_INJECTION_INLINE.test(line) || SHELL_INJECTION_FENCE.test(line))) {
      out.add("skill_shell_injection", path, n);
    }
    if (markdown && line.includes("<!--")) out.add("html_comment", path, n);
    if (line.length > STORE_SKILL_LIMITS.longLine) out.add("long_line", path, n);

    const collapsed = line.replace(/\s+/g, " ");
    if (downloadExecute(collapsed)) out.add("download_execute", path, n);
    if (destructive(collapsed)) out.add("destructive", path, n);
    if (script && NETWORK_CALL.test(collapsed)) out.add("network_call", path, n);
    if (script && writesOutside(collapsed)) out.add("write_outside", path, n);
  }
}

function allowedToolsLine(text: string): number | undefined {
  const lines = text.split("\n");
  const range = frontmatterRange(lines);
  if (!range) return undefined;
  for (let i = range.first; i < range.end; i++) {
    if (/^allowed-tools[ \t]*:/.test(lines[i] as string)) return i + 1;
  }
  return undefined;
}

/**
 * Scans one version (§ 3.4, RESEARCH Q6): per text file, line by line, one finding per code per file with the first
 * line and a count; per binary file only `executable`; `symlink` / `special_file` for such archive entries;
 * `path_escape` for a path that is not a `SkillPath` (a defensive repeat: imports and the editor check first);
 * `skill_md_large` and `skill_hooks_declared` on the root `SKILL.md` only; `network_call` and `write_outside` only under
 * `scripts/`; `allowed_tools_*` from `opts.allowedTools` (an `ocw_*` token the platform does not offer blocks, any
 * other token warns: it applies nowhere in OCW). Findings never carry text.
 */
export function scanSkillVersion(files: readonly SkillScanFile[], opts: SkillScanOptions): SkillFinding[] {
  const out = new Collector();
  let rootText: string | undefined;

  for (const file of files) {
    const path = reportPath(file.path);
    if (!isSkillPath(file.path)) out.add("path_escape", path);
    switch (file.kind) {
      case "symlink":
        out.add("symlink", path);
        break;
      case "special":
        out.add("special_file", path);
        break;
      case "binary":
        if (isExecutableMagic(file.bytes)) out.add("executable", path);
        break;
      case "text": {
        const isRoot = file.path === SKILL_MD;
        if (isRoot) rootText = file.text;
        scanText(out, file.path, file.text, isRoot);
        break;
      }
    }
  }

  const tokens = opts.allowedTools ?? [];
  if (tokens.length > 0) {
    const known = new Set(opts.knownOcwTools);
    const line = rootText === undefined ? undefined : allowedToolsLine(rootText);
    let unknown = 0;
    let runtimeOnly = 0;
    for (const token of tokens) {
      const base = token.split("(")[0]?.trim() ?? "";
      if (base.toLowerCase().startsWith("ocw_")) {
        if (!known.has(base)) unknown++;
      } else {
        runtimeOnly++;
      }
    }
    if (unknown > 0) out.add("allowed_tools_unknown", SKILL_MD, line, unknown);
    if (runtimeOnly > 0) out.add("allowed_tools_runtime_only", SKILL_MD, line, runtimeOnly);
  }

  return out.sorted();
}
