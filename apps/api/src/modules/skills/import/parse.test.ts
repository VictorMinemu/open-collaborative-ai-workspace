import { Buffer } from "node:buffer";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { deflateRawSync } from "node:zlib";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  CFB_BYTES,
  type FixtureEntry,
  lyingBombZip,
  symlinkEntry,
  zipOf,
} from "../../assistant-import/zip-fixtures.test-util";
import {
  parseSkillArchive,
  SKILL_ARCHIVE_CAPS,
  type SkillArchiveResult,
  type SkillArchiveSkill,
  skillArchiveParsesInFlight,
} from "./parse";

/**
 * 07.27 (SKL-06; D-02, D-29, D-44, D-52): a skills import is read only in its bounded child, which shares the 07.26 ZIP
 * core. It finds skills in the D-44 layouts and order, answers each skill's files (text as UTF-8, binaries as base64)
 * or the skill's one problem, and refuses hostile archives with one closed code. Every case runs the real child.
 */

const KIB = 1024;
const MIB = 1024 * KIB;

afterEach(() => {
  expect(skillArchiveParsesInFlight()).toBe(0);
});

async function parse(entries: readonly FixtureEntry[] | Uint8Array, caps = SKILL_ARCHIVE_CAPS) {
  return parseSkillArchive(entries instanceof Uint8Array ? entries : zipOf(entries), caps);
}

/** The skills of an archive that must parse. */
async function skillsOf(entries: readonly FixtureEntry[] | Uint8Array): Promise<SkillArchiveSkill[]> {
  const out: SkillArchiveResult = await parse(entries);
  if (!out.ok) throw new Error(`expected skills, got ${out.code}`);
  return out.skills;
}

const skillMd = (name: string) => `---\nname: ${name}\ndescription: Does ${name} things.\n---\n\n# ${name}\n`;

describe("layouts (D-44)", () => {
  const rootEntries = (prefix = ""): FixtureEntry[] => [
    { name: `${prefix}scripts/run.sh`, data: "#!/bin/sh\necho hi\n" },
    { name: `${prefix}SKILL.md`, data: skillMd("deploy"), deflate: true },
    { name: `${prefix}reference/a.md`, data: "# A\n" },
  ];

  it("a root SKILL.md archive yields one skill with every file, sorted by path", async () => {
    const [skill, ...rest] = await skillsOf(rootEntries());
    expect(rest).toEqual([]);
    expect(skill).toMatchObject({ folder: "", dirName: null, layout: "root", problem: null });
    expect(skill?.files).toEqual([
      {
        path: "SKILL.md",
        kind: "text",
        text: skillMd("deploy"),
        bytes: Buffer.byteLength(skillMd("deploy")),
      },
      { path: "reference/a.md", kind: "text", text: "# A\n", bytes: 4 },
      { path: "scripts/run.sh", kind: "text", text: "#!/bin/sh\necho hi\n", bytes: 18 },
    ]);
  });

  it("a forge archive (one shared top folder) is the same root skill, named by its folder", async () => {
    const skills = await skillsOf([{ name: "acme-skills-main/" }, ...rootEntries("acme-skills-main/")]);
    expect(skills).toHaveLength(1);
    expect(skills[0]).toMatchObject({
      folder: "",
      dirName: "acme-skills-main",
      layout: "root",
      problem: null,
    });
    expect(skills[0]?.files.map((f) => f.path)).toEqual(["SKILL.md", "reference/a.md", "scripts/run.sh"]);
  });

  it("skills/a, skills/.curated/b, .agents/skills/c, .claude/skills/d and e/SKILL.md are found in the D-44 order", async () => {
    const skills = await skillsOf([
      { name: "e/SKILL.md", data: skillMd("e") },
      { name: ".claude/skills/d/SKILL.md", data: skillMd("d") },
      { name: "docs/readme.md", data: "not a skill" },
      { name: ".agents/skills/c/SKILL.md", data: skillMd("c") },
      { name: "skills/.curated/b/SKILL.md", data: skillMd("b") },
      { name: "skills/a/sub/SKILL.md", data: skillMd("nested") },
      { name: "skills/a/SKILL.md", data: skillMd("a") },
      { name: "__MACOSX/skills/a/._SKILL.md", data: "resource fork" },
    ]);
    expect(skills.map((s) => [s.folder, s.dirName, s.layout])).toEqual([
      ["skills/a", "a", "skills"],
      ["skills/.curated/b", "b", "skills"],
      [".agents/skills/c", "c", "agents"],
      [".claude/skills/d", "d", "claude"],
      ["e", "e", "folder"],
    ]);
    // A SKILL.md inside a found skill's folder is one of its files, not a sixth skill; docs/ belongs to none.
    expect(skills[0]?.files.map((f) => f.path)).toEqual(["SKILL.md", "sub/SKILL.md"]);
    const paths = skills.flatMap((s) => s.files.map((f) => `${s.folder}/${f.path}`));
    expect(paths.some((p) => p.includes("docs/") || p.includes("__MACOSX"))).toBe(false);
  });

  it("a skill four levels below skills/ is ignored; three levels is found", async () => {
    expect(await parse([{ name: "skills/x/y/z/w/SKILL.md", data: skillMd("w") }])).toEqual({
      ok: false,
      code: "no_skills",
    });
    const skills = await skillsOf([{ name: "skills/x/y/z/SKILL.md", data: skillMd("z") }]);
    expect(skills.map((s) => [s.folder, s.dirName, s.layout])).toEqual([["skills/x/y/z", "z", "skills"]]);
  });

  it("51 skills answer too_many_skills; 50 parse", async () => {
    const many = (n: number): FixtureEntry[] =>
      Array.from({ length: n }, (_, i) => ({ name: `skills/s${i}/SKILL.md`, data: skillMd(`s${i}`) }));
    expect(await parse(many(51))).toEqual({ ok: false, code: "too_many_skills" });
    expect(await skillsOf(many(50))).toHaveLength(50);
  });

  it("the child never reads frontmatter or a manifest: a listed folder without SKILL.md is not a skill", async () => {
    const manifest = JSON.stringify({ skills: [{ name: "hidden", path: "skills/hidden" }] });
    expect(
      await parse([
        { name: "skills.json", data: manifest },
        { name: ".claude-plugin/marketplace.json", data: manifest },
        { name: "skills/hidden/README.md", data: "# hidden\n" },
      ]),
    ).toEqual({ ok: false, code: "no_skills" });
  });
});

describe("hostile archives (D-29, D-52)", () => {
  it("a lying bomb is zip_bomb", async () => {
    expect(await parse(await lyingBombZip("skills/a/SKILL.md", 64 * MIB))).toEqual({
      ok: false,
      code: "zip_bomb",
    });
  });

  it("a highly compressed 1 MiB file is zip_bomb by its ratio, before inflating", async () => {
    const zeros = Buffer.alloc(MIB);
    expect(
      await parse([
        { name: "skills/a/SKILL.md", data: skillMd("a") },
        { name: "skills/a/zeros.bin", data: zeros, deflate: true },
      ]),
    ).toEqual({ ok: false, code: "zip_bomb" });
  });

  it.each<[string, FixtureEntry[] | Uint8Array, string]>([
    ["a traversal name", [{ name: "../evil/SKILL.md", data: "x" }], "unsafe_archive"],
    [
      "a symlink",
      [{ name: "skills/a/SKILL.md", data: skillMd("a") }, symlinkEntry("skills/a/link", "/etc/passwd")],
      "unsafe_archive",
    ],
    ["an encrypted entry", [{ name: "skills/a/SKILL.md", data: skillMd("a"), flags: 0x801 }], "encrypted"],
    [
      "a zip64 archive",
      zipOf([{ name: "SKILL.md", data: skillMd("a") }], { zip64Locator: true }),
      "unsafe_archive",
    ],
    ["an OLE container", CFB_BYTES, "unsafe_archive"],
    ["plain text", new TextEncoder().encode("name: not a zip\n"), "unsafe_archive"],
    ["an empty archive", zipOf([]), "no_skills"],
  ])("%s answers its code", async (_label, entries, code) => {
    expect(await parse(entries)).toEqual({ ok: false, code });
  });

  it("more bytes than inputBytes are too_large without spawning a child", async () => {
    const spawned: number[] = [];
    const out = await parseSkillArchive(
      new Uint8Array(2048),
      { ...SKILL_ARCHIVE_CAPS, inputBytes: 1024 },
      {
        onSpawn: (pid) => spawned.push(pid),
      },
    );
    expect(out).toEqual({ ok: false, code: "too_large" });
    expect(spawned).toEqual([]);
  });

  it("the child is killed at the time cap and answers timeout", async () => {
    const out = await parse([{ name: "SKILL.md", data: skillMd("a") }], { ...SKILL_ARCHIVE_CAPS, ms: 1 });
    expect(out).toEqual({ ok: false, code: "timeout" });
  });
});

describe("per-skill problems are reported, never thrown (D-02, D-29)", () => {
  it("over 100 files: problem files, its files withheld and never inflated; a sibling still parses", async () => {
    const lying = deflateRawSync(Buffer.alloc(2 * MIB, 0x20));
    const big: FixtureEntry[] = [
      { name: "skills/big/SKILL.md", data: skillMd("big") },
      // Inflating this would be zip_bomb: the skill's problem means it is never inflated.
      { name: "skills/big/lie.txt", compressed: lying, crc: 0, declaredSize: 1024 },
      ...Array.from({ length: 99 }, (_, i): FixtureEntry => ({ name: `skills/big/f${i}.md`, data: "x" })),
    ];
    const skills = await skillsOf([...big, { name: "skills/ok/SKILL.md", data: skillMd("ok") }]);
    expect(skills.map((s) => [s.dirName, s.problem, s.files.length])).toEqual([
      ["big", "files", 0],
      ["ok", null, 1],
    ]);
  });

  it("over 5 MiB in total: problem bytes", async () => {
    const heavy: FixtureEntry[] = [
      { name: "skills/heavy/SKILL.md", data: skillMd("heavy") },
      ...Array.from(
        { length: 6 },
        (_, i): FixtureEntry => ({
          name: `skills/heavy/part${i}.md`,
          data: "a".repeat(MIB),
        }),
      ),
    ];
    const [skill] = await skillsOf(heavy);
    expect(skill).toMatchObject({ dirName: "heavy", problem: "bytes", files: [] });
  });

  it("a file five folders deep: problem depth; four folders deep is fine", async () => {
    const skills = await skillsOf([
      { name: "skills/deep/SKILL.md", data: skillMd("deep") },
      { name: "skills/deep/a/b/c/d/e/f.md", data: "too deep" },
      { name: "skills/fine/SKILL.md", data: skillMd("fine") },
      { name: "skills/fine/a/b/c/d/f.md", data: "deep enough" },
    ]);
    expect(skills.map((s) => [s.dirName, s.problem])).toEqual([
      ["deep", "depth"],
      ["fine", null],
    ]);
    expect(skills[1]?.files.map((f) => f.path)).toEqual(["SKILL.md", "a/b/c/d/f.md"]);
  });

  it("a 2 MiB binary or a 300 KiB text file: problem entry", async () => {
    const binary = Buffer.alloc(2 * MIB);
    binary.fill(0xff);
    const skills = await skillsOf([
      { name: "skills/bin/SKILL.md", data: skillMd("bin") },
      { name: "skills/bin/blob.bin", data: binary },
      { name: "skills/text/SKILL.md", data: skillMd("text") },
      { name: "skills/text/long.md", data: "t".repeat(300 * KIB) },
    ]);
    expect(skills.map((s) => [s.dirName, s.problem, s.files.length])).toEqual([
      ["bin", "entry", 0],
      ["text", "entry", 0],
    ]);
  });
});

describe("file contents (D-02)", () => {
  it("text comes back as UTF-8 unchanged (BOM and CRLF kept); binaries as base64", async () => {
    const bom = `﻿---\r\nname: crlf\r\ndescription: Windows line ends.\r\n---\r\n`;
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
    const nul = new TextEncoder().encode("looks like text\u0000but has a NUL");
    const invalid = new Uint8Array([0x61, 0xc3, 0x28, 0x62]);
    const [skill] = await skillsOf([
      { name: "SKILL.md", data: bom },
      { name: "assets/logo.png", data: png },
      { name: "data/nul.txt", data: nul },
      { name: "data/latin1.txt", data: invalid },
      { name: "notes/ünïcode.md", data: "ünïcode ✓\n" },
    ]);
    expect(skill?.files).toEqual([
      { path: "SKILL.md", kind: "text", text: bom, bytes: Buffer.byteLength(bom) },
      {
        path: "assets/logo.png",
        kind: "binary",
        base64: Buffer.from(png).toString("base64"),
        bytes: png.length,
      },
      { path: "data/latin1.txt", kind: "binary", base64: Buffer.from(invalid).toString("base64"), bytes: 4 },
      {
        path: "data/nul.txt",
        kind: "binary",
        base64: Buffer.from(nul).toString("base64"),
        bytes: nul.length,
      },
      {
        path: "notes/ünïcode.md",
        kind: "text",
        text: "ünïcode ✓\n",
        bytes: Buffer.byteLength("ünïcode ✓\n"),
      },
    ]);
  });
});

/** Hostile readers written to a temporary directory (no fixture committed): the parent's bounds hold whatever they do. */
describe("the parent trusts nothing the child says (D-29, T-0727-05-E)", () => {
  const workers: Record<string, URL> = {};
  const skill = (files: unknown[]) => ({
    folder: "skills/a",
    dirName: "a",
    layout: "skills",
    problem: null,
    files,
  });
  const scripts: Record<string, string> = {
    traversal: `for await (const _ of process.stdin) {}
process.stdout.write(${JSON.stringify(
      JSON.stringify({
        ok: true,
        skills: [
          skill([
            { path: "SKILL.md", kind: "text", text: "x", bytes: 1 },
            { path: "../x", kind: "text", text: "x", bytes: 1 },
          ]),
        ],
      }),
    )}, () => process.exit(0));\n`,
    extra: `for await (const _ of process.stdin) {}
process.stdout.write(${JSON.stringify(JSON.stringify({ ok: true, skills: [{ ...skill([{ path: "SKILL.md", kind: "text", text: "x", bytes: 1 }]), source: "x" }] }))}, () => process.exit(0));\n`,
    probe: `import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
for await (const _ of process.stdin) {}
const tries = (fn) => { try { fn(); return true; } catch { return false; } };
const facts = {
  env: Object.keys(process.env).filter((k) => k !== "__CF_USER_TEXT_ENCODING"),
  readEtc: tries(() => readFileSync("/etc/hosts")),
  write: tries(() => writeFileSync("probe.txt", "x")),
  codeGeneration: tries(() => new Function("return 1")()),
  childProcess: tries(() => execFileSync(process.execPath, ["--version"])),
};
const text = JSON.stringify(facts);
process.stdout.write(JSON.stringify({ ok: true, skills: [{ folder: "", dirName: null, layout: "root", problem: null, files: [{ path: "SKILL.md", kind: "text", text, bytes: text.length }] }] }), () => process.exit(0));\n`,
  };

  beforeAll(() => {
    const dir = mkdtempSync(join(realpathSync(tmpdir()), "ocw-skill-import-test-"));
    for (const [name, source] of Object.entries(scripts)) {
      const file = join(dir, `${name}.mjs`);
      writeFileSync(file, source);
      workers[name] = pathToFileURL(file);
    }
  });

  it.each(["traversal", "extra"])("a %s answer is failed (strict schema)", async (name) => {
    const out = await parseSkillArchive(new Uint8Array([1]), SKILL_ARCHIVE_CAPS, {
      workerUrl: workers[name],
    });
    expect(out).toEqual({ ok: false, code: "failed" });
  });

  it("the probe: no environment, no other reads, no writes, no code generation, no child process", async () => {
    const out = await parseSkillArchive(new Uint8Array([1]), SKILL_ARCHIVE_CAPS, {
      workerUrl: workers.probe,
    });
    if (!out.ok) throw new Error(`expected the probe's answer, got ${out.code}`);
    const file = out.skills[0]?.files[0];
    if (file?.kind !== "text") throw new Error("expected the probe's text");
    expect(JSON.parse(file.text)).toEqual({
      env: [],
      readEtc: false,
      write: false,
      codeGeneration: false,
      childProcess: false,
    });
  });
});
