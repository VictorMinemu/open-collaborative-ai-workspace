// 07.22-07 (D-04, D-06, principle 7, Pitfall 5): the device creates a project folder inside its managed root, in a
// stable team folder, git-initialised with one commit by a fixed identity. Every case runs in temp folders; nothing here
// touches the real ~/.ocw, ~/OCW Projects or the machine's git configuration.

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProjectCreatePayload } from "@ocw/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectRegistry } from "./config.js";
import {
  allocateTeamFolder,
  createProjectFolder,
  hermeticGitEnv,
  ProjectCreateError,
  projectCreateResultFor,
} from "./project-create.js";

const dirs: string[] = [];
function tempDir(prefix: string): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(d);
  return d;
}

let root: string;
let ocwHome: string;
let registry: ProjectRegistry;

beforeEach(async () => {
  root = tempDir("ocw-pcroot-");
  ocwHome = tempDir("ocw-pchome-");
  registry = new ProjectRegistry(ocwHome);
  await registry.load();
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const MARKETING = randomUUID();

function payload(over: Partial<ProjectCreatePayload> = {}): ProjectCreatePayload {
  return {
    unitId: MARKETING,
    teamName: "Marketing",
    name: "Spring campaign",
    slug: "spring-campaign",
    source: { kind: "empty" },
    deadlineMs: 60_000,
    ...over,
  };
}

const create = (p: ProjectCreatePayload, creationId: string = randomUUID()) =>
  createProjectFolder({ realRoot: root, registry, payload: p, creationId });

const gitOut = (cwd: string, args: string[]) =>
  execFileSync("git", args, { cwd, env: { PATH: process.env.PATH ?? "", GIT_CONFIG_NOSYSTEM: "1" } })
    .toString()
    .trim();

/** Every string the result carries, to prove none is an absolute path. */
const strings = (value: unknown): string[] =>
  typeof value === "string"
    ? [value]
    : value && typeof value === "object"
      ? Object.values(value).flatMap(strings)
      : [];

describe("createProjectFolder: an empty project (D-04, D-06)", () => {
  it("creates <root>/<team>/<slug> with one README commit by the fixed OCW identity on main", async () => {
    const creationId = randomUUID();
    const result = await create(payload(), creationId);
    const folder = join(root, "marketing", "spring-campaign");
    expect(existsSync(join(folder, ".git"))).toBe(true);
    expect(readFileSync(join(folder, "README.md"), "utf8")).toBe("# Spring campaign\n");
    expect(gitOut(folder, ["log", "--format=%an|%ae|%cn|%ce|%s"])).toBe(
      "OCW|ocw@localhost.invalid|OCW|ocw@localhost.invalid|Create Spring campaign",
    );
    expect(gitOut(folder, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("main");
    expect(gitOut(folder, ["status", "--porcelain"])).toBe("");
    expect(result.folder).toBe("marketing/spring-campaign");
    expect(result.suffixed).toBe(false);
    expect(result.announcement).toMatchObject({ name: "Spring campaign", git: true, defaultBranch: "main" });
    for (const s of strings({ folder: result.folder, announcement: result.announcement })) {
      expect(s.startsWith("/")).toBe(false);
      expect(s).not.toContain(root);
    }
    // Registered with its creation id, found again by it (redelivery after a restart).
    const reloaded = new ProjectRegistry(ocwHome);
    await reloaded.load();
    expect(reloaded.findByCreationId(creationId)).toMatchObject({
      localId: result.announcement.localId,
      path: folder,
      creationId,
      unitId: MARKETING,
    });
    expect(projectCreateResultFor(reloaded, creationId, payload())).toEqual({
      folder: "marketing/spring-campaign",
      suffixed: false,
      announcement: result.announcement,
    });
    expect(projectCreateResultFor(reloaded, randomUUID(), payload())).toBeNull();
    // Nothing temporary is left beside it.
    expect(readdirSync(join(root, "marketing"))).toEqual(["spring-campaign"]);
  });

  it("suffixes a taken name, skips a plain folder already there, and reuses the team folder", async () => {
    await create(payload());
    const second = await create(payload());
    expect(second).toMatchObject({ folder: "marketing/spring-campaign-2", suffixed: true });
    mkdirSync(join(root, "marketing", "spring-campaign-3"));
    const third = await create(payload());
    expect(third).toMatchObject({ folder: "marketing/spring-campaign-4", suffixed: true });
    expect(readdirSync(root)).toEqual(["marketing"]);
    expect(registry.teamFolder(MARKETING)).toBe("marketing");
  });

  it("keeps a team's folder when the team is renamed; another unit with the same name gets its own", async () => {
    await create(payload());
    const renamed = await create(payload({ teamName: "Growth", name: "Summer", slug: "summer" }));
    expect(renamed.folder).toBe("marketing/summer");
    const other = randomUUID();
    const twin = await create(payload({ unitId: other, name: "Summer", slug: "summer" }));
    expect(twin.folder).toBe("marketing-2/summer");
    expect(registry.teamFolder(other)).toBe("marketing-2");
  });

  it("never reuses a folder of the root it did not allocate for the team", async () => {
    mkdirSync(join(root, "marketing"));
    writeFileSync(join(root, "marketing", "notes.txt"), "someone else's\n");
    const result = await create(payload());
    expect(result.folder).toBe("marketing-2/spring-campaign");
  });

  it("is untouched by the global git configuration of the process (hermetic env, Pitfall 3)", async () => {
    const fakeHome = tempDir("ocw-pcgit-");
    const hooks = join(fakeHome, "hooks");
    mkdirSync(hooks);
    writeFileSync(join(hooks, "pre-commit"), '#!/bin/sh\ntouch "$HOME/hook-ran"\nexit 1\n');
    chmodSync(join(hooks, "pre-commit"), 0o755);
    writeFileSync(
      join(fakeHome, ".gitconfig"),
      [
        "[user]",
        "  name = Leaky Name",
        "  email = leak@example.test",
        "[core]",
        `  hooksPath = ${hooks}`,
        "[commit]",
        "  gpgsign = true",
        "[init]",
        "  defaultBranch = trunk",
        "",
      ].join("\n"),
    );
    vi.stubEnv("HOME", fakeHome);
    vi.stubEnv("XDG_CONFIG_HOME", fakeHome);
    vi.stubEnv("GIT_AUTHOR_EMAIL", "leak@example.test");
    vi.stubEnv("GIT_COMMITTER_EMAIL", "leak@example.test");
    const result = await create(payload());
    const folder = join(root, result.folder);
    const log = gitOut(folder, ["log", "--format=%an|%ae|%cn|%ce"]);
    expect(log).toBe("OCW|ocw@localhost.invalid|OCW|ocw@localhost.invalid");
    expect(log).not.toContain("leak@example.test");
    expect(existsSync(join(fakeHome, "hook-ran"))).toBe(false);
    const hooksDir = join(folder, ".git", "hooks");
    expect(existsSync(hooksDir) ? readdirSync(hooksDir) : []).toEqual([]);
  });
});

describe("hermeticGitEnv (Pitfall 3)", () => {
  it("builds git's environment from scratch: no home config, no prompts, https only, proxies kept", () => {
    vi.stubEnv("HTTPS_PROXY", "http://proxy.example.test:3128");
    vi.stubEnv("GIT_DIR", "/elsewhere");
    vi.stubEnv("SSH_AUTH_SOCK", "/tmp/agent.sock");
    const env = hermeticGitEnv("/scratch");
    expect(env).toMatchObject({
      HOME: "/scratch",
      XDG_CONFIG_HOME: "/scratch",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
      GIT_ASKPASS: "",
      SSH_ASKPASS: "",
      GIT_ALLOW_PROTOCOL: "https",
      GIT_PROTOCOL_FROM_USER: "0",
      LANG: "C",
      LC_ALL: "C",
      HTTPS_PROXY: "http://proxy.example.test:3128",
    });
    expect(env.PATH).toBe(process.env.PATH);
    expect(env.GIT_DIR).toBeUndefined();
    expect(env.SSH_AUTH_SOCK).toBeUndefined();
  });
});

describe("refusals: nothing is written outside the root, nothing temporary is left (Pitfall 5)", () => {
  it("refuses a slug outside the folder grammar as invalid, whatever the name says", async () => {
    for (const slug of ["../x", "/etc", "C:\\x", ".git", "Spring", "a/b", ""]) {
      const err = await create(payload({ slug }) as ProjectCreatePayload).catch((e: unknown) => e);
      expect(err, slug).toBeInstanceOf(ProjectCreateError);
      expect((err as ProjectCreateError).code).toBe("invalid");
    }
    expect(readdirSync(root)).toEqual([]);
  });

  it("never uses the name as a path: a hostile name with a valid slug stays inside its folder", async () => {
    const result = await create(payload({ name: "../../etc/passwd", slug: "etc-passwd" }));
    expect(result.folder).toBe("marketing/etc-passwd");
    expect(readFileSync(join(root, "marketing", "etc-passwd", "README.md"), "utf8")).toBe(
      "# ../../etc/passwd\n",
    );
  });

  it("refuses a team folder that is a symlink, writing nothing through it", async () => {
    const outside = tempDir("ocw-pcout-");
    await allocateTeamFolder(registry, root, MARKETING, "Marketing");
    symlinkSync(outside, join(root, "marketing"));
    const err = await create(payload()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProjectCreateError);
    expect((err as ProjectCreateError).code).toBe("create_failed");
    expect(readdirSync(outside)).toEqual([]);
  });

  it("removes its temporary folder when git fails", async () => {
    vi.stubEnv("PATH", tempDir("ocw-pcnogit-"));
    const err = await create(payload()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProjectCreateError);
    expect((err as ProjectCreateError).code).toBe("git_missing");
    vi.unstubAllEnvs();
    const team = join(root, "marketing");
    expect(readdirSync(team).filter((n) => n.startsWith(".ocw-creating-"))).toEqual([]);
    expect(registry.list()).toEqual([]);
  });
});
