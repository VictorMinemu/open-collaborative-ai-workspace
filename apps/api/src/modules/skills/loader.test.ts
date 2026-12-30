import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ASK_LIMITS,
  BUILTIN_TOOLS,
  SKILL_LIMITS,
  SkillFileName,
  SkillName,
  scanSkillVersion,
} from "@ocw/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { KNOWN_TOOLS as PLATFORM_TOOLS } from "./drift-rules";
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
    expect(listed.map((s) => s.name)).toEqual(["about-ocw", "ocw-memory"]);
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

  it("34-19: internal() also returns every file of the folder, sorted, so the API can splice a step file", async () => {
    const files = {
      "step.md": "8. **Step**.\n",
      "SKILL.md": skillMd("onboarding", "Internal."),
      "a-note.md": "note\n",
    };
    const skills = await load(await skillsDir({ onboarding: files }));
    const skill = skills.internal("onboarding");
    expect(skill?.text).toBe(files["SKILL.md"]);
    expect(skill?.version).toBe(expectedVersion(files));
    expect(skill?.files).toEqual([
      { name: "SKILL.md", text: files["SKILL.md"] },
      { name: "a-note.md", text: "note\n" },
      { name: "step.md", text: "8. **Step**.\n" },
    ]);
    expect(Object.isFrozen(skill?.files)).toBe(true);
    // The folder's other files stay unreadable through read(): only internal() reaches them.
    expect(skills.read("onboarding", "step.md")).toEqual({ ok: false, code: "skill_not_found" });
  });
});

describe("loadSystemSkills: pinned to the contracts (07.26-12, D-21, D-22)", () => {
  it("DEFAULT_SKILL_FILE_BYTES equals SKILL_LIMITS.fileBytes", () => {
    expect(DEFAULT_SKILL_FILE_BYTES).toBe(SKILL_LIMITS.fileBytes);
  });

  it("a frontmatter name that fails SkillName fails the load, naming the folder and never the file content", async () => {
    expect(SkillName.safeParse("About").success).toBe(false);
    const dir = await skillsDir({
      about: {
        "SKILL.md": "---\nname: About\ndescription: SECRET-DESCRIPTION-TEXT\n---\n# About\nSECRET-BODY\n",
      },
    });
    const error = await load(dir).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toMatch(/^system skill about: /);
    expect(message).toContain("name");
    expect(message).not.toContain("SECRET");
  });

  it("a name or file name the contracts accept loads, and one they refuse fails", async () => {
    const longest = `a${"b".repeat(63)}`;
    expect(SkillName.safeParse(longest).success).toBe(true);
    expect(SkillName.safeParse(`${longest}c`).success).toBe(false);
    const ok = await skillsDir({ [longest]: { "SKILL.md": skillMd(longest), "a.b-c_d.md": "x" } });
    const skills = await load(ok);
    expect(skills.listed().map((s) => s.name)).toEqual([longest]);
    const read = skills.read(longest, "a.b-c_d.md");
    expect(read.ok && SkillFileName.safeParse(read.file).success).toBe(true);

    const tooLong = `${longest}c`;
    const bad = await skillsDir({ [tooLong]: { "SKILL.md": skillMd(tooLong) } });
    await expect(load(bad)).rejects.toThrow(new RegExp(`^system skill ${tooLong}: `));
  });

  it("about-ocw and onboarding parse through the shared parser and keep their versionOf", async () => {
    // The shipped files are unchanged by the switch: the version is still the hash of their bytes.
    const skills = await loadSystemSkills({ maxFileBytes: DEFAULT_SKILL_FILE_BYTES });
    for (const name of ["about-ocw", "onboarding"]) {
      const files: Record<string, string> = {};
      for (const file of (await readdir(path.join(SHIPPED, name))).sort()) {
        files[file] = await readFile(path.join(SHIPPED, name, file), "utf8");
      }
      const version =
        name === "onboarding"
          ? skills.internal(name)?.version
          : skills.listed().find((s) => s.name === name)?.version;
      expect(version, name).toBe(expectedVersion(files));
    }

    // The shared parser (contracts `parseSkillFrontmatter`): a quoted value is read as YAML, a comment is skipped.
    const quoted = await load(
      await skillsDir({
        mine: { "SKILL.md": '---\n# a comment\nname: mine\ndescription: "A test: skill."\n---\n' },
      }),
    );
    expect(quoted.listed()[0]?.description).toBe("A test: skill.");

    // The system skills' strict rules stay: the store's optional keys are refused here.
    for (const extra of ["license: MIT\n", "compatibility: anything\n", "allowed-tools: ocw_send\n"]) {
      const dir = await skillsDir({ mine: { "SKILL.md": skillMd("mine", "d", extra) } });
      await expect(load(dir), extra).rejects.toThrow(/^system skill mine: SKILL\.md frontmatter is invalid/);
    }
    // A name the store refuses (a trailing dash) is refused here too.
    const dashed = await skillsDir({ "mine-": { "SKILL.md": skillMd("mine-") } });
    await expect(load(dashed)).rejects.toThrow(/^system skill mine-: /);
  });

  it("systemSkills()'s loader over an invalid folder throws, so a broken shipped skill fails boot", async () => {
    const dir = await skillsDir({ broken: { "SKILL.md": skillMd("Broken") } });
    await expect(loadSystemSkills({ dir, maxFileBytes: SKILL_LIMITS.fileBytes })).rejects.toThrow(
      /^system skill broken: /,
    );
  });
});

describe("systemSkills()", () => {
  it("systemSkills() loads once", async () => {
    const first = systemSkills();
    const second = systemSkills();
    expect(second).toBe(first);
    const skills = await first;
    expect(skills.listed().map((s) => s.name)).toEqual(["about-ocw", "ocw-memory"]);
    expect(skills.internal("onboarding")).not.toBeNull();
  });
});

// ---------------------------------------------------------------- Task 2: the shipped content

const SHIPPED = fileURLToPath(new URL("./system/", import.meta.url));

/** Tools the skills may name: today's built-ins plus the three this phase adds (plan 01 joins them to BUILTIN_TOOLS). */
const KNOWN_TOOLS = new Set<string>([
  ...Object.values(BUILTIN_TOOLS),
  "ocw_profile_propose",
  "ocw_skill_read",
  "ocw_connector_find",
]);

/** First path segments the shared chat Markdown keeps as in-app links (D-48). */
const APP_SEGMENTS = [
  "agent",
  "approvals",
  "bots",
  "chat",
  "hr",
  "memory",
  "mini-apps",
  "search",
  "settings",
  "skills",
  "teams",
  "work-zone",
];

async function shipped(): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  for (const skill of await readdir(SHIPPED)) {
    for (const file of await readdir(path.join(SHIPPED, skill))) {
      files.set(`${skill}/${file}`, await readFile(path.join(SHIPPED, skill, file), "utf8"));
    }
  }
  return files;
}

const text = async (key: string): Promise<string> => {
  const value = (await shipped()).get(key);
  if (value === undefined) throw new Error(`missing shipped file ${key}`);
  return value;
};

/** Root-relative paths: whole code spans and Markdown link targets that start with a single `/`. */
function rootPaths(markdown: string): string[] {
  const found: string[] = [];
  for (const m of markdown.matchAll(/`([^`\n]+)`/g)) {
    const span = m[1] as string;
    if (span.startsWith("/") && !span.startsWith("//")) found.push(span);
  }
  for (const m of markdown.matchAll(/\]\(([^)\s]*)\)/g)) found.push(m[1] as string);
  return found;
}

/** The body of a `## heading` section, up to the next `## ` heading. */
function section(markdown: string, heading: string): string {
  const start = markdown.indexOf(`\n## ${heading}\n`);
  if (start === -1) return "";
  const rest = markdown.slice(start + heading.length + 5);
  const end = rest.indexOf("\n## ");
  return end === -1 ? rest : rest.slice(0, end);
}

describe("shipped skill content (D-05, D-10, D-23, D-24)", () => {
  it("every shipped file is within the cap and every listed description is one sentence", async () => {
    const files = await shipped();
    expect([...files.keys()].sort()).toEqual([
      "about-ocw/SKILL.md",
      "about-ocw/where-to-find.md",
      "ocw-memory/SKILL.md",
      "onboarding/SKILL.md",
      "onboarding/whatsapp-step.md",
    ]);
    for (const [key, value] of files) {
      expect(Buffer.byteLength(value), key).toBeLessThanOrEqual(DEFAULT_SKILL_FILE_BYTES);
    }
    const skills = await loadSystemSkills({ maxFileBytes: DEFAULT_SKILL_FILE_BYTES });
    for (const { name, description } of skills.listed()) {
      expect(description.length, name).toBeGreaterThan(20);
      expect(description.length, name).toBeLessThanOrEqual(300);
      expect(description, name).toMatch(/^[A-Z][^\n]*\.$/);
      expect(description.slice(0, -1), name).not.toMatch(/[.!?](\s|$)/);
    }
  });

  it("every root-relative path in about-ocw is in backticks or a Markdown link and starts with an app segment", async () => {
    const files = await shipped();
    for (const key of ["about-ocw/SKILL.md", "about-ocw/where-to-find.md"]) {
      const markdown = files.get(key) as string;
      const paths = rootPaths(markdown);
      expect(paths.length, key).toBeGreaterThan(5);
      for (const p of paths) {
        expect(p, `${key}: ${p}`).toMatch(/^\/[^/]/);
        expect(p, `${key}: ${p}`).not.toMatch(/\s/);
        const segments = p.split(/[?#]/)[0]?.split("/").slice(1) ?? [];
        expect(APP_SEGMENTS, `${key}: ${p}`).toContain(segments[0]);
        for (const segment of segments) {
          expect(segment, `${key}: ${p}`).not.toBe("");
          if (/[<>{}‹›]/.test(segment)) expect(segment, `${key}: ${p}`).toBe("<agent-id>");
        }
      }
    }
    for (const [key, markdown] of files) {
      expect(markdown, key).not.toMatch(/https?:\/\/|file:|mailto:/i);
      expect(markdown, key).not.toMatch(/\/Users\/|\/home\/|[A-Za-z]:\\/);
      for (const m of markdown.matchAll(/\]\(([^)]*)\)/g)) expect(m[1], key).toMatch(/^\/[^/]/);
      // Chat commands are written in plain quotes, never as code, so no check mistakes them for pages.
      expect(markdown, key).not.toMatch(/`\/(profile|perfil|import|importar)`/);
    }
  });

  it("OCW-007: about-ocw promises no connector, key or consult tool: it says when each one is offered", async () => {
    const connectors = section(await text("about-ocw/SKILL.md"), "Connectors");
    for (const tool of ["ocw_connector_list", "ocw_connector_call", "ocw_http_request"])
      expect(connectors, tool).toContain(tool);
    expect(connectors).toContain("only in a turn where");
    expect(connectors).toContain("enabled for you");
    const others = section(await text("about-ocw/SKILL.md"), "Other agents");
    expect(others).toContain("ocw_consult_agent");
    expect(others).toContain("only in a channel");
  });

  it("ocw-memory saves without being asked, before outside content, and keeps the limits", async () => {
    const memory = await text("ocw-memory/SKILL.md");
    for (const tool of ["ocw_memory_save", "ocw_memory_write", "ocw_memory_propose", "ocw_memory_search"])
      expect(memory, tool).toContain(tool);
    expect(section(memory, "Save without being asked")).toContain("same turn");
    const outside = section(memory, "Save before you read outside content");
    expect(outside).toContain("Do not carry it to a later turn");
    expect(outside).toContain("only what the person states in the message you are answering");
    expect(section(memory, "Never save")).toMatch(/passwords/i);
    expect(memory).toContain("expectedVersion");
    expect(memory).toContain("PROFILE.md");
  });

  it("about-ocw names the Import page and the connector pages", async () => {
    const about = await text("about-ocw/SKILL.md");
    for (const p of [
      "/agent/<agent-id>/import",
      "/settings/connections",
      "/settings/keychain",
      "/settings/mcp-servers",
    ]) {
      expect(about, p).toContain(`\`${p}\``);
    }
    for (const heading of [
      "What Tandem is",
      "The Agent section",
      "Memory",
      "Automations and reminders",
      "Connectors",
      "Work Zone",
      "Sandbox and browser",
      "Teams",
      "What you cannot do",
    ]) {
      expect(section(about, heading), heading).not.toBe("");
    }
    expect(about).toContain("ocw_skill_read");
    expect(about).toContain("where-to-find.md");

    const map = await text("about-ocw/where-to-find.md");
    const rows = map
      .split("\n")
      .filter((line) => line.startsWith("|"))
      .slice(2);
    expect(map).toMatch(/\| If someone wants to… \| Send them to \|/);
    expect(rows.length).toBeGreaterThanOrEqual(15);
    for (const row of rows) expect(row.split("|").length, row).toBe(4);
  });

  it("33 D-02: the onboarding skill v2 names only platform tools and keeps the interview's rules", async () => {
    const onboarding = await text("onboarding/SKILL.md");
    expect(onboarding).toMatch(
      /^---\nname: onboarding\ndescription: Internal\. How to run the getting-to-know-you interview\.\nversion: 2\n---\n/,
    );
    for (const tool of [
      "ocw_profile_propose",
      "ocw_ask",
      "ocw_automation_propose",
      "ocw_reminder_create",
      "ocw_connector_find",
      "ocw_connect",
      "ocw_connector_list",
      "ocw_connector_call",
      "ocw_task_start",
      "ocw_task_continue",
      "ocw_task_finish",
      "ocw_skill_find",
    ]) {
      expect(onboarding, tool).toContain(`\`${tool}\``);
    }
    for (const token of onboarding.match(/ocw_[a-z_]+/g) ?? []) {
      expect(PLATFORM_TOOLS.has(token), token).toBe(true);
    }
    expect(onboarding).toContain("person_context");
    expect(onboarding).toContain("importPath");
    expect(onboarding).toContain("one at a time");
    expect(onboarding).toContain("at most fourteen");
    expect(onboarding).not.toContain("at most six");
    expect(onboarding).not.toContain("six questions");
    expect(Buffer.byteLength(onboarding)).toBeLessThanOrEqual(16_384);

    let headingAt = -1;
    for (const heading of [
      "Goal",
      "Start from what Tandem knows",
      "How to ask",
      "The flow",
      "Never ask",
      "A real request comes first",
      "The profile",
      "After Save",
      "Out of scope",
    ]) {
      const next = onboarding.indexOf(`\n## ${heading}\n`);
      expect(next, heading).toBeGreaterThan(headingAt);
      headingAt = next;
    }

    const profile = section(onboarding, "The profile");
    let at = -1;
    for (const heading of [
      "Who you are",
      "What you do",
      "People you work with",
      "Tools you use",
      "Goals",
      "How to talk to you",
      "How you write",
      "What I may do on my own",
      "What I always ask first",
      "When I reach out",
    ]) {
      const next = profile.indexOf(heading, at + 1);
      expect(next, heading).toBeGreaterThan(at);
      at = next;
    }
    expect(profile).toContain("Keep the whole profile under 6 KB");

    const never = section(onboarding, "Never ask");
    for (const word of ["health", "pay", "documents", "passwords"]) expect(never, word).toContain(word);
    expect(section(onboarding, "A real request comes first")).not.toBe("");

    // Negative: Phase 34 adds the messaging step; style and check-ins are now confirmed steps, not bans.
    expect(onboarding.toLowerCase()).not.toContain("whatsapp");
    expect(onboarding).not.toContain("imitate their writing style");
    expect(onboarding).not.toContain("schedule check-ins");
  });

  it("33 D-02: the flow runs expectations, tools, connect, read, hypotheses, day-to-day, voice and the last questions", async () => {
    const flow = section(await text("onboarding/SKILL.md"), "The flow");
    const markers = [
      "**Expectations**",
      "**Tools first**",
      "**Connect what they named**",
      "**Read, with the stated scope only**",
      "**Hypotheses**",
      "**Day-to-day**",
      "**Voice per channel and audience**",
      "**Last questions**",
    ];
    const starts = markers.map((marker) => flow.indexOf(marker));
    for (const [i, marker] of markers.entries()) {
      expect(starts[i], marker).toBeGreaterThan(i === 0 ? -1 : (starts[i - 1] as number));
    }
    const step = (marker: string): string => {
      const i = markers.indexOf(marker);
      return flow.slice(starts[i], i + 1 < markers.length ? starts[i + 1] : undefined);
    };

    expect(step("**Tools first**")).toContain("Never assume Google or Microsoft");
    const connect = step("**Connect what they named**");
    for (const word of [
      "`ocw_connect`",
      "one sign-in per provider",
      "I'd rather just answer questions",
      "Prefiero solo preguntas",
    ]) {
      expect(connect, word).toContain(word);
    }
    const read = step("**Read, with the stated scope only**");
    for (const word of [
      "sent",
      "30 days",
      "4 weeks",
      "2 weeks ahead",
      "titles",
      "Never store raw content",
      "`ocw_task_start`",
    ]) {
      expect(read, word).toContain(word);
    }
    const voice = step("**Voice per channel and audience**");
    for (const word of ["channel", "audience", "sample sentence", "never quote"])
      expect(voice, word).toContain(word);
    const last = step("**Last questions**");
    for (const word of [
      "Send on my behalf",
      "Contact clients",
      "Share files",
      "Merge or deploy",
      "Spend money",
      "Accept or move meetings",
      "ask first",
      "Daily digest at",
      "Urgent only",
      "When I spot a request",
      "Never",
      "urgent",
      "quiet hours",
    ]) {
      expect(last, word).toContain(word);
    }
  });

  it("33 D-02: after Save, one real result, at most three follow-ups, then ocw_skill_find once, then the day-7 check-in", async () => {
    const after = section(await text("onboarding/SKILL.md"), "After Save");
    let at = -1;
    for (const word of ["one real result", "at most three", "`ocw_skill_find`", "day-7"]) {
      const next = after.indexOf(word);
      expect(next, word).toBeGreaterThan(at);
      at = next;
    }
    for (const word of [
      "`roleHint`",
      "Everyday work",
      "once",
      "launcher",
      "outside content",
      "plain message",
      "`ocw_ask`",
    ]) {
      expect(after, word).toContain(word);
    }
  });

  it("33 WR-03: during the interview, what the person says goes into the profile card, never silently into memory", async () => {
    const onboarding = await text("onboarding/SKILL.md");
    const goal = section(onboarding, "Goal");
    for (const word of ["During the interview", "`ocw_memory_save`", "`ocw_memory_write`", "profile card"]) {
      expect(goal, word).toContain(word);
    }
    // The ocw-memory rule still holds outside the interview, and after Save.
    expect(goal).toContain("After Save");
  });

  it("33 WR-04: ocw_ask takes one answer, so the boundaries are an open question; option counts match ASK_LIMITS", async () => {
    const onboarding = await text("onboarding/SKILL.md");
    const ask = section(onboarding, "How to ask");
    expect(ASK_LIMITS.optionsMax).toBe(6);
    expect(ask).toContain("two to six options");
    expect(ask).toContain("one answer");
    expect(onboarding).not.toContain("two to five options");
    const flow = section(onboarding, "The flow");
    const last = flow.slice(flow.indexOf("**Last questions**"));
    const boundaries = last.slice(0, last.indexOf("When you may write to them unprompted"));
    expect(boundaries).not.toContain("`ocw_ask`");
    expect(boundaries).toContain("open question");
    expect(boundaries).toContain("for example");
  });

  it("35 D-19: long, spoken-style answers are welcome; the skill never names how the person produces them", async () => {
    const onboarding = await text("onboarding/SKILL.md");
    const ask = section(onboarding, "How to ask");
    expect(ask).toMatch(/^- Long, spoken-style answers are welcome/m);
    expect(ask).toContain("Every question can be skipped");
    // The skill cannot know whether the person has dictation, so it never mentions the input method.
    const step = await text("onboarding/whatsapp-step.md");
    for (const body of [onboarding, step]) expect(body).not.toMatch(/dictat|micro(phone|fono)|\baudio\b/i);
  });

  it("33 WR-05: the read scope is the agent's own guidance; the skill does not claim the platform narrows it", async () => {
    const flow = section(await text("onboarding/SKILL.md"), "The flow");
    const read = flow.slice(
      flow.indexOf("**Read, with the stated scope only**"),
      flow.indexOf("**Hypotheses**"),
    );
    for (const word of ["the connector tools do not narrow", "received mail", "your own care"]) {
      expect(read, word).toContain(word);
    }
  });

  it("33 WR-08: the profile section says a section's text has no line starting with ## (use ### or plain lines)", async () => {
    const profile = section(await text("onboarding/SKILL.md"), "The profile");
    expect(profile).toContain("No line of a section may start with `## `");
    expect(profile).toContain("`###`");
  });

  it("33 WR-09: the interview always asks about another assistant and offers the Import page (the 07.26 step)", async () => {
    const flow = section(await text("onboarding/SKILL.md"), "The flow");
    const tools = flow.slice(flow.indexOf("**Tools first**"), flow.indexOf("**Connect what they named**"));
    for (const word of [
      "another assistant",
      "`ocw_ask`",
      "IDEM",
      "ChatGPT",
      "Claude",
      "No",
      "`importPath`",
    ]) {
      expect(tools, word).toContain(word);
    }
    expect(tools).toContain("Never build that link yourself");
  });

  it("34-19 D-05: whatsapp-step.md is one step 8 item the scan accepts, with the risk, the card and no quoting", async () => {
    const step = await text("onboarding/whatsapp-step.md");
    expect(step.startsWith("8. **WhatsApp**.")).toBe(true);
    expect(step.endsWith("\n")).toBe(true);
    // One list item: every later line is a continuation (indented) of it.
    for (const line of step.split("\n").slice(1, -1)) expect(line, line).toMatch(/^ {3}\S/);
    expect(
      scanSkillVersion([{ path: "whatsapp-step.md", kind: "text", text: step }], {
        knownOcwTools: [...PLATFORM_TOOLS],
      }),
    ).toEqual([]);
    for (const word of [
      "`ocw_whatsapp_draft`",
      "`offer_link`",
      "already linked",
      "`ocw_whatsapp_read`",
      "`chats`",
      "`names`",
      "`propose_chats`",
      "chats they pick",
      "recommended",
      "all chats",
      "none for now",
      "WhatsApp Web",
      "may restrict the number",
      "reading only is lower risk than sending",
      "never ask for their phone number",
      "their own sent messages",
      "same way as step 7",
      "never quote a message",
      "plain message",
      "new turn and before reading anything else",
      "`ocw_automation_propose`",
      '`source: "personal_whatsapp"`',
      "every 10 minutes",
      "WhatsApp page",
      "Raw messages never go into memory",
    ]) {
      expect(step, word).toContain(word);
    }
    for (const token of step.match(/ocw_[a-z_]+/g) ?? []) expect(PLATFORM_TOOLS.has(token), token).toBe(true);
    // Spliced into the interview, the skill text stays within the onboarding skill's cap.
    const onboarding = await text("onboarding/SKILL.md");
    expect(Buffer.byteLength(onboarding) + Buffer.byteLength(step)).toBeLessThanOrEqual(16_384);
  });

  it("D-27: about-ocw has a Skills section before What you cannot do, naming /skills and ocw_skill_find", async () => {
    const about = await text("about-ocw/SKILL.md");
    const skills = section(about, "Skills");
    for (const word of ["`ocw_skill_find`", "`/skills`", "Install pack", "Undo", "Not now", "once"]) {
      expect(skills, word).toContain(word);
    }
    expect(about.indexOf("\n## Skills\n")).toBeLessThan(about.indexOf("\n## What you cannot do\n"));
    expect(about.indexOf("\n## Skills\n")).toBeGreaterThan(-1);
  });

  it("every ocw_ token in the shipped skills is a full, known tool name", async () => {
    const files = await shipped();
    for (const [key, markdown] of files) {
      for (const m of markdown.matchAll(/ocw_[A-Za-z0-9_]*\*?/g)) {
        const token = m[0];
        expect(token, `${key}: ${token}`).toMatch(/^ocw_[a-z]+(_[a-z]+)*$/);
        expect(KNOWN_TOOLS.has(token), `${key}: ${token}`).toBe(true);
      }
    }
  });
});
