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
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { FolderSlug, folderSlug, type ProjectCreatePayload } from "@ocw/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectRegistry } from "./config.js";
import {
  allocateTeamFolder,
  createProjectFolder,
  hermeticGitEnv,
  ProjectCreateError,
  projectCreateResultFor,
  registerChosenFolder,
  sweepStaleCreating,
} from "./project-create.js";
import { ensureProjectsRoot } from "./projects-root.js";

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
  it("creates <root>/<team>/<slug> with one README commit by the fixed Tandem identity on main", async () => {
    const creationId = randomUUID();
    const result = await create(payload(), creationId);
    const folder = join(root, "marketing", "spring-campaign");
    expect(existsSync(join(folder, ".git"))).toBe(true);
    expect(readFileSync(join(folder, "README.md"), "utf8")).toBe("# Spring campaign\n");
    expect(gitOut(folder, ["log", "--format=%an|%ae|%cn|%ce|%s"])).toBe(
      "Tandem|ocw@localhost.invalid|Tandem|ocw@localhost.invalid|Create Spring campaign",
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
    expect(log).toBe("Tandem|ocw@localhost.invalid|Tandem|ocw@localhost.invalid");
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

describe("07.22-13 containment against hostile input (Pitfall 5, D-04)", () => {
  const codeOf = (err: unknown) => (err instanceof ProjectCreateError ? err.code : String(err));

  it("uses only the API-derived slug: every hostile name lands at <realRoot>/<team>/<grammar slug>", async () => {
    const names = ["../x", "/etc", "C:\\x", "con", "Ｓpring", "éé", "🎉", ".git", "a".repeat(300)];
    for (const name of names) {
      const slug = folderSlug(name);
      expect(FolderSlug.safeParse(slug).success, name).toBe(true);
      const result = await create(payload({ name: name.slice(0, 120), slug }));
      expect(result.folder, name).toMatch(new RegExp(`^marketing/${slug}(-\\d+)?$`));
      const created = join(root, result.folder);
      expect(realpathSync(created), name).toBe(created);
      expect(created.startsWith(`${root}${sep}marketing${sep}`), name).toBe(true);
    }
    expect(readdirSync(root)).toEqual(["marketing"]);
    // Hostile team names become a grammar folder too.
    for (const teamName of ["../..", "/", "NUL", "Ｍarketing ✨"]) {
      const result = await create(payload({ unitId: randomUUID(), teamName }));
      const team = result.folder.split("/")[0] ?? "";
      expect(FolderSlug.safeParse(team).success, teamName).toBe(true);
      expect(realpathSync(join(root, team))).toBe(join(root, team));
    }
  });

  it("refuses a payload slug outside the grammar as invalid and writes nothing", async () => {
    for (const slug of ["con", "..", "a".repeat(65), "Ｓpring", "spring/../x"]) {
      const err = await create(payload({ slug }) as ProjectCreatePayload).catch((e: unknown) => e);
      expect(codeOf(err), slug).toBe("invalid");
    }
    expect(readdirSync(root)).toEqual([]);
    expect(registry.teamFolderNames()).toEqual([]);
  });

  it("a symlinked root is used through its real path; the link itself is refused before anything is written", async () => {
    const target = tempDir("ocw-pctarget-");
    const linkParent = tempDir("ocw-pclink-");
    const link = join(linkParent, "projects");
    symlinkSync(target, link);
    const checked = await ensureProjectsRoot(link, tempDir("ocw-pcuserhome-"));
    expect(checked).toEqual({ ok: true, realRoot: target });
    const result = await createProjectFolder({
      realRoot: target,
      registry,
      payload: payload(),
      creationId: randomUUID(),
    });
    expect(realpathSync(join(link, result.folder))).toBe(join(target, "marketing", "spring-campaign"));
    // Handing the link (not its real path) is refused: containment compares real paths.
    const other = randomUUID();
    const err = await createProjectFolder({
      realRoot: link,
      registry,
      payload: payload({ unitId: other }),
      creationId: randomUUID(),
    }).catch((e: unknown) => e);
    expect(codeOf(err)).toBe("create_failed");
    expect(readdirSync(target)).toEqual(["marketing"]);
    expect(registry.teamFolder(other)).toBeUndefined();
  });

  it("caps the folders per team (D-19): the next one is team_folder_full, another team is unaffected", async () => {
    const capped = (p: ProjectCreatePayload) =>
      createProjectFolder({ realRoot: root, registry, payload: p, creationId: randomUUID(), maxPerTeam: 2 });
    await capped(payload());
    await capped(payload());
    const err = await capped(payload()).catch((e: unknown) => e);
    expect(codeOf(err)).toBe("team_folder_full");
    expect(readdirSync(join(root, "marketing")).sort()).toEqual(["spring-campaign", "spring-campaign-2"]);
    const other = await capped(payload({ unitId: randomUUID(), teamName: "Sales" }));
    expect(other.folder).toBe("sales/spring-campaign");
  });

  it("refuses a command whose deadline passed before it ran (expired), creating nothing", async () => {
    const err = await createProjectFolder({
      realRoot: root,
      registry,
      payload: payload(),
      creationId: randomUUID(),
      deadlineAt: Date.now() - 1,
    }).catch((e: unknown) => e);
    expect(codeOf(err)).toBe("expired");
    expect(readdirSync(root)).toEqual([]);
    expect(registry.list()).toEqual([]);
  });
});

describe("sweepStaleCreating: temporary folders a crash left behind (Pattern 4)", () => {
  it("removes only .ocw-creating-<uuid>-* folders older than the start, directly under registered team folders", async () => {
    await create(payload());
    const team = join(root, "marketing");
    const stale = join(team, `.ocw-creating-${randomUUID()}-AbC123`);
    const fresh = join(team, `.ocw-creating-${randomUUID()}-XyZ789`);
    const notUuid = join(team, ".ocw-creating-notauuid-AbC123");
    const plainFile = join(team, `.ocw-creating-${randomUUID()}-file`);
    for (const d of [stale, fresh, notUuid]) mkdirSync(d);
    writeFileSync(join(stale, "pack"), "x");
    writeFileSync(plainFile, "a file, not a folder");
    // An unregistered folder of the root with a matching name is not ours: untouched.
    const foreign = join(root, "elsewhere", `.ocw-creating-${randomUUID()}-AbC123`);
    mkdirSync(foreign, { recursive: true });
    const hourAgo = new Date(Date.now() - 3_600_000);
    for (const d of [stale, notUuid, foreign, plainFile]) utimesSync(d, hourAgo, hourAgo);
    const startedAt = Date.now() - 60_000;
    utimesSync(fresh, new Date(), new Date());

    expect(await sweepStaleCreating(registry, root, startedAt)).toBe(1);
    expect(existsSync(stale)).toBe(false);
    for (const kept of [fresh, notUuid, plainFile, foreign, join(team, "spring-campaign")]) {
      expect(existsSync(kept), kept).toBe(true);
    }
    expect(statSync(join(team, "spring-campaign")).isDirectory()).toBe(true);
  });

  it("never walks through a team folder replaced by a symlink", async () => {
    await allocateTeamFolder(registry, root, MARKETING, "Marketing");
    const outside = tempDir("ocw-pcout-");
    const planted = join(outside, `.ocw-creating-${randomUUID()}-AbC123`);
    mkdirSync(planted);
    const hourAgo = new Date(Date.now() - 3_600_000);
    utimesSync(planted, hourAgo, hourAgo);
    symlinkSync(outside, join(root, "marketing"));
    expect(await sweepStaleCreating(registry, root, Date.now())).toBe(0);
    expect(existsSync(planted)).toBe(true);
  });
});

describe("registerChosenFolder: a folder that already exists (ADR-0128)", () => {
  const source = { kind: "folder" as const, folder: randomUUID() };

  it("registers it where it is, writes nothing in it, and answers without its path", async () => {
    const mine = tempDir("ocw-pcmine-");
    writeFileSync(join(mine, "notes.txt"), "hello");
    const creationId = randomUUID();
    const result = await registerChosenFolder(registry, mine, "Garden", creationId);
    expect(readdirSync(mine)).toEqual(["notes.txt"]);
    expect(result).toMatchObject({ suffixed: false, announcement: { name: "Garden", git: false } });
    for (const s of strings(result)) expect(s).not.toContain("/");
    expect(registry.findByCreationId(creationId)?.path).toBe(mine);
    // A repeated command after a restart finds the same project.
    const reloaded = new ProjectRegistry(ocwHome);
    await reloaded.load();
    expect(projectCreateResultFor(reloaded, creationId, payload({ source }))).toEqual(result);
  });

  it("never takes over a folder that is already a project", async () => {
    const mine = tempDir("ocw-pcmine-");
    const before = await registry.add(mine, "Mine");
    await expect(registerChosenFolder(registry, mine, "Garden", randomUUID())).rejects.toMatchObject({
      code: "folder_in_use",
    });
    expect(registry.list()).toEqual([before]);
  });

  it("a creation the server never confirmed leaves the folder free; a confirmed one is a project", async () => {
    const mine = tempDir("ocw-pcmine-");
    const first = await registerChosenFolder(registry, mine, "Taken", randomUUID());
    expect(registry.toSynced()).toEqual([expect.objectContaining({ unconfirmed: true })]);
    const retry = randomUUID();
    const second = await registerChosenFolder(registry, mine, "Garden", retry);
    expect(second.announcement).toMatchObject({ localId: first.announcement.localId, name: "Garden" });
    expect(registry.findByCreationId(retry)?.path).toBe(mine);
    await registry.confirm(new Set([second.announcement.localId]));
    const reloaded = new ProjectRegistry(ocwHome);
    await reloaded.load();
    expect(reloaded.toSynced()[0]).not.toHaveProperty("unconfirmed");
    await expect(registerChosenFolder(reloaded, mine, "Again", randomUUID())).rejects.toMatchObject({
      code: "folder_in_use",
    });
  });

  it("added from the computer itself after a failed creation, it is an ordinary project", async () => {
    const mine = tempDir("ocw-pcmine-");
    await registerChosenFolder(registry, mine, "Garden", randomUUID());
    const added = await registry.add(mine);
    expect(added).not.toHaveProperty("unconfirmed");
    expect(added).not.toHaveProperty("creationId");
  });

  it("refuses a folder that became a link after it was checked", async () => {
    const link = join(tempDir("ocw-pclink-"), "garden");
    symlinkSync(tempDir("ocw-pcmine-"), link);
    await expect(registerChosenFolder(registry, link, "Garden", randomUUID())).rejects.toMatchObject({
      code: "folder_unavailable",
    });
    expect(registry.list()).toEqual([]);
  });

  it.each(["core.fsmonitor", "filter.trap.clean"])(
    "never runs the program a repository names in %s",
    async (key) => {
      const mine = tempDir("ocw-pcmine-");
      const ran = join(tempDir("ocw-pcran-"), "ran");
      const hook = join(mine, "hook.sh");
      gitOut(mine, ["init", "-q"]);
      writeFileSync(join(mine, "a.txt"), "one\n");
      gitOut(mine, ["add", "a.txt"]);
      writeFileSync(hook, `#!/bin/sh\ntouch "${ran}"\ncat\n`);
      chmodSync(hook, 0o755);
      writeFileSync(join(mine, ".gitattributes"), "*.txt filter=trap\n");
      gitOut(mine, ["config", key, hook]);
      // Same size, other content: a status has to read the file through its filter.
      writeFileSync(join(mine, "a.txt"), "two\n");
      await registerChosenFolder(registry, mine, "Garden", randomUUID());
      expect(existsSync(ran)).toBe(false);
      // The trap works: Git's own status does run it.
      gitOut(mine, ["status", "--porcelain"]);
      expect(existsSync(ran)).toBe(true);
    },
  );
});
