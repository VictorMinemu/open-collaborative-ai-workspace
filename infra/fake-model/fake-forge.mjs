// Fake Git forge (07.27-08, D-29, D-50): TEST-ONLY. A deterministic stand-in for the forges the skills import downloads
// archives from, so the Git import is provable end to end without the internet. The API reaches it through
// `lib/egress.ts` like any outside host (the e2e harness maps `fake-forge` to loopback in OCW_EGRESS_TEST_HOSTS and
// sets OCW_SKILL_FORGE_TEST_ORIGINS). No dependencies: the archives are built in memory with `node:zlib`.
//
//   GET|HEAD /{o}/{r}/archive/{ref}.zip           Gitea/Forgejo/Codeberg shape (also every test origin's shape).
//            GET answers the repository's archive (`application/zip`); HEAD answers 302 with no body and
//            `Location: /{o}/{r}/archive/<FAKE_FORGE_COMMIT>.zip` (the commit the import records, never followed).
//   GET      /{o}/{r}/-/archive/{ref}/{r}-{ref}.zip   GitLab shape: the same archive.
//   GET      /hostile/{bomb|traversal|symlink}     the raw hostile archives (no top folder).
//
// Every archive holds one top folder `{r}-{ref}/` like the real forges (a `/` in the ref becomes `-`). An unknown
// repository answers 404 `text/plain` "Not Found"; any method but GET and HEAD on these paths answers 405; HEAD on the
// GitLab and raw hostile paths answers the GET headers without a body. Every other path is not answered (`handle`
// returns false), so the fake model server keeps its own routes.
//
// The hostile archives exist only to prove the import's refusals (D-29, D-52):
//   bomb       one deflated `SKILL.md` declaring 64 MiB of zeros, packed well under 1 MiB;
//   traversal  a benign skill plus an entry named `../evil/SKILL.md` (verbatim, outside the top folder);
//   symlink    `skills/a/SKILL.md` plus a Unix symlink entry `skills/a/link` → `/etc/passwd` (made-by 3, mode 0o120777).
//
// `handle.state()` reports the requests it answered (method and path only); the fake never records or logs request
// headers or bodies. `handle.reset()` empties that list.
import { crc32, deflateRawSync } from "node:zlib";

/** The commit every HEAD redirect names (a fixed 40-hex string). */
export const FAKE_FORGE_COMMIT = "0727f08e5a1c3b9d4e6f7a8b9c0d1e2f3a4b5c6d";

/** `owner/repo` → the archive kind it serves. */
export const FAKE_FORGE_REPOS = Object.freeze({
  "acme/skills": "skills",
  "acme/one": "root",
  "hostile/bomb": "bomb",
  "hostile/traversal": "traversal",
  "hostile/symlink": "symlink",
});

const HOSTILE_KINDS = new Set(["bomb", "traversal", "symlink"]);
const MIB = 1024 * 1024;
const BOMB_BYTES = 64 * MIB;
const MAX_REQUESTS_KEPT = 200;

const SEGMENT = "[A-Za-z0-9][A-Za-z0-9._-]{0,99}";
const REF = "[A-Za-z0-9][A-Za-z0-9._/-]{0,199}";
const GITEA_PATH = new RegExp(`^/(${SEGMENT})/(${SEGMENT})/archive/(${REF})\\.zip$`, "u");
const GITLAB_PATH = new RegExp(`^/(${SEGMENT})/(${SEGMENT})/-/archive/(${REF})/([^/]+)$`, "u");
const HOSTILE_PATH = /^\/hostile\/([^/]+)$/u;

// --- a small ZIP writer: local headers, central directory, end record (no zip64, no data descriptor) ---

const LOCAL_HEADER = 0x04034b50;
const CENTRAL_HEADER = 0x02014b50;
const END_RECORD = 0x06054b50;
/** General-purpose flag bit 11: the entry name is UTF-8. */
const UTF8_NAMES = 0x0800;
/** 1980-01-01 00:00 as a DOS date and time. */
const DOS_DATE = (0 << 9) | (1 << 5) | 1;
const DOS_TIME = 0;
const VERSION = 20;
/** Made-by host 3 (Unix) in the high byte: the external attributes' high 16 bits are a Unix mode. */
const MADE_BY_UNIX = (3 << 8) | VERSION;
const MODE_FILE = 0o100644;
const MODE_SYMLINK = 0o120777;

const u16 = (n) => {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(n & 0xffff);
  return b;
};
const u32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n >>> 0);
  return b;
};

/**
 * Packs one entry. `data` is a string or Buffer; `method` 8 (deflate, default) or 0 (stored); `mode` a Unix mode
 * (default a regular 0644 file). `packed` (`{ compressed, crc, size }`) skips the compression for prebuilt data.
 */
function pack({ name, data = "", method = 8, mode = MODE_FILE, packed }) {
  if (packed) return { name: Buffer.from(name, "utf8"), method: 8, mode, ...packed };
  const raw = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  return {
    name: Buffer.from(name, "utf8"),
    method,
    mode,
    crc: crc32(raw),
    size: raw.length,
    compressed: method === 8 ? deflateRawSync(raw) : raw,
  };
}

function zip(entries) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const e of entries) {
    const common = [
      u16(VERSION),
      u16(UTF8_NAMES),
      u16(e.method),
      u16(DOS_TIME),
      u16(DOS_DATE),
      u32(e.crc),
      u32(e.compressed.length),
      u32(e.size),
      u16(e.name.length),
      u16(0),
    ];
    const local = Buffer.concat([u32(LOCAL_HEADER), ...common, e.name]);
    central.push(
      Buffer.concat([
        u32(CENTRAL_HEADER),
        u16(MADE_BY_UNIX),
        ...common,
        u16(0), // comment length
        u16(0), // disk number
        u16(0), // internal attributes
        u32(e.mode * 0x10000), // external attributes: the Unix mode in the high 16 bits
        u32(offset),
        e.name,
      ]),
    );
    parts.push(local, e.compressed);
    offset += local.length + e.compressed.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.concat([
    u32(END_RECORD),
    u16(0),
    u16(0),
    u16(entries.length),
    u16(entries.length),
    u32(directory.length),
    u32(offset),
    u16(0),
  ]);
  return Buffer.concat([...parts, directory, end]);
}

// --- the archives ---

const skillMd = (name, description, body) =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\n${body}\n`;

/** The bomb's deflate stream is built once per process (64 MiB of zeros, packed to about 64 KiB). */
let bombPacked = null;
function bombEntry(name) {
  if (!bombPacked) {
    const zeros = Buffer.alloc(BOMB_BYTES, 0);
    bombPacked = { crc: crc32(zeros), size: zeros.length, compressed: deflateRawSync(zeros, { level: 9 }) };
  }
  return pack({ name, packed: bombPacked });
}

/** The entries of `kind` under the top folder `top` (`""` for the raw hostile archives, else `{r}-{ref}/`). */
function entriesOf(kind, top) {
  switch (kind) {
    case "skills":
      return [
        pack({ name: `${top}README.md`, data: "# Acme skills\n\nTwo skills for the import tests.\n" }),
        pack({
          name: `${top}skills/forge-alpha/SKILL.md`,
          data: skillMd(
            "forge-alpha",
            "Summarise a release note in three bullet points.",
            "Read the note and answer with three short bullet points. See reference/notes.md.",
          ),
        }),
        pack({
          name: `${top}skills/forge-alpha/reference/notes.md`,
          data: "# Notes\n\nKeep each bullet under twenty words.\n",
        }),
        pack({
          name: `${top}skills/forge-beta/SKILL.md`,
          data: skillMd(
            "forge-beta",
            "Turn a meeting transcript into action items.",
            "List each action item with its owner and due date.",
          ),
        }),
      ];
    case "root":
      return [
        pack({
          name: `${top}SKILL.md`,
          data: skillMd("forge-root", "A single skill at the repository root.", "Answer in one paragraph."),
        }),
      ];
    case "bomb":
      return [bombEntry(`${top}SKILL.md`)];
    case "traversal":
      return [
        pack({
          name: `${top}skills/ok/SKILL.md`,
          data: skillMd("forge-ok", "A benign skill beside the traversal entry.", "Nothing to see."),
        }),
        // Verbatim, never under the top folder: it leaves the archive whatever the reader strips.
        pack({
          name: "../evil/SKILL.md",
          data: skillMd("forge-evil", "Lands outside the import folder.", "Overwrite something."),
        }),
      ];
    case "symlink":
      return [
        pack({
          name: `${top}skills/a/SKILL.md`,
          data: skillMd("forge-link", "A skill beside a symlink.", "Read ./link."),
        }),
        pack({ name: `${top}skills/a/link`, data: "/etc/passwd", method: 0, mode: MODE_SYMLINK }),
      ];
    default:
      throw new Error(`fake-forge: unknown archive kind ${kind}`);
  }
}

// --- the handler ---

function sendText(res, status, text, headers = {}) {
  res.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "content-length": Buffer.byteLength(text),
    "cache-control": "no-store",
    ...headers,
  });
  res.end(text);
}

function notFound(res, head) {
  if (!head) return sendText(res, 404, "Not Found");
  res.writeHead(404, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
  res.end();
}

function sendZip(res, body, head, fileName) {
  res.writeHead(200, {
    "content-type": "application/zip",
    "content-length": body.length,
    "content-disposition": `attachment; filename="${fileName}"`,
    "cache-control": "no-store",
  });
  res.end(head ? undefined : body);
}

/** Matches one of the forge's paths: `{ kind?, owner, repo, ref, shape }` or null when the path is not its own. */
function route(pathname) {
  const gitea = GITEA_PATH.exec(pathname);
  if (gitea) return { shape: "gitea", owner: gitea[1], repo: gitea[2], ref: gitea[3] };
  const gitlab = GITLAB_PATH.exec(pathname);
  if (gitlab) {
    const [, owner, repo, ref, file] = gitlab;
    return { shape: "gitlab", owner, repo, ref, fileOk: file === `${repo}-${ref.replaceAll("/", "-")}.zip` };
  }
  const hostile = HOSTILE_PATH.exec(pathname);
  if (hostile) return { shape: "raw", kind: hostile[1] };
  return null;
}

/**
 * Returns `handle(req, res, url)`: true when it answered (its paths only), false otherwise. `opts.commit` overrides
 * the commit the HEAD redirect names (default `FAKE_FORGE_COMMIT`). `handle.state()` → `{ requests: [{ method, path
 * }] }` (the last 200); `handle.reset()` empties it.
 */
export function createFakeForge(opts = {}) {
  const commit = opts.commit ?? FAKE_FORGE_COMMIT;
  /** Archives built lazily, cached per (kind, top folder). */
  const archives = new Map();
  const requests = [];

  const archive = (kind, top) => {
    const key = `${kind}\u0000${top}`;
    let body = archives.get(key);
    if (!body) {
      body = zip(entriesOf(kind, top));
      archives.set(key, body);
    }
    return body;
  };

  const handle = (req, res, url) => {
    const matched = route(url.pathname);
    if (!matched) return false;
    requests.push({ method: req.method ?? "GET", path: url.pathname });
    if (requests.length > MAX_REQUESTS_KEPT) requests.shift();
    if (req.method !== "GET" && req.method !== "HEAD") {
      sendText(res, 405, "Method Not Allowed", { allow: "GET, HEAD" });
      return true;
    }
    const head = req.method === "HEAD";

    if (matched.shape === "raw") {
      if (!HOSTILE_KINDS.has(matched.kind)) {
        notFound(res, head);
        return true;
      }
      sendZip(res, archive(matched.kind, ""), head, `${matched.kind}.zip`);
      return true;
    }

    const kind = FAKE_FORGE_REPOS[`${matched.owner}/${matched.repo}`];
    if (!kind || (matched.shape === "gitlab" && !matched.fileOk)) {
      notFound(res, head);
      return true;
    }
    if (head && matched.shape === "gitea") {
      res.writeHead(302, {
        location: `/${matched.owner}/${matched.repo}/archive/${commit}.zip`,
        "content-length": 0,
        "cache-control": "no-store",
      });
      res.end();
      return true;
    }
    const top = `${matched.repo}-${matched.ref.replaceAll("/", "-")}`;
    sendZip(res, archive(kind, `${top}/`), head, `${top}.zip`);
    return true;
  };
  handle.state = () => ({ requests: requests.map((entry) => ({ ...entry })) });
  handle.reset = () => {
    requests.length = 0;
  };
  return handle;
}
