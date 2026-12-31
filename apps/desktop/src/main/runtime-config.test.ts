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
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkProjectsFolder,
  readDaemonBrowser,
  readDaemonFullAccess,
  readDaemonProjectsRoot,
  readDaemonRuntimeUpdates,
  readDaemonTerminal,
  writeDaemonBrowser,
  writeDaemonFullAccess,
  writeDaemonProjectsRoot,
  writeDaemonRuntimeUpdates,
  writeDaemonTerminal,
} from "./runtime-config";

const dirs: string[] = [];
function home(): string {
  const d = mkdtempSync(join(tmpdir(), "ocw-desktop-rc-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("daemon runtime.json Full access opt-in (ADR-0012, P-12)", () => {
  it("is off when the file or the key is missing", async () => {
    const h = home();
    expect(await readDaemonFullAccess(h)).toBe(false);
    writeFileSync(join(h, "runtime.json"), JSON.stringify({ serverUrl: "https://ocw.example.com" }));
    expect(await readDaemonFullAccess(h)).toBe(false);
  });

  it("creates the file (0600) when missing and reads it back", async () => {
    const h = join(home(), "nested-ocw-home");
    await writeDaemonFullAccess(h, true);
    const file = join(h, "runtime.json");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ fullAccess: { optIn: true } });
    expect(await readDaemonFullAccess(h)).toBe(true);
  });

  it("updates fullAccess.optIn atomically and keeps every other key", async () => {
    const h = home();
    writeFileSync(
      join(h, "runtime.json"),
      JSON.stringify({
        serverUrl: "https://ocw.example.com",
        deviceName: "Mac",
        fullAccess: { optIn: true },
      }),
      { mode: 0o644 },
    );
    await writeDaemonFullAccess(h, false);
    const file = join(h, "runtime.json");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      serverUrl: "https://ocw.example.com",
      deviceName: "Mac",
      fullAccess: { optIn: false },
    });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(await readDaemonFullAccess(h)).toBe(false);
  });

  it("never overwrites a malformed file; the error is surfaced", async () => {
    const h = home();
    writeFileSync(join(h, "runtime.json"), "{ broken");
    await expect(writeDaemonFullAccess(h, true)).rejects.toThrow(/runtime\.json/);
    await expect(readDaemonFullAccess(h)).rejects.toThrow(/runtime\.json/);
    expect(readFileSync(join(h, "runtime.json"), "utf8")).toBe("{ broken");
  });
});

describe("daemon runtime.json runtime updates level (07.11, D-02)", () => {
  it("is automatic when the file or the key is missing (and for a value this app does not know)", async () => {
    const h = home();
    expect(await readDaemonRuntimeUpdates(h)).toBe("automatic");
    writeFileSync(join(h, "runtime.json"), JSON.stringify({ fullAccess: { optIn: true } }));
    expect(await readDaemonRuntimeUpdates(h)).toBe("automatic");
    writeFileSync(join(h, "runtime.json"), JSON.stringify({ runtimeUpdates: { level: "sometimes" } }));
    expect(await readDaemonRuntimeUpdates(h)).toBe("automatic");
  });

  it("writes runtimeUpdates.level atomically (0600), keeping fullAccess and every other key", async () => {
    const h = home();
    writeFileSync(
      join(h, "runtime.json"),
      JSON.stringify({ serverUrl: "https://ocw.example.com", fullAccess: { optIn: true } }),
      { mode: 0o644 },
    );
    await writeDaemonRuntimeUpdates(h, "off");
    const file = join(h, "runtime.json");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      serverUrl: "https://ocw.example.com",
      fullAccess: { optIn: true },
      runtimeUpdates: { level: "off" },
    });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(await readDaemonRuntimeUpdates(h)).toBe("off");
    // And the Full access writer keeps the level.
    await writeDaemonFullAccess(h, false);
    expect(await readDaemonRuntimeUpdates(h)).toBe("off");
    expect(await readDaemonFullAccess(h)).toBe(false);
  });

  it("creates the file when missing; never overwrites a malformed one; refuses an unknown level", async () => {
    const h = join(home(), "nested-ocw-home");
    await writeDaemonRuntimeUpdates(h, "notify");
    expect(JSON.parse(readFileSync(join(h, "runtime.json"), "utf8"))).toEqual({
      runtimeUpdates: { level: "notify" },
    });
    await expect(writeDaemonRuntimeUpdates(h, "always" as never)).rejects.toThrow();
    expect(await readDaemonRuntimeUpdates(h)).toBe("notify");
    const broken = home();
    writeFileSync(join(broken, "runtime.json"), "{ broken");
    await expect(writeDaemonRuntimeUpdates(broken, "off")).rejects.toThrow(/runtime\.json/);
    expect(readFileSync(join(broken, "runtime.json"), "utf8")).toBe("{ broken");
  });
});

describe("daemon runtime.json browser opt-in (07.13, D-10, PD-27)", () => {
  it("is off when the file or the key is missing, or the value is not true", async () => {
    const h = home();
    expect(await readDaemonBrowser(h)).toBe(false);
    writeFileSync(join(h, "runtime.json"), JSON.stringify({ fullAccess: { optIn: true } }));
    expect(await readDaemonBrowser(h)).toBe(false);
    writeFileSync(join(h, "runtime.json"), JSON.stringify({ browser: { optIn: "yes" } }));
    expect(await readDaemonBrowser(h)).toBe(false);
  });

  it("writes browser.optIn atomically (0600), keeping fullAccess, the sandbox mode and every other key", async () => {
    const h = home();
    writeFileSync(
      join(h, "runtime.json"),
      JSON.stringify({
        serverUrl: "https://ocw.example.com",
        fullAccess: { optIn: true },
        runtimeUpdates: { level: "notify" },
        browser: { sandbox: "container" },
      }),
      { mode: 0o644 },
    );
    await writeDaemonBrowser(h, true);
    const file = join(h, "runtime.json");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      serverUrl: "https://ocw.example.com",
      fullAccess: { optIn: true },
      runtimeUpdates: { level: "notify" },
      browser: { sandbox: "container", optIn: true },
    });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(await readDaemonBrowser(h)).toBe(true);
    expect(await readDaemonFullAccess(h)).toBe(true);
    await writeDaemonBrowser(h, false);
    expect(await readDaemonBrowser(h)).toBe(false);
    // The Full access writer keeps the browser section.
    await writeDaemonFullAccess(h, false);
    expect(JSON.parse(readFileSync(file, "utf8")).browser).toEqual({ sandbox: "container", optIn: false });
  });

  it("creates the file when missing; never overwrites a malformed one", async () => {
    const h = join(home(), "nested-ocw-home");
    await writeDaemonBrowser(h, true);
    expect(JSON.parse(readFileSync(join(h, "runtime.json"), "utf8"))).toEqual({ browser: { optIn: true } });
    const broken = home();
    writeFileSync(join(broken, "runtime.json"), "{ broken");
    await expect(writeDaemonBrowser(broken, true)).rejects.toThrow(/runtime\.json/);
    await expect(readDaemonBrowser(broken)).rejects.toThrow(/runtime\.json/);
    expect(readFileSync(join(broken, "runtime.json"), "utf8")).toBe("{ broken");
  });
});

describe("daemon runtime.json projects folder (07.22, D-04)", () => {
  it("is null when the file or the key is missing (or the value is not a string)", async () => {
    const h = home();
    expect(await readDaemonProjectsRoot(h)).toBeNull();
    writeFileSync(join(h, "runtime.json"), JSON.stringify({ projects: { maxPerTeam: 50 } }));
    expect(await readDaemonProjectsRoot(h)).toBeNull();
    writeFileSync(join(h, "runtime.json"), JSON.stringify({ projects: { root: 42 } }));
    expect(await readDaemonProjectsRoot(h)).toBeNull();
  });

  it("writes projects.root atomically (0600), keeping projects.maxPerTeam and every other key", async () => {
    const h = home();
    const file = join(h, "runtime.json");
    writeFileSync(
      file,
      JSON.stringify({
        serverUrl: "https://ocw.example.com",
        fullAccess: { optIn: true },
        projects: { maxPerTeam: 50 },
      }),
      { mode: 0o644 },
    );
    await writeDaemonProjectsRoot(h, "/Users/ada/OCW Projects");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      serverUrl: "https://ocw.example.com",
      fullAccess: { optIn: true },
      projects: { maxPerTeam: 50, root: "/Users/ada/OCW Projects" },
    });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(await readDaemonProjectsRoot(h)).toBe("/Users/ada/OCW Projects");
  });

  it("creates the file when missing; never overwrites a malformed one", async () => {
    const h = join(home(), "nested-ocw-home");
    await writeDaemonProjectsRoot(h, "/srv/p");
    expect(JSON.parse(readFileSync(join(h, "runtime.json"), "utf8"))).toEqual({
      projects: { root: "/srv/p" },
    });
    const broken = home();
    writeFileSync(join(broken, "runtime.json"), "{ broken");
    await expect(writeDaemonProjectsRoot(broken, "/srv/p")).rejects.toThrow(/runtime\.json/);
    await expect(readDaemonProjectsRoot(broken)).rejects.toThrow(/runtime\.json/);
    expect(readFileSync(join(broken, "runtime.json"), "utf8")).toBe("{ broken");
  });
});

describe("checkProjectsFolder: the folder picked in Runtime › Projects folder… (07.22, D-04, T-07.22-05-01)", () => {
  function userHome(): string {
    const d = realpathSync(home());
    return d;
  }

  it("accepts a writable folder and returns its real path, also through a symlink", async () => {
    const h = userHome();
    const root = join(h, "OCW Projects");
    mkdirSync(root);
    expect(await checkProjectsFolder(root, { home: h })).toEqual({ ok: true, root });
    symlinkSync(root, join(h, "link"));
    expect(await checkProjectsFolder(join(h, "link"), { home: h })).toEqual({ ok: true, root });
  });

  it("refuses home, a parent of it, the system root, Tandem state, ~/Library, a file, a read-only or missing folder", async () => {
    const h = userHome();
    const ocw = join(h, ".ocw");
    mkdirSync(join(ocw, "p"), { recursive: true });
    mkdirSync(join(h, "Library", "x"), { recursive: true });
    for (const p of [h, join(h, ".."), "/", join(ocw, "p"), join(h, "Library", "x")]) {
      const r = await checkProjectsFolder(p, { home: h, forbidden: [ocw] });
      expect(r.ok, p).toBe(false);
      if (!r.ok) expect(r.error).toContain("cannot hold projects");
    }
    symlinkSync(h, join(h, "to-home"));
    expect((await checkProjectsFolder(join(h, "to-home"), { home: h })).ok).toBe(false);
    writeFileSync(join(h, "file"), "x");
    expect(await checkProjectsFolder(join(h, "file"), { home: h })).toEqual({
      ok: false,
      error: "That path is not a folder: pick a folder for projects.",
    });
    const ro = join(h, "ro");
    mkdirSync(ro);
    chmodSync(ro, 0o500);
    try {
      // Root writes through a 0500 mode (CI containers run as root), so the read-only case is only observable otherwise.
      if (process.getuid?.() !== 0) {
        expect(await checkProjectsFolder(ro, { home: h })).toEqual({
          ok: false,
          error: "This computer cannot write to that folder: pick a folder you can write to.",
        });
      }
    } finally {
      chmodSync(ro, 0o700);
    }
    expect(await checkProjectsFolder(join(h, "missing"), { home: h })).toEqual({
      ok: false,
      error: "That folder does not exist.",
    });
  });
});

describe("daemon runtime.json terminals opt-in (ADR-0203)", () => {
  it("is off unless the value is exactly true, and is written keeping every other key", async () => {
    const h = home();
    const file = join(h, "runtime.json");
    expect(await readDaemonTerminal(h)).toBe(false);
    writeFileSync(file, JSON.stringify({ browser: { optIn: true }, terminal: { optIn: "yes" } }));
    expect(await readDaemonTerminal(h)).toBe(false);
    await writeDaemonTerminal(h, true);
    expect(await readDaemonTerminal(h)).toBe(true);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      browser: { optIn: true },
      terminal: { optIn: true },
    });
    await writeDaemonTerminal(h, false);
    expect(await readDaemonTerminal(h)).toBe(false);
  });
});
