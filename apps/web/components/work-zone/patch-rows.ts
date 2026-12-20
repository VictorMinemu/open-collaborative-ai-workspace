import { DiffFile } from "@ocw/contracts";

export interface CodeLine {
  kind: "add" | "del" | "ctx";
  text: string;
  oldNo?: number;
  newNo?: number;
  noNewline?: true;
}
export type DiffLine = CodeLine | { kind: "hunk"; text: string };
export interface ParsedFile {
  path: string;
  kind: "text" | "binary" | "metadata";
  lines: DiffLine[];
}

interface Hunk {
  oldNo: number;
  newNo: number;
  oldEnd: number;
  newEnd: number;
}

function range(raw: string, previous: Hunk | null) {
  const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?$/u.exec(raw);
  if (!match) return null;
  const oldNo = Number(match[1]);
  const newNo = Number(match[3]);
  const removed = Number(match[2] ?? 1);
  const added = Number(match[4] ?? 1);
  const oldEnd = oldNo + removed;
  const newEnd = newNo + added;
  if (
    !Number.isSafeInteger(oldEnd) ||
    !Number.isSafeInteger(newEnd) ||
    (!removed && !added) ||
    (removed && !oldNo) ||
    (added && !newNo) ||
    (previous && (oldNo < previous.oldEnd || newNo < previous.newEnd))
  )
    return null;
  return { oldNo, newNo, oldEnd, newEnd };
}

function complete(hunk: Hunk) {
  return hunk.oldNo === hunk.oldEnd && hunk.newNo === hunk.newEnd;
}

/** The hunk owns its body. Prefixes such as --- and +++ are code once a range starts. */
function readLines(body: string[]) {
  const lines: DiffLine[] = [];
  let hunk: Hunk | null = null;
  for (const raw of body) {
    if (raw.startsWith("@@")) {
      if (hunk && !complete(hunk)) return null;
      hunk = range(raw, hunk);
      if (!hunk) return null;
      lines.push({ kind: "hunk", text: raw });
      continue;
    }
    if (!hunk) return null;
    if (raw === "\\ No newline at end of file") {
      const last = lines.at(-1);
      if (!last || last.kind === "hunk" || last.noNewline) return null;
      last.noNewline = true;
      continue;
    }
    const text = raw.slice(1);
    switch (raw[0]) {
      case "-":
        lines.push({ kind: "del", text, oldNo: hunk.oldNo++ });
        break;
      case "+":
        lines.push({ kind: "add", text, newNo: hunk.newNo++ });
        break;
      case " ":
        lines.push({ kind: "ctx", text, oldNo: hunk.oldNo++, newNo: hunk.newNo++ });
        break;
      default:
        return null;
    }
    if (hunk.oldNo > hunk.oldEnd || hunk.newNo > hunk.newEnd) return null;
  }
  return hunk && complete(hunk) ? lines : null;
}

/** File metadata is the authority, including both sides of a rename. */
export function permittedFiles(files: readonly DiffFile[]) {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const { path } of files) {
    if (seen.has(path)) duplicates.add(path);
    seen.add(path);
  }
  return files.filter(
    (file) =>
      !duplicates.has(file.path) &&
      DiffFile.safeParse(file).success &&
      (file.status === "renamed" || file.status === "copied") === (file.oldPath !== undefined),
  );
}

// Git's quoted non-ASCII filenames are UTF-8 octal bytes. Never interpret
// an escaped ASCII separator, replacement character or invalid byte sequence.
function unquote(raw: string) {
  let path = raw;
  if (raw.startsWith('"')) {
    if (raw.length < 2 || !raw.endsWith('"')) return null;
    try {
      path = raw.slice(1, -1).replace(/(?:\\[23][0-7]{2})+/gu, (run) => {
        const bytes = new Uint8Array(run.length / 4);
        for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(run.slice(i * 4 + 1, i * 4 + 4), 8);
        return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      });
    } catch {
      return null;
    }
  }
  return /[\\"]/u.test(path) ? null : path;
}

function matchFile(header: string, allowed: ReadonlyMap<string, DiffFile>) {
  const separator = / "?b\//u;
  const boundary = header.search(separator);
  if (boundary < 0 || separator.test(header.slice(boundary + 1))) return null;
  const right = unquote(header.slice(boundary + 1));
  if (!right?.startsWith("b/")) return null;
  const file = allowed.get(right.slice(2));
  return file && unquote(header.slice(0, boundary)) === `a/${file.oldPath ?? file.path}` ? file : null;
}

function parseSection(file: DiffFile, body: string[]): ParsedFile | null {
  const old = file.oldPath ?? file.path;
  const before = file.status === "added" || file.status === "untracked" ? "/dev/null" : `a/${old}`;
  const after = file.status === "deleted" ? "/dev/null" : `b/${file.path}`;
  let source = false;
  let destination = false;
  let from = false;
  let to = false;
  let mode = false;
  let binary = false;
  let start = 0;
  for (; start < body.length; start++) {
    const raw = body[start]!;
    if (raw.startsWith("@@")) break;
    if (binary) return null;
    if (raw.startsWith("--- ") || raw.startsWith("+++ ")) {
      const name = unquote(raw.slice(4).replace(/\t$/u, ""));
      if (raw.startsWith("--- ")) {
        if (source || name !== before) return null;
        source = true;
      } else {
        if (!source || destination || name !== after) return null;
        destination = true;
      }
      continue;
    }
    const moved = /^(rename|copy) (from|to) (.+)$/u.exec(raw);
    if (moved) {
      if (file.status !== (moved[1] === "rename" ? "renamed" : "copied")) return null;
      const name = unquote(moved[3]!);
      if (moved[2] === "from") {
        if (from || name !== old) return null;
        from = true;
      } else {
        if (!from || to || name !== file.path) return null;
        to = true;
      }
      continue;
    }
    if (raw.startsWith("Binary files ") && raw.endsWith(" differ")) {
      const pair = raw.slice(13, -7).split(" and ");
      if (pair.length !== 2 || source || unquote(pair[0]!) !== before || unquote(pair[1]!) !== after)
        return null;
      binary = true;
      continue;
    }
    if (/^(?:new file|deleted file|old|new) mode [0-7]{6}$/u.test(raw)) {
      if (raw.startsWith("new file ") && before !== "/dev/null") return null;
      if (raw.startsWith("deleted file ") && after !== "/dev/null") return null;
      mode = true;
      continue;
    }
    if (!/^(?:index [0-9a-f]+\.\.[0-9a-f]+(?: [0-7]{6})?|(?:dis)?similarity index \d{1,3}%)$/u.test(raw))
      return null;
  }
  if (source !== destination || from !== to) return null;
  if (start === body.length) {
    if (source || file.additions || file.deletions || !(binary || mode || to)) return null;
    return { path: file.path, kind: binary ? "binary" : "metadata", lines: [] };
  }
  if (binary) return null;
  const lines = readLines(body.slice(start));
  if (!lines) return null;
  let additions = 0;
  let deletions = 0;
  for (const line of lines) {
    if (line.kind === "del") deletions++;
    if (line.kind === "add") additions++;
  }
  if (additions !== file.additions || deletions !== file.deletions) return null;
  return { path: file.path, kind: "text", lines };
}

/** Headers select a permitted file. They never supply names for a link or heading.
 * An incomplete final section cannot invalidate a previous complete one. */
export function parsePatch(patch: string, files: readonly DiffFile[]): ParsedFile[] {
  const allowed = new Map(permittedFiles(files).map((file) => [file.path, file]));
  const sections = new Map<string, ParsedFile | null>();
  let current: DiffFile | null = null;
  let body: string[] = [];
  function finish() {
    if (!current) return;
    sections.set(current.path, sections.has(current.path) ? null : parseSection(current, body));
  }
  // LF alone separates records. A Unicode line separator inside source text is data.
  const lines = patch.split("\n");
  if (lines.at(-1) === "") lines.pop();
  for (const raw of lines) {
    if (raw.startsWith("diff --git ")) {
      finish();
      current = matchFile(raw.slice(11), allowed);
      body = [];
    } else if (current) body.push(raw);
  }
  finish();
  return Array.from(sections.values()).filter((file) => file !== null);
}

export interface SplitRow {
  heading?: string;
  left?: CodeLine;
  right?: CodeLine;
}

/** Only a contiguous deletion run and its immediately following additions pair. */
export function splitRows(lines: readonly DiffLine[]) {
  const rows: SplitRow[] = [];
  let pending = 0;
  let previous: DiffLine["kind"] | null = null;
  for (const line of lines) {
    if (line.kind === "del") {
      if (previous !== "del") pending = 0;
      rows.push({ left: line });
      pending++;
    } else if (line.kind === "add" && pending) {
      rows[rows.length - pending]!.right = line;
      pending--;
    } else {
      pending = 0;
      if (line.kind === "hunk") rows.push({ heading: line.text });
      else if (line.kind === "ctx") rows.push({ left: line, right: line });
      else rows.push({ right: line });
    }
    previous = line.kind;
  }
  return rows;
}
