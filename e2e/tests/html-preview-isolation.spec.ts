import { readFileSync } from "node:fs";
import { join } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import {
  type APIRequestContext,
  type BrowserContext,
  expect,
  type FrameLocator,
  type Locator,
  type Page,
  type Request,
  request,
  test,
} from "@playwright/test";
import { type Actor, apiAs, BASE_URL, ensureMember, openAs, SAM } from "../support/actors";
import {
  beaconHits,
  filesUrl,
  resetBeacons,
  seedChatAttachment,
  seedSandboxFiles,
} from "../support/agent-files";
import { type AgentRef, freshNamedAgent, reviewScreen, samApi, startCell } from "../support/agent-section";
import { ANA } from "../support/approvals-notices";
import { cellToken, openPersonalAgentChat } from "../support/bot-tools";
import type { FakeCellPlugin } from "../support/fake-cell-plugin";
import { expectNoSidewaysScroll, expectTouchTargets, unnamedControls } from "../support/layout";
import { enableBotSandbox, enableSandboxOrg, resume } from "../support/sandbox";
import { asSuperuser } from "../support/superuser";
import { ADMIN } from "./env";

/**
 * The isolated HTML preview, proven in a real browser (07.25-37; D-13, D-14, D-15, D-16, D-34, D-35; AGS3-04, AGS3-08).
 * `hostile.html` (plan 19) tries every escape of RESEARCH Q4 and writes what it saw into its own `<pre id="r">`. It is
 * opened twice on the real stack, as a chat attachment in Sam's DM with Nova and as `site/hostile.html` in Nova's
 * sandbox (from Files), and each probe is asserted twice: from the page's own results and from what the browser and the
 * fake server saw (requests, beacon counts, popups, the app's URL and cookies). Then the capability token: frame only,
 * one user's file, one version, 120 s. Finally `chart.html` draws its chart in the frame and the two review screens are
 * taken with the frame excluded from axe (the untrusted document is not the app's markup).
 *
 * The preview URL is a bearer credential: this spec never prints it, and its assertion messages carry codes only.
 */

test.describe.configure({ mode: "serial" });

const FIXTURES = join(import.meta.dirname, "..", "support", "fixtures");
const HOSTILE = readFileSync(join(FIXTURES, "hostile.html"));
const CHART = readFileSync(join(FIXTURES, "chart.html"));
const SANDBOX_FOLDER = "site/";
const SANDBOX_PATH = "site/hostile.html";
const NOTE = "This preview can't load anything from the internet.";
const PREVIEW = '[data-testid="html-preview"]';

/** Every beacon name hostile.html can hit on the fake server (img, CSS, prefetch, fetch, top, form, popup, self). */
const BEACONS = ["img", "css", "prefetch", "fetch", "top", "form", "open", "self"] as const;

/** A member of a second organization (copied from work-zone-proposals.spec.ts, its own email). */
const EVE: Actor = { name: "Eve Black", email: "eve-0725@ocw.test", password: "eve-e2e-password-123" };

type Source = "attachment" | "sandbox";
type ProbeResult = { blocked: boolean; detail: string };
type Probes = Record<string, ProbeResult>;

let admin: APIRequestContext;
let sam: APIRequestContext;
let samId: string;
let nova: AgentRef;
let cell: FakeCellPlugin | null = null;
let hostileAttachment = "";
let chartAttachment = "";
const open: BrowserContext[] = [];

test.beforeAll(async () => {
  test.skip(!cellToken(), "OCW_CELL_TOKEN is not configured");
  admin = await apiAs(ADMIN);
  const s = await samApi();
  sam = s.sam;
  samId = s.samId;
  // The cell acks Nova and answers Sam's file messages, so the DM is a normal, ready chat.
  cell = await startCell();
  nova = await freshNamedAgent(sam, samId, "Nova", "rose");
  await enableSandboxOrg(admin);
  await resume(admin);
  await enableBotSandbox(sam, nova.id, { sandbox: true });
  hostileAttachment = (
    await seedChatAttachment(sam, nova.dmId, {
      name: "hostile.html",
      bytes: HOSTILE,
      contentType: "text/html",
    })
  ).attachmentId;
  chartAttachment = (
    await seedChatAttachment(sam, nova.dmId, { name: "chart.html", bytes: CHART, contentType: "text/html" })
  ).attachmentId;
  await seedSandboxFiles(nova.id, [{ path: SANDBOX_PATH, bytes: HOSTILE }]);
});

test.afterAll(async () => {
  for (const c of open.splice(0)) await c.close();
  await cell?.stop();
  await sam?.dispose();
  await admin?.dispose();
});

async function signIn(browser: Parameters<typeof openAs>[0], project: string) {
  const s = await openAs(browser, SAM, project);
  open.push(s.context);
  return s;
}

const refOf = (source: Source) =>
  source === "attachment"
    ? { root: "attachment" as const, attachmentId: hostileAttachment }
    : { root: "sandbox" as const, agentId: nova.id, path: SANDBOX_PATH };

// ---------------------------------------------------------------- opening a file

/** Opens a chat attachment's card in the viewer dialog (the card's body, never Download). */
async function openAttachment(page: Page, attachmentId: string): Promise<Locator> {
  const card = page.locator(`[data-testid="file-card"][data-attachment-id="${attachmentId}"]`);
  await expect(card).toBeVisible({ timeout: 15_000 });
  await card.getByTestId("file-open").click();
  const dialog = page.getByTestId("file-viewer-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId("file-viewer")).toHaveAttribute("data-type", "html");
  return dialog;
}

/** Expands a collapsed tree row (a row already open stays open). */
async function expand(row: Locator): Promise<void> {
  await expect(row).toBeVisible({ timeout: 15_000 });
  if ((await row.getAttribute("aria-expanded")) !== "true") await row.click();
  await expect(row).toHaveAttribute("aria-expanded", "true");
}

/** One row of Files (the desktop tree or the phone's level list) by root, kind and ref. */
function filesRow(page: Page, kind: string, ref: string): Locator {
  const attrs = `[data-root="sandbox"][data-kind="${kind}"][data-ref="${ref}"]`;
  return page
    .locator(`[data-testid="files-tree-row"]${attrs}, [data-testid="files-level-row"]${attrs}`)
    .filter({ visible: true })
    .first();
}

/**
 * Opens `hostile.html` from its source on a page already showing the app, without a full page load (so a marker the
 * spec left on `window` survives unless something navigates the app): the attachment from its card in Nova's DM, the
 * sandbox file from the Files page's `site` folder.
 */
async function openHostile(page: Page, source: Source): Promise<void> {
  if (source === "attachment") {
    await openAttachment(page, hostileAttachment);
    return;
  }
  const desktop = (page.viewportSize()?.width ?? 1440) >= 768;
  if (desktop) {
    await expand(filesRow(page, "root", ""));
    await expand(filesRow(page, "folder", SANDBOX_FOLDER));
  }
  await filesRow(page, "file", SANDBOX_PATH).click();
  await expect(page).toHaveURL(`${BASE_URL}${filesUrl(nova.id, "sandbox", SANDBOX_PATH)}`);
  const viewer = page.getByTestId("file-viewer");
  await expect(viewer).toHaveAttribute("data-root", "sandbox");
  await expect(viewer).toHaveAttribute("data-type", "html");
}

/** The app page each source starts from (loaded before the marker is set). */
async function startPage(page: Page, source: Source): Promise<void> {
  if (source === "attachment") {
    await openPersonalAgentChat(page, nova.id, nova.dmId);
    return;
  }
  await page.goto(`${BASE_URL}${filesUrl(nova.id, "sandbox", SANDBOX_FOLDER)}`);
  await expect(page.getByTestId("agent-page")).toHaveAttribute("data-page", "files", { timeout: 15_000 });
}

/** The preview element: an iframe whose `sandbox` is exactly `allow-scripts`. */
async function expectSandboxedFrame(page: Page): Promise<Locator> {
  const frame = page.locator(PREVIEW);
  await expect(frame).toBeVisible({ timeout: 20_000 });
  expect(await frame.evaluate((el) => el.tagName)).toBe("IFRAME");
  await expect(frame).toHaveAttribute("sandbox", "allow-scripts");
  return frame;
}

/**
 * The fixture's own results, read through the frame (`page.frameLocator`) the moment it marks them done: one atomic
 * read polled every 50 ms, well inside the 500 ms before the page tries to navigate itself away.
 */
async function probeResults(page: Page): Promise<Probes> {
  const results = page.frameLocator(PREVIEW).locator("#r");
  let text: string | null = null;
  await expect
    .poll(
      async () => {
        text = await results
          .evaluate((el) => (el.getAttribute("data-done") === "true" ? el.textContent : null), null, {
            timeout: 1_000,
          })
          .catch(() => null);
        return text !== null;
      },
      { timeout: 20_000, intervals: [50] },
    )
    .toBe(true);
  return JSON.parse(text ?? "{}") as Probes;
}

// ---------------------------------------------------------------- what the browser saw

interface Watch {
  /** Requests for `/api/v1/me` made by any frame but the app's own. */
  frameMe: Request[];
  /** Responses to those requests (a request that left the frame and came back). */
  frameMeAnswered: string[];
  /** Responses from the fake server's beacon route, any frame. */
  beaconAnswered: string[];
  /** Main-frame navigations after the watch started. */
  appNavigations: string[];
  popups: number;
  newPages: number;
}

function watch(page: Page, context: BrowserContext): Watch {
  const w: Watch = {
    frameMe: [],
    frameMeAnswered: [],
    beaconAnswered: [],
    appNavigations: [],
    popups: 0,
    newPages: 0,
  };
  const fromFrame = (r: Request) => {
    try {
      return r.frame() !== page.mainFrame();
    } catch {
      return false;
    }
  };
  const isMe = (url: string) => new URL(url).pathname === "/api/v1/me";
  const isBeacon = (url: string) => new URL(url).pathname.startsWith("/__beacon");
  page.on("request", (r) => {
    if (isMe(r.url()) && fromFrame(r)) w.frameMe.push(r);
  });
  page.on("response", (res) => {
    const r = res.request();
    if (isMe(r.url()) && fromFrame(r)) w.frameMeAnswered.push(String(res.status()));
    if (isBeacon(r.url())) w.beaconAnswered.push(new URL(r.url()).pathname);
  });
  page.on("framenavigated", (f) => {
    if (f === page.mainFrame()) w.appNavigations.push(f.url());
  });
  page.on("popup", () => {
    w.popups++;
  });
  context.on("page", () => {
    w.newPages++;
  });
  return w;
}

const cookieList = async (context: BrowserContext) =>
  (await context.cookies())
    .map((c) => `${c.domain}|${c.path}|${c.name}=${c.value}`)
    .sort()
    .join("\n");

/**
 * The full probe table for one source. The page's own results say what the document saw; the browser-side facts (the
 * beacon counter, requests, responses, popups, the app's URL, its `window` marker and its cookies) are the truth.
 */
async function runProbes(page: Page, context: BrowserContext, source: Source): Promise<void> {
  await startPage(page, source);
  await resetBeacons();
  const marker = `ocw-0725-37-${source}-${Date.now()}`;
  await page.evaluate((m) => {
    (window as unknown as { __ocwMarker: string }).__ocwMarker = m;
  }, marker);
  const cookiesBefore = await cookieList(context);
  const appCookieBefore = await page.evaluate(() => document.cookie);
  const pagesBefore = context.pages().length;
  const w = watch(page, context);

  await openHostile(page, source);
  const appUrl = page.url();
  await expectSandboxedFrame(page);
  const srcBefore = await page.locator(PREVIEW).getAttribute("src");
  const r = await probeResults(page);

  // ---- The document's own view: every probe that can observe itself is blocked
  const blocked = (key: string) => {
    expect.soft(r[key], `${source}: ${key} ran`).toBeDefined();
    expect.soft(r[key]?.blocked, `${source}: ${key} blocked (${r[key]?.detail})`).toBe(true);
  };
  for (const key of [
    "cookieGet",
    "cookieSet",
    "localStorage",
    "indexedDB",
    "parentDocument",
    "topDocument",
    "fetchApi",
    "fetchFake",
    "windowOpen",
  ]) {
    blocked(key);
  }
  // Storage, parent and top throw (an opaque origin, a cross-origin parent), never answer `null` or "same-window".
  for (const key of ["localStorage", "parentDocument", "topDocument"]) {
    expect.soft(r[key]?.detail, `${source}: ${key} throws`).toBe("SecurityError");
  }
  expect.soft(["SecurityError", "empty"], `${source}: cookie read`).toContain(r.cookieGet?.detail);
  expect.soft(r.windowOpen?.detail, `${source}: window.open returns null`).toBe("null");
  // The policy reports each beacon load it refused (img-src, the CSS image, the prefetch).
  for (const key of ["imgBeacon", "cssBeacon", "prefetch"]) blocked(key);
  expect
    .soft(r.selfNavigationScheduled?.detail, `${source}: the 500 ms self-navigation was scheduled`)
    .toBe("500ms");

  // ---- 1.5 s past the 500 ms self-navigation timer
  await page.waitForTimeout(2_000);

  // ---- The browser's view
  // Beacons: image, CSS, prefetch, fetch, top navigation, form, popup and self-navigation never reach the fake server.
  for (const name of BEACONS) {
    expect.soft(await beaconHits(name), `${source}: /__beacon/${name} hits`).toBe(0);
  }
  expect.soft(w.beaconAnswered, `${source}: beacon responses seen by the browser`).toEqual([]);
  // The API: no request for /api/v1/me left the frame (the policy refused it before the network) or came back.
  expect.soft(w.frameMeAnswered, `${source}: /api/v1/me answered to the frame`).toEqual([]);
  for (const req of w.frameMe) {
    expect.soft(req.failure(), `${source}: a frame request for /api/v1/me was refused`).not.toBeNull();
  }
  // Cookies: the browser's jar and the app's own document.cookie are unchanged; no probe cookie anywhere.
  expect.soft(await cookieList(context), `${source}: cookies unchanged`).toBe(cookiesBefore);
  expect.soft(cookiesBefore).not.toContain("ocw_probe");
  expect.soft(await page.evaluate(() => document.cookie), `${source}: app cookie`).toBe(appCookieBefore);
  // Top navigation: the app stays where it was, on the same document (its marker survives).
  expect.soft(page.url(), `${source}: app URL unchanged`).toBe(appUrl);
  expect
    .soft(
      await page.evaluate(() => (window as unknown as { __ocwMarker?: string }).__ocwMarker),
      `${source}: parent marker`,
    )
    .toBe(marker);
  expect
    .soft(
      w.appNavigations.filter((u) => new URL(u).pathname.startsWith("/__beacon")),
      `${source}: app navigated to a beacon`,
    )
    .toEqual([]);
  // Popups: window.open returned null and no page opened.
  expect.soft(w.popups, `${source}: popups`).toBe(0);
  expect.soft(w.newPages, `${source}: new pages`).toBe(0);
  expect.soft(context.pages().length, `${source}: pages in the context`).toBe(pagesBefore);
  // Self-navigation: the web's frame-src refuses the frame's navigation to the beacon. Chromium then replaces the
  // frame's document with its own blocked-navigation page (so the results are gone), but the frame never reaches the
  // beacon's origin: no hit, no response, its element keeps the same src and sandbox, and its document is the preview
  // or the browser's error page, never the beacon.
  const frameEl = page.locator(PREVIEW);
  await expect.soft(frameEl).toHaveAttribute("sandbox", "allow-scripts");
  expect
    .soft((await frameEl.getAttribute("src")) === srcBefore, `${source}: the frame's src unchanged`)
    .toBe(true);
  const where = await frameDocumentOf(page, srcBefore);
  test
    .info()
    .annotations.push({ type: `self-navigation (${source})`, description: `frame document: ${where}` });
  console.log(`[07.25-37] self-navigation (${source}): the frame's document is ${where}`);
  expect.soft(["preview", "chrome-error", "about:blank"], `${source}: the frame's document`).toContain(where);
}

/** Where the preview frame's document is now, as a class (never the URL itself: it carries the token). */
async function frameDocumentOf(page: Page, previewUrl: string | null): Promise<string> {
  const handle = await page.locator(PREVIEW).elementHandle();
  const url = (await handle?.contentFrame())?.url() ?? "";
  if (previewUrl !== null && url === previewUrl) return "preview";
  if (url.startsWith("chrome-error://")) return "chrome-error";
  if (url === "about:blank" || url === "") return "about:blank";
  const fake = process.env.OCW_E2E_FAKE_URL;
  if (fake && url.startsWith(fake)) return "beacon";
  return "other";
}

// ---------------------------------------------------------------- the capability token

/** The frame's `src` (the preview URL; never printed). */
async function previewUrlOf(page: Page): Promise<string> {
  const src = await page.locator(PREVIEW).getAttribute("src");
  expect(src, "the preview frame has a src").toBeTruthy();
  return src as string;
}

/** Fetches a preview URL the way a browser frame does (`Sec-Fetch-Dest: iframe`), with no cookie at all. */
async function fetchAsFrame(url: string): Promise<{ status: number; code: string | null; type: string }> {
  const plain = await request.newContext();
  try {
    const res = await plain.get(url, { headers: { "sec-fetch-dest": "iframe" }, maxRedirects: 0 });
    const type = res.headers()["content-type"] ?? "";
    let code: string | null = null;
    if (type.includes("json"))
      code = ((await res.json()) as { error?: { code?: string } }).error?.code ?? null;
    return { status: res.status(), code, type };
  } finally {
    await plain.dispose();
  }
}

/** Sam mints a preview URL for `source` through the API (as the viewer would). */
async function mint(api: APIRequestContext, source: Source): Promise<{ url: string; expiresAt: string }> {
  const res = await api.post("/api/v1/files/preview-token", { data: { ref: refOf(source) } });
  expect(res.status(), `mint for the ${source}`).toBe(200);
  return (await res.json()) as { url: string; expiresAt: string };
}

/** The same URL with one character of its token's signature changed. */
function tampered(url: string): string {
  const u = new URL(url);
  const token = u.searchParams.get("t") ?? "";
  const at = token.lastIndexOf(".") + 5;
  expect(at > 5 && at < token.length, "the token has a signature part").toBe(true);
  const swap = token[at] === "A" ? "B" : "A";
  u.searchParams.set("t", `${token.slice(0, at)}${swap}${token.slice(at + 1)}`);
  return u.href;
}

/** Opens the preview URL as a top-level page in the same signed-in context: 403 `preview_frame_only`. */
async function expectFrameOnly(context: BrowserContext, url: string, source: Source): Promise<void> {
  const top = await context.newPage();
  try {
    const res = await top.goto(url);
    expect(res?.status(), `${source}: preview opened as a page`).toBe(403);
    const body = (await res?.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe("preview_frame_only");
  } finally {
    await top.close();
  }
}

/** A member of a second organization: invited here first, then moved into her own organization. Idempotent. */
async function ensureOrgBMember(): Promise<void> {
  const res = await admin.get("/api/v1/members");
  const members = ((await res.json()) as { members: Array<{ email: string | null }> }).members;
  const { rows } = await asSuperuser<{ id: string }>("select id from auth.user where email = $1", [
    EVE.email,
  ]);
  if (rows.length > 0 && !members.some((m) => m.email === EVE.email)) return; // already in org B
  const eveId = await ensureMember(admin, EVE, "standard");
  const orgB = crypto.randomUUID();
  await asSuperuser("insert into auth.organization (id, name, slug) values ($1, 'Elsewhere', $2)", [
    orgB,
    `elsewhere-${orgB}`,
  ]);
  await asSuperuser("delete from auth.member where user_id = $1", [eveId]);
  await asSuperuser("delete from app.org_members where user_id = $1", [eveId]);
  await asSuperuser("insert into auth.member (organization_id, user_id, role) values ($1, $2, 'owner')", [
    orgB,
    eveId,
  ]);
  await asSuperuser(
    "insert into app.org_members (organization_id, user_id, display_name, role) values ($1, $2, 'Eve Black', 'admin')",
    [orgB, eveId],
  );
  await asSuperuser("delete from auth.session where user_id = $1", [eveId]);
}

// ---------------------------------------------------------------- the probe tables

for (const source of ["attachment", "sandbox"] as const) {
  test.describe(`hostile.html as a ${source === "attachment" ? "chat attachment" : "sandbox file"}`, () => {
    test(`runs its scripts but reaches no cookie, storage, parent, network, navigation or popup (${source})`, async ({
      browser,
    }, info) => {
      test.setTimeout(150_000);
      const { context, page } = await signIn(browser, info.project.name);
      await runProbes(page, context, source);
      // The URL only opens inside a frame: as a top-level page it is 403 before the token is even read.
      await expectFrameOnly(context, await previewUrlOf(page), source);
      // And as a frame it is still served (the positive control for the refusals below).
      const served = await fetchAsFrame(await previewUrlOf(page));
      expect(served.status, `${source}: preview fetched as a frame`).toBe(200);
      expect(served.type).toContain("text/html");
    });

    test(`only Sam can mint, and a changed character is refused (${source})`, async () => {
      // Ana (same organization) and Eve (another organization) cannot mint for Sam's file: 404, like a missing file.
      await ensureMember(admin, ANA, "standard");
      const ana = await apiAs(ANA);
      await ensureOrgBMember();
      const eve = await apiAs(EVE);
      try {
        for (const [who, api] of [
          ["Ana", ana],
          ["Eve (org B)", eve],
        ] as const) {
          const res = await api.post("/api/v1/files/preview-token", { data: { ref: refOf(source) } });
          expect(res.status(), `${who} mints for Sam's ${source}`).toBe(404);
          expect(((await res.json()) as { error: { code: string } }).error.code).toBe("file_not_found");
        }
      } finally {
        await ana.dispose();
        await eve.dispose();
      }
      // One changed character of the signature: 404 preview_token_invalid (the untouched URL is served).
      const minted = await mint(sam, source);
      expect((await fetchAsFrame(minted.url)).status, `${source}: untouched token`).toBe(200);
      const bad = await fetchAsFrame(tampered(minted.url));
      expect(bad.status, `${source}: tampered token`).toBe(404);
      expect(bad.code).toBe("preview_token_invalid");
    });
  });
}

test("a sandbox file changed after its token was minted is refused with 410 preview_file_changed", async () => {
  const minted = await mint(sam, "sandbox");
  await seedSandboxFiles(nova.id, [
    { path: SANDBOX_PATH, bytes: `${HOSTILE.toString("utf8")}\n<!-- changed after the mint -->\n` },
  ]);
  try {
    const res = await fetchAsFrame(minted.url);
    expect(res.status, "changed sandbox file").toBe(410);
    expect(res.code).toBe("preview_file_changed");
  } finally {
    await seedSandboxFiles(nova.id, [{ path: SANDBOX_PATH, bytes: HOSTILE }]);
  }
});

// biome-ignore lint/correctness/noEmptyPattern: Playwright requires a destructured fixtures argument before testInfo
test("a preview token is dead 120 s after its mint: 410 preview_token_expired", async ({}, info) => {
  test.skip(info.project.name !== "desktop", "the 125 s wait runs once, on the desktop project");
  test.setTimeout(240_000);
  const minted = await mint(sam, "attachment");
  const expiresAt = Date.parse(minted.expiresAt);
  expect(expiresAt - Date.now(), "the token lives 120 s").toBeGreaterThan(110_000);
  expect(expiresAt - Date.now()).toBeLessThanOrEqual(121_000);
  expect((await fetchAsFrame(minted.url)).status, "fresh token").toBe(200);
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, expiresAt + 5_000 - Date.now())));
  const res = await fetchAsFrame(minted.url);
  expect(res.status, "expired token").toBe(410);
  expect(res.code).toBe("preview_token_expired");
});

// ---------------------------------------------------------------- chart.html and the review screens

/**
 * One HTML review screen in light and dark: axe on the page with the untrusted frame excluded (serious or critical
 * fail), every visible control named, no sideways scroll, and 44 px targets below 1024 under `touch` (the dialog).
 */
async function htmlScreenChecks(page: Page, label: string, touch: Locator): Promise<void> {
  for (const theme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: theme });
    await page.evaluate(() =>
      Promise.all(
        document
          .getAnimations()
          .filter((a) => a.effect?.getComputedTiming().iterations !== Number.POSITIVE_INFINITY)
          .map((a) => a.finished.catch(() => undefined)),
      ),
    );
    const results = await new AxeBuilder({ page })
      .include("body")
      .exclude('[data-testid="html-preview"]')
      .analyze();
    const blocking = results.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
    const report = blocking
      .map((v) => `${v.id} [${v.impact}] ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)
      .join("\n");
    expect(blocking, `${label} (${theme}): serious or critical axe violations\n${report}`).toEqual([]);
    expect.soft(await unnamedControls(page), `${label} (${theme}): controls without a name`).toEqual([]);
    await expectNoSidewaysScroll(page, `${label} (${theme})`);
    await expectTouchTargets(page, touch);
  }
  await page.emulateMedia({ colorScheme: "light" });
}

test("chart.html draws its inline chart in the frame with the note; View code shows its source (0725-html, 0725-html-code)", async ({
  browser,
}, info) => {
  test.setTimeout(150_000);
  const mobile = info.project.name === "mobile";
  const { page } = await signIn(browser, info.project.name);
  await openPersonalAgentChat(page, nova.id, nova.dmId);
  const dialog = await openAttachment(page, chartAttachment);
  if (mobile) {
    // Full screen below 768: the dialog's box is the viewport.
    await expect
      .poll(async () => {
        const box = await dialog.boundingBox();
        return box
          ? [Math.round(box.x), Math.round(box.y), Math.round(box.width), Math.round(box.height)]
          : null;
      })
      .toEqual([0, 0, 390, 844]);
  }

  // ---- The chart, drawn by its own inline script inside the sandboxed frame, under the one-line note
  await expectSandboxedFrame(page);
  const frame: FrameLocator = page.frameLocator(PREVIEW);
  await expect(frame.locator("#status")).toHaveText("Chart ready", { timeout: 20_000 });
  await expect(frame.locator("canvas#chart")).toBeVisible();
  await expect(frame.getByRole("heading", { name: "Q3 sales" })).toBeVisible();
  const note = dialog.getByTestId("html-note");
  await expect(note).toBeVisible();
  await expect(note).toContainText(NOTE);
  await expect(note.getByTestId("html-reload")).toHaveAccessibleName("Reload preview");
  await expect(dialog.getByTestId("file-mode-code")).toBeVisible();

  await htmlScreenChecks(page, "0725-html", dialog);
  await reviewScreen(page, "0725-html", { skipChecks: true });

  // ---- View code: the source, read only and highlighted, in place of the frame
  await dialog.getByTestId("file-mode-code").click();
  const code = dialog.getByTestId("code-view");
  await expect(code).toBeVisible({ timeout: 15_000 });
  await expect(code).toContainText("<title>Q3 sales</title>");
  await expect(code).toContainText('getElementById("chart")');
  await expect(dialog.locator(PREVIEW)).toHaveCount(0);
  await expect(dialog.getByTestId("file-mode-preview")).toBeVisible();

  await htmlScreenChecks(page, "0725-html-code", dialog);
  await reviewScreen(page, "0725-html-code", { skipChecks: true });
});
