// 07.22 (D-04, D-19, principle 7, Pitfall 5): the device's managed projects folder. Every case runs in a temp "home";
// nothing here touches the real ~/.ocw or ~/OCW Projects of the machine running the tests.

import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkProjectsRoot,
  ensureProjectsRoot,
  PROJECTS_DEFAULTS,
  PROJECTS_ROOT_REFUSAL_SENTENCES,
  projectsRootStatus,
  resolveProjectsRoot,
  setProjectsRoot,
} from "./projects-root.js";

const dirs: string[] = [];
/** A fresh temp user home (its real path, so macOS /var → /private/var does not matter to the assertions). */
function tempHome(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "ocw-proot-")));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) {
    // A read-only case leaves a 0500 folder behind: make it removable again.
    try {
      chmodSync(join(d, "readonly"), 0o700);
    } catch {
      // not every case has one
    }
    rmSync(d, { recursive: true, force: true });
  }
});

describe("PROJECTS_DEFAULTS (D-04, D-19)", () => {
  it("names the per-team cap, the clone size cap and both default folder names", () => {
    expect(PROJECTS_DEFAULTS).toEqual({
      maxPerTeam: 200,
      cloneMaxBytes: 1024 ** 3,
      desktopFolderName: "OCW Projects",
      serviceYesFolderName: "ocw-projects",
    });
  });
});

describe("resolveProjectsRoot (D-04)", () => {
  const home = "/home/ada";
  it("OCW_PROJECTS_ROOT wins over runtime.json and the desktop default", () => {
    expect(
      resolveProjectsRoot({
        config: { projects: { root: "/srv/projects" } },
        env: { OCW_PROJECTS_ROOT: "/data/ocw" },
        host: "desktop",
        home,
      }),
    ).toEqual({ root: "/data/ocw", source: "env" });
    expect(
      resolveProjectsRoot({ config: {}, env: { OCW_PROJECTS_ROOT: "~/work" }, host: "service", home }),
    ).toEqual({ root: "/home/ada/work", source: "env" });
  });

  it("then runtime.json's projects.root, on any host", () => {
    for (const host of ["desktop", "service", null] as const) {
      expect(
        resolveProjectsRoot({ config: { projects: { root: "/srv/projects" } }, env: {}, host, home }),
      ).toEqual({ root: "/srv/projects", source: "config" });
    }
  });

  it("a desktop host defaults to ~/OCW Projects; a service or unknown host has no root", () => {
    expect(resolveProjectsRoot({ config: {}, env: {}, host: "desktop", home })).toEqual({
      root: "/home/ada/OCW Projects",
      source: "desktop-default",
    });
    expect(resolveProjectsRoot({ config: { projects: {} }, env: {}, host: "service", home })).toEqual({
      root: null,
      source: "none",
    });
    expect(resolveProjectsRoot({ config: {}, env: { OCW_PROJECTS_ROOT: "  " }, host: null, home })).toEqual({
      root: null,
      source: "none",
    });
  });
});

describe("checkProjectsRoot (T-07.22-05-01, Pitfall 5)", () => {
  it("accepts a fresh folder and returns its real path", async () => {
    const h = tempHome();
    const root = join(h, "projects");
    mkdirSync(root);
    expect(await checkProjectsRoot(root, h)).toEqual({ ok: true, realRoot: root });
  });

  it("refuses the home folder, a parent of it, the system root, Tandem state and ~/Library (forbidden)", async () => {
    const h = tempHome();
    mkdirSync(join(h, ".ocw", "x"), { recursive: true });
    mkdirSync(join(h, "Library", "x"), { recursive: true });
    for (const p of [h, dirname(h), "/", join(h, ".ocw", "x"), join(h, "Library", "x")]) {
      expect(await checkProjectsRoot(p, h), p).toEqual({ ok: false, reason: "forbidden" });
    }
    // A missing folder under OCW state is refused as forbidden too (before anything looks at the disk).
    expect(await checkProjectsRoot(join(h, ".ocw", "nope"), h)).toEqual({ ok: false, reason: "forbidden" });
    // A custom OCW home is forbidden as well.
    const state = join(h, "state");
    mkdirSync(join(state, "sub"), { recursive: true });
    expect(await checkProjectsRoot(join(state, "sub"), h, { forbidden: [state] })).toEqual({
      ok: false,
      reason: "forbidden",
    });
  });

  it("refuses a regular file, a read-only folder and a missing folder", async () => {
    const h = tempHome();
    writeFileSync(join(h, "file"), "x");
    expect(await checkProjectsRoot(join(h, "file"), h)).toEqual({ ok: false, reason: "not_directory" });
    mkdirSync(join(h, "readonly"), { mode: 0o500 });
    chmodSync(join(h, "readonly"), 0o500);
    // Root writes through a 0500 mode (CI containers run as root), so the read-only case is only observable otherwise.
    if (process.getuid?.() !== 0) {
      expect(await checkProjectsRoot(join(h, "readonly"), h)).toEqual({ ok: false, reason: "not_writable" });
    }
    expect(await checkProjectsRoot(join(h, "missing"), h)).toEqual({ ok: false, reason: "missing" });
  });

  it("resolves symlinks once: a link to home is refused, a link to a valid folder returns the target", async () => {
    const h = tempHome();
    symlinkSync(h, join(h, "to-home"));
    expect(await checkProjectsRoot(join(h, "to-home"), h)).toEqual({ ok: false, reason: "forbidden" });
    mkdirSync(join(h, ".ocw"));
    symlinkSync(join(h, ".ocw"), join(h, "to-state"));
    expect(await checkProjectsRoot(join(h, "to-state"), h)).toEqual({ ok: false, reason: "forbidden" });
    const target = join(h, "real-projects");
    mkdirSync(target);
    symlinkSync(target, join(h, "projects"));
    expect(await checkProjectsRoot(join(h, "projects"), h)).toEqual({ ok: true, realRoot: target });
  });

  it("every refusal has a fixed sentence that names no absolute path", () => {
    for (const sentence of Object.values(PROJECTS_ROOT_REFUSAL_SENTENCES)) {
      expect(sentence).not.toMatch(/(^|\s)\//u);
      expect(sentence.length).toBeGreaterThan(10);
    }
  });
});

describe("ensureProjectsRoot (D-04)", () => {
  it("creates a missing root 0700 when its parent exists, never the folders above it", async () => {
    const h = tempHome();
    const root = join(h, PROJECTS_DEFAULTS.desktopFolderName);
    expect(await ensureProjectsRoot(root, h)).toEqual({ ok: true, realRoot: root });
    expect(statSync(root).isDirectory()).toBe(true);
    expect(statSync(root).mode & 0o777).toBe(0o700);
    // Idempotent on an existing folder.
    expect(await ensureProjectsRoot(root, h)).toEqual({ ok: true, realRoot: root });
    const deep = join(h, "a", "b", "projects");
    expect(await ensureProjectsRoot(deep, h)).toEqual({ ok: false, reason: "missing" });
    expect(() => statSync(join(h, "a"))).toThrow();
  });

  it("creates nothing in a forbidden place, even through a symlinked parent", async () => {
    const h = tempHome();
    mkdirSync(join(h, ".ocw"));
    expect(await ensureProjectsRoot(join(h, ".ocw", "projects"), h)).toEqual({
      ok: false,
      reason: "forbidden",
    });
    symlinkSync(join(h, ".ocw"), join(h, "link"));
    expect(await ensureProjectsRoot(join(h, "link", "projects"), h)).toEqual({
      ok: false,
      reason: "forbidden",
    });
    expect(() => statSync(join(h, ".ocw", "projects"))).toThrow();
  });
});

describe("setProjectsRoot (D-04, principle 7)", () => {
  it("creates and stores the absolute folder in runtime.json (0600), keeping other sections; null clears it", async () => {
    const h = tempHome();
    const ocw = join(h, ".ocw");
    mkdirSync(ocw, { mode: 0o700 });
    const file = join(ocw, "runtime.json");
    writeFileSync(
      file,
      JSON.stringify({
        serverUrl: "https://ocw.example.com",
        projects: { maxPerTeam: 50 },
        fullAccess: { optIn: true },
      }),
    );
    const root = join(h, "ocw-projects");
    expect(await setProjectsRoot(ocw, root, { userHome: h })).toEqual({ ok: true, root });
    expect(statSync(root).mode & 0o777).toBe(0o700);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      serverUrl: "https://ocw.example.com",
      projects: { maxPerTeam: 50, root },
      fullAccess: { optIn: true },
    });
    expect(await setProjectsRoot(ocw, null, { userHome: h })).toEqual({ ok: true, root: null });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      serverUrl: "https://ocw.example.com",
      projects: { maxPerTeam: 50 },
      fullAccess: { optIn: true },
    });
  });

  it("refuses a forbidden folder (Tandem home included) and writes nothing", async () => {
    const h = tempHome();
    const ocw = join(h, "custom-ocw");
    mkdirSync(ocw, { mode: 0o700 });
    expect(await setProjectsRoot(ocw, h, { userHome: h })).toEqual({ ok: false, reason: "forbidden" });
    expect(await setProjectsRoot(ocw, join(ocw, "p"), { userHome: h })).toEqual({
      ok: false,
      reason: "forbidden",
    });
    expect(() => readFileSync(join(ocw, "runtime.json"))).toThrow();
  });
});

describe("projectsRootStatus (doctor and `projects-root` status)", () => {
  it("off without a root; set up with a valid one (env named); the refusal when the configured one fails", async () => {
    const h = tempHome();
    const ocwHome = join(h, ".ocw");
    expect(await projectsRootStatus({ config: {}, env: {}, host: "service", home: h, ocwHome })).toEqual({
      state: "off",
    });
    const root = join(h, "p");
    mkdirSync(root);
    expect(
      await projectsRootStatus({
        config: { projects: { root } },
        env: {},
        host: "service",
        home: h,
        ocwHome,
      }),
    ).toEqual({ state: "set_up", source: "config" });
    expect(
      await projectsRootStatus({
        config: {},
        env: { OCW_PROJECTS_ROOT: root },
        host: "service",
        home: h,
        ocwHome,
      }),
    ).toEqual({ state: "set_up", source: "env" });
    expect(
      await projectsRootStatus({
        config: { projects: { root: join(h, "gone") } },
        env: {},
        host: "service",
        home: h,
        ocwHome,
      }),
    ).toEqual({ state: "refused", source: "config", reason: "missing" });
  });

  it("the desktop default counts as set up before it exists (created on first need), and creates nothing", async () => {
    const h = tempHome();
    expect(
      await projectsRootStatus({ config: {}, env: {}, host: "desktop", home: h, ocwHome: join(h, ".ocw") }),
    ).toEqual({ state: "set_up", source: "desktop-default" });
    expect(() => statSync(join(h, PROJECTS_DEFAULTS.desktopFolderName))).toThrow();
  });
});
