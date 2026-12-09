import { describe, expect, it } from "vitest";
import {
  CloneUrl,
  checkCloneUrlShape,
  FOLDER_SLUG_MAX,
  FolderSlug,
  folderSlug,
  folderSlugBase,
  withFolderSuffix,
} from "./work-projects";

const WINDOWS_DEVICE_NAMES = [
  "con",
  "prn",
  "aux",
  "nul",
  ...Array.from({ length: 9 }, (_, i) => `com${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `lpt${i + 1}`),
];

/** A small deterministic generator, so the hostile-name table is the same on every run. */
function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
}

const HOSTILE_PIECES = [
  ".",
  "..",
  "/",
  "\\",
  "~",
  " ",
  "-",
  "_",
  ":",
  "C:\\",
  "\u0000",
  "\n",
  "é",
  "Ｓ",
  "ſ",
  "İ",
  "ß",
  "🎉",
  "👩‍💻",
  "\u0301",
  "CON",
  "nul",
  "lpt1",
  ".git",
  "a",
  "Z",
  "7",
  "Crème",
  "日本",
  "\u202e",
];

function hostileName(next: () => number): string {
  const parts = 1 + Math.floor(next() * 12);
  let out = "";
  for (let i = 0; i < parts; i++) out += HOSTILE_PIECES[Math.floor(next() * HOSTILE_PIECES.length)] ?? "";
  if (next() < 0.1) out = out.repeat(40);
  return out;
}

describe("folderSlug (D-04, UI-SPEC R5)", () => {
  it.each([
    ["Spring campaign", "spring-campaign"],
    ["Ｓpring", "spring"],
    ["éé", "ee"],
    ["Crème Brûlée!!", "creme-brulee"],
    ["🎉", "project"],
    ["../x", "x"],
    ["/etc", "etc"],
    ["C:\\x", "c-x"],
    [".git", "git"],
    ["..", "project"],
    ["con", "con-1"],
    ["CON", "con-1"],
    ["nul", "nul-1"],
    ["COM9", "com9-1"],
    ["LPT9.txt", "lpt9-txt"],
    ["com10", "com10"],
    ["  --Hello__World--  ", "hello-world"],
  ])("%j → %j", (name, slug) => {
    expect(folderSlug(name)).toBe(slug);
    expect(FolderSlug.safeParse(slug).success).toBe(true);
  });

  it("folderSlugBase is empty when nothing usable is left; folderSlug falls back to project", () => {
    expect(folderSlugBase("🎉")).toBe("");
    expect(folderSlugBase("...///")).toBe("");
    expect(folderSlugBase("")).toBe("");
    expect(folderSlug("")).toBe("project");
  });

  it("cuts a long name to 64 characters with no trailing dash", () => {
    const long = `${"a".repeat(63)} ${"b".repeat(236)}`;
    const slug = folderSlug(long);
    expect(slug).toHaveLength(63);
    expect(slug.endsWith("-")).toBe(false);
    const plain = folderSlug("x".repeat(300));
    expect(plain).toHaveLength(FOLDER_SLUG_MAX);
    expect(FolderSlug.safeParse(plain).success).toBe(true);
  });

  it("every output of a 200-case hostile table matches the grammar and is never reserved", () => {
    const next = lcg(0x07_22_02);
    for (let i = 0; i < 200; i++) {
      const name = hostileName(next);
      const slug = folderSlug(name);
      expect(FolderSlug.safeParse(slug).success, `${JSON.stringify(name)} → ${slug}`).toBe(true);
      expect(slug.length).toBeLessThanOrEqual(FOLDER_SLUG_MAX);
      expect(WINDOWS_DEVICE_NAMES).not.toContain(slug);
      expect(slug).not.toMatch(/[./\\]/);
    }
  });

  it("FolderSlug refuses dots, separators, hidden, reserved shapes and long values", () => {
    for (const bad of [
      "",
      ".",
      "..",
      ".git",
      "-a",
      "a-",
      "A",
      "a/b",
      "a\\b",
      "/a",
      "a b",
      "é",
      "x".repeat(65),
    ]) {
      expect(FolderSlug.safeParse(bad).success, bad).toBe(false);
    }
    expect(FolderSlug.safeParse("a").success).toBe(true);
    expect(FolderSlug.safeParse("x".repeat(64)).success).toBe(true);
  });
});

describe("withFolderSuffix", () => {
  it("adds -n to a short slug", () => {
    expect(withFolderSuffix("spring-campaign", 2)).toBe("spring-campaign-2");
  });

  it("cuts the base so the result stays within 64 characters", () => {
    const base = "a".repeat(64);
    const suffixed = withFolderSuffix(base, 12);
    expect(suffixed).toBe(`${"a".repeat(61)}-12`);
    expect(suffixed).toHaveLength(64);
    expect(FolderSlug.safeParse(suffixed).success).toBe(true);
  });

  it("re-trims a dash left at the cut", () => {
    const base = `${"a".repeat(60)}-bcd`;
    expect(withFolderSuffix(base, 12)).toBe(`${"a".repeat(60)}-12`);
  });

  it("refuses a suffix below 2, a non-integer and a slug outside the grammar", () => {
    expect(() => withFolderSuffix("a", 1)).toThrow(RangeError);
    expect(() => withFolderSuffix("a", 2.5)).toThrow(RangeError);
    expect(() => withFolderSuffix("../a", 2)).toThrow(RangeError);
  });
});

describe("checkCloneUrlShape (D-06, principle 8)", () => {
  it("accepts an https repository URL and splits it", () => {
    expect(checkCloneUrlShape("https://github.com/acme/site")).toEqual({
      ok: true,
      host: "github.com",
      port: 443,
      ownerRepo: "acme/site",
      repoName: "site",
    });
  });

  it("strips .git and a trailing slash, lowercases the host and drops its trailing dot", () => {
    expect(checkCloneUrlShape("https://GitHub.com./acme/site.git")).toEqual({
      ok: true,
      host: "github.com",
      port: 443,
      ownerRepo: "acme/site",
      repoName: "site",
    });
    const slash = checkCloneUrlShape("https://gitlab.com/group/sub/app/");
    expect(slash).toMatchObject({ ok: true, ownerRepo: "group/sub/app", repoName: "app" });
  });

  it("keeps a non-default port for the host policy to decide", () => {
    expect(checkCloneUrlShape("https://github.com:8443/a/b")).toMatchObject({ ok: true, port: 8443 });
    expect(checkCloneUrlShape("https://github.com:443/a/b")).toMatchObject({ ok: true, port: 443 });
  });

  it.each([
    ["http://github.com/a/b", "https_only"],
    ["ssh://git@github.com/a/b", "https_only"],
    ["file:///etc/passwd", "https_only"],
    ["https://u:p@github.com/a/b", "credentials_in_url"],
    ["https://token@github.com/a/b", "credentials_in_url"],
    ["https://@github.com/a/b", "credentials_in_url"],
    ["https://github.com/a/b?x=1", "query_not_allowed"],
    ["https://github.com/a/b?", "query_not_allowed"],
    ["https://github.com/a/b#f", "query_not_allowed"],
    ["https://github.com/a/b#", "query_not_allowed"],
    ["git@github.com:a/b", "invalid"],
    ["not a url", "invalid"],
    ["", "invalid"],
    ["https://github.com", "invalid"],
    ["https://github.com/acme", "invalid"],
    ["https://github.com/acme/.git", "invalid"],
    ["https://github.com/a%2Fb/c", "invalid"],
    ["https://github.com/a//b", "invalid"],
    ["https://github.com/a/b\\c", "invalid"],
    [" https://github.com/a/b", "invalid"],
    ["https://github.com/a/b\n", "invalid"],
    ["https://git\thub.com/a/b", "invalid"],
    ["https://gïthub.com/a/b", "invalid"],
    [`https://github.com/a/${"b".repeat(2100)}`, "invalid"],
  ])("%j → %s, without repeating the URL", (raw, reason) => {
    const result = checkCloneUrlShape(raw);
    expect(result).toEqual({ ok: false, reason });
  });

  it("CloneUrl accepts only what the shape check accepts", () => {
    expect(CloneUrl.safeParse("https://github.com/acme/site").success).toBe(true);
    expect(CloneUrl.safeParse("https://token@github.com/a/b").success).toBe(false);
    expect(CloneUrl.safeParse("http://github.com/a/b").success).toBe(false);
  });

  it("a CloneUrl refusal never carries the URL", () => {
    const secret = "https://ghp_supersecret@github.com/a/b";
    const parsed = CloneUrl.safeParse(secret);
    expect(parsed.success).toBe(false);
    expect(JSON.stringify(parsed.error?.issues)).not.toContain("supersecret");
  });
});
