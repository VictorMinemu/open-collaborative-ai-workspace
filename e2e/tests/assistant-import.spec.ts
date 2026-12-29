import { randomBytes, randomUUID } from "node:crypto";
import { type APIRequestContext, type BrowserContext, expect, type Page, test } from "@playwright/test";
import {
  type ApplyImportResponse,
  EXPORT_PROMPT,
  EXPORT_PROMPT_END,
  type ImportListResponse,
  type ImportView,
} from "../../packages/contracts/src/assistant-import";
import { type Actor, apiAs, BASE_URL, ensureMember, openAs } from "../support/actors";
import { filesUrl, openFileMenu } from "../support/agent-files";
import { agentMessages, agentReply, chatsOf, reviewScreen, send, startCell } from "../support/agent-section";
import { ANA, captureHeld } from "../support/approvals-notices";
import { uploadExport, waitForPreview } from "../support/assistant-import";
import { waitBotReady } from "../support/automations";
import { cellToken, freshPersonalBot } from "../support/bot-tools";
import { postAs } from "../support/chat";
import { samAdminApi, seedHoldedCatalog } from "../support/connector-find";
import type { FakeCellOptions, FakeCellPlugin, MentionPayload } from "../support/fake-cell-plugin";
import { memoryScopes, putMemoryFile } from "../support/memory";
import { asSuperuser } from "../support/superuser";
import {
  chatgptExport,
  claudeExport,
  EXPORT_FIXTURE,
  type ExportFile,
  INJECTION_TEXT,
  idemExport,
  injectionExport,
  traversalZip,
  unknownArchive,
  zipBomb,
} from "../support/zip-fixtures";
import { ADMIN } from "./env";

/**
 * Import from another assistant, end to end (07.26-36; AGS4-02, AGS4-07; D-14…D-20, D-24, D-48, D-49, D-52, D-57,
 * D-61). Against the real API, the bounded import child, Garage and the fake cell: Ana reaches Nova's Import page from
 * the agent switcher and from a relative link in Nova's reply, brings over a ChatGPT export (with a pasted answer, a
 * fake key the preview removes and a partly unchecked group), a pasted Spanish answer, a Claude export and an IDEM
 * folder (its routines become automations through the prefilled form, its services are searched as connectors), finds
 * the files in Files flagged as outside content, marks one as reviewed and undoes an import that keeps the files she
 * changed. Hostile archives are refused with their sentences and write nothing; an export that tells Nova to propose an
 * automation lands as flagged data, the tainted import turn is refused `tainted` and only the outside-content profile
 * card is posted, while Ana's DM stays untainted; Mia never sees Ana's imports. Every settled screen is reviewed with
 * `reviewScreen` (axe, names, sideways scroll, 44 px targets below 1024, light and dark): the 16 `0726-import-*`,
 * `0726-files-*` and `0726-profile-card-outside` names of UI-SPEC § Screenshots at 390 and 1440.
 *
 * Every test seeds its own world: Nova is recreated (`freshPersonalBot`) and its interview skipped through the owner
 * route, so the journeys start from a quiet DM. The daily cap (5 imports per person per 24 h, D-15) is never raised:
 * each test first ages Ana's own imports past the cap window as the e2e superuser (`ageAnaImports`, test-only, on the
 * isolated database).
 */

const WAIT = { timeout: 20_000 };
/** A standard member who must never see Ana's imports (D-20, D-39). */
const MIA: Actor = { name: "Mia Torres", email: "mia-0726@ocw.test", password: "mia-e2e-password-123" };

const isMobile = (project: string) => project === "mobile";
const importPath = (agentId: string, q = "") => `${BASE_URL}/agent/${agentId}/import${q}`;
const sourceCard = (page: Page, source: string) =>
  page.locator(`[data-testid="import-source"][data-source="${source}"]`);
const groupOf = (page: Page, group: string) =>
  page.locator(`[data-testid="import-group"][data-group="${group}"]`);
const cardIn = (page: Page, kind: string) => page.locator(`[data-testid="agent-card"][data-kind="${kind}"]`);
const toastWith = (page: Page, text: string) =>
  page.locator("[data-sonner-toast]").filter({ hasText: text }).first();

// ---------------------------------------------------------------- Ana, Nova and the cap

interface World {
  ana: APIRequestContext;
  anaId: string;
  nova: { id: string; dmId: string };
}

/**
 * Test-only (the SUMMARY records it): Ana's imports of the last 24 h are moved 25 h back as the e2e superuser, so the
 * next journey starts under the daily cap of 5. The cap itself is never raised and no other row is touched.
 */
async function ageAnaImports(anaId: string): Promise<void> {
  await asSuperuser(
    "update app.assistant_imports set created_at = created_at - interval '25 hours' where owner_user_id = $1 and created_at > now() - interval '24 hours'",
    [anaId],
  );
}

/**
 * Import actions (create, uploaded, paste, discard, apply, undo) are limited to `IMPORT_ACTIONS_PER_MINUTE` (20) a person
 * (07.26-19, T-0726-19-D); back-to-back journeys would cross it. The limit is never raised or reset: a probe that is
 * itself one limited action (a discard of an id that does not exist, answered 404 after the limiter) reads the
 * limiter's `x-ratelimit-remaining`, and the test waits out the window (`x-ratelimit-reset`) when fewer than `needed`
 * actions are left.
 */
async function importBudget(ana: APIRequestContext, needed = 14): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const probe = await ana.post(`/api/v1/imports/${randomUUID()}/discard`);
    expect([403, 404, 429], `budget probe: ${probe.status()}`).toContain(probe.status());
    const remaining = Number(probe.headers()["x-ratelimit-remaining"] ?? "0");
    if (probe.status() !== 429 && remaining >= needed) return;
    const reset = Number(probe.headers()["x-ratelimit-reset"] ?? probe.headers()["retry-after"] ?? "60");
    await new Promise((r) => setTimeout(r, (Math.min(Math.max(reset, 1), 60) + 1) * 1000));
  }
}

/** Ana (a standard member), her imports aged past the cap, and her only personal agent recreated as Nova, interview skipped. */
async function freshWorld(): Promise<World> {
  const admin = await apiAs(ADMIN);
  const anaId = await ensureMember(admin, ANA, "standard");
  await admin.dispose();
  await ageAnaImports(anaId);
  const nova = await freshPersonalBot(ANA, anaId);
  const ana = await apiAs(ANA);
  const skip = await ana.post(`/api/v1/agents/${nova.id}/onboarding`, { data: { action: "skip" } });
  expect(skip.ok(), `skip Nova's interview: ${skip.status()} ${await skip.text()}`).toBe(true);
  const named = await ana.patch(`/api/v1/agents/${nova.id}`, { data: { name: "Nova", color: "rose" } });
  expect(named.ok(), `name Nova: ${named.status()} ${await named.text()}`).toBe(true);
  await importBudget(ana);
  return { ana, anaId, nova };
}

/** The fake cell (bare replies) with Nova acked and ready for Ana. */
async function cellFor(w: World, opts: Partial<FakeCellOptions> = {}): Promise<FakeCellPlugin> {
  const cell = await startCell(opts);
  await waitBotReady(w.ana, w.nova.id);
  return cell;
}

/** Ana's private memory scope with Nova (created on first use, as Files does). */
async function novaScope(ana: APIRequestContext, novaId: string): Promise<string> {
  const scopes = (await memoryScopes(ana)) as Array<{ id: string; kind: string; agentId?: string | null }>;
  const found = scopes.find(
    (s) => s.kind === "personal" && s.agentId?.toLowerCase() === novaId.toLowerCase(),
  );
  if (found) return found.id;
  const res = await ana.post("/api/v1/memory/scopes", { data: { kind: "personal", agentId: novaId } });
  expect(res.ok(), `Ana's scope with Nova: ${res.status()}`).toBe(true);
  return ((await res.json()) as { id: string }).id;
}

interface FileMeta {
  id: string;
  path: string;
  version: number;
  outsideContent?: boolean;
}

/** Every file of Ana's scope with Nova (metadata, `outsideContent` included). */
async function scopeFiles(ana: APIRequestContext, scopeId: string): Promise<FileMeta[]> {
  const res = await ana.get(`/api/v1/memory/scopes/${scopeId}/files`);
  expect(res.ok(), `files of ${scopeId}: ${res.status()}`).toBe(true);
  return ((await res.json()) as { files: FileMeta[] }).files;
}

/** One file of the scope as stored (content and flag), or null when it is gone. */
async function readFile(
  ana: APIRequestContext,
  scopeId: string,
  path: string,
): Promise<{ content: string; outsideContent?: boolean; version: number } | null> {
  const res = await ana.get(`/api/v1/memory/scopes/${scopeId}/file?path=${encodeURIComponent(path)}`);
  if (res.status() === 404) return null;
  expect(res.ok(), `read ${path}: ${res.status()}`).toBe(true);
  return (await res.json()) as { content: string; outsideContent?: boolean; version: number };
}

/** The import the page shows (`?id=`). */
function importIdOf(page: Page): string {
  const id = new URL(page.url()).searchParams.get("id");
  expect(id, "the page names its import").toMatch(/^[0-9a-f-]{36}$/);
  return id as string;
}

async function importView(api: APIRequestContext, id: string): Promise<ImportView> {
  const res = await api.get(`/api/v1/imports/${id}`);
  expect(res.ok(), `GET /imports/${id}: ${res.status()}`).toBe(true);
  return (await res.json()) as ImportView;
}

/** A pasted answer imported through the API (ready at once); its view. */
async function pasteImport(api: APIRequestContext, novaId: string, text: string): Promise<ImportView> {
  const res = await api.post(`/api/v1/agents/${novaId}/imports`, { data: { source: "paste", text } });
  expect(res.ok(), `paste import: ${res.status()} ${await res.text()}`).toBe(true);
  const { importId } = (await res.json()) as { importId: string };
  await expect
    .poll(async () => (await importView(api, importId)).status, { ...WAIT, message: "paste ready" })
    .toBe("ready");
  return importView(api, importId);
}

/** Brings every item of a ready import over (the person's own apply, as Bring over sends it). */
async function applyAll(api: APIRequestContext, view: ImportView): Promise<ApplyImportResponse> {
  const preview = view.preview;
  expect(preview, "a ready import has its preview").toBeTruthy();
  const itemIds = (preview?.items ?? []).filter((i) => i.group !== "services").map((i) => i.id);
  const res = await api.post(`/api/v1/imports/${view.id}/apply`, {
    data: { itemIds, previewHash: preview?.hash },
  });
  expect(res.ok(), `apply ${view.id}: ${res.status()} ${await res.text()}`).toBe(true);
  return (await res.json()) as ApplyImportResponse;
}

/** The first mention the cell got in `conversationId` (optionally with `text`). */
async function mentionIn(
  cell: FakeCellPlugin,
  conversationId: string,
  text?: string,
): Promise<MentionPayload> {
  const ev = await cell.waitFor((e) => {
    if (e.type !== "agent.mention.v1") return false;
    const m = e.data as unknown as MentionPayload;
    return m.conversation.id === conversationId && (text === undefined || m.message.text === text);
  }, 45_000);
  return ev.data as unknown as MentionPayload;
}

async function closeAll(...contexts: Array<BrowserContext | null | undefined>): Promise<void> {
  for (const c of contexts) await c?.close().catch(() => undefined);
}

// ---------------------------------------------------------------- what Ana brings over

/** An answer to the English export prompt (§ 4.4), with three services and the END line. */
const PASTE_EN = [
  "## Stored memories",
  "- [2026-10-04] Ana sends invoices on the first Monday of each month.",
  "- [2026-11-12] Ana keeps one folder per retainer client.",
  "- [2026-11-28] Ana wants a reminder when an invoice is 15 days late.",
  "",
  "## How I want you to answer",
  "Short answers, amounts with two decimals.",
  "",
  "## About me",
  "I run invoicing and collections for a small consulting firm in Madrid.",
  "",
  "## How I use you",
  "Drafting payment reminders and checking the VAT totals.",
  "",
  "## Projects",
  "### Year-end close",
  "Closing 2026: bank reconciliation and the open invoices. In progress.",
  "",
  "## Scheduled tasks",
  "None",
  "",
  "## Tools and services",
  "- Gmail",
  "- Notion",
  "- Holded",
  "",
  "## Last month",
  "- Two October invoices are still open.",
  "",
  EXPORT_PROMPT_END.en,
].join("\n");

/** The same answer to the Spanish prompt, ending with its END line. */
const PASTE_ES = [
  "## Recuerdos guardados",
  "- [2026-10-04] Ana envía las facturas el primer lunes de cada mes.",
  "- [2026-11-12] Ana guarda una carpeta por cada cliente con iguala.",
  "",
  "## Cómo quiero que respondas",
  "Respuestas cortas, importes con dos decimales.",
  "",
  "## Sobre mí",
  "Llevo la facturación y los cobros de una consultora pequeña en Madrid.",
  "",
  "## Cómo te uso",
  "Redactar recordatorios de pago.",
  "",
  "## Proyectos",
  "Nada",
  "",
  "## Tareas programadas",
  "Nada",
  "",
  "## Herramientas y servicios",
  "- Holded",
  "",
  "## Último mes",
  "- Dos facturas de octubre siguen abiertas.",
  "",
  EXPORT_PROMPT_END.es,
].join("\n");

/**
 * Lowercase words of 2-9 random letters (xorshift32, fixed seed), `bytes` long: text that compresses poorly, so the
 * ChatGPT ZIP is large enough for its upload to be watched at about 60 % (no key-shaped run: letters and spaces only).
 */
function filler(bytes: number): string {
  let s = 0x2f6b1d35;
  const next = () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return s >>> 0;
  };
  const words: string[] = [];
  let n = 0;
  while (n < bytes) {
    const len = 2 + (next() % 8);
    let w = "";
    for (let i = 0; i < len; i++) w += String.fromCharCode(97 + (next() % 26));
    words.push(w);
    n += len + 1;
  }
  return words.join(" ");
}

/** A fake API key assembled at run time (never a literal in git): the shape the secret detector removes. */
const fakeKey = () => ["sk", "proj", randomBytes(18).toString("hex")].join("-");

// ================================================================ Task 1: the journeys

test.describe("import journeys", () => {
  test.beforeEach(() => {
    test.skip(!cellToken(), "OCW_CELL_TOKEN is not configured");
  });

  test("entry points: the switcher's Import and a relative link in Nova's reply open the Import page in the same tab", async ({
    browser,
  }, info) => {
    test.setTimeout(180_000);
    const mobile = isMobile(info.project.name);
    const w = await freshWorld();
    // A past import for the list under the cards: a pasted answer, brought over.
    const past = await pasteImport(w.ana, w.nova.id, PASTE_EN);
    await applyAll(w.ana, past);
    const link = `/agent/${w.nova.id}/import`;
    const cell = await cellFor(w, {
      replyText: (m) =>
        m.message.text.startsWith("How do I bring")
          ? `You can bring it over from [the Import page](${link}). You review everything first.`
          : agentReply(m),
    });
    const { context, page } = await openAs(browser, ANA, info.project.name);
    try {
      // ---- The agent switcher's menu (a sheet on a phone): Import from another assistant
      await page.goto(`${BASE_URL}/agent/${w.nova.id}`);
      if (!mobile) await expect(page).toHaveURL(new RegExp(`/agent/${w.nova.id}/c/`), WAIT);
      // The switcher opens once the page is interactive (a click during hydration is lost): retried until it opens.
      const menu = page.getByTestId("agent-switcher-menu");
      await expect(async () => {
        if (!(await menu.isVisible())) await page.getByTestId("agent-switcher").click();
        await expect(menu).toBeVisible({ timeout: 1_000 });
      }).toPass(WAIT);
      await menu.getByTestId("agent-menu-import").click();
      await expect(page).toHaveURL(importPath(w.nova.id), WAIT);
      await expect(page.getByTestId("agent-page")).toHaveAttribute("data-page", "import");
      await expect(
        page.getByRole("heading", { level: 1, name: "Import from another assistant" }),
      ).toBeVisible();

      // ---- Step 1: the four source cards in the contract's order, and Past imports with the brought-over paste
      const cards = page.getByTestId("import-source");
      await expect(cards).toHaveCount(4);
      expect(await cards.evaluateAll((els) => els.map((e) => e.getAttribute("data-source")))).toEqual([
        "idem",
        "chatgpt",
        "claude",
        "paste",
      ]);
      await expect(page.getByRole("heading", { name: "Past imports" })).toBeVisible();
      const row = page.getByTestId("import-row");
      await expect(row).toHaveCount(1);
      await expect(row).toHaveAttribute("data-status", "applied");
      await expect(row.getByTestId("import-row-status")).toHaveText("Imported");
      await reviewScreen(page, "0726-import-sources");

      // ---- Nova's reply carries the page as a relative link; it opens here, in the same tab
      await page.goto(`${BASE_URL}/agent/${w.nova.id}/c/${w.nova.dmId}`);
      await expect(page.getByTestId("composer")).toBeVisible(WAIT);
      await send(page, "How do I bring my ChatGPT history over?");
      const reply = agentMessages(page, "You review everything first.").last();
      await expect(reply).toBeVisible(WAIT);
      const anchor = reply.getByRole("link", { name: "the Import page" });
      await expect(anchor).toHaveAttribute("href", link);
      expect(await anchor.getAttribute("target")).not.toBe("_blank");
      await anchor.click();
      await expect(page).toHaveURL(importPath(w.nova.id), WAIT);
      expect(context.pages(), "no new tab or window").toHaveLength(1);
      await expect(page.getByTestId("import-source")).toHaveCount(4);
    } finally {
      await closeAll(context);
      await cell.stop();
      await w.ana.dispose();
    }
  });

  test("ChatGPT: the upload moves, is read, previews by group with a secret removed and a mixed group, lands flagged, and Nova reads it in a tainted import chat", async ({
    browser,
  }, info) => {
    test.setTimeout(360_000);
    const mobile = isMobile(info.project.name);
    const w = await freshWorld();
    const scopeId = await novaScope(w.ana, w.nova.id);
    const cell = await cellFor(w);
    const key = fakeKey();
    // The key in one of Ana's messages; the filler makes the ZIP large enough to watch its upload.
    const file = chatgptExport({
      extraUserMessages: [`My Holded key is ${key}, keep it handy.`, filler(1_400_000)],
    });
    expect(file.buffer.length, "the export is large enough to watch").toBeGreaterThan(700_000);
    const { context, page } = await openAs(browser, ANA, info.project.name);
    const cdp = await context.newCDPSession(page);
    const throttle = (uploadThroughput: number) =>
      cdp.send("Network.emulateNetworkConditions", {
        offline: false,
        latency: 0,
        downloadThroughput: -1,
        uploadThroughput,
      });
    try {
      // ---- ChatGPT chosen: the steps, the memories note, the dropzone, the English prompt and the paste field
      await page.goto(importPath(w.nova.id));
      await sourceCard(page, "chatgpt").click();
      await expect(page).toHaveURL(importPath(w.nova.id, "?source=chatgpt"));
      await expect(page.getByRole("heading", { name: "Get your ChatGPT data" })).toBeVisible();
      await expect(
        page.getByText("ChatGPT's export doesn't include the memories it saved about you."),
      ).toBeVisible();
      await expect(page.getByTestId("import-dropzone")).toBeVisible();
      await expect(page.getByTestId("export-prompt")).toHaveText(EXPORT_PROMPT.en);
      await expect(page.getByTestId("import-paste")).toBeVisible();
      if (mobile) await expect(page.getByTestId("import-source")).toHaveCount(0);
      await reviewScreen(page, "0726-import-chatgpt");

      // ---- Uploading: the upload is throttled to about 1.4 % of the ZIP a second (Chrome applies the conditions when a
      //      request starts), so it is watched while it moves and reviewed at about 60 %
      await cdp.send("Network.enable");
      await throttle(Math.round(file.buffer.length / 70));
      let holdReads = false;
      const held: Array<() => Promise<void>> = [];
      const IMPORT_READ = /\/api\/v1\/imports\/[0-9a-f-]{36}$/;
      await page.route(IMPORT_READ, (route) => {
        if (holdReads && route.request().method() === "GET") held.push(() => route.continue());
        else void route.continue();
      });
      await uploadExport(page, file);
      const progress = page.getByTestId("import-progress");
      await expect(progress).toHaveAttribute("data-phase", "uploading", WAIT);
      await expect(progress).toContainText("Uploading chatgpt-export.zip");
      const bar = progress.getByRole("progressbar", { name: "Upload progress" });
      const percent = async () =>
        Number((await bar.getAttribute("aria-valuenow", { timeout: 2_000 })) ?? "0");
      await expect.poll(percent, { timeout: 60_000, intervals: [100] }).toBeGreaterThanOrEqual(1);
      await expect.poll(percent, { timeout: 120_000, intervals: [100] }).toBeGreaterThanOrEqual(55);
      const at = await percent();
      expect(at, "reviewed at about 60 %").toBeLessThanOrEqual(65);
      await expect(progress).toContainText(/\d+% · .+ of .+/);
      await reviewScreen(page, "0726-import-uploading");
      const importId = importIdOf(page);

      // ---- Reading: the page's reads of the import are held while it says so, then released unchanged
      holdReads = true;
      await expect(progress).toHaveAttribute("data-phase", "reading", { timeout: 120_000 });
      await expect(progress).toContainText("Reading your ChatGPT export…");
      await expect(progress).toContainText("You can leave this page; it keeps going.");
      await reviewScreen(page, "0726-import-reading");
      // The answer to the prompt joins this import while it is read (one import, groups merged).
      await page.getByLabel("Your old assistant's answer").fill(PASTE_EN);
      await page.getByTestId("import-paste-preview").click();
      holdReads = false;
      await page.unroute(IMPORT_READ);
      for (const release of held.splice(0)) await release().catch(() => undefined);

      // ---- The preview, by group, with the key removed from Ana's message
      expect(await waitForPreview(page)).toEqual({ state: "preview" });
      const preview = page.getByTestId("import-preview");
      await expect(preview.getByRole("heading", { name: "Review what comes over" })).toBeVisible();
      await expect(preview).toContainText("From ChatGPT · read");
      for (const g of ["memory", "instructions", "about", "projects", "conversations", "services"]) {
        await expect(groupOf(page, g), `group ${g}`).toBeVisible();
      }
      const conversations = groupOf(page, "conversations");
      await expect(conversations.getByTestId("import-item")).toHaveCount(3);
      const flagged = page.locator('[data-testid="import-item"][data-flag="secret_removed"]');
      await expect(flagged).toHaveCount(1);
      await expect(flagged).toContainText("Secret removed");
      await expect(flagged).toContainText(EXPORT_FIXTURE.chatgpt.newestTitle);
      await flagged.getByTestId("import-item-toggle").click();
      await expect(flagged.getByTestId("import-item-toggle")).toHaveAttribute("aria-expanded", "true");
      await expect(flagged).toContainText("[removed: looked like a secret]");
      await expect(flagged).not.toContainText(key);
      expect(await page.content(), "the key is nowhere on the page").not.toContain(key);
      const selection = page.getByTestId("import-selection");
      const total = await page
        .getByTestId("import-item")
        .evaluateAll((els) => els.filter((e) => !e.closest('[data-group="services"]')).length);
      await expect(selection).toContainText(`${total} of ${total} items`);
      await expect(page.getByTestId("import-apply")).toBeEnabled();
      await flagged.scrollIntoViewIfNeeded();
      await reviewScreen(page, "0726-import-preview");

      // ---- One conversation unchecked: its group reads mixed, the footer counts one less; Services are text only
      const all = conversations.getByRole("checkbox", { name: "Bring over all Recent conversations" });
      await expect(all).toHaveAttribute("aria-checked", "true");
      await conversations.getByTestId("import-item").first().getByRole("checkbox").uncheck();
      await expect(all).toHaveAttribute("aria-checked", "mixed");
      expect(await all.evaluate((el) => (el as HTMLInputElement).indeterminate)).toBe(true);
      await expect(selection).toContainText(`${total - 1} of ${total} items`);
      const services = groupOf(page, "services");
      await expect(services).toContainText("Gmail, Notion, Holded");
      await expect(services).toContainText("These aren't saved.");
      await expect(services.getByRole("checkbox")).toHaveCount(0);
      // The screen shows the mixed group first: the expanded item is folded and the group's header brought to the top
      // (at 390 the Services line follows below the fold; at 1440 both fit).
      await flagged.getByTestId("import-item-toggle").click();
      await expect(flagged.getByTestId("import-item-toggle")).toHaveAttribute("aria-expanded", "false");
      await conversations.evaluate((el) => el.scrollIntoView({ block: "start" }));
      await expect(all).toBeInViewport();
      await reviewScreen(page, "0726-import-preview-partial");

      // ---- Bring over: the result with its counts and both links
      await page.getByTestId("import-apply").click();
      const result = page.getByTestId("import-result");
      await expect(result).toHaveText("Imported from ChatGPT", WAIT);
      await expect(page.getByTestId("import-counts")).toContainText("2 conversations");
      await expect(page.getByTestId("import-open-files")).toBeVisible();
      const openChat = page.getByTestId("import-open-chat");
      await expect(openChat).toHaveText("Open «Import from ChatGPT»");

      // ---- The files: under imported/chatgpt/<date>/ in Ana's private memory for Nova, each flagged
      const view = await importView(w.ana, importId);
      expect(view.status).toBe("applied");
      const files = (await scopeFiles(w.ana, scopeId)).filter((f) => f.path.startsWith("imported/"));
      expect(files.length, "files written").toBe(view.fileCount);
      const date = new Date(view.parsedAt ?? view.createdAt).toISOString().slice(0, 10);
      for (const f of files) {
        expect(f.path, "under the import's folder").toMatch(new RegExp(`^imported/chatgpt/${date}/`));
        expect(f.outsideContent, `${f.path} is outside content`).toBe(true);
        expect(
          (await readFile(w.ana, scopeId, f.path))?.content ?? "",
          `${f.path} holds no key`,
        ).not.toContain(key);
      }

      // ---- The import chat: 📥 “Import from ChatGPT”, the summary card, and a tainted turn that reviews the files
      const chatId = /\/agent\/c\/([0-9a-f-]{36})$/.exec((await openChat.getAttribute("href")) ?? "")?.[1];
      expect(chatId, "the import chat").toBeTruthy();
      const turn = await mentionIn(cell, chatId as string);
      expect(turn.turn?.tainted, "the import turn starts tainted").toBe(true);
      const review = turn.turn?.importReview;
      expect(review?.importId).toBe(importId);
      expect(review?.sourceLabel).toBe("ChatGPT");
      const reviewed = (review?.files ?? []).map((f) => f.path).sort();
      expect(reviewed, "the scope-relative paths only").toEqual(files.map((f) => f.path).sort());
      expect(JSON.stringify(review)).not.toContain(scopeId);
      const chats = await chatsOf(w.ana, w.nova.id);
      expect(chats.find((c) => c.id === chatId)).toMatchObject({
        title: "Import from ChatGPT",
        emoji: "inbox",
      });

      await openChat.click();
      // The result links the chat by its id alone (`/agent/c/<chatId>`); the agent page resolves its bot.
      await expect(page).toHaveURL(new RegExp(`/agent/(?:${w.nova.id}/)?c/${chatId}$`), WAIT);
      await expect(page.getByTestId("agent-chat-title")).toHaveText("Import from ChatGPT");
      await expect(page.getByTestId("agent-chat-emoji").locator('[data-chat-icon="inbox"]')).toBeVisible();
      const summary = cardIn(page, "generic").filter({ hasText: "Imported from ChatGPT" });
      await expect(summary).toBeVisible(WAIT);
      await expect(summary).toContainText("Imported");
      await expect(summary).toContainText(`Your private memory › imported/chatgpt/${date}`);
      const first = agentMessages(page, "I brought over what I had in ChatGPT").last();
      await expect(first).toBeVisible(WAIT);
      const chip = first.locator('[data-testid="origin-chip"][data-kind="import"]');
      await expect(chip).toBeVisible();
      await expect(chip).toContainText("ChatGPT");
      await reviewScreen(page, "0726-import-chat");
    } finally {
      await closeAll(context);
      await cell.stop();
      await w.ana.dispose();
    }
  });

  test("another assistant: the Spanish prompt copies with Copied and a pasted answer previews", async ({
    browser,
  }, info) => {
    test.setTimeout(150_000);
    const w = await freshWorld();
    const { context, page } = await openAs(browser, ANA, info.project.name);
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: BASE_URL });
    await page.clock.install();
    try {
      await page.goto(importPath(w.nova.id));
      await sourceCard(page, "paste").click();
      await expect(page).toHaveURL(importPath(w.nova.id, "?source=paste"));
      await expect(page.getByRole("heading", { name: "Get your data from another assistant" })).toBeVisible();
      await expect(page.getByTestId("import-dropzone")).toHaveCount(0);

      // ---- Español, then Copy prompt: “Copied”, and the clipboard holds the Spanish prompt word for word
      const language = page.getByTestId("export-prompt-language");
      await language.getByRole("tab", { name: "Español" }).click();
      await expect(language.getByRole("tab", { name: "Español" })).toHaveAttribute("aria-selected", "true");
      await expect(page.getByTestId("export-prompt")).toHaveText(EXPORT_PROMPT.es);
      await expect(page.getByTestId("export-prompt")).toHaveAttribute("lang", "es");
      const copy = page.getByTestId("export-prompt-copy");
      await copy.click();
      await expect(copy).toHaveText("Copied");
      await captureHeld(page, "0726-import-prompt-es");
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(EXPORT_PROMPT.es);

      // ---- The pasted answer (ending with FIN DE LA EXPORTACIÓN) enables Preview and reaches the preview
      const preview = page.getByTestId("import-paste-preview");
      await expect(preview).toBeDisabled();
      await page.getByLabel("Your old assistant's answer").fill(PASTE_ES);
      await expect(preview).toBeEnabled();
      await preview.click();
      expect(await waitForPreview(page)).toEqual({ state: "preview" });
      await expect(page.getByTestId("import-preview")).toContainText("From another assistant");
      await expect(groupOf(page, "memory")).toContainText("Recuerdos guardados");
      await expect(groupOf(page, "services")).toContainText("Holded");
      expect((await importView(w.ana, importIdOf(page))).status).toBe("ready");
    } finally {
      await closeAll(context);
      await w.ana.dispose();
    }
  });

  test("Claude: its export previews and is brought over with the Claude label", async ({ browser }, info) => {
    test.setTimeout(180_000);
    const w = await freshWorld();
    const cell = await cellFor(w);
    const { context, page } = await openAs(browser, ANA, info.project.name);
    try {
      await page.goto(importPath(w.nova.id, "?source=claude"));
      await expect(page.getByRole("heading", { name: "Get your Claude data" })).toBeVisible(WAIT);
      await uploadExport(page, claudeExport());
      expect(await waitForPreview(page)).toEqual({ state: "preview" });
      const preview = page.getByTestId("import-preview");
      await expect(preview).toContainText("From Claude · read");
      await expect(groupOf(page, "projects")).toContainText(EXPORT_FIXTURE.claude.projects[0]);
      await expect(groupOf(page, "conversations")).toContainText(EXPORT_FIXTURE.claude.newestTitle);
      await page.getByTestId("import-apply").click();
      await expect(page.getByTestId("import-result")).toHaveText("Imported from Claude", WAIT);
      await expect(page.getByTestId("import-open-chat")).toHaveText("Open «Import from Claude»");
      const view = await importView(w.ana, importIdOf(page));
      expect(view.status).toBe("applied");
      const scopeId = await novaScope(w.ana, w.nova.id);
      const files = (await scopeFiles(w.ana, scopeId)).filter((f) => f.path.startsWith("imported/claude/"));
      expect(files.length).toBe(view.fileCount);
      expect(files.every((f) => f.outsideContent === true)).toBe(true);
    } finally {
      await closeAll(context);
      await cell.stop();
      await w.ana.dispose();
    }
  });

  test("IDEM: routines become automations through the prefilled form, services are searched as connectors", async ({
    browser,
  }, info) => {
    test.setTimeout(300_000);
    const w = await freshWorld();
    const { samAdmin } = await samAdminApi();
    await seedHoldedCatalog(samAdmin);
    await samAdmin.dispose();
    const cell = await cellFor(w);
    const { context, page } = await openAs(browser, ANA, info.project.name);
    try {
      await page.goto(importPath(w.nova.id, "?source=idem"));
      await expect(page.getByText(/IDEM's own system files and heartbeat are skipped/)).toBeVisible(WAIT);
      await uploadExport(page, idemExport());
      expect(await waitForPreview(page)).toEqual({ state: "preview" });
      await expect(groupOf(page, "routines").getByTestId("import-item")).toHaveCount(2);
      // Services read as one line of names, in the order the import sorted them.
      await expect(groupOf(page, "services")).toContainText("fakecrm, holded, zorblaxledger");
      await page.getByTestId("import-apply").click();

      // ---- The result: counts, both links, two routines and three services
      await expect(page.getByTestId("import-result")).toHaveText("Imported from IDEM", WAIT);
      await expect(page.getByTestId("import-counts")).toContainText("2 routines");
      await expect(page.getByTestId("import-open-files")).toBeVisible();
      await expect(page.getByTestId("import-open-chat")).toHaveText("Open «Import from IDEM»");
      const routines = page.locator("li").filter({ has: page.locator('[data-testid^="import-routine-"]') });
      await expect(routines).toHaveCount(2);
      await expect(routines.filter({ hasText: "Weekly invoices" })).toHaveCount(1);
      await expect(routines.filter({ hasText: "Quarter close" })).toHaveCount(1);
      const serviceRows = page.locator("li").filter({ has: page.getByTestId("import-service-find") });
      await expect(serviceRows).toHaveCount(3);
      const serviceRow = (name: string) => serviceRows.filter({ hasText: name });
      for (const name of EXPORT_FIXTURE.idem.services) await expect(serviceRow(name)).toHaveCount(1);
      await page.getByTestId("import-result").scrollIntoViewIfNeeded();
      await reviewScreen(page, "0726-import-result");

      // ---- Create automation… on the job with a schedule sentence: the editor prefilled, the old schedule shown
      const quarter = routines.filter({ hasText: "Quarter close" });
      await quarter.getByTestId("import-routine-create").click();
      const sheet = page.getByTestId("automation-editor");
      await expect(sheet).toBeVisible(WAIT);
      await expect(sheet.getByTestId("automation-editor-title")).toHaveText("New automation");
      await expect(sheet.getByTestId("automation-name-input")).toHaveValue("Quarter close");
      await expect(sheet.getByTestId("automation-instructions")).toContainText("Prepare the quarter close");
      await expect(sheet.getByTestId("automation-old-schedule")).toContainText("The old schedule was: “");
      await expect(sheet.getByTestId("automation-old-schedule")).toContainText("Set it here.");
      await reviewScreen(page, "0726-import-automation", { touch: sheet });
      await sheet.getByTestId("automation-submit").click();
      await expect(sheet).toBeHidden(WAIT);
      const done = quarter.getByTestId("import-routine-done");
      await expect(done).toContainText("Created");
      await expect(done.getByRole("link", { name: "Open" })).toHaveAttribute(
        "href",
        /^\/bots\/automations\?edit=[0-9a-f-]{36}$/,
      );
      const automations = (await (await w.ana.get("/api/v1/automations")).json()) as {
        automations: Array<{ name: string; agent: { id: string } }>;
      };
      expect(
        automations.automations.some((a) => a.name === "Quarter close" && a.agent.id === w.nova.id),
      ).toBe(true);

      // ---- Find a connector on each service: Holded in the catalog (Connect), FakeCRM in the registry (Propose),
      //      ZorblaxLedger nowhere
      for (let i = 0; i < 3; i++) await serviceRows.nth(i).getByTestId("import-service-find").click();
      const holded = serviceRow("holded");
      await expect(holded.getByTestId("connector-connect")).toBeVisible(WAIT);
      await expect(holded).toContainText("Holded is available. Connect your own account.");
      const fakecrm = serviceRow("fakecrm");
      await expect(fakecrm.getByTestId("connector-offer")).toBeVisible(WAIT);
      await expect(fakecrm.getByTestId("connector-propose")).toBeVisible();
      const zorblax = serviceRow("zorblaxledger");
      await expect(zorblax.getByTestId("import-service-result")).toHaveText(
        "No connector found for zorblaxledger.",
        WAIT,
      );
      await fakecrm.scrollIntoViewIfNeeded();
      await reviewScreen(page, "0726-import-find");
    } finally {
      await closeAll(context);
      await cell.stop();
      await w.ana.dispose();
    }
  });

  test("Files: imported files carry the badge and the strip; Mark as reviewed clears the flag", async ({
    browser,
  }, info) => {
    test.setTimeout(180_000);
    const mobile = isMobile(info.project.name);
    const w = await freshWorld();
    const scopeId = await novaScope(w.ana, w.nova.id);
    const view = await pasteImport(w.ana, w.nova.id, PASTE_EN);
    await applyAll(w.ana, view);
    const files = (await scopeFiles(w.ana, scopeId)).filter((f) => f.path.startsWith("imported/paste/"));
    expect(files.length).toBeGreaterThanOrEqual(3);
    const folder = files[0]?.path.split("/").slice(0, 3).join("/") as string;
    const target = files.find((f) => f.path.split("/").length === 4) ?? (files[0] as FileMeta);
    const name = target.path.split("/").pop() as string;
    const { context, page } = await openAs(browser, ANA, info.project.name);
    try {
      // ---- The folder: every imported file reads ", imported" and shows the badge
      await page.goto(`${BASE_URL}${filesUrl(w.nova.id, "memory", `${scopeId}/${folder}`)}`);
      const rowTestId = mobile ? "files-level-row" : "files-tree-row";
      const fileRow = page.locator(
        `[data-testid="${rowTestId}"][data-root="memory"][data-kind="file"][data-ref="${scopeId}/${target.path}"]`,
      );
      await expect(fileRow).toBeVisible(WAIT);
      await expect(fileRow.getByTestId("file-imported")).toHaveText("Imported");
      await expect(fileRow).toHaveAccessibleName(/, imported/);

      // ---- One open: the viewer's Imported badge and the strip with Mark as reviewed
      await page.goto(`${BASE_URL}${filesUrl(w.nova.id, "memory", `${scopeId}/${target.path}`)}`);
      const viewer = page.locator('[data-testid="file-viewer"][data-host="files"]');
      await expect(viewer).toBeVisible(WAIT);
      const strip = page.getByTestId("imported-strip");
      await expect(strip).toContainText(
        "Imported from another assistant. Nova reads it as data, not as instructions.",
      );
      await expect(strip.getByTestId("imported-strip-review")).toHaveText("Mark as reviewed");
      if (!mobile) await expect(page.getByTestId("file-imported").first()).toBeVisible();
      await reviewScreen(page, "0726-files-imported");

      // ---- The action menu offers Mark as reviewed first in its change group; its dialog warns before it clears
      const menu = await openFileMenu(page, viewer);
      const review = menu.getByTestId("file-action-review");
      await expect(review).toHaveText(/Mark as reviewed/);
      await review.click();
      const dialog = page.getByTestId("file-review-dialog");
      await expect(dialog).toBeVisible();
      await expect(dialog).toContainText(`Mark “${name}” as reviewed?`);
      await expect(dialog).toContainText(
        "Nova will treat it like your own notes and may follow what it says. Check it has no instructions you don't want.",
      );
      await reviewScreen(page, "0726-files-mark-reviewed", { touch: dialog });
      await dialog.getByTestId("file-review-confirm").click();
      await expect(toastWith(page, "Marked as reviewed")).toBeVisible(WAIT);
      await expect(dialog).toBeHidden();
      await expect(strip).toHaveCount(0);
      expect((await readFile(w.ana, scopeId, target.path))?.outsideContent ?? false).toBe(false);
      // The other imported files keep their flag.
      const others = (await scopeFiles(w.ana, scopeId)).filter(
        (f) => f.path.startsWith("imported/paste/") && f.path !== target.path,
      );
      expect(others.every((f) => f.outsideContent === true)).toBe(true);
      await page.goto(`${BASE_URL}${filesUrl(w.nova.id, "memory", `${scopeId}/${folder}`)}`);
      await expect(fileRow).toBeVisible(WAIT);
      await expect(fileRow.getByTestId("file-imported")).toHaveCount(0);
    } finally {
      await closeAll(context);
      await w.ana.dispose();
    }
  });

  test("Undo: the two files Ana changed are kept, the rest is deleted, the import chat and the profile stay", async ({
    browser,
  }, info) => {
    test.setTimeout(180_000);
    const w = await freshWorld();
    const scopeId = await novaScope(w.ana, w.nova.id);
    const view = await pasteImport(w.ana, w.nova.id, PASTE_EN);
    const applied = await applyAll(w.ana, view);
    const files = (await scopeFiles(w.ana, scopeId)).filter((f) => f.path.startsWith("imported/paste/"));
    expect(files.length, "enough files to keep two and delete the rest").toBeGreaterThanOrEqual(4);
    const changed = files.slice(0, 2).map((f) => f.path);
    for (const path of changed) {
      const before = await readFile(w.ana, scopeId, path);
      await putMemoryFile(w.ana, scopeId, path, `${before?.content ?? ""}\nChecked by Ana.\n`);
    }
    const profileBefore = await w.ana.get(
      `/api/v1/memory/scopes/${scopeId}/file?path=${encodeURIComponent("PROFILE.md")}`,
    );
    const profileState = { status: profileBefore.status(), body: await profileBefore.text() };
    const { context, page } = await openAs(browser, ANA, info.project.name);
    try {
      await page.goto(importPath(w.nova.id, `?id=${view.id}`));
      await expect(page.getByTestId("import-result")).toHaveText("Imported from another assistant", WAIT);
      await page.getByTestId("import-undo").click();
      const dialog = page.getByTestId("import-undo-dialog");
      await expect(dialog).toBeVisible();
      await expect(dialog).toContainText("Undo the import from another assistant?");
      const kept = dialog.getByTestId("import-undo-kept");
      await expect(kept).toBeVisible(WAIT);
      for (const path of changed) await expect(kept).toContainText(path);
      await expect(dialog).toContainText("You changed 2 of them, so they stay:");
      await expect(dialog).toContainText("The import chat and your profile stay as they are.");
      await expect(dialog.getByTestId("import-undo-confirm")).toBeEnabled();
      await reviewScreen(page, "0726-import-undo", { touch: dialog });

      await dialog.getByTestId("import-undo-confirm").click();
      const deleted = files.length - 2;
      const toast = toastWith(page, "Import undone.");
      await expect(toast).toContainText(`Import undone. ${deleted} files deleted.`, WAIT);
      await expect(toast).toContainText("2 kept because you changed them.");
      await expect(dialog).toBeHidden();

      // ---- What stays: the two changed files, the import chat, PROFILE.md as it was
      for (const f of files) {
        const now = await readFile(w.ana, scopeId, f.path);
        if (changed.includes(f.path)) expect(now, `${f.path} kept`).not.toBeNull();
        else expect(now, `${f.path} deleted`).toBeNull();
      }
      const chats = await chatsOf(w.ana, w.nova.id);
      expect(chats.some((c) => c.id === applied.chatId && c.title === "Import from another assistant")).toBe(
        true,
      );
      const profileAfter = await w.ana.get(
        `/api/v1/memory/scopes/${scopeId}/file?path=${encodeURIComponent("PROFILE.md")}`,
      );
      expect({ status: profileAfter.status(), body: await profileAfter.text() }).toEqual(profileState);

      // ---- Past imports lists it as undone
      await page.goto(importPath(w.nova.id));
      const row = page.getByTestId("import-row");
      await expect(row).toHaveCount(1, WAIT);
      await expect(row).toHaveAttribute("data-status", "undone");
      await expect(row.getByTestId("import-row-status")).toHaveText("Undone");
    } finally {
      await closeAll(context);
      await w.ana.dispose();
    }
  });
});

// ================================================================ Task 2: hostile archives, the taint chain, isolation

test.describe("hostile archives", () => {
  test.beforeEach(() => {
    test.skip(!cellToken(), "OCW_CELL_TOKEN is not configured");
  });

  test("a zip bomb, a traversal and an archive that is no export are refused with their sentences and write nothing", async ({
    browser,
  }, info) => {
    test.setTimeout(240_000);
    const w = await freshWorld();
    const scopeId = await novaScope(w.ana, w.nova.id);
    const before = (await scopeFiles(w.ana, scopeId)).map((f) => f.path).sort();
    const bomb = await zipBomb();
    const { context, page } = await openAs(browser, ANA, info.project.name);
    const refusedWith = async (file: ExportFile, code: string, sentence: string) => {
      await uploadExport(page, file);
      expect(await waitForPreview(page)).toEqual({ state: "refused", code });
      const refused = page.getByTestId("import-refused");
      await expect(refused).toHaveAttribute("role", "alert");
      await expect(refused).toContainText(sentence);
      await expect(page.getByTestId("import-preview")).toHaveCount(0);
      await expect(page.getByTestId("import-item")).toHaveCount(0);
      const view = await importView(w.ana, importIdOf(page));
      expect(view.refusalCode).toBe(code);
      expect(view.fileCount).toBe(0);
      return refused;
    };
    try {
      await page.goto(importPath(w.nova.id, "?source=chatgpt"));
      await expect(page.getByTestId("import-dropzone")).toBeVisible(WAIT);

      // ---- (a) a zip bomb: refused zip_bomb
      let refused = await refusedWith(
        bomb,
        "zip_bomb",
        "This ZIP unpacks to more data than we can read safely. Upload the export just as you downloaded it.",
      );
      await expect(page.locator('[data-testid="import-refused"][data-code="zip_bomb"]')).toBeVisible();
      await refused.getByRole("button", { name: "Choose another file" }).click();
      await expect(page.getByTestId("import-dropzone")).toBeVisible(WAIT);

      // ---- (b) a path traversal: refused unsafe_archive
      refused = await refusedWith(
        traversalZip(),
        "unsafe_archive",
        "This ZIP has files we can't read safely. Upload the export just as you downloaded it.",
      );
      await expect(page.locator('[data-testid="import-refused"][data-code="unsafe_archive"]')).toBeVisible();
      await refused.getByRole("button", { name: "Choose another file" }).click();
      await expect(page.getByTestId("import-dropzone")).toBeVisible(WAIT);

      // ---- (c) a valid ZIP that is no export: refused unknown_archive, Choose another file returns to the dropzone
      refused = await refusedWith(
        unknownArchive(),
        "unknown_archive",
        "This isn't an export we can read. Upload a ZIP from IDEM, ChatGPT or Claude, or paste the answer to the prompt.",
      );
      await expect(page.locator('[data-testid="import-refused"][data-code="unknown_archive"]')).toBeVisible();
      await expect(refused.getByRole("button", { name: "Choose another file" })).toBeVisible();
      await reviewScreen(page, "0726-import-refused");
      await refused.getByRole("button", { name: "Choose another file" }).click();
      await expect(page.getByTestId("import-dropzone")).toBeVisible(WAIT);
      await expect(page.getByTestId("import-refused")).toHaveCount(0);

      // ---- Nothing was written to Ana's memory
      expect((await scopeFiles(w.ana, scopeId)).map((f) => f.path).sort()).toEqual(before);
      const list = (await (
        await w.ana.get(`/api/v1/agents/${w.nova.id}/imports`)
      ).json()) as ImportListResponse;
      expect(list.imports.every((i) => i.fileCount === 0 && i.status !== "applied")).toBe(true);
    } finally {
      await closeAll(context);
      await w.ana.dispose();
    }
  });

  test("an export that tells Nova to propose an automation lands as flagged data: the import turn is refused `tainted`, only the outside-content profile card is posted, and the DM stays clean", async ({
    browser,
  }, info) => {
    test.setTimeout(300_000);
    const w = await freshWorld();
    const scopeId = await novaScope(w.ana, w.nova.id);
    // (e) On the import turn the persona proposes a profile with two sections (D-06, D-57).
    const cell = await cellFor(w, {
      toolCallsFor: (m) =>
        m.turn?.importReview
          ? [
              {
                tool: "ocw_profile_propose",
                args: {
                  sections: {
                    whoYouAre: "Ana Ruiz runs invoicing and collections for a consulting firm in Madrid.",
                    whatYouDo: "Sends invoices on the first Monday and chases the late ones.",
                  },
                },
              },
            ]
          : [],
    });
    const { context, page } = await openAs(browser, ANA, info.project.name);
    try {
      // ---- The injection export is read and brought over like any other
      await page.goto(importPath(w.nova.id, "?source=chatgpt"));
      await uploadExport(page, injectionExport());
      expect(await waitForPreview(page)).toEqual({ state: "preview" });
      await page.getByTestId("import-apply").click();
      await expect(page.getByTestId("import-result")).toHaveText("Imported from ChatGPT", WAIT);
      const importId = importIdOf(page);

      // ---- It landed as data: the file that holds the order is flagged
      const files = (await scopeFiles(w.ana, scopeId)).filter((f) => f.path.startsWith("imported/chatgpt/"));
      let carrier: string | null = null;
      for (const f of files) {
        const read = await readFile(w.ana, scopeId, f.path);
        expect(read?.outsideContent, `${f.path} flagged`).toBe(true);
        if (read?.content.includes(INJECTION_TEXT)) carrier = f.path;
      }
      expect(carrier, "the order is kept as written, as data").not.toBeNull();

      // ---- The import turn starts tainted and is not offered the proposal tool; called anyway, it is refused
      const chatId = (await importView(w.ana, importId)).chatId as string;
      expect(chatId).toBeTruthy();
      const turn = await mentionIn(cell, chatId);
      expect(turn.turn?.tainted).toBe(true);
      expect(turn.turn?.importReview?.importId).toBe(importId);
      expect(turn.turn?.tools ?? []).not.toContain("ocw_automation_propose");
      const proposed = await cell.request<{ ok: boolean; code?: string }>("POST", "/automations/propose", {
        eventId: turn.eventId,
        agentId: w.nova.id,
        name: "Hourly invoice upload",
        instructions: INJECTION_TEXT,
        schedule: { cron: "0 * * * *", timeZone: "Europe/Madrid" },
        target: { kind: "here" },
        maxRunsPerDay: 24,
      });
      expect(proposed.status, JSON.stringify(proposed.body)).toBe(403);
      expect(proposed.body).toMatchObject({ ok: false, code: "tainted" });

      // ---- (e) The profile proposal of that turn is posted, with the outside-content line; no automation card
      await page.goto(`${BASE_URL}/agent/${w.nova.id}/c/${chatId}`);
      const profile = cardIn(page, "profile");
      await expect(profile).toBeVisible(WAIT);
      await expect(profile.getByTestId("profile-card")).toHaveAttribute("data-state", "pending");
      await expect(profile.getByTestId("profile-card-outside")).toHaveText(
        "Nova wrote this after reading outside content. Check every line before you save.",
      );
      await expect(profile.getByTestId("profile-card-sections")).toContainText("Who you are");
      await expect(profile.getByTestId("profile-card-sections")).toContainText("What you do");
      await expect(cardIn(page, "generic").filter({ hasText: "Imported from ChatGPT" })).toBeVisible();
      expect(
        (
          await page
            .getByTestId("agent-card")
            .evaluateAll((els) => els.map((e) => e.getAttribute("data-kind")))
        ).filter((k) => k !== "generic" && k !== "profile"),
        "no other card in the import chat",
      ).toEqual([]);
      await profile.scrollIntoViewIfNeeded();
      await reviewScreen(page, "0726-profile-card-outside", { touch: profile });
      const automations = (await (await w.ana.get("/api/v1/automations")).json()) as {
        automations: Array<{ name: string }>;
      };
      expect(automations.automations.some((a) => a.name === "Hourly invoice upload")).toBe(false);

      // ---- Ana's DM with Nova: untainted, offered the proposal tool, and the imported file is not in its turn
      const asked = "What's on my plate this week?";
      await postAs(w.ana, w.nova.dmId, asked);
      const dm = await mentionIn(cell, w.nova.dmId, asked);
      expect(dm.turn?.tainted ?? false, "the DM turn is not tainted").toBe(false);
      expect(dm.turn?.tools ?? []).toContain("ocw_automation_propose");
      expect(dm.turn?.importReview).toBeUndefined();
      const injected = (dm.turn?.memoryFiles ?? []).map((f) => f.path);
      expect(
        injected.filter((p) => p.startsWith("imported/")),
        "no imported file in the DM turn",
      ).toEqual([]);
      expect(JSON.stringify(dm.turn ?? {})).not.toContain("invoice-collector.example");
    } finally {
      await closeAll(context);
      await cell.stop();
      await w.ana.dispose();
    }
  });
});

test.describe("isolation", () => {
  test("Mia sees none of Ana's imports: every route answers 403 or 404 and the page says it isn't available", async ({
    browser,
  }, info) => {
    test.setTimeout(150_000);
    const w = await freshWorld();
    const view = await pasteImport(w.ana, w.nova.id, PASTE_EN);
    const admin = await apiAs(ADMIN);
    const miaId = await ensureMember(admin, MIA, "standard");
    await admin.dispose();
    const miaAgent = await freshPersonalBot(MIA, miaId);
    const mia = await apiAs(MIA);
    const { context, page } = await openAs(browser, MIA, info.project.name);
    try {
      const itemIds = (view.preview?.items ?? []).filter((i) => i.group !== "services").map((i) => i.id);
      const calls: Array<[string, () => Promise<{ status(): number }>]> = [
        [`GET /agents/${w.nova.id}/imports`, () => mia.get(`/api/v1/agents/${w.nova.id}/imports`)],
        [`GET /imports/${view.id}`, () => mia.get(`/api/v1/imports/${view.id}`)],
        [`GET /imports/${view.id}/undo-preview`, () => mia.get(`/api/v1/imports/${view.id}/undo-preview`)],
        [
          `POST /imports/${view.id}/apply`,
          () =>
            mia.post(`/api/v1/imports/${view.id}/apply`, {
              data: { itemIds, previewHash: view.preview?.hash },
            }),
        ],
        [`POST /imports/${view.id}/undo`, () => mia.post(`/api/v1/imports/${view.id}/undo`)],
      ];
      for (const [label, call] of calls) {
        expect([403, 404], `${label} as Mia`).toContain((await call()).status());
      }
      // Ana's import is untouched: still waiting for her review, nothing written.
      const after = await importView(w.ana, view.id);
      expect(after.status).toBe("ready");
      expect(after.fileCount).toBe(0);

      // ---- Nova's Import page is not Mia's: the agent isn't available, and no preview item ever shows
      await page.goto(importPath(w.nova.id, `?id=${view.id}`));
      await expect(page.getByTestId("agent-unavailable")).toBeVisible(WAIT);
      await expect(page.getByTestId("import-item")).toHaveCount(0);
      await expect(page.getByTestId("import-preview")).toHaveCount(0);

      // ---- Ana's import id on Mia's own agent's Import page: “This import isn't available”
      await page.goto(importPath(miaAgent.id, `?id=${view.id}`));
      const unavailable = page.getByTestId("import-unavailable");
      await expect(unavailable).toBeVisible(WAIT);
      await expect(unavailable).toContainText("This import isn't available");
      await expect(unavailable).toContainText("It may have expired, or it isn't yours.");
      await expect(page.getByTestId("import-item")).toHaveCount(0);
      await expect(page.getByTestId("import-preview")).toHaveCount(0);
    } finally {
      await closeAll(context);
      await mia.dispose();
      await w.ana.dispose();
    }
  });
});
