import { describe, expect, it } from "vitest";
import { FORGE_KINDS, forgeArchiveUrl, skillImportHost } from "./forge";

/**
 * 07.27-16 Task 1 (D-29, D-50; T-0727-16-S): the fixed forge table. Every allowed forge maps a repository URL to its
 * archive URL; nothing else ever produces a URL, and nothing is built from a redirect.
 */

const NONE: ReadonlyMap<string, string> = new Map();
const TEST_ORIGINS: ReadonlyMap<string, string> = new Map([["fake-forge", "http://fake-forge:4291"]]);

function target(url: string, ref?: string, testOrigins = NONE) {
  const out = forgeArchiveUrl(ref === undefined ? { url } : { url, ref }, { testOrigins });
  if (!out.ok) throw new Error(`expected a target, got ${out.code}`);
  return out;
}

describe("forgeArchiveUrl (D-50)", () => {
  it("lists the forge kinds", () => {
    expect(FORGE_KINDS).toEqual(["github", "gitlab", "gitea", "test"]);
  });

  it("github.com/o/r → codeload.github.com/o/r/zip/{ref}", () => {
    expect(target("https://github.com/acme/skills")).toEqual({
      ok: true,
      forge: "github",
      host: "github.com",
      owner: "acme",
      repo: "skills",
      ref: "HEAD",
      archiveUrl: "https://codeload.github.com/acme/skills/zip/HEAD",
      headUrl: "https://github.com/acme/skills/archive/HEAD.zip",
    });
    const tagged = target("https://github.com/acme/skills", "v1.2");
    expect(tagged.ref).toBe("v1.2");
    expect(tagged.archiveUrl).toBe("https://codeload.github.com/acme/skills/zip/v1.2");
    expect(tagged.headUrl).toBe("https://github.com/acme/skills/archive/v1.2.zip");
    for (const variant of [
      "https://github.com/acme/skills.git",
      "https://github.com/acme/skills/",
      "https://GitHub.com/acme/skills.git/",
    ]) {
      expect(target(variant).archiveUrl, variant).toBe("https://codeload.github.com/acme/skills/zip/HEAD");
    }
  });

  it("GitLab /-/archive/{ref}/{r}-{ref}.zip", () => {
    expect(target("https://gitlab.com/g/sub/proj", "main")).toEqual({
      ok: true,
      forge: "gitlab",
      host: "gitlab.com",
      owner: "g/sub",
      repo: "proj",
      ref: "main",
      archiveUrl: "https://gitlab.com/g/sub/proj/-/archive/main/proj-main.zip",
      headUrl: null,
    });
    // A self-hosted GitLab (first label `gitlab`) and a ref with a slash (the file name uses `-`, as GitLab does).
    expect(target("https://gitlab.example.org/team/tools", "release/2").archiveUrl).toBe(
      "https://gitlab.example.org/team/tools/-/archive/release/2/tools-release-2.zip",
    );
  });

  it("Gitea, Forgejo and Codeberg /archive/{ref}.zip", () => {
    expect(target("https://codeberg.org/o/r")).toMatchObject({
      forge: "gitea",
      host: "codeberg.org",
      archiveUrl: "https://codeberg.org/o/r/archive/HEAD.zip",
      headUrl: null,
    });
    expect(target("https://git.example.org/o/r", "v2").archiveUrl).toBe(
      "https://git.example.org/o/r/archive/v2.zip",
    );
  });

  it("bitbucket.org answers forge_unsupported", () => {
    expect(forgeArchiveUrl({ url: "https://bitbucket.org/o/r" }, { testOrigins: NONE })).toEqual({
      ok: false,
      code: "forge_unsupported",
    });
  });

  it("credentials, query, fragment and http are refused", () => {
    const refused = [
      { url: "https://user:pw@github.com/o/r" },
      { url: "https://@github.com/o/r" },
      { url: "https://github.com/o/r?x=1" },
      { url: "https://github.com/o/r#x" },
      { url: "http://github.com/o/r" },
      { url: "https://github.com:8443/o/r" },
      { url: "https://github.com/o" },
      // GitHub and Gitea repositories are exactly owner/repo: a deeper path is a page, not a repository.
      { url: "https://github.com/o/r/tree/main" },
      { url: "https://codeberg.org/o/r/src" },
      { url: "not a url" },
      { url: "https://github.com/o/r", ref: "../main" },
      { url: "https://github.com/o/r", ref: "a..b" },
      { url: "https://github.com/o/r", ref: "my branch" },
      { url: "https://github.com/o/r", ref: "" },
      { url: "https://github.com/o/r", ref: "/main" },
      { url: "https://github.com/o/r", ref: "x".repeat(101) },
    ];
    for (const input of refused) {
      expect(forgeArchiveUrl(input, { testOrigins: NONE }), JSON.stringify(input)).toEqual({
        ok: false,
        code: "url_invalid",
      });
    }
  });

  it("a test origin applies only to an OCW_SKILL_FORGE_TEST_ORIGINS host", () => {
    expect(target("https://fake-forge/acme/skills", undefined, TEST_ORIGINS)).toEqual({
      ok: true,
      forge: "test",
      host: "fake-forge",
      owner: "acme",
      repo: "skills",
      ref: "HEAD",
      archiveUrl: "http://fake-forge:4291/acme/skills/archive/HEAD.zip",
      headUrl: "http://fake-forge:4291/acme/skills/archive/HEAD.zip",
    });
    expect(target("https://other.example/acme/skills", undefined, TEST_ORIGINS)).toMatchObject({
      forge: "gitea",
      archiveUrl: "https://other.example/acme/skills/archive/HEAD.zip",
    });
    // Without the map, the same host is an ordinary Gitea-shaped https forge: never an http URL.
    const plain = target("https://fake-forge/acme/skills");
    expect(plain.forge).toBe("gitea");
    expect(plain.archiveUrl.startsWith("https://")).toBe(true);
    expect(plain.headUrl).toBeNull();
  });
});

describe("skillImportHost", () => {
  it("answers the normalised host of an https repository URL, or null", () => {
    expect(skillImportHost("https://GitHub.com/acme/skills.git")).toBe("github.com");
    expect(skillImportHost("https://gitlab.example.org./g/p")).toBe("gitlab.example.org");
    expect(skillImportHost("http://github.com/acme/skills")).toBeNull();
    expect(skillImportHost("https://user@github.com/acme/skills")).toBeNull();
    expect(skillImportHost("https://github.com/acme")).toBeNull();
    expect(skillImportHost("nonsense")).toBeNull();
  });
});
