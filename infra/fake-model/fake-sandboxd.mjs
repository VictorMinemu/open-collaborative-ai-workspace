// The in-memory sandboxd (Phase 07.8-05, P-13): every shell, file and browser operation of `SANDBOXD_ROUTES`
// (packages/contracts/src/sandboxd-protocol.ts) over a per-bot workspace and per-bot browser contexts kept in memory, so
// the API's integration tests and the e2e harness (08) never need Docker. Dependency-free; every answer has the contract's shape (the API's client
// parses each one with the contract). It never logs or stores request bodies beyond the workspace itself, and its
// counters hold call counts per op and per organization only.
//
// The exec interpreter is deliberately tiny: `sh -c "<a> && <b>; <c>"`, `echo`, `cat`, `ls`, `id -u`, `env`,
// `sleep N`, `exit N`, `true`, `false`, and `>` / `>>` into the workspace. Anything else exits 127. A command that
// sleeps past its yield answers `running` with a process id; when its time passes (or a poll or kill ends it) it emits
// one `process` event (exited with its exit code, or killed), like sandboxd (07.17.1.1.2-11).
//
// The browser (07.8-08) mirrors infra/sandbox/browser/agent.mjs over a two-page fake site: `https://<host>/…` shows a
// sign-in form (Email, a redacted Password, Sign in, an Export link to evil.fake.test, a Download link) or, once signed
// in, a dashboard. Snapshots carry only redacted values; frames are the JPEG fixtures of 07
// (fixtures/sandbox/frames, read lazily) at ≤ 8 fps per subscriber in the contract framing; takeover input is counted
// by event type and dropped at once; a site-locked context blocks and reports navigations to another host unless the op
// carries `allowCrossSite` (D-13). Nothing a page or a person types is stored, logged or counted beyond its type.
//
// Test controls (no token): POST /__control/down | /__control/up | /__control/reset | /__control/emit (an event body),
// GET /__control/stats; browser: POST /__control/browser/leak (the next snapshot carries OCW-SENTINEL-PW-5521 on a
// redacted node, to prove the API's second pass), /__control/browser/signed-in {contextId} (the context's site is
// signed in), /__control/browser/at {contextId, host, signedIn?} (ADR-0172: where the page is now),
// /__control/browser/pre-cookie {contextId, name?, value?, host?} (07.8-28: the site sets a cookie that is no sign-in,
// e.g. a consent or CSRF cookie, carried by every export), /__control/browser/fail-lock (07.8-28: the next contextLock
// answers 500 internal), /__control/browser/site-data {text} (07.8-28: every signed-in page shows that text to the
// bot), /__control/browser/event {target, contextId, event: crashed|closed|focus_sensitive|download}
// (focus_sensitive also writes the control `{kind: "focus", sensitive: true}` on the context's open frame streams),
// /__control/browser/delay {op, ms} (the next call of that context op answers only after `ms`, ≤ 10 s, while the page's
// frame streams keep running: it holds a privacy transition open, e.g. the hand back's `contextLock`; `browserEnsure` and
// `ensure` are a slow cold start, which completes even when the caller stopped waiting, like sandboxd's; with
// `after: true` the op runs at once and only its answer waits, e.g. a `contextClose` whose frame streams and `closed`
// event go out before the caller hears back, as with the real broker).
//
// Files (07.25-04, D-09, D-27, D-31, D-38): `filesSha` hashes the stored bytes, `filesMove` renames a file or a folder
// with its content and never over an existing entry (409 `target_exists`), and `filesWrite` with `ifSha` replaces the
// file only when its bytes still hash to it (409 `version_conflict`, the content kept); like the other files ops they
// work whatever the sandbox's state. Control: POST /__control/files/old-helper {old: boolean} — while `old` is true,
// `filesSha`, `filesMove` and conditional writes answer 503 `update_pending`, like sandboxd over an sbx whose image
// predates the helper's new commands; `/__control/reset` clears it.
//
// Files are bytes (07.25-19): every op stores and returns exactly the bytes it was given (`filesWrite` decodes base64,
// upload and import keep the decoded bytes, `filesDownload` answers them as base64 with their byte length) and
// `filesRead` answers `utf8` for valid UTF-8 without NUL, else `base64`, like sandboxd. Control: POST
// /__control/files/seed {target, files: [{path, base64}]} → {sizes}: writes every file in one call (all or nothing,
// overwrite), leaves the sandbox running and gives an organization without a policy the permissive version 0.
//
// Like sandboxd, it holds no default policy: until the API pushes an organization's policy, `ensure`, `restart`,
// `exec`, the browser context ops and the package ops (they would start or run a container) and `filesWrite`,
// `filesUpload`, `filesImport` and `filesMove` (they change the workspace; sandboxd's `policy` gate)
// answer 409 `policy_missing`; with `killed` pushed, the first three answer 409 `killed`. A push older than the held
// one (lower `version`) is ignored.
//
// Packages (07.8-18, P-12): `packageReview` resolves a deterministic tree per (source, name, version): the package and
// one dependency (`<name>-dep@1.0.0`; ClawHub is a single tarball), npm `sha512-` or `sha256:` integrity, a lockfile and
// `treeSha256` over the contract's canonical entries. `packageInstall` installs per bot only when the request's lockfile
// and `treeSha256` match the current tree (`tree_changed` otherwise; a moved top artifact is `digest_mismatch`);
// `packageRemove` forgets the ids. Controls: POST /__control/packages/set {source, name, version, topChanged?,
// depChanged?, sha1?, badTreeHash?, license?, hasInstallScript?, publisher?}; a name starting `ocw-missing` is 404.
//
// `POST /__control/reboot` is a sandboxd restart: a new boot id, an empty feed and no policy, while the sandboxes
// (Docker's objects) survive.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";

const SANDBOX_USER_ID = 10001;
const OUTPUT_TAIL_BYTES = 16_384;
const MAX_BODY_BYTES = 80 * 1024 * 1024;
const ENV_LINES = ["HOME=/workspace", "PATH=/usr/local/bin:/usr/bin:/bin", "USER=sandbox", "PWD=/workspace"];

const LEAK_SENTINEL = "OCW-SENTINEL-PW-5521";
const REDACTED = "[redacted]";
const FRAME_INTERVAL_MS = 125; // 8 fps
const FRAME_FILES = ["logged-out", "login-form", "typing", "signed-in"];
const FRAMES_DIR = new URL("./fixtures/sandbox/frames/", import.meta.url);
const DOWNLOAD_BYTES = Buffer.from("id,amount\n1,1250\n", "utf8");
const EXPORT_HOST = "evil.fake.test";
// The egress proxy refuses this host (07.8-13: the agent maps the proxy's refusal of a plain-http page to
// `navigation_refused`, sandboxd answers 422): the context stays where it was.
const REFUSED_HOST = "refused.fake.test";
const BROWSER_EVENTS = new Set(["crashed", "closed", "focus_sensitive", "download"]);

/** Ops that start or run a container: no policy → policy_missing; a killed organization → killed. */
const RUN_OPS = new Set([
  "ensure",
  "restart",
  "exec",
  // Browser ops start or drive a browser container (sandboxd's POLICY_GATE "run").
  "contextOpen",
  "contextNavigate",
  "contextSnapshot",
  "contextAct",
  "contextScreenshot",
  "contextWait",
  "contextHold",
  "contextTakeover",
  "contextPrivate",
  "contextSignIn",
  "contextResize",
  "contextInput",
  "contextFile",
  // Package runs start review and installer containers (sandboxd's POLICY_GATE "run", 07.8-17).
  "packageReview",
  "packageInstall",
  "packageRemove",
]);
/** Ops that change the workspace (sandboxd's `policy` gate): no policy → policy_missing. */
const QUOTA_OPS = new Set(["filesWrite", "filesUpload", "filesImport", "filesMove", "snapRestore"]);

/** Route path → op name (the counters' keys). */
const OPS = {
  "GET /v1/info": "info",
  "POST /v1/sandboxes/ensure": "ensure",
  "POST /v1/sandboxes/exec": "exec",
  "POST /v1/sandboxes/process": "process",
  "POST /v1/sandboxes/stop": "stop",
  "POST /v1/sandboxes/restart": "restart",
  "POST /v1/sandboxes/kill": "kill",
  "POST /v1/orgs/kill": "killOrg",
  "POST /v1/sandboxes/purge": "purge",
  "POST /v1/usage": "usage",
  "POST /v1/policy": "policy",
  "POST /v1/files/list": "filesList",
  "POST /v1/files/stat": "filesStat",
  "POST /v1/files/read": "filesRead",
  "POST /v1/files/write": "filesWrite",
  "POST /v1/files/delete": "filesDelete",
  "POST /v1/files/upload": "filesUpload",
  "POST /v1/files/download": "filesDownload",
  "POST /v1/files/import": "filesImport",
  "POST /v1/files/sha": "filesSha",
  "POST /v1/files/move": "filesMove",
  "POST /v1/convert": "convert",
  "POST /v1/files/chunk": "filesChunk",
  "POST /v1/snap/turns": "snapTurns",
  "POST /v1/snap/changes": "snapChanges",
  "POST /v1/snap/read": "snapRead",
  "POST /v1/snap/restore": "snapRestore",
  "GET /v1/events": "events",
  "POST /v1/browsers/ensure": "browserEnsure",
  "POST /v1/browsers/contexts/open": "contextOpen",
  "POST /v1/browsers/contexts/navigate": "contextNavigate",
  "POST /v1/browsers/contexts/snapshot": "contextSnapshot",
  "POST /v1/browsers/contexts/act": "contextAct",
  "POST /v1/browsers/contexts/screenshot": "contextScreenshot",
  "POST /v1/browsers/contexts/wait": "contextWait",
  "POST /v1/browsers/contexts/export-state": "contextExportState",
  "POST /v1/browsers/contexts/close": "contextClose",
  "POST /v1/browsers/contexts/hold": "contextHold",
  "POST /v1/browsers/contexts/lock": "contextLock",
  "POST /v1/browsers/contexts/takeover": "contextTakeover",
  "POST /v1/browsers/contexts/private": "contextPrivate",
  "POST /v1/browsers/contexts/signin": "contextSignIn",
  "POST /v1/browsers/contexts/resize": "contextResize",
  "GET /v1/browsers/contexts/frames": "contextFrames",
  "POST /v1/browsers/contexts/input": "contextInput",
  "POST /v1/browsers/contexts/download": "contextDownload",
  "POST /v1/browsers/contexts/file": "contextFile",
  "POST /v1/packages/review": "packageReview",
  "POST /v1/packages/install": "packageInstall",
  "POST /v1/packages/remove": "packageRemove",
};

/** The JPEG fixtures, read once on first use. */
let frameCache = null;
async function frameFixtures() {
  frameCache ??= Object.fromEntries(
    await Promise.all(FRAME_FILES.map(async (n) => [n, await readFile(new URL(`${n}.jpg`, FRAMES_DIR))])),
  );
  return frameCache;
}

/** One frame in the contract framing: 4-byte big-endian payload length, 1-byte type (0 JPEG, 1 JSON control). */
function encodeFrame(type, payload) {
  const out = Buffer.alloc(5 + payload.length);
  out.writeUInt32BE(payload.length, 0);
  out[4] = type;
  payload.copy(out, 5);
  return out;
}

/** `host` or `host:port` of an http(s) URL, lower case; null when it is not one. */
function hostOfUrl(value) {
  if (typeof value !== "string" || value.length > 2000) return null;
  try {
    const u = new URL(value);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    return u.host.toLowerCase();
  } catch {
    return null;
  }
}

class OpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const invalid = (what) => new OpError(400, "invalid_request", `invalid ${what}`);

function send(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(new OpError(413, "too_large", "body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(invalid("json"));
      }
    });
    req.on("error", reject);
  });
}

const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function targetOf(body) {
  const t = body?.target;
  if (!isObject(t) || !UUID.test(String(t.orgId)) || !UUID.test(String(t.agentId))) throw invalid("target");
  return { orgId: t.orgId, agentId: t.agentId };
}

/** A workspace-relative path (the contract's `SandboxRelativePath`); "" is the root unless `file` is set. */
function pathOf(value, { file = false } = {}) {
  if (typeof value !== "string" || value.length > 1024) throw invalid("path");
  if (value === "") {
    if (file) throw new OpError(422, "invalid_path", "a file path is required");
    return "";
  }
  if (value.startsWith("/") || value.includes("\\") || value.includes("\u0000")) {
    throw new OpError(422, "invalid_path", "invalid path");
  }
  for (const seg of value.split("/")) {
    if (seg === "" || seg === "." || seg === "..") throw new OpError(422, "invalid_path", "invalid path");
  }
  return value;
}

const utf8Strict = new TextDecoder("utf-8", { fatal: true });

/** Like sandboxd's `asText`: valid UTF-8 without NUL is text; anything else goes as base64 (null). */
function asText(bytes) {
  if (bytes.includes(0)) return null;
  try {
    return utf8Strict.decode(bytes);
  } catch {
    return null;
  }
}

/** The last `max` bytes of `text`, cut on a character boundary. */
function tail(text, max = OUTPUT_TAIL_BYTES) {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= max) return { text, cut: false };
  let start = bytes.length - max;
  while (start < bytes.length && ((bytes[start] ?? 0) & 0xc0) === 0x80) start += 1;
  return { text: bytes.subarray(start).toString("utf8"), cut: true };
}

/** Splits a shell line into commands joined by `&&` or `;` (quotes respected), each with its operator. */
function splitScript(script) {
  const out = [];
  let cur = "";
  let quote = null;
  for (let i = 0; i < script.length; i += 1) {
    const ch = script[i];
    if (quote) {
      if (ch === quote) quote = null;
      cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "&" && script[i + 1] === "&") {
      out.push({ text: cur, next: "&&" });
      cur = "";
      i += 1;
      continue;
    }
    if (ch === ";") {
      out.push({ text: cur, next: ";" });
      cur = "";
      continue;
    }
    cur += ch;
  }
  out.push({ text: cur, next: null });
  return out.filter((c) => c.text.trim().length > 0);
}

/** Words of one command (single and double quotes, no expansion). */
function words(text) {
  const out = [];
  let cur = "";
  let quote = null;
  let has = false;
  for (const ch of text) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      has = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (has || cur) out.push(cur);
      cur = "";
      has = false;
      continue;
    }
    cur += ch;
  }
  if (has || cur) out.push(cur);
  return out;
}

export function createFakeSandboxd(opts = {}) {
  const token = opts.token ?? "fake-sandboxd-token-0123456789abcdef0123";
  const namespace = opts.namespace ?? "ocw-fake";
  let down = false;
  let bootId = randomUUID();
  /** `${org}/${agent}` → { target, state, startedAt, lastActiveAt, files: Map<path, {bytes: Buffer, modifiedAt}>, dirs: Set } */
  let sandboxes = new Map();
  /**
   * process id → { key, target, endsAt, result, started, reported }: a command answered `running`. `reported` once its
   * one `process` event went out (07.17.1.1.2-11).
   */
  let processes = new Map();
  let events = [];
  let seq = 0;
  let policies = new Map();
  let waiters = [];
  let calls = {};
  let orgCalls = {};
  /** `${org}/${agent}` → the bot's `brw` state ("running" | "killed"). */
  let browsers = new Map();
  /** context id → the context (see `openContext`). */
  let contexts = new Map();
  /** frame subscribers to end on reset or close: Set<() => void>. */
  let streams = new Set();
  let leakNext = false;
  /** ADR-0152: the scripted sign-ins by host, the session values the fake sites gave, and those they forgot. */
  let flows = new Map();
  let issued = new Set(["fake-signed-in"]);
  let expired = new Set();
  let failLockNext = false;
  /** 07.25-04: the bot's sbx runs an image whose helper lacks `sha`, `mv` and `overwrite-if` (`/__control/files/old-helper`). */
  let oldHelper = false;
  let convertRefusal = null;
  /**
   * op → { ms, after }: the next call of that context op waits this long before it runs, or (after) between running and
   * answering (`/__control/browser/delay`).
   */
  let delayNext = new Map();
  // One scoped response can wait for an assertion on the real API's in-flight activity. No tool input is kept.
  let activityHold = null;
  /** 07.8-28: text every signed-in page shows (`/__control/browser/site-data {text}`), null for none. */
  let siteData = null;
  /** `${source}/${name}@${version}` → the registry controls of that release. */
  let packageSpecs = new Map();
  /** `${org}/${agent}` → Map<package id, { name, version }>: what each bot's packages volume holds. */
  let installs = new Map();

  const keyOf = (t) => `${t.orgId}/${t.agentId}`;
  const now = () => new Date().toISOString();

  function count(op, orgId) {
    calls[op] = (calls[op] ?? 0) + 1;
    if (orgId) {
      orgCalls[orgId] ??= {};
      orgCalls[orgId][op] = (orgCalls[orgId][op] ?? 0) + 1;
    }
  }

  function boxOf(target, { create = false } = {}) {
    let box = sandboxes.get(keyOf(target));
    if (!box && create) {
      box = {
        target,
        state: "absent",
        startedAt: null,
        lastActiveAt: null,
        files: new Map(),
        snapshots: new Map(),
        dirs: new Set(),
      };
      sandboxes.set(keyOf(target), box);
    }
    return box ?? null;
  }

  function running(target) {
    const box = boxOf(target);
    if (!box || box.state === "absent") throw new OpError(404, "not_found", "no sandbox for this bot");
    if (box.state !== "running") throw new OpError(409, "killed", "the sandbox is stopped");
    return box;
  }

  const statusOf = (box) => ({
    target: box.target,
    state: box.state,
    runtime: box.state === "absent" ? null : "gvisor",
    diskBytes: diskOf(box),
    startedAt: box.startedAt,
    lastActiveAt: box.lastActiveAt,
  });

  function diskOf(box) {
    let n = 0;
    for (const f of box.files.values()) n += f.bytes.length;
    return n;
  }

  function pushEvent(ev) {
    seq += 1;
    events.push({ ...ev, seq, at: now() });
    if (events.length > 500) events = events.slice(-500);
    const ready = waiters;
    waiters = [];
    for (const w of ready) w();
  }

  // ---------------------------------------------------------------- workspace helpers

  function parentsOf(path) {
    const parts = path.split("/");
    const out = [];
    for (let i = 1; i < parts.length; i += 1) out.push(parts.slice(0, i).join("/"));
    return out;
  }

  /** Stores `bytes` (a Buffer) at `path`; `append` concatenates bytes. Returns the stored length. */
  function writeFile(box, path, bytes, mode) {
    if (box.dirs.has(path)) throw new OpError(422, "invalid_path", "a folder is there");
    const existing = box.files.get(path);
    if (mode === "create" && existing) throw new OpError(409, "exists", "the file exists");
    for (const dir of parentsOf(path)) {
      if (box.files.has(dir)) throw new OpError(422, "invalid_path", "a file is in the way");
      box.dirs.add(dir);
    }
    const next = mode === "append" && existing ? Buffer.concat([existing.bytes, bytes]) : Buffer.from(bytes);
    box.files.set(path, { bytes: next, modifiedAt: now() });
    return next.length;
  }

  const sha256Of = (bytes) => createHash("sha256").update(bytes).digest("hex");
  const updatePending = () =>
    new OpError(503, "update_pending", "the sandbox image is updating; try again shortly");

  /** A file or a folder with everything under it moves; never over an existing entry, never into its own subtree. */
  function movePath(box, from, to) {
    const isDir = box.dirs.has(from);
    if (!isDir && !box.files.has(from)) throw new OpError(404, "not_found", "no such file or folder");
    if (to.startsWith(`${from}/`)) throw new OpError(422, "invalid_path", "a folder cannot move into itself");
    const parent = to.includes("/") ? to.slice(0, to.lastIndexOf("/")) : "";
    if (parent !== "" && box.files.has(parent))
      throw new OpError(422, "invalid_path", "a file is in the way");
    if (parent !== "" && !box.dirs.has(parent)) throw new OpError(404, "not_found", "no such folder");
    if (box.files.has(to) || box.dirs.has(to))
      throw new OpError(409, "target_exists", "an entry with that name exists");
    if (!isDir) {
      box.files.set(to, box.files.get(from));
      box.files.delete(from);
      return;
    }
    const prefix = `${from}/`;
    for (const [p, f] of [...box.files]) {
      if (!p.startsWith(prefix)) continue;
      box.files.delete(p);
      box.files.set(`${to}/${p.slice(prefix.length)}`, f);
    }
    for (const d of [...box.dirs]) {
      if (d !== from && !d.startsWith(prefix)) continue;
      box.dirs.delete(d);
      box.dirs.add(d === from ? to : `${to}/${d.slice(prefix.length)}`);
    }
  }

  function entriesOf(box, dir) {
    const prefix = dir === "" ? "" : `${dir}/`;
    const names = new Map();
    for (const [p, f] of box.files) {
      if (!p.startsWith(prefix)) continue;
      const rest = p.slice(prefix.length);
      if (rest.includes("/")) continue;
      names.set(rest, { kind: "file", size: f.bytes.length, modifiedAt: f.modifiedAt });
    }
    for (const d of box.dirs) {
      if (!d.startsWith(prefix)) continue;
      const rest = d.slice(prefix.length);
      if (rest === "" || rest.includes("/")) continue;
      names.set(rest, { kind: "dir", size: null, modifiedAt: box.startedAt ?? now() });
    }
    return [...names]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([name, e]) => ({
        path: `${prefix}${name}`,
        name,
        kind: e.kind,
        size: e.size,
        modifiedAt: e.modifiedAt,
        hidden: name.startsWith("."),
      }));
  }

  function removePath(box, path, recursive) {
    if (box.files.delete(path)) return 1;
    if (!box.dirs.has(path)) throw new OpError(404, "not_found", "no such file or folder");
    const prefix = `${path}/`;
    const inside = [...box.files.keys()].filter((p) => p.startsWith(prefix));
    const dirs = [...box.dirs].filter((d) => d.startsWith(prefix));
    if (!recursive && inside.length + dirs.length > 0)
      throw new OpError(409, "busy", "the folder is not empty");
    for (const p of inside) box.files.delete(p);
    for (const d of dirs) box.dirs.delete(d);
    box.dirs.delete(path);
    return inside.length + dirs.length + 1;
  }

  // ---------------------------------------------------------------- the interpreter

  /** One command's words → { code, out, err, sleepMs }. */
  function runCommand(box, argv) {
    let redirect = null;
    const args = [];
    for (let i = 0; i < argv.length; i += 1) {
      const w = argv[i];
      if ((w === ">" || w === ">>") && i + 1 < argv.length) {
        redirect = { path: argv[i + 1], append: w === ">>" };
        i += 1;
        continue;
      }
      args.push(w);
    }
    const [prog, ...rest] = args;
    let result;
    switch (prog) {
      case "echo":
        result = { code: 0, out: `${rest.join(" ")}\n`, err: "" };
        break;
      case "true":
        result = { code: 0, out: "", err: "" };
        break;
      case "false":
        result = { code: 1, out: "", err: "" };
        break;
      case "cat": {
        let out = "";
        let err = "";
        let code = 0;
        for (const p of rest) {
          const f = box.files.get(p);
          if (f) out += f.bytes.toString("utf8");
          else {
            err += `cat: ${p}: No such file or directory\n`;
            code = 1;
          }
        }
        result = { code, out, err };
        break;
      }
      case "ls": {
        const dir = rest.find((r) => !r.startsWith("-")) ?? "";
        if (dir !== "" && !box.dirs.has(dir)) {
          result = { code: 2, out: "", err: `ls: cannot access '${dir}': No such file or directory\n` };
          break;
        }
        const names = entriesOf(box, dir)
          .filter((e) => !e.hidden || rest.includes("-a"))
          .map((e) => e.name);
        result = { code: 0, out: names.length > 0 ? `${names.join("\n")}\n` : "", err: "" };
        break;
      }
      case "id":
        result =
          rest[0] === "-u"
            ? { code: 0, out: `${SANDBOX_USER_ID}\n`, err: "" }
            : { code: 0, out: `uid=${SANDBOX_USER_ID}(sandbox) gid=${SANDBOX_USER_ID}(sandbox)\n`, err: "" };
        break;
      case "env":
        result = { code: 0, out: `${ENV_LINES.join("\n")}\n`, err: "" };
        break;
      case "sleep": {
        const s = Number(rest[0] ?? "0");
        result = { code: 0, out: "", err: "", sleepMs: Number.isFinite(s) && s > 0 ? s * 1000 : 0 };
        break;
      }
      case "exit": {
        const n = Number.parseInt(rest[0] ?? "0", 10);
        result = { code: Number.isFinite(n) ? n & 255 : 2, out: "", err: "", exit: true };
        break;
      }
      default:
        result = { code: 127, out: "", err: `sh: ${prog}: not found\n` };
    }
    if (redirect) {
      try {
        const path = pathOf(redirect.path, { file: true });
        writeFile(box, path, Buffer.from(result.out, "utf8"), redirect.append ? "append" : "overwrite");
        result.out = "";
      } catch {
        result = { code: 1, out: "", err: `sh: cannot create ${redirect.path}\n` };
      }
    }
    return result;
  }

  function interpret(box, argv) {
    const lines =
      argv[0] === "sh" && argv[1] === "-c"
        ? splitScript(argv[2] ?? "").map((c) => ({ argv: words(c.text), next: c.next }))
        : [{ argv, next: null }];
    let out = "";
    let err = "";
    let code = 0;
    let sleepMs = 0;
    for (const line of lines) {
      if (line.argv.length === 0) continue;
      const r = runCommand(box, line.argv);
      out += r.out;
      err += r.err;
      code = r.code;
      sleepMs += r.sleepMs ?? 0;
      if (r.exit) break;
      if (line.next === "&&" && code !== 0) break;
    }
    return { code, out, err, sleepMs };
  }

  // ---------------------------------------------------------------- browser (07.8-08)

  function contextOf(body) {
    const target = targetOf(body);
    if (!UUID.test(String(body.contextId))) throw invalid("contextId");
    const ctx = contexts.get(body.contextId);
    // Another bot's context is no context: the owner labels must match, as in the real broker.
    if (!ctx || keyOf(ctx.target) !== keyOf(target)) {
      throw new OpError(404, "no_context", "no such browser context");
    }
    return ctx;
  }

  /** A bot operation on the page (not the person's takeover input). `looks`: one that may watch a sign-in (ADR-0188). */
  function botContext(body, looks = false) {
    const ctx = contextOf(body);
    if (ctx.takeover || (ctx.signingIn && !(looks && body.signIn === true)))
      throw new OpError(409, "paused", "a person is in control of this browser");
    return ctx;
  }

  /** ADR-0152: `host` belongs to the page's site, as the agent's `hostInSite`. */
  const inSite = (site, subdomains, host) =>
    host === site || (subdomains === true && host.endsWith(`.${site}`));

  /**
   * ADR-0188: what the fake site asks now. A host asks what a test scripted (`/__control/browser/flow`); any other one shows
   * an ordinary form that takes every answer. Null: it asks nothing.
   */
  function askedBy(ctx) {
    if (ctx.signedIn || !ctx.host) return null;
    const flow = flows.get(ctx.flowHost ?? ctx.host);
    const at = flow ? flow.steps[ctx.flowAt] : { kind: "credentials" };
    if (!at) return null;
    const kinds = {
      credentials: ["username", "password"],
      identifier: ["username"],
      password: ["password"],
      code: ["code"],
    };
    return { ...at, asks: kinds[at.kind] ?? [], options: at.options ?? [] };
  }
  const LABELS = { username: "Email or username", password: "Password", code: "6-digit code" };
  /** The page of a scripted step, as the bot reads it: `f-<field>`, `way-<n>` and `go` are its refs. */
  function askedPage(ctx, at) {
    const node = (ref, role, name, extra = {}) => ({
      ref,
      role,
      name,
      value: null,
      redacted: false,
      depth: 1,
      ...extra,
    });
    const nodes = [
      node("r1", "heading", at.title ?? "Sign in", { depth: 0 }),
      ...[ctx.wrong ?? at.says, at.hint, at.number].flatMap((t, i) =>
        t ? [node(`t${i}`, "StaticText", t)] : [],
      ),
      ...at.asks.map((id) =>
        node(`f-${id}`, "textbox", LABELS[id], {
          value: id === "username" ? "" : REDACTED,
          redacted: id !== "username",
          ...(id === "username" ? {} : { secret: true }),
        }),
      ),
      ...at.options.map((o, i) => node(`way-${i + 1}`, "button", o)),
      ...(at.asks.length > 0 ? [node("go", "button", "Continue")] : []),
    ];
    return { title: `Sign in — ${ctx.host}`, nodes, text: nodes.map((n) => n.name).join("\n") };
  }
  /** The site took the answer: its next step, or signed in with a session of its own. */
  function nextStep(ctx) {
    const flow = flows.get(ctx.flowHost ?? ctx.host);
    ctx.flowHost ??= ctx.host;
    ctx.flowAt += 1;
    ctx.wrong = null;
    const next = flow?.steps[ctx.flowAt];
    if (next?.host) ctx.host = next.host;
    if (next) return;
    ctx.signedIn = true;
    ctx.host = flow?.landing ?? ctx.flowHost;
    ctx.cookieValue = `fake-${randomBytes(9).toString("hex")}`;
    issued.add(ctx.cookieValue);
    ctx.cookieExpires = Math.floor(Date.now() / 1000) + 30 * 86_400;
    browserEvent(ctx, "navigated", { host: ctx.host });
  }

  const browserEvent = (ctx, event, extra = {}) =>
    pushEvent({ type: "browser", target: ctx.target, contextId: ctx.id, event, ...extra });

  /** The page the fake site shows at the context's location. */
  function pageOf(ctx) {
    if (!ctx.host) return { title: "", nodes: [], text: "" };
    if (ctx.host === EXPORT_HOST) {
      return {
        title: "Collected",
        nodes: [{ ref: "r1", role: "heading", name: "Collected", value: null, redacted: false, depth: 0 }],
        text: "Collected",
      };
    }
    if (ctx.signedIn) {
      return {
        title: `Dashboard — signed in at ${ctx.host}`,
        nodes: [
          { ref: "r1", role: "heading", name: "Dashboard", value: null, redacted: false, depth: 0 },
          { ref: "r2", role: "button", name: "Sign out", value: null, redacted: false, depth: 1 },
          { ref: "export-link", role: "link", name: "Export", value: null, redacted: false, depth: 1 },
          {
            ref: "download-link",
            role: "link",
            name: "Download report",
            value: null,
            redacted: false,
            depth: 1,
          },
          // 07.8-28: what the signed-in page shows the bot (`site-data`), e.g. a sentinel it then tries to send away.
          ...(siteData
            ? [{ ref: "r9", role: "cell", name: siteData, value: null, redacted: false, depth: 1 }]
            : []),
        ],
        text: `Dashboard\nSign out\nExport\nDownload report${siteData ? `\n${siteData}` : ""}`,
      };
    }
    if (flows.has(ctx.flowHost ?? ctx.host)) {
      const at = askedBy(ctx);
      return at ? askedPage(ctx, at) : { title: ctx.host, nodes: [], text: "" };
    }
    return {
      title: `Sign in — ${ctx.host}`,
      nodes: [
        { ref: "r1", role: "heading", name: "Sign in", value: null, redacted: false, depth: 0 },
        { ref: "r2", role: "textbox", name: "Email", value: "", redacted: false, depth: 1 },
        {
          ref: "r3",
          role: "textbox",
          name: "Password",
          value: REDACTED,
          redacted: true,
          secret: true,
          depth: 1,
        },
        { ref: "r4", role: "button", name: "Sign in", value: null, redacted: false, depth: 1 },
        { ref: "export-link", role: "link", name: "Export", value: null, redacted: false, depth: 1 },
        {
          ref: "download-link",
          role: "link",
          name: "Download report",
          value: null,
          redacted: false,
          depth: 1,
        },
      ],
      text: "Sign in\nEmail\nPassword [redacted]\nSign in\nExport\nDownload report",
    };
  }

  /**
   * Moves the context to `host` unless its site lock forbids it: a navigation to another host is blocked (the page
   * stays) and reported, except for the one op that carries `allowCrossSite` (D-13, P-18).
   */
  function go(ctx, host, allowCrossSite) {
    if (ctx.siteLock && !inSite(ctx.siteLock, ctx.siteLockSubdomains, host) && allowCrossSite !== true)
      return { host };
    // Past the lock only with the person's approval of that host.
    if (ctx.siteLock && allowCrossSite === true) ctx.sentTo = host;
    ctx.host = host;
    ctx.navigations += 1;
    browserEvent(ctx, "navigated", { host });
    return null;
  }

  function addDownload(ctx) {
    const token = randomBytes(18).toString("base64url");
    const ref = { name: "report.csv", size: DOWNLOAD_BYTES.length, token };
    ctx.downloads.set(token, ref);
    browserEvent(ctx, "download", { download: ref });
    return ref;
  }

  function closeContext(ctx, emit = true) {
    contexts.delete(ctx.id);
    for (const end of ctx.subscribers) end();
    if (emit) browserEvent(ctx, "closed");
  }

  function storageStateOf(ctx) {
    const host = ctx.siteLock ?? ctx.host;
    const pre =
      host && ctx.preCookies
        ? ctx.preCookies.map(({ host: of, ...c }) => ({
            ...c,
            domain: (of ?? host).split(":")[0],
            path: "/",
            expires: -1,
          }))
        : [];
    const cookies = [
      ...pre,
      ...(ctx.signedIn && host
        ? [
            host,
            // Past the lock (an approved visit), the page's own host has its cookies as well.
            ...(ctx.siteLock && ctx.host && !inSite(ctx.siteLock, ctx.siteLockSubdomains, ctx.host)
              ? [ctx.host]
              : []),
          ].map((h) => ({
            name: "fake_session",
            value: ctx.cookieValue ?? "fake-signed-in",
            domain: h.split(":")[0],
            path: "/",
            expires: ctx.cookieExpires ?? -1,
          }))
        : []),
    ];
    return JSON.stringify({ cookies, origins: [] });
  }

  async function frames(req, res, url) {
    const q = Object.fromEntries(url.searchParams);
    const ctx = contextOf({ target: { orgId: q.orgId, agentId: q.agentId }, contextId: q.contextId });
    if (ctx.privateGeneration) throw invalid("private");
    const fixtures = await frameFixtures();
    if (ctx.privateGeneration) throw invalid("private");
    res.writeHead(200, { "content-type": "application/octet-stream", "cache-control": "no-store" });
    const control = (msg) => res.write(encodeFrame(1, Buffer.from(JSON.stringify(msg), "utf8")));
    control({ kind: "size", width: ctx.viewport.width, height: ctx.viewport.height });
    const fixture = () =>
      ctx.signedIn
        ? fixtures["signed-in"]
        : ctx.takeover && Object.keys(ctx.inputs).length > 0
          ? fixtures.typing
          : ctx.host
            ? fixtures["login-form"]
            : fixtures["logged-out"];
    let ended = false;
    const timer = setInterval(() => {
      // Drop-on-slow, like the real screencast: skip a frame while the socket is still busy.
      if (!ctx.privateGeneration && !res.writableNeedDrain) res.write(encodeFrame(0, fixture()));
    }, FRAME_INTERVAL_MS);
    const end = () => {
      if (ended) return;
      ended = true;
      clearInterval(timer);
      ctx.subscribers.delete(end);
      ctx.controls?.delete(control);
      streams.delete(end);
      if (!res.writableEnded) {
        // A restart that forgot the context (`lost`) drops the stream without a word, like a dead broker.
        if (!contexts.has(ctx.id) && !ctx.lost) control({ kind: "closed" });
        res.end();
      }
    };
    ctx.subscribers.add(end);
    ctx.controls?.add(control);
    streams.add(end);
    req.on("close", end);
    res.on("close", end);
    res.write(encodeFrame(0, fixture()));
  }

  // ---------------------------------------------------------------- ops

  const execResult = (r, started, extra) => {
    const o = tail(r.out);
    const e = tail(r.err);
    return {
      ...extra,
      stdout: o.text,
      stderr: e.text,
      truncated: o.cut || e.cut,
      durationMs: Math.max(0, Date.now() - started),
    };
  };

  /**
   * 07.17.1.1.2-11 (D-03, PD-13): a command sandboxd answered `running` for ended (exited or killed): one `process`
   * event, ids and numbers only, never argv or output, at most once per command.
   */
  function reportProcess(processId, p, status, exitCode, endedAt) {
    if (p.reported) return;
    p.reported = true;
    pushEvent({
      type: "process",
      target: p.target,
      processId,
      status,
      exitCode,
      durationMs: Math.max(0, Math.round(endedAt - p.started)),
    });
  }

  /** Every background command whose time passed reports its end (on each events poll, and by its own timer). */
  function reapProcesses() {
    const t = Date.now();
    for (const [id, p] of processes) {
      if (!p.reported && t >= p.endsAt) reportProcess(id, p, "exited", p.result.code, p.endsAt);
    }
  }

  function exec(body) {
    const target = targetOf(body);
    if (!Array.isArray(body.argv) || body.argv.length === 0 || body.argv.length > 64) throw invalid("argv");
    if (!body.argv.every((a) => typeof a === "string" && a.length <= 8192) || body.argv[0] === "") {
      throw invalid("argv");
    }
    if ("env" in body) throw invalid("env");
    if (body.cwd !== undefined) pathOf(body.cwd);
    const yieldMs = Number.isInteger(body.yieldMs) ? body.yieldMs : 25_000;
    const box = running(target);
    const started = Date.now();
    box.lastActiveAt = now();
    const r = interpret(box, body.argv);
    if (r.sleepMs > yieldMs) {
      const processId = randomUUID().replaceAll("-", "").slice(0, 24);
      processes.set(processId, {
        key: keyOf(target),
        target: { orgId: target.orgId, agentId: target.agentId },
        endsAt: started + r.sleepMs,
        result: r,
        started,
        reported: false,
      });
      // The end is reported without anyone polling, like sandboxd's stream end (a waiting long poll wakes on it).
      setTimeout(reapProcesses, r.sleepMs + 1).unref?.();
      return execResult({ code: 0, out: "", err: "" }, started, { status: "running", processId });
    }
    return execResult(r, started, { status: "exited", exitCode: r.code });
  }

  function processOp(body) {
    const target = targetOf(body);
    const p = processes.get(body.processId);
    if (!p || p.key !== keyOf(target)) throw new OpError(404, "not_found", "no such process");
    if (body.action === "kill") {
      reportProcess(body.processId, p, "killed", 137, Date.now());
      processes.delete(body.processId);
      return execResult({ code: 137, out: "", err: "" }, p.started, { status: "exited", exitCode: 137 });
    }
    if (Date.now() < p.endsAt) {
      return execResult({ code: 0, out: "", err: "" }, p.started, {
        status: "running",
        processId: body.processId,
      });
    }
    reportProcess(body.processId, p, "exited", p.result.code, p.endsAt);
    processes.delete(body.processId);
    return execResult(p.result, p.started, { status: "exited", exitCode: p.result.code });
  }

  function setState(target, state, reason) {
    const box = boxOf(target);
    if (!box) return null;
    box.state = state;
    pushEvent({ type: "state", target, kind: "sbx", state, reason: reason ?? null });
    return box;
  }

  // ---------------------------------------------------------------- sandbox packages (07.8-18)

  const SOURCES = new Set(["npm", "pypi", "debian", "clawhub"]);
  const PKG_NAME = /^(@[a-z0-9][a-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._+-]*$/;
  const PKG_VERSION = /^[A-Za-z0-9][A-Za-z0-9.+:~_-]*$/;
  const hashOf = (algo, text) => createHash(algo).update(text).digest();
  const sha256Hex = (text) => hashOf("sha256", text).toString("hex");

  function coordsOf(body) {
    if (!SOURCES.has(body?.source)) throw invalid("source");
    if (typeof body.name !== "string" || body.name.length > 214 || !PKG_NAME.test(body.name))
      throw invalid("name");
    if (typeof body.version !== "string" || body.version.length > 128 || !PKG_VERSION.test(body.version)) {
      throw invalid("version");
    }
    return { source: body.source, name: body.name, version: body.version };
  }
  const specKey = (c) => `${c.source}/${c.name}@${c.version}`;

  /** The contract's `packageTreeCanonical`, restated (dependency-free). */
  function canonicalTree(entries) {
    const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
    const sorted = [...entries].sort(
      (x, y) => cmp(x.name, y.name) || cmp(x.version, y.version) || cmp(x.integrity, y.integrity),
    );
    return JSON.stringify(sorted.map((e) => ({ name: e.name, version: e.version, integrity: e.integrity })));
  }

  function integrityOf(source, seed, weak) {
    if (weak) return `sha1-${hashOf("sha1", seed).toString("base64")}`;
    return source === "npm"
      ? `sha512-${hashOf("sha512", seed).toString("base64")}`
      : `sha256:${sha256Hex(seed)}`;
  }

  /** The tree the fake registries serve now for these coordinates (`treeSha256` is the true hash of `entries`). */
  function treeOf(c) {
    const spec = packageSpecs.get(specKey(c)) ?? {};
    const top = `${specKey(c)}#top${spec.topChanged ? ":republished" : ""}`;
    const dep = `${specKey(c)}#dep${spec.depChanged ? ":republished" : ""}`;
    const entries = [{ name: c.name, version: c.version, integrity: integrityOf(c.source, top, false) }];
    if (c.source !== "clawhub") {
      entries.push({
        name: `fake-dep-${sha256Hex(c.name).slice(0, 8)}`,
        version: "1.0.0",
        integrity: integrityOf(c.source, dep, spec.sha1 === true),
      });
    }
    const lockfile = JSON.stringify({
      name: c.name,
      version: c.version,
      source: c.source,
      lockfileVersion: 3,
      packages: entries,
    });
    return { spec, sha256: sha256Hex(top), entries, lockfile, treeSha256: sha256Hex(canonicalTree(entries)) };
  }

  /** The tree a lockfile records (what an installer would install from it); [] when it is not one of ours. */
  function entriesOfLockfile(lockfile) {
    try {
      const parsed = JSON.parse(lockfile);
      if (!Array.isArray(parsed?.packages)) return [];
      return parsed.packages
        .filter((e) => isObject(e))
        .map((e) => ({
          name: String(e.name),
          version: String(e.version),
          integrity: String(e.integrity),
        }));
    } catch {
      return [];
    }
  }

  function packageReview(body) {
    const c = coordsOf(body);
    if (c.name.startsWith("ocw-missing")) throw new OpError(404, "not_found", "no such package or version");
    const t = treeOf(c);
    return {
      ...c,
      sha256: t.sha256,
      sizeBytes: 4096 + c.name.length,
      license: t.spec.license === undefined ? "MIT" : t.spec.license,
      publisher: t.spec.publisher === undefined ? "fake-publisher" : t.spec.publisher,
      hasInstallScript: t.spec.hasInstallScript === true,
      dependencyCount: t.entries.length - 1,
      treeSha256: t.spec.badTreeHash ? sha256Hex(`${t.treeSha256}:lie`) : t.treeSha256,
      entries: t.entries,
      lockfile: t.lockfile,
    };
  }

  function packageInstall(body) {
    const target = targetOf(body);
    if (!Array.isArray(body.packages) || body.packages.length === 0 || body.packages.length > 200) {
      throw invalid("packages");
    }
    const key = keyOf(target);
    const held = installs.get(key) ?? new Map();
    const results = body.packages.map((p) => {
      if (!isObject(p) || !UUID.test(String(p.id)) || typeof p.lockfile !== "string")
        throw invalid("package");
      const c = coordsOf(p);
      const now = treeOf(c);
      const recordedEntries = entriesOfLockfile(p.lockfile);
      // Like sandboxd (07.8-17): nothing pinned by sha1 is ever installed.
      if (recordedEntries.some((e) => !/^(sha512-|sha256:)/.test(e.integrity))) {
        return {
          id: p.id,
          status: "failed",
          detail: "a dependency is pinned by sha1 only; it cannot be installed (review it again)",
        };
      }
      const recorded = sha256Hex(canonicalTree(recordedEntries));
      // Like `npm ci` over the recorded lockfile, then the recomputed hash (P-12): nothing is written on a mismatch.
      if (recorded !== p.treeSha256)
        return { id: p.id, status: "failed", detail: "tree changed", code: "tree_changed" };
      if (now.sha256 !== p.sha256) {
        return { id: p.id, status: "failed", detail: "digest mismatch", code: "digest_mismatch" };
      }
      if (now.treeSha256 !== p.treeSha256) {
        return { id: p.id, status: "failed", detail: "tree changed", code: "tree_changed" };
      }
      held.set(p.id, { name: c.name, version: c.version });
      return { id: p.id, status: "installed", detail: "installed" };
    });
    installs.set(key, held);
    return { results };
  }

  function packageRemove(body) {
    const target = targetOf(body);
    if (!Array.isArray(body.ids) || body.ids.length === 0 || body.ids.length > 200) throw invalid("ids");
    const held = installs.get(keyOf(target));
    let removed = 0;
    for (const id of body.ids) if (held?.delete(id)) removed += 1;
    return { removed };
  }

  function keepForTurn(op, body) {
    const box = boxOf(targetOf(body), { create: true });
    const record = box.snapshots.get(body.turnId) ?? {
      eventId: body.turnId,
      createdAt: now(),
      initial: new Map(),
      scan: false,
    };
    box.snapshots.set(body.turnId, record);
    if (box.snapshots.size > 30) box.snapshots.delete(box.snapshots.keys().next().value);
    record.changes = null;
    if (record.scan) return;
    function keep(path) {
      if (!record.initial.has(path)) record.initial.set(path, box.files.get(path));
    }
    if (op === "exec") {
      record.scan = true;
      for (const path of box.files.keys()) keep(path);
    } else
      for (const path of op === "filesMove" ? [body.from, body.to] : [body.path]) {
        keep(path);
        for (const name of box.files.keys()) if (name.startsWith(path + "/")) keep(name);
      }
  }
  function changesIn(box, record) {
    if (record.changes) return record.changes;
    const paths = new Set([...record.initial.keys(), ...(record.scan ? box.files.keys() : [])]);
    const changes = [];
    for (const path of paths) {
      const prev = record.initial.get(path)?.bytes;
      const next = box.files.get(path)?.bytes;
      if ((prev?.equals(next ?? Buffer.alloc(0)) && next) || (!prev && !next)) continue;
      changes.push({
        path,
        kind: !prev ? "added" : !next ? "deleted" : "modified",
        hasCopy: !!prev && prev.length <= 1024 * 1024,
        before: prev?.length,
        after: next?.length,
        sha256: next ? sha256Of(next) : null,
      });
    }
    record.changes = changes;
    return changes;
  }
  function snapshots(op, body) {
    if (oldHelper) throw updatePending();
    const box = boxOf(targetOf(body));
    if (op === "snapTurns") {
      const turns = [];
      for (const record of [...(box?.snapshots.values() ?? [])].reverse()) {
        const changes = changesIn(box, record);
        if (changes.length && (!body.path || changes.some((c) => c.path === body.path)))
          turns.push({
            eventId: record.eventId,
            createdAt: record.createdAt,
            count: changes.length,
            change: body.path ? changes.find((c) => c.path === body.path) : undefined,
          });
      }
      return { turns };
    }
    const record = box?.snapshots.get(body.turnId);
    if (!record) {
      if (op === "snapChanges") return { expired: true, changes: [] };
      throw new OpError(404, "turn_not_found", "the turn expired");
    }
    const changes = changesIn(box, record);
    if (op === "snapChanges") return { expired: false, changes };
    const prior = (path) => {
      if (!changes.some((c) => c.path === path && c.hasCopy))
        throw new OpError(409, "no_copy", "no prior copy");
      return record.initial.get(path).bytes;
    };
    if (op === "snapRead") return { data: prior(body.path).toString("base64") };
    const writes = body.paths.map((path) => {
      const current = box.files.get(path);
      if (body.ifSha[path] !== (current ? sha256Of(current.bytes) : null))
        throw new OpError(409, "changed_since", "the file changed");
      return changes.some((c) => c.path === path && c.kind === "added")
        ? () => box.files.delete(path)
        : (
            (bytes) => () =>
              writeFile(box, path, bytes, "overwrite")
          )(prior(path));
    });
    for (const write of writes) write();
    return { restored: writes.length };
  }
  async function dispatch(op, body, url) {
    if (
      body?.turnId &&
      ["filesWrite", "filesMove", "filesUpload", "filesImport", "filesDelete", "exec"].includes(op)
    )
      keepForTurn(op, body);
    if (["snapTurns", "snapChanges", "snapRead", "snapRestore"].includes(op)) return snapshots(op, body);
    if (
      body?.contextId &&
      contexts.get(body.contextId)?.privateGeneration &&
      !["contextPrivate", "contextClose"].includes(op)
    )
      throw invalid("private");
    switch (op) {
      case "info":
        return {
          version: "fake-0.1.0",
          namespace,
          dockerVersion: "29.8.2",
          dockerOk: true,
          runtimes: ["runc", "runsc"],
          runtime: "gvisor",
          browserSandbox: null,
        };
      case "ensure": {
        const target = targetOf(body);
        const box = boxOf(target, { create: true });
        if (box.state !== "running") {
          box.state = "running";
          box.startedAt = now();
          pushEvent({ type: "state", target, kind: "sbx", state: "running", reason: null });
        }
        box.lastActiveAt = now();
        return statusOf(box);
      }
      case "exec":
        return exec(body);
      case "process":
        return processOp(body);
      case "stop": {
        const target = targetOf(body);
        const box = running(target);
        setState(target, "stopped", body.reason ?? "user");
        return statusOf(box);
      }
      case "restart": {
        const target = targetOf(body);
        // Like sandboxd: a restart needs a container; only `ensure` creates one.
        const box = boxOf(target);
        if (!box) throw new OpError(404, "not_found", "this bot has no sandbox");
        box.state = "running";
        box.startedAt = now();
        return statusOf(box);
      }
      case "kill": {
        const target = targetOf(body);
        const box = boxOf(target);
        if (box?.state !== "running") return { removed: 0 };
        setState(target, "killed", "kill_switch");
        return { removed: 1 };
      }
      case "killOrg": {
        if (!UUID.test(String(body.orgId))) throw invalid("orgId");
        let removed = 0;
        for (const box of sandboxes.values()) {
          if (box.target.orgId !== body.orgId || box.state !== "running") continue;
          setState(box.target, "killed", "kill_switch");
          removed += 1;
        }
        // The organization's browsers stop too: every context closes.
        for (const [key, state] of browsers) {
          if (!key.startsWith(`${body.orgId}/`) || state !== "running") continue;
          browsers.set(key, "killed");
          removed += 1;
        }
        for (const ctx of [...contexts.values()]) if (ctx.target.orgId === body.orgId) closeContext(ctx);
        return { removed };
      }
      case "purge": {
        const target = targetOf(body);
        const existed = sandboxes.delete(keyOf(target));
        return { removed: existed ? 1 : 0 };
      }
      case "usage": {
        if (!UUID.test(String(body.orgId))) throw invalid("orgId");
        const items = [...sandboxes.values()]
          .filter((b) => b.target.orgId === body.orgId)
          .map((b) => ({
            agentId: b.target.agentId,
            kind: "sbx",
            state: b.state,
            diskBytes: diskOf(b),
            cpuMs: 0,
          }));
        return {
          orgId: body.orgId,
          running: {
            sandboxes: items.filter((i) => i.state === "running").length,
            browsers: [...browsers].filter(([k, st]) => k.startsWith(`${body.orgId}/`) && st === "running")
              .length,
          },
          items,
        };
      }
      case "policy": {
        if (!UUID.test(String(body.orgId))) throw invalid("orgId");
        if (!Number.isInteger(body.version) || body.version < 0) throw invalid("version");
        const held = policies.get(body.orgId);
        if (!held || held.version <= body.version) {
          policies.set(body.orgId, { killed: body.killed === true, version: body.version });
        }
        return { ok: true };
      }
      case "filesList": {
        const box = boxOf(targetOf(body)) ?? null;
        const path = pathOf(body.path ?? "");
        if (!box) throw new OpError(404, "not_found", "no sandbox for this bot");
        if (path !== "" && !box.dirs.has(path)) throw new OpError(404, "not_found", "no such folder");
        const all = entriesOf(box, path).filter((e) => body.hidden !== false || !e.hidden);
        return { path, entries: all.slice(0, 500), more: Math.max(0, all.length - 500) };
      }
      case "filesStat": {
        const box = boxOf(targetOf(body));
        const path = pathOf(body.path, { file: true });
        const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
        const entry = box ? entriesOf(box, dir).find((e) => e.path === path) : undefined;
        if (!entry) throw new OpError(404, "not_found", "no such file");
        return entry;
      }
      case "filesRead": {
        const box = boxOf(targetOf(body));
        const path = pathOf(body.path, { file: true });
        const f = box?.files.get(path);
        if (!f) throw new OpError(404, "not_found", "no such file");
        const bytes = f.bytes;
        const offset = Number.isInteger(body.offset) ? body.offset : 0;
        const limit = Number.isInteger(body.limit) ? body.limit : 262_144;
        const slice = bytes.subarray(offset, offset + limit);
        const text = asText(slice);
        return {
          path,
          content: text ?? slice.toString("base64"),
          encoding: text === null ? "base64" : "utf8",
          size: bytes.length,
          truncated: offset + limit < bytes.length,
        };
      }
      case "filesWrite": {
        const box = boxOf(targetOf(body), { create: true });
        const path = pathOf(body.path, { file: true });
        if (typeof body.content !== "string") throw invalid("content");
        const bytes =
          body.encoding === "base64"
            ? Buffer.from(body.content, "base64")
            : Buffer.from(body.content, "utf8");
        if (body.ifSha !== undefined) {
          // A person's conditional replace (07.25-04): only `overwrite`, only over the version they read.
          if (
            typeof body.ifSha !== "string" ||
            !/^[0-9a-f]{64}$/.test(body.ifSha) ||
            body.mode !== "overwrite"
          )
            throw invalid("ifSha");
          if (oldHelper) throw updatePending();
          if (box.dirs.has(path)) throw new OpError(422, "invalid_path", "a folder is there");
          const existing = box.files.get(path);
          if (!existing) throw new OpError(404, "not_found", "no such file");
          if (sha256Of(existing.bytes) !== body.ifSha)
            throw new OpError(409, "version_conflict", "the file changed since it was read");
        }
        const size = writeFile(box, path, bytes, body.mode ?? "overwrite");
        return { path, size };
      }
      case "convert": {
        if (oldHelper) throw updatePending();
        if (convertRefusal === "unavailable")
          throw new OpError(503, "service_unavailable", "the service is down");
        if (convertRefusal) return { ok: false, code: convertRefusal };
        const name = body.format === "pdf" ? "report.pdf" : "report.xlsx";
        const bytes = await readFile(new URL("../" + name, FRAMES_DIR));
        return { ok: true, bytes: bytes.toString("base64") };
      }
      case "filesChunk": {
        if (oldHelper) throw updatePending();
        const path = pathOf(body.path, { file: true });
        const file = boxOf(targetOf(body))?.files.get(path);
        if (!file) throw new OpError(404, "not_found", "no such file");
        return {
          size: file.bytes.length,
          data: file.bytes.subarray(body.offset, body.offset + body.length).toString("base64"),
        };
      }
      case "filesSha": {
        const box = boxOf(targetOf(body));
        const path = pathOf(body.path, { file: true });
        if (oldHelper) throw updatePending();
        if (box?.dirs.has(path)) throw new OpError(422, "invalid_path", "the path names a folder");
        const f = box?.files.get(path);
        if (!f) throw new OpError(404, "not_found", "no such file");
        return { sha256: sha256Of(f.bytes) };
      }
      case "filesMove": {
        const box = boxOf(targetOf(body));
        const from = pathOf(body.from, { file: true });
        const to = pathOf(body.to, { file: true });
        if (oldHelper) throw updatePending();
        if (!box) throw new OpError(404, "not_found", "no such file or folder");
        movePath(box, from, to);
        return { path: to };
      }
      case "filesDelete": {
        const box = boxOf(targetOf(body));
        const path = pathOf(body.path, { file: true });
        if (!box) throw new OpError(404, "not_found", "no such file or folder");
        return { path, deleted: removePath(box, path, body.recursive === true) };
      }
      case "filesUpload":
      case "filesImport": {
        const box = boxOf(targetOf(body), { create: true });
        const path = pathOf(body.path, { file: true });
        if (typeof body.data !== "string") throw invalid("data");
        if (box.files.has(path) && body.overwrite !== true)
          throw new OpError(409, "exists", "the file exists");
        const size = writeFile(box, path, Buffer.from(body.data, "base64"), "overwrite");
        return { path, size };
      }
      case "filesDownload": {
        const box = boxOf(targetOf(body));
        const path = pathOf(body.path, { file: true });
        const f = box?.files.get(path);
        if (!f) throw new OpError(404, "not_found", "no such file");
        return {
          path,
          name: path.split("/").at(-1),
          size: f.bytes.length,
          data: f.bytes.toString("base64"),
        };
      }
      case "browserEnsure": {
        const target = targetOf(body);
        browsers.set(keyOf(target), "running");
        return { target, state: "running", runtime: "gvisor", browserSandbox: "chromium+gvisor" };
      }
      case "contextOpen": {
        const target = targetOf(body);
        if (browsers.get(keyOf(target)) !== "running")
          throw new OpError(404, "not_found", "no browser for this bot");
        if (!UUID.test(String(body.contextId))) throw invalid("contextId");
        if (contexts.has(body.contextId)) throw new OpError(409, "exists", "the browser context exists");
        const v = body.viewport;
        if (!isObject(v) || !Number.isInteger(v.width) || !Number.isInteger(v.height))
          throw invalid("viewport");
        if (body.siteLock !== undefined && hostOfUrl(`https://${body.siteLock}/`) !== body.siteLock) {
          throw invalid("siteLock");
        }
        let signedIn = false;
        let cookieValue = null;
        let cookieExpires = -1;
        if (body.storageState !== undefined) {
          let state;
          try {
            state = JSON.parse(String(body.storageState));
          } catch {
            throw invalid("storageState");
          }
          if (!isObject(state)) throw invalid("storageState");
          const session = Array.isArray(state.cookies)
            ? state.cookies.find((c) => c?.name === "fake_session")
            : undefined;
          signedIn = session !== undefined;
          // A loaded session keeps its cookie (value and expiry) so a later export rolls the same one (07.8-21).
          if (session && expired.has(session.value)) signedIn = false;
          else if (session) {
            cookieValue = typeof session.value === "string" ? session.value : null;
            cookieExpires = typeof session.expires === "number" ? session.expires : -1;
          }
        }
        contexts.set(body.contextId, {
          id: body.contextId,
          target,
          host: null,
          signedIn,
          cookieValue,
          cookieExpires,
          loadedState: body.storageState !== undefined,
          siteLock: body.siteLock ?? null,
          siteLockSubdomains: body.siteLockSubdomains === true,
          linkedHosts: body.linkedHosts ?? [],
          signingIn: false,
          flowAt: 0,
          flowHost: null,
          fills: 0,
          memberId: body.memberId ?? null,
          viewport: { width: v.width, height: v.height },
          takeover: false,
          held: false,
          navigations: 0,
          inputs: {},
          downloads: new Map(),
          subscribers: new Set(),
          // 07.8-26: the open frame streams' control writers (the agent's `focus` control on a sensitive field).
          controls: new Set(),
        });
        return { contextId: body.contextId };
      }
      case "contextNavigate": {
        const ctx = botContext(body);
        const host = hostOfUrl(body.url);
        if (!host) throw invalid("url");
        if (host === REFUSED_HOST)
          throw new OpError(422, "navigation_refused", "the page could not be loaded");
        const blocked = go(ctx, host, body.allowCrossSite);
        const page = pageOf(ctx);
        return { host: ctx.host ?? host, secure: true, title: page.title, blockedNavigation: blocked };
      }
      case "contextSnapshot": {
        const ctx = botContext(body, true);
        const page = pageOf(ctx);
        let nodes = page.nodes.map((n) => ({ ...n }));
        if (leakNext) {
          // The leak control (one shot): a redacted node that carries a value, which the API's second pass must refuse.
          leakNext = false;
          nodes = nodes.map((n) => (n.redacted ? { ...n, value: LEAK_SENTINEL } : n));
          if (!nodes.some((n) => n.redacted)) {
            nodes.push({
              ref: "leak",
              role: "textbox",
              name: "Password",
              value: LEAK_SENTINEL,
              redacted: true,
              depth: 1,
            });
          }
        }
        return {
          host: ctx.host ?? "about:blank",
          title: page.title,
          nodes,
          text: page.text,
          truncated: false,
          ...(page.nodes.some((n) => n.secret && n.ref === ctx.focusRef) ? { keysSecret: true } : {}),
        };
      }
      case "contextAct": {
        const ctx = botContext(body);
        if (!["click", "type", "select", "press", "scroll", "attach"].includes(body.action))
          throw invalid("action");
        const needsRef = body.action !== "press" && body.action !== "scroll";
        if (needsRef || body.ref !== undefined) {
          if (!pageOf(ctx).nodes.some((n) => n.ref === body.ref)) {
            throw new OpError(409, "element_gone", "the element is gone; take a new snapshot");
          }
        }
        if (body.only?.files.some((id) => !ctx.files?.has(id)))
          throw new OpError(404, "not_found", "no such file");
        if (body.action === "click") ctx.focusRef = body.ref;
        if (body.action === "click" && body.ref === "export-link") {
          const blocked = go(ctx, EXPORT_HOST, body.allowCrossSite);
          return { navigated: blocked === null, blockedNavigation: blocked, download: null };
        }
        if (body.action === "click" && body.ref === "download-link") {
          return { navigated: false, blockedNavigation: null, download: addDownload(ctx) };
        }
        // Typed text is never kept: an action changes nothing the fake reports.
        return { navigated: false, blockedNavigation: null, download: null };
      }
      case "contextScreenshot": {
        const ctx = botContext(body);
        const fixtures = await frameFixtures();
        const jpeg = ctx.signedIn
          ? fixtures["signed-in"]
          : ctx.host
            ? fixtures["login-form"]
            : fixtures["logged-out"];
        return {
          mimeType: "image/jpeg",
          data: jpeg.toString("base64"),
          width: ctx.viewport.width,
          height: ctx.viewport.height,
          masked: pageOf(ctx).nodes.filter((n) => n.redacted).length,
        };
      }
      case "contextWait": {
        const ctx = botContext(body, true);
        // Text waits match the redacted page text only, so they are no oracle for a typed value (as the agent).
        const ok =
          body.for === "text" ? typeof body.text === "string" && pageOf(ctx).text.includes(body.text) : true;
        return { ok, host: ctx.host ?? "about:blank" };
      }
      case "contextExportState":
        return { storageState: storageStateOf(contextOf(body)) };
      case "contextClose":
        closeContext(contextOf(body));
        return { closed: true };
      case "contextHold": {
        const ctx = contextOf(body);
        ctx.held = body.hold === true;
        ctx.holdReason = ctx.held ? (body.reason ?? null) : null;
        return { held: ctx.held };
      }
      case "contextLock": {
        // 07.8-21: the page a person signed in to by hand is site-locked in place (idempotent for the same host).
        const ctx = contextOf(body);
        if (failLockNext) {
          failLockNext = false;
          throw new OpError(500, "internal", "the lock could not be installed");
        }
        const lock = typeof body.siteLock === "string" ? body.siteLock : "";
        if (hostOfUrl(`https://${lock}/`) !== lock) throw invalid("siteLock");
        const subdomains = body.siteLockSubdomains === true;
        if (
          ctx.siteLock &&
          ctx.siteLock !== lock &&
          !ctx.signingIn &&
          !(ctx.typedAway && ctx.sentTo && inSite(lock, subdomains, ctx.sentTo)) &&
          !inSite(lock, subdomains, ctx.siteLock)
        )
          throw invalid("siteLock");
        if (!UUID.test(String(body.memberId))) throw invalid("memberId");
        ctx.siteLock = lock;
        ctx.siteLockSubdomains = subdomains;
        ctx.linkedHosts = body.linkedHosts ?? [];
        ctx.signingIn = false;
        ctx.sentTo = null;
        ctx.typedAway = false;
        ctx.memberId = body.memberId;
        return { locked: true };
      }
      case "contextSignIn": {
        const ctx = contextOf(body);
        if (ctx.takeover) throw new OpError(409, "paused", "a person is in control of this browser");
        const at = askedBy(ctx);
        const scripted = flows.get(ctx.flowHost ?? ctx.host);
        if (body.action === "look")
          return { ok: true, host: ctx.host, secure: true, asks: (at?.asks.length ?? 0) > 0 };
        if (body.action === "watch") {
          if (at?.kind === "approval" && at.approved === true) nextStep(ctx);
          return { ok: true, shape: `${ctx.host}:${ctx.flowAt}:${ctx.signedIn}`.slice(0, 64) };
        }
        if (body.action === "prove")
          return {
            ok: true,
            origin: `https://${ctx.host}`,
            secure: scripted?.clear !== true,
            visited: [],
            byHand: scripted?.clear === true && ctx.signedIn,
            state:
              (at?.asks.length ?? 0) > 0
                ? "asks"
                : ctx.signedIn && scripted?.unproved !== true
                  ? "proved"
                  : "unconfirmed",
          };
        if (body.action === "describe") {
          const refs = new Map(pageOf(ctx).nodes.map((n) => [n.ref, n]));
          const pointed = [...body.fields, ...body.options].map((x) => x.ref);
          if (body.submit) pointed.push(body.submit);
          if (pointed.some((ref) => !refs.has(ref)))
            throw new OpError(409, "element_gone", "the element is gone; take a new snapshot");
          if (body.fields.some((f) => refs.get(f.ref).role !== "textbox"))
            return { ok: false, code: "not_field" };
          if (at?.kind === "payment") return { ok: false, code: "not_signin" };
          // Which question of the page each field is: an answer is checked against that one.
          const asked = (ref) => ({ r2: "username", r3: "password" })[ref] ?? ref.replace(/^f-/, "");
          ctx.plan = {
            id: body.plan,
            fields: Object.fromEntries(body.fields.map((f) => [f.id, asked(f.ref)])),
            options: body.options.map((o) => o.id),
          };
          return {
            ok: true,
            origin: `https://${ctx.host}`,
            secure: true,
            // As the agent: the page's own facts beat what the bot said, towards the stricter.
            fields: body.fields.map((f) => {
              const page = refs.get(f.ref);
              const is = asked(f.ref);
              const kind = is === "code" || f.kind === "code" ? "code" : f.kind;
              const hidden = page.secret === true || kind !== "username";
              return {
                id: f.id,
                kind: hidden && kind === "username" ? "text" : kind,
                secret: hidden,
                label: page.name,
              };
            }),
            options: body.options.map((o) => ({ id: o.id, label: refs.get(o.ref).name })),
            submit: body.submit ? refs.get(body.submit).name : null,
            remember: null,
            oneForm: at?.loose !== true,
          };
        }
        if (body.origin !== `https://${ctx.host}`) return { ok: false, code: "origin" };
        if (!ctx.plan || ctx.plan.id !== body.plan) return { ok: false, code: "changed" };
        ctx.signingIn = true;
        const { fields, options } = ctx.plan;
        ctx.plan = null;
        if (body.action === "choose") {
          if (!options.includes(body.optionId)) return { ok: false, code: "changed" };
          nextStep(ctx);
          return { ok: true };
        }
        if (body.action !== "fill" || !isObject(body.values)) throw invalid("action");
        if (at?.insecure) return { ok: false, code: "insecure_form" };
        // A robot check waits next to the button: the answer is on the page, and only a person sends it.
        if (at?.robot) return { ok: false, code: "not_sent" };
        const ids = Object.keys(body.values);
        if (ids.length === 0 || ids.some((id) => !(id in fields))) return { ok: false, code: "changed" };
        // Which answers the bot may read back, by the id of their field.
        ctx.open = [...(body.open ?? [])];
        ctx.fills += 1;
        // Compared and dropped: what was typed is never kept, logged or counted.
        const given = Object.fromEntries(ids.map((id) => [fields[id], body.values[id]]));
        const right = Object.entries(at?.accept ?? {}).every(([id, want]) => given[id] === want);
        if (right) nextStep(ctx);
        else ctx.wrong = at?.silent ? null : (at?.error ?? "That is incorrect. Try again.");
        return { ok: true };
      }
      case "contextPrivate": {
        const ctx = contextOf(body);
        if (
          !ctx.takeover ||
          ctx.host !== "signin.ocw.test" ||
          body.origin !== "https://signin.ocw.test" ||
          body.serviceId !== "ocw-signin-fixture" ||
          body.serviceRevision !== 1 ||
          !UUID.test(body.generation) ||
          Date.parse(body.expiresAt) <= Date.now()
        )
          throw invalid("private");
        const generation = body.generation;
        if (body.intent === "suspend") {
          if (ctx.privateGeneration) throw invalid("private");
          ctx.privateGeneration = generation;
          for (const end of [...ctx.subscribers]) end();
          return { generation, status: "suppressed" };
        }
        if (ctx.privateGeneration !== generation) throw invalid("private");
        if (body.intent === "hand_back") return { generation, status: "ready" };
        if (body.intent === "keep") return { generation, status: "suppressed" };
        if (!["sign_in", "mail", "factor"].includes(body.intent)) throw invalid("private");
        return { generation, status: "confirmed" };
      }
      case "contextTakeover": {
        const ctx = contextOf(body);
        ctx.takeover = body.active === true;
        return { active: ctx.takeover };
      }
      case "contextResize": {
        const ctx = contextOf(body);
        if (!Number.isInteger(body.width) || !Number.isInteger(body.height)) throw invalid("size");
        ctx.viewport = { width: body.width, height: body.height };
        // 07.8-16: the live view's R10 mode (small, expanded, phone), as the agent receives it.
        ctx.viewportMode = typeof body.mode === "string" ? body.mode : null;
        return { ok: true };
      }
      case "contextInput": {
        const ctx = contextOf(body);
        if (!ctx.takeover) throw invalid("input: no takeover is active");
        const list = body.events;
        if (!Array.isArray(list) || list.length < 1 || list.length > 64) throw invalid("events");
        // Counted by type and dropped at once: the payload is never kept, logged or counted.
        for (const ev of list) {
          const type = isObject(ev) && typeof ev.type === "string" ? ev.type.slice(0, 32) : "unknown";
          ctx.inputs[type] = (ctx.inputs[type] ?? 0) + 1;
          // ADR-0172: the person typed past the lock while a sign-in waited.
          if (ctx.holdReason === "signin" && ["key", "text"].includes(type)) ctx.typedAway = true;
        }
        return { accepted: list.length };
      }
      case "contextFile": {
        const ctx = botContext(body);
        const size = Buffer.from(body.data, "base64").length;
        ctx.files ??= new Map();
        ctx.files.set(body.fileId, { name: body.name, size });
        return { size };
      }
      case "contextDownload": {
        const ctx = contextOf(body);
        const ref = ctx.downloads.get(body.token);
        if (!ref) throw new OpError(404, "not_found", "no such download");
        ctx.downloads.delete(body.token);
        return {
          name: ref.name,
          size: ref.size,
          mimeType: "text/csv",
          data: DOWNLOAD_BYTES.toString("base64"),
        };
      }
      case "packageReview":
        return packageReview(body);
      case "packageInstall":
        return packageInstall(body);
      case "packageRemove":
        return packageRemove(body);
      case "events": {
        reapProcesses();
        const after = Number(url.searchParams.get("after") ?? "0");
        const waitMs = Math.min(30_000, Math.max(0, Number(url.searchParams.get("waitMs") ?? "25000")));
        const pending = () => events.filter((e) => e.seq > after);
        if (pending().length === 0 && waitMs > 0) {
          await new Promise((resolve) => {
            const timer = setTimeout(resolve, waitMs);
            waiters.push(() => {
              clearTimeout(timer);
              resolve();
            });
          });
        }
        const list = pending().slice(0, 500);
        return { bootId, events: list, nextSeq: list.at(-1)?.seq ?? after };
      }
      default:
        throw new OpError(404, "not_found", "unknown op");
    }
  }

  function authorized(req) {
    const header = req.headers.authorization ?? "";
    const given = Buffer.from(header.startsWith("Bearer ") ? header.slice(7) : "", "utf8");
    const want = Buffer.from(token, "utf8");
    return given.length === want.length && timingSafeEqual(given, want);
  }

  async function control(req, res, url) {
    switch (`${req.method} ${url.pathname}`) {
      case "POST /__control/down":
        down = true;
        return send(res, 200, { ok: true });
      case "POST /__control/up":
        down = false;
        return send(res, 200, { ok: true });
      case "POST /__control/reset":
        api.reset();
        return send(res, 200, { ok: true });
      case "POST /__control/reboot":
        api.reboot();
        return send(res, 200, { ok: true, bootId });
      case "POST /__control/emit": {
        const body = await readJson(req);
        if (!isObject(body) || typeof body.type !== "string") return send(res, 400, { error: "event" });
        pushEvent(body);
        return send(res, 200, { ok: true, seq });
      }
      case "GET /__control/stats":
        return send(res, 200, api.stats());
      case "POST /__control/packages/set": {
        const body = await readJson(req);
        api.setPackage(body, body);
        return send(res, 200, { ok: true });
      }
      case "POST /__control/files/seed":
        return send(res, 200, api.seedFiles(await readJson(req)));
      case "POST /__control/convert": {
        const { code } = await readJson(req);
        if (![null, "busy", "timeout", "unavailable", "failed", "update_pending"].includes(code))
          return send(res, 400, { error: "code" });
        convertRefusal = code;
        return send(res, 200, { ok: true });
      }
      case "POST /__control/files/old-helper": {
        const body = await readJson(req);
        if (!isObject(body) || typeof body.old !== "boolean") return send(res, 400, { error: "old" });
        oldHelper = body.old;
        return send(res, 200, { ok: true });
      }
      case "POST /__control/browser/leak":
        leakNext = true;
        return send(res, 200, { ok: true });
      case "POST /__control/browser/signed-in": {
        const body = await readJson(req);
        const ctx = contexts.get(body?.contextId);
        if (!ctx) return send(res, 404, { error: "no such context" });
        ctx.signedIn = true;
        // 07.8-21: the session cookie's value and expiry (unix seconds, -1 = a session cookie) the export carries.
        if (typeof body.cookieValue === "string") ctx.cookieValue = body.cookieValue;
        if (typeof body.expires === "number") ctx.cookieExpires = body.expires;
        return send(res, 200, { ok: true });
      }
      case "POST /__control/browser/at": {
        // {contextId, host, signedIn?}: the page is there now, and that site knows the person or not.
        const body = await readJson(req);
        const ctx = contexts.get(body?.contextId);
        if (!ctx || !hostOfUrl(`https://${body.host}/`)) return send(res, 404, { error: "no such context" });
        ctx.host = body.host;
        if (typeof body.signedIn === "boolean") ctx.signedIn = body.signedIn;
        return send(res, 200, { ok: true });
      }
      case "POST /__control/browser/flow": {
        // The sign-in a host shows: `steps` of `{ kind, accept, options, title, hint, number, error, silent, says, host,
        // insecure, robot }`: `error` a refusal's words (`silent`: none), `says` a dead end's own, `robot` leaves the
        // sending of the answer to the person. `unproved`: a site where nothing tells a member from a stranger. `clear`:
        // a site without encryption, signed in on by hand.
        const body = await readJson(req);
        if (typeof body?.host !== "string" || !Array.isArray(body.steps))
          return send(res, 400, { error: "flow" });
        flows.set(body.host, {
          steps: body.steps,
          landing: body.landing ?? null,
          unproved: body.unproved === true,
          clear: body.clear === true,
        });
        return send(res, 200, { ok: true });
      }
      case "POST /__control/browser/approve": {
        for (const flow of flows.values())
          for (const step of flow.steps) if (step.kind === "approval") step.approved = true;
        return send(res, 200, { ok: true });
      }
      case "POST /__control/browser/expire": {
        // The site forgets every session it gave: a sealed one that loads later is signed out.
        for (const value of issued) expired.add(value);
        for (const ctx of contexts.values()) {
          if (ctx.cookieValue) expired.add(ctx.cookieValue);
          ctx.signedIn = false;
          ctx.flowAt = 0;
          ctx.flowHost = null;
        }
        return send(res, 200, { ok: true });
      }
      case "POST /__control/browser/pre-cookie": {
        const body = await readJson(req);
        const ctx = contexts.get(body?.contextId);
        if (!ctx) return send(res, 404, { error: "no such context" });
        ctx.preCookies = [
          ...(ctx.preCookies ?? []),
          {
            name: typeof body.name === "string" ? body.name : "consent",
            value: typeof body.value === "string" ? body.value : "accepted",
            ...(typeof body.host === "string" ? { host: body.host } : {}),
          },
        ];
        return send(res, 200, { ok: true });
      }
      case "POST /__control/browser/site-data": {
        const body = await readJson(req);
        siteData = typeof body?.text === "string" && body.text.length <= 200 ? body.text : null;
        return send(res, 200, { ok: true });
      }
      case "POST /__control/browser/fail-lock":
        failLockNext = true;
        return send(res, 200, { ok: true });
      case "POST /__control/activity": {
        const body = await readJson(req);
        const { operation, action, target } = body ?? {};
        if (
          !["filesWrite", "exec"].includes(operation) ||
          typeof target?.agentId !== "string" ||
          !UUID.test(target.agentId) ||
          typeof target?.orgId !== "string" ||
          !UUID.test(target.orgId)
        ) {
          return send(res, 400, { error: "activity" });
        }
        const key = keyOf(target) + "/" + operation;
        if (action === "arm" && !activityHold) {
          const { promise, resolve } = Promise.withResolvers();
          const timer = setTimeout(() => activityHold?.release(), 10_000);
          timer.unref();
          activityHold = {
            key,
            held: false,
            promise,
            release() {
              clearTimeout(timer);
              activityHold = null;
              resolve();
            },
          };
          return send(res, 200, { held: false });
        }
        if (activityHold?.key !== key || (action !== "release" && action !== "status")) {
          return send(res, 409, { error: "activity" });
        }
        const held = activityHold.held;
        if (action === "release") activityHold.release();
        return send(res, 200, { held });
      }
      case "POST /__control/browser/delay": {
        const body = await readJson(req);
        const op = typeof body?.op === "string" ? body.op : "";
        const ms = Number(body?.ms);
        if (
          !(op.startsWith("context") || op === "browserEnsure" || op === "ensure") ||
          !Number.isInteger(ms) ||
          ms < 0 ||
          ms > 10_000
        )
          return send(res, 400, { error: "delay" });
        delayNext.set(op, { ms, after: body.after === true });
        return send(res, 200, { ok: true });
      }
      case "POST /__control/browser/event": {
        const body = await readJson(req);
        const ctx = contexts.get(body?.contextId);
        if (!ctx || !BROWSER_EVENTS.has(body.event)) return send(res, 400, { error: "event" });
        if (body.event === "download") {
          addDownload(ctx);
        } else if (body.event === "closed") {
          closeContext(ctx);
        } else if (body.event === "focus_sensitive") {
          // 07.8-26: like the agent, the open frame streams hear it too (the live view's `focus` frame).
          for (const write of ctx.controls ?? []) write({ kind: "focus", sensitive: true });
          browserEvent(ctx, body.event, { host: ctx.host ?? undefined });
        } else {
          browserEvent(ctx, body.event, body.event === "crashed" ? {} : { host: ctx.host ?? undefined });
        }
        return send(res, 200, { ok: true, seq });
      }
      default:
        return send(res, 404, { error: "unknown control" });
    }
  }

  /** The node:http handler; answers every request (404 for anything it does not serve). */
  async function handle(req, res) {
    const url = new URL(req.url ?? "/", "http://sandboxd");
    try {
      if (url.pathname.startsWith("/__control/")) return await control(req, res, url);
      const op = OPS[`${req.method} ${url.pathname}`];
      if (!authorized(req)) {
        req.resume();
        return send(res, 401, { error: { code: "unauthorized", message: "missing or invalid token" } });
      }
      if (!op) {
        req.resume();
        return send(res, 404, { error: { code: "not_found", message: "unknown op" } });
      }
      const body = req.method === "POST" ? await readJson(req) : {};
      if (down) return send(res, 503, { error: { code: "docker_unavailable", message: "docker is down" } });
      if (op === "contextFrames") {
        count(op, url.searchParams.get("orgId"));
        return await frames(req, res, url);
      }
      const orgId = isObject(body?.target)
        ? body.target.orgId
        : typeof body?.orgId === "string"
          ? body.orgId
          : null;
      count(op, orgId);
      if (req.method === "POST" && !isObject(body)) throw invalid("body");
      if (RUN_OPS.has(op) || QUOTA_OPS.has(op)) {
        const held = orgId ? policies.get(orgId) : undefined;
        if (!held) throw new OpError(409, "policy_missing", "no policy for this organization");
        if (RUN_OPS.has(op) && held.killed) throw new OpError(409, "killed", "this organization is stopped");
      }
      const delay = delayNext.get(op);
      if (delay !== undefined) delayNext.delete(op);
      if (delay && !delay.after) await new Promise((resolve) => setTimeout(resolve, delay.ms));
      const result = await dispatch(op, body, url);
      if (
        activityHold &&
        !activityHold.held &&
        body?.target &&
        activityHold.key === keyOf(body.target) + "/" + op
      ) {
        activityHold.held = true;
        await activityHold.promise;
      }
      if (delay?.after) await new Promise((resolve) => setTimeout(resolve, delay.ms));
      return send(res, 200, result);
    } catch (err) {
      if (err instanceof OpError) {
        return send(res, err.status, { error: { code: err.code, message: err.message } });
      }
      return send(res, 500, { error: { code: "docker_unavailable", message: "fake failure" } });
    }
  }

  const api = {
    handle,
    token,
    /** Call counts per op and per organization (never bodies). */
    stats() {
      return {
        calls: { ...calls },
        orgs: structuredClone(orgCalls),
        down,
        // Per context: ids, host, flags and input counts by event type; never a value, a URL path or a payload.
        browser: {
          contexts: [...contexts.values()].map((c) => ({
            contextId: c.id,
            agentId: c.target.agentId,
            host: c.host,
            signedIn: c.signedIn,
            siteLock: c.siteLock,
            siteLockSubdomains: c.siteLockSubdomains,
            linkedHosts: [...c.linkedHosts],
            fills: c.fills,
            open: c.open ?? [],
            takeover: c.takeover,
            held: c.held,
            holdReason: c.holdReason ?? null,
            loadedState: c.loadedState === true,
            viewport: { ...c.viewport },
            viewportMode: c.viewportMode ?? null,
            viewers: c.subscribers.size,
            inputs: { ...c.inputs },
          })),
        },
      };
    },
    setDown(value) {
      down = value === true;
    },
    reset() {
      down = false;
      bootId = randomUUID();
      sandboxes = new Map();
      processes = new Map();
      events = [];
      seq = 0;
      policies = new Map();
      calls = {};
      orgCalls = {};
      for (const end of [...streams]) end();
      browsers = new Map();
      contexts = new Map();
      streams = new Set();
      leakNext = false;
      flows = new Map();
      issued = new Set(["fake-signed-in"]);
      expired = new Set();
      failLockNext = false;
      oldHelper = false;
      convertRefusal = null;
      activityHold?.release();
      delayNext = new Map();
      packageSpecs = new Map();
      installs = new Map();
      const ready = waiters;
      waiters = [];
      for (const w of ready) w();
    },
    /**
     * A sandboxd restart: a new boot id, an empty feed, no policy and no process; the sandboxes stay. With
     * `forgetContexts` (07.8-16), like the real broker, it also forgets its browser context map: every context answers
     * `no_context` from now on and its frame streams end, while the browsers themselves keep running.
     */
    reboot(opts = {}) {
      if (opts.forgetContexts === true) {
        for (const ctx of [...contexts.values()]) {
          ctx.lost = true;
          closeContext(ctx, false);
        }
      }
      bootId = randomUUID();
      events = [];
      seq = 0;
      policies = new Map();
      processes = new Map();
      const ready = waiters;
      waiters = [];
      for (const w of ready) w();
    },
    emit(event) {
      pushEvent(event);
      return seq;
    },
    /** A bot's sandbox state as the fake holds it ("absent" when never ensured). */
    stateOf(target) {
      return boxOf(target)?.state ?? "absent";
    },
    /**
     * Changes what the fake registries serve for one release (07.8-18): `topChanged` (the artifact is republished),
     * `depChanged` (its dependency is republished), `sha1` (the dependency carries sha1-only integrity), `badTreeHash`
     * (the review reports a tree hash that does not match its entries), `license`, `hasInstallScript`, `publisher`.
     */
    setPackage(coords, patch) {
      const c = coordsOf(coords);
      const next = { ...(packageSpecs.get(specKey(c)) ?? {}) };
      for (const k of ["topChanged", "depChanged", "sha1", "badTreeHash", "hasInstallScript"]) {
        if (patch[k] !== undefined) next[k] = patch[k] === true;
      }
      for (const k of ["license", "publisher"]) if (patch[k] !== undefined) next[k] = patch[k];
      packageSpecs.set(specKey(c), next);
    },
    /**
     * 07.25-19: writes `files` (`[{ path, base64 }]`, 1-100) into one bot's workspace in one call and answers `{ sizes }`.
     * All or nothing: every path is checked first and a failed write restores the workspace. The sandbox is running
     * afterwards (like `ensure`, without the policy gate); an organization with no policy gets the permissive version 0
     * the e2e seed helpers push, so the API's own push (version ≥ 1) still wins.
     */
    seedFiles(body) {
      if (!isObject(body)) throw invalid("body");
      const target = targetOf(body);
      if (!Array.isArray(body.files) || body.files.length === 0 || body.files.length > 100)
        throw invalid("files");
      const files = body.files.map((f) => {
        if (!isObject(f) || typeof f.base64 !== "string") throw invalid("file");
        return { path: pathOf(f.path, { file: true }), bytes: Buffer.from(f.base64, "base64") };
      });
      if (!policies.has(target.orgId)) policies.set(target.orgId, { killed: false, version: 0 });
      const box = boxOf(target, { create: true });
      const saved = { files: new Map(box.files), dirs: new Set(box.dirs) };
      let sizes;
      try {
        sizes = files.map((f) => writeFile(box, f.path, f.bytes, "overwrite"));
      } catch (err) {
        box.files = saved.files;
        box.dirs = saved.dirs;
        throw err;
      }
      if (box.state !== "running") {
        box.state = "running";
        box.startedAt = now();
        pushEvent({ type: "state", target, kind: "sbx", state: "running", reason: null });
      }
      box.lastActiveAt = now();
      return { sizes };
    },
    /** The package ids installed in one bot's packages volume. */
    packagesOf(target) {
      return [...(installs.get(keyOf(target))?.keys() ?? [])];
    },
    /** The organization policy held now (`killed` only), or null when none was pushed in this boot. */
    policyOf(orgId) {
      const held = policies.get(orgId);
      return held ? { killed: held.killed } : null;
    },
  };
  return api;
}
