// A Work Zone session's skills bundle on this device (07.27 D-23, D-34, D-47). The API names a bundle by id, content
// hash and skill names only (`SessionSkillsField`); the device fetches the bytes from `GET /api/v1/runtime/skills/<id>`
// under its device JWT, checks the sha256 of the whole body, and extracts the archive (`ocw/.claude-plugin/plugin.json`
// + `ocw/skills/<name>/…`, plan 13) with the shared zip-slip-safe `extractZip` into `<OCW home>/skills/<sha12>/`: the
// daemon's own data folder, never the repository and never a Codex home. The folder is the Claude Code plugin root and
// the root `skill_read` answers from (Codex path (b), 07.27-SPIKES.md).
//
// - Cached by hash: `<root>/<sha12>/` is reused while its marker `<root>/<sha12>.sha256` holds the full hash; two
//   ensures of the same hash at once share one download. A cached hash is never fetched twice.
// - Nothing leaves staging before the hash matched: the body streams (bounded, 20 MiB) into `<root>/.staging-<random>/`,
//   is hashed on the way, extracted there and only then renamed into place; any failure removes the staging folder.
// - Redirects are refused (any 3xx is `fetch_failed`), a 401 is retried once with a fresh JWT, nothing else is retried.
// - Errors carry a closed code and fixed words, never a path (the code may reach the API as `ok: false`).
// - `pruneSkillBundles` removes the bundles no live session references and staging folders left by a crash.

import { createHash, randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform, type TransformCallback } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { extractZip } from "@ocw/browser-engine/unzip";

/** Where the API serves a session's bundle to its device: `GET <route>/<bundle id>` under the device JWT. */
export const SKILL_BUNDLE_ROUTE = "/api/v1/runtime/skills";

/** The largest bundle the device downloads (the store's own caps keep real bundles far below it). */
export const SKILL_BUNDLE_MAX_BYTES = 20 * 1024 * 1024;

/** How long one download may take. */
const FETCH_TIMEOUT_MS = 120_000;

/** A staging folder untouched this long belongs to a crashed ensure. */
const STAGING_STALE_MS = 15 * 60_000;

const STAGING_PREFIX = ".staging-";
const MARKER_SUFFIX = ".sha256";
const SHA256 = /^[0-9a-f]{64}$/;
const SHA12 = /^[0-9a-f]{12}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Why a bundle could not be made ready (closed list; the session then runs without skills). */
export type SkillBundleFailure = "fetch_failed" | "hash_mismatch" | "extract_failed" | "too_large";

const FAILURE_TEXT: Record<SkillBundleFailure, string> = {
  fetch_failed: "The skills bundle could not be downloaded",
  hash_mismatch: "The skills bundle does not match its hash",
  extract_failed: "The skills bundle could not be extracted",
  too_large: "The skills bundle is too large",
};

/** A bundle that is not ready; the message is fixed per code and never holds a path. */
export class SkillBundleError extends Error {
  constructor(
    readonly code: SkillBundleFailure,
    options?: { cause?: unknown },
  ) {
    super(FAILURE_TEXT[code], options);
    this.name = "SkillBundleError";
  }
}

/** `<home>/skills`: the bundles of this daemon's sessions. */
export function skillBundlesRoot(home: string): string {
  return join(home, "skills");
}

/**
 * `{serverUrl}/api/v1/runtime/skills/<bundleId>`, keeping the server URL's path prefix (as `toRuntimeFileUrl`). Only
 * http(s), no credentials in the URL, and a uuid id: nothing from a payload ever names where the device fetches.
 */
export function toSkillBundleUrl(serverUrl: string, bundleId: string): string {
  if (!UUID.test(bundleId)) throw new Error("invalid skills bundle id");
  const u = new URL(serverUrl);
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("invalid server url");
  if (u.username || u.password) throw new Error("invalid server url");
  u.pathname = `${u.pathname.replace(/\/$/, "")}${SKILL_BUNDLE_ROUTE}/${bundleId.toLowerCase()}`;
  u.search = "";
  u.hash = "";
  return u.toString();
}

export interface EnsureSkillBundleOptions {
  /** `skillBundlesRoot(home)`. */
  root: string;
  /** The daemon's own server URL (never a payload value). */
  serverUrl: string;
  bundleId: string;
  /** The full sha256 the API announced (`SessionSkillsField.sha256`). */
  sha256: string;
  /** The device JWT; `refresh` = the cached one was refused (401), get a new one. */
  jwt: (refresh: boolean) => Promise<string>;
  fetch?: typeof fetch;
  maxBytes?: number;
}

/** The ensures running now, by `<root>\0<sha256>`: a second ensure of the same bundle waits for the first. */
const inFlight = new Map<string, Promise<{ dir: string; sha12: string }>>();

/**
 * The extracted bundle `<root>/<sha12>/`, fetched and verified unless it is already cached under its full hash.
 * Throws `SkillBundleError` (closed code, no path) when it cannot be made ready; nothing partial is left behind.
 */
export async function ensureSkillBundle(
  opts: EnsureSkillBundleOptions,
): Promise<{ dir: string; sha12: string }> {
  if (!SHA256.test(opts.sha256)) throw new SkillBundleError("hash_mismatch");
  const key = `${opts.root}\u0000${opts.sha256}`;
  const running = inFlight.get(key);
  if (running) return running;
  const run = ensure(opts).finally(() => inFlight.delete(key));
  inFlight.set(key, run);
  return run;
}

async function ensure(opts: EnsureSkillBundleOptions): Promise<{ dir: string; sha12: string }> {
  const sha12 = opts.sha256.slice(0, 12);
  const dir = join(opts.root, sha12);
  const marker = join(opts.root, `${sha12}${MARKER_SUFFIX}`);
  if ((await readMarker(marker)) === opts.sha256 && (await isDir(dir))) return { dir, sha12 };

  let url: string;
  try {
    url = toSkillBundleUrl(opts.serverUrl, opts.bundleId);
  } catch (err) {
    throw new SkillBundleError("fetch_failed", { cause: err });
  }
  try {
    await mkdir(opts.root, { recursive: true, mode: 0o700 });
  } catch (err) {
    throw new SkillBundleError("extract_failed", { cause: err });
  }
  const staging = join(opts.root, `${STAGING_PREFIX}${randomBytes(6).toString("hex")}`);
  try {
    await mkdir(staging, { mode: 0o700 });
    const zipFile = join(staging, "bundle.zip");
    const tree = join(staging, "tree");
    const res = await download(url, opts);
    const max = opts.maxBytes ?? SKILL_BUNDLE_MAX_BYTES;
    const declared = Number(res.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > max) {
      await res.body?.cancel().catch(() => undefined);
      throw new SkillBundleError("too_large");
    }
    if (!res.body) throw new SkillBundleError("fetch_failed");
    const hashing = new Hashing(max);
    try {
      await pipeline(
        Readable.fromWeb(res.body as NodeReadableStream<Uint8Array>),
        hashing,
        createWriteStream(zipFile, { flags: "wx", mode: 0o600 }),
      );
    } catch (err) {
      throw new SkillBundleError(err instanceof TooLarge ? "too_large" : "fetch_failed", { cause: err });
    }
    if (hashing.hash.digest("hex") !== opts.sha256) throw new SkillBundleError("hash_mismatch");
    try {
      await mkdir(tree, { mode: 0o700 });
      await extractZip(zipFile, tree);
    } catch (err) {
      throw new SkillBundleError("extract_failed", { cause: err });
    }
    try {
      // A folder without its marker (a crash between the rename and the marker) or with another hash's marker (a
      // 12-hex collision) is replaced; the marker goes last, so a half-done swap is never taken for a cached bundle.
      await rm(marker, { force: true });
      await rm(dir, { recursive: true, force: true });
      await rename(tree, dir);
      const tmp = join(staging, "marker");
      await writeFile(tmp, `${opts.sha256}\n`, { mode: 0o600 });
      await rename(tmp, marker);
    } catch (err) {
      throw new SkillBundleError("extract_failed", { cause: err });
    }
    return { dir, sha12 };
  } catch (err) {
    throw err instanceof SkillBundleError ? err : new SkillBundleError("extract_failed", { cause: err });
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** The 200 answer of the skills route; any 3xx, a second 401 or any other status is `fetch_failed`. */
async function download(url: string, opts: EnsureSkillBundleOptions): Promise<Response> {
  const fetchFn = opts.fetch ?? fetch;
  const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  let refreshed = false;
  for (;;) {
    let res: Response;
    try {
      const token = await opts.jwt(refreshed);
      res = await fetchFn(url, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
        redirect: "manual",
        signal,
      });
    } catch (err) {
      throw new SkillBundleError("fetch_failed", { cause: err });
    }
    if (res.status === 200 && res.type !== "opaqueredirect") return res;
    await res.body?.cancel().catch(() => undefined);
    if (res.status === 401 && !refreshed) {
      refreshed = true;
      continue;
    }
    throw new SkillBundleError("fetch_failed");
  }
}

class TooLarge extends Error {}

/** Hashes what passes through and fails once more than `max` bytes went by. */
class Hashing extends Transform {
  readonly hash = createHash("sha256");
  private bytes = 0;
  constructor(private readonly max: number) {
    super();
  }
  override _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback): void {
    this.bytes += chunk.length;
    if (this.bytes > this.max) {
      cb(new TooLarge());
      return;
    }
    this.hash.update(chunk);
    cb(null, chunk);
  }
}

async function readMarker(file: string): Promise<string | null> {
  try {
    return (await readFile(file, "utf8")).trim();
  } catch {
    return null;
  }
}

async function isDir(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Removes every bundle (folder and marker) whose sha12 is not in `keep` nor being ensured now, and staging folders
 * untouched for 15 minutes. Answers how many bundle folders it removed; a missing root removes nothing.
 */
export async function pruneSkillBundles(root: string, keep: ReadonlySet<string>): Promise<number> {
  let names: string[];
  try {
    names = await readdir(root);
  } catch {
    return 0;
  }
  const busy = new Set<string>();
  for (const key of inFlight.keys()) {
    const [r, sha] = key.split("\u0000");
    if (r === root && sha) busy.add(sha.slice(0, 12));
  }
  let removed = 0;
  for (const name of names) {
    const path = join(root, name);
    if (name.startsWith(STAGING_PREFIX)) {
      const st = await stat(path).catch(() => null);
      if (st && Date.now() - st.mtimeMs > STAGING_STALE_MS) {
        await rm(path, { recursive: true, force: true }).catch(() => undefined);
      }
      continue;
    }
    const sha12 = name.endsWith(MARKER_SUFFIX) ? name.slice(0, -MARKER_SUFFIX.length) : name;
    if (!SHA12.test(sha12) || keep.has(sha12) || busy.has(sha12)) continue;
    const ok = await rm(path, { recursive: true, force: true }).then(
      () => true,
      () => false,
    );
    if (ok && name === sha12) removed++;
  }
  return removed;
}
