// 07.27-14 (D-23, D-34): the device's skills bundle cache. A loopback server stands in for
// `GET /api/v1/runtime/skills/:bundleId`; the archives are built in memory by the small ZIP writer below (the
// `e2e/support/zip-fixtures.ts` shape, plus Unix modes so a symlink entry can be written).

import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ensureSkillBundle,
  pruneSkillBundles,
  SkillBundleError,
  skillBundlesRoot,
  toSkillBundleUrl,
} from "./bundle-cache.js";

interface Entry {
  name: string;
  data: string;
  /** Unix mode bits written into the central directory (default a regular 0644 file). */
  mode?: number;
}

const u16 = (n: number) => {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(n & 0xffff);
  return b;
};
const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n >>> 0);
  return b;
};

/** A stored (method 0) ZIP of `entries`, made on Unix (so the external attributes carry the mode). */
function zip(entries: readonly Entry[]): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const data = Buffer.from(e.data, "utf8");
    const name = Buffer.from(e.name, "utf8");
    const common = [
      u16(20),
      u16(0x0800),
      u16(0),
      u16(0),
      u16((0 << 9) | (1 << 5) | 1),
      u32(crc32(data)),
      u32(data.length),
      u32(data.length),
      u16(name.length),
      u16(0),
    ];
    const local = Buffer.concat([u32(0x04034b50), ...common, name]);
    central.push(
      Buffer.concat([
        u32(0x02014b50),
        u16((3 << 8) | 20),
        ...common,
        u16(0),
        u16(0),
        u16(0),
        u32(((e.mode ?? 0o100644) << 16) >>> 0),
        u32(offset),
        name,
      ]),
    );
    parts.push(local, data);
    offset += local.length + data.length;
  }
  const dir = Buffer.concat(central);
  const end = Buffer.concat([
    u32(0x06054b50),
    u16(0),
    u16(0),
    u16(entries.length),
    u16(entries.length),
    u32(dir.length),
    u32(offset),
    u16(0),
  ]);
  return Buffer.concat([...parts, dir, end]);
}

const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

const PLUGIN_JSON =
  '{"name":"ocw","version":"0123456789ab","description":"Skills from your Tandem workspace"}';
const CANARY_MD = "---\nname: canary\ndescription: A canary skill.\n---\n\nSay canary.\n";

/** The archive plan 13 builds: `ocw/.claude-plugin/plugin.json` and `ocw/skills/<name>/…`. */
function bundle(extra: Entry[] = []): Buffer {
  return zip([
    { name: "ocw/.claude-plugin/plugin.json", data: PLUGIN_JSON },
    { name: "ocw/skills/canary/SKILL.md", data: CANARY_MD },
    ...extra,
  ]);
}

interface Seen {
  url: string;
  headers: IncomingHttpHeaders;
}

/** The API's skills route on loopback: answers `answer()` (status, body, headers) and records every request. */
class BundleServer {
  readonly seen: Seen[] = [];
  answer: (n: number) => { status: number; body?: Buffer; headers?: Record<string, string> } = () => ({
    status: 200,
    body: Buffer.alloc(0),
  });
  private readonly http: Server;
  constructor() {
    this.http = createServer((req, res) => {
      this.seen.push({ url: req.url ?? "", headers: req.headers });
      const a = this.answer(this.seen.length);
      res.writeHead(a.status, { "content-type": "application/zip", ...(a.headers ?? {}) });
      res.end(a.body ?? Buffer.alloc(0));
    });
  }
  listen(): Promise<void> {
    return new Promise((r) => this.http.listen(0, "127.0.0.1", () => r()));
  }
  get url(): string {
    return `http://127.0.0.1:${(this.http.address() as AddressInfo).port}`;
  }
  close(): Promise<void> {
    this.http.closeAllConnections();
    return new Promise((r) => this.http.close(() => r()));
  }
}

let home: string;
let root: string;
let server: BundleServer;
let jwtCalls: boolean[];
const jwt = async (refresh: boolean) => {
  jwtCalls.push(refresh);
  return `device-jwt-${jwtCalls.length}`;
};

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "ocw-skills-"));
  root = skillBundlesRoot(home);
  server = new BundleServer();
  await server.listen();
  jwtCalls = [];
});

afterEach(async () => {
  await server.close();
  rmSync(home, { recursive: true, force: true });
});

/** What a failed ensure throws (a `SkillBundleError`), or null when it resolved. */
async function failure(p: Promise<unknown>): Promise<SkillBundleError | null> {
  try {
    await p;
    return null;
  } catch (err) {
    expect(err).toBeInstanceOf(SkillBundleError);
    return err as SkillBundleError;
  }
}

/** Nothing but markers and complete bundle folders under the root (no staging left behind). */
const stagingLeft = () =>
  existsSync(root) ? readdirSync(root).filter((n) => n.startsWith(".staging-")) : [];

describe("skills bundle cache (07.27-14, D-23, D-34)", () => {
  it("skillBundlesRoot is <home>/skills; toSkillBundleUrl keeps the server's prefix and takes a uuid only", () => {
    expect(skillBundlesRoot("/x/.ocw")).toBe(join("/x/.ocw", "skills"));
    const id = randomUUID();
    expect(toSkillBundleUrl("https://ocw.example/ocw/", id)).toBe(
      `https://ocw.example/ocw/api/v1/runtime/skills/${id}`,
    );
    expect(() => toSkillBundleUrl("https://ocw.example", "../../etc")).toThrow();
    expect(() => toSkillBundleUrl("file:///etc", id)).toThrow();
    expect(() => toSkillBundleUrl("https://user:pw@ocw.example", id)).toThrow();
  });

  it("ensureSkillBundle fetches with the device JWT, verifies sha256 and extracts with extractZip into <data>/skills/<sha12>/", async () => {
    const body = bundle();
    const hash = sha256(body);
    server.answer = () => ({ status: 200, body });
    const bundleId = randomUUID();
    const got = await ensureSkillBundle({ root, serverUrl: server.url, bundleId, sha256: hash, jwt });
    expect(got).toEqual({ dir: join(root, hash.slice(0, 12)), sha12: hash.slice(0, 12) });
    expect(server.seen).toHaveLength(1);
    expect(server.seen[0]?.url).toBe(`/api/v1/runtime/skills/${bundleId}`);
    expect(server.seen[0]?.headers.authorization).toBe("Bearer device-jwt-1");
    // The archive's `ocw/` top folder is stripped.
    expect(readFileSync(join(got.dir, ".claude-plugin", "plugin.json"), "utf8")).toBe(PLUGIN_JSON);
    expect(readFileSync(join(got.dir, "skills", "canary", "SKILL.md"), "utf8")).toBe(CANARY_MD);
    expect(readFileSync(join(root, `${hash.slice(0, 12)}.sha256`), "utf8").trim()).toBe(hash);
    expect(stagingLeft()).toEqual([]);
  });

  it("a wrong hash is refused and nothing is kept", async () => {
    const body = bundle();
    server.answer = () => ({ status: 200, body });
    const wrong = sha256("something else");
    const err = await failure(
      ensureSkillBundle({ root, serverUrl: server.url, bundleId: randomUUID(), sha256: wrong, jwt }),
    );
    expect(err?.code).toBe("hash_mismatch");
    expect(existsSync(join(root, wrong.slice(0, 12)))).toBe(false);
    expect(existsSync(join(root, `${wrong.slice(0, 12)}.sha256`))).toBe(false);
    expect(stagingLeft()).toEqual([]);
  });

  it("a cached hash is not fetched again; a folder whose marker differs is fetched again", async () => {
    const body = bundle();
    const hash = sha256(body);
    server.answer = () => ({ status: 200, body });
    const opts = { root, serverUrl: server.url, bundleId: randomUUID(), sha256: hash, jwt };
    const first = await ensureSkillBundle(opts);
    const again = await ensureSkillBundle(opts);
    expect(again).toEqual(first);
    expect(server.seen).toHaveLength(1);
    // Two ensures of the same hash at once share one download.
    rmSync(root, { recursive: true, force: true });
    await Promise.all([ensureSkillBundle(opts), ensureSkillBundle(opts)]);
    expect(server.seen).toHaveLength(2);

    writeFileSync(join(root, `${hash.slice(0, 12)}.sha256`), `${"0".repeat(64)}\n`);
    writeFileSync(join(first.dir, "stale.txt"), "left over");
    await ensureSkillBundle(opts);
    expect(server.seen).toHaveLength(3);
    expect(existsSync(join(first.dir, "stale.txt"))).toBe(false);
    expect(readFileSync(join(root, `${hash.slice(0, 12)}.sha256`), "utf8").trim()).toBe(hash);
  });

  it("a traversal entry is refused by extractZip", async () => {
    for (const evil of [
      bundle([{ name: "ocw/../evil", data: "x" }]),
      bundle([{ name: "ocw/skills/canary/link", data: "/etc/passwd", mode: 0o120777 }]),
    ]) {
      const hash = sha256(evil);
      server.answer = () => ({ status: 200, body: evil });
      const err = await failure(
        ensureSkillBundle({ root, serverUrl: server.url, bundleId: randomUUID(), sha256: hash, jwt }),
      );
      expect(err?.code).toBe("extract_failed");
      expect(existsSync(join(root, hash.slice(0, 12)))).toBe(false);
      expect(existsSync(join(home, "evil"))).toBe(false);
      expect(stagingLeft()).toEqual([]);
    }
  });

  it("pruneSkillBundles keeps only referenced hashes", async () => {
    const keys: string[] = [];
    for (const n of [1, 2, 3]) {
      const body = bundle([{ name: `ocw/skills/canary/n${n}.md`, data: String(n) }]);
      server.answer = () => ({ status: 200, body });
      keys.push(
        (
          await ensureSkillBundle({
            root,
            serverUrl: server.url,
            bundleId: randomUUID(),
            sha256: sha256(body),
            jwt,
          })
        ).sha12,
      );
    }
    const stale = join(root, ".staging-abcdef");
    mkdirSync(stale);
    writeFileSync(join(stale, "bundle.zip"), "partial");
    const old = new Date(Date.now() - 60 * 60_000);
    utimesSync(stale, old, old);
    const fresh = join(root, ".staging-012345");
    mkdirSync(fresh);

    const kept = keys[1] as string;
    await expect(pruneSkillBundles(root, new Set([kept]))).resolves.toBe(2);
    expect(readdirSync(root).sort()).toEqual([".staging-012345", kept, `${kept}.sha256`].sort());
    // A missing root prunes nothing.
    await expect(pruneSkillBundles(join(home, "nowhere"), new Set())).resolves.toBe(0);
  });

  it("no path leaves the device in any frame: errors carry closed codes and fixed words; 401 retried once, redirects and big bodies refused", async () => {
    const body = bundle();
    const hash = sha256(body);
    const opts = () => ({ root, serverUrl: server.url, bundleId: randomUUID(), sha256: hash, jwt });

    // 401 → one fresh JWT, then the bundle.
    server.answer = (n) => (n === 1 ? { status: 401 } : { status: 200, body });
    await ensureSkillBundle(opts());
    expect(jwtCalls).toEqual([false, true]);
    expect(server.seen.map((s) => s.headers.authorization)).toEqual([
      "Bearer device-jwt-1",
      "Bearer device-jwt-2",
    ]);
    rmSync(root, { recursive: true, force: true });

    const errors: SkillBundleError[] = [];
    // A second 401 is a failure, not a loop.
    server.answer = () => ({ status: 401 });
    errors.push((await failure(ensureSkillBundle(opts()))) as SkillBundleError);
    // A redirect is never followed.
    server.answer = () => ({ status: 302, headers: { location: "https://elsewhere.example/bundle.zip" } });
    errors.push((await failure(ensureSkillBundle(opts()))) as SkillBundleError);
    server.answer = () => ({ status: 404 });
    errors.push((await failure(ensureSkillBundle(opts()))) as SkillBundleError);
    // A body over maxBytes, declared or not.
    server.answer = () => ({ status: 200, body });
    errors.push((await failure(ensureSkillBundle({ ...opts(), maxBytes: 100 }))) as SkillBundleError);

    expect(errors.map((e) => e.code)).toEqual(["fetch_failed", "fetch_failed", "fetch_failed", "too_large"]);
    expect(server.seen.filter((s) => s.url.includes("elsewhere"))).toEqual([]);
    for (const e of errors) {
      expect(`${e.code} ${e.message}`).not.toContain(home);
      expect(e.message).not.toMatch(/\/Users\/|\/home\/|[A-Za-z]:\\/);
    }
    expect(stagingLeft()).toEqual([]);
  });
});
