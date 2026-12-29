// Fail-closed per-test-file result cache for `scripts/verify.mjs`.
//
// Each test file's key covers:
//   1. Global toolchain, Vitest config, lockfile, root TS/workspace/package dependency fields,
//      isolation/project-split scripts, and keyed HMACs of test-affecting env vars (never raw values).
//   2. Every file in the test's transitive static import/export/mock/TS-URL-ref graph.
//   3. Workspace dependency/export config (`package.json` relevant fields, `tsconfig.json`) and
//      runtime assets (fixtures, JSON, SQL, `apps/local-runtime/{bin,scripts,native}`, etc.).
//   4. All DB migrations/SQL/scripts/upgrade dumps (`packages/db/{drizzle,sql,scripts,test/upgrade}`),
//      `infra/`, and shared integration setup/helpers for integration/DB tests.
//
// Fail-closed rule: any dynamic `import(expr)`, unresolved relative/workspace import, symlink, repo
// directory walk or cross-workspace/source filesystem read outside hashed assets marks that test
// uncacheable so it always runs. Only a clean pass with >= 1 assertion and 0 failures is ever stored.
//
// Integration tests of `apps/api` also get a `base`: the same inputs without the import graph, for passes that rest on the
// code a test really used (`used-code-store.mjs`).
//
// One cache serves every worktree (`shared-cache.mjs`): each test file keeps the keys of its last passing versions, so
// branches never evict each other. Nothing is stored or reused while node_modules does not match the lockfile.
import { createHash, createHmac, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { sharedCacheDir } from "./shared-cache.mjs";
import { fileNeedsIsolation } from "./vitest/isolated-files.mjs";

/** The file format. */
const CACHE_VERSION = 4;
/** What a key covers; raising it discards every stored pass. */
const KEY_VERSION = 3;
/** Passing versions kept per test file, across all branches and worktrees. */
const MAX_KEYS_PER_FILE = 16;
const SKIP_DIRS = new Set(["node_modules", "dist", "build", "out", ".turbo", ".cache", "coverage", ".git"]);
const ASSET_EXTS = new Set([
  ".sql",
  ".json",
  ".jsonl",
  ".md",
  ".html",
  ".css",
  ".sh",
  ".py",
  ".yaml",
  ".yml",
  ".txt",
  ".snap",
  ".mjs",
  ".cjs",
  ".wasm",
  ".png",
  ".jpg",
  ".jpeg",
  ".svg",
  ".pdf",
  ".zip",
  ".ttf",
  ".bcmap",
  ".pfb",
]);
const RESOLVE_EXTS = ["", ".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs", ".json"];
const INDEX_FILES = ["index.ts", "index.tsx", "index.mts", "index.js", "index.mjs"];
const PKG_TEST_FIELDS = [
  "name",
  "type",
  "engines",
  "main",
  "exports",
  "imports",
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
  "overrides",
  "pnpm",
];

export const verifyCacheDir = (root) => sharedCacheDir(root, "ocw-verify");
export const verifyCachePath = (root) => join(verifyCacheDir(root), `results-v${CACHE_VERSION}.json`);

const toPosix = (p) => p.replaceAll("\\", "/");
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const hmacSha256 = (key, data) => createHmac("sha256", key).update(data).digest("hex");

function removeLegacyCacheFiles(root) {
  const dir = verifyCacheDir(root);
  if (!existsSync(dir)) return;
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    // Only older formats: a newer one belongs to a worktree that is ahead of this one.
    if (Number(/^results-v(\d+)\.json$/.exec(name)?.[1] ?? CACHE_VERSION) < CACHE_VERSION) {
      try {
        unlinkSync(join(dir, name));
      } catch {}
    }
  }
}

function walkFiles(root, relDir, filterFn, out = []) {
  const absDir = join(root, relDir);
  if (!existsSync(absDir)) return out;
  let entries;
  try {
    entries = readdirSync(absDir, { withFileTypes: true });
  } catch {
    return out;
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name) || entry.name.startsWith(".next")) continue;
    const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      // Playwright rewrites these output trees on every run, even when no inputs changed.
      if (rel === "e2e/playwright-report" || rel === "e2e/test-results") continue;
      walkFiles(root, rel, filterFn, out);
    } else if (entry.isFile() && (!filterFn || filterFn(rel))) {
      out.push(rel);
    }
  }
  return out;
}

/** Matches the test file discovery patterns in `vitest.config.ts`. */
export function discoverTestFiles(root) {
  const files = [];
  const seen = new Set();
  const add = (rel, baseProject) => {
    if (seen.has(rel)) return;
    seen.add(rel);
    // Integration always runs in one `isolate: true` project; unit and web split clean vs isolated.
    const isolated =
      baseProject !== "integration" && fileNeedsIsolation(readFileSync(join(root, rel), "utf8"));
    const project = isolated ? `${baseProject}-isolated` : baseProject;
    files.push({ file: rel, project, baseProject });
  };

  for (const top of ["packages", "apps"]) {
    const absTop = join(root, top);
    if (!existsSync(absTop)) continue;
    for (const entry of readdirSync(absTop, { withFileTypes: true })) {
      if (!entry.isDirectory() || SKIP_DIRS.has(entry.name)) continue;
      if (top === "apps" && entry.name === "web") {
        for (const rel of walkFiles(root, "apps/web", (r) => /\.test\.tsx?$/.test(r))) {
          add(rel, "web");
        }
        continue;
      }
      const srcDir = `${top}/${entry.name}/src`;
      for (const rel of walkFiles(root, srcDir, (r) => r.endsWith(".test.ts"))) {
        add(rel, rel.endsWith(".int.test.ts") ? "integration" : "unit");
      }
    }
  }
  for (const rel of walkFiles(root, "e2e/support", (r) => r.endsWith(".test.ts"))) {
    add(rel, "unit");
  }
  files.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  return files;
}

// Single-pass comment stripper that preserves strings and template literals.
const TOKEN_RE =
  /("(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`)|\/\/[^\n]*|\/\*[\s\S]*?\*\//g;
const stripComments = (source) => source.replace(TOKEN_RE, (_m, str) => (str !== undefined ? str : " "));
const stripCommentsAndStrings = (source) =>
  source.replace(TOKEN_RE, (_m, str) => (str !== undefined ? '""' : " "));

// Bounded static import/export matchers (never backtrack across unrelated statements).
const IMPORT_FROM_RE =
  /(?:^|[;\n])\s*(?:import|export)\s+(?:type\s+)?(?:[^;"'`]{0,400}?\s+from\s+)?["']([^"'\n]+)["']/gm;
const CALL_IMPORT_RE =
  /\b(?:import|require|vi\.(?:mock|doMock|importActual|importMock))\s*\(\s*["']([^"'\n]+)["']/g;
const NEW_URL_IMPORT_RE =
  /(?<![.$\w])import\s*\(\s*new\s+URL\(\s*["']([^"'\n]+)["']\s*,\s*import\.meta\.url\s*\)(?:\.href)?\s*\)/g;
const NEW_URL_TS_FILE_RE =
  /\bnew\s+URL\(\s*["'](\.\.?\/[^"'\n]+\.(?:ts|tsx|mts|cts))["']\s*,\s*import\.meta\.url\s*\)/g;
const NEW_URL_SAFE_ASSET_RE =
  /\bnew\s+URL\(\s*["'](\.\.?\/(?:sql|drizzle|maintenance\/fake-cli|accounts\/fake-codex|scripts\/upgrade-baseline)[^"'\n]*\.(?:sql|json|mjs))["']\s*,\s*import\.meta\.url\s*\)/g;
const DIRNAME_SAME_DIR_TS_RE =
  /\bjoin\(\s*import\.meta\.dirname\s*,\s*["']([^"'/\n]+\.(?:ts|tsx|mts|cts))["']\s*\)/g;

// Concrete repo-anchored expressions whose targets are already tracked by the static graph,
// workspace assets (`__fixtures__`, `apps/local-runtime/bin`), or `dbAssetsHash`.
// Never strip `scripts/build-bundle.mjs` or arbitrary script invocations (fail closed).
const SAFE_ANCHOR_PATTERNS = [
  NEW_URL_TS_FILE_RE,
  NEW_URL_SAFE_ASSET_RE,
  DIRNAME_SAME_DIR_TS_RE,
  /\bimport\.meta\.resolve\(\s*["'][^"'\n./][^"'\n]*["']\s*\)/g,
  /\bjoin\(\s*dirname\(\s*fileURLToPath\(\s*import\.meta\.url\s*\)\s*\)\s*,\s*["'`][^"'`\n]*packages\/db\/(?:drizzle|sql|test\/upgrade|scripts)[^"'`\n]*["'`]\s*,?\s*\)/g,
  /\bjoin\(\s*import\.meta\.dirname\s*,\s*["'`][^"'`\n]*packages\/db\/(?:drizzle|sql|test\/upgrade|scripts)[^"'`\n]*["'`]\s*,?\s*\)/g,
  /\bjoin\(\s*(?:import\.meta\.dirname|fileURLToPath\(\s*new\s+URL\(\s*["']\.["']\s*,\s*import\.meta\.url\s*\)\s*\))\s*,[\s\S]{0,160}["']__fixtures__["'][\s\S]{0,160}\)/g,
  /\bjoin\(\s*import\.meta\.dirname\s*,\s*(?:["']\.\.["']\s*,\s*["']bin["']\s*,\s*["']ocw-runtime["']|["']\.\.\/bin\/ocw-runtime["'])\s*\)/g,
];

function hasUnsafeRepoAnchor(clean) {
  let scrubbed = clean;
  for (const re of SAFE_ANCHOR_PATTERNS) {
    scrubbed = scrubbed.replace(re, '""');
  }
  if (/\b(?:import\.meta\.url|import\.meta\.dirname|__dirname)\b/.test(scrubbed)) {
    return true;
  }
  // Treat `process.cwd()` as a repo-read anchor only when passed into path/fs APIs (not assertions/strings).
  return /\b(?:join|resolve|readdirSync|readdir|readFileSync|readFile|createReadStream)\s*\([^)\n]{0,120}\bprocess\.cwd\s*\(\s*\)/.test(
    scrubbed,
  );
}

/** Extracts static module specifiers and fail-closed flags from one JS/TS source file. */
export function analyzeSource(source, { checkFsReads = true } = {}) {
  const clean = stripComments(source);
  const specifiers = new Set();
  const optionalFileRefs = new Set();

  for (const m of clean.matchAll(IMPORT_FROM_RE)) specifiers.add(m[1]);
  for (const m of clean.matchAll(CALL_IMPORT_RE)) specifiers.add(m[1]);
  for (const m of clean.matchAll(NEW_URL_IMPORT_RE)) specifiers.add(m[1]);
  if (checkFsReads) {
    for (const m of clean.matchAll(NEW_URL_TS_FILE_RE)) optionalFileRefs.add(m[1]);
    for (const m of clean.matchAll(DIRNAME_SAME_DIR_TS_RE)) optionalFileRefs.add(`./${m[1]}`);
  }

  const noStaticNewUrl = clean.replace(NEW_URL_IMPORT_RE, 'import("")');
  const noStrings = stripCommentsAndStrings(noStaticNewUrl);
  let hasDynamicImport = false;
  for (const m of noStrings.matchAll(/(?<![.$\w])import\s*\(\s*([^)\s])/g)) {
    if (m[1] !== '"') {
      hasDynamicImport = true;
      break;
    }
  }

  if (!checkFsReads) {
    return {
      specifiers: [...specifiers],
      optionalFileRefs: [],
      hasDynamicImport,
      walksRepoDirs: false,
      readsCrossWorkspaceOrSource: false,
    };
  }

  const importsFs =
    specifiers.has("node:fs") ||
    specifiers.has("fs") ||
    specifiers.has("node:fs/promises") ||
    specifiers.has("fs/promises");
  const unsafeAnchor = hasUnsafeRepoAnchor(clean);
  const readsFs =
    importsFs &&
    unsafeAnchor &&
    /\b(?:readFileSync|readFile|readdirSync|readdir|createReadStream)\b/.test(clean);
  const walksRepoDirs = importsFs && unsafeAnchor && /\b(?:readdirSync|readdir)\b/.test(clean);
  const readsOnlyDbAssets =
    readsFs &&
    /(?:MIGRATIONS_DIR|packages\/db\/drizzle|packages\/db\/sql|packages\/db\/test\/upgrade|\.\.\/drizzle|\.\.\/sql\/|\.\.\/scripts\/upgrade-baseline\.mjs)/.test(
      clean,
    ) &&
    !/(?:docs\/|\.planning|compose\.yaml|\.github\/|\.semgrep|(?<!\.\.)\/scripts\/|\.tsx?["'`]|Dockerfile)/.test(
      clean,
    );
  const readsCrossWorkspaceOrSource =
    readsFs &&
    !readsOnlyDbAssets &&
    /(?:docs\/|\.planning|compose\.yaml|\.github\/|\.semgrep|scripts\/|\.tsx?["'`]|native\/|Dockerfile)/.test(
      clean,
    );

  return {
    specifiers: [...specifiers],
    optionalFileRefs: [...optionalFileRefs],
    hasDynamicImport,
    walksRepoDirs: walksRepoDirs && !readsOnlyDbAssets,
    readsCrossWorkspaceOrSource,
  };
}

function loadWorkspacePackages(root) {
  const map = new Map();
  for (const top of ["packages", "apps"]) {
    const absTop = join(root, top);
    if (!existsSync(absTop)) continue;
    for (const entry of readdirSync(absTop, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const pkgFile = join(absTop, entry.name, "package.json");
      if (!existsSync(pkgFile)) continue;
      try {
        const pkg = JSON.parse(readFileSync(pkgFile, "utf8"));
        if (pkg.name) {
          map.set(pkg.name, {
            dir: `${top}/${entry.name}`,
            exports: pkg.exports ?? null,
            main: pkg.main ?? null,
          });
        }
      } catch {}
    }
  }
  return map;
}

function resolveFileCandidate(root, absBase) {
  const tryOne = (candidate) => {
    try {
      const st = lstatSync(candidate);
      if (st.isSymbolicLink()) return { symlink: true };
      if (st.isFile()) return { file: toPosix(relative(root, candidate)) };
    } catch {}
    return null;
  };

  const ext = extname(absBase);
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs" || ext === ".jsx") {
    const stem = absBase.slice(0, -ext.length);
    const tsAlts =
      ext === ".mjs"
        ? [".mts", ".mjs"]
        : ext === ".cjs"
          ? [".cts", ".cjs"]
          : ext === ".jsx"
            ? [".tsx", ".jsx"]
            : [".ts", ".tsx", ".js"];
    for (const alt of tsAlts) {
      const hit = tryOne(stem + alt);
      if (hit) return hit;
    }
  }

  for (const suffix of RESOLVE_EXTS) {
    const hit = tryOne(absBase + suffix);
    if (hit) return hit;
  }
  for (const idx of INDEX_FILES) {
    const hit = tryOne(join(absBase, idx));
    if (hit) return hit;
  }
  return null;
}

function resolveExportTarget(target) {
  if (typeof target === "string") return target;
  if (target && typeof target === "object") {
    return target.import ?? target.node ?? target.default ?? target.types ?? null;
  }
  return null;
}

function workspaceKeyOf(relPath) {
  const parts = relPath.split("/");
  if ((parts[0] === "apps" || parts[0] === "packages") && parts.length >= 2) {
    return `${parts[0]}/${parts[1]}`;
  }
  if (parts[0] === "e2e" && parts[1] === "support") return "e2e/support";
  return parts[0] ?? "";
}

function hashFile(root, rel, fileHashes) {
  const abs = join(root, rel);
  if (!existsSync(abs)) return "<absent>";
  let fh = fileHashes.get(rel);
  if (!fh) {
    fh = sha256(readFileSync(abs));
    fileHashes.set(rel, fh);
  }
  return fh;
}

/** Hashes only test-affecting fields of a `package.json` (fails closed to raw bytes on parse error). */
function hashPackageJson(root, rel, fileHashes) {
  const abs = join(root, rel);
  if (!existsSync(abs)) return "<absent>";
  const raw = readFileSync(abs, "utf8");
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      return hashFile(root, rel, fileHashes);
    const picked = {};
    for (const field of PKG_TEST_FIELDS) {
      if (Object.hasOwn(parsed, field)) picked[field] = parsed[field];
    }
    return sha256(JSON.stringify(picked));
  } catch {
    return hashFile(root, rel, fileHashes);
  }
}

function hashDirectoryTree(root, relDir, fileHashes, filterFn = null) {
  const files = walkFiles(root, relDir, filterFn);
  const h = createHash("sha256");
  for (const rel of files) {
    const fh = hashFile(root, rel, fileHashes);
    h.update(`${rel}\0${fh}\n`);
  }
  return h.digest("hex");
}

function computeGlobalState(root, fileHashes, envSalt) {
  const parts = {};
  parts.runtime = `${KEY_VERSION}:${process.version}:${process.platform}:${process.arch}`;
  parts["package.json"] = hashPackageJson(root, "package.json", fileHashes);

  // Only files that can affect how Vitest discovers, transforms or isolates every project.
  // Integration-only helpers live in `integrationRuntimeHash`; `verify.mjs` reporting does not invalidate passes.
  const globalFiles = [
    "vitest.config.ts",
    "pnpm-lock.yaml",
    "tsconfig.json",
    "pnpm-workspace.yaml",
    "scripts/vitest/isolated-files.mjs",
    "scripts/vitest/project-split.mjs",
  ];
  for (const rel of globalFiles) {
    parts[rel] = hashFile(root, rel, fileHashes);
  }

  // Never persist raw environment values (they may include secrets like OCW_ENCRYPTION_KEY).
  // Keyed HMAC with the per-cache random salt detects any change without exposing plaintext or guessable digests.
  const envKeys = Object.keys(process.env)
    .filter(
      (k) =>
        /^(?:OCW_|VITEST_|TZ$|LANG$|NODE_ENV$)/.test(k) &&
        k !== "OCW_VERIFY_NO_CACHE" &&
        k !== "OCW_VITEST_SPLIT" &&
        k !== "OCW_INTEGRATION_WORKERS",
    )
    .sort();
  for (const k of envKeys) {
    parts[`env:${k}`] = hmacSha256(envSalt, `${k}\0${process.env[k] ?? ""}`);
  }

  const h = createHash("sha256");
  for (const k of Object.keys(parts).sort()) {
    h.update(`${k}\0${parts[k]}\n`);
  }
  return { hash: h.digest("hex"), parts };
}

/**
 * Whether node_modules holds what pnpm-lock.yaml says (pnpm keeps the installed lockfile, without the leading document
 * about its own configuration). A pass on other versions must never be stored under this lockfile, nor shared.
 */
export function dependenciesInstalled(root) {
  if (!existsSync(join(root, "node_modules"))) return true;
  try {
    const installed = readFileSync(join(root, "node_modules/.pnpm/lock.yaml"), "utf8");
    return installed !== "" && readFileSync(join(root, "pnpm-lock.yaml"), "utf8").endsWith(installed);
  } catch {
    return false;
  }
}

/**
 * Computes fail-closed cache keys for every discovered test file under `root`.
 * Uses Tarjan SCC condensation so shared subgraphs (e.g. `apps/api/src/app.ts`) are hashed once.
 * Returns `{ globalHash, meta, tree, entries: Map<relPath, { project, key, base, uncacheableReason }> }`; `tree` reads the
 * files these keys were made of.
 */
export function computeTestFingerprints(
  root,
  testFiles = discoverTestFiles(root),
  envSalt = randomBytes(32).toString("base64url"),
) {
  const fileHashes = new Map();
  const parsedCache = new Map();
  const workspacePackages = loadWorkspacePackages(root);
  const globalState = computeGlobalState(root, fileHashes, envSalt);
  const globalHash = globalState.hash;

  const dbAssetsHash = createHash("sha256")
    .update(hashDirectoryTree(root, "packages/db/drizzle", fileHashes))
    .update(hashDirectoryTree(root, "packages/db/sql", fileHashes))
    .update(hashDirectoryTree(root, "packages/db/scripts", fileHashes))
    .update(hashDirectoryTree(root, "packages/db/test/upgrade", fileHashes))
    .digest("hex");
  const infraAssetsHash = hashDirectoryTree(root, "infra", fileHashes);
  const integrationRuntimeHash = createHash("sha256")
    .update(`packages/db/src/testing.ts\0${hashFile(root, "packages/db/src/testing.ts", fileHashes)}\n`)
    .update(`apps/api/src/testing-redis.ts\0${hashFile(root, "apps/api/src/testing-redis.ts", fileHashes)}\n`)
    .update(
      `scripts/vitest/integration-setup.ts\0${hashFile(root, "scripts/vitest/integration-setup.ts", fileHashes)}\n`,
    )
    .update(
      `scripts/vitest/integration-workers.ts\0${hashFile(root, "scripts/vitest/integration-workers.ts", fileHashes)}\n`,
    )
    .digest("hex");
  /** What makes a test's database besides its migrations. */
  const migratorHash = [
    "packages/db/src/migrate.ts",
    "packages/db/sql/bootstrap.sql",
    "packages/db/package.json",
    "packages/db/tsconfig.json",
    "scripts/used-database.mjs",
    "scripts/vitest/used-database-recorder.mjs",
  ]
    .map((rel) => hashFile(root, rel, fileHashes))
    .join();
  const installScriptHash = hashFile(root, "scripts/install.sh", fileHashes);

  const workspaceAssetsCache = new Map();
  const getWorkspaceAssetsHash = (ws) => {
    if (workspaceAssetsCache.has(ws)) return workspaceAssetsCache.get(ws);
    const h = createHash("sha256");
    h.update(`pkg:${hashPackageJson(root, `${ws}/package.json`, fileHashes)}\n`);
    h.update(`tsc:${hashFile(root, `${ws}/tsconfig.json`, fileHashes)}\n`);
    h.update(
      hashDirectoryTree(root, ws, fileHashes, (r) => {
        if (r.includes(".test.")) return false;
        if (r === `${ws}/package.json` || r === `${ws}/tsconfig.json`) return false;
        if (
          ws === "apps/local-runtime" &&
          (r.startsWith("apps/local-runtime/bin/") ||
            r.startsWith("apps/local-runtime/scripts/") ||
            r.startsWith("apps/local-runtime/native/"))
        ) {
          return true;
        }
        return ASSET_EXTS.has(extname(r).toLowerCase());
      }),
    );
    const hash = h.digest("hex");
    workspaceAssetsCache.set(ws, hash);
    return hash;
  };

  // Migrations run in the process that starts the test servers, where nothing is recorded. The database they make is
  // compared by what is in it (`used-database.mjs`); this names it.
  const databaseKey = createHash("sha256")
    .update(`${globalState.parts["pnpm-lock.yaml"]}\0${integrationRuntimeHash}\0${dbAssetsHash}\0`)
    .update(hashDirectoryTree(root, "packages/db/src", fileHashes, (r) => !r.includes(".test.")))
    .digest("hex");

  const testFileSet = new Set(testFiles.map((t) => t.file));
  const getFileInfo = (rel) => {
    if (parsedCache.has(rel)) return parsedCache.get(rel);
    const abs = join(root, rel);
    const buf = readFileSync(abs);
    const hash = sha256(buf);
    fileHashes.set(rel, hash);
    const ext = extname(rel).toLowerCase();
    const isCode = [".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"].includes(ext);
    const analysis = isCode
      ? analyzeSource(buf.toString("utf8"), { checkFsReads: testFileSet.has(rel) })
      : {
          specifiers: [],
          optionalFileRefs: [],
          hasDynamicImport: false,
          walksRepoDirs: false,
          readsCrossWorkspaceOrSource: false,
        };
    const info = { hash, ...analysis };
    parsedCache.set(rel, info);
    return info;
  };

  const resolveSpecifier = (fromRel, spec) => {
    if (spec.startsWith(".")) {
      const absBase = resolve(dirname(join(root, fromRel)), spec);
      const hit = resolveFileCandidate(root, absBase);
      if (!hit) return { error: `unresolved-relative:${spec}` };
      if (hit.symlink) return { error: `symlink:${spec}` };
      if (hit.file.startsWith("..")) return { error: `outside-repo:${spec}` };
      return { file: hit.file };
    }
    if (spec.startsWith("@/") && fromRel.startsWith("apps/web/")) {
      const absBase = resolve(root, "apps/web", spec.slice(2));
      const hit = resolveFileCandidate(root, absBase);
      if (!hit) return { error: `unresolved-web-alias:${spec}` };
      if (hit.symlink) return { error: `symlink:${spec}` };
      return { file: hit.file };
    }
    for (const [pkgName, meta] of workspacePackages) {
      if (spec === pkgName || spec.startsWith(`${pkgName}/`)) {
        const subpath = spec === pkgName ? "." : `./${spec.slice(pkgName.length + 1)}`;
        let target = null;
        if (meta.exports && typeof meta.exports === "object") {
          target = resolveExportTarget(meta.exports[subpath]);
        } else if (subpath === "." && meta.main) {
          target = meta.main;
        }
        if (!target) {
          const direct = resolveFileCandidate(root, resolve(root, meta.dir, subpath));
          if (direct?.file) return { file: direct.file };
          return { error: `unresolved-workspace:${spec}` };
        }
        const hit = resolveFileCandidate(root, resolve(root, meta.dir, target));
        if (!hit || hit.symlink) return { error: `unresolved-workspace-target:${spec}` };
        return { file: hit.file };
      }
    }
    return { external: true };
  };

  const edges = new Map();
  const nodeError = new Map();
  const stack = testFiles.map((t) => t.file);
  while (stack.length > 0) {
    const rel = stack.pop();
    if (edges.has(rel)) continue;
    const info = getFileInfo(rel);
    const deps = [];
    let error = info.hasDynamicImport ? `dynamic-import:${rel}` : null;
    if (!error) {
      for (const spec of info.specifiers) {
        const res = resolveSpecifier(rel, spec);
        if (res.error) {
          error = res.error;
          break;
        }
        if (res.file) deps.push(res.file);
      }
    }
    if (!error && info.optionalFileRefs?.length) {
      for (const ref of info.optionalFileRefs) {
        const res = resolveSpecifier(rel, ref);
        if (res.file) deps.push(res.file);
      }
    }
    edges.set(rel, deps);
    if (error) nodeError.set(rel, error);
    for (const d of deps) {
      if (!edges.has(d)) stack.push(d);
    }
  }

  let nextIndex = 0;
  const indices = new Map();
  const lowlink = new Map();
  const onStack = new Set();
  const tarjanStack = [];
  const sccOf = new Map();
  const sccs = [];

  const strongConnect = (start) => {
    const frames = [{ node: start, idx: 0 }];
    while (frames.length > 0) {
      const top = frames[frames.length - 1];
      const v = top.node;
      if (top.idx === 0) {
        indices.set(v, nextIndex);
        lowlink.set(v, nextIndex);
        nextIndex += 1;
        tarjanStack.push(v);
        onStack.add(v);
      }
      const deps = edges.get(v) ?? [];
      if (top.idx < deps.length) {
        const w = deps[top.idx];
        top.idx += 1;
        if (!indices.has(w)) {
          frames.push({ node: w, idx: 0 });
        } else if (onStack.has(w)) {
          lowlink.set(v, Math.min(lowlink.get(v), indices.get(w)));
        }
      } else {
        if (lowlink.get(v) === indices.get(v)) {
          const members = [];
          const id = sccs.length;
          while (true) {
            const w = tarjanStack.pop();
            onStack.delete(w);
            sccOf.set(w, id);
            members.push(w);
            if (w === v) break;
          }
          members.sort();
          sccs.push(members);
        }
        frames.pop();
        if (frames.length > 0) {
          const parent = frames[frames.length - 1].node;
          lowlink.set(parent, Math.min(lowlink.get(parent), lowlink.get(v)));
        }
      }
    }
  };

  for (const rel of edges.keys()) {
    if (!indices.has(rel)) strongConnect(rel);
  }

  const sccSummary = new Array(sccs.length);
  for (let id = 0; id < sccs.length; id++) {
    const members = sccs[id];
    let error = null;
    let touchesDb = false;
    let touchesInfra = false;
    let touchesInstallScript = false;
    const workspaces = new Set();
    const depSccs = new Set();

    for (const m of members) {
      if (!error && nodeError.has(m)) error = nodeError.get(m);
      if (m.startsWith("packages/db/")) touchesDb = true;
      if (m.startsWith("infra/")) touchesInfra = true;
      if (m.endsWith("device/install-script.ts") || m.endsWith("device/distribution.ts")) {
        touchesInstallScript = true;
      }
      workspaces.add(workspaceKeyOf(m));
      for (const d of edges.get(m) ?? []) {
        const did = sccOf.get(d);
        if (did !== id) depSccs.add(did);
      }
    }

    const depIds = [...depSccs].sort((a, b) => a - b);
    for (const did of depIds) {
      const sub = sccSummary[did];
      if (!error && sub.error) error = sub.error;
      if (sub.touchesDb) touchesDb = true;
      if (sub.touchesInfra) touchesInfra = true;
      if (sub.touchesInstallScript) touchesInstallScript = true;
      for (const ws of sub.workspaces) workspaces.add(ws);
    }

    let graphHash = null;
    if (!error) {
      const h = createHash("sha256");
      for (const m of members) h.update(`m:${m}:${fileHashes.get(m)}\n`);
      for (const did of depIds) h.update(`d:${sccSummary[did].graphHash}\n`);
      graphHash = h.digest("hex");
    }
    sccSummary[id] = { error, graphHash, touchesDb, touchesInfra, touchesInstallScript, workspaces };
  }

  const entries = new Map();
  const installed = dependenciesInstalled(root);
  for (const { file, project } of testFiles) {
    const rootInfo = getFileInfo(file);
    let uncacheableReason = null;
    if (!installed) uncacheableReason = "dependencies-not-installed";
    else if (rootInfo.walksRepoDirs) uncacheableReason = "test-walks-dirs";
    else if (rootInfo.readsCrossWorkspaceOrSource) uncacheableReason = "test-reads-external-or-source";

    const sum = sccSummary[sccOf.get(file)];
    if (!uncacheableReason && sum.error) uncacheableReason = sum.error;

    if (uncacheableReason) {
      entries.set(file, { project, key: null, base: null, uncacheableReason });
      continue;
    }

    const isInt = project === "integration";
    const keyOf = (first, { withDb = true } = {}) => {
      const h = createHash("sha256");
      h.update(`project:${project}\0global:${globalHash}\0${first}\n`);
      if (isInt) h.update(`intRuntime:${integrationRuntimeHash}\n`);
      if (withDb && (isInt || sum.touchesDb)) h.update(`db:${dbAssetsHash}\n`);
      if (isInt || sum.touchesInfra) h.update(`infra:${infraAssetsHash}\n`);
      if (sum.touchesInstallScript) h.update(`install:${installScriptHash}\n`);
      for (const ws of [...sum.workspaces].sort()) {
        if (withDb || ws !== "packages/db") h.update(`ws:${ws}:${getWorkspaceAssetsHash(ws)}\n`);
      }
      return h.digest("hex");
    };
    const key = keyOf(`graph:${sum.graphHash}`);
    // The recorder sees neither other processes nor files read by path.
    const seesAll =
      isInt &&
      file.startsWith("apps/api/") &&
      rootInfo.optionalFileRefs.length === 0 &&
      !rootInfo.specifiers.some((s) => /^(?:node:)?(?:fs|child_process|worker_threads)(?:\/|$)/.test(s));
    const base = seesAll ? keyOf(`used:${migratorHash}`, { withDb: false }) : null;
    entries.set(file, { project, key, base, uncacheableReason: null });
  }

  const meta = {
    envSalt,
    installed,
    globalHash,
    globalParts: globalState.parts,
    dbAssetsHash,
    infraAssetsHash,
    integrationRuntimeHash,
    wsAssets: Object.fromEntries(workspaceAssetsCache),
  };

  const tree = {
    read: (rel) => readFileSync(join(root, rel), "utf8"),
    hash: (rel) => (existsSync(join(root, rel)) ? hashFile(root, rel, fileHashes) : null),
    resolve: (from, spec) => resolveSpecifier(from, spec).file ?? null,
    list: (dir) => walkFiles(root, dir),
    databaseKey,
  };
  return { globalHash, meta, tree, entries };
}

export function loadVerifyCacheState(root) {
  removeLegacyCacheFiles(root);
  const file = verifyCachePath(root);
  if (!existsSync(file)) return { status: "missing", meta: null, passed: new Map() };
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (
      parsed?.version !== CACHE_VERSION ||
      !parsed.passed ||
      typeof parsed.passed !== "object" ||
      typeof parsed?.meta?.envSalt !== "string" ||
      parsed.meta.envSalt.length < 16
    ) {
      return { status: "version_mismatch", meta: null, passed: new Map() };
    }
    return {
      status: "ok",
      meta: parsed.meta,
      passed: new Map(Object.entries(parsed.passed)),
    };
  } catch {
    return { status: "corrupt", meta: null, passed: new Map() };
  }
}

export function loadVerifyCache(root) {
  return loadVerifyCacheState(root).passed;
}

export function saveVerifyCache(root, passedMap, meta = null) {
  removeLegacyCacheFiles(root);
  const file = verifyCachePath(root);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  const payload = JSON.stringify({
    version: CACHE_VERSION,
    ...(meta ? { meta } : {}),
    passed: Object.fromEntries(passedMap),
  });
  try {
    writeFileSync(tmp, payload, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  } catch {
    try {
      unlinkSync(tmp);
    } catch {}
  }
}

function summarizeInvalidationReasons(state, meta) {
  const reasons = [];
  if (!meta.installed) {
    reasons.push("node_modules does not match pnpm-lock.yaml: run `pnpm install`");
    return reasons;
  }
  if (state.status === "missing" || (state.status === "ok" && !state.meta.globalHash)) {
    reasons.push("no prior cache (cold)");
    return reasons;
  }
  if (state.status !== "ok") {
    reasons.push(`cache reset (${state.status})`);
    return reasons;
  }
  const prev = state.meta;
  if (!prev) return reasons;

  if (prev.globalHash !== meta.globalHash) {
    const prevParts = prev.globalParts ?? {};
    const changed = [];
    for (const k of new Set([...Object.keys(prevParts), ...Object.keys(meta.globalParts)])) {
      if (prevParts[k] !== meta.globalParts[k]) changed.push(k);
    }
    changed.sort();
    // Only key names (e.g. `env:OCW_FOO`, `vitest.config.ts`) are ever printed, never values.
    const preview = changed.slice(0, 4).join(", ") + (changed.length > 4 ? ` (+${changed.length - 4})` : "");
    reasons.push(`global config changed: ${preview || "unknown"}`);
  }
  if (prev.integrationRuntimeHash && prev.integrationRuntimeHash !== meta.integrationRuntimeHash) {
    reasons.push("shared integration harness changed");
  }
  if (prev.dbAssetsHash && prev.dbAssetsHash !== meta.dbAssetsHash) {
    reasons.push("DB migrations/SQL changed");
  }
  if (prev.infraAssetsHash && prev.infraAssetsHash !== meta.infraAssetsHash) {
    reasons.push("infra/ changed");
  }
  const prevWs = prev.wsAssets ?? {};
  const changedWs = [];
  for (const [ws, hash] of Object.entries(meta.wsAssets)) {
    if (prevWs[ws] && prevWs[ws] !== hash) changedWs.push(ws);
  }
  if (changedWs.length > 0) {
    reasons.push(`workspace assets/config changed: ${changedWs.sort().join(", ")}`);
  }
  return reasons;
}

/**
 * Splits discovered tests into `{ toRun, reused, uncacheable, entries, cached, meta, reasons }`.
 * Anything missing, mismatched, or uncacheable is placed in `toRun`.
 */
export function planCachedTests(root, { noCache = false } = {}) {
  const state = loadVerifyCacheState(root);
  const envSalt = state.meta?.envSalt ?? randomBytes(32).toString("base64url");
  const testFiles = discoverTestFiles(root);
  const { entries, meta, tree } = computeTestFingerprints(root, testFiles, envSalt);
  if (noCache) {
    return {
      toRun: testFiles.map((t) => t.file),
      reused: [],
      uncacheable: [],
      entries,
      cached: new Map(),
      meta,
      tree,
      reasons: ["--no-cache requested"],
    };
  }
  const cached = state.passed;
  const toRun = [];
  const reused = [];
  const uncacheable = [];

  for (const [file, info] of entries) {
    if (!info.key) {
      toRun.push(file);
      uncacheable.push({ file, reason: info.uncacheableReason });
    } else if (cached.get(file)?.includes(info.key)) {
      reused.push(file);
    } else {
      toRun.push(file);
    }
  }
  const reasons = summarizeInvalidationReasons(state, meta);
  return { toRun, reused, uncacheable, entries, cached, meta, tree, reasons };
}

/** Files that ran at least one test and failed none, and whose key is still the one the run started with. */
export function passedFiles(root, results, entries, current = entries) {
  const passed = new Set();
  for (const r of results) {
    if (typeof r?.name !== "string") continue;
    const rel = toPosix(relative(root, r.name));
    const key = entries.get(rel)?.key;
    if (!key || r.status !== "passed" || current.get(rel)?.key !== key) continue;
    const assertions = Array.isArray(r.assertionResults) ? r.assertionResults : [];
    if (!assertions.some((a) => a?.status === "passed")) continue;
    if (assertions.some((a) => a?.status === "failed")) continue;
    passed.add(rel);
  }
  return passed;
}

/**
 * Records ONLY cleanly passed test files into the cache and forgets the version of a file that failed.
 * `forced` also forgets every version of this tree that `results` does not show passing (`--no-cache`).
 * `current` (the fingerprints now) skips files edited since `entries` was computed: the run may have read either version.
 * Other worktrees' versions always stay. Call it under the results lock. Returns how many passes were stored.
 */
export function recordResults(root, results, entries, meta, { forced = false, current = entries } = {}) {
  const latest = loadVerifyCacheState(root);
  // Keys made with another salt (the cache was reset meanwhile) would never match again.
  if (latest.meta && meta && latest.meta.envSalt !== meta.envSalt) return 0;
  const next = latest.passed;
  const forget = (file, key) => {
    const keys = (next.get(file) ?? []).filter((k) => k !== key);
    if (keys.length > 0) next.set(file, keys);
    else next.delete(file);
  };
  if (forced) for (const [file, info] of entries) if (info.key) forget(file, info.key);

  for (const r of results) {
    if (typeof r?.name !== "string") continue;
    const rel = toPosix(relative(root, r.name));
    const key = entries.get(rel)?.key;
    if (key) forget(rel, key);
  }
  const passed = passedFiles(root, results, entries, current);
  for (const rel of passed)
    next.set(rel, [...(next.get(rel) ?? []), entries.get(rel).key].slice(-MAX_KEYS_PER_FILE));
  saveVerifyCache(root, next, meta);
  return passed.size;
}

/** The results in a Vitest JSON report, or null when there is no readable one. */
export function readVitestReport(reportPath) {
  try {
    const results = JSON.parse(readFileSync(reportPath, "utf8"))?.testResults;
    return Array.isArray(results) ? results : null;
  } catch {
    return null;
  }
}
