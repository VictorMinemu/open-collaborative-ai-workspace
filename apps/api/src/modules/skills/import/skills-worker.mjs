// 07.27 (SKL-06; D-02, D-29, D-44, D-52): the reader of a skills import (an uploaded ZIP or a forge archive). It runs as
// its own Node process, never in the API process: `parse.ts` spawns `node` on this file with a bounded heap, the
// permission model (read access to this file and the shared ZIP core only; no child processes, no workers, no addons,
// no writes), no code generation from strings, an empty environment and a fresh temporary working directory, and
// watches its resident memory and the wall clock. Plain JavaScript on purpose: the API's `--import tsx` preload is never
// inherited. No import but the buffer built-in and the ZIP core, no file or network access, no dynamic code.
//
// It finds skills only by where a SKILL.md sits (the D-44 layouts, in their order) and never interprets frontmatter
// or a manifest JSON: reading names, descriptions and tools is the contracts pipeline's job in the API (plan 16), on
// this child's answer.
//
// argv: <limits JSON: the caps of parse.ts SKILL_ARCHIVE_CAPS, with inputBytes = this call's byte length>
// stdin: the archive bytes, never written anywhere.
// stdout carries exactly one JSON answer and nothing else (no IPC channel; the parent reads at most answerBytes):
//   { ok: true, skills: [{ folder, dirName, layout, problem, files: [{ path, kind, text | base64, bytes }] }] }
//   { ok: false, error: "no_skills" | "zip_bomb" | "encrypted" | "unsafe_archive" | "too_many_skills" | "failed" }
// The ZIP's directory is checked by the core before anything is inflated; only the files of skills without a problem
// are inflated, each under its declared size and checked against its crc32. Entry names are only compared, never
// joined into a path. The parent enforces heap, memory, time and answer size on its own, so a bug here removes no
// bound. No message or archive content ever leaves this process except the answer: the console is silenced and the
// parent drops stderr.
import { Buffer } from "node:buffer";
import {
  checkNeededSizes,
  inflateEntry,
  readZipEntries,
  ZipRefused,
} from "../../assistant-import/zip-core.mjs";

for (const method of ["log", "info", "warn", "error", "debug", "trace", "dir"])
  console[method] = () => undefined;

const limits = JSON.parse(process.argv[2] ?? "{}");

process.stdout.on("error", () => process.exit(0));

function answer(message) {
  let json = JSON.stringify(message);
  if (Buffer.byteLength(json) > limits.answerBytes) json = JSON.stringify({ ok: false, error: "failed" });
  process.stdout.write(json, () => process.exit(0));
}

/** The archive from stdin into one buffer allocated once at this call's size; more than announced is `failed`. */
async function input() {
  const data = Buffer.alloc(limits.inputBytes);
  let total = 0;
  for await (const chunk of process.stdin) {
    if (total + chunk.length > data.length) throw new ZipRefused("failed");
    chunk.copy(data, total);
    total += chunk.length;
  }
  return data.subarray(0, total);
}

const SKILL_FILE = "SKILL.md";
/** Top folders that are themselves a D-44 layout: an archive holding only one of them is not a forge wrapper. */
const LAYOUT_TOPS = new Set(["skills", ".agents", ".claude"]);

/** UTF-8 byte order, the order of every list this child answers (D-51 sorts the same way). */
function byPath(a, b) {
  return Buffer.compare(Buffer.from(a), Buffer.from(b));
}

/**
 * The archive's files as `{ path, entry }`, `__MACOSX/` and directory entries left out. When every entry sits in one
 * top folder that is not itself a layout folder (a forge archive's `<repo>-<ref>/`, or a skill folder zipped by hand),
 * that folder is stripped and returned as `rootName`.
 */
function filesOf(entries) {
  const kept = entries.filter((e) => !e.name.startsWith("__MACOSX/"));
  const tops = new Set(kept.map((e) => e.name.split("/")[0]));
  const [top] = tops;
  const wrapped = tops.size === 1 && !LAYOUT_TOPS.has(top) && kept.every((e) => e.name.includes("/"));
  const strip = wrapped ? `${top}/` : "";
  const files = [];
  for (const entry of kept) {
    const path = entry.name.slice(strip.length);
    if (path !== "" && !path.endsWith("/")) files.push({ path, entry });
  }
  return { files, rootName: wrapped ? top : null };
}

/** The layout of a folder holding a SKILL.md, by the D-44 rules, with its rank in the D-44 order; null if none. */
function layoutOf(folder) {
  const segments = folder.split("/");
  // skills/**/<name>/: one to three folder levels below skills/ (dot folders such as .curated included).
  if (segments[0] === "skills" && segments.length >= 2 && segments.length <= 4)
    return { layout: "skills", rank: 1 };
  if (segments.length === 3 && segments[1] === "skills") {
    if (segments[0] === ".agents") return { layout: "agents", rank: 2 };
    if (segments[0] === ".claude") return { layout: "claude", rank: 3 };
  }
  if (segments.length === 1) return { layout: "folder", rank: 4 };
  return null;
}

/** Whether one folder is the other or holds it. */
function overlaps(a, b) {
  return a === b || b.startsWith(`${a}/`) || a.startsWith(`${b}/`);
}

/**
 * The skill folders, in the D-44 order: a root SKILL.md makes the whole archive one skill; else every folder holding a
 * SKILL.md in a layout, by layout rank, then depth, then path. A folder inside (or around) one already found is never
 * a new skill, so a SKILL.md nested in a found skill is one of its files.
 */
function discover(paths, rootName) {
  if (paths.includes(SKILL_FILE)) return [{ folder: "", dirName: rootName, layout: "root" }];
  const candidates = [];
  for (const path of paths) {
    if (!path.endsWith(`/${SKILL_FILE}`)) continue;
    const folder = path.slice(0, -(SKILL_FILE.length + 1));
    const found = layoutOf(folder);
    if (found) candidates.push({ folder, depth: folder.split("/").length, ...found });
  }
  candidates.sort((a, b) => a.rank - b.rank || a.depth - b.depth || byPath(a.folder, b.folder));
  const skills = [];
  for (const c of candidates) {
    if (skills.some((s) => overlaps(s.folder, c.folder))) continue;
    skills.push({
      folder: c.folder,
      dirName: c.folder.slice(c.folder.lastIndexOf("/") + 1),
      layout: c.layout,
    });
  }
  return skills;
}

/** A skill's own files, paths relative to its folder, sorted. */
function membersOf(skill, files) {
  const prefix = skill.folder === "" ? "" : `${skill.folder}/`;
  return files
    .filter((f) => f.path.startsWith(prefix))
    .map((f) => ({ path: f.path.slice(prefix.length), entry: f.entry }))
    .sort((a, b) => byPath(a.path, b.path));
}

/** The skill's problem from its directory alone (D-02): too many files, too deep, one file or the sum too large. */
function problemOf(members) {
  if (members.length > limits.filesPerSkill) return "files";
  if (members.some((m) => m.path.split("/").length - 1 > limits.depth)) return "depth";
  if (members.some((m) => m.entry.size > limits.binaryBytes)) return "entry";
  let total = 0;
  for (const m of members) total += m.entry.size;
  if (total > limits.skillBytes) return "bytes";
  return null;
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Text when the bytes are valid UTF-8 without a NUL (kept exactly, BOM and line ends included), else base64. */
function fileOf(path, bytes) {
  try {
    const text = utf8.decode(bytes);
    if (!text.includes("\u0000")) return { path, kind: "text", text, bytes: bytes.length };
  } catch {
    // invalid UTF-8: a binary file
  }
  return { path, kind: "binary", base64: bytes.toString("base64"), bytes: bytes.length };
}

function read(data) {
  const { files, rootName } = filesOf(readZipEntries(data, limits));
  const found = discover(
    files.map((f) => f.path),
    rootName,
  );
  if (found.length === 0) throw new ZipRefused("no_skills");
  if (found.length > limits.skills) throw new ZipRefused("too_many_skills");

  const skills = found.map((skill) => {
    const members = membersOf(skill, files);
    return { ...skill, members, problem: problemOf(members) };
  });
  // Only the files of skills without a problem are inflated, after their declared sizes pass as a whole.
  checkNeededSizes(
    skills.flatMap((s) => (s.problem === null ? s.members.map((m) => m.entry) : [])),
    limits,
  );
  return skills.map(({ folder, dirName, layout, members, problem }) => {
    if (problem !== null) return { folder, dirName, layout, problem, files: [] };
    const out = [];
    for (const m of members) {
      const file = fileOf(m.path, inflateEntry(data, m.entry));
      // A text file over its cap is only known once inflated (a binary's cap is checked by its declared size).
      if (file.kind === "text" && file.bytes > limits.textBytes) {
        return { folder, dirName, layout, problem: "entry", files: [] };
      }
      out.push(file);
    }
    return { folder, dirName, layout, problem: null, files: out };
  });
}

/** The child's code for a refusal: an inflation past the declared size and too many entries both mean a bomb. */
function codeOf(err) {
  if (!(err instanceof ZipRefused)) return "failed";
  if (err.detail === "overrun" || err.code === "too_many_entries") return "zip_bomb";
  return err.code;
}

try {
  answer({ ok: true, skills: read(await input()) });
} catch (err) {
  answer({ ok: false, error: codeOf(err) });
}
