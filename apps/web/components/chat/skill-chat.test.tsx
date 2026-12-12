import { type MessageInvokedSkill, SkillDraftCardView } from "@ocw/contracts";
import type { ReactElement, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { InvokedSkillChip } from "./invoked-skill-chip";
import {
  SkillDraftCard,
  type SkillDraftCardProps,
  skillCardPill,
  skillCardShownState,
  skillCardTitle,
} from "./skill-draft-card";
import { SkillDraftDiffDialog } from "./skill-draft-diff-dialog";

/**
 * 07.27-24 Task 2 (D-11, D-12, D-14, D-31; UI-SPEC § 7, § 11.3, U-17, U-18, U-22): the `skill_draft` card body, its
 * diff dialog and the invoked-skill chip, rendered to static markup in node. Buttons are recorded with their props by
 * test id so a test runs what pressing one runs; the shared `<Markdown>` and the lazy `MemoryDiff` are recorded too.
 * Plan 34 mounts the card in `AgentCardView` and wires the decisions; focus and real presses are the e2e's.
 */

type Recorded = Record<string, unknown>;

const h = vi.hoisted(() => ({
  controls: new Map<string, Record<string, unknown>>(),
  markdown: [] as Record<string, unknown>[],
  diffs: [] as Record<string, unknown>[],
}));

vi.mock("@/components/ui/button", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/button")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    Button: (props: Parameters<typeof actual.Button>[0]) => {
      const testId = (props as Recorded)["data-testid"];
      if (typeof testId === "string") h.controls.set(testId, props as Recorded);
      return createElement(actual.Button, props);
    },
  };
});
vi.mock("@/components/markdown/markdown", async () => {
  const { createElement } = await import("react");
  return {
    Markdown: (p: Recorded & { text: string }) => {
      h.markdown.push(p);
      return createElement("div", { "data-testid": "markdown-stub" }, p.text);
    },
  };
});
vi.mock("@/components/ui/dialog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/dialog")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    Dialog: (props: { open: boolean; children: ReactNode }) =>
      props.open ? createElement("div", { "data-dialog-open": "true" }, props.children) : null,
    DialogContent: ({ children, ...p }: Record<string, unknown> & { children: ReactNode }) =>
      createElement(
        "div",
        { role: "dialog", "data-testid": p["data-testid"], class: p.className as string },
        children,
      ),
    DialogTitle: ({ children }: { children: ReactNode }) => createElement("h2", null, children),
    DialogDescription: ({ children }: { children: ReactNode }) => createElement("p", null, children),
  };
});
vi.mock("next/dynamic", async () => {
  const { createElement } = await import("react");
  return {
    default: () =>
      function DynamicDiff(p: Recorded): ReactElement {
        h.diffs.push(p);
        return createElement("div", { "data-testid": "memory-diff-stub" });
      },
  };
});

beforeEach(() => {
  h.controls.clear();
  h.markdown.length = 0;
  h.diffs.length = 0;
});

const text = (markup: string) =>
  markup
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();

function control(key: string): Recorded {
  const props = h.controls.get(key);
  if (!props) throw new Error(`no control recorded as ${key}`);
  return props;
}

const NOW = new Date("2026-12-11T10:00:00.000Z").getTime();
const DAY = 86_400_000;
const id = (n: number) => `7a1e2b3c-4d5e-4f60-8a71-${n.toString(16).padStart(12, "0")}`;

function draft(over: Record<string, unknown> = {}): SkillDraftCardView {
  return SkillDraftCardView.parse({
    draftId: id(1),
    mode: "new",
    state: "pending",
    title: "Supplier emails",
    name: "supplier-emails",
    description: "How we write to suppliers: tone, structure and the follow-up rule.",
    body: "# Supplier emails\n\nWrite **short** emails.",
    files: [
      { path: "SKILL.md", bytes: 400 },
      { path: "references/tone.md", bytes: 300, text: "Be kind." },
      { path: "scripts/draft.py", bytes: 200, text: "print('hi')" },
      { path: "references/follow-up.md", bytes: 100, text: "After 3 days." },
    ],
    current: null,
    next: "1.0.0",
    changelog: null,
    changedFiles: null,
    findings: [],
    outsideContent: false,
    expiresAt: new Date(NOW + 14 * DAY).toISOString(),
    skillId: null,
    mayDecide: true,
    ...over,
  });
}

const UPDATE = {
  mode: "update",
  current: { seq: 3, version: "1.0.0" },
  next: "1.1.0",
  changelog: "Adds the follow-up rule.",
  changedFiles: 2,
  skillId: id(7),
};

function card(over: Partial<SkillDraftCardProps> = {}) {
  return renderToStaticMarkup(
    <SkillDraftCard
      view={draft()}
      agentName="Nova"
      askerName="Ana"
      isAsker
      busy={null}
      already={false}
      now={NOW}
      onSave={() => undefined}
      onEdit={() => undefined}
      onDiscard={() => undefined}
      onShowChanges={() => undefined}
      {...over}
    />,
  );
}

describe("the card shows new vs update mode, the version arrow, files, warnings, the outside-content strip, Save / Edit / Discard, saved, blocked by a secret and stale states", () => {
  it("new mode: data-mode, the frame's title and the S3 footer line", () => {
    const html = card();
    expect(html).toContain('data-testid="skill-card"');
    expect(html).toContain('data-mode="new"');
    expect(html).toContain('data-state="pending"');
    expect(skillCardTitle(draft())).toBe("New skill: Supplier emails");
    const t = text(html);
    expect(t).toContain("Name supplier-emails");
    expect(t).toContain("How we write to suppliers");
    expect(t).toContain("Saved only for you. You can share it later. Expires in 14 days.");
    expect(t).not.toContain("Version");
    expect(html).not.toContain("skill-card-diff");
  });

  it("a draft posted a moment ago still reads 14 days (days round to the nearest, like the card timer)", () => {
    const moment = draft({ expiresAt: new Date(NOW + 14 * DAY - 5_000).toISOString() });
    expect(text(card({ view: moment }))).toContain("Expires in 14 days.");
    const halfDay = draft({ expiresAt: new Date(NOW + 2 * DAY + 2 * 3_600_000).toISOString() });
    expect(text(card({ view: halfDay }))).toContain("Expires in 2 days.");
  });

  it("update mode: the version arrow, What changed, Changes from and Show changes", () => {
    const onShowChanges = vi.fn();
    const view = draft(UPDATE);
    const html = card({ view, onShowChanges });
    expect(html).toContain('data-mode="update"');
    expect(skillCardTitle(view)).toBe("Update to Supplier emails");
    const t = text(html);
    expect(t).toContain("Version 1.0.0 → 1.1.0");
    expect(t).toContain("What changed Adds the follow-up rule.");
    expect(t).toContain("Changes from 1.0.0");
    expect(t).toContain("2 files changed");
    expect(t).toContain("Show changes");
    expect(t).toContain(
      "Saves 1.1.0 of «Supplier emails». Your agents use it from the next turn. Expires in 14 days.",
    );
    (control("skill-card-diff") as { onClick: () => void }).onClick();
    expect(onShowChanges).toHaveBeenCalled();
  });

  it("shows the outside-content strip for a tainted draft", () => {
    const html = card({ view: draft({ outsideContent: true }) });
    expect(html).toContain('data-testid="skill-card-outside"');
    expect(text(html)).toContain(
      "Nova wrote this after reading outside content. Check every line before you save.",
    );
    expect(card()).not.toContain("skill-card-outside");
  });

  it("previews the body through the shared Markdown, or shows it as untrusted source", () => {
    const html = card();
    expect(html).toContain('data-testid="skill-card-mode"');
    expect(html).toContain('aria-label="Show the skill as"');
    expect(text(html)).toContain("Preview");
    expect(text(html)).toContain("Source");
    expect(h.markdown).toHaveLength(1);
    expect(h.markdown[0]).toMatchObject({
      variant: "document",
      text: "# Supplier emails\n\nWrite **short** emails.",
    });
    expect(text(html)).toContain("Show all");

    const source = card({ view: draft({ body: "hidden \u202E here" }), defaultMode: "source" });
    expect(h.markdown).toHaveLength(1);
    expect(source).not.toContain("\u202E");
    expect(source).toContain('data-testid="hidden-character"');
    expect(source).toContain("font-mono");
  });

  it("lists the files: the count, three paths and 'and 1 more'", () => {
    const html = card();
    expect(html).toContain('data-testid="skill-card-files"');
    const t = text(html);
    expect(t).toContain("4 files");
    expect(t).toContain("SKILL.md");
    expect(t).toContain("references/tone.md");
    expect(t).toContain("scripts/draft.py");
    expect(t).toContain("and 1 more");
    expect(t).not.toContain("references/follow-up.md");
  });

  it("reads '2 things to check:' with the finding sentences", () => {
    const html = card({
      view: draft({
        findings: [
          { code: "download_execute", severity: "warn", path: "scripts/draft.py", line: 14, count: 1 },
          { code: "html_comment", severity: "warn", path: "SKILL.md", line: 4, count: 1 },
        ],
      }),
    });
    expect(html).toContain('data-testid="skill-card-warnings"');
    const t = text(html);
    expect(t).toContain("2 things to check:");
    expect(t).toContain("scripts/draft.py, line 14: downloads and runs code.");
    expect(t).toContain("SKILL.md, line 4: an HTML comment hides text.");
    const one = card({
      view: draft({
        findings: [{ code: "network_call", severity: "warn", path: "SKILL.md", line: 2, count: 1 }],
      }),
    });
    expect(text(one)).toContain("1 thing to check:");
  });

  it("gives the asker Save, Edit and Discard, and anyone else only the asker's name", () => {
    const onSave = vi.fn();
    const onEdit = vi.fn();
    const onDiscard = vi.fn();
    const html = card({ onSave, onEdit, onDiscard });
    expect(text(html)).toContain("Save");
    expect(text(html)).toContain("Edit");
    expect(text(html)).toContain("Discard");
    (control("skill-card-save") as { onClick: () => void }).onClick();
    (control("skill-card-edit") as { onClick: () => void }).onClick();
    (control("skill-card-discard") as { onClick: () => void }).onClick();
    expect(onSave).toHaveBeenCalled();
    expect(onEdit).toHaveBeenCalled();
    expect(onDiscard).toHaveBeenCalled();
    // DOM order Save · Edit · Discard (the phone's stack).
    expect(html.indexOf("skill-card-save")).toBeLessThan(html.indexOf("skill-card-edit"));
    expect(html.indexOf("skill-card-edit")).toBeLessThan(html.indexOf("skill-card-discard"));

    h.controls.clear();
    const other = card({ isAsker: false });
    expect(other).not.toContain("skill-card-save");
    expect(other).not.toContain("skill-card-edit");
    expect(other).not.toContain("skill-card-discard");
    expect(text(other)).toContain("Only Ana can save this skill.");
  });

  it("holds every act and reads Saving… while saving", () => {
    const html = card({ busy: "save" });
    expect(text(html)).toContain("Saving…");
    expect(control("skill-card-save").disabled).toBe(true);
    expect(control("skill-card-edit").disabled).toBe(true);
    expect(control("skill-card-discard").disabled).toBe(true);
  });

  it("saved: the pill, who saved it and Open skill", () => {
    const decided = { by: "Ana", at: "2026-12-11T09:30:00.000Z", edited: false };
    const html = card({ view: draft({ state: "saved", decided, skillId: id(7) }) });
    expect(skillCardPill("saved")).toEqual({ status: "succeeded", label: "Saved" });
    expect(text(html)).toMatch(/Saved by you · Dec 11, \d{1,2}:30 (AM|PM)/);
    expect(html).toContain('data-testid="skill-card-open"');
    expect(html).toContain(`href="/skills/${id(7)}"`);
    expect(text(html)).toContain("Open skill");
    expect(html).not.toContain("skill-card-save");
    const edited = card({
      view: draft({ state: "saved", decided: { ...decided, edited: true }, skillId: id(7) }),
    });
    expect(text(edited)).toContain("Saved by you with changes ·");
  });

  it("blocked by a secret: the red strip, Save disabled and described by it, Edit enabled", () => {
    const html = card({
      view: draft({ state: "blocked", blocked: { code: "secret", path: "references/tone.md", line: 4 } }),
    });
    expect(html).toContain('data-testid="skill-card-secret"');
    expect(text(html)).toContain(
      "This draft has what looks like a secret in references/tone.md, line 4. Ask Nova to remove it, or use Edit.",
    );
    expect(html).toMatch(
      /data-testid="skill-card-secret"[^>]*role="alert"|role="alert"[^>]*data-testid="skill-card-secret"/,
    );
    const save = control("skill-card-save");
    expect(save.disabled).toBe(true);
    expect(save["aria-describedby"]).toEqual(expect.any(String));
    expect(html).toContain(`id="${String(save["aria-describedby"])}"`);
    expect(control("skill-card-edit").disabled).toBe(false);
    expect(skillCardPill(skillCardShownState(draft({ state: "blocked" }), NOW))).toEqual({
      status: "failed",
      label: "Needs a fix",
    });
  });

  it("blocked by a taken name or the cap: their sentences", () => {
    expect(text(card({ view: draft({ state: "blocked", blocked: { code: "name_taken" } }) }))).toContain(
      "You already have a skill named “supplier-emails”. Edit to rename it, or ask Nova to update that skill.",
    );
    expect(control("skill-card-save").disabled).toBe(true);
    expect(text(card({ view: draft({ state: "blocked", blocked: { code: "cap_reached" } }) }))).toContain(
      "You have 100 skills. Delete or archive one, then save.",
    );
    expect(control("skill-card-save").disabled).toBe(true);
  });

  it("stale: the changed line and no Save", () => {
    const html = card({ view: draft({ ...UPDATE, state: "stale" }) });
    expect(html).toContain('data-testid="skill-card-stale"');
    expect(text(html)).toContain(
      "«Supplier emails» changed since Nova drafted this. Edit to choose what to keep.",
    );
    expect(html).not.toContain("skill-card-save");
    expect(html).toContain("skill-card-edit");
    expect(skillCardPill("stale")).toEqual({ status: "pending", label: "Changed" });
  });

  it("expired and discarded: their lines, no buttons", () => {
    const expired = card({ view: draft({ expiresAt: new Date(NOW - 1).toISOString() }) });
    expect(expired).toContain('data-state="expired"');
    expect(text(expired)).toContain("Not saved in time. Ask Nova to draft it again.");
    expect(expired).not.toContain("skill-card-save");
    expect(skillCardShownState(draft({ expiresAt: new Date(NOW - 1).toISOString() }), NOW)).toBe("expired");
    expect(skillCardPill("expired")).toEqual({ status: "info", label: "Expired" });

    const discarded = card({ view: draft({ state: "discarded" }) });
    expect(text(discarded)).toContain("Discarded. Ask Nova again any time.");
    expect(discarded).not.toContain("skill-card-save");
    expect(skillCardPill("discarded")).toEqual({ status: "cancelled", label: "Discarded" });
    expect(skillCardPill("pending")).toEqual({ status: "pending", label: "Waiting for you" });
    expect(skillCardPill("pending", false)).toEqual({ status: "pending", label: "Waiting" });
  });

  it("shows 'Already decided' instead of the footer while `already` holds", () => {
    const html = card({ already: true });
    expect(text(html)).toContain("Already decided");
    expect(html).not.toContain("skill-card-save");
  });
});

describe("SkillDraftDiffDialog", () => {
  it("lists the changed files and shows the chosen file's diff labelled '1.0.0' / 'This draft', full screen below 768", () => {
    const html = renderToStaticMarkup(
      <SkillDraftDiffDialog
        open
        onOpenChange={() => undefined}
        currentVersion="1.0.0"
        files={[
          { path: "SKILL.md", before: "# A\n", after: "# B\n" },
          { path: "references/follow-up.md", before: null, after: "After 3 days." },
          { path: "logo.png", before: null, after: null, binary: true, bytesBefore: 1024, bytesAfter: 2048 },
        ]}
      />,
    );
    expect(html).toContain('data-testid="skill-card-diff-dialog"');
    expect(html).toMatch(/class="[^"]*sm:max-w-3xl[^"]*"/);
    expect(html).toMatch(/class="[^"]*max-md:h-dvh[^"]*"/);
    const t = text(html);
    expect(t).toContain("Changes from 1.0.0");
    expect(t).toContain("3 files changed");
    expect(t).toContain("SKILL.md");
    expect(t).toContain("references/follow-up.md");
    expect(t).toContain("logo.png");
    expect(h.diffs).toHaveLength(1);
    expect(h.diffs[0]).toMatchObject({
      before: { label: "1.0.0", doc: "# A\n" },
      after: { label: "This draft", doc: "# B\n" },
    });
  });

  it("reads 'Binary file · {size} → {size}' for a binary file", () => {
    const html = renderToStaticMarkup(
      <SkillDraftDiffDialog
        open
        onOpenChange={() => undefined}
        currentVersion="1.0.0"
        files={[
          { path: "logo.png", before: null, after: null, binary: true, bytesBefore: 1024, bytesAfter: 2048 },
        ]}
      />,
    );
    expect(text(html)).toContain("Binary file · 1 KB → 2 KB");
    expect(h.diffs).toHaveLength(0);
  });
});

describe("InvokedSkillChip shows Used «title» or Skill not used from server data", () => {
  const invoked = (over: Partial<MessageInvokedSkill> = {}): MessageInvokedSkill => ({
    skillId: id(7),
    name: "supplier-emails",
    title: "Supplier emails",
    version: "1.2.0",
    state: "used",
    readable: true,
    ...over,
  });

  it("used with an href: the title as a link, the version muted", () => {
    const html = renderToStaticMarkup(<InvokedSkillChip invoked={invoked()} href={`/skills/${id(7)}`} />);
    expect(html).toContain('data-testid="invoked-skill-chip"');
    expect(html).toContain('data-state="used"');
    // Inline markup joins without spaces: the link sits inside the guillemets.
    expect(html.replace(/<[^>]+>/g, "")).toBe("Used «Supplier emails» · 1.2.0");
    expect(html).toContain(`href="/skills/${id(7)}"`);
    expect(html).toContain('aria-label="Open skill Supplier emails"');
  });

  it("used without an href: plain text; a store skill the viewer can't read shows its name, never the stored hash (07.27-40)", () => {
    const hash = "ab".repeat(32);
    const html = renderToStaticMarkup(
      <InvokedSkillChip
        invoked={invoked({ readable: false, title: undefined, version: hash })}
        href={null}
      />,
    );
    expect(text(html)).toBe("Used «supplier-emails»");
    expect(html).not.toContain(hash);
    expect(html).not.toContain("<a");
  });

  it("the icon stays beside the words when they wrap on a phone: the chip never wraps its icon onto its own line (07.27-40)", () => {
    const html = renderToStaticMarkup(
      <InvokedSkillChip
        invoked={invoked({ state: "refused", name: "canary-personal", title: undefined, version: undefined })}
        href={null}
      />,
    );
    const chip = html.match(/<p[^>]*data-testid="invoked-skill-chip"[^>]*>/)?.[0] ?? "";
    expect(chip).not.toContain("flex-wrap");
    expect(chip).toContain("flex");
  });

  it("refused: amber, the name, nothing to open", () => {
    const html = renderToStaticMarkup(
      <InvokedSkillChip
        invoked={invoked({ state: "refused", name: "canary-personal", title: undefined, version: undefined })}
        href={null}
      />,
    );
    expect(html).toContain('data-state="refused"');
    expect(text(html)).toBe("Skill not used: not everyone here can read «canary-personal».");
    expect(html).toContain("text-amber-");
    expect(html).not.toContain("<a");
  });

  it("unknown: the typed name", () => {
    const html = renderToStaticMarkup(
      <InvokedSkillChip
        invoked={invoked({
          state: "unknown",
          skillId: null,
          name: "nope",
          title: undefined,
          version: undefined,
        })}
        href={null}
      />,
    );
    expect(html).toContain('data-state="unknown"');
    expect(text(html)).toBe("Skill not used: “/nope” isn't one of the skills here.");
  });
});
