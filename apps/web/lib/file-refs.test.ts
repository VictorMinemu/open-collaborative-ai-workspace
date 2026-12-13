import { describe, expect, it } from "vitest";
import {
  decodeFileRoute,
  encodeFileRoute,
  FILE_ROOT_KEYS,
  type FileLocator,
  fileInPath,
  filesPath,
  isValidFileRef,
  locatorKey,
  parseSkillFileRef,
  REF_MAX_CHARS,
  type SkillFileLocator,
  skillFileRef,
} from "./file-refs";

/**
 * 07.25-11 Task 2 (D-01, D-24; UI-SPEC § Routes, R1; T-0725-11-T): every file has one URL made of ids and root-relative
 * paths only, and every ref read back from a URL or storage is validated (the server stays the authority on reads).
 */

const BOT = "01a11635-d6e7-7c87-9f17-0000000000b1";
const ID = "01a11635-d6e7-7c87-9f17-0000000000f1";
const SCOPE = "01a11635-d6e7-7c87-9f17-0000000000a1";

describe("isValidFileRef", () => {
  it("a sandbox path with .. or a leading / is refused", () => {
    expect(isValidFileRef("sandbox", "../etc/passwd")).toBe(false);
    expect(isValidFileRef("sandbox", "reports/../../etc")).toBe(false);
    expect(isValidFileRef("sandbox", "/workspace/a")).toBe(false);
    expect(isValidFileRef("sandbox", "a//b")).toBe(false);
    expect(isValidFileRef("sandbox", "a\\b")).toBe(false);
    expect(isValidFileRef("sandbox", "./a")).toBe(false);
    expect(isValidFileRef("sandbox", "")).toBe(false);
    expect(isValidFileRef("sandbox", "/")).toBe(false);
    expect(isValidFileRef("sandbox", "a".repeat(REF_MAX_CHARS + 1))).toBe(false);
    expect(isValidFileRef("sandbox", "a".repeat(REF_MAX_CHARS))).toBe(true);
    expect(isValidFileRef("sandbox", "reports/q3.md")).toBe(true);
    expect(isValidFileRef("sandbox", "reports/")).toBe(true);
    expect(isValidFileRef("sandbox", "reports//")).toBe(false);
  });

  it("memory refs are <scopeId>/<path> with memory's own path rules", () => {
    expect(isValidFileRef("memory", `${SCOPE}/notes/a.md`)).toBe(true);
    expect(isValidFileRef("memory", `${SCOPE}/MEMORY.md`)).toBe(true);
    expect(isValidFileRef("memory", `${SCOPE}/notes/`)).toBe(true);
    expect(isValidFileRef("memory", `${SCOPE}/`)).toBe(true);
    expect(isValidFileRef("memory", `${SCOPE}/notes/a.txt`)).toBe(false);
    expect(isValidFileRef("memory", `${SCOPE}/../a.md`)).toBe(false);
    expect(isValidFileRef("memory", `${SCOPE}`)).toBe(false);
    expect(isValidFileRef("memory", "not-a-uuid/a.md")).toBe(false);
    expect(isValidFileRef("memory", `/${SCOPE}/a.md`)).toBe(false);
    expect(isValidFileRef("memory", `${SCOPE}/a%20b.md`)).toBe(false);
  });

  it("attachment refs are ids; saved refs are ids or /-ended folders", () => {
    expect(isValidFileRef("attachment", ID)).toBe(true);
    expect(isValidFileRef("attachment", "x")).toBe(false);
    expect(isValidFileRef("attachment", `${ID}/`)).toBe(false);
    expect(isValidFileRef("saved", ID)).toBe(true);
    expect(isValidFileRef("saved", "contracts/2026/")).toBe(true);
    expect(isValidFileRef("saved", "contracts/2026")).toBe(false);
    expect(isValidFileRef("saved", "contracts/../")).toBe(false);
    expect(isValidFileRef("saved", "./")).toBe(false);
    expect(isValidFileRef("saved", "/a/")).toBe(false);
    expect(isValidFileRef("saved", "a\\b/")).toBe(false);
    expect(isValidFileRef("saved", "a\u0007/")).toBe(false);
    expect(isValidFileRef("saved", "/")).toBe(false);
  });

  it("refuses unknown roots and non-strings", () => {
    expect(isValidFileRef("secrets", ID)).toBe(false);
    expect(isValidFileRef("sandbox", 42)).toBe(false);
    expect(isValidFileRef("sandbox", null)).toBe(false);
    expect(FILE_ROOT_KEYS).toEqual(["memory", "sandbox", "attachment", "saved"]);
  });
});

describe("encodeFileRoute / decodeFileRoute", () => {
  const roundTrip = (locator: FileLocator, folder: boolean) => {
    const route = encodeFileRoute(locator);
    expect(decodeFileRoute(BOT, route.root, route.ref)).toEqual({ root: locator.root, locator, folder });
  };

  it("uploads/<id>, saved/<id> and saved/<folder…>/ round-trip", () => {
    expect(encodeFileRoute({ root: "attachment", agentId: BOT, ref: ID })).toEqual({
      root: "uploads",
      ref: [ID],
    });
    expect(decodeFileRoute(BOT, "uploads", [ID])).toEqual({
      root: "attachment",
      locator: { root: "attachment", agentId: BOT, ref: ID },
      folder: false,
    });
    roundTrip({ root: "attachment", agentId: BOT, ref: ID }, false);
    roundTrip({ root: "saved", agentId: BOT, ref: ID }, false);
    expect(encodeFileRoute({ root: "saved", agentId: BOT, ref: "contracts/2026/" })).toEqual({
      root: "saved",
      ref: ["contracts", "2026", ""],
    });
    roundTrip({ root: "saved", agentId: BOT, ref: "contracts/2026/" }, true);
    roundTrip({ root: "memory", agentId: BOT, ref: `${SCOPE}/notes/a.md` }, false);
    roundTrip({ root: "memory", agentId: BOT, ref: `${SCOPE}/notes/` }, true);
    roundTrip({ root: "sandbox", agentId: BOT, ref: "reports/q3 final.md" }, false);
    roundTrip({ root: "sandbox", agentId: BOT, ref: "reports/" }, true);
  });

  it("builds the Files paths, each segment encoded", () => {
    expect(filesPath(BOT)).toBe(`/agent/${BOT}/files`);
    expect(filesPath(BOT, "attachment")).toBe(`/agent/${BOT}/files/uploads`);
    expect(filesPath(BOT, "attachment", ID)).toBe(`/agent/${BOT}/files/uploads/${ID}`);
    expect(filesPath(BOT, "saved", ID)).toBe(`/agent/${BOT}/files/saved/${ID}`);
    expect(filesPath(BOT, "saved", "contracts/2026/")).toBe(`/agent/${BOT}/files/saved/contracts/2026/`);
    expect(filesPath(BOT, "sandbox", "reports/q3 final.md")).toBe(
      `/agent/${BOT}/files/sandbox/reports/q3%20final.md`,
    );
    expect(filesPath(BOT, "sandbox", "a#b?c.md")).toBe(`/agent/${BOT}/files/sandbox/a%23b%3Fc.md`);
    expect(filesPath(BOT, "memory", `${SCOPE}/notes/a.md`)).toBe(
      `/agent/${BOT}/files/memory/${SCOPE}/notes/a.md`,
    );
  });

  it("an unknown root is null", () => {
    expect(decodeFileRoute(BOT, "secrets", [])).toBeNull();
    expect(decodeFileRoute(BOT, "attachment", [ID])).toBeNull();
    expect(decodeFileRoute(BOT, "memory", ["not-a-uuid", "a.md"])).toBeNull();
    expect(decodeFileRoute(BOT, "memory", [SCOPE, "notes", "a.txt"])).toBeNull();
    expect(decodeFileRoute(BOT, "uploads", ["x"])).toBeNull();
    expect(decodeFileRoute(BOT, "uploads", [ID, "extra"])).toBeNull();
    expect(decodeFileRoute(BOT, "sandbox", ["..", "etc"])).toBeNull();
    expect(decodeFileRoute(BOT, "saved", ["contracts", "2026"])).toBeNull();
    expect(decodeFileRoute(BOT, null, ["x"])).toBeNull();
    expect(decodeFileRoute("not-a-bot", "uploads", [ID])).toBeNull();
  });

  it("the Files home and a bare root name no file", () => {
    expect(decodeFileRoute(BOT, null, [])).toEqual({ root: null, locator: null, folder: null });
    expect(decodeFileRoute(BOT, "uploads", [])).toEqual({ root: "attachment", locator: null, folder: null });
    expect(decodeFileRoute(BOT, "sandbox", [])).toEqual({ root: "sandbox", locator: null, folder: null });
  });
});

describe("locatorKey and fileInPath", () => {
  const a: FileLocator = { root: "sandbox", agentId: BOT, ref: "reports/q3.md" };

  it("is equal for equal locators and differs per root, agent and ref", () => {
    expect(locatorKey(a)).toBe(locatorKey({ ...a }));
    expect(locatorKey(a)).toBe(locatorKey({ ...a, agentId: BOT.toUpperCase() }));
    expect(locatorKey(a)).not.toBe(locatorKey({ ...a, ref: "reports/q4.md" }));
    expect(locatorKey(a)).not.toBe(locatorKey({ ...a, agentId: ID }));
    expect(locatorKey(a)).not.toBe(locatorKey({ ...a, agentId: null }));
    expect(locatorKey({ root: "saved", agentId: BOT, ref: ID })).not.toBe(
      locatorKey({ root: "attachment", agentId: BOT, ref: ID }),
    );
    expect(locatorKey({ root: "saved", agentId: BOT, ref: ID })).toBe(
      locatorKey({ root: "saved", agentId: BOT, ref: ID.toUpperCase() }),
    );
  });

  it("fileInPath reads the Files URL of a file, and nothing else", () => {
    expect(fileInPath(`/agent/${BOT}/files/sandbox/reports/q3.md`)).toEqual(a);
    expect(fileInPath(`/agent/${BOT}/files/sandbox/reports/q3%20final.md`)).toEqual({
      ...a,
      ref: "reports/q3 final.md",
    });
    expect(fileInPath(`/agent/${BOT}/files/uploads/${ID}`)).toEqual({
      root: "attachment",
      agentId: BOT,
      ref: ID,
    });
    expect(fileInPath(`/agent/${BOT}/files/saved/contracts/`)).toEqual({
      root: "saved",
      agentId: BOT,
      ref: "contracts/",
    });
    expect(fileInPath(`/agent/${BOT}/files`)).toBeNull();
    expect(fileInPath(`/agent/${BOT}/files/sandbox`)).toBeNull();
    expect(fileInPath(`/agent/${BOT}/c/${ID}`)).toBeNull();
    expect(fileInPath(`/chat/dm/${ID}`)).toBeNull();
    expect(fileInPath(`/agent/${BOT}/files/sandbox/%E0%A4%A`)).toBeNull();
    expect(fileInPath(`/agent/${BOT}/files/sandbox/..%2Fetc`)).toBeNull();
  });
});

/**
 * 07.27-09 Task 1 (UI-SPEC R6; T-0727-09-T): a skill file is named `<skillId>/<seq|working>/<relPath>`. The path follows
 * the store's SkillPath rule (at most 4 folders, segments `^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$`), so nothing outside the
 * skill can be named. The `skill` root is a viewer root, never a Files root: no Files URL decodes to it.
 */
describe("the skill locator", () => {
  const SKILL = "01a11635-d6e7-7c87-9f17-0000000000c1";

  it("a `skill` locator `<id>/<seq|working>/<relPath>` validates relative paths and refuses `..`", () => {
    expect(isValidFileRef("skill", `${SKILL}/3/SKILL.md`)).toBe(true);
    expect(isValidFileRef("skill", `${SKILL}/working/references/guide.md`)).toBe(true);
    expect(isValidFileRef("skill", `${SKILL}/1/scripts/a/b/c/run.sh`)).toBe(true);
    expect(isValidFileRef("skill", `${SKILL.toUpperCase()}/12/a_b-c.d.txt`)).toBe(true);
    expect(isValidFileRef("skill", `${SKILL}/999999999/SKILL.md`)).toBe(true);

    expect(isValidFileRef("skill", `${SKILL}/0/SKILL.md`)).toBe(false);
    expect(isValidFileRef("skill", `${SKILL}/-1/x`)).toBe(false);
    expect(isValidFileRef("skill", `${SKILL}/03/x`)).toBe(false);
    expect(isValidFileRef("skill", `${SKILL}/1000000000/x`)).toBe(false);
    expect(isValidFileRef("skill", `${SKILL}/latest/x`)).toBe(false);
    expect(isValidFileRef("skill", `${SKILL}/Working/x`)).toBe(false);
    expect(isValidFileRef("skill", `${SKILL}/1/../x`)).toBe(false);
    expect(isValidFileRef("skill", `${SKILL}/1/a/../../x`)).toBe(false);
    expect(isValidFileRef("skill", `${SKILL}/1/./x`)).toBe(false);
    expect(isValidFileRef("skill", `${SKILL}/1//x`)).toBe(false);
    expect(isValidFileRef("skill", `${SKILL}/1/.hidden`)).toBe(false);
    expect(isValidFileRef("skill", `${SKILL}/1/a/.git/config`)).toBe(false);
    expect(isValidFileRef("skill", `${SKILL}/1/a\\b`)).toBe(false);
    expect(isValidFileRef("skill", `${SKILL}/1/a b.md`)).toBe(false);
    expect(isValidFileRef("skill", `${SKILL}/1/`)).toBe(false);
    expect(isValidFileRef("skill", `${SKILL}/1/references/`)).toBe(false);
    expect(isValidFileRef("skill", `${SKILL}/1`)).toBe(false);
    expect(isValidFileRef("skill", `${SKILL}/1/a/b/c/d/e/f.md`)).toBe(false);
    expect(isValidFileRef("skill", `${SKILL}/1/a/b/c/d/e.md`)).toBe(true); // 4 folders: the deepest allowed
    expect(isValidFileRef("skill", `${SKILL}/1/${"a".repeat(101)}`)).toBe(false);
    expect(isValidFileRef("skill", `${SKILL}/1/${"a".repeat(100)}`)).toBe(true);
    expect(isValidFileRef("skill", `/${SKILL}/1/x`)).toBe(false);
    expect(isValidFileRef("skill", "not-a-uuid/1/x")).toBe(false);
    expect(isValidFileRef("skill", `${SKILL}/1/x\u0000`)).toBe(false);
    expect(isValidFileRef("skill", `${SKILL}/1/${"a".repeat(REF_MAX_CHARS)}`)).toBe(false);
    expect(isValidFileRef("skill", 42)).toBe(false);
  });

  it("parseSkillFileRef and skillFileRef round-trip, the id lowercased", () => {
    expect(skillFileRef(SKILL.toUpperCase(), 3, "SKILL.md")).toBe(`${SKILL}/3/SKILL.md`);
    expect(skillFileRef(SKILL, "working", "references/guide.md")).toBe(
      `${SKILL}/working/references/guide.md`,
    );
    expect(parseSkillFileRef(`${SKILL.toUpperCase()}/3/SKILL.md`)).toEqual({
      skillId: SKILL,
      version: 3,
      path: "SKILL.md",
    });
    expect(parseSkillFileRef(skillFileRef(SKILL, "working", "a/b.md"))).toEqual({
      skillId: SKILL,
      version: "working",
      path: "a/b.md",
    });
    expect(parseSkillFileRef(`${SKILL}/1/../x`)).toBeNull();
    expect(parseSkillFileRef(`${SKILL}/0/x`)).toBeNull();
    expect(parseSkillFileRef("x")).toBeNull();
  });

  it("the skill root never becomes a Files root or a Files URL", () => {
    expect(FILE_ROOT_KEYS).toEqual(["memory", "sandbox", "attachment", "saved"]);
    expect(decodeFileRoute(BOT, "skill", [SKILL, "1", "SKILL.md"])).toBeNull();
    expect(fileInPath(`/agent/${BOT}/files/skill/${SKILL}/1/SKILL.md`)).toBeNull();
  });

  it("locatorKey names a skill file once (id case-insensitive, path case-sensitive)", () => {
    const loc: SkillFileLocator = { root: "skill", agentId: null, ref: `${SKILL}/1/SKILL.md` };
    expect(locatorKey(loc)).toBe(locatorKey({ ...loc, ref: `${SKILL.toUpperCase()}/1/SKILL.md` }));
    expect(locatorKey(loc)).not.toBe(locatorKey({ ...loc, ref: `${SKILL}/1/skill.md` }));
    expect(locatorKey(loc)).not.toBe(locatorKey({ ...loc, ref: `${SKILL}/working/SKILL.md` }));
    expect(locatorKey(loc)).not.toBe(
      locatorKey({ root: "sandbox", agentId: null, ref: `${SKILL}/1/SKILL.md` }),
    );
  });
});
