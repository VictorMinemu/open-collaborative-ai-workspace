import { createHash, randomBytes } from "node:crypto";
import {
  type APIRequestContext,
  type Browser,
  expect,
  type Locator,
  type Page,
  test,
} from "@playwright/test";
import { type Actor, apiAs, BASE_URL, ensureMember, openAs } from "../support/actors";
import { chatsOf, freshPersonalAgent, reviewScreen, startCell } from "../support/agent-section";
import { ensureUnit, ensureUnitRole } from "../support/approvals";
import { waitBotReady } from "../support/automations";
import { postAs } from "../support/chat";
import {
  FAKE_SKILL_DRAFT,
  type FakeCellOptions,
  type FakeCellPlugin,
  fakeWebUrl,
  type MentionPayload,
  type TurnToolRequest,
} from "../support/fake-cell-plugin";
import { seedPersonalSkill } from "../support/skills";
import { asSuperuser } from "../support/superuser";
import { ADMIN } from "./env";

/**
 * The skill editor end to end (07.27-38; SKL-02, SKL-08; D-04, D-11, D-12, D-13, D-28, D-33, D-59). Against the real API,
 * Garage and the fake cell: Ana creates a skill from the New skill form (title → name, Write / Preview, More options, a
 * reserved name refused), then from Nova's tainted draft through `?draft=` (the strip and the outside line; Create skill
 * turns the card into "Saved by you with changes"). In Files her edits go to her working copy (tree badges, the changes
 * bar), Save version makes the patch with the S3 sentence, a version holding a fake key (assembled at run time) and a
 * program is refused line by line, and when Mia (an `edit` grantee) saves first the amber bar names her version and the
 * conflict resolves through Keep mine and Use theirs. Mia without `edit` never writes Ana's working copy.
 *
 * Every test seeds its own world (Ana's skills deleted through the API first, Nova recreated with its interview ended by
 * the shared creation helper, D-16). Screens: the six editor names of UI-SPEC § Screenshots at 390 and 1440, light and
 * dark.
 */

const WAIT = { timeout: 20_000 };
/**
 * The spec's own people and unit: the e2e run shares one database across specs, so the shared `ana-0724@` persona or
 * the shared "Sales" department (whose leads tool-approvals counts) would make specs depend on each other's seed data.
 */
const personOf = (first: string, last: string): Actor => ({
  name: `${first} ${last}`,
  email: `${first.toLowerCase()}-0727-editor@ocw.test`,
  password: `${first.toLowerCase()}-0727-editor-password-1`,
});
const ANA = personOf("Ana", "Ruiz");
/** A standard member of Sales: an `edit` grantee in (f), a `use` grantee in (g). */
const MIA = personOf("Mia", "Duarte");
/** "Sales" below: the spec's own department. */
const SALES_UNIT = "Ventas 0727 editor";

const TITLE = FAKE_SKILL_DRAFT.title;
const NAME = FAKE_SKILL_DRAFT.name;
const DESCRIPTION = FAKE_SKILL_DRAFT.description;
const OUTSIDE = "Nova wrote this after reading outside content. Check every line before you save.";
const S3 = "It becomes the version your agents use from the next turn.";

/** An AWS-style access key that exists only at run time (never a literal in the repository). */
const fakeKey = () => ["AK", "IA", "R7NB", "Q3XM", "V8LC", "2KTD"].join("");
/** A Linux program's first bytes (ELF), then noise: what a skill may never hold. */
const elfBytes = () =>
  Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01]), randomBytes(505)]);

// ---------------------------------------------------------------- Ana, Nova and Mia

interface World {
  ana: APIRequestContext;
  anaId: string;
  nova: { id: string; dmId: string };
}

/** The person's own personal skills (`GET /skills?tab=mine`, group Yours). */
async function ownSkills(
  api: APIRequestContext,
  userId: string,
): Promise<Array<{ id: string; name: string }>> {
  const res = await api.get("/api/v1/skills?tab=mine");
  expect(res.ok(), `my skills: ${res.status()}`).toBe(true);
  const body = (await res.json()) as {
    groups: Array<{
      rows: Array<{ id: string | null; name: string; scope: { kind: string }; owner: { id: string } | null }>;
    }>;
  };
  return body.groups
    .flatMap((g) => g.rows)
    .filter((r) => r.id !== null && r.scope.kind === "personal" && r.owner?.id === userId)
    .map((r) => ({ id: r.id as string, name: r.name }));
}

/** Deletes every personal skill of the person (their grants first), so a journey starts with no name taken. */
async function clearOwnSkills(api: APIRequestContext, userId: string): Promise<void> {
  for (const s of await ownSkills(api, userId)) {
    const grants = await api.get(`/api/v1/skills/${s.id}/grants`);
    if (grants.ok()) {
      for (const g of (await grants.json()) as Array<{ id: string }>) {
        await api.delete(`/api/v1/skills/${s.id}/grants/${g.id}`);
      }
    }
    const res = await api.delete(`/api/v1/skills/${s.id}`);
    expect(res.ok(), `delete ${s.name}: ${res.status()} ${await res.text()}`).toBe(true);
  }
}

/** D-35's daily draft limit counts every earlier journey: those drafts move a day back (no API ages a draft). */
async function forgetTodaysDrafts(userId: string): Promise<void> {
  await asSuperuser(
    `update app.skill_drafts set created_at = created_at - interval '25 hours'
      where owner_user_id = $1 and created_at > now() - interval '24 hours'`,
    [userId],
  );
}

/**
 * Ana (standard, Sales) with her skills cleared and Nova recreated (its interview ended by the shared creation helper,
 * D-16) and named.
 */
async function freshWorld(): Promise<World> {
  const admin = await apiAs(ADMIN);
  const anaId = await ensureMember(admin, ANA, "standard");
  const salesId = await ensureUnit(admin, "department", SALES_UNIT, null);
  await ensureUnitRole(admin, salesId, anaId, "member");
  await admin.dispose();
  const nova = await freshPersonalAgent(ANA, anaId);
  const ana = await apiAs(ANA);
  const named = await ana.patch(`/api/v1/agents/${nova.id}`, { data: { name: "Nova", color: "rose" } });
  expect(named.ok(), `name Nova: ${named.status()} ${await named.text()}`).toBe(true);
  await clearOwnSkills(ana, anaId);
  await forgetTodaysDrafts(anaId);
  return { ana, anaId, nova };
}

/** Mia, a standard member of Sales, and her id. */
async function miaOf(): Promise<{ mia: APIRequestContext; miaId: string }> {
  const admin = await apiAs(ADMIN);
  const miaId = await ensureMember(admin, MIA, "standard");
  const salesId = await ensureUnit(admin, "department", SALES_UNIT, null);
  await ensureUnitRole(admin, salesId, miaId, "member");
  await admin.dispose();
  return { mia: await apiAs(MIA), miaId };
}

/** The fake cell (bare replies) with Nova acked and ready. */
async function cellFor(w: World, opts: Partial<FakeCellOptions> = {}): Promise<FakeCellPlugin> {
  const cell = await startCell({ autoAck: true, autoReply: true, autoDone: true, ...opts });
  await waitBotReady(w.ana, w.nova.id);
  return cell;
}

/** Nova's turn on the message holding `text` in `chatId`. */
async function turnFor(cell: FakeCellPlugin, chatId: string, text: string): Promise<MentionPayload> {
  const e = await cell.waitFor((ev) => {
    if (ev.type !== "agent.mention.v1") return false;
    const m = ev.data as unknown as MentionPayload;
    return m.conversation.id === chatId && m.message.text.includes(text);
  }, 20_000);
  return e.data as unknown as MentionPayload;
}

/** The `ocw_skill_draft` call the cell made for that turn, as the API answered it. */
async function draftOf(cell: FakeCellPlugin, eventId: string): Promise<TurnToolRequest> {
  let found: TurnToolRequest | undefined;
  await expect
    .poll(
      () => {
        found = cell.skillDraftRequests.find((r) => r.eventId === eventId);
        return found !== undefined;
      },
      { ...WAIT, message: `the draft of turn ${eventId}` },
    )
    .toBe(true);
  return found as TurnToolRequest;
}

/** Ana's `supplier-emails` v1 (1.0.0, with `references/tone.md`), saved from Nova's card. */
async function seedSupplierEmails(w: World, cell: FakeCellPlugin): Promise<string> {
  const { skillId } = await seedPersonalSkill(
    w.ana,
    {
      name: NAME,
      title: TITLE,
      description: DESCRIPTION,
      body: FAKE_SKILL_DRAFT.body,
      files: FAKE_SKILL_DRAFT.files,
    },
    { draft: { plugin: cell, chatId: w.nova.dmId, agentId: w.nova.id } },
  );
  return skillId;
}

/** The skill's versions, oldest first. */
async function versionsOf(api: APIRequestContext, skillId: string): Promise<string[]> {
  const res = await api.get(`/api/v1/skills/${skillId}/versions`);
  expect(res.ok(), `versions: ${res.status()}`).toBe(true);
  const list = (await res.json()) as Array<{ seq: number; version: string }>;
  return [...list].sort((a, b) => a.seq - b.seq).map((v) => v.version);
}

const enc = (path: string) => path.split("/").map(encodeURIComponent).join("/");

/** One file of a version (`seq`) or of the caller's working copy (`working`). */
async function fileOf(
  api: APIRequestContext,
  skillId: string,
  seq: number | "working",
  path: string,
): Promise<{ sha256: string; text?: string }> {
  const res = await api.get(`/api/v1/skills/${skillId}/versions/${seq}/files/${enc(path)}`);
  expect(res.ok(), `read ${path} of ${seq}: ${res.status()}`).toBe(true);
  return (await res.json()) as { sha256: string; text?: string };
}

/** A text change in the caller's working copy, over the copy's current text (`baseSha`). */
async function putWorking(
  api: APIRequestContext,
  skillId: string,
  path: string,
  text: string,
): Promise<void> {
  const base = await fileOf(api, skillId, "working", path);
  const res = await api.put(`/api/v1/skills/${skillId}/working/files/${enc(path)}`, {
    data: { text, baseSha: base.sha256 },
  });
  expect(res.ok(), `put ${path}: ${res.status()} ${await res.text()}`).toBe(true);
}

/** Save version through the API (the editor's own route), answering the new version. */
async function saveWorking(api: APIRequestContext, skillId: string, changelog: string): Promise<string> {
  const res = await api.post(`/api/v1/skills/${skillId}/working/save`, {
    data: { bump: "patch", changelog },
  });
  expect(res.status(), `save: ${await res.text()}`).toBe(201);
  return ((await res.json()) as { version: string }).version;
}

const toastWith = (page: Page, text: string) =>
  page.locator("[data-sonner-toast]").filter({ hasText: text }).first();

/** Signed in as Ana at this project's width, the clock installed for `captureHeld`. */
async function openAna(browser: Browser, project: string) {
  const opened = await openAs(browser, ANA, project);
  await opened.page.clock.install();
  return opened;
}

/** The skill's Files tab (optionally with a file open), waiting for the tree. */
async function openFiles(page: Page, skillId: string, extra = ""): Promise<void> {
  await page.goto(`${BASE_URL}/skills/${skillId}?tab=files${extra}`);
  await expect(page.getByTestId("skill-page")).toBeVisible(WAIT);
  await expect(page.getByTestId("skill-file-tree")).toBeAttached(WAIT);
}

const fileRow = (page: Page, path: string) =>
  page.locator(`[data-testid="skill-file-row"][data-path="${path}"]`);

/** Types `text` at the very end of the open editor (CodeMirror reads the selection asynchronously). */
async function typeAtEnd(page: Page, scope: Locator, text: string): Promise<void> {
  const content = scope.getByTestId("text-file-editor").locator(".cm-content");
  await expect(content).toBeVisible(WAIT);
  await content.click();
  await page.keyboard.press("ControlOrMeta+End");
  await expect
    .poll(() =>
      content.evaluate((el) => {
        const lines = el.querySelectorAll(".cm-line");
        return lines[lines.length - 1]?.classList.contains("cm-activeLine") ?? false;
      }),
    )
    .toBe(true);
  await page.keyboard.insertText(text);
}

/** Edit → type at the end → Keep change, on the file open in the viewer. */
async function keepChange(page: Page, name: string, text: string): Promise<void> {
  const viewer = page.getByTestId("file-viewer");
  await expect(viewer).toBeVisible(WAIT);
  await viewer.getByTestId("file-mode-edit").click();
  await typeAtEnd(page, viewer, text);
  await expect(viewer.getByTestId("file-save")).toHaveText(/Keep change/);
  await viewer.getByTestId("file-save").click();
  await expect(toastWith(page, `Kept your change to ${name}. Save a version to use it.`)).toBeVisible(WAIT);
  await expect(viewer.getByTestId("text-file-editor")).toHaveCount(0, WAIT);
  // Her own kept change is never "This file changed." in the viewer.
  await expect(viewer.getByTestId("file-changed")).toHaveCount(0);
}

/** On a phone an open file hides the tree: back to the list (a no-op on a desktop). */
async function backToTree(page: Page, mobile: boolean): Promise<void> {
  if (!mobile) return;
  await page.getByTestId("skill-files-back").click();
  await expect(page.getByTestId("skill-file-tree")).toBeVisible(WAIT);
}

/** Save version… → Patch → changelog → the dialog (not yet confirmed). */
async function openSaveVersion(page: Page, next: string, changelog: string): Promise<Locator> {
  await page.getByTestId("skill-save-version").click();
  const dialog = page.getByTestId("save-version-dialog");
  await expect(dialog).toBeVisible(WAIT);
  await dialog.getByTestId("save-version-bump").getByRole("tab", { name: "Patch" }).click();
  await expect(dialog.getByTestId("save-version-next")).toContainText(next);
  await dialog.getByTestId("save-version-changelog").fill(changelog);
  return dialog;
}

const SKILL_PAGE = '[data-testid="skill-page"]';
const DIALOG = '[data-testid="save-version-dialog"]';

test.describe("the skill editor (07.27-38, D-04, D-13, D-28, D-59)", () => {
  test.describe.configure({ timeout: 240_000 });

  test("(a) /skills/new: the title names the skill, Write / Preview, More options, a reserved name refused, Create", async ({
    browser,
  }, info) => {
    const w = await freshWorld();
    const { context, page } = await openAna(browser, info.project.name);
    try {
      await page.goto(`${BASE_URL}/skills/new`);
      const form = page.getByTestId("skill-new");
      await expect(form).toBeVisible(WAIT);

      // ---- The title names the skill until the name is edited
      await form.getByTestId("skill-new-title").fill(TITLE);
      await expect(form.getByTestId("skill-new-name")).toHaveValue(NAME);
      await expect(form).toContainText(`Used to call it: /${NAME}. Lowercase letters, numbers and dashes.`);
      await form.getByTestId("skill-new-description").fill(DESCRIPTION);
      await form.getByTestId("skill-new-body").fill(FAKE_SKILL_DRAFT.body);

      // ---- Preview renders the instructions; Write takes them back
      const mode = form.getByTestId("skill-new-body-mode");
      await mode.getByRole("tab", { name: "Preview" }).click();
      await expect(mode.getByRole("heading", { name: TITLE })).toBeVisible();
      await mode.getByRole("tab", { name: "Write" }).click();
      await expect(form.getByTestId("skill-new-body")).toHaveValue(FAKE_SKILL_DRAFT.body);

      // ---- More options: Allowed tools and License
      const more = form.getByTestId("skill-new-more");
      await expect(more).toHaveAttribute("aria-expanded", "false");
      await more.click();
      await expect(more).toHaveAttribute("aria-expanded", "true");
      await expect(form.getByTestId("skill-new-allowed-tools")).toBeVisible();
      await expect(form.getByTestId("skill-new-license")).toBeVisible();
      await reviewScreen(page, "0727-skill-new", { touch: form });

      // ---- A built-in's name is refused before anything is sent
      await form.getByTestId("skill-new-name").fill("about-ocw");
      await expect(form).toContainText("“about-ocw” is reserved for a built-in skill.");
      await form.getByTestId("skill-new-name").fill(NAME);
      await expect(form).not.toContainText("is reserved for a built-in skill");

      // ---- Create: her skill's page, installed for her
      await form.getByTestId("skill-new-create").click();
      await expect(toastWith(page, `Created «${TITLE}». Your agents can use it now.`)).toBeVisible(WAIT);
      await expect(page).toHaveURL(/\/skills\/[0-9a-f-]{36}$/u, WAIT);
      const created = (await ownSkills(w.ana, w.anaId)).find((s) => s.name === NAME);
      expect(created, "supplier-emails is hers").toBeTruthy();
      expect(page.url()).toContain(`/skills/${created?.id}`);
      expect(await versionsOf(w.ana, created?.id as string)).toEqual(["1.0.0"]);
    } finally {
      await context.close();
      await w.ana.dispose();
    }
  });

  test("(b) ?draft= prefills the form from Nova's tainted draft; Create skill saves the card with changes", async ({
    browser,
  }, info) => {
    const w = await freshWorld();
    // Nova may read the web: the read marks the turn, and so its draft, as having seen outside content.
    const internet = await w.ana.patch(`/api/v1/agents/${w.nova.id}/capabilities`, {
      data: { internet: true },
    });
    expect(internet.ok(), `internet on: ${internet.status()}`).toBe(true);
    const cell = await cellFor(w);
    const { context, page } = await openAna(browser, info.project.name);
    try {
      const asked = "make a skill from this";
      await postAs(
        w.ana,
        w.nova.dmId,
        `Read it [[call ocw_web_read {"targets":["${fakeWebUrl("doc.md")}"]}]] ${asked}`,
      );
      const turn = await turnFor(cell, w.nova.dmId, asked);
      const drafted = await draftOf(cell, turn.eventId);
      expect(drafted.body).toMatchObject({ ok: true, state: "pending" });
      const draftId = String(drafted.body?.draftId);
      const messageId = String(drafted.body?.messageId);
      const chat = (await chatsOf(w.ana, w.nova.id)).find((c) => c.id === w.nova.dmId);
      expect(chat?.title, "Nova's chat has a title").toBeTruthy();

      // ---- The form, prefilled: the strip names Nova and the chat, the outside line warns
      await page.goto(`${BASE_URL}/skills/new?draft=${draftId}`);
      const form = page.getByTestId("skill-new");
      await expect(form).toBeVisible(WAIT);
      await expect(form).toContainText(`From Nova's draft in «${chat?.title}».`);
      await expect(form).toContainText(OUTSIDE);
      await expect(form.getByTestId("skill-new-title")).toHaveValue(TITLE);
      await expect(form.getByTestId("skill-new-name")).toHaveValue(NAME);
      await expect(form.getByTestId("skill-new-description")).toHaveValue(DESCRIPTION);
      await expect(form.getByTestId("skill-new-body")).toHaveValue(FAKE_SKILL_DRAFT.body);
      await form.getByTestId("skill-new-description").fill("How we write to suppliers, in our own words.");
      await reviewScreen(page, "0727-skill-new-from-draft", { touch: form });

      // ---- Create skill decides the card: "Saved by you with changes"
      await form.getByTestId("skill-new-create").click();
      await expect(toastWith(page, `Created «${TITLE}». Your agents can use it now.`)).toBeVisible(WAIT);
      await expect(page).toHaveURL(/\/skills\/[0-9a-f-]{36}$/u, WAIT);
      const card = (await (await w.ana.get(`/api/v1/cards/${messageId}`)).json()) as {
        skillDraft?: { state: string; decided?: { edited: boolean } };
      };
      expect(card.skillDraft).toMatchObject({ state: "saved", decided: { edited: true } });
      await page.goto(`${BASE_URL}/agent/${w.nova.id}/c/${w.nova.dmId}`);
      const frame = page.locator(
        `[data-testid="message"][data-message-id="${messageId}"] [data-testid="agent-card"][data-kind="skill_draft"]`,
      );
      await expect(frame.getByTestId("skill-card")).toHaveAttribute("data-state", "saved", WAIT);
      await expect(frame.getByTestId("skill-card-decided")).toContainText("Saved by you with changes");
    } finally {
      await context.close();
      await cell.stop();
      await w.ana.dispose();
    }
  });

  test("(c, d) Files: edits go to the working copy (badges, the changes bar, kept on reload); Save version makes the patch", async ({
    browser,
  }, info) => {
    const mobile = info.project.name === "mobile";
    const w = await freshWorld();
    const cell = await cellFor(w);
    const { context, page } = await openAna(browser, info.project.name);
    try {
      const skillId = await seedSupplierEmails(w, cell);
      await openFiles(page, skillId, "&path=SKILL.md");

      // ---- (c) SKILL.md changed, references/faq.md new: two changes from 1.0.0
      await keepChange(page, "SKILL.md", "\nKeep the follow-up to two lines.\n");
      await backToTree(page, mobile);
      await page.getByTestId("skill-new-file").click();
      const newFile = page.getByTestId("skill-new-file-dialog");
      await expect(newFile).toBeVisible();
      await newFile.getByTestId("skill-new-file-path").fill("references/faq.md");
      await newFile.getByTestId("skill-new-file-create").click();
      await expect(newFile).toBeHidden(WAIT);
      await expect(page).toHaveURL(/path=references%2Ffaq\.md|path=references\/faq\.md/u);
      await keepChange(page, "faq.md", "# FAQ\n\nAsk for the order number first.\n");

      const bar = page.getByTestId("skill-changes-bar");
      await expect(bar).toContainText("2 files changed");
      await expect(bar).toContainText("· from 1.0.0");
      await expect(fileRow(page, "SKILL.md")).toHaveAttribute("data-change", "changed");
      await expect(fileRow(page, "references/faq.md")).toHaveAttribute("data-change", "new");
      await expect(fileRow(page, "references/tone.md")).toHaveAttribute("data-change", "none");
      await expect(page.getByTestId("skill-files-version")).toContainText("Your working copy");
      await expect(page.getByTestId("skill-page")).toContainText("Editing from 1.0.0");
      await backToTree(page, mobile);
      await reviewScreen(page, "0727-skill-files-edit", { touch: SKILL_PAGE });

      // The working copy is the server's: a reload keeps every change; the versions are untouched.
      await page.reload();
      await expect(page.getByTestId("skill-changes-bar")).toContainText("2 files changed", WAIT);
      await expect(fileRow(page, "references/faq.md")).toHaveAttribute("data-change", "new");
      expect(await versionsOf(w.ana, skillId)).toEqual(["1.0.0"]);

      // ---- (d) Save version: Patch → 1.0.1 with its changelog and the S3 sentence
      const dialog = await openSaveVersion(page, "1.0.1", "Shorter follow-up rule");
      await expect(dialog).toContainText(S3);
      // SKILL.md's real +N −M against 1.0.0 (lines added, none removed), the new file as new.
      await expect(dialog).toContainText(/SKILL\.md \(\+[1-9]\d* −0\)/u, WAIT);
      await expect(dialog).toContainText("references/faq.md (new)");
      await reviewScreen(page, "0727-skill-save-version", { root: DIALOG });
      await dialog.getByTestId("save-version-confirm").click();
      await expect(toastWith(page, "Saved 1.0.1.")).toBeVisible(WAIT);
      await expect(dialog).toBeHidden(WAIT);
      await expect(page.getByTestId("skill-changes-bar")).toHaveCount(0, WAIT);
      expect(await versionsOf(w.ana, skillId)).toEqual(["1.0.0", "1.0.1"]);
      const v2 = await fileOf(w.ana, skillId, 2, "references/faq.md");
      expect(v2.text).toContain("Ask for the order number first.");
      await page.goto(`${BASE_URL}/skills/${skillId}?tab=versions`);
      await expect(page.getByTestId("skill-page")).toContainText("1.0.1", WAIT);
      await expect(page.getByTestId("skill-page")).toContainText("Shorter follow-up rule");
    } finally {
      await context.close();
      await cell.stop();
      await w.ana.dispose();
    }
  });

  test("(e) a version holding a secret and a program can't be saved: one line per file, each opens it; nothing saved", async ({
    browser,
  }, info) => {
    const w = await freshWorld();
    // Nova's update puts a fake key (built here, at run time) in scripts/send.sh; the chat only ever says file and line.
    const cell = await cellFor(w, {
      skillDraftFor: (m) => {
        const skillId = /update the skill ([0-9a-f-]{36})/u.exec(m.message.text)?.[1];
        if (!skillId) return { ...FAKE_SKILL_DRAFT };
        return {
          ...FAKE_SKILL_DRAFT,
          skillId,
          files: [
            ...FAKE_SKILL_DRAFT.files,
            {
              path: "scripts/send.sh",
              text: `#!/bin/sh\n# Sends the weekly supplier email.\nexport AWS_ACCESS_KEY_ID=${fakeKey()}\n`,
            },
          ],
          changelog: "Adds the send script",
        };
      },
    });
    const { context, page } = await openAna(browser, info.project.name);
    try {
      const skillId = await seedSupplierEmails(w, cell);
      const asked = `update the skill ${skillId}`;
      await postAs(w.ana, w.nova.dmId, asked);
      const drafted = await draftOf(cell, (await turnFor(cell, w.nova.dmId, asked)).eventId);
      expect(drafted.body).toMatchObject({ ok: true, state: "blocked" });

      // ---- Edit from the card: the draft's files load into her working copy
      await openFiles(page, skillId, `&draft=${drafted.body?.draftId}`);
      await expect(fileRow(page, "scripts/send.sh")).toHaveAttribute("data-change", "new", WAIT);
      // Loaded once: the draft leaves the URL, so the reload below never loads it again over the upload.
      await expect(page).not.toHaveURL(/draft=/u, WAIT);

      // A program is refused on the device before anything is sent…
      const chooser = page.locator('input[type="file"]');
      await chooser.setInputFiles({ name: "tool", mimeType: "application/octet-stream", buffer: elfBytes() });
      await expect(toastWith(page, "Programs can't be added to a skill.")).toBeVisible(WAIT);
      await expect(fileRow(page, "tool")).toHaveCount(0);

      // …and when it reaches the working copy anyway (the API, as any client may), the version refuses it.
      const elf = elfBytes();
      const sha256 = createHash("sha256").update(elf).digest("hex");
      const started = await w.ana.post(`/api/v1/skills/${skillId}/working/upload`, {
        data: {
          path: "scripts/tool",
          bytes: elf.byteLength,
          contentType: "application/octet-stream",
          sha256,
        },
      });
      expect(started.ok(), `upload: ${started.status()} ${await started.text()}`).toBe(true);
      const answer = (await started.json()) as { uploadUrl: string | null; headers: Record<string, string> };
      if (answer.uploadUrl) {
        const put = await fetch(answer.uploadUrl, { method: "PUT", headers: answer.headers, body: elf });
        expect(put.ok, `put the bytes: ${put.status}`).toBe(true);
      }
      await page.reload();
      await expect(fileRow(page, "scripts/tool")).toHaveAttribute("data-change", "new", WAIT);

      // ---- Save version: "This version can't be saved:" with the key's file and line and the program's file
      const dialog = await openSaveVersion(page, "1.0.1", "Adds the send script");
      await dialog.getByTestId("save-version-confirm").click();
      const blocked = dialog.getByTestId("save-version-blocked");
      await expect(blocked).toBeVisible(WAIT);
      await expect(blocked).toContainText("This version can't be saved:");
      const secret = blocked.locator('[data-testid="save-version-finding"][data-path="scripts/send.sh"]');
      const program = blocked.locator('[data-testid="save-version-finding"][data-path="scripts/tool"]');
      await expect(secret).toHaveText("A secret on line 3 of scripts/send.sh.");
      await expect(program).toHaveText("scripts/tool is a program. Programs can't be part of a skill.");
      await expect(dialog).not.toContainText(fakeKey());
      await reviewScreen(page, "0727-skill-save-blocked", { root: DIALOG });

      // Each line opens its file; nothing was saved.
      await secret.click();
      await expect(dialog).toBeHidden(WAIT);
      await expect(page).toHaveURL(/path=scripts%2Fsend\.sh|path=scripts\/send\.sh/u);
      await expect(page.getByTestId("file-viewer")).toBeVisible(WAIT);
      await openSaveVersion(page, "1.0.1", "Adds the send script");
      await page.getByTestId("save-version-confirm").click();
      await page
        .getByTestId("save-version-blocked")
        .locator('[data-testid="save-version-finding"][data-path="scripts/tool"]')
        .click();
      await expect(page).toHaveURL(/path=scripts%2Ftool|path=scripts\/tool/u);
      expect(await versionsOf(w.ana, skillId)).toEqual(["1.0.0"]);
    } finally {
      await context.close();
      await cell.stop();
      await w.ana.dispose();
    }
  });

  test("(f) Mia saves first: Ana's Save answers base moved, the amber bar resolves through Keep mine and Use theirs, then 1.0.3", async ({
    browser,
  }, info) => {
    const w = await freshWorld();
    const { mia, miaId } = await miaOf();
    const cell = await cellFor(w);
    const { context, page } = await openAna(browser, info.project.name);
    try {
      const skillId = await seedSupplierEmails(w, cell);
      const shared = await w.ana.post(`/api/v1/skills/${skillId}/grants`, {
        data: { grants: [{ kind: "user", id: miaId, level: "edit" }] },
      });
      expect(shared.ok(), `share with Mia: ${shared.status()} ${await shared.text()}`).toBe(true);
      // 1.0.1: Ana's tone guide, saved through the API.
      const tone = (await fileOf(w.ana, skillId, "working", "references/tone.md")).text ?? "";
      await putWorking(w.ana, skillId, "references/tone.md", `${tone}Thank them by name.\n`);
      expect(await saveWorking(w.ana, skillId, "Thanks by name")).toBe("1.0.1");

      // ---- Ana edits SKILL.md from 1.0.1…
      await openFiles(page, skillId, "&path=SKILL.md");
      await keepChange(page, "SKILL.md", "\nAna: always copy the buyer.\n");
      // …and the tone guide too (her own working copy, through the API the editor uses).
      const toneNow = (await fileOf(w.ana, skillId, "working", "references/tone.md")).text ?? "";
      await putWorking(w.ana, skillId, "references/tone.md", `${toneNow}Ana: sign as the team.\n`);
      await page.reload();
      await expect(page.getByTestId("skill-changes-bar")).toContainText("2 files changed", WAIT);
      await expect(page.getByTestId("skill-changes-bar")).toContainText("· from 1.0.1");

      // ---- …while Mia edits it too and saves first: 1.0.2
      const theirs = (await fileOf(mia, skillId, "working", "SKILL.md")).text ?? "";
      await putWorking(mia, skillId, "SKILL.md", `${theirs}\nMia: never on Fridays.\n`);
      const theirTone = (await fileOf(mia, skillId, "working", "references/tone.md")).text ?? "";
      await putWorking(mia, skillId, "references/tone.md", `${theirTone}Mia: sign with your own name.\n`);
      expect(await saveWorking(mia, skillId, "Mia's rule")).toBe("1.0.2");

      // ---- Ana's Save: the amber bar names 1.0.2 and the file changed on both sides
      const dialog = await openSaveVersion(page, "1.0.2", "Copy the buyer");
      await dialog.getByTestId("save-version-confirm").click();
      await expect(dialog).toBeHidden(WAIT);
      const bar = page.getByTestId("skill-changes-bar");
      await expect(bar).toHaveAttribute("data-conflicts", "true", WAIT);
      await expect(bar).toContainText(
        "1.0.2 was saved while you were editing. 2 of your files changed there too.",
      );
      const conflicts = bar.getByTestId("skill-conflicts");
      await expect(conflicts.locator('[data-path="SKILL.md"]')).toBeVisible();
      await expect(conflicts.locator('[data-path="references/tone.md"]')).toBeVisible();
      await expect(bar.getByTestId("skill-save-version")).toBeDisabled();
      await bar.getByTestId("skill-review-conflicts").click();
      await expect(page).toHaveURL(/path=SKILL\.md/u);
      await expect(page.getByTestId("skill-files-version")).toContainText("Your working copy");
      await expect(page.getByTestId("file-viewer")).toContainText("Ana: always copy the buyer.", WAIT);
      expect(await versionsOf(w.ana, skillId)).toEqual(["1.0.0", "1.0.1", "1.0.2"]);
      await reviewScreen(page, "0727-skill-conflict", { touch: SKILL_PAGE });

      // ---- Keep mine for SKILL.md, Use theirs for the tone guide, then Save: 1.0.3 holds both choices
      await conflicts.locator('[data-path="SKILL.md"]').getByTestId("skill-conflict-keep-mine").click();
      await expect(conflicts.locator('[data-path="SKILL.md"]')).toHaveCount(0, WAIT);
      await expect(bar).toContainText("1 of your files changed there too.");
      await conflicts
        .locator('[data-path="references/tone.md"]')
        .getByTestId("skill-conflict-use-theirs")
        .click();
      await expect(bar).not.toHaveAttribute("data-conflicts", "true", WAIT);
      await expect(bar.getByTestId("skill-save-version")).toBeEnabled();
      const again = await openSaveVersion(page, "1.0.3", "Copy the buyer");
      await again.getByTestId("save-version-confirm").click();
      await expect(toastWith(page, "Saved 1.0.3.")).toBeVisible(WAIT);
      expect(await versionsOf(w.ana, skillId)).toEqual(["1.0.0", "1.0.1", "1.0.2", "1.0.3"]);
      const saved = await fileOf(w.ana, skillId, 4, "SKILL.md");
      expect(saved.text).toContain("Ana: always copy the buyer.");
      expect(saved.text).not.toContain("Mia: never on Fridays.");
      const savedTone = (await fileOf(w.ana, skillId, 4, "references/tone.md")).text ?? "";
      expect(savedTone).toContain("Mia: sign with your own name.");
      expect(savedTone).not.toContain("Ana: sign as the team.");
    } finally {
      await context.close();
      await cell.stop();
      await mia.dispose();
      await w.ana.dispose();
    }
  });

  test("(g) Mia without edit never writes Ana's working copy", async ({ browser }, info) => {
    const w = await freshWorld();
    const { mia, miaId } = await miaOf();
    const cell = await cellFor(w);
    const { context, page } = await openAs(browser, MIA, info.project.name);
    try {
      const skillId = await seedSupplierEmails(w, cell);
      const before = await fileOf(w.ana, skillId, "working", "SKILL.md");
      const attempt = () =>
        mia.put(`/api/v1/skills/${skillId}/working/files/SKILL.md`, {
          data: { text: "# Mia's\n", baseSha: before.sha256 },
        });

      // Not shared with her: the skill does not exist for her.
      expect([403, 404]).toContain((await attempt()).status());
      // Shared to use: she reads it, she can't edit it.
      const shared = await w.ana.post(`/api/v1/skills/${skillId}/grants`, {
        data: { grants: [{ kind: "user", id: miaId, level: "use" }] },
      });
      expect(shared.ok(), `share with Mia to use: ${shared.status()}`).toBe(true);
      expect([403, 404]).toContain((await attempt()).status());
      const save = await mia.post(`/api/v1/skills/${skillId}/working/save`, {
        data: { bump: "patch", changelog: "Mia's" },
      });
      expect([403, 404]).toContain(save.status());

      // Her Files tab offers no editing.
      await page.goto(`${BASE_URL}/skills/${skillId}?tab=files&path=SKILL.md`);
      await expect(page.getByTestId("file-viewer")).toBeVisible(WAIT);
      await expect(page.getByTestId("file-mode-edit")).toHaveCount(0);
      await expect(page.getByTestId("skill-new-file")).toHaveCount(0);
      await expect(page.getByTestId("skill-changes-bar")).toHaveCount(0);

      // Ana's text and versions are untouched.
      expect((await fileOf(w.ana, skillId, "working", "SKILL.md")).sha256).toBe(before.sha256);
      expect(await versionsOf(w.ana, skillId)).toEqual(["1.0.0"]);
    } finally {
      await context.close();
      await cell.stop();
      await mia.dispose();
      await w.ana.dispose();
    }
  });
});
