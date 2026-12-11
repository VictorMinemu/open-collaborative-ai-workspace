import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { systemSkills } from "./index";
import { DEFAULT_SKILL_FILE_BYTES, loadSystemSkills } from "./loader";

/**
 * Phase 07.26 (D-21, D-22): system skills ship with the API, load once from the module's own `system/` folder and are
 * read-only. A broken skill fails the whole load with an error naming the folder (and a file at most), never content.
 * `read` serves only listed skills and only files from the skill's own loaded list; `internal` alone reaches the
 * interview skill.
 */

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

type Tree = Record<string, Record<string, string | Uint8Array> | string>;

/** Writes a skills folder: a top-level key whose value is an object is a skill folder, a string is a stray file. */
async function skillsDir(tree: Tree): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "ocw-skills-"));
  roots.push(root);
  for (const [entry, value] of Object.entries(tree)) {
    if (typeof value === "string") {
      await writeFile(path.join(root, entry), value);
      continue;
    }
    await mkdir(path.join(root, entry));
    for (const [file, content] of Object.entries(value)) {
      await writeFile(path.join(root, entry, file), content);
    }
  }
  return root;
}

const skillMd = (name: string, description = "A test skill.", extra = "") =>
  `---\nname: ${name}\ndescription: ${description}\n${extra}---\n# ${name}\n`;

const load = (dir: string, maxFileBytes = DEFAULT_SKILL_FILE_BYTES) =>
  loadSystemSkills({ dir, maxFileBytes });

function expectedVersion(files: Record<string, string>): string {
  const hash = createHash("sha256");
  for (const name of Object.keys(files).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    hash.update(name);
    hash.update("\0");
    hash.update(files[name] as string);
    hash.update("\0");
  }
  return hash.digest("hex");
}

describe("loadSystemSkills: the shipped folder", () => {
  it("loads about-ocw as listed and onboarding as internal", async () => {
    const skills = await loadSystemSkills({ maxFileBytes: DEFAULT_SKILL_FILE_BYTES });
    const listed = skills.listed();
    expect(listed.map((s) => s.name)).toEqual(["about-ocw"]);
    expect(listed[0]?.description.length).toBeGreaterThan(0);
    expect(listed[0]?.version).toMatch(/^[0-9a-f]{64}$/);

    const onboarding = skills.internal("onboarding");
    expect(onboarding?.name).toBe("onboarding");
    expect(onboarding?.text.startsWith("---\nname: onboarding\n")).toBe(true);
    expect(onboarding?.version).toMatch(/^[0-9a-f]{64}$/);
    expect(skills.internal("about-ocw")).toBeNull();
    expect(skills.internal("nope")).toBeNull();
  });

  it("read('onboarding') is refused (internal) and internal('onboarding') returns it", async () => {
    const skills = await loadSystemSkills({ maxFileBytes: DEFAULT_SKILL_FILE_BYTES });
    expect(skills.read("onboarding")).toEqual({ ok: false, code: "skill_not_found" });
    expect(skills.read("onboarding", "SKILL.md")).toEqual({ ok: false, code: "skill_not_found" });
    expect(skills.read("nope")).toEqual({ ok: false, code: "skill_not_found" });
    expect(skills.read("__proto__")).toEqual({ ok: false, code: "skill_not_found" });
    expect(skills.internal("onboarding")).not.toBeNull();
  });

  it("read('about-ocw', '../x') and read('about-ocw', 'missing.md') are refused", async () => {
    const skills = await loadSystemSkills({ maxFileBytes: DEFAULT_SKILL_FILE_BYTES });
    for (const file of [
      "../x",
      "missing.md",
      "/etc/passwd",
      "SKILL.md/",
      "where-to-find.MD",
      "skill.md",
      "../onboarding/SKILL.md",
      "",
    ]) {
      expect(skills.read("about-ocw", file), file).toEqual({ ok: false, code: "skill_not_found" });
    }

    const main = skills.read("about-ocw");
    expect(main.ok).toBe(true);
    if (!main.ok) return;
    expect(main.name).toBe("about-ocw");
    expect(main.file).toBe("SKILL.md");
    expect(main.files).toEqual(["SKILL.md", "where-to-find.md"]);
    expect(main.text.startsWith("---\nname: about-ocw\n")).toBe(true);
    expect(main.version).toBe(skills.listed()[0]?.version);

    const map = skills.read("about-ocw", "where-to-find.md");
    expect(map.ok).toBe(true);
    if (!map.ok) return;
    expect(map.file).toBe("where-to-find.md");
    expect(map.text.length).toBeGreaterThan(0);
    expect(map.version).toBe(main.version);
  });

  it("the returned set is frozen", async () => {
    const skills = await loadSystemSkills({ maxFileBytes: DEFAULT_SKILL_FILE_BYTES });
    expect(Object.isFrozen(skills)).toBe(true);
    const main = skills.read("about-ocw");
    if (!main.ok) throw new Error("about-ocw must be readable");
    expect(Object.isFrozen(main.files)).toBe(true);
  });
});

describe("loadSystemSkills: limits", () => {
  it("a file over the maxFileBytes argument fails the load", async () => {
    const secret = "TOP-SECRET-CONTENT-0123456789-abcdefghij"; // 40 bytes
    const small = "---\nname: mine\ndescription: d\n---\n"; // 34 bytes: SKILL.md itself fits the 40-byte cap
    expect(Buffer.byteLength(small)).toBeLessThanOrEqual(40);
    expect(Buffer.byteLength(`${secret}x`)).toBe(41);
    const over = await skillsDir({ mine: { "SKILL.md": small, "extra.md": `${secret}x` } });
    const error = await load(over, 40).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain("system skill mine");
    expect(message).toContain("extra.md");
    expect(message).not.toContain("TOP-SECRET");

    const exact = await skillsDir({ mine: { "SKILL.md": small, "extra.md": secret } });
    expect(Buffer.byteLength(secret)).toBe(40);
    const skills = await load(exact, 40);
    expect(skills.listed().map((s) => s.name)).toEqual(["mine"]);
  });

  it("SKILL.md itself is capped too", async () => {
    const dir = await skillsDir({ mine: { "SKILL.md": skillMd("mine", "x".repeat(60)) } });
    await expect(load(dir, 40)).rejects.toThrow(/system skill mine: .*SKILL\.md/);
  });

  it("more than 20 files fail the load", async () => {
    const files: Record<string, string> = { "SKILL.md": skillMd("mine") };
    for (let i = 0; i < 20; i++) files[`f${i}.md`] = "x";
    const dir = await skillsDir({ mine: files });
    await expect(load(dir)).rejects.toThrow(/^system skill mine: /);

    delete files["f19.md"];
    const ok = await skillsDir({ mine: files });
    const skills = await load(ok);
    const read = skills.read("mine");
    expect(read.ok && read.files.length).toBe(20);
  });
});

describe("loadSystemSkills: a broken skill fails the load", () => {
  it("a SKILL.md without name or with a name unlike its folder fails", async () => {
    const cases: [string, string, Record<string, string>][] = [
      ["no frontmatter", "mine", { "SKILL.md": "# mine\nno frontmatter\n" }],
      ["no closing line", "mine", { "SKILL.md": "---\nname: mine\ndescription: d\n# mine\n" }],
      ["missing name", "mine", { "SKILL.md": "---\ndescription: d\n---\n" }],
      ["missing description", "mine", { "SKILL.md": "---\nname: mine\n---\n" }],
      ["name unlike folder", "mine", { "SKILL.md": skillMd("other") }],
      ["unknown key", "mine", { "SKILL.md": skillMd("mine", "d", "tools: x\n") }],
      ["duplicate key", "mine", { "SKILL.md": skillMd("mine", "d", "name: mine\n") }],
      ["bad version", "mine", { "SKILL.md": skillMd("mine", "d", "version: one\n") }],
      ["empty description", "mine", { "SKILL.md": "---\nname: mine\ndescription: \n---\n" }],
      ["long description", "mine", { "SKILL.md": skillMd("mine", "x".repeat(301)) }],
      ["not a key line", "mine", { "SKILL.md": "---\nname: mine\ndescription: d\njust text\n---\n" }],
      ["folder name About", "About", { "SKILL.md": skillMd("About") }],
      ["folder name with a dot", "my.skill", { "SKILL.md": skillMd("my.skill") }],
      ["no SKILL.md", "mine", { "README.md": "x" }],
      ["a non-.md file", "mine", { "SKILL.md": skillMd("mine"), "run.sh": "echo" }],
      ["a hidden file", "mine", { "SKILL.md": skillMd("mine"), ".hidden.md": "x" }],
      ["a lowercase skill.md only", "mine", { "skill.md": skillMd("mine") }],
    ];
    for (const [label, folder, files] of cases) {
      const dir = await skillsDir({ [folder]: files });
      const error = await load(dir).catch((e: unknown) => e);
      expect(error, label).toBeInstanceOf(Error);
      expect((error as Error).message, label).toMatch(
        new RegExp(`^system skill ${folder.replace(".", "\\.")}: `),
      );
    }
  });

  it("exactly 300 characters of description and a version pass", async () => {
    const dir = await skillsDir({
      mine: { "SKILL.md": skillMd("mine", "x".repeat(300), "version: 1.2.3\n") },
    });
    const skills = await load(dir);
    expect(skills.listed()[0]?.description).toBe("x".repeat(300));
  });

  it("a subfolder inside a skill fails", async () => {
    const dir = await skillsDir({ mine: { "SKILL.md": skillMd("mine") } });
    await mkdir(path.join(dir, "mine", "nested"));
    await expect(load(dir)).rejects.toThrow(/^system skill mine: /);
  });

  it("a stray file at the top fails", async () => {
    const dir = await skillsDir({ mine: { "SKILL.md": skillMd("mine") }, "notes.md": "x" });
    await expect(load(dir)).rejects.toThrow(/^system skill notes\.md: /);
  });

  it("invalid UTF-8 fails", async () => {
    const dir = await skillsDir({
      mine: { "SKILL.md": skillMd("mine"), "bad.md": new Uint8Array([0x68, 0x69, 0xff, 0xfe]) },
    });
    await expect(load(dir)).rejects.toThrow(/^system skill mine: .*bad\.md/);
  });
});

describe("loadSystemSkills: versions", () => {
  it("version is the sha256 of the skill's files in name order", async () => {
    const files = { "SKILL.md": skillMd("mine"), "b.md": "bee\n", "a.md": "ay\n" };
    const reversed = { "a.md": "ay\n", "b.md": "bee\n", "SKILL.md": skillMd("mine") };
    const one = await load(await skillsDir({ mine: files }));
    const two = await load(await skillsDir({ mine: reversed }));
    const version = one.listed()[0]?.version;
    expect(version).toMatch(/^[0-9a-f]{64}$/);
    expect(two.listed()[0]?.version).toBe(version);
    expect(version).toBe(expectedVersion(files));

    const changed = await load(await skillsDir({ mine: { ...files, "b.md": "bee!" } }));
    expect(changed.listed()[0]?.version).not.toBe(version);

    const read = one.read("mine", "a.md");
    expect(read.ok && read.files).toEqual(["SKILL.md", "a.md", "b.md"]);
    expect(read.ok && read.text).toBe("ay\n");
  });

  it("listed skills are sorted by name and internal ones are left out", async () => {
    const dir = await skillsDir({
      zeta: { "SKILL.md": skillMd("zeta") },
      onboarding: { "SKILL.md": skillMd("onboarding", "Internal.") },
      alpha: { "SKILL.md": skillMd("alpha") },
    });
    const skills = await load(dir);
    expect(skills.listed().map((s) => s.name)).toEqual(["alpha", "zeta"]);
    expect(skills.internal("onboarding")?.text).toBe(skillMd("onboarding", "Internal."));
    expect(skills.read("onboarding")).toEqual({ ok: false, code: "skill_not_found" });
  });
});

describe("systemSkills()", () => {
  it("systemSkills() loads once", async () => {
    const first = systemSkills();
    const second = systemSkills();
    expect(second).toBe(first);
    const skills = await first;
    expect(skills.listed().map((s) => s.name)).toEqual(["about-ocw"]);
    expect(skills.internal("onboarding")).not.toBeNull();
  });
});
