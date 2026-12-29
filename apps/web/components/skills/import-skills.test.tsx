import { SKILL_IMPORT_REFUSAL_CODES, type SkillImportItemView, SkillImportView } from "@ocw/contracts";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { refusalText } from "@/lib/skills-model";
import {
  gitUrlError,
  IMPORT_SKILLS_COPY,
  ImportSkillsPage,
  importRefusalSentence,
} from "./import-skills-page";
import { blockedReason, ImportSkillsPreview, importRowStatus } from "./import-skills-preview";
import { ImportSkillsResult } from "./import-skills-result";

/**
 * 07.27-21 Task 2 (D-29, D-30, D-43, D-60, CD-7, U-9, U-31; UI-SPEC § 8.1–§ 8.5): the skills Import page, rendered to
 * static markup from props (plan 33 drives the import). Every § 8.3 refusal, every preview row kind and the result are
 * asserted in the UI-SPEC words; others' text (names, descriptions) renders escaped.
 */

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: unknown } & Record<string, unknown>) => (
    <a href={href} {...(rest as object)}>
      {children as never}
    </a>
  ),
}));

const id = (n: number) => `7a1e2b3c-4d5e-4f60-8a71-${n.toString(16).padStart(12, "0")}`;
const noop = () => {};
const decoded = (html: string) =>
  html.replaceAll("&#x27;", "'").replaceAll("&quot;", '"').replaceAll("&lt;", "<").replaceAll("&gt;", ">");
const count = (html: string, needle: string) => html.split(needle).length - 1;

type PageProps = Parameters<typeof ImportSkillsPage>[0];

function page(over: Partial<PageProps> = {}) {
  return renderToStaticMarkup(
    <ImportSkillsPage
      source="zip"
      onSourceChange={noop}
      allowedHosts={["github.com", "gitlab.com"]}
      today={{ count: 2, limit: 5 }}
      maxBytes={20 * 1024 * 1024}
      phase="choose"
      url=""
      onUrlChange={noop}
      gitRef=""
      onRefChange={noop}
      onFile={noop}
      onRead={noop}
      onCancel={noop}
      onRetry={noop}
      {...over}
    />,
  );
}

describe("ImportSkillsPage: sources (§ 8.1)", () => {
  it("ZIP and Git URL sources with the allowed sites line", () => {
    const zip = decoded(page());
    expect(zip).toContain('data-testid="import-skills-page"');
    expect(zip).toContain("Import skills");
    expect(zip).toContain(
      "Bring skills from a ZIP or a public Git repository. They become your personal skills, marked as outside content until you review them.",
    );
    expect(zip).toContain('data-testid="import-skills-source"');
    expect(zip).toContain("ZIP file");
    expect(zip).toContain("Git URL");
    expect(zip).toContain('href="/skills"');
    expect(zip).toContain('data-testid="import-dropzone"');
    expect(zip).toMatch(
      /accept=".zip"[^>]*data-testid="import-file"|data-testid="import-file"[^>]*accept=".zip"/,
    );
    expect(zip).toContain("ZIP · up to 20 MB · up to 50 skills");
    expect(zip).toContain("We look for SKILL.md at the root, in <name>/ or in skills/<name>/.");
    expect(zip).toContain("Today: 2 of 5 imports");
    expect(zip).not.toContain('data-testid="import-skills-url"');

    const git = decoded(page({ source: "git" }));
    expect(git).not.toContain('data-testid="import-dropzone"');
    expect(git).toContain("Repository");
    expect(git).toMatch(
      /<input[^>]*type="url"[^>]*data-testid="import-skills-url"|data-testid="import-skills-url"[^>]*type="url"/,
    );
    expect(git).toMatch(
      /data-testid="import-skills-url"[^>]*font-mono|font-mono[^>]*data-testid="import-skills-url"/,
    );
    expect(git).toContain("Branch or tag (optional)");
    expect(git).toContain('data-testid="import-skills-ref"');
    expect(git).toContain('maxLength="100"');
    expect(git).toContain("Allowed sites: github.com, gitlab.com. Your admin sets this list.");
    expect(git).toContain('data-testid="import-skills-read"');
    expect(git).toContain("Read repository");
    expect(git).toContain("We look for SKILL.md at the root, in <name>/ or in skills/<name>/.");
    expect(git).toContain("Today: 2 of 5 imports");
    // Read stays off without an address.
    expect(git).toMatch(
      /data-testid="import-skills-read"[^>]*disabled=""|disabled=""[^>]*data-testid="import-skills-read"/,
    );
  });

  it("client checks", () => {
    expect(gitUrlError("http://x", ["github.com"])).toBe("Enter an https address.");
    expect(gitUrlError("not a url", ["github.com"])).toBe("Enter an https address.");
    expect(gitUrlError("https://user:pw@github.com/a/b", ["github.com"])).toBe("Enter an https address.");
    expect(gitUrlError("https://evil.example/a/b", ["github.com"])).toBe(
      "evil.example isn't an allowed Git site. Allowed: github.com.",
    );
    expect(gitUrlError("https://GitHub.com/acme/skills", ["github.com"])).toBeNull();
    expect(gitUrlError("", ["github.com"])).toBeNull();
    // Still typing the scheme: no error yet.
    expect(gitUrlError("http", ["github.com"])).toBeNull();
    expect(gitUrlError("https:/", ["github.com"])).toBeNull();

    const bad = decoded(page({ source: "git", url: "http://x" }));
    expect(bad).toContain("Enter an https address.");
    expect(bad).toContain('aria-invalid="true"');
    expect(bad).toMatch(
      /data-testid="import-skills-read"[^>]*disabled=""|disabled=""[^>]*data-testid="import-skills-read"/,
    );
    const host = decoded(
      page({ source: "git", url: "https://evil.example/a/b", allowedHosts: ["github.com"] }),
    );
    expect(host).toContain("evil.example isn't an allowed Git site. Allowed: github.com.");
    const ok = page({ source: "git", url: "https://github.com/acme/skills" });
    expect(ok).not.toMatch(/data-testid="import-skills-read"[^>]*disabled=""/);
  });

  it("uploading and reading show the 07.26 progress block", () => {
    const up = page({ phase: "uploading", fileName: "skills.zip", progress: 0.5 });
    expect(up).toContain("Uploading skills.zip");
    expect(up).toContain('role="progressbar"');
    expect(up).toContain('aria-valuenow="50"');
    expect(up).toContain("Cancel");
    expect(up).not.toContain('data-testid="import-dropzone"');
    const reading = decoded(page({ phase: "reading", fileName: "skills.zip" }));
    expect(reading).toContain("Reading skills.zip…");
    expect(reading).toContain("This can take a minute. You can leave this page; it keeps going.");
    const git = decoded(page({ phase: "reading", source: "git", readingLabel: "github.com/acme/skills" }));
    expect(git).toContain("Reading github.com/acme/skills…");
  });
});

describe("ImportSkillsPage: refusals (§ 8.3, CD-7)", () => {
  const SENTENCES: Record<string, string> = {
    no_skills:
      "We couldn't find a SKILL.md. Skills need a SKILL.md at the root, in <name>/ or in skills/<name>/.",
    too_large: "This file is 80 MB. Imports can be up to 20 MB.",
    zip_bomb: "This ZIP unpacks to more data than we can read safely.",
    encrypted: "This ZIP is protected with a password. Upload it without a password.",
    unsafe_archive:
      "This ZIP has files we can't read safely (links, paths outside the folder or a broken directory).",
    too_many_skills: "This has more than 50 skills. Import a smaller folder.",
    host_not_allowed: "evil.example isn't an allowed Git site. Allowed: github.com, gitlab.com.",
    repo_unavailable: "We couldn't download this repository. Check the address and that it's public.",
    daily_limit: "You've imported 5 times today. Try again tomorrow.",
    one_at_a_time: "Another import is still being read. Wait for it to finish, then try again.",
    timeout: "Reading this took too long. Try a smaller folder.",
    failed: "Couldn't read this import. Try again.",
    offline: "You're offline. Try again when you're back online.",
  };

  it("each § 8.3 code shows its sentence in role=alert with data-code", () => {
    for (const [code, sentence] of Object.entries(SENTENCES)) {
      const ctx = { size: 80 * 1024 * 1024, host: "evil.example", hosts: ["github.com", "gitlab.com"] };
      expect(importRefusalSentence(code as never, ctx), code).toBe(sentence);
      const source = code === "host_not_allowed" || code === "repo_unavailable" ? "git" : "zip";
      const html = decoded(
        page({
          source,
          phase: "refused",
          refusal: { code: code as never, size: ctx.size, host: ctx.host },
        }),
      );
      expect(html, code).toMatch(
        new RegExp(`role="alert"[^>]*data-testid="import-skills-refused"[^>]*data-code="${code}"`),
      );
      expect(html, code).toContain(sentence);
      expect(html, code).toContain(source === "zip" ? "Choose another file" : "Try another address");
    }
    expect(
      count(page({ phase: "refused", refusal: { code: "failed" } }), 'data-testid="import-skills-refused"'),
    ).toBe(1);
  });

  it("codes without a § 8.3 row read plan 09's words; none is left without a sentence", () => {
    const ctx = { hosts: ["github.com"] };
    for (const code of [
      "forge_unsupported",
      "stale_preview",
      "name_conflict",
      "skill_blocked_in_import",
    ] as const) {
      expect(importRefusalSentence(code, ctx)).toBe(refusalText(code, { hosts: "github.com" }));
    }
    for (const code of SKILL_IMPORT_REFUSAL_CODES) {
      expect(importRefusalSentence(code, ctx)).not.toMatch(/\{|Couldn't do that/);
    }
    // Missing values never leave a placeholder.
    expect(importRefusalSentence("too_large", { hosts: [] })).toBe(
      "This file is too large. Imports can be up to 20 MB.",
    );
  });
});

// ---------------------------------------------------------------- preview and result

function item(name: string, over: Partial<SkillImportItemView> = {}): SkillImportItemView {
  return {
    name,
    folder: `skills/${name}`,
    title: name,
    description: `What ${name} does.`,
    fileCount: 1,
    scriptCount: 0,
    bytes: 1200,
    findings: [],
    status: "ok",
    conflictSkillId: null,
    appliedSkillId: null,
    ...over,
  };
}

function view(skills: SkillImportItemView[], over: Partial<SkillImportView> = {}): SkillImportView {
  return SkillImportView.parse({
    id: id(1),
    source: "git",
    status: "ready",
    origin: { host: "github.com", path: "acme/skills", ref: "main", commit: "a1b2c3d" },
    updateSkillId: null,
    previewHash: "a".repeat(64),
    skills,
    createdAt: "2026-12-12T10:00:00.000Z",
    expiresAt: "2026-12-13T10:00:00.000Z",
    ...over,
  });
}

const FOUR = [
  item("pdf-forms", { fileCount: 4, scriptCount: 1, description: 'Fill <b onclick="x">PDF</b> forms.' }),
  item("brand-voice", {
    status: "warnings",
    findings: [
      { code: "download_execute", severity: "warn", path: "scripts/x.sh", line: 3, count: 1 },
      { code: "instruction_override", severity: "warn", path: "SKILL.md", line: 9, count: 1 },
    ],
  }),
  item("deploy-helper", {
    status: "blocked",
    blockedBy: {
      kind: "finding",
      finding: { code: "executable", severity: "block", path: "bin/tool", count: 1 },
    },
  }),
  item("report-writer", { status: "conflict", conflictSkillId: id(7) }),
];

function preview(over: Partial<Parameters<typeof ImportSkillsPreview>[0]> = {}) {
  return decoded(
    renderToStaticMarkup(
      <ImportSkillsPreview
        view={view(FOUR)}
        selected={new Set(["pdf-forms", "brand-voice"])}
        onToggle={noop}
        onApply={noop}
        onDiscard={noop}
        room={3}
        {...over}
      />,
    ),
  );
}

/** One preview row's markup: from its `data-name` to the next row (or the footer). */
const rowOf = (html: string, name: string) => {
  const start = html.indexOf(`data-name="${name}"`);
  const next = html.indexOf('data-testid="import-skill-row"', start);
  return html.slice(start, next === -1 ? html.indexOf("import-skills-selection", start) : next);
};

describe("ImportSkillsPreview (§ 8.4)", () => {
  it("statuses and blocked reasons come from the view's fields", () => {
    expect(FOUR.map(importRowStatus)).toEqual(["ok", "warnings", "blocked", "conflict"]);
    expect(importRowStatus(item("x", { blockedBy: { kind: "limits" } }))).toBe("blocked");
    expect(blockedReason(FOUR[2] as SkillImportItemView)).toBe("Can't import: a program (bin/tool).");
    const reason = (blockedBy: SkillImportItemView["blockedBy"]) =>
      blockedReason(item("x", { status: "blocked", blockedBy }));
    expect(
      reason({
        kind: "finding",
        finding: { code: "secret", severity: "block", path: "a.md", line: 4, count: 1 },
      }),
    ).toBe("Can't import: a secret on line 4 of a.md.");
    expect(reason({ kind: "frontmatter", reason: "missing_name" })).toBe(
      "Can't import: SKILL.md has no name or description.",
    );
    expect(reason({ kind: "frontmatter", reason: "missing_description" })).toBe(
      "Can't import: SKILL.md has no name or description.",
    );
    expect(
      reason({
        kind: "finding",
        finding: { code: "allowed_tools_unknown", severity: "block", path: "SKILL.md", line: 2, count: 1 },
      }),
    ).toBe("Can't import: allowed-tools names a tool Tandem doesn't offer.");
    expect(reason({ kind: "limits" })).toBe("Can't import: over 100 files or 5 MB.");
    expect(
      reason({ kind: "finding", finding: { code: "symlink", severity: "block", path: "ref/l", count: 1 } }),
    ).toBe("Can't import: ref/l is a link. Links can't be part of a skill.");
  });

  it("the preview lists ok, warnings (expanded), blocked and conflict rows with a selection", () => {
    const html = preview();
    expect(html).toContain('data-testid="import-skills-preview"');
    expect(html).toContain("Found 4 skills");
    expect(html).toContain("From github.com/acme/skills · main · a1b2c3d");
    expect(count(html, 'data-testid="import-skill-row"')).toBe(4);
    for (const [name, status] of [
      ["pdf-forms", "ok"],
      ["brand-voice", "warnings"],
      ["deploy-helper", "blocked"],
      ["report-writer", "conflict"],
    ]) {
      expect(html).toContain(`data-name="${name}" data-status="${status}"`);
    }

    const ok = rowOf(html, "pdf-forms");
    expect(ok).toMatch(/type="checkbox"[^>]*checked=""/);
    expect(ok).toContain('aria-label="Import pdf-forms"');
    expect(ok).toContain("4 files · 1 script");
    expect(ok).toMatch(/font-mono[^>]*>pdf-forms</);

    const warn = rowOf(html, "brand-voice");
    expect(warn).toMatch(/type="checkbox"[^>]*checked=""/);
    expect(warn).toContain("2 warnings");
    expect(warn).toContain('aria-expanded="true"');
    expect(warn).toContain("scripts/x.sh, line 3: downloads and runs code.");
    expect(warn).toContain("SKILL.md, line 9: asks the agent to ignore its instructions.");
    expect(warn).toContain("1 file");

    const blocked = rowOf(html, "deploy-helper");
    expect(blocked).not.toMatch(/checked=""/);
    expect(blocked).toMatch(/disabled=""/);
    expect(blocked).toContain("Can't import: a program (bin/tool).");
    const described = blocked.match(/aria-describedby="([^"]+)"/)?.[1];
    expect(described).toBeTruthy();
    expect(blocked).toContain(`id="${described}"`);

    const conflict = rowOf(html, "report-writer");
    expect(conflict).not.toMatch(/checked=""/);
    expect(conflict).toMatch(/disabled=""/);
    expect(conflict).toContain("You already have “report-writer”. Rename yours first.");

    expect(html).toContain("They're saved as your personal skills, marked as outside content.");
    expect(html).toMatch(/role="status"[^>]*data-testid="import-skills-selection"[^>]*>2 of 4 selected/);
    expect(html).toContain('data-testid="import-skills-discard"');
    expect(html).toContain('data-testid="import-skills-apply"');
    expect(html).toContain("Import 2 skills");
    expect(html).toContain("You can have 100 skills. You have room for 3 more.");
    expect(html).not.toContain("Pick at least one skill.");
  });

  it("nothing selected, too little room and update mode", () => {
    const none = preview({ selected: new Set() });
    expect(none).toMatch(
      /data-testid="import-skills-apply"[^>]*disabled=""|disabled=""[^>]*data-testid="import-skills-apply"/,
    );
    expect(none).toContain("Pick at least one skill.");
    expect(none).toContain("Import 0 skills");
    expect(preview({ selected: new Set(["pdf-forms"]) })).toContain("Import 1 skill<");

    const tight = preview({ room: 1 });
    expect(tight).toMatch(
      /data-testid="import-skills-apply"[^>]*disabled=""|disabled=""[^>]*data-testid="import-skills-apply"/,
    );
    expect(tight).toContain("You can have 100 skills. You have room for 1 more.");

    const update = preview({
      view: view([item("report-writer", { status: "conflict", conflictSkillId: id(7) })], {
        updateSkillId: id(7),
      }),
      selected: new Set(["report-writer"]),
      updateTarget: { id: id(7), name: "report-writer" },
    });
    const target = rowOf(update, "report-writer");
    expect(target).toContain("Saves a new version of your “report-writer”.");
    expect(target).not.toMatch(/disabled=""/);
    expect(target).toMatch(/checked=""/);

    const zip = preview({ view: view(FOUR, { source: "zip", origin: { filename: "skills.zip" } }) });
    expect(zip).toContain("From skills.zip");
  });

  it("names and descriptions render as text", () => {
    const html = renderToStaticMarkup(
      <ImportSkillsPreview
        view={view(FOUR)}
        selected={new Set()}
        onToggle={noop}
        onApply={noop}
        onDiscard={noop}
        room={null}
      />,
    );
    expect(html).not.toContain("<b onclick");
    expect(html).toContain("&lt;b onclick=&quot;x&quot;&gt;PDF&lt;/b&gt;");
  });
});

describe("ImportSkillsResult (§ 8.5)", () => {
  it("the result links each skill and says it is flagged outside content", () => {
    const html = decoded(
      renderToStaticMarkup(
        <ImportSkillsResult
          skills={[
            { id: id(11), title: "PDF forms" },
            { id: id(12), title: "<i>Brand</i> voice" },
          ]}
        />,
      ),
    );
    expect(html).toMatch(
      /<h2[^>]*tabindex="-1"[^>]*data-testid="import-skills-result"|data-testid="import-skills-result"[^>]*tabindex="-1"/i,
    );
    expect(html).toContain("Imported 2 skills");
    expect(html).toContain(
      "Each is marked as outside content. Read them and mark them reviewed before you share or publish one.",
    );
    expect(html).toContain(`href="/skills/${id(11)}"`);
    expect(html).toContain(`href="/skills/${id(12)}"`);
    expect(count(html, "Outside content")).toBe(2);
    expect(html).toContain("Back to Skills");
    expect(html).toContain('href="/skills"');
    const raw = renderToStaticMarkup(
      <ImportSkillsResult skills={[{ id: id(12), title: "<i>Brand</i> voice" }]} />,
    );
    expect(raw).not.toContain("<i>Brand</i>");
    expect(raw).toContain("Imported 1 skill<");

    const update = decoded(
      renderToStaticMarkup(
        <ImportSkillsResult
          skills={[{ id: id(13), title: "Report writer" }]}
          update={{ version: "1.1.0", title: "Report writer", host: "github.com" }}
        />,
      ),
    );
    expect(update).toContain("Saved 1.1.0 of «Report writer» from github.com.");
    expect(update).toContain("Open skill");
    expect(update).toContain(`href="/skills/${id(13)}"`);
  });
});

it("IMPORT_SKILLS_COPY holds the page's words", () => {
  expect(IMPORT_SKILLS_COPY.title).toBe("Import skills");
  expect(IMPORT_SKILLS_COPY.dropHint("20 MB")).toBe("ZIP · up to 20 MB · up to 50 skills");
  const node: ReactNode = IMPORT_SKILLS_COPY.today(1, 5);
  expect(node).toBe("Today: 1 of 5 imports");
});
