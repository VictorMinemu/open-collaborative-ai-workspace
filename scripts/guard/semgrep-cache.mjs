// Fail-closed per-file Semgrep cache for `scripts/guard/run.mjs`.
// Keyed by Semgrep version, `.semgrep/rules.yml`, `.semgrepignore`, file path and file content SHA-256.
// Any unreadable state, symlink, non-prefix ignore pattern or git failure falls back to a full scan.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

const CACHE_VERSION = 1;
const MAX_INCREMENTAL_FILES = 400;
const MAX_ARG_BYTES = 200_000;

export const semgrepCachePath = (root) => join(root, ".cache", "ocw-guard", "semgrep-v1.json");

const sha256Bytes = (buf) => createHash("sha256").update(buf).digest("hex");

/** Single header digest covering Semgrep version, rule definitions and `.semgrepignore`. */
export function computeSemgrepHeaderHash({ version, rulesPath, root }) {
  const hash = createHash("sha256");
  hash.update(`v${CACHE_VERSION}\0${version}\0`);
  hash.update(readFileSync(rulesPath));
  hash.update("\0");
  const ignorePath = join(root, ".semgrepignore");
  if (existsSync(ignorePath)) hash.update(readFileSync(ignorePath));
  else hash.update("<no-semgrepignore>");
  return hash.digest("hex");
}

/**
 * Parses `.semgrepignore` when every entry is a plain path/directory prefix.
 * Returns null (fail closed) on globs or negations so Semgrep handles directory walking itself.
 */
export function parseSimpleIgnorePrefixes(root) {
  const ignorePath = join(root, ".semgrepignore");
  if (!existsSync(ignorePath)) return [];
  const prefixes = [];
  for (const raw of readFileSync(ignorePath, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    if (/[*?[\]!]/.test(line)) return null;
    prefixes.push(line.replace(/^\.\//, "").replace(/^\/+/, ""));
  }
  return prefixes;
}

const isIgnored = (rel, prefixes) =>
  prefixes.some((p) => (p.endsWith("/") ? rel.startsWith(p) : rel === p || rel.startsWith(`${p}/`)));

/**
 * Enumerates tracked + untracked non-gitignored regular files under `targets` and hashes each one.
 * Returns null (fail closed) if git fails or any candidate is a symlink.
 */
export function enumerateCandidateFiles(root, targets, ignorePrefixes) {
  if (!ignorePrefixes) return null;
  const listed = spawnSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", ...targets],
    { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  if (listed.status !== 0) return null;

  const files = new Map();
  for (const raw of listed.stdout.split("\0")) {
    if (!raw) continue;
    const rel = raw.replaceAll("\\", "/");
    if (isIgnored(rel, ignorePrefixes)) continue;
    const abs = join(root, rel);
    let stat;
    try {
      stat = lstatSync(abs);
    } catch {
      // Tracked file deleted in working tree.
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) return null;
    files.set(rel, sha256Bytes(readFileSync(abs)));
  }
  return files;
}

export function loadSemgrepCache(root, headerHash) {
  const file = semgrepCachePath(root);
  if (!existsSync(file)) return new Map();
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (parsed?.version !== CACHE_VERSION || parsed?.headerHash !== headerHash) return new Map();
    if (!parsed.passed || typeof parsed.passed !== "object") return new Map();
    return new Map(Object.entries(parsed.passed));
  } catch {
    return new Map();
  }
}

export function saveSemgrepCache(root, headerHash, passedMap) {
  const file = semgrepCachePath(root);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  const payload = JSON.stringify({
    version: CACHE_VERSION,
    headerHash,
    passed: Object.fromEntries(passedMap),
  });
  try {
    writeFileSync(tmp, payload);
    renameSync(tmp, file);
  } catch {
    try {
      unlinkSync(tmp);
    } catch {}
  }
}

/**
 * Decides what Semgrep must scan given the current working tree and cache.
 * Returns `{ mode: "skip" | "files" | "full", dirty, reusedCount, files, headerHash }`.
 */
export function planSemgrepScan({ root, targets, version, rulesPath, noCache }) {
  let headerHash;
  try {
    headerHash = computeSemgrepHeaderHash({ version, rulesPath, root });
  } catch {
    return { mode: "full", dirty: [], reusedCount: 0, files: null, headerHash: null };
  }
  const ignorePrefixes = parseSimpleIgnorePrefixes(root);
  const files = enumerateCandidateFiles(root, targets, ignorePrefixes);
  if (!files) return { mode: "full", dirty: [], reusedCount: 0, files: null, headerHash };
  // `--no-cache` never reuses prior passes, while still computing hashes so a clean pass refreshes the cache.
  if (noCache) return { mode: "full", dirty: [], reusedCount: 0, files, headerHash };

  const cached = loadSemgrepCache(root, headerHash);
  const dirty = [];
  let reusedCount = 0;
  for (const [rel, hash] of files) {
    if (cached.get(rel) === hash) reusedCount += 1;
    else dirty.push(rel);
  }

  if (dirty.length === 0) {
    return { mode: "skip", dirty: [], reusedCount, files, headerHash };
  }
  const argBytes = dirty.reduce((sum, p) => sum + p.length + 1, 0);
  if (dirty.length <= MAX_INCREMENTAL_FILES && argBytes <= MAX_ARG_BYTES) {
    return { mode: "files", dirty, reusedCount, files, headerHash };
  }
  return { mode: "full", dirty, reusedCount, files, headerHash };
}
