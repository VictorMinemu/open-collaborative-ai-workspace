// The bot browser agent (07.8-07, D-05, D-06, D-07, D-08, D-11, D-13, D-14, P-07, P-09, P-10, P-18).
//
// One process per `brw` container, spoken to only by sandboxd over stdio:
//   stdin   JSON lines `{ id, op, ...input }` (the sandboxd browser op input; `target` is ignored); empty lines are
//           skipped (sandboxd starts every request with a newline).
//   stdout  frames: 4-byte big-endian payload length, 1-byte type, payload.
//             type 0  one screencast JPEG: 1-byte context-id length, the context id (ASCII), the JPEG bytes;
//             type 1  one JSON message: a response `{ id, ok: true, result }` / `{ id, ok: false, error: { code,
//                     message } }`, or an event `{ event, contextId?, ... }` (ready, navigated host, download,
//                     blockedNavigation, focus, size, crashed, closed).
//   stderr  diagnostics only: one JSON object per line, `{ brw: 1, ev, t, ... }` (`diag`), with fixed event names, op
//           names, error codes, durations and context ids; never a URL, a host, page text, typed text, a cookie, an
//           error message or frame bytes. sandboxd forwards the lines that pass its allowlist (agent-link.ts) to its
//           own log; at launch only, Chromium's own fatal lines go out as plain `ocw-brw:` text, which sandboxd drops.
//
// Chromium is launched by playwright-core over a pipe (Playwright's `--remote-debugging-pipe`): there is no debugging
// port, no listening socket and no host IPC. The caller never gets page script, DOM, HTML, cookies, storage, HAR or
// any evaluated value: a page is seen only through `serializeSnapshot` (redact.mjs) over the accessibility tree, and
// through screenshots with masked fields (capture.mjs). Facts the redaction needs (input type, autocomplete,
// -webkit-text-security, labels; never a value) and the human-typed marks are read in an isolated world
// (`WORLD`, world.mjs) that page scripts cannot see.
//
// Env: OCW_BROWSER_EXECUTABLE (Chromium path), OCW_BROWSER_PROXY (empty = no proxy), OCW_BROWSER_CHROMIUM_SANDBOX
// (on | off; off is refused under gVisor), OCW_BROWSER_RUNTIME (runsc | runc, from sandboxd; gVisor is also detected).

import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import { basename, join } from "node:path";
import { chromium } from "playwright-core";
import { maskedScreenshot, startScreencast } from "./capture.mjs";
import { allowPublicOutput, privateStep } from "./private-signin.mjs";
import { buttonNow, composerState, holds, unwritten, writtenIn } from "./publication.mjs";
import { backendIdFromRef, isSensitive, isSensitiveField, serializeSnapshot } from "./redact.mjs";
import {
  carriers,
  createSignInDriver,
  installSignInWorld,
  knownFrom,
  saidIn,
  scrubTyped,
  takesAway,
} from "./signin-form.mjs";
import { proveSignIn } from "./signin-proof.mjs";
import { domainMatch, filterStateForScope, hostInSite, parseStorageState } from "./site.mjs";
import { createWorld, replaceWorldScript } from "./world.mjs";

// ---------------------------------------------------------------- limits (mirror BROWSER_LIMITS / SANDBOX_LIMITS)

const LIMITS = {
  fps: 8,
  controlFps: 20,
  waysMax: 500,
  wayHopsMax: 50,
  small: { width: 960, height: 600 },
  expanded: { width: 1280, height: 800 },
  jpegQuality: 55,
  idleStopMs: 5 * 60_000,
  holdMs: 15 * 60_000,
  byHandMs: 60_000,
  /** What goes out this soon after the person touched the page is their own doing. */
  handSendsMs: 5_000,
  opTimeoutMs: 45_000,
  navigationTimeoutMs: 30_000,
  downloadMaxBytes: 52_428_800,
  // ADR-0167: the files of one page's publications, in the same 256 MiB memory folder as its downloads.
  filesMaxBytes: 100 * 1024 * 1024,
  fileChooserMs: 5_000,
  sentWaitMs: 3_000,
  textMax: 3000,
  stdinLineMaxBytes: 8 * 1024 * 1024,
  stdoutHighWaterBytes: 4 * 1024 * 1024,
  titleMax: 200,
  hostMax: 260,
  maxContexts: 8,
  linkedHosts: 3,
  stateMaxBytes: 2 * 1024 * 1024,
  // Longer than the live view's poll: by then every viewer who may not see a member's page is gone.
  signInFramesMutedMs: 5_000,
  screenshotMaxBytes: 5_242_880,
};
const DOWNLOAD_DIR = "/tmp/downloads";
const FILES_DIR = join(os.tmpdir(), "ocw-files");
const FRAME_JPEG = 0;
const FRAME_JSON = 1;

// ---------------------------------------------------------------- output framing

function writeFrame(type, payload) {
  const header = Buffer.alloc(5);
  header.writeUInt32BE(payload.length, 0);
  header.writeUInt8(type, 4);
  process.stdout.write(Buffer.concat([header, payload]));
}
const sendJson = (msg) => writeFrame(FRAME_JSON, Buffer.from(JSON.stringify(msg), "utf8"));
const emit = (event, fields = {}) => {
  if (
    fields.contextId &&
    event !== "closed" &&
    event !== "crashed" &&
    contexts.get(fields.contextId)?.privateOperation
  )
    return;
  sendJson({ event, ...fields });
};
const T0 = Date.now();
/** One structured diagnostic line (see the header): `ev` and every field are fixed names, codes, ids or numbers. */
const diag = (ev, fields = {}) =>
  process.stderr.write(`${JSON.stringify({ brw: 1, ev, t: Date.now() - T0, ...fields })}\n`);
/** Chromium's own launch lines (sandbox, missing libraries): plain text, never forwarded by sandboxd. */
const rawDiag = (line) => process.stderr.write(`ocw-brw: ${line}\n`);
/** An error's class name only (`TimeoutError`, `Error`), never its message. */
const errorName = (err) => (/^[A-Za-z]{1,40}$/.test(String(err?.name)) ? err.name : "Error");

function sendJpeg(contextId, jpeg) {
  // Drop on slow: a frame is never queued behind a reader that does not keep up.
  if (process.stdout.writableLength > LIMITS.stdoutHighWaterBytes) return;
  const id = Buffer.from(contextId, "ascii");
  writeFrame(FRAME_JPEG, Buffer.concat([Buffer.from([id.length]), id, jpeg]));
}

class OpError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
const fail = (code, message) => {
  throw new OpError(code, message);
};

// ---------------------------------------------------------------- the isolated world (world.mjs)

/** The world's context in the current document, its takeover flag in step with the context's (navigation-safe). */
const worldContextId = (ctx) => createWorld(ctx.cdp, ctx.takeover);

/** Re-registers the new-document script with the context's takeover flag. */
async function setWorldScript(ctx) {
  ctx.worldScriptId = await replaceWorldScript(ctx.cdp, ctx.worldScriptId, ctx.takeover);
}

/** backendNodeIds of the elements of an array object, then release the object group. */
async function backendIds(cdp, arrayObjectId) {
  const { result } = await cdp.send("Runtime.getProperties", {
    objectId: arrayObjectId,
    ownProperties: true,
  });
  const items = result
    .filter((p) => /^\d+$/.test(p.name) && p.value?.objectId)
    .sort((a, b) => Number(a.name) - Number(b.name));
  const ids = [];
  for (const p of items) {
    const { node } = await cdp.send("DOM.describeNode", { objectId: p.value.objectId });
    ids.push(node.backendNodeId);
  }
  return ids;
}

/** `{ facts: Map<backendId, facts>, marks, secrets: Set<backendId> }` of the main frame's current document. */
async function readFieldState(ctx) {
  const contextId = await worldContextId(ctx);
  const cdp = ctx.cdp;
  const group = `ocw-${randomBytes(6).toString("hex")}`;
  try {
    const fields = await cdp.send("Runtime.evaluate", {
      contextId,
      expression: "__ocw.fields()",
      objectGroup: group,
    });
    const facts = new Map();
    const secrets = new Set();
    if (fields.result?.objectId) {
      const ids = await backendIds(cdp, fields.result.objectId);
      const { result } = await cdp.send("Runtime.callFunctionOn", {
        objectId: fields.result.objectId,
        functionDeclaration: "function () { return __ocw.factsOf(this); }",
        returnByValue: true,
      });
      const list = Array.isArray(result?.value) ? result.value : [];
      ids.forEach((id, i) => {
        if (list[i]) facts.set(id, list[i]);
      });
      await cdp.send("Runtime.evaluate", { contextId, expression: `(${installSignInWorld})()` });
      const own = await cdp.send("Runtime.callFunctionOn", {
        objectId: fields.result.objectId,
        functionDeclaration: "function () { return Array.from(this, (el) => __ocwSignIn.secret(el)); }",
        returnByValue: true,
      });
      ids.forEach((id, i) => {
        if (own.result?.value?.[i]) secrets.add(id);
      });
      const { result: options } = await cdp.send("Runtime.callFunctionOn", {
        objectId: fields.result.objectId,
        functionDeclaration:
          "function () { return Array.from(this).filter((el) => el.localName === 'select' && __ocwSignIn.secret(el)).flatMap((el) => Array.from(el.options).slice(0, 100)); }",
        objectGroup: group,
      });
      if (options?.objectId) for (const id of await backendIds(cdp, options.objectId)) secrets.add(id);
    }
    const marked = await cdp.send("Runtime.evaluate", {
      contextId,
      expression: "__ocw.marked()",
      objectGroup: group,
    });
    const marks = new Set(marked.result?.objectId ? await backendIds(cdp, marked.result.objectId) : []);
    return { facts, marks, secrets, contextId };
  } finally {
    await cdp.send("Runtime.releaseObjectGroup", { objectGroup: group }).catch(() => {});
  }
}

// ---------------------------------------------------------------- browser

const runtime =
  process.env.OCW_BROWSER_RUNTIME === "runsc" || /gvisor/i.test(os.release()) ? "runsc" : "runc";
let browser = null;
let browserSandbox = null;
const contexts = new Map();

function launchOptions(sandbox) {
  const proxy = (process.env.OCW_BROWSER_PROXY ?? "").trim();
  return {
    executablePath: process.env.OCW_BROWSER_EXECUTABLE || undefined,
    headless: true,
    chromiumSandbox: sandbox,
    timeout: 60_000,
    // Playwright's defaults already add --password-store=basic, --use-mock-keychain and --disable-sync; the headless
    // shell has no password manager or autofill component, and every context is an ephemeral in-memory profile.
    args: [
      "--disable-quic",
      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
      "--webrtc-ip-handling-policy=disable_non_proxied_udp",
      "--disable-crash-reporter",
      "--no-pings",
    ],
    ...(proxy ? { proxy: { server: proxy } } : {}),
  };
}

async function launch() {
  const want = (process.env.OCW_BROWSER_CHROMIUM_SANDBOX ?? "on").trim().toLowerCase() !== "off";
  if (!want && runtime === "runsc") fail("sandbox_required", "Chromium's sandbox stays on under gVisor");
  const started = Date.now();
  try {
    browser = await chromium.launch(launchOptions(want));
    browserSandbox = want ? (runtime === "runsc" ? "chromium+gvisor" : "chromium") : "container-only";
    diag("launched", { ms: Date.now() - started, posture: browserSandbox, runtime });
  } catch (err) {
    // D-14: only on hardened runc, only when Chromium itself says it has no usable sandbox (a host that restricts
    // unprivileged user namespaces). Never under gVisor, never silently: the posture is reported as container-only.
    const noSandbox = /No usable sandbox/.test(String(err?.message ?? ""));
    if (!want || runtime === "runsc" || !noSandbox) throw err;
    diag("sandbox_fallback");
    browser = await chromium.launch(launchOptions(false));
    browserSandbox = "container-only";
    diag("launched", { ms: Date.now() - started, posture: browserSandbox, runtime });
  }
  browser.on("disconnected", () => {
    diag("crashed", { scope: "browser" });
    emit("crashed", { scope: "browser" });
    process.exit(3);
  });
}

// ---------------------------------------------------------------- contexts

const hostOf = (url) => {
  try {
    const u = new URL(url);
    if (u.protocol === "blob:") return new URL(u.pathname).host || null;
    return u.protocol === "http:" || u.protocol === "https:" ? u.host : null;
  } catch {
    return null;
  }
};
/** A download's address keeps its `#…`, its request's may not. */
const withoutHash = (url) => String(url).replace(/#.*$/s, "");
const clip = (s, max) => String(s ?? "").slice(0, max);

function getContext(input) {
  const ctx = contexts.get(input.contextId);
  if (!ctx) fail("no_context", "no such browser context");
  if (ctx.privateOperation) fail("paused", "Private operation in progress");
  ctx.lastUsed = Date.now();
  return ctx;
}

/**
 * ADR-0152: from the first value the platform wrote until the sign-in ends, the bot does not touch the page. ADR-0188: it
 * looks at it (`looking`, from the API), without what the person typed, to describe the next card.
 */
const notPaused = (ctx, looking = false) => {
  if (ctx.takeover) fail("paused", "a person is in control of this browser");
  if (ctx.signingIn && !looking) fail("paused", "a sign-in is in progress on this browser");
};

/** Run `fn` after every earlier op of the same context (ops on one page never interleave). */
function serialize(ctx, fn) {
  const run = ctx.queue.then(fn, fn);
  ctx.queue = run.catch(() => {});
  return run;
}

/**
 * ADR-0152: the page left the site, in a browser that also holds the member's identity provider. That state is there for
 * the site's own round trip, not for the bot, and its cookies reach every host of the provider: the bot neither reads nor
 * drives any page out of the site unless the member approved going there.
 */
const closedToBot = (ctx) => {
  const host = hostOf(ctx.page.url());
  return (
    !!host &&
    ctx.looking !== true &&
    // This very document (`whileLooking`): the page it goes on to is closed again.
    ctx.looking !== ctx.navCount &&
    outside(ctx, host)
  );
};
/** An answer of the person's is in this page, from the card or by their own hand, and the sign-in has not ended. */
const midway = (ctx) => ctx.signingIn || ctx.byHand;
/**
 * With a provider's state in the browser, any host out of its site. While the first sign-in runs there is no such state
 * yet, and what the person just gave a provider opens its other pages all the same: then it is any host but the site they
 * were first asked on and the address the bot had come to it by.
 */
const outside = (ctx, host) => {
  if (ctx.approvedHost === host || hostInSite(ctx.siteLock, ctx.siteLockSubdomains, host)) return false;
  if (ctx.linkedHosts.length > 0) return true;
  if (!midway(ctx) || !ctx.began) return false;
  return ctx.began.some(
    ({ site, subdomains, by }) =>
      !hostInSite(site, subdomains, host) &&
      !(by && (by === host || by.endsWith(`.${host}`) || host.endsWith(`.${by}`))),
  );
};
/** The next card is of another sign-in: what the last one waited on says nothing about it. */
const startOver = (ctx) => {
  ctx.waitsAt = [];
  ctx.touched = false;
};
/** ADR-0188: the site the person is asked on (`outside`). `site`: null, that host alone. */
const beginsAt = (ctx, site, host) => ({
  site: site ?? host,
  subdomains: site !== null,
  by: hostOf(ctx.opened[0] ?? ""),
});
/** What `read` found on a page that was the bot's throughout, or null: a page that moved meanwhile is read again. */
async function readOpenPage(ctx, read) {
  if (ctx.linkedHosts.length === 0 && !midway(ctx)) return read();
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const at = ctx.navCount;
    if (closedToBot(ctx)) return null;
    const out = await read();
    if (ctx.navCount !== at || closedToBot(ctx)) continue;
    // An app changes its page without leaving it: what was read is given only if it still asks for a sign-in.
    if (ctx.looking === at && outside(ctx, hostOf(ctx.page.url())) && !(await asksToSignIn(ctx))) return null;
    return out;
  }
  return null;
}
const CLOSED_PAGE = {
  nodes: [],
  text: 'This page is outside the site you are signed in to, so it is not shown. If the site asks for a sign-in again, call ocw_browser_signin with next "look", then take a snapshot. To read this page, open its address: the person is asked first.',
  truncated: false,
};

const CLOSED_STEP =
  'This page belongs to another company than the site they are signing in to and has no field to sign in with, so it is not shown. If the sign-in goes on there, call ocw_browser_signin with next "page": the person does that step on the page. If it is on its way back to the site, look again. If the sign-in ended here, call it with next "in": the platform checks it.';

/** What a person typed that the bot must not read back; not what the bot wrote itself (`knownFrom`). */
const hiddenFrom = (ctx) => new Set([...ctx.typed].filter((s) => !ctx.known.has(s)));
/** The bot's own words are about to reach the page: the typed secrets among them are not news to it. */
const saidByBot = (ctx, text) => {
  // With what it said just before: a text can be typed in pieces, or key by key.
  ctx.said = (ctx.said + text).slice(-8_192);
  for (const s of [...knownFrom(text, ctx.typed), ...knownFrom(ctx.said, ctx.typed)]) ctx.known.add(s);
  // Nor is one it guessed: a page that is stopped for it (`leaks`) would tell the bot that it was right.
  for (const s of ctx.given.keys()) if (saidIn(text, s) || saidIn(ctx.said, s)) ctx.given.delete(s);
};

async function pageState(ctx) {
  const said = await readOpenPage(ctx, () => ctx.page.title().catch(() => ""));
  const title = clip(scrubTyped(said ?? "", hiddenFrom(ctx)), LIMITS.titleMax);
  const url = ctx.page.url();
  return {
    host: clip(hostOf(url) ?? "about:blank", LIMITS.hostMax),
    secure: url.startsWith("https:"),
    title,
  };
}

function attachPage(ctx) {
  const page = ctx.page;
  page.on("framenavigated", (frame) => {
    if (frame !== page.mainFrame()) return;
    ctx.navCount += 1;
    const url = frame.url();
    const host = hostOf(url);
    if (host !== ctx.approvedHost && !ctx.allowCrossSite) ctx.approvedHost = null;
    if (host)
      emit("navigated", {
        contextId: ctx.id,
        host: clip(host, LIMITS.hostMax),
        secure: url.startsWith("https:"),
      });
  });
  page.on("crash", () => {
    diag("crashed", { scope: "page", ctx: ctx.id });
    emit("crashed", { contextId: ctx.id });
    // sandboxd forgot it with that event. Whatever still waits for it here ends now, and nobody finds a page in it.
    closeContext(ctx, "crashed");
  });
  page.on("download", (download) => onDownload(ctx, download));
  ctx.context.on("request", (req) => {
    if (req.isNavigationRequest()) noteWay(ctx, req);
    if (isMainNavigation(req, page)) ctx.pendingNav.add(req);
  });
  const done = (req) => ctx.pendingNav.delete(req);
  ctx.context.on("requestfinished", done);
  ctx.context.on("requestfailed", done);
}

function isMainNavigation(req, page) {
  try {
    return req.isNavigationRequest() && req.frame() === page.mainFrame();
  } catch {
    return false;
  }
}

/**
 * ADR-0152: the person has control of a page whose sign-in waits for them. The lock keeps the bot, and a page it opened,
 * from taking the person's session elsewhere; here it would only stop them from reaching their identity provider. Only
 * over https, and only where they are taking the page themselves: right after they touched it, or to a host they already
 * used. A page left alone goes nowhere.
 */
const signsInByHand = (ctx, url) =>
  ctx.takeover &&
  ctx.signInWaits &&
  ctx.holdUntil > Date.now() &&
  url.startsWith("https:") &&
  (Date.now() - ctx.handAt < LIMITS.byHandMs || ctx.visited.has(hostOf(url)));

/** Longer than this is not read for a secret, and does not leave with one waiting: reading it would hold every page up. */
const READ_MAX = 4_000_000;

/**
 * ADR-0188: a page or a frame is sent to another site with a secret the person gave on the card for this one. The form was
 * checked before it was sent; this is for what no check of a page can tell: where a script copied it to. `secret`: it
 * carries one; `unseen`: that can't be told.
 */
async function leaks(ctx, req) {
  const url = req.url();
  const page = pageOf(req);
  if (ctx.given.size === 0 || !/^https?:/.test(url)) return null;
  // What the person sends with their own hands is theirs, and a page may send to its own host what they typed there.
  if (ctx.takeover && Date.now() - ctx.handAt < LIMITS.handSendsMs) return null;
  if (page === ctx.page && url.startsWith("https:") && hostOf(url) === hostOf(page.url())) return null;
  const secrets = notFor(ctx, url);
  if (secrets.length === 0) return null;
  const here = secrets.filter((s) => [...ctx.given.get(s)].some((home) => home(ctx.page.url())));
  // The other page reads what follows the # in its address, and where it was opened from.
  if (ctx.carrying.has(url)) return "secret";
  const { referer } = await req.allHeaders().catch(() => req.headers());
  const body = req.postDataBuffer();
  if ((body?.length ?? 0) + url.length > READ_MAX) return "unseen";
  if (takesAway([url, referer], body, secrets)) return "secret";
  // Sent by the site it was given to, in letters that can't be read here.
  if (takesAway([], new URL(url).search.slice(1), here)) return "secret";
  // Nobody hears what follows the # where a window goes: none loads another site meanwhile, this page does (`onPopup`).
  return page === ctx.page || ctx.probes.has(page) ? null : "unseen";
}

/** The page of a request; null while a window has shown nothing yet. */
function pageOf(req) {
  try {
    return req.frame().page();
  } catch {
    return null;
  }
}

/** The secrets of a card that were given for other sites than the one of this address. */
const notFor = (ctx, url) =>
  [...ctx.given]
    .filter(([, at]) => !(url.startsWith("https:") && [...at].some((home) => home(url))))
    .map(([secret]) => secret);

/** A request does not say what follows the # in its address: the page's own events do, before it is sent. */
function noteFragment(ctx, url) {
  const [address, fragment] = String(url).split(/#(.*)/s);
  if (!fragment || ctx.given.size === 0 || !/^https?:/.test(address) || !URL.canParse(address)) return;
  const secrets = notFor(ctx, address);
  if (secrets.length === 0) return;
  if (fragment.length > READ_MAX / 40 || takesAway([fragment], null, secrets)) ctx.carrying.add(address);
}

async function watchNavigations(ctx) {
  if (ctx.routed) return;
  await ctx.context.route("**/*", (route) => onRoute(ctx, route));
  ctx.routed = true;
}

/** D-13 site lock: a top-level or pop-up navigation to another host is aborted (the page stays) and reported. */
async function onRoute(ctx, route) {
  const req = route.request();
  if (!req.isNavigationRequest()) return route.fallback();
  const leak = await leaks(ctx, req);
  if (leak === "secret") ctx.stopped = true;
  // What the site lock stops is stopped by it, and said as ever: a leak looks no different to the bot.
  const pass = () => {
    if (!leak) return route.fallback();
    if (leak === "unseen" && topLevel && pageOf(req) !== ctx.page) {
      // A window stopped before it showed anything is never heard of again (`onPopup`).
      const [url] = req.url().split("#");
      void route
        .abort("aborted")
        .then(() => openHere(ctx, url))
        .catch(() => {});
      return undefined;
    }
    return route.abort("aborted");
  };
  // A pop-up's first navigation is issued before its frame exists, so `frame()` throws for it: treat that as top
  // level (a subframe's navigation always has its frame).
  let topLevel = true;
  try {
    topLevel = req.frame().parentFrame() === null;
  } catch {
    topLevel = true;
  }
  if (!topLevel) return pass();
  const host = hostOf(req.url());
  if (!ctx.siteLock || hostInSite(ctx.siteLock, ctx.siteLockSubdomains, host)) return pass();
  if (
    (ctx.signingIn || signsInByHand(ctx, req.url()) || (ctx.allowCrossSite && host === ctx.approvedHost)) &&
    host
  )
    return pass();
  // ADR-0152: the site may send the page through the identity provider host the person signed in on (a silent renewal).
  // Not the bot: nothing on that host loads while it opens an address there or acts on a page.
  const linked = ctx.linkedHosts.includes(host ?? "");
  if (linked && ctx.openingHost !== host && !ctx.acting) return pass();
  const blocked = clip(host ?? "unknown", LIMITS.hostMax);
  ctx.opBlocked = { host: blocked };
  emit("blockedNavigation", { contextId: ctx.id, host: blocked });
  // net::ERR_ABORTED commits no error page: the current document stays.
  return route.abort("aborted");
}

/** Single-tab policy: a pop-up is never kept. An allowed one is opened in the context's page instead. */
async function onPopup(ctx, popup) {
  // A page the agent opened itself to see whether a sign-in holds (`proveSignIn`) closes by its own hand.
  await ctx.probe;
  if (popup === ctx.page || ctx.probes.has(popup)) return;
  if (ctx.probing) return void (await popup.close().catch(() => {}));
  if (ctx.privateOperation) {
    ctx.navCount++;
    await popup.close().catch(() => {});
    return;
  }
  await popup.waitForLoadState("domcontentloaded", { timeout: 5_000 }).catch(() => {});
  const url = popup.url();
  await popup.close().catch(() => {});
  await openHere(ctx, url);
}

/** Opens in the context's page what a window wanted to show, where that is allowed. */
async function openHere(ctx, url) {
  const host = hostOf(url);
  const allowed =
    !ctx.siteLock ||
    ctx.signingIn ||
    signsInByHand(ctx, url) ||
    hostInSite(ctx.siteLock, ctx.siteLockSubdomains, host ?? "");
  const leak = host && takesAway([url], null, notFor(ctx, url));
  if (!ctx.privateOperation && !ctx.probing && host && allowed && !leak) {
    await serialize(ctx, () => ctx.page.goto(url, { timeout: LIMITS.navigationTimeoutMs })).catch(() => {});
  }
}

/** site.mjs's `parseStorageState`, its plain `invalid_request` Error answered as the agent's own OpError. */
function storageStateOf(blob) {
  try {
    return parseStorageState(blob);
  } catch (err) {
    fail("invalid_request", String(err?.message ?? "storage state is not valid"));
  }
}

async function contextOpen(input) {
  const id = String(input.contextId ?? "");
  if (!/^[0-9a-f-]{36}$/i.test(id)) fail("invalid_request", "contextId is not a uuid");
  if (contexts.has(id)) fail("exists", "the browser context exists");
  if (contexts.size >= LIMITS.maxContexts) fail("limit_reached", "too many browser contexts");
  const siteLock = input.siteLock ? String(input.siteLock).toLowerCase() : null;
  const linkedHosts = linkedHostsOf(input.linkedHosts);
  const viewport = viewportOf(input.viewport);
  const storageState = storageStateOf(input.storageState);
  const phase = (name, since) => diag("open_phase", { ctx: id, phase: name, ms: Date.now() - since });
  let since = Date.now();
  const context = await browser.newContext({
    viewport,
    storageState,
    acceptDownloads: true,
    // A service worker could answer a navigation outside request routing (and so outside the site lock).
    serviceWorkers: "block",
  });
  phase("context", since);
  const ctx = {
    id,
    context,
    page: null,
    cdp: null,
    siteLock,
    siteLockSubdomains: input.siteLockSubdomains === true,
    linkedHosts,
    signInHost: siteLock,
    signingIn: false,
    /**
     * ADR-0188: the site the person was asked on when they first answered (`outside`), and until then the one their card
     * waits on. More than one when the page moved after they had touched it (`touched`): then only what is of all of them.
     */
    began: null,
    waitsAt: [],
    touched: false,
    typed: new Set(),
    typedCodes: new Set(),
    /** ADR-0188: each secret of a card in this sign-in, with the sites it was given for; whether one was stopped leaving. */
    given: new Map(),
    carrying: carriers(),
    stopped: false,
    /** The fields of the last card whose answers are hidden, whatever the caller says of them. */
    secretFields: new Set(),
    known: new Set(),
    said: "",
    handAt: 0,
    signInWaits: false,
    visited: new Set(),
    /** ADR-0188: the platform lets the bot look at this page of a sign-in (this op only). */
    looking: false,
    probing: false,
    /** The pages it opens itself for that, and the one it is opening. */
    probes: new Set(),
    probe: null,
    /** The last page a card asked something on, and what it called its fields; the addresses of every one. */
    door: null,
    asked: new Set(),
    /** ADR-0188: the last addresses the bot opened itself, newest first, without what they carry. */
    opened: [],
    /** The person typed on the page themselves while the sign-in waited: what is kept from the card may not be it. */
    byHand: false,
    /** The pages in the clear they typed on: only there may a sign-in in the clear be proved. */
    byHandClear: new Set(),
    /** ADR-0172: past the lock, the last host the person approved going to, and whether they typed there in a sign-in. */
    sentTo: null,
    typedAway: false,
    framesMutedUntil: 0,
    openingHost: null,
    acting: false,
    approvedHost: null,
    routed: false,
    memberId: input.memberId ?? null,
    viewport,
    mode: "small",
    takeover: false,
    outputEpoch: 0,
    privateOperation: null,
    allowCrossSite: false,
    opBlocked: null,
    opDownload: null,
    /** Address of a navigation → what of the identity provider was on its way (`noteWay`, `fetchedAsMember`). */
    ways: new Map(),
    navCount: 0,
    pendingNav: new Set(),
    pendingDownloads: 0,
    downloads: new Map(),
    /** ADR-0167: files of approved publications, and which of them this document was given. */
    files: new Map(),
    attached: new Set(),
    /** Publication -> how often this page tried to send it. */
    sent: new Map(),
    /** The bot may have left somebody's name for a page to put in a field: it typed one, or opened an address with data. */
    botNamed: false,
    /** The publication whose approved press on Reply came last in this document: a name after it is the site's. */
    answering: null,
    frames: null,
    worldScriptId: null,
    lastFocusSensitive: null,
    humanInput: false,
    buttons: 0,
    refs: new Set(),
    holdUntil: 0,
    lastUsed: Date.now(),
    queue: Promise.resolve(),
  };
  try {
    if (siteLock) await watchNavigations(ctx);
    since = Date.now();
    ctx.page = await context.newPage();
    phase("page", since);
    since = Date.now();
    ctx.cdp = await context.newCDPSession(ctx.page);
    await ctx.cdp.send("Page.enable");
    // A new document only: a site that changes its address in place still holds the file.
    ctx.cdp.on("Page.frameNavigated", ({ frame }) => {
      if (!frame.parentId) {
        ctx.attached.clear();
        ctx.answering = null;
      }
    });
    for (const event of ["Page.frameRequestedNavigation", "Page.windowOpen"])
      ctx.cdp.on(event, ({ url }) => noteFragment(ctx, url));
    await setWorldScript(ctx);
    phase("cdp", since);
    attachPage(ctx);
    context.on("page", (p) => onPopup(ctx, p));
  } catch (err) {
    await context.close().catch(() => {});
    throw err;
  }
  contexts.set(id, ctx);
  return { contextId: id, host: "about:blank" };
}

const HOST_RE = /^[a-z0-9.\-[\]:]{1,260}$/;
function linkedHostsOf(list) {
  const hosts = (Array.isArray(list) ? list : []).map((h) => String(h).toLowerCase());
  if (hosts.length > LIMITS.linkedHosts || hosts.some((h) => !HOST_RE.test(h)))
    fail("invalid_request", "linkedHosts is not a list of hosts");
  return hosts;
}

function viewportOf(v) {
  const width = Number(v?.width ?? LIMITS.small.width);
  const height = Number(v?.height ?? LIMITS.small.height);
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 200 ||
    height < 200 ||
    width > 4096 ||
    height > 4096
  ) {
    fail("invalid_request", "viewport out of range");
  }
  return { width, height };
}

async function withCrossSite(ctx, { allowCrossSite, crossSiteHost }, fn) {
  ctx.allowCrossSite = allowCrossSite === true;
  // The person approved one host, for one visit: it ends with the first page elsewhere.
  if (ctx.allowCrossSite) ctx.approvedHost = typeof crossSiteHost === "string" ? crossSiteHost : null;
  if (ctx.approvedHost) ctx.sentTo = ctx.approvedHost;
  ctx.opBlocked = null;
  ctx.opDownload = null;
  try {
    return await fn();
  } finally {
    ctx.allowCrossSite = false;
    if (hostOf(ctx.page.url()) !== ctx.approvedHost) ctx.approvedHost = null;
  }
}

/** Whether an address carries more than a path, which a page can put in its fields. */
const hasData = (url) => /[?#]./.test(url);

async function contextNavigate(input) {
  const ctx = getContext(input);
  return serialize(ctx, async () => {
    notPaused(ctx);
    const url = String(input.url ?? "");
    const host = hostOf(url);
    if (!host || !/^https?:/i.test(url) || url.length > 2000) fail("invalid_request", "an http(s) URL");
    saidByBot(ctx, new URL(url).href);
    // Whatever the data says: a name in it can be encoded in any way.
    if (hasData(url)) ctx.botNamed = true;
    ctx.answering = null;
    return withCrossSite(ctx, input, async () => {
      let response = null;
      ctx.openingHost = host;
      try {
        response = await ctx.page.goto(url, { waitUntil: "load", timeout: LIMITS.navigationTimeoutMs });
      } catch (err) {
        if (!ctx.opBlocked) {
          if (err?.name === "TimeoutError") fail("timeout", "the page did not load in time");
          fail("navigation_refused", "the page could not be loaded");
        }
      } finally {
        ctx.openingHost = null;
      }
      // An https refusal fails the tunnel (above); an http one is the proxy's own 403/502 answer, marked with
      // X-OCW-Egress (07.8-12): the same refusal, never a page the bot "reached" (07.8-13).
      if (refusedByProxy(response)) fail("navigation_refused", "the page could not be loaded");
      ctx.signInHost ??= hostOf(ctx.page.url());
      // Opened by address, with no answer in the page: another sign-in may begin here.
      if (!midway(ctx)) startOver(ctx);
      const { origin, pathname } = new URL(url);
      ctx.opened = [origin + pathname, ...ctx.opened.filter((o) => o !== origin + pathname)].slice(0, 2);
      const state = await pageState(ctx);
      return { ...state, blockedNavigation: ctx.opBlocked };
    });
  });
}

/** The egress proxy's own refusal of a plain-http request (its 403 or 502 with the X-OCW-Egress reason header). */
function refusedByProxy(response) {
  if (!response) return false;
  const status = response.status();
  return (status === 403 || status === 502) && typeof response.headers()["x-ocw-egress"] === "string";
}

const TEXT_ROLES = /^(textbox|searchbox|combobox|spinbutton)$/i;

/** The only view of a page the caller ever gets (redact.mjs over the accessibility tree). */
async function redactedSnapshot(ctx) {
  const read = await readOpenPage(ctx, async () => {
    const state = await readFieldState(ctx);
    return { ...state, ...(await ctx.cdp.send("Accessibility.getFullAXTree")) };
  });
  if (!read) return midway(ctx) ? { ...CLOSED_PAGE, text: CLOSED_STEP } : CLOSED_PAGE;
  const { facts, marks, secrets, nodes } = read;
  // What the page keeps in a closed shadow root is in no list of its fields: asked one by one.
  for (const n of nodes) {
    const id = n.backendDOMNodeId;
    if (!id || facts.has(id) || !TEXT_ROLES.test(n.role?.value ?? "")) continue;
    const secret = await callOnElement(ctx, id, "function () { return __ocwSignIn.secret(this); }").catch(
      () => true,
    );
    if (secret !== false) secrets.add(id);
  }
  // ADR-0152: which fields only the person's card fills, so that the platform refuses to type there.
  const named = (snap) => ({
    ...snap,
    nodes: snap.nodes.map((n) => {
      const id = backendIdFromRef(n.ref);
      const editable =
        !TEXT_ROLES.test(n.role) && /^(contenteditable|textarea)$/.test(facts.get(id)?.type ?? "");
      return { ...n, ...(secrets.has(id) ? { secret: true } : {}), ...(editable ? { editable } : {}) };
    }),
  });
  if (ctx.typed.size === 0) return named(serializeSnapshot(nodes, marks, facts));
  // ADR-0152: a page that repeats a password or a code it was given never shows it to the bot. On the raw names and
  // values, before the serializer collapses, cuts or quotes them. A number field's value is a number here.
  const hidden = hiddenFrom(ctx);
  const scrubbed = (v) => (v?.value == null ? v : { ...v, value: scrubTyped(v.value, hidden) });
  return named(
    serializeSnapshot(
      nodes.map((n) => ({ ...n, name: scrubbed(n.name), value: scrubbed(n.value) })),
      marks,
      facts,
    ),
  );
}

/** Out of the site a page asks for a sign-in only by a field that is for nothing else. */
const asksToSignIn = (ctx) => driverOf(ctx).signsIn(outside(ctx, hostOf(ctx.page.url())));

/**
 * `fn` with the page of a sign-in open to the bot's eyes, when the platform says that one is under way. Out of the site
 * that is only the document that asks for a sign-in now, whatever was typed before: the provider's other pages stay
 * closed, and a step of its that asks nothing (a list of accounts, an approval) is the person's, in the live view.
 */
async function whileLooking(ctx, input, fn) {
  const looking = input.signIn === true;
  notPaused(ctx, looking);
  const at = ctx.navCount;
  const away = closedToBot(ctx);
  ctx.looking = looking && away && (await asksToSignIn(ctx)) && at;
  try {
    return await fn();
  } finally {
    ctx.looking = false;
  }
}

async function contextSnapshot(input) {
  const ctx = getContext(input);
  return serialize(ctx, () => whileLooking(ctx, input, () => snapshotOf(ctx)));
}

async function snapshotOf(ctx) {
  const snap = await redactedSnapshot(ctx);
  const state = await pageState(ctx);
  ctx.refs = new Set(snap.nodes.map((n) => n.ref));
  const keysSecret = await focusIsSecret(ctx).catch(() => true);
  return { host: state.host, title: state.title, ...snap, ...(keysSecret ? { keysSecret } : {}) };
}

async function contextWait(input) {
  const ctx = getContext(input);
  return serialize(ctx, () => whileLooking(ctx, input, () => waitOn(ctx, input)));
}

async function waitOn(ctx, input) {
  const ms = Math.min(Math.max(Number(input.ms ?? 10_000) || 0, 0), 30_000);
  let ok = true;
  if (input.for === "time") await sleep(ms);
  else if (input.for === "load") {
    ok = await ctx.page.waitForLoadState("load", { timeout: ms || 1 }).then(
      () => true,
      () => false,
    );
  } else if (input.for === "text") {
    // Matched against the redacted snapshot, never the page's own text: a text probe must not become an oracle
    // for what a person typed (a contenteditable's text, for one).
    const text = String(input.text ?? "");
    if (text === "" || text.length > 200) fail("invalid_request", "a text of 1 to 200 characters");
    const until = Date.now() + ms;
    ok = false;
    for (;;) {
      const { text: seen } = await redactedSnapshot(ctx).catch(() => ({ text: "" }));
      if (seen.includes(text)) {
        ok = true;
        break;
      }
      if (Date.now() >= until) break;
      await sleep(250);
    }
  } else fail("invalid_request", "wait for load, text or time");
  return { ok, host: (await pageState(ctx)).host };
}

async function contextFrames(input) {
  const ctx = getContext(input);
  return serialize(ctx, async () => {
    const on = input.on !== false;
    if (on && !ctx.frames) await startFrames(ctx);
    if (!on && ctx.frames) await stopFrames(ctx);
    return { on: !!ctx.frames };
  });
}

async function startFrames(ctx) {
  const epoch = ctx.outputEpoch;
  if (!allowPublicOutput(ctx, epoch)) fail("paused", "Private operation in progress");
  const size = ctx.mode === "phone" ? ctx.viewport : ctx.mode === "expanded" ? LIMITS.expanded : LIMITS.small;
  let lastSize = "";
  ctx.frames = await startScreencast(
    ctx.cdp,
    {
      maxWidth: size.width,
      maxHeight: size.height,
      quality: LIMITS.jpegQuality,
      fps: () => (ctx.takeover ? LIMITS.controlFps : LIMITS.fps),
    },
    (jpeg, dims) => {
      if (!allowPublicOutput(ctx, epoch) || Date.now() < ctx.framesMutedUntil) return;
      const key = `${dims.width}x${dims.height}`;
      if (key !== lastSize) {
        lastSize = key;
        emit("size", { contextId: ctx.id, width: dims.width, height: dims.height });
      }
      sendJpeg(ctx.id, jpeg);
    },
  );
}

async function stopFrames(ctx) {
  const stop = ctx.frames;
  ctx.frames = null;
  await stop?.();
}

async function closeContext(ctx, reason) {
  contexts.delete(ctx.id);
  await stopFrames(ctx).catch(() => {});
  await ctx.context.close().catch(() => {});
  for (const d of ctx.downloads.values()) rmSync(d.path, { force: true });
  rmSync(join(FILES_DIR, ctx.id), { recursive: true, force: true });
  emit("closed", { contextId: ctx.id, reason });
}

async function contextClose(input) {
  const ctx = contexts.get(input.contextId);
  if (!ctx) return { closed: false };
  await serialize(ctx, () => closeContext(ctx, "closed"));
  return { closed: true };
}

// ---------------------------------------------------------------- bot actions on snapshot refs

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** After an action: let a navigation it started commit and load, and a download it started finish. */
async function settle(ctx) {
  await sleep(300);
  const until = Date.now() + 10_000;
  while (ctx.pendingNav.size > 0 && Date.now() < until) await sleep(50);
  // With linked hosts a slow navigation stays known: an act must not land on the page it brings (`contextAct`).
  if (ctx.linkedHosts.length === 0) ctx.pendingNav.clear();
  await ctx.page.waitForLoadState("load", { timeout: 10_000 }).catch(() => {});
  const downloadsUntil = Date.now() + 30_000;
  while (ctx.pendingDownloads > 0 && Date.now() < downloadsUntil) await sleep(50);
}

function resolveRef(ctx, ref) {
  const id = backendIdFromRef(ref);
  if (id === null || !ctx.refs?.has(ref)) fail("element_gone", "the element is gone; take a new snapshot");
  return id;
}

/** The element's box (CSS pixels, viewport) after scrolling it into view, or element_gone. */
async function boxOf(ctx, backendNodeId) {
  try {
    await ctx.cdp.send("DOM.scrollIntoViewIfNeeded", { backendNodeId });
    const { quads } = await ctx.cdp.send("DOM.getContentQuads", { backendNodeId });
    if (!quads?.length) fail("element_gone", "the element is not visible");
    return quadBox(quads);
  } catch (err) {
    if (err instanceof OpError) throw err;
    fail("element_gone", "the element is gone; take a new snapshot");
  }
}

function quadBox(quads) {
  const xs = quads.flatMap((q) => [q[0], q[2], q[4], q[6]]);
  const ys = quads.flatMap((q) => [q[1], q[3], q[5], q[7]]);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

/** Call `fn` on the element in the agent's isolated world (never the page's), returning a JSON value. */
async function callOnElement(ctx, backendNodeId, fn, args = []) {
  const contextId = await worldContextId(ctx);
  let objectId;
  try {
    ({
      object: { objectId },
    } = await ctx.cdp.send("DOM.resolveNode", { backendNodeId, executionContextId: contextId }));
  } catch {
    fail("element_gone", "the element is gone; take a new snapshot");
  }
  try {
    const { result } = await ctx.cdp.send("Runtime.callFunctionOn", {
      objectId,
      functionDeclaration: fn,
      arguments: args.map((value) => ({ value })),
      returnByValue: true,
    });
    return result?.value;
  } finally {
    await ctx.cdp.send("Runtime.releaseObject", { objectId }).catch(() => {});
  }
}

async function mouseClick(cdp, x, y, still = () => {}) {
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none" });
  await still();
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x,
    y,
    button: "left",
    buttons: 1,
    clickCount: 1,
  });
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x,
    y,
    button: "left",
    buttons: 0,
    clickCount: 1,
  });
}

const FOCUS_FOR_TYPING = `function (atEnd) {
  const el = this;
  const t = el.localName === "input" ? String(el.type || "text").toLowerCase() : null;
  const nonText = ["button", "checkbox", "radio", "submit", "reset", "file", "image", "range", "color", "hidden"];
  const textual = el.localName === "textarea" || el.isContentEditable || (t !== null && !nonText.includes(t));
  if (!textual || el.disabled || el.readOnly) return false;
  el.focus();
  if (atEnd && typeof el.setSelectionRange === "function") el.setSelectionRange(el.value.length, el.value.length);
  else if (typeof el.select === "function") el.select();
  else {
    const r = document.createRange();
    r.selectNodeContents(el);
    if (atEnd) r.collapse(false);
    const s = getSelection();
    s.removeAllRanges();
    s.addRange(r);
  }
  return true;
}`;

const VALUE_OF = `function () {
  return String(this.isContentEditable ? this.innerText : (this.value ?? ""));
}`;

const SELECT_OPTION = `function (wanted) {
  if (this.localName !== "select" || this.disabled) return "not_select";
  const o = Array.from(this.options).find((o) => o.value === wanted || o.label === wanted || o.text.trim() === wanted);
  if (!o) return "no_option";
  this.value = o.value;
  this.dispatchEvent(new Event("input", { bubbles: true }));
  this.dispatchEvent(new Event("change", { bubbles: true }));
  return "ok";
}`;

/** `still`: throws when the page is no longer the one the act was checked on; called right before each input. */
async function perform(ctx, action, backendNodeId, input, still) {
  const cdp = ctx.cdp;
  if (action === "click") {
    const b = await boxOf(ctx, backendNodeId);
    const at = { x: b.x + b.width / 2, y: b.y + b.height / 2 };
    await notSecretPick(ctx, at);
    await mouseClick(cdp, at.x, at.y, still);
  } else if (action === "type") {
    const text = String(input.text ?? "");
    if (text.length > LIMITS.textMax) fail("invalid_request", `text over ${LIMITS.textMax} characters`);
    await boxOf(ctx, backendNodeId);
    // The name of the person an answer goes to, which the site wrote, stays in front of the approved text.
    const held = input.only ? await callOnElement(ctx, backendNodeId, VALUE_OF) : "";
    const atEnd = String(held).trim() !== "" && unwritten(String(held), siteNamed(ctx, input.only));
    const ok = await callOnElement(ctx, backendNodeId, FOCUS_FOR_TYPING, [atEnd]);
    if (ok !== true) fail("invalid_request", "the element is not editable");
    await notSecretFocus(ctx);
    still();
    if (text === "") {
      await cdp.send("Input.dispatchKeyEvent", {
        type: "rawKeyDown",
        key: "Backspace",
        code: "Backspace",
        windowsVirtualKeyCode: 8,
      });
      await cdp.send("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: "Backspace",
        code: "Backspace",
        windowsVirtualKeyCode: 8,
      });
    } else await cdp.send("Input.insertText", { text });
  } else if (action === "attach") {
    await attachFiles(ctx, backendNodeId, input.only.files, still);
  } else if (action === "select") {
    const option = String(input.option ?? "");
    if (option === "" || option.length > 200) fail("invalid_request", "an option of 1 to 200 characters");
    still();
    const res = await callOnElement(ctx, backendNodeId, SELECT_OPTION, [option]);
    if (res === "not_select") fail("invalid_request", "the element is not a list");
    if (res !== "ok") fail("invalid_request", "no such option");
  } else if (action === "press") {
    const key = String(input.key ?? "");
    if (!KEY.test(key)) fail("invalid_request", "a key name");
    if (backendNodeId !== null) {
      try {
        await cdp.send("DOM.focus", { backendNodeId });
      } catch {
        fail("element_gone", "the element is gone; take a new snapshot");
      }
    }
    if (writes(action, input)) await notSecretFocus(ctx);
    still();
    try {
      await ctx.page.keyboard.press(key);
    } catch {
      fail("invalid_request", "unknown key");
    }
  } else if (action === "scroll") {
    const dir = input.direction ?? "down";
    const d = { up: [0, -400], down: [0, 400], left: [-400, 0], right: [400, 0] }[dir];
    if (!d) fail("invalid_request", "a scroll direction");
    let at = { x: ctx.viewport.width / 2, y: ctx.viewport.height / 2 };
    if (backendNodeId !== null) {
      const b = await boxOf(ctx, backendNodeId);
      at = { x: b.x + b.width / 2, y: b.y + b.height / 2 };
    }
    await cdp.send("Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: at.x,
      y: at.y,
      deltaX: d[0],
      deltaY: d[1],
    });
  } else fail("invalid_request", "unknown action");
}

/** Keys that write nothing in any field: an arrow changes a list or a number. */
const MOVES = /^(Enter|Tab|Shift\+Tab|Escape|Backspace|Delete)$/;
const writes = (action, input) =>
  action === "type" || action === "select" || (action === "press" && !MOVES.test(String(input.key ?? "")));
/** One key, with modifiers before it (contracts `BROWSER_KEY_RE`): two would write past the field that was checked. */
const KEY =
  /^(?:(?:Control|ControlOrMeta|Alt|Meta|Shift)\+){0,4}(?:[A-Za-z0-9]|Enter|Tab|Escape|Backspace|Delete|Insert|Space|Home|End|PageUp|PageDown|Arrow(?:Up|Down|Left|Right)|F(?:[1-9]|1[0-2]))$/;
const FRAMES = new Set(["iframe", "frame", "object", "embed", "fencedframe"]);
const SECRET_FIELD = "a password or a code is the person's to give";

/**
 * ADR-0152: passwords and one-time codes reach a page from the person's card or their own hands, never from the bot,
 * whoever told it one.
 */
async function notSecret(ctx, action, backendNodeId, input) {
  const picks = action === "click" || action === "attach";
  if (backendNodeId === null || !(picks || writes(action, input))) return;
  const contextId = await worldContextId(ctx);
  await ctx.cdp.send("Runtime.evaluate", { contextId, expression: `(${installSignInWorld})()` });
  const secret = await callOnElement(
    ctx,
    backendNodeId,
    picks
      ? "function () { return __ocwSignIn.secretPick(this); }"
      : "function () { return __ocwSignIn.secret(this); }",
  );
  if (secret !== false) fail("secret_field", SECRET_FIELD);
}

/** The same for what lies under the click, whatever the bot named: a list of a password's characters may be there. */
async function notSecretPick(ctx, { x, y }) {
  // The click is placed in the viewport, this query in the document.
  const { cssLayoutViewport: at } = await ctx.cdp.send("Page.getLayoutMetrics");
  const hit = await ctx.cdp
    .send("DOM.getNodeForLocation", { x: Math.round(x + at.pageX), y: Math.round(y + at.pageY) })
    .catch(() => null);
  if (!hit?.backendNodeId) return;
  const secret = await callOnElement(
    ctx,
    hit.backendNodeId,
    "function () { return __ocwSignIn.secretPick(this); }",
  );
  if (secret !== false) fail("secret_field", SECRET_FIELD);
}

/**
 * The same for where the keys land now, asked right before they are sent: a page can hand the focus of one field to
 * another. Read through the protocol, which sees into closed shadow roots. What is in a frame is not seen: refused.
 */
async function notSecretFocus(ctx) {
  if (await focusIsSecret(ctx)) fail("secret_field", SECRET_FIELD);
}

async function focusIsSecret(ctx) {
  const { cdp } = ctx;
  const contextId = await worldContextId(ctx);
  const objectGroup = `ocw-${randomBytes(6).toString("hex")}`;
  try {
    await cdp.send("Runtime.evaluate", { contextId, expression: `(${installSignInWorld})()` });
    let { result: focused } = await cdp.send("Runtime.evaluate", {
      contextId,
      expression: "document.activeElement",
      objectGroup,
    });
    while (focused.objectId) {
      const { objectId } = focused;
      const { node } = await cdp.send("DOM.describeNode", { objectId, pierce: true });
      if (node.frameId || node.contentDocument || FRAMES.has(node.localName)) return true;
      const root = (node.shadowRoots ?? []).find((r) => r.shadowRootType !== "user-agent");
      if (root) {
        const { object } = await cdp.send("DOM.resolveNode", {
          backendNodeId: root.backendNodeId,
          executionContextId: contextId,
          objectGroup,
        });
        const inner = await cdp.send("Runtime.callFunctionOn", {
          objectId: object.objectId,
          functionDeclaration: "function () { return this.activeElement; }",
          objectGroup,
        });
        if (inner.result.objectId) {
          focused = inner.result;
          continue;
        }
      }
      const { result } = await cdp.send("Runtime.callFunctionOn", {
        objectId,
        functionDeclaration: "function () { return __ocwSignIn.secret(this); }",
        returnByValue: true,
      });
      return result.value !== false;
    }
    return false;
  } finally {
    await cdp.send("Runtime.releaseObjectGroup", { objectGroup }).catch(() => {});
  }
}

// ---------------------------------------------------------------- an approved publication (ADR-0167)

/** A file that arrived whole. */
const fileOf = (ctx, id) => {
  const file = ctx.files.get(id);
  return file && file.size === file.total ? file : fail("not_found", "no such file");
};

/**
 * Part of a file of an approved publication, in order: `at` is where it goes, `total` the size of the whole file. Kept
 * until the page closes, or until a later publication (`keep`: its files) needs the room.
 */
async function contextFile(input) {
  const ctx = getContext(input);
  return serialize(ctx, async () => {
    const fileId = String(input.fileId ?? "");
    if (!UUID.test(fileId)) fail("invalid_request", "a file id");
    const part = Buffer.from(String(input.data ?? ""), "base64");
    const known = ctx.files.get(fileId);
    const at = Number(input.at ?? 0);
    const total = Number(input.total ?? part.length);
    if (at !== 0 && (at !== known?.size || total !== known.total))
      fail("invalid_request", "the parts of a file in order");
    if (at + part.length > total) fail("invalid_request", "more than the whole file");
    const keep = new Set([fileId, ...(Array.isArray(input.keep) ? input.keep : [])]);
    const used = () => [...ctx.files].reduce((n, [id, f]) => (id === fileId ? n : n + f.total), 0);
    for (const [id, f] of [...ctx.files]) {
      if (used() + total <= LIMITS.filesMaxBytes) break;
      if (keep.has(id)) continue;
      rmSync(f.path, { force: true });
      ctx.files.delete(id);
    }
    if (used() + total > LIMITS.filesMaxBytes) fail("too_large", "too many files for this page");
    let path = known?.path;
    if (at === 0) {
      const dir = join(FILES_DIR, ctx.id, fileId);
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      // The site sees this name. It never becomes a path of its own.
      const name = String(input.name ?? "")
        .replace(/[\p{Cc}\\/]/gu, "_")
        .replace(/^\.+/, "");
      path = join(dir, clip(name, 200) || "file");
    }
    try {
      appendFileSync(path, part, { mode: 0o600 });
    } catch (err) {
      rmSync(path, { force: true });
      ctx.files.delete(fileId);
      throw err;
    }
    ctx.files.set(fileId, { path, size: at + part.length, total });
    return { size: at + part.length };
  });
}

/** Opens the page's own file chooser with a click and answers it; else the page's only file field. */
async function attachFiles(ctx, backendNodeId, ids, still) {
  const files = ids.map((id) => ({ id, path: fileOf(ctx, id).path }));
  const chooser = ctx.page.waitForEvent("filechooser", { timeout: LIMITS.fileChooserMs }).catch(() => null);
  const b = await boxOf(ctx, backendNodeId);
  const at = { x: b.x + b.width / 2, y: b.y + b.height / 2 };
  await notSecretPick(ctx, at);
  await mouseClick(ctx.cdp, at.x, at.y, still);
  const opened = await chooser;
  // A drop area opens nothing on a click, and its field is hidden behind it.
  const field = ctx.page.locator('input[type="file"]');
  if (!opened && (await field.count()) !== 1) fail("no_file_field", "this element takes no file");
  const many = opened ? opened.isMultiple() : (await field.getAttribute("multiple")) !== null;
  // A field for one file at a time gets the next one that is not in the page yet.
  const chosen = many ? files : [files.find((f) => !ctx.attached.has(f.id)) ?? files[0]];
  still();
  // Before it is handed over: from here on the page may hold it.
  for (const f of chosen) ctx.attached.add(f.id);
  const paths = chosen.map((f) => f.path);
  await (opened ? opened.setFiles(paths) : field.setInputFiles(paths));
}

/** Refusals of `perform` that come before the mouse or a key moves. */
const NOTHING_CLICKED = new Set(["element_gone", "invalid_request", "secret_field"]);
/** How often a publication may be tried: a button that is not ready yet sends nothing. */
const SEND_TRIES = 3;
const SENT = Number.POSITIVE_INFINITY;

async function writtenNow(ctx, backendNodeId) {
  if (backendNodeId !== null) return callOnElement(ctx, backendNodeId, String(writtenIn));
  const contextId = await worldContextId(ctx);
  const { result } = await ctx.cdp.send("Runtime.evaluate", {
    contextId,
    expression: `(${writtenIn})()`,
    returnByValue: true,
  });
  return result?.value;
}

/** Whether a name in front of an answer can only be the site's: nothing but this publication's steps came after Reply. */
const siteNamed = (ctx, only) => !ctx.botNamed && ctx.answering !== null && ctx.answering === only?.id;

/** Whether this step sends the publication. Refuses it when the page holds anything else, or not all of it. */
async function sendsApproved(ctx, only, backendNodeId) {
  const { step } = only;
  if (!["move", "type", "answer", "post", "send"].includes(step)) fail("invalid_request", "a step");
  if ((ctx.sent.get(only.id) ?? 0) >= SEND_TRIES) fail("publish_first", "this publication was already sent");
  // Typing replaces what a field holds, and it sends nothing.
  if (step === "type") return false;
  const page = await writtenNow(ctx, backendNodeId);
  const state = page ? composerState(page.fields, only, ctx.attached, siteNamed(ctx, only)) : null;
  if (state === null) fail("content_changed", "the page holds another text or file");
  if (step === "move") {
    ctx.answering = null;
    return false;
  }
  // A link of the page can carry a name too.
  if (state === "blank" && step === "answer" && !hasData(ctx.page.url())) ctx.answering = only.id;
  // An empty answer sends nothing. An empty post may: the site can have put a link or somebody's post in its composer.
  if (state === "blank" && (step === "answer" || (step === "post" && !page.inComposer))) return false;
  if (state !== "ready") fail("content_changed", "the page does not hold the whole publication");
  return true;
}

/**
 * After the click that sends: a composer that still holds the text sent nothing. Without a text, it is the button that is
 * still there. A site takes a moment to close it.
 */
async function wasSent(ctx, only, backendNodeId) {
  const until = Date.now() + LIMITS.sentWaitMs;
  for (;;) {
    const held =
      only.text.trim() === ""
        ? (await callOnElement(ctx, backendNodeId, String(buttonNow)).catch(() => null))?.there
        : (await writtenNow(ctx, null).catch(() => null))?.fields.some((f) => holds(f.text, only.text));
    if (!held) return true;
    if (Date.now() > until) return false;
    await sleep(100);
  }
}

async function contextAct(input) {
  const ctx = getContext(input);
  return serialize(ctx, async () => {
    notPaused(ctx);
    const action = String(input.action ?? "");
    let backendNodeId = null;
    let before = 0;
    let sent = false;
    if (input.ref !== undefined) backendNodeId = resolveRef(ctx, input.ref);
    else if (action !== "press" && action !== "scroll") fail("invalid_request", "this action names a ref");
    if (action === "attach" && !input.only?.files?.length) fail("invalid_request", "attach names its files");
    if (
      !input.only &&
      (action === "press"
        ? /(?:^|\+)[a-z0-9]$/i.test(String(input.key ?? ""))
        : String(input.text ?? "").includes("@"))
    )
      ctx.botNamed = true;
    if (!input.only && action !== "scroll") ctx.answering = null;
    if (typeof input.text === "string") saidByBot(ctx, input.text);
    else if (action === "press" && [...String(input.key ?? "")].length === 1) saidByBot(ctx, input.key);
    return withCrossSite(ctx, input, async () => {
      ctx.acting = true;
      try {
        // From here nothing starts towards a linked host; what was on its way there lands first.
        const until = Date.now() + 5_000;
        while (ctx.linkedHosts.length > 0 && ctx.pendingNav.size > 0 && Date.now() < until) await sleep(50);
        before = ctx.navCount;
        const still = () => {
          if (ctx.linkedHosts.length === 0) return;
          if (closedToBot(ctx) || ctx.pendingNav.size > 0 || ctx.navCount !== before)
            fail("element_gone", "the page is moving; take a new snapshot");
        };
        still();
        await notSecret(ctx, action, backendNodeId, input);
        const sends = input.only ? await sendsApproved(ctx, input.only, backendNodeId) : false;
        const tried = sends ? (ctx.sent.get(input.only.id) ?? 0) : 0;
        // A button the site has switched off, while a video uploads for example, sends nothing and is no try.
        const off = sends && (await callOnElement(ctx, backendNodeId, String(buttonNow)))?.off;
        // Counted before the click: if the page never answers, nobody can say that it was not sent.
        if (sends) ctx.sent.set(input.only.id, SENT);
        try {
          await perform(ctx, action, backendNodeId, input, still);
        } catch (err) {
          if (sends && NOTHING_CLICKED.has(err?.code)) ctx.sent.set(input.only.id, tried);
          throw err;
        }
        await settle(ctx);
        if (sends) {
          const gone = await wasSent(ctx, input.only, backendNodeId);
          const tries = tried + (off ? 0 : 1);
          sent = gone || tries >= SEND_TRIES;
          ctx.sent.set(input.only.id, sent ? SENT : tries);
          // Its files left with it: the next publication of this page starts without any.
          if (gone) ctx.attached.clear();
        }
      } finally {
        ctx.acting = false;
      }
      return {
        navigated: ctx.navCount > before,
        blockedNavigation: ctx.opBlocked,
        download: ctx.opDownload,
        ...(sent ? { sent } : {}),
      };
    });
  });
}

// ---------------------------------------------------------------- masked screenshots (D-07)

/** Viewport boxes of every field the snapshot would redact, and of every frame once a person typed on this page. */
async function maskRects(ctx) {
  const { facts, marks } = await readFieldState(ctx);
  const { nodes } = await ctx.cdp.send("Accessibility.getFullAXTree");
  const ids = new Set(marks);
  const hidden = hiddenFrom(ctx);
  for (const node of nodes) {
    if (!node.backendDOMNodeId) continue;
    const said = `${node.name?.value ?? ""}\n${node.value?.value ?? ""}`;
    if (isSensitive(node, marks, facts) || (hidden.size > 0 && scrubTyped(said, hidden) !== said))
      ids.add(node.backendDOMNodeId);
  }
  for (const [id, f] of facts) if (isSensitiveField(f)) ids.add(id);
  if (ctx.humanInput || ctx.linkedHosts.length > 0) {
    // Fields inside frames are outside this document's tree: after a takeover, whole frames are masked. So are they while
    // the browser holds the member's identity provider, whose pages the site can embed (ADR-0152).
    // Read through the protocol: a page can keep a frame in a closed shadow root.
    const { root } = await ctx.cdp.send("DOM.getDocument", { depth: -1, pierce: true });
    const todo = [root];
    for (let n = todo.pop(); n; n = todo.pop()) {
      // By what it holds as well as by its name: `x:iframe` is a frame too.
      if (n.contentDocument || /^(iframe|frame|fencedframe|embed|object)$/i.test(n.localName || n.nodeName))
        ids.add(n.backendNodeId);
      else todo.push(...(n.children ?? []), ...(n.shadowRoots ?? []));
    }
  }
  const rects = [];
  for (const backendNodeId of ids) {
    const { quads } = await ctx.cdp
      .send("DOM.getContentQuads", { backendNodeId })
      .catch(() => ({ quads: [] }));
    if (quads?.length) rects.push(quadBox(quads));
  }
  return rects;
}

async function contextScreenshot(input) {
  const ctx = getContext(input);
  return serialize(ctx, async () => {
    notPaused(ctx);
    const format = input.format === "png" ? "png" : "jpeg";
    const shot = await readOpenPage(ctx, async () =>
      maskedScreenshot(ctx.cdp, await maskRects(ctx), { format }),
    );
    if (!shot) fail("paused", "this page is not the bot's to see");
    if (Buffer.byteLength(shot.data, "base64") > LIMITS.screenshotMaxBytes)
      fail("too_large", "the screenshot is too large");
    return shot;
  });
}

// ---------------------------------------------------------------- takeover input (D-07, P-10)

const NAMED_KEYS = {
  Enter: [13, "\r"],
  Tab: [9],
  Backspace: [8],
  Delete: [46],
  Escape: [27],
  ArrowLeft: [37],
  ArrowUp: [38],
  ArrowRight: [39],
  ArrowDown: [40],
  Home: [36],
  End: [35],
  PageUp: [33],
  PageDown: [34],
  Shift: [16],
  Control: [17],
  Alt: [18],
  Meta: [91],
  " ": [32, " "],
};

function keyCode(key) {
  if (NAMED_KEYS[key]) return NAMED_KEYS[key][0];
  if (key.length === 1) {
    const c = key.toUpperCase().charCodeAt(0);
    if ((c >= 65 && c <= 90) || (c >= 48 && c <= 57)) return c;
  }
  return 0;
}

const isCoord = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 4096;
const MOUSE_TYPES = { move: "mouseMoved", down: "mousePressed", up: "mouseReleased" };
const BUTTON_BITS = { none: 0, left: 1, right: 2, middle: 4 };

/** One `LiveInputFrame`. Its payload is applied to the page and never written anywhere else. */
async function dispatchInput(ctx, ev) {
  const cdp = ctx.cdp;
  const bad = () => fail("invalid_request", "a malformed input event");
  if (typeof ev !== "object" || ev === null) bad();
  if (ev.type === "key") {
    if (typeof ev.key !== "string" || ev.key.length < 1 || ev.key.length > 32) bad();
    if (typeof ev.code !== "string" || ev.code.length < 1 || ev.code.length > 32) bad();
    if (ev.event !== "down" && ev.event !== "up") bad();
    const modifiers = Number.isInteger(ev.modifiers) ? ev.modifiers & 15 : 0;
    const printable = [...ev.key].length === 1;
    const text =
      ev.event === "down" && (modifiers & 6) === 0
        ? (NAMED_KEYS[ev.key]?.[1] ?? (printable ? ev.key : undefined))
        : undefined;
    await cdp.send("Input.dispatchKeyEvent", {
      type: ev.event === "up" ? "keyUp" : text ? "keyDown" : "rawKeyDown",
      key: ev.key,
      code: ev.code,
      modifiers,
      windowsVirtualKeyCode: keyCode(ev.key),
      ...(text ? { text, unmodifiedText: text } : {}),
    });
  } else if (ev.type === "text") {
    if (typeof ev.text !== "string" || ev.text.length < 1 || ev.text.length > 1000) bad();
    await cdp.send("Input.insertText", { text: ev.text });
  } else if (ev.type === "mouse") {
    if (!MOUSE_TYPES[ev.event] || !isCoord(ev.x) || !isCoord(ev.y) || !(ev.button in BUTTON_BITS)) bad();
    if (ev.event === "down") ctx.buttons |= BUTTON_BITS[ev.button];
    if (ev.event === "up") ctx.buttons &= ~BUTTON_BITS[ev.button];
    await cdp.send("Input.dispatchMouseEvent", {
      type: MOUSE_TYPES[ev.event],
      x: ev.x,
      y: ev.y,
      button: ev.button,
      buttons: ctx.buttons,
      clickCount: ev.event === "move" ? 0 : 1,
    });
  } else if (ev.type === "wheel") {
    const delta = (v) => typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= 10_000;
    if (!isCoord(ev.x) || !isCoord(ev.y) || !delta(ev.dx) || !delta(ev.dy)) bad();
    await cdp.send("Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: ev.x,
      y: ev.y,
      deltaX: ev.dx,
      deltaY: ev.dy,
    });
  } else if (ev.type === "touch") {
    if ((ev.event !== "start" && ev.event !== "end") || !isCoord(ev.x) || !isCoord(ev.y)) bad();
    if (ctx.mode === "phone") {
      await cdp.send("Input.dispatchTouchEvent", {
        type: ev.event === "start" ? "touchStart" : "touchEnd",
        touchPoints: ev.event === "start" ? [{ x: ev.x, y: ev.y }] : [],
      });
    } else {
      await cdp.send("Input.dispatchMouseEvent", {
        type: ev.event === "start" ? "mousePressed" : "mouseReleased",
        x: ev.x,
        y: ev.y,
        button: "left",
        buttons: ev.event === "start" ? 1 : 0,
        clickCount: 1,
      });
    }
  } else bad();
}

const mayMoveFocus = (ev) => !(ev.type === "wheel" || (ev.type === "mouse" && ev.event === "move"));

/** `focus { sensitive }` when the focused field changes between password-like and not (never its value). */
async function reportFocus(ctx) {
  const contextId = await worldContextId(ctx);
  const { result } = await ctx.cdp.send("Runtime.evaluate", {
    contextId,
    expression: "__ocw.focusFacts()",
    returnByValue: true,
  });
  const facts = result?.value ?? null;
  const sensitive = facts ? isSensitiveField(facts) : false;
  if (sensitive !== ctx.lastFocusSensitive) {
    ctx.lastFocusSensitive = sensitive;
    emit("focus", { contextId: ctx.id, sensitive });
  }
}

async function contextTakeover(input) {
  const ctx = getContext(input);
  return serialize(ctx, async () => {
    const active = (input.active ?? input.on) === true;
    ctx.takeover = active;
    await setWorldScript(ctx);
    await worldContextId(ctx);
    if (active) await reportFocus(ctx).catch(() => {});
    else ctx.buttons = 0;
    return { active };
  });
}

const isTyping = (ev) => ev?.type === "text" || ev?.type === "key";

async function contextInput(input) {
  const ctx = getContext(input);
  return serialize(ctx, async () => {
    if (!ctx.takeover) fail("invalid_request", "no takeover is active");
    const events = Array.isArray(input.events) ? input.events : [];
    if (events.length < 1 || events.length > 64) fail("invalid_request", "1 to 64 input events");
    ctx.humanInput = true;
    ctx.handAt = Date.now();
    // The hosts the person signs in on ("Continue with …"): their session is linked to them, as when the card types.
    const at = ctx.page.url();
    if (
      ctx.signInWaits &&
      at.startsWith("https:") &&
      !(ctx.siteLock && hostInSite(ctx.siteLock, ctx.siteLockSubdomains, hostOf(at)))
    ) {
      ctx.visited.delete(hostOf(at));
      ctx.visited.add(hostOf(at));
      // Looking around there, or a click on a banner, is not signing in there.
      if (events.some(isTyping)) ctx.typedAway = true;
    }
    // Before their hands move the page anywhere: a click or a touch takes them to their provider too.
    if (ctx.signInWaits && hostOf(at) && events.some((e) => e && mayMoveFocus(e))) {
      if (ctx.waitsAt.length === 0) ctx.waitsAt = [beginsAt(ctx, null, hostOf(at))];
      ctx.touched = true;
    }
    if (ctx.signInWaits && events.some(isTyping)) {
      ctx.byHand = true;
      if (ctx.waitsAt.length > 0) ctx.began ??= ctx.waitsAt;
      if (at.startsWith("http:")) ctx.byHandClear.add(new URL(at).origin);
    }
    for (const ev of events) await dispatchInput(ctx, ev);
    // A pointer that only moved or scrolled changed no focus: no page evaluation for it (ADR-0153).
    if (events.some(mayMoveFocus)) await reportFocus(ctx).catch(() => {});
    return { applied: events.length };
  });
}

// ---------------------------------------------------------------- resize, hold (D-06, D-12)

async function contextResize(input) {
  const ctx = getContext(input);
  return serialize(ctx, async () => {
    const mode = input.mode ?? "custom";
    let size;
    if (mode === "small") size = LIMITS.small;
    else if (mode === "expanded") size = LIMITS.expanded;
    else if (mode === "phone" || mode === "custom")
      size = viewportOf({ width: input.width, height: input.height });
    else fail("invalid_request", "mode small, expanded, phone or custom");
    const mobile = mode === "phone";
    await ctx.cdp.send("Emulation.setDeviceMetricsOverride", {
      width: size.width,
      height: size.height,
      deviceScaleFactor: 1,
      mobile,
    });
    await ctx.cdp.send("Emulation.setTouchEmulationEnabled", {
      enabled: mobile,
      ...(mobile ? { maxTouchPoints: 5 } : {}),
    });
    ctx.viewport = { width: size.width, height: size.height };
    ctx.mode = mode;
    if (ctx.frames) {
      await stopFrames(ctx);
      await startFrames(ctx);
    }
    return { mode, width: size.width, height: size.height };
  });
}

/**
 * 07.8-21 (D-08, D-13, P-18): site-locks an open context in place after a member signed in to it by hand, so it
 * behaves from now on as a context opened with their sealed session: other hosts are blocked and reported, and the
 * export keeps this host's state only. Idempotent for the same host; another host is refused.
 */
async function contextLock(input) {
  const ctx = getContext(input);
  const lock = typeof input.siteLock === "string" ? input.siteLock.toLowerCase() : "";
  const subdomains = input.siteLockSubdomains === true;
  const linkedHosts = linkedHostsOf(input.linkedHosts);
  if (!HOST_RE.test(lock)) fail("invalid_request", "siteLock is not a host");
  // Only the same lock again, its own site (a host's registrable domain), or the site a sign-in on this page ended on:
  // the card's, or one the person did by hand, for a site they had approved going to (ADR-0172).
  const byHand = ctx.typedAway && ctx.sentTo !== null && hostInSite(lock, subdomains, ctx.sentTo);
  if (
    ctx.siteLock &&
    ctx.siteLock !== lock &&
    !ctx.signingIn &&
    !byHand &&
    !hostInSite(lock, subdomains, ctx.siteLock)
  )
    fail("invalid_request", "the context is locked to another host");
  return serialize(ctx, async () => {
    ctx.siteLock = lock;
    ctx.siteLockSubdomains = subdomains;
    // What was noted looked at the hosts linked until now.
    ctx.ways.clear();
    ctx.linkedHosts = linkedHosts;
    ctx.approvedHost = null;
    ctx.signInHost = lock;
    ctx.signingIn = false;
    ctx.began = null;
    startOver(ctx);
    // A used code is worth nothing now, and hiding every number of its length would blank the page's own.
    for (const code of ctx.typedCodes) {
      ctx.typed.delete(code);
      ctx.given.delete(code);
    }
    ctx.typedCodes.clear();
    ctx.visited.clear();
    ctx.sentTo = null;
    ctx.typedAway = false;
    ctx.byHand = false;
    ctx.byHandClear.clear();
    ctx.door = null;
    ctx.asked.clear();
    ctx.memberId = typeof input.memberId === "string" ? input.memberId : ctx.memberId;
    await watchNavigations(ctx);
    return { locked: true };
  });
}

// ---------------------------------------------------------------- sign-in form (ADR-0152)

const driverOf = (ctx) =>
  createSignInDriver({
    cdp: ctx.cdp,
    world: () => worldContextId(ctx),
    loading: () => ctx.pendingNav.size > 0,
    click: (x, y, still) => mouseClick(ctx.cdp, x, y, still),
    enter: () => ctx.page.keyboard.press("Enter"),
  });

/** The page's own words as the platform gets them: clipped, and never repeating what the person typed. */
const saidByPage = (ctx, text, max) => (text ? clip(scrubTyped(text, ctx.typed), max) : null);

const FIELD_KINDS = new Set(["username", "password", "code", "text"]);

/** `{ id, ref, kind }` lists as the API sends them: its own ids, the refs of the bot's last snapshot. */
function specOf(ctx, input) {
  const list = (v, max) => {
    const items = Array.isArray(v) ? v : [];
    if (items.length > max) fail("invalid_request", "too many elements");
    return items.map((x) => ({ id: String(x?.id), kind: String(x?.kind), node: resolveRef(ctx, x?.ref) }));
  };
  const fields = list(input.fields, 6);
  if (fields.some((f) => !FIELD_KINDS.has(f.kind))) fail("invalid_request", "a field kind");
  const options = list(input.options, 12);
  const one = (ref) => (typeof ref === "string" ? resolveRef(ctx, ref) : null);
  const [submit, remember] = [one(input.submit), one(input.remember)];
  return {
    spec: {
      id: String(input.plan ?? ""),
      fields: fields.map(({ id, kind }) => ({ id, kind })),
      options: options.map(({ id }) => ({ id })),
      submit: submit !== null,
      remember: remember !== null,
    },
    nodes: [...fields.map((f) => f.node), ...options.map((o) => o.node), submit, remember].filter(
      (n) => n !== null,
    ),
  };
}

/** ADR-0188: what the bot pointed at, checked on the page and in its own words. Nothing is written or pressed. */
async function describeSignIn(ctx, input) {
  const { spec, nodes } = specOf(ctx, input);
  const gone = () => fail("element_gone", "the element is gone; take a new snapshot");
  const out = await driverOf(ctx).describe(spec, nodes).catch(gone);
  if (!out.ok) return out.code === "gone" ? gone() : { ok: false, code: out.code };
  const url = ctx.page.url();
  ctx.secretFields = new Set(out.fields.filter((f) => f.secret).map((f) => f.id));
  if (spec.fields.length > 0) ctx.door = { url, marks: out.door };
  ctx.asked.add(placeOf(url));
  return {
    ok: true,
    origin: clip(out.origin, 320),
    secure: out.secure,
    fields: out.fields.map((f) => ({ ...f, label: saidByPage(ctx, f.label, 80) ?? "" })),
    options: out.options.map((o) => ({ ...o, label: saidByPage(ctx, o.label, 90) ?? "" })),
    submit: out.submit === null ? null : (saidByPage(ctx, out.submit, 90) ?? ""),
    remember: saidByPage(ctx, out.remember, 90),
    oneForm: out.oneForm === true,
  };
}

/** The site the answer's form may post to besides the page's own origin; null: that origin only. */
const siteOfInput = (input) => {
  const site = typeof input.site === "string" ? input.site.toLowerCase() : "";
  return HOST_RE.test(site) && !site.includes(":") ? site : null;
};

async function contextSignIn(input) {
  const ctx = getContext(input);
  return serialize(ctx, async () => {
    const driver = driverOf(ctx);
    const { action } = input;
    // The person's hands are on the page: nothing here may act on it, or learn from it, until they give it back.
    if (ctx.takeover) fail("paused", "a person is in control of this browser");
    if (action === "describe") return describeSignIn(ctx, input);
    if (action === "look") {
      const url = ctx.page.url();
      // A step the card cannot show (a puzzle, an approval): being sent here is no sign of being in.
      if (input.step === true) ctx.asked.add(placeOf(url));
      return { ok: true, host: hostOf(url), secure: url.startsWith("https:"), asks: await asksToSignIn(ctx) };
    }
    if (action === "watch") return { ok: true, shape: await driver.shape() };
    if (action === "prove") return prove(ctx, driver, input);
    const origin = String(input.origin ?? "");
    if (!/^https:\/\/[^/@?#\s]+$/.test(origin)) fail("invalid_request", "an https origin");
    const plan = String(input.plan ?? "");
    ctx.signingIn = true;
    const site = siteOfInput(input);
    ctx.began ??= ctx.waitsAt.length > 0 ? ctx.waitsAt : [beginsAt(ctx, site, hostOf(origin))];
    ctx.humanInput = true;
    ctx.framesMutedUntil = Date.now() + LIMITS.signInFramesMutedMs;
    await watchNavigations(ctx);
    ctx.stopped = false;
    // Stopped on its way to another site: that is what the form does.
    const told = (out) => (ctx.stopped ? { ok: false, code: "insecure_form" } : out);
    if (action === "choose")
      return told(await driver.choose({ plan, origin, optionId: String(input.optionId), site }));
    if (action !== "fill") fail("invalid_request", "describe, look, watch, prove, fill or choose");
    const values = input.values ?? {};
    // What the platform calls a code is worth nothing once used: hidden until the sign-in ends (`contextLock`).
    const once = new Set(Array.isArray(input.once) ? input.once : []);
    const open = new Set(Array.isArray(input.open) ? input.open : []);
    for (const [id, value] of Object.entries(values)) {
      if (typeof value !== "string" || value.length < 1 || value.length > 4096)
        fail("invalid_request", "a value of 1 to 4096 characters");
      if (open.has(id) && !ctx.secretFields.has(id)) continue;
      // A code is written without its spaces: hide what reaches the page too.
      for (const v of [value, value.replace(/\s+/g, "")]) {
        ctx.typed.add(v);
        // What the bot said before the answer is no news to it either. Where the page is may be the site's own words.
        for (const x of knownFrom(ctx.said, [v])) ctx.known.add(x);
        const home = (url) =>
          new URL(url).origin === origin || (site !== null && hostInSite(site, true, new URL(url).host));
        // The name of a company is no secret: the site sends the person there with it.
        if ((once.has(id) || ctx.secretFields.has(id)) && !saidIn(ctx.said, v))
          ctx.given.set(v, new Set([...(ctx.given.get(v) ?? []), home]));
        if (once.has(id)) ctx.typedCodes.add(v);
      }
    }
    return told(await driver.fill({ plan, origin, values, remember: input.remember === true, site }));
  });
}

/** Host and path: where a page is, without what its address carries. */
const placeOf = (url) => {
  const u = URL.canParse(url) ? new URL(url) : null;
  return u ? `${u.host}${u.pathname.replace(/\/+$/, "")}` : "";
};

/** ADR-0188: whether the person is signed in, by facts (signin-proof.mjs), never because the page looks different. */
async function prove(ctx, driver, input) {
  const url = ctx.page.url();
  const facts = {
    ok: true,
    origin: clip(new URL(url).origin, 320),
    secure: url.startsWith("https:"),
    visited: [...ctx.visited].slice(-3),
    byHand: ctx.byHand,
  };
  // In the clear only the very site they typed on by hand counts: the card writes nothing on such a page, and a safe
  // sign-in that ends in the clear is none.
  const readable = facts.secure || ctx.byHandClear.has(new URL(url).origin);
  if (!readable || ctx.pendingNav.size > 0) return { ...facts, state: "unreadable" };
  const door = ctx.door?.marks ?? [];
  if (await driver.asks(door)) return { ...facts, state: "asks" };
  ctx.probing = true;
  try {
    const state = await proveSignIn({
      person: {
        newPage: () => {
          const made = ctx.context.newPage();
          ctx.probe = made.then(
            (p) => ctx.probes.add(p),
            () => {},
          );
          return made;
        },
        newCDPSession: (p) => ctx.context.newCDPSession(p),
      },
      stranger: () => browser.newContext({ viewport: ctx.viewport, serviceWorkers: "block" }),
      site: siteOfInput(input) ?? hostOf(url),
      door: ctx.door,
      asked: ctx.asked,
      schemes: facts.secure ? ["https:"] : ["https:", "http:"],
      // Nothing goes along that an address carries.
      front: `${new URL(url).origin}/`,
      here: url,
      hereSays: await driver.shape(true),
      opened: ctx.opened,
      placeOf,
    });
    return { ...facts, state };
  } finally {
    // A visit that outlived the proof is no page of the person's.
    for (const p of ctx.context.pages()) if (p !== ctx.page) await p.close().catch(() => {});
    ctx.probing = false;
    ctx.probes.clear();
  }
}

async function contextHold(input) {
  const ctx = getContext(input);
  ctx.holdUntil = input.hold === true ? Date.now() + LIMITS.holdMs : 0;
  ctx.signInWaits = input.hold === true && input.reason === "signin";
  if (!ctx.signInWaits) ctx.typedAway = false;
  // Where the card was made, before anybody has the page: what they type there by hand is given to that site.
  const at = hostOf(ctx.page.url());
  if (input.hold !== true) startOver(ctx);
  else if (ctx.signInWaits && !ctx.takeover && !midway(ctx) && at)
    ctx.waitsAt = [...(ctx.touched ? ctx.waitsAt : []), beginsAt(ctx, siteOfInput(input), at)].slice(0, 6);
  return { hold: input.hold === true };
}

// ---------------------------------------------------------------- storage state (D-08, P-09)

async function contextExportState(input) {
  const held = contexts.get(input.contextId);
  const usedBefore = held?.lastUsed;
  const ctx = getContext(input);
  // The platform's own periodic save is not use: the page still goes idle.
  if (input.passive === true && usedBefore !== undefined) ctx.lastUsed = usedBefore;
  return serialize(ctx, async () => {
    const scope = input.scope
      ? {
          site: String(input.scope.site ?? "").toLowerCase(),
          subdomains: input.scope.subdomains === true,
          linkedHosts: linkedHostsOf(input.scope.linkedHosts),
        }
      : { site: ctx.signInHost, subdomains: ctx.siteLockSubdomains, linkedHosts: ctx.linkedHosts };
    if (!scope.site) fail("invalid_request", "the context has no sign-in host");
    // IndexedDB holds the session of many apps (ADR-0152). One that cannot be read, or that makes the state too large,
    // is left out rather than losing the cookies with it.
    for (const indexedDB of [true, false]) {
      const state = await ctx.context.storageState({ indexedDB }).catch((err) => {
        if (!indexedDB) throw err;
        return null;
      });
      if (!state) continue;
      const blob = JSON.stringify(filterStateForScope(scope, state));
      if (Buffer.byteLength(blob, "utf8") <= LIMITS.stateMaxBytes) return { storageState: blob };
    }
    fail("too_large", "the storage state is over 2 MiB");
  });
}

// ---------------------------------------------------------------- downloads

const MIME = {
  csv: "text/csv",
  txt: "text/plain",
  json: "application/json",
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  zip: "application/zip",
};

async function contextDownload(input) {
  const ctx = getContext(input);
  const d = ctx.downloads.get(String(input.token ?? ""));
  if (!d) fail("not_found", "no such download");
  const data = readFileSync(d.path);
  const ext = /\.([A-Za-z0-9]{1,8})$/.exec(d.name)?.[1]?.toLowerCase();
  return {
    name: d.name,
    size: data.length,
    mimeType: (ext && MIME[ext]) || null,
    data: data.toString("base64"),
  };
}

// ---------------------------------------------------------------- download capture

/** Stands for a part of a file's way that is not known: never the bot's. */
const UNKNOWN_HOP = "unknown:";

const insideSite = (ctx, url) => hostInSite(ctx.siteLock, ctx.siteLockSubdomains, hostOf(url));

/** Whether `url` could be sent a cookie of a linked host: they share the end of their names. */
const nearProvider = (ctx, url) => {
  const end = (host) => host.replace(/:\d+$/, "").split(".").slice(-2).join(".");
  return ctx.linkedHosts.some((h) => end(h) === end(hostOf(url) ?? ""));
};

/**
 * ADR-0152: keeps, for every address outside the site a navigation asked for, what `fetchedAsMember` must look at: who
 * asked (the referrer; without one, any page of another service that is open) with what was on that page's own way, and
 * the redirects since the site last answered. Two ways to one address are kept together, and only an address with
 * nothing to look at is ever forgotten: one that is not here is refused.
 */
function noteWay(ctx, req) {
  if (ctx.linkedHosts.length === 0 || insideSite(ctx, req.url())) return;
  const chain = [];
  let first = req;
  for (let r = req; r; r = r.redirectedFrom()) {
    chain.unshift(withoutHash(r.url()));
    first = r;
  }
  const { referer } = first.headers();
  const asked = referer ? [referer] : [];
  if (!referer || !insideSite(ctx, referer)) {
    const pages = ctx.context
      .pages()
      .flatMap((p) => p.frames().map((f) => f.url()))
      .filter((u) => !/^(about|chrome-error):|^$/.test(u) && !insideSite(ctx, u))
      .filter((u) => !referer || hostOf(u) === hostOf(referer));
    // The person approved that host for the visit: its pages are the bot's to use.
    const own = (u) => hostOf(u) === ctx.approvedHost;
    for (const u of pages) asked.push(u, ...(ctx.ways.get(withoutHash(u)) ?? (own(u) ? [] : [UNKNOWN_HOP])));
    if (referer && pages.length === 0) asked.push(UNKNOWN_HOP);
  }
  const way = [...asked, ...chain];
  const at = withoutHash(req.url());
  const hops = ctx.ways.get(at) ?? new Set();
  for (const hop of way.slice(way.findLastIndex((u) => insideSite(ctx, u)) + 1))
    if (!hostOf(hop) || nearProvider(ctx, hop)) hops.add(hop);
  // Too many to keep: a hop that is never the bot's stands for them.
  if (hops.size > LIMITS.wayHopsMax) {
    hops.clear();
    hops.add(UNKNOWN_HOP);
  }
  ctx.ways.delete(at);
  if (ctx.ways.size >= LIMITS.waysMax) {
    const spare = [...ctx.ways].find(([, h]) => h.size === 0)?.[0];
    if (spare === undefined) return;
    ctx.ways.delete(spare);
  }
  ctx.ways.set(at, hops);
}

/**
 * ADR-0152: a file from outside the site that was fetched, on its way there, with the member's identity provider state,
 * or that a page of that provider asked for: theirs, never the bot's. A provider the site only passed through before it
 * answered itself is the usual silent renewal.
 */
async function fetchedAsMember(ctx, url) {
  if (ctx.linkedHosts.length === 0) return false;
  // Text the page made itself, unless another service's frame on it may have.
  if (url.startsWith("data:"))
    return ctx.page.frames().some((f) => !/^about:|^$/.test(f.url()) && !insideSite(ctx, f.url()));
  if (insideSite(ctx, url)) return false;
  const way = ctx.ways.get(withoutHash(url));
  // Where it came from is not known: not the bot's.
  if (!way) return true;
  if (way.size === 0) return false;
  // By domain alone: a referrer has no path, and a cookie may be good under one only.
  const jar = await ctx.context.cookies();
  const name = (host) => host.replace(/:\d+$/, "");
  const theirs = jar.filter((c) => ctx.linkedHosts.some((h) => domainMatch(name(h), c.domain)));
  for (const hop of way) {
    if (!/^https?:/.test(hop)) return true;
    const host = hostOf(hop);
    if (host !== ctx.approvedHost && theirs.some((c) => domainMatch(name(host), c.domain))) return true;
  }
  return false;
}

async function onDownload(ctx, download) {
  if (ctx.privateOperation) {
    ctx.navCount++;
    await download.cancel().catch(() => {});
    return;
  }
  // A download answers its navigation request without committing a document. Another one may still be on its way.
  for (const req of ctx.pendingNav)
    if (ctx.linkedHosts.length === 0 || withoutHash(req.url()) === withoutHash(download.url()))
      ctx.pendingNav.delete(req);
  ctx.pendingDownloads += 1;
  try {
    const token = randomBytes(24).toString("base64url");
    const path = join(DOWNLOAD_DIR, token);
    if (await fetchedAsMember(ctx, download.url())) {
      await download.cancel().catch(() => {});
      emit("downloadRefused", { contextId: ctx.id, reason: "failed" });
      return;
    }
    await download.saveAs(path);
    const size = statSync(path).size;
    if (size > LIMITS.downloadMaxBytes) {
      rmSync(path, { force: true });
      emit("downloadRefused", { contextId: ctx.id, reason: "too_large" });
      return;
    }
    const name =
      clip(basename(download.suggestedFilename() || "download").replace(/\p{Cc}/gu, ""), 255) || "download";
    const ref = { name, size, token };
    ctx.downloads.set(token, { ...ref, path });
    ctx.opDownload = ref;
    emit("download", { contextId: ctx.id, ...ref });
  } catch {
    emit("downloadRefused", { contextId: ctx.id, reason: "failed" });
  } finally {
    ctx.pendingDownloads -= 1;
  }
}

// ---------------------------------------------------------------- dispatch

async function info() {
  return {
    browserSandbox,
    runtime,
    browserVersion: browser?.version() ?? null,
    contexts: contexts.size,
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function contextPrivate(input) {
  const ctx = contexts.get(input.contextId);
  if (!ctx) fail("no_context", "No active browser");
  return serialize(ctx, async () => {
    try {
      return await privateStep(ctx, input, () => stopFrames(ctx));
    } catch {
      fail("paused", "Private operation unavailable");
    }
  });
}

const OPS = {
  contextPrivate,
  info,
  contextOpen,
  contextNavigate,
  contextSnapshot,
  contextAct,
  contextScreenshot,
  contextWait,
  contextFrames,
  contextTakeover,
  contextInput,
  contextResize,
  contextHold,
  contextLock,
  contextSignIn,
  contextExportState,
  contextDownload,
  contextFile,
  contextClose,
};

async function handle(line) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    // Its size only: the line may carry a typed text or a storage state.
    diag("bad_line", { bytes: Buffer.byteLength(line, "utf8") });
    sendJson({ id: null, ok: false, error: { code: "invalid_request", message: "not JSON" } });
    return;
  }
  const id = typeof msg?.id === "string" || typeof msg?.id === "number" ? msg.id : null;
  const fn = Object.hasOwn(OPS, msg?.op) ? OPS[msg.op] : null;
  if (!fn) {
    sendJson({ id, ok: false, error: { code: "invalid_request", message: "unknown op" } });
    return;
  }
  // Every op but the live input (one per keystroke batch) is logged by name, outcome and duration, never its input.
  const logged = msg.op !== "contextInput" && msg.op !== "contextPrivate";
  const ctxId = typeof msg.contextId === "string" && UUID.test(msg.contextId) ? msg.contextId : undefined;
  const started = Date.now();
  if (logged) diag("op_start", { op: msg.op, ctx: ctxId });
  let outcome = "ok";
  let timer;
  try {
    const result = await Promise.race([
      fn(msg),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new OpError("timeout", "the browser did not answer in time")),
          LIMITS.opTimeoutMs,
        );
      }),
    ]);
    if (
      ctxId &&
      msg.op !== "contextPrivate" &&
      msg.op !== "contextClose" &&
      contexts.get(ctxId)?.privateOperation
    )
      fail("paused", "Private operation in progress");
    sendJson({ id, ok: true, result });
  } catch (err) {
    if (err instanceof OpError) {
      outcome = err.code;
      sendJson({ id, ok: false, error: { code: err.code, message: err.message } });
    } else {
      // Never the error's message: it can quote a URL or page text.
      outcome = "internal";
      diag("op_error", { op: msg.op, ctx: ctxId, error: errorName(err) });
      sendJson({ id, ok: false, error: { code: "internal", message: "the browser operation failed" } });
    }
  } finally {
    clearTimeout(timer);
    if (logged) diag("op", { op: msg.op, ctx: ctxId, ms: Date.now() - started, outcome });
  }
}

function readStdin() {
  let buf = Buffer.alloc(0);
  let first = true;
  process.stdin.on("data", (chunk) => {
    if (first) {
      first = false;
      diag("stdin_first", { bytes: chunk.length });
    }
    buf = Buffer.concat([buf, chunk]);
    let nl = buf.indexOf(0x0a);
    while (nl >= 0) {
      const line = buf.subarray(0, nl).toString("utf8").trim();
      buf = buf.subarray(nl + 1);
      if (line) handle(line);
      nl = buf.indexOf(0x0a);
    }
    if (buf.length > LIMITS.stdinLineMaxBytes) {
      diag("exit", { reason: "line_too_long" });
      process.exit(2);
    }
  });
  process.stdin.on("end", () => {
    diag("exit", { reason: "stdin_end" });
    shutdown(0);
  });
}

function reapIdle() {
  const now = Date.now();
  for (const ctx of contexts.values()) {
    if (ctx.frames || ctx.takeover) continue;
    if (now < ctx.holdUntil) continue;
    if (now - ctx.lastUsed > LIMITS.idleStopMs) serialize(ctx, () => closeContext(ctx, "idle"));
  }
}

async function shutdown(code) {
  for (const ctx of contexts.values()) await closeContext(ctx, "shutdown").catch(() => {});
  await browser?.close().catch(() => {});
  process.exit(code);
}

// ---------------------------------------------------------------- main

if (process.argv.includes("--check")) {
  const exe = process.env.OCW_BROWSER_EXECUTABLE;
  if (!exe || !existsSync(exe) || (statSync(exe).mode & 0o111) === 0) {
    diag("check_failed", { reason: "chromium_missing" });
    process.exit(1);
  }
  const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));
  if (pkg.dependencies?.["playwright-core"] !== "1.64.1") process.exit(1);
  process.stdout.write("ok\n");
  process.exit(0);
}

mkdirSync(DOWNLOAD_DIR, { recursive: true, mode: 0o700 });
process.on("SIGTERM", () => {
  diag("exit", { reason: "sigterm" });
  shutdown(0);
});
diag("start", { runtime });
try {
  await launch();
} catch (err) {
  const code = err instanceof OpError ? err.code : "launch_failed";
  const message = String(err?.message ?? "");
  const reason = /No usable sandbox/.test(message)
    ? "no_usable_sandbox"
    : /error while loading shared libraries/.test(message)
      ? "missing_library"
      : err?.name === "TimeoutError"
        ? "timeout"
        : /FATAL/.test(message)
          ? "fatal"
          : "other";
  diag("launch_failed", { code, reason });
  // At launch no page exists yet: Chromium's own fatal lines (sandbox, missing libraries) are safe and needed.
  for (const l of message.split("\n")) {
    if (/FATAL|No usable sandbox|error while loading shared libraries/.test(l))
      rawDiag(l.trim().slice(0, 300));
  }
  emit("fatal", { code, runtime });
  process.exit(1);
}
emit("ready", { browserSandbox, runtime, browserVersion: browser.version() });
diag("ready", { posture: browserSandbox });
setInterval(reapIdle, 30_000).unref();
readStdin();
