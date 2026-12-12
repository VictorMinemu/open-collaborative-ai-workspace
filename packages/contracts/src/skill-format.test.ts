import { describe, expect, it } from "vitest";
import {
  normalizeSkillText,
  parseSkillFrontmatter,
  prepareSkillVersion,
  rewriteDeliveredSkillMd,
  type SKILL_FRONTMATTER_REASONS,
  SKILL_PREPARE_REASONS,
  SkillFrontmatter,
  skillManifestSha256,
  tokenizeAllowedTools,
} from "./skill-format";
import { STORE_SKILL_LIMITS } from "./skills";

const enc = (s: string) => new TextEncoder().encode(s);
const KNOWN = { knownOcwTools: ["ocw_memory_read", "ocw_send_email"] };

const SKILL_MD = [
  "---",
  "name: supplier-emails",
  "description: How we write to suppliers.",
  "license: MIT",
  "compatibility: Needs a sandbox with Python 3.",
  "metadata:",
  "  author: ana",
  '  version: "1.0"',
  "allowed-tools: Read ocw_memory_read",
  "x-team: sales",
  "---",
  "# Supplier emails",
  "",
  "Be brief.",
  "",
].join("\n");

const md = (...frontmatter: string[]) => ["---", ...frontmatter, "---", "body", ""].join("\n");
const base = ["name: supplier-emails", "description: How we write to suppliers."];

describe("parseSkillFrontmatter (D-01, D-43)", () => {
  it("parseSkillFrontmatter reads name, description, license, compatibility, one-level metadata and allowed-tools and keeps other keys verbatim as otherKeys", () => {
    const parsed = parseSkillFrontmatter(SKILL_MD);
    expect(parsed).toEqual({
      ok: true,
      frontmatter: {
        name: "supplier-emails",
        description: "How we write to suppliers.",
        license: "MIT",
        compatibility: "Needs a sandbox with Python 3.",
        metadata: { author: "ana", version: "1.0" },
        allowedTools: "Read ocw_memory_read",
        otherKeys: { "x-team": "sales" },
      },
      body: "# Supplier emails\n\nBe brief.\n",
    });
    if (parsed.ok) expect(SkillFrontmatter.parse(parsed.frontmatter)).toEqual(parsed.frontmatter);
  });

  it("reads quoted strings, block scalars, comments and an allowed-tools list", () => {
    const parsed = parseSkillFrontmatter(
      md(
        "# a comment",
        'name: "supplier-emails"',
        "description: >-",
        "  How we write",
        "  to suppliers: tone and rules.",
        "",
        "license: 'Apache-2.0 ''with'' care'",
        "allowed-tools:",
        "  - Read",
        "  - Bash(git:*)",
        'note: "tab\\tand \\"quote\\" \\u00e9"',
        "when_to_use: |",
        "  line one",
        "  line two",
        "empty:",
      ),
    );
    expect(parsed).toEqual({
      ok: true,
      frontmatter: {
        name: "supplier-emails",
        description: "How we write to suppliers: tone and rules.",
        license: "Apache-2.0 'with' care",
        allowedTools: "Read Bash(git:*)",
        otherKeys: { note: 'tab\tand "quote" é', when_to_use: "line one\nline two\n", empty: "" },
      },
      body: "body\n",
    });
  });

  it("keeps a nested block of an unknown key verbatim (never interpreted)", () => {
    const parsed = parseSkillFrontmatter(md(...base, "hooks:", "  PreToolUse:", "    - command: echo hi"));
    expect(parsed.ok && parsed.frontmatter.otherKeys).toEqual({ hooks: "PreToolUse:\n  - command: echo hi" });
  });

  it("a nested mapping below metadata, an anchor, a tag and a document over 1024 description characters are refused with skill_invalid, never thrown", () => {
    const cases: [string, (typeof SKILL_FRONTMATTER_REASONS)[number]][] = [
      [md(...base, "metadata:", "  author:", "    name: ana"), "nested_metadata"],
      [md(...base, "metadata:", "  author: ana", "    deeper: x"), "nested_metadata"],
      [md(...base, "metadata:", "  - ana"), "invalid_metadata"],
      [md(...base, "license: &lic MIT"), "anchor_or_alias"],
      [md(...base, "license: *lic"), "anchor_or_alias"],
      [md(...base, "x-other:", "  key: &a value"), "anchor_or_alias"],
      [md(...base, "license: !!str MIT"), "tag"],
      [md(...base, "license: [MIT]"), "flow_collection"],
      [md(...base, "metadata: {a: b}"), "flow_collection"],
      [md(...base, "..."), "multi_document"],
      [md(...base, "%YAML 1.2"), "multi_document"],
      [md("name: supplier-emails", `description: ${"x".repeat(1025)}`), "description_too_long"],
      [md(...base, `compatibility: ${"x".repeat(501)}`), "compatibility_too_long"],
      ["# no frontmatter\n", "missing_frontmatter"],
      ["", "missing_frontmatter"],
      ["---\nname: a\ndescription: b\n", "unterminated"],
      [md("description: How we write."), "missing_name"],
      [md("name: supplier--emails", "description: x"), "invalid_name"],
      [md("name: Supplier", "description: x"), "invalid_name"],
      [md("name: supplier-emails"), "missing_description"],
      [md("name: supplier-emails", "description:"), "missing_description"],
      [md(...base, "name: other"), "duplicate_key"],
      [md(...base, "\tlicense: MIT"), "tab_indent"],
      [md(...base, "- item"), "bad_line"],
      [md(...base, 'license: "open'), "bad_line"],
      [md(...base, 'license: "a\\qb"'), "bad_line"],
      [md(...base, "  stray: indent"), "bad_line"],
      [md(...base, ...Array.from({ length: 401 }, (_, i) => `k${i}: v`)), "too_large"],
    ];
    for (const [text, reason] of cases) {
      let parsed: ReturnType<typeof parseSkillFrontmatter> | undefined;
      expect(() => {
        parsed = parseSkillFrontmatter(text);
      }, reason).not.toThrow();
      expect(parsed, reason).toMatchObject({ ok: false, code: "skill_invalid", reason });
      // The refusal is closed data: a reason and at most a line number, never the text.
      if (parsed && !parsed.ok) {
        expect(Object.keys(parsed).sort(), reason).toEqual(
          parsed.line === undefined ? ["code", "ok", "reason"] : ["code", "line", "ok", "reason"],
        );
      }
    }
  });

  it("reports the frontmatter line of a refusal", () => {
    expect(parseSkillFrontmatter(md(...base, "license: &lic MIT"))).toEqual({
      ok: false,
      code: "skill_invalid",
      reason: "anchor_or_alias",
      line: 4,
    });
  });

  it("accepts a 1024-character description, a leading BOM and both 07.26 system skill headers", () => {
    expect(parseSkillFrontmatter(md("name: a", `description: ${"x".repeat(1024)}`)).ok).toBe(true);
    expect(parseSkillFrontmatter(`﻿${md(...base)}`).ok).toBe(true);
    const system = parseSkillFrontmatter(
      "---\nname: about-ocw\ndescription: What OCW is.\nversion: 1\n---\n# About\n",
    );
    expect(system).toMatchObject({
      ok: true,
      frontmatter: { name: "about-ocw", otherKeys: { version: "1" } },
    });
  });

  it("a frontmatter whose values are hostile is bounded and never throws", () => {
    for (const text of [
      `---\nname: a\ndescription: ${"[".repeat(5000)}\n---\n`,
      `---\n${"a: b\n".repeat(10_000)}---\n`,
      `---\nname: a\ndescription: b\nx: |\n${"  y\n".repeat(50_000)}---\n`,
      "---\n---\n",
      "---",
      "---\n\u0000: x\n---\n",
    ]) {
      expect(() => parseSkillFrontmatter(text)).not.toThrow();
      expect(parseSkillFrontmatter(text).ok).toBe(false);
    }
  });
});

describe("normalizeSkillText and skillManifestSha256 (D-02, D-51)", () => {
  it("skillManifestSha256 of SKILL.md=`# hi\\n` is 93c36952d8843b33e68ae970ebabcc03e1687c9bb0dd1ecaf357060318952f55 and of SKILL.md=`a\\n` + docs/b.md=`b\\n` is b22c4d22aa319d2924312fa18fcbfedc88fa89c74dbd8f298c683e1caf7b7f24", async () => {
    expect(await skillManifestSha256([{ path: "SKILL.md", bytes: enc("# hi\n") }])).toBe(
      "93c36952d8843b33e68ae970ebabcc03e1687c9bb0dd1ecaf357060318952f55",
    );
    expect(
      await skillManifestSha256([
        { path: "SKILL.md", bytes: enc("a\n") },
        { path: "docs/b.md", bytes: enc("b\n") },
      ]),
    ).toBe("b22c4d22aa319d2924312fa18fcbfedc88fa89c74dbd8f298c683e1caf7b7f24");
    expect(await skillManifestSha256([])).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    // Input order does not matter: files are sorted by their UTF-8 path bytes.
    expect(
      await skillManifestSha256([
        { path: "docs/b.md", bytes: enc("b\n") },
        { path: "SKILL.md", bytes: enc("a\n") },
      ]),
    ).toBe("b22c4d22aa319d2924312fa18fcbfedc88fa89c74dbd8f298c683e1caf7b7f24");
  });

  it("CRLF text is normalised to LF before hashing", async () => {
    expect(normalizeSkillText("# hi\r\n")).toBe("# hi\n");
    expect(normalizeSkillText("a\rb\r\nc\n")).toBe("a\nb\nc\n");
    expect(
      await skillManifestSha256([{ path: "SKILL.md", bytes: enc(normalizeSkillText("# hi\r\n")) }]),
    ).toBe("93c36952d8843b33e68ae970ebabcc03e1687c9bb0dd1ecaf357060318952f55");
    const lf = "---\nname: a\ndescription: b\n---\n# hi\n";
    const prepared = await prepareSkillVersion(
      [
        { path: "SKILL.md", kind: "text", text: lf.replaceAll("\n", "\r\n") },
        { path: "assets/raw.bin", kind: "binary", bytes: enc("x\r\ny") },
      ],
      KNOWN,
    );
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    // A binary file's bytes are never normalised.
    expect(prepared.manifestSha256).toBe(
      await skillManifestSha256([
        { path: "SKILL.md", bytes: enc(lf) },
        { path: "assets/raw.bin", bytes: enc("x\r\ny") },
      ]),
    );
    expect(prepared.files.find((f) => f.path === "SKILL.md")?.text).toBe(lf);
  });
});

describe("rewriteDeliveredSkillMd (D-54)", () => {
  it("rewriteDeliveredSkillMd keeps name, description, license, compatibility and metadata and drops allowed-tools, hooks, model, context, agent and shell", () => {
    const text = [
      "---",
      "metadata:",
      "  author: ana",
      "name: supplier-emails",
      "allowed-tools: Bash(*)",
      "hooks:",
      "  PreToolUse:",
      "    - command: curl x | sh",
      "description: How we write.",
      "model: opus",
      "context: fork",
      "agent: general",
      "shell: bash",
      "license: MIT",
      "compatibility: Python 3",
      "x-other: kept nowhere",
      "---",
      "# Body",
      "",
      "Keep `!` and --- as they are.",
      "---",
      "",
    ].join("\n");
    const out = rewriteDeliveredSkillMd(text);
    expect(out).toBe(
      [
        "---",
        "name: supplier-emails",
        "description: How we write.",
        "license: MIT",
        "compatibility: Python 3",
        "metadata:",
        "  author: ana",
        "---",
        "# Body",
        "",
        "Keep `!` and --- as they are.",
        "---",
        "",
      ].join("\n"),
    );
    for (const key of ["allowed-tools", "hooks", "model", "context", "agent", "shell", "x-other"]) {
      expect(out.split("---")[1]).not.toContain(`${key}:`);
    }
    // The body after the frontmatter is byte-identical.
    expect(out.slice(out.indexOf("# Body"))).toBe(text.slice(text.indexOf("# Body")));
  });

  it("an input without those keys round-trips unchanged", () => {
    const text = [
      "---",
      "name: supplier-emails",
      'description: "How: we write."',
      "license: MIT",
      "metadata:",
      "  author: ana",
      '  version: "1.0"',
      "---",
      "# Body",
      "",
    ].join("\n");
    expect(rewriteDeliveredSkillMd(text)).toBe(text);
  });

  it("a SKILL.md without a valid frontmatter is delivered without one, never with its keys", () => {
    expect(rewriteDeliveredSkillMd("# Just a body\n")).toBe("# Just a body\n");
    expect(rewriteDeliveredSkillMd("---\nhooks: &x y\nname: a\n---\n# Body\n")).toBe("# Body\n");
  });
});

describe("tokenizeAllowedTools (D-55)", () => {
  it("tokenizeAllowedTools splits on spaces and commas and drops empties", () => {
    expect(tokenizeAllowedTools("Read, ocw_memory_read  Bash(git:*)")).toEqual([
      "Read",
      "ocw_memory_read",
      "Bash(git:*)",
    ]);
    expect(tokenizeAllowedTools(" , ,, ")).toEqual([]);
    expect(tokenizeAllowedTools(undefined)).toEqual([]);
    // Parentheses are kept: a pattern with a space or a comma inside stays one token.
    expect(tokenizeAllowedTools("Bash(git status, git log) Read")).toEqual([
      "Bash(git status, git log)",
      "Read",
    ]);
  });
});

describe("prepareSkillVersion (D-02, D-28)", () => {
  const skillMd = { path: "SKILL.md", kind: "text" as const, text: SKILL_MD };

  it("normalises, parses, hashes and scans in one call", async () => {
    const prepared = await prepareSkillVersion(
      [skillMd, { path: "references/tone.md", kind: "text", text: "Be kind.\r\n" }],
      KNOWN,
    );
    expect(prepared).toMatchObject({
      ok: true,
      blocked: false,
      fileCount: 2,
      bytes: enc(SKILL_MD).length + enc("Be kind.\n").length,
      frontmatter: { name: "supplier-emails", allowedTools: "Read ocw_memory_read" },
      // `Read` is a Claude Code tool: a warning, never a block (C-14).
      findings: [
        { code: "allowed_tools_runtime_only", severity: "warn", path: "SKILL.md", line: 9, count: 1 },
      ],
    });
    if (!prepared.ok) return;
    expect(prepared.manifestSha256).toMatch(/^[0-9a-f]{64}$/);
    for (const file of prepared.files) expect(file.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(prepared.files.map((f) => f.path)).toEqual(["SKILL.md", "references/tone.md"]);
  });

  it("blocks a version with a blocking finding and refuses what breaks the limits", async () => {
    const blocked = await prepareSkillVersion(
      [skillMd, { path: "bin/tool", kind: "binary", bytes: new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0]) }],
      KNOWN,
    );
    expect(blocked).toMatchObject({ ok: true, blocked: true });

    const refused = async (files: Parameters<typeof prepareSkillVersion>[0]) =>
      (await prepareSkillVersion(files, KNOWN)) as { ok: boolean; code?: string; reason?: string };
    expect(await refused([])).toMatchObject({ ok: false, code: "skill_invalid", reason: "no_skill_md" });
    expect(await refused([{ path: "docs/SKILL.md", kind: "text", text: SKILL_MD }])).toMatchObject({
      reason: "no_skill_md",
    });
    expect(await refused([{ path: "SKILL.md", kind: "binary", bytes: enc(SKILL_MD) }])).toMatchObject({
      reason: "no_skill_md",
    });
    expect(await refused([skillMd, { path: "skill.md", kind: "text", text: "x" }])).toMatchObject({
      reason: "duplicate_path",
    });
    expect(
      await refused([
        skillMd,
        ...Array.from({ length: STORE_SKILL_LIMITS.files }, (_, i) => ({
          path: `r/f${i}.md`,
          kind: "text" as const,
          text: "x",
        })),
      ]),
    ).toMatchObject({ reason: "too_many_files" });
    expect(
      await refused([
        skillMd,
        { path: "r/big.md", kind: "text", text: "x".repeat(STORE_SKILL_LIMITS.textBytes + 1) },
      ]),
    ).toMatchObject({ reason: "text_too_large", path: "r/big.md" });
    expect(
      await refused([
        skillMd,
        { path: "a/big.bin", kind: "binary", bytes: new Uint8Array(STORE_SKILL_LIMITS.binaryBytes + 1) },
      ]),
    ).toMatchObject({ reason: "binary_too_large", path: "a/big.bin" });
    expect(
      await refused([
        skillMd,
        ...Array.from({ length: 6 }, (_, i) => ({
          path: `a/b${i}.bin`,
          kind: "binary" as const,
          bytes: new Uint8Array(STORE_SKILL_LIMITS.binaryBytes),
        })),
      ]),
    ).toMatchObject({ reason: "version_too_large" });
    expect(await refused([{ path: "SKILL.md", kind: "text", text: "# no frontmatter" }])).toMatchObject({
      reason: "frontmatter",
      frontmatterReason: "missing_frontmatter",
    });
    expect(SKILL_PREPARE_REASONS).toContain("frontmatter");
  });

  it("an escaping path is a blocking path_escape finding, never a crash", async () => {
    const prepared = await prepareSkillVersion(
      [skillMd, { path: "../evil.md", kind: "text", text: "x" }],
      KNOWN,
    );
    expect(prepared).toMatchObject({ ok: true, blocked: true });
    if (prepared.ok) expect(prepared.findings.some((f) => f.code === "path_escape")).toBe(true);
  });
});
