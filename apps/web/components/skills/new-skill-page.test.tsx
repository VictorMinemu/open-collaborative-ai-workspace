import { CreateSkillRequest, type SkillFinding } from "@ocw/contracts";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ChangesBar, DiscardChangesDialog } from "./changes-bar";
import {
  checkUpload,
  NewFileDialog,
  UploadFileButton,
  uploadRefusal,
  validateNewPath,
} from "./new-file-dialog";
import {
  createRequestOf,
  initNewSkill,
  kebabName,
  NewSkillPage,
  type NewSkillPageProps,
  newSkillReducer,
} from "./new-skill-page";
import {
  blockedFindingLine,
  changelogError,
  SaveVersionDialog,
  type SaveVersionDialogProps,
} from "./save-version-dialog";

/**
 * 07.27-23 Task 1 (D-04, D-13, D-59; UI-SPEC § 2.4, § 2.5, § 3; U-7, U-8, U-10, U-36): the New skill form, the changes
 * bar, Save version and New file / Upload, rendered to static markup in node. Dialogs render in place, the Markdown
 * renderer is stubbed to show which variant it got, and `Button`, `Input` and `Textarea` are recorded with their props
 * by test id so a test runs what pressing or typing runs. State that changes after a render is tested through the
 * exported reducer and validators. Focus moves and the real press are the e2e's.
 */

type Recorded = Record<string, unknown>;

const h = vi.hoisted(() => ({
  /** Every recorded control by `data-testid`, in render order. */
  controls: new Map<string, Record<string, unknown>[]>(),
  dialogs: [] as Record<string, unknown>[],
}));

const record = (props: Recorded) => {
  const testId = props["data-testid"];
  if (typeof testId !== "string") return;
  h.controls.set(testId, [...(h.controls.get(testId) ?? []), props]);
};
const control = (testId: string, index = 0): Recorded => {
  const found = h.controls.get(testId)?.[index];
  if (!found) throw new Error(`no control ${testId}[${index}]`);
  return found;
};
/** Renders afresh: the controls recorded are this render's only. */
const render = (node: Parameters<typeof renderToStaticMarkup>[0]) => {
  h.controls.clear();
  return renderToStaticMarkup(node);
};
const press = (testId: string, index = 0) => (control(testId, index).onClick as () => void)();

vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));
vi.mock("@/components/markdown/markdown", async () => {
  const { createElement } = await import("react");
  return {
    Markdown: ({ text, variant }: { text: string; variant?: string }) =>
      createElement("div", { "data-markdown": variant ?? "chat" }, text),
  };
});
vi.mock("@/components/ui/button", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/button")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    Button: (props: Parameters<typeof actual.Button>[0]) => {
      record(props as Recorded);
      return createElement(actual.Button, props);
    },
  };
});
vi.mock("@/components/ui/input", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/input")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    Input: (props: Parameters<typeof actual.Input>[0]) => {
      record(props as Recorded);
      return createElement(actual.Input, props);
    },
  };
});
vi.mock("@/components/ui/textarea", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/textarea")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    Textarea: (props: Parameters<typeof actual.Textarea>[0]) => {
      record(props as Recorded);
      return createElement(actual.Textarea, props);
    },
  };
});
// Dialogs in place (their portals render nothing on a server).
vi.mock("@/components/ui/dialog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/dialog")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    Dialog: (props: Parameters<typeof actual.Dialog>[0]) =>
      props.open ? createElement(actual.Dialog, props) : null,
    DialogContent: ({ children, ...p }: Record<string, unknown> & { children: ReactNode }) => {
      h.dialogs.push(p);
      return createElement("div", { role: "dialog", "data-testid": p["data-testid"] }, children);
    },
  };
});

beforeEach(() => {
  h.controls.clear();
  h.dialogs = [];
});

const DRAFT_ID = "9e8d7c6b-5a49-4382-a170-6f5e4d3c2b1a";

const page = (over: Partial<NewSkillPageProps> = {}) =>
  render(
    <NewSkillPage
      canCreate
      pending={false}
      onCreate={vi.fn()}
      onCancel={vi.fn()}
      onImport={vi.fn()}
      {...over}
    />,
  );

/** A hand-typed form (no draft): title, description and instructions through the reducer. */
const typed = (title: string) =>
  [
    { type: "title", value: title },
    { type: "description", value: "How we write to suppliers: tone, structure and the follow-up rule." },
    { type: "body", value: "## Steps" },
  ].reduce((s, a) => newSkillReducer(s, a as Parameters<typeof newSkillReducer>[1]), initNewSkill());

const prefill = (over: Partial<NonNullable<NewSkillPageProps["prefill"]>> = {}) => ({
  draftId: DRAFT_ID,
  title: "Supplier emails",
  description: "How we write to suppliers: tone, structure and the follow-up rule.",
  body: "## Steps\n\n1. Greet them by name.",
  tainted: false,
  agentName: "Nova",
  chatTitle: "Q1 suppliers",
  ...over,
});

describe("NewSkillPage", () => {
  it("the name follows the title until edited, preview and More options", () => {
    expect(kebabName("Supplier e-mails ¡Ya!")).toBe("supplier-e-mails-ya");
    expect(kebabName("  --Hello   World--  ")).toBe("hello-world");
    expect(kebabName("Ñandú & Café")).toBe("nandu-cafe");
    expect(kebabName("x".repeat(80))).toHaveLength(64);

    let s = initNewSkill();
    s = newSkillReducer(s, { type: "title", value: "Supplier emails" });
    expect(s.name).toBe("supplier-emails");
    expect(s.dirty).toBe(true);
    s = newSkillReducer(s, { type: "title", value: "Supplier emails v2" });
    expect(s.name).toBe("supplier-emails-v2");
    s = newSkillReducer(s, { type: "name", value: "supplier-mails" });
    expect(s.nameEdited).toBe(true);
    s = newSkillReducer(s, { type: "title", value: "Something else" });
    expect(s.name).toBe("supplier-mails");
    expect(newSkillReducer(s, { type: "mode", mode: "preview" }).mode).toBe("preview");
    expect(newSkillReducer(s, { type: "more", open: true }).moreOpen).toBe(true);

    // A fresh form: every field, the mono name hint, no counter, Write first, More options closed, the S3 line.
    const html = page({ initialState: typed("Supplier emails") });
    expect(html).toContain('data-testid="skill-new"');
    expect(control("skill-new-title").maxLength).toBe(80);
    expect(control("skill-new-name").className).toContain("font-mono");
    expect(html).toContain("Used to call it: /supplier-emails. Lowercase letters, numbers and dashes.");
    expect(control("skill-new-description").maxLength).toBe(1024);
    expect(html).not.toContain("/1024");
    expect(html).toContain('data-testid="skill-new-body-mode"');
    expect(html).toMatch(/role="tab"[^>]*aria-selected="true"[^>]*>Write/);
    expect(html).toContain('data-testid="skill-new-more"');
    expect(html).toMatch(/data-testid="skill-new-more"[^>]*aria-expanded="false"/);
    expect(html).not.toContain("Allowed tools");
    expect(html).toContain(
      "Only you can use it until you share it. Your agents can use it as soon as you create it.",
    );
    expect(html).toContain("Have a folder already? Import a ZIP");

    // The counter starts at 900 characters.
    expect(page({ prefill: prefill({ description: "d".repeat(899) }) })).not.toContain("899/1024");
    expect(page({ prefill: prefill({ description: "d".repeat(900) }) })).toContain("900/1024");

    // Preview renders the body through the document Markdown; More options holds Allowed tools and License.
    const preview = page({ initialState: { ...typed("Supplier emails"), mode: "preview", moreOpen: true } });
    expect(preview).toContain('data-markdown="document"');
    expect(preview).toContain("## Steps");
    expect(preview).toContain("Allowed tools");
    expect(preview).toContain("License");
    expect(preview).toContain(
      "Only these tools can run when the skill is used. Leave empty to keep the chat&#x27;s tools.",
    );

    // Create sends one request that the contract parses.
    const onCreate = vi.fn();
    page({ initialState: typed("Supplier emails"), onCreate });
    press("skill-new-create");
    expect(onCreate).toHaveBeenCalledTimes(1);
    const sent = onCreate.mock.calls[0]?.[0];
    expect(CreateSkillRequest.parse(sent)).toEqual(sent);
    expect(sent).toMatchObject({ title: "Supplier emails", name: "supplier-emails" });
    expect(sent).not.toHaveProperty("draftId");

    // The pure request builder refuses an incomplete form.
    expect(createRequestOf(initNewSkill())).toBeNull();
    const filled = newSkillReducer(newSkillReducer(initNewSkill(), { type: "title", value: "Brand voice" }), {
      type: "description",
      value: "How we sound.",
    });
    expect(CreateSkillRequest.safeParse(createRequestOf(filled)).success).toBe(true);

    // A reserved name says so (and Create sends nothing).
    const reserved = vi.fn();
    const reservedHtml = page({ initialState: typed("About OCW"), onCreate: reserved });
    expect(reservedHtml).toContain("“about-ocw” is reserved for a built-in skill.");
    press("skill-new-create");
    expect(reserved).not.toHaveBeenCalled();
    // A name outside the pattern, and an empty title after a try.
    let bad = newSkillReducer(initNewSkill(), { type: "name", value: "Bad_Name" });
    bad = newSkillReducer(bad, { type: "submit" });
    const badHtml = page({ initialState: bad });
    expect(badHtml).toContain("Use lowercase letters, numbers and dashes.");
    expect(badHtml).toContain("Give the skill a title.");
    expect(badHtml).toContain("Describe what it does and when to use it.");
  });

  it("a draft prefill shows the outside-content warning", () => {
    const onCreate = vi.fn();
    const html = page({
      prefill: prefill({
        name: "supplier-emails",
        tainted: true,
        allowedTools: "ocw_web_fetch",
        license: "MIT",
      }),
      onCreate,
    });
    expect(html).toContain("From Nova&#x27;s draft in «Q1 suppliers».");
    expect(html).toContain(
      "Nova wrote this after reading outside content. Check every line before you save.",
    );
    expect(control("skill-new-name").readOnly).toBe(true);
    press("skill-new-create");
    expect(onCreate).toHaveBeenCalledTimes(1);
    expect(onCreate.mock.calls[0]?.[0]).toMatchObject({
      draftId: DRAFT_ID,
      name: "supplier-emails",
      allowedTools: "ocw_web_fetch",
      license: "MIT",
    });

    // An untainted draft has the strip and no outside-content line; the name stays editable when the draft has none.
    const clean = page({ prefill: prefill() });
    expect(clean).toContain("From Nova&#x27;s draft in «Q1 suppliers».");
    expect(clean).not.toContain("outside content");
    expect(control("skill-new-name").readOnly).toBeFalsy();

    // A draft whose chat or agent the view does not name never invents one.
    expect(page({ prefill: prefill({ chatTitle: null }) })).toContain("From Nova&#x27;s draft.");
    const unnamed = page({ prefill: prefill({ agentName: null, chatTitle: null, tainted: true }) });
    expect(unnamed).toContain("From your agent&#x27;s draft.");
    expect(unnamed).toContain(
      "Your agent wrote this after reading outside content. Check every line before you save.",
    );
  });

  it("refusals: findings in the instructions, a taken name, the cap and a creating state", () => {
    const secret: SkillFinding = { code: "secret", severity: "block", path: "SKILL.md", line: 12, count: 1 };
    const blocked = page({ prefill: prefill(), refusal: { code: "skill_blocked", findings: [secret] } });
    expect(blocked).toContain('data-testid="save-version-blocked"');
    expect(blocked).toContain("Instructions, line 12: a secret (never shown).");
    const taken = page({ prefill: prefill(), refusal: { code: "skill_name_taken" } });
    expect(taken).toContain("You already have a skill named “supplier-emails”.");
    const cap = page({ prefill: prefill(), refusal: { code: "skill_cap_reached" } });
    expect(cap).toContain("You have 100 skills. Delete or archive one to create another.");
    const failed = page({ prefill: prefill(), refusal: { code: "failed" } });
    expect(failed).toContain("Couldn&#x27;t create the skill. Try again.");
    const creating = page({ prefill: prefill(), pending: true });
    expect(creating).toContain("Creating…");
    expect(control("skill-new-create").disabled).toBe(true);
    const denied = page({ prefill: prefill(), canCreate: false });
    expect(denied).toContain(
      "Your organization doesn&#x27;t let you create skills. You can still install the ones shared with you.",
    );
    expect(control("skill-new-create").disabled).toBe(true);
  });
});

const saveDialog = (over: Partial<SaveVersionDialogProps> = {}) =>
  render(
    <SaveVersionDialog
      open
      title="Supplier emails"
      baseVersion="1.3.0"
      firstVersion={false}
      scope="personal"
      sharedInstalls={0}
      files={[
        { path: "SKILL.md", added: 4, removed: 2, status: "modified" },
        { path: "references/tone.md", added: 12, removed: 0, status: "added" },
      ]}
      pending={false}
      onConfirm={vi.fn()}
      onOpenFinding={vi.fn()}
      onClose={vi.fn()}
      {...over}
    />,
  );

describe("ChangesBar and Save version", () => {
  it("ChangesBar counts changes and opens Save version with Patch preselected and the S3 sentence", () => {
    const onSave = vi.fn();
    const onDiscard = vi.fn();
    const bar = render(
      <ChangesBar
        changed={2}
        baseVersion="1.3.0"
        onDiscard={onDiscard}
        onSave={onSave}
        onReviewConflicts={vi.fn()}
        onKeepMine={vi.fn()}
        onUseTheirs={vi.fn()}
      />,
    );
    expect(bar).toContain('data-testid="skill-changes-bar"');
    expect(bar).toContain('aria-label="Unsaved changes"');
    expect(bar.replace(/<!-- -->/g, "")).toMatch(/2 files changed.*· from 1\.3\.0/);
    expect(control("skill-discard-changes")).toBeDefined();
    expect(control("skill-save-version").disabled).toBeFalsy();
    press("skill-save-version");
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(
      render(
        <ChangesBar
          changed={1}
          baseVersion="1.3.0"
          onDiscard={vi.fn()}
          onSave={vi.fn()}
          onReviewConflicts={vi.fn()}
          onKeepMine={vi.fn()}
          onUseTheirs={vi.fn()}
        />,
      ),
    ).toContain("1 file changed");

    // The discard question: its words, Keep editing focused, only Discard discards.
    const onKeep = vi.fn();
    const discardHtml = render(
      <DiscardChangesDialog open baseVersion="1.3.0" changed={2} onKeep={onKeep} onDiscard={onDiscard} />,
    );
    expect(discardHtml).toContain("Discard your changes?");
    expect(discardHtml).toContain("Your working copy goes back to 1.3.0. 2 changed files are lost.");
    expect(h.dialogs.at(-1)?.initialFocus).toBeTruthy();
    press("skill-discard-keep");
    expect(onKeep).toHaveBeenCalledTimes(1);
    expect(onDiscard).not.toHaveBeenCalled();
    press("skill-discard-confirm");
    expect(onDiscard).toHaveBeenCalledTimes(1);

    // Save version: Patch selected with the next version, What changed, the file list and the personal S3 sentence.
    const onConfirm = vi.fn();
    const html = saveDialog({ onConfirm });
    expect(html).toContain('data-testid="save-version-dialog"');
    expect(html).toContain("Save a new version");
    expect(html).toContain('data-testid="save-version-bump"');
    expect(html).toMatch(/role="tab"[^>]*aria-selected="true"[^>]*>Patch/);
    expect(html).toContain(">1.3.1<");
    expect(control("save-version-changelog").maxLength).toBe(200);
    expect(html).toContain("SKILL.md");
    expect(html).toContain("(+4 −2)");
    expect(html).toContain("references/tone.md");
    expect(html).toContain("(new)");
    // Counts not read yet (or a file read in pages): the path alone, never a made-up "(+0 −0)".
    const unknown = saveDialog({
      files: [{ path: "SKILL.md", added: null, removed: null, status: "modified" }],
    });
    expect(unknown).toContain("SKILL.md");
    expect(unknown).not.toContain("(+");
    const html2 = saveDialog({ onConfirm });
    expect(html2).toContain("It becomes the version your agents use from the next turn.");
    expect(h.dialogs.at(-1)?.initialFocus).toBeTruthy();
    // An empty changelog sends nothing after the first version.
    press("save-version-confirm");
    expect(onConfirm).not.toHaveBeenCalled();
    expect(changelogError("ab", false)).toBe("Say in a few words what changed.");
    expect(changelogError("  ab  ", false)).toBe("Say in a few words what changed.");
    expect(changelogError("Shorter follow-up rule", false)).toBeNull();
    expect(changelogError("", true)).toBeNull();
    // The first version needs no changelog: Save sends at once.
    const first = vi.fn();
    saveDialog({ firstVersion: true, onConfirm: first });
    press("save-version-confirm");
    expect(first).toHaveBeenCalledWith({ bump: "patch", changelog: "" });
    // A written changelog goes with the bump.
    const written = vi.fn();
    saveDialog({ onConfirm: written, initialChangelog: "  Shorter follow-up rule " });
    press("save-version-confirm");
    expect(written).toHaveBeenCalledWith({ bump: "patch", changelog: "Shorter follow-up rule" });

    // Shared with others, and a team skill.
    expect(saveDialog({ sharedInstalls: 3 })).toContain(
      "It becomes the version your agents use from the next turn, and the version for the 3 people you shared it with.",
    );
    expect(saveDialog({ sharedInstalls: 1 })).toContain(
      "and the version for the 1 person you shared it with.",
    );
    expect(saveDialog({ scope: "unit", candidateNote: { stable: "1.3.0" } })).toContain(
      "It becomes a candidate. People trying new versions get it; everyone else stays on 1.3.0 until it&#x27;s promoted.",
    );
    const saving = saveDialog({ pending: true });
    expect(saving).toContain("Saving…");
    expect(control("save-version-confirm").disabled).toBe(true);
  });

  it("a blocked save lists findings with file:line links and no values", () => {
    const FIXTURE_SECRET = "AKIAIOSFODNN7EXAMPLE";
    const findings: SkillFinding[] = [
      { code: "secret", severity: "block", path: "scripts/send.sh", line: 12, count: 1 },
      { code: "executable", severity: "block", path: "scripts/tool", count: 1 },
      { code: "allowed_tools_unknown", severity: "block", path: "SKILL.md", line: 3, count: 1 },
      { code: "path_escape", severity: "block", path: "unsafe/outside.md", count: 1 },
      { code: "symlink", severity: "block", path: "assets/link", count: 1 },
      { code: "special_file", severity: "block", path: "assets/fifo", count: 1 },
      { code: "ascii_smuggling", severity: "block", path: "references/tone.md", line: 4, count: 2 },
    ];
    const onOpenFinding = vi.fn();
    const html = saveDialog({ blocked: findings, onOpenFinding });
    expect(html).toMatch(
      /role="alert"[^>]*data-testid="save-version-blocked"|data-testid="save-version-blocked"[^>]*role="alert"/,
    );
    expect(html).toContain("This version can&#x27;t be saved:");
    expect(html).toContain("A secret on line 12 of scripts/send.sh.");
    expect(html).toContain("scripts/tool is a program. Programs can&#x27;t be part of a skill.");
    expect(html).toContain("allowed-tools names a tool Tandem doesn&#x27;t offer.");
    expect(html).toContain("and 2 more");
    expect(html).not.toContain("assets/fifo");
    expect(h.controls.get("save-version-finding")).toHaveLength(5);
    press("save-version-finding", 0);
    expect(onOpenFinding).toHaveBeenLastCalledWith("scripts/send.sh", 12);
    press("save-version-finding", 1);
    expect(onOpenFinding).toHaveBeenLastCalledWith("scripts/tool", null);
    // Each line is its own 44 px target below 1024; no hit area spills over the line before it.
    for (const props of h.controls.get("save-version-finding") ?? []) {
      expect(String(props.className)).toContain("max-lg:min-h-11");
      expect(String(props.className)).not.toContain("after:");
    }
    expect(html).not.toContain(FIXTURE_SECRET);
    expect(JSON.stringify(findings)).not.toContain(FIXTURE_SECRET);
    // The line words.
    expect(blockedFindingLine(findings[0] as SkillFinding)).toBe("A secret on line 12 of scripts/send.sh.");
    expect(blockedFindingLine({ ...(findings[0] as SkillFinding), line: undefined })).toBe(
      "A secret in scripts/send.sh.",
    );
    expect(blockedFindingLine(findings[3] as SkillFinding)).toBe(
      "unsafe/outside.md points outside the skill.",
    );
    expect(blockedFindingLine(findings[0] as SkillFinding, { skillMdLabel: "Instructions" })).toBe(
      "A secret on line 12 of scripts/send.sh.",
    );

    // Caps.
    expect(saveDialog({ capRefusal: "skill_version_cap" })).toContain(
      "This skill has 200 versions. Archive it and start a new one.",
    );
    expect(saveDialog({ capRefusal: "too_big" })).toContain("This skill is over 5 MB. Remove some files.");
    expect(saveDialog({ error: "Couldn't save the version. Try again." })).toContain(
      "Couldn&#x27;t save the version. Try again.",
    );
  });

  it("base moved shows per-file Keep mine / Use theirs", () => {
    const onKeepMine = vi.fn();
    const onUseTheirs = vi.fn();
    const onReviewConflicts = vi.fn();
    const html = render(
      <ChangesBar
        changed={3}
        baseVersion="1.3.0"
        conflicts={{ savedVersion: "1.4.0", paths: ["SKILL.md", "references/tone.md"] }}
        onDiscard={vi.fn()}
        onSave={vi.fn()}
        onReviewConflicts={onReviewConflicts}
        onKeepMine={onKeepMine}
        onUseTheirs={onUseTheirs}
      />,
    );
    expect(html).toContain("1.4.0 was saved while you were editing. 2 of your files changed there too.");
    expect(html).toContain('data-testid="skill-conflicts"');
    expect(html).toContain("Review conflicts");
    press("skill-review-conflicts");
    expect(onReviewConflicts).toHaveBeenCalledTimes(1);
    press("skill-conflict-keep-mine", 1);
    expect(onKeepMine).toHaveBeenCalledWith("references/tone.md");
    press("skill-conflict-use-theirs", 0);
    expect(onUseTheirs).toHaveBeenCalledWith("SKILL.md");
    expect(control("skill-save-version").disabled).toBe(true);
    expect(html).toMatch(/amber/);
    // Resolved: Save version is enabled again.
    render(
      <ChangesBar
        changed={3}
        baseVersion="1.4.0"
        conflicts={{ savedVersion: "1.4.0", paths: [] }}
        onDiscard={vi.fn()}
        onSave={vi.fn()}
        onReviewConflicts={vi.fn()}
        onKeepMine={vi.fn()}
        onUseTheirs={vi.fn()}
      />,
    );
    expect(control("skill-save-version").disabled).toBeFalsy();
  });
});

describe("New file and Upload", () => {
  it("validates new paths and uploads with the closed sentences", async () => {
    const existing = ["SKILL.md", "references/tone.md"];
    expect(validateNewPath("../secrets.md", existing, 2)).toBe("Use a relative path without “..”.");
    expect(validateNewPath("/etc/passwd", existing, 2)).toBe("Use a relative path without “..”.");
    expect(validateNewPath("a/../b.md", existing, 2)).toBe("Use a relative path without “..”.");
    expect(validateNewPath("a/b/c/d/e/f.md", existing, 2)).toBe("Up to 4 folders deep.");
    expect(validateNewPath("a/b/c/d/e.md", existing, 2)).toBeNull();
    expect(validateNewPath("references/tone.md", existing, 2)).toBe("A file with this path already exists.");
    expect(validateNewPath("References/Tone.md", existing, 2)).toBe("A file with this path already exists.");
    expect(validateNewPath("references/pricing.md", existing, 100)).toBe("This skill already has 100 files.");
    expect(validateNewPath("references/pricing.md", existing, 2)).toBeNull();
    expect(validateNewPath("./references/pricing.md", existing, 2)).toBeNull();
    expect(validateNewPath("my notes.md", existing, 2)).toBe(
      "Names can use letters, numbers, dots, dashes and underscores.",
    );

    const ELF = new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]);
    const MB = 1024 * 1024;
    expect(uploadRefusal({ name: "tool", size: 900, head: ELF }, 0)).toBe(
      "Programs can't be added to a skill.",
    );
    expect(uploadRefusal({ name: "logo.png", size: 2 * MB, head: new Uint8Array([0x89, 0x50]) }, 0)).toBe(
      "This file is 2 MB. Files can be up to 1 MB.",
    );
    expect(uploadRefusal({ name: "notes.md", size: 300 * 1024, head: new Uint8Array([0x23]) }, 0)).toBe(
      "This file is 300 KB. Files can be up to 256 KB.",
    );
    expect(
      uploadRefusal({ name: "logo.png", size: 600 * 1024, head: new Uint8Array([0x89]) }, 4.8 * MB),
    ).toBe("This skill would be over 5 MB.");
    expect(
      uploadRefusal({ name: "logo.png", size: 600 * 1024, head: new Uint8Array([0x89]) }, 1 * MB),
    ).toBeNull();
    // The first bytes of a real file decide.
    expect(await checkUpload(new File([ELF], "run.bin"), 0)).toBe("Programs can't be added to a skill.");
    expect(await checkUpload(new File(["# Pricing"], "pricing.md"), 0)).toBeNull();

    // The New file dialog and its trigger.
    const onOpenChange = vi.fn();
    const onCreate = vi.fn();
    const closed = render(
      <NewFileDialog
        open={false}
        existingPaths={existing}
        fileCount={2}
        onCreate={onCreate}
        onOpenChange={onOpenChange}
      />,
    );
    expect(closed).toContain('data-testid="skill-new-file"');
    expect(closed).toContain("New file");
    press("skill-new-file");
    expect(onOpenChange).toHaveBeenCalledWith(true);
    const open = render(
      <NewFileDialog
        open
        existingPaths={existing}
        fileCount={2}
        initialPath="references/pricing.md"
        onCreate={onCreate}
        onOpenChange={onOpenChange}
      />,
    );
    expect(open).toContain('data-testid="skill-new-file-dialog"');
    expect(open).toContain("Up to 4 folders deep. Text files only; upload images and other assets.");
    expect(control("skill-new-file-path").className).toContain("font-mono");
    expect(control("skill-new-file-path").placeholder).toBe("references/pricing.md");
    press("skill-new-file-create");
    expect(onCreate).toHaveBeenCalledWith("references/pricing.md");
    // A taken path is refused before onCreate.
    const refused = vi.fn();
    render(
      <NewFileDialog
        open
        existingPaths={existing}
        fileCount={2}
        initialPath="references/tone.md"
        onCreate={refused}
        onOpenChange={vi.fn()}
      />,
    );
    press("skill-new-file-create");
    expect(refused).not.toHaveBeenCalled();

    const upload = render(<UploadFileButton folder="references" totalBytes={0} onUpload={vi.fn()} />);
    expect(upload).toContain('data-testid="skill-upload-file"');
    expect(upload).toContain("Upload file");
    expect(upload).toContain('type="file"');
  });
});
