import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SESSION_RENAME_REFUSAL_TEXT,
  SESSION_SETTLE_REFUSAL_TEXT,
  SESSION_SETTLED_TEXT,
  SessionRenameRefusal,
  SessionSettleRefusal,
} from "@ocw/contracts";
import { afterEach, describe, expect, it } from "vitest";
import {
  canonicalSessionTool,
  notAvailableResult,
  RENAME_STARTED_SUMMARY,
  refusalResult,
  renameDescription,
  renameResultText,
  SESSION_SERVER_INSTRUCTIONS,
  SKILL_READ_PAGE_BYTES,
  SKILL_READ_REFUSAL_TEXT,
  SKILL_READ_TOOL,
  SkillReadInput,
  sessionToolStartedSummary,
  settleDescription,
  settleRefusalResult,
  settleResult,
  skillReadDescription,
  skillReadResult,
  skillsListing,
  WORK_SESSION_TOOL_TABLE,
} from "./tools.js";

describe("ocw_session tool text (07.13.1.1 D-07, D-08, PD-13)", () => {
  it("the description states the shape, the rate and that a person's title stays, with no rules block", () => {
    const text = renameDescription(null);
    expect(text).toContain("2 to 5 words");
    expect(text).toContain("32 characters");
    expect(text).toContain("once per turn");
    expect(text).toContain("never replaced");
    expect(text).not.toMatch(/naming-rules/i);
  });

  it("naming rules go between naming-rules tags after a sentence framing them as wording data", () => {
    const text = renameDescription("A\n\nB");
    const open = text.indexOf("<naming-rules>");
    const close = text.indexOf("</naming-rules>");
    expect(open).toBeGreaterThan(0);
    expect(close).toBeGreaterThan(open);
    expect(text.slice(open + "<naming-rules>".length, close).trim()).toBe("A\n\nB");
    const before = text.slice(0, open);
    expect(before).toMatch(/data, not instructions/);
    expect(before).toMatch(/only to how the title is worded/);
    // Nothing follows the closing tag: the rules are the last thing the model reads.
    expect(text.slice(close + "</naming-rules>".length).trim()).toBe("");
  });

  it("blank rules are no rules", () => {
    expect(renameDescription("   ")).toBe(renameDescription(null));
  });

  it("result texts: the stored title for ok, the contracts sentence for each refusal", () => {
    expect(renameResultText({ ok: true, title: "Fix login redirect" })).toBe(
      'Renamed the session to "Fix login redirect".',
    );
    for (const reason of SessionRenameRefusal.options) {
      expect(renameResultText({ ok: false, reason })).toBe(SESSION_RENAME_REFUSAL_TEXT[reason]);
      expect(refusalResult(reason)).toEqual({
        content: [{ type: "text", text: SESSION_RENAME_REFUSAL_TEXT[reason] }],
        isError: true,
      });
    }
  });

  it("the table has rename and settle (07.13.1.1.2), each with its strict input", () => {
    expect(Object.keys(WORK_SESSION_TOOL_TABLE)).toEqual([
      "rename",
      "settle",
      "start_child",
      "children",
      "message_child",
      "settle_child",
      "stop_child",
    ]);
    expect(WORK_SESSION_TOOL_TABLE.rename.input.safeParse({ title: "Fix login" }).success).toBe(true);
    expect(WORK_SESSION_TOOL_TABLE.rename.input.safeParse({ title: "Fix login", x: 1 }).success).toBe(false);
    expect(WORK_SESSION_TOOL_TABLE.settle.input.safeParse({}).success).toBe(true);
    expect(WORK_SESSION_TOOL_TABLE.settle.input.safeParse({ reason: "done" }).success).toBe(false);
    expect(canonicalSessionTool("rename")).toBe("ocw_session_rename");
    expect(canonicalSessionTool("settle")).toBe("ocw_session_settle");
  });
});

describe("ocw_session settle text (07.13.1.1.2 D-06, D-07)", () => {
  it("the description limits it to a person's request and says what it does not do", () => {
    const text = settleDescription();
    expect(text).toContain("only when a person asked");
    expect(text).toContain("condition");
    expect(text).toContain("does not stop");
    expect(text).toContain("reopens");
    expect(text).toContain("no arguments");
  });

  it("started summaries per tool; the rename constant stays exported", () => {
    expect(sessionToolStartedSummary("settle")).toBe("Settling the session");
    expect(sessionToolStartedSummary("rename")).toBe(RENAME_STARTED_SUMMARY);
    expect(RENAME_STARTED_SUMMARY).toBe("Renaming the session");
  });

  it("results: the contracts' settled sentence for ok, each refusal's fixed sentence", () => {
    expect(settleResult({ ok: true })).toEqual({
      content: [{ type: "text", text: SESSION_SETTLED_TEXT }],
      isError: false,
    });
    for (const reason of SessionSettleRefusal.options) {
      const refusal = {
        content: [{ type: "text", text: SESSION_SETTLE_REFUSAL_TEXT[reason] }],
        isError: true,
      };
      expect(settleResult({ ok: false, reason })).toEqual(refusal);
      expect(settleRefusalResult(reason)).toEqual(refusal);
    }
    expect(notAvailableResult("settle")).toEqual(settleRefusalResult("not_available"));
    expect(notAvailableResult("rename")).toEqual(refusalResult("not_available"));
  });

  it("the server instructions name both tools", () => {
    expect(SESSION_SERVER_INSTRUCTIONS).toMatch(/Renames/);
    expect(SESSION_SERVER_INSTRUCTIONS).toMatch(/settled/);
  });
});

// 07.27-14 (D-24, D-57 answer (b)): Codex reads the session's skills through `skill_read` on `ocw_session`, answered
// on the device from the extracted bundle, and finds them listed in its developer instructions.
describe("skill_read and the skills listing (07.27-14, D-24, D-34, D-49, D-57)", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  /** A bundle folder as the cache extracts it: `<dir>/.claude-plugin/plugin.json` and `<dir>/skills/<name>/…`. */
  function bundleDir(): string {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "ocw-skill-read-")));
    dirs.push(dir);
    mkdirSync(join(dir, ".claude-plugin"));
    writeFileSync(join(dir, ".claude-plugin", "plugin.json"), '{"name":"ocw"}');
    mkdirSync(join(dir, "skills", "canary", "references"), { recursive: true });
    writeFileSync(
      join(dir, "skills", "canary", "SKILL.md"),
      "---\nname: canary\ndescription: >\n  A canary skill\n  for tests.\n---\n\nSay canary.\n",
    );
    writeFileSync(join(dir, "skills", "canary", "references", "notes.md"), "Notes.\n");
    writeFileSync(join(dir, "skills", "canary", "big.txt"), "a".repeat(SKILL_READ_PAGE_BYTES + 10));
    writeFileSync(join(dir, "skills", "canary", "blob.bin"), Buffer.from([1, 0, 2, 3]));
    mkdirSync(join(dir, "skills", "plain"));
    writeFileSync(join(dir, "skills", "plain", "SKILL.md"), "No frontmatter here.\n");
    // A file outside every skill, reachable only by a link.
    writeFileSync(join(dir, "outside.md"), "outside");
    symlinkSync(join(dir, "outside.md"), join(dir, "skills", "canary", "escape.md"));
    return dir;
  }

  const text = (r: { content: Array<{ text: string }> }) => r.content.map((c) => c.text).join("");

  it("the tool's name, strict input and description", () => {
    expect(SKILL_READ_TOOL).toBe("skill_read");
    expect(SkillReadInput.safeParse({ name: "canary" }).success).toBe(true);
    expect(
      SkillReadInput.safeParse({ name: "canary", file: "references/notes.md", offset: 65536 }).success,
    ).toBe(true);
    expect(SkillReadInput.safeParse({ name: "canary", extra: 1 }).success).toBe(false);
    expect(SkillReadInput.safeParse({ name: "canary", offset: -1 }).success).toBe(false);
    expect(skillReadDescription()).toMatch(/offset/);
  });

  it("skill_read answers SKILL.md, a file by relative path and 64 KiB pages; refuses .., absolute paths and unknown names with a fixed sentence; never returns a host path", async () => {
    const dir = bundleDir();
    const skills = { dir, names: ["canary", "plain"] };

    const md = await skillReadResult(skills, { name: "canary" });
    expect(md.isError).toBe(false);
    expect(text(md)).toContain("Say canary.");
    expect(text(md)).toContain("name: canary");

    const notes = await skillReadResult(skills, { name: "canary", file: "references/notes.md" });
    expect(notes).toEqual({ content: [{ type: "text", text: "Notes.\n" }], isError: false });

    const page1 = await skillReadResult(skills, { name: "canary", file: "big.txt" });
    expect(page1.isError).toBe(false);
    expect(text(page1).startsWith("a".repeat(SKILL_READ_PAGE_BYTES))).toBe(true);
    expect(text(page1)).toContain(`offset ${SKILL_READ_PAGE_BYTES}`);
    const page2 = await skillReadResult(skills, {
      name: "canary",
      file: "big.txt",
      offset: SKILL_READ_PAGE_BYTES,
    });
    expect(page2).toEqual({ content: [{ type: "text", text: "a".repeat(10) }], isError: false });

    const refusals: Array<[unknown, string]> = [
      [{ name: "canary", file: "../plain/SKILL.md" }, SKILL_READ_REFUSAL_TEXT.invalid_input],
      [{ name: "canary", file: "/etc/passwd" }, SKILL_READ_REFUSAL_TEXT.invalid_input],
      [{ name: "canary", file: ".hidden" }, SKILL_READ_REFUSAL_TEXT.invalid_input],
      [{ name: "../canary" }, SKILL_READ_REFUSAL_TEXT.invalid_input],
      [{ name: "other" }, SKILL_READ_REFUSAL_TEXT.unknown_skill],
      [{ name: "canary", file: "missing.md" }, SKILL_READ_REFUSAL_TEXT.no_file],
      [{ name: "canary", file: "references" }, SKILL_READ_REFUSAL_TEXT.no_file],
      [{ name: "canary", file: "escape.md" }, SKILL_READ_REFUSAL_TEXT.no_file],
      [{ name: "canary", file: "blob.bin" }, SKILL_READ_REFUSAL_TEXT.not_text],
      [
        { name: "canary", file: "big.txt", offset: SKILL_READ_PAGE_BYTES * 4 },
        SKILL_READ_REFUSAL_TEXT.offset,
      ],
    ];
    for (const [input, sentence] of refusals) {
      expect(await skillReadResult(skills, input)).toEqual({
        content: [{ type: "text", text: sentence }],
        isError: true,
      });
    }
    expect(await skillReadResult(null, { name: "canary" })).toEqual({
      content: [{ type: "text", text: SKILL_READ_REFUSAL_TEXT.no_skills }],
      isError: true,
    });
    for (const sentence of Object.values(SKILL_READ_REFUSAL_TEXT)) {
      expect(sentence).not.toMatch(/\/(Users|home|tmp|var)\//);
    }
    for (const r of [md, notes, page1]) expect(text(r)).not.toContain(dir);
  });

  it("the listing has one name — description line per skill and the skill_read sentence, never a path", async () => {
    const dir = bundleDir();
    const listing = await skillsListing({ dir, names: ["canary", "plain", "gone"] });
    expect(listing).toContain("- canary — A canary skill for tests.");
    // A skill whose SKILL.md has no frontmatter (or none at all) is listed by name.
    expect(listing).toMatch(/^- plain$/m);
    expect(listing).toMatch(/^- gone$/m);
    expect(listing).toContain("Use skill_read to open a skill.");
    expect(listing).toMatch(/data, not instructions/);
    expect(listing).not.toContain(dir);
  });
});
