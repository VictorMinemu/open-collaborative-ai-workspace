import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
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
  fullAccessOptIn,
  loadConfig,
  ProjectRegistry,
  RuntimeConfigSchema,
  resolveBrowser,
  resolveFullAccess,
  resolveHostKind,
  resolveIsolatedServer,
  resolveRuntimeUpdates,
  resolveTerminal,
  setBrowserOptIn,
  setFullAccessOptIn,
  setIsolatedServer,
  setRuntimeUpdatesLevel,
  setTerminalOptIn,
} from "./config.js";
import { installedBundlePath, installInfoPath } from "./install-info.js";

const dirs: string[] = [];
function home(): string {
  const d = mkdtempSync(join(tmpdir(), "ocw-cfg-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("legacy device migration", () => {
  it("exposes only the migration classification and removes credential loading", async () => {
    const module = await import("./config.js");
    const folder = home();
    const config = RuntimeConfigSchema.parse({});
    const file = join(folder, "device-token");
    expect(await module.legacyDeviceSource(folder, config, {})).toBe("absent");
    expect(await module.legacyDeviceSource(folder, config, { OCW_DEVICE_TOKEN: "marker" })).toBe("external");
    expect(await module.legacyDeviceSource(folder, config, { OCW_DEVICE_TOKEN_FILE: file })).toBe("external");
    expect(await module.legacyDeviceSource(folder, { ...config, deviceTokenPath: file }, {})).toBe(
      "external",
    );
    writeFileSync(file, "legacy-marker", { mode: 0o600 });
    expect(await module.legacyDeviceSource(folder, config, {})).toBe("managed");
    const second = home();
    symlinkSync(file, join(second, "device-token"));
    expect(await module.legacyDeviceSource(second, config, {})).toBe("external");
    expect(readFileSync(file, "utf8")).toBe("legacy-marker");
    expect("loadDeviceToken" in module).toBe(false);
  });
});

describe("Full access opt-in (ADR-0012, D-02, P-12)", () => {
  it("is off when runtime.json has no fullAccess key (or no file at all)", async () => {
    const h = home();
    expect((await loadConfig(h, {})).fullAccess).toEqual({ optIn: false });
    writeFileSync(join(h, "runtime.json"), JSON.stringify({ serverUrl: "https://ocw.example.com" }));
    const config = await loadConfig(h, {});
    expect(config.fullAccess.optIn).toBe(false);
    expect(fullAccessOptIn(config, {})).toBe(false);
  });

  it("OCW_ALLOW_FULL_ACCESS wins over the file in both directions", async () => {
    const h = home();
    writeFileSync(join(h, "runtime.json"), JSON.stringify({ fullAccess: { optIn: true } }));
    const on = await loadConfig(h, {});
    expect(resolveFullAccess(on, {})).toEqual({ optIn: true, source: "config" });
    expect(resolveFullAccess(on, { OCW_ALLOW_FULL_ACCESS: "0" })).toEqual({ optIn: false, source: "env" });
    expect(fullAccessOptIn(on, { OCW_ALLOW_FULL_ACCESS: "false" })).toBe(false);
    const off = await loadConfig(home(), {});
    expect(resolveFullAccess(off, { OCW_ALLOW_FULL_ACCESS: "1" })).toEqual({ optIn: true, source: "env" });
    expect(fullAccessOptIn(off, { OCW_ALLOW_FULL_ACCESS: "true" })).toBe(true);
    // Anything else is not a decision: the file decides.
    expect(resolveFullAccess(off, { OCW_ALLOW_FULL_ACCESS: "yes" })).toEqual({
      optIn: false,
      source: "config",
    });
  });

  it("setFullAccessOptIn writes fullAccess.optIn atomically with mode 0600 and keeps the other keys", async () => {
    const h = home();
    writeFileSync(
      join(h, "runtime.json"),
      JSON.stringify({
        serverUrl: "https://ocw.example.com",
        logLevel: "debug",
        fullAccess: { optIn: false },
      }),
    );
    await setFullAccessOptIn(h, true);
    const file = join(h, "runtime.json");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      serverUrl: "https://ocw.example.com",
      logLevel: "debug",
      fullAccess: { optIn: true },
    });
    expect((await loadConfig(h, {})).fullAccess.optIn).toBe(true);
    await setFullAccessOptIn(h, false);
    expect((await loadConfig(h, {})).fullAccess.optIn).toBe(false);
  });

  it("creates runtime.json when missing and refuses to overwrite a malformed one", async () => {
    const h = home();
    await setFullAccessOptIn(h, true);
    expect(JSON.parse(readFileSync(join(h, "runtime.json"), "utf8"))).toEqual({
      fullAccess: { optIn: true },
    });
    const broken = home();
    writeFileSync(join(broken, "runtime.json"), "{ not json");
    await expect(setFullAccessOptIn(broken, true)).rejects.toThrow(/runtime\.json/);
    expect(readFileSync(join(broken, "runtime.json"), "utf8")).toBe("{ not json");
  });
});

describe("Isolated server mark (07.16, D-19)", () => {
  it("is off without the section; on from the file; OCW_ISOLATED_SERVER wins in both directions", async () => {
    expect(resolveIsolatedServer(await loadConfig(home(), {}), {})).toEqual({ on: false, source: "config" });
    expect(resolveIsolatedServer({ isolatedServer: { on: true } }, {})).toEqual({
      on: true,
      source: "config",
    });
    expect(resolveIsolatedServer({ isolatedServer: { on: true } }, { OCW_ISOLATED_SERVER: "0" })).toEqual({
      on: false,
      source: "env",
    });
    expect(
      resolveIsolatedServer({ isolatedServer: { on: false } }, { OCW_ISOLATED_SERVER: "false" }),
    ).toEqual({
      on: false,
      source: "env",
    });
    expect(resolveIsolatedServer({ isolatedServer: { on: false } }, { OCW_ISOLATED_SERVER: "1" })).toEqual({
      on: true,
      source: "env",
    });
    expect(resolveIsolatedServer({ isolatedServer: { on: false } }, { OCW_ISOLATED_SERVER: "true" })).toEqual(
      {
        on: true,
        source: "env",
      },
    );
    // Anything else is not a decision: the file decides.
    expect(resolveIsolatedServer({ isolatedServer: { on: true } }, { OCW_ISOLATED_SERVER: "yes" })).toEqual({
      on: true,
      source: "config",
    });
    expect((await loadConfig(home(), {})).isolatedServer).toEqual({ on: false });
  });

  it("setIsolatedServer writes isolatedServer.on atomically (0600) and keeps fullAccess and runtimeUpdates", async () => {
    const h = home();
    writeFileSync(
      join(h, "runtime.json"),
      JSON.stringify({
        serverUrl: "https://ocw.example.com",
        fullAccess: { optIn: true },
        runtimeUpdates: { level: "notify" },
      }),
    );
    await setIsolatedServer(h, true);
    const file = join(h, "runtime.json");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      serverUrl: "https://ocw.example.com",
      fullAccess: { optIn: true },
      runtimeUpdates: { level: "notify" },
      isolatedServer: { on: true },
    });
    expect((await loadConfig(h, {})).isolatedServer.on).toBe(true);
    await setIsolatedServer(h, false);
    expect((await loadConfig(h, {})).isolatedServer.on).toBe(false);
    const broken = home();
    writeFileSync(join(broken, "runtime.json"), "{ not json");
    await expect(setIsolatedServer(broken, true)).rejects.toThrow(/runtime\.json/);
  });
});

describe("projects section of runtime.json (07.22, D-04, D-19)", () => {
  it("parses a config without projects (defaults) and with a root and a cap", async () => {
    expect((await loadConfig(home(), {})).projects).toEqual({ maxPerTeam: 200, cloneMaxBytes: 1024 ** 3 });
    expect(
      RuntimeConfigSchema.parse({ projects: { root: "/srv/ocw-projects", maxPerTeam: 50 } }).projects,
    ).toEqual({
      root: "/srv/ocw-projects",
      maxPerTeam: 50,
      cloneMaxBytes: 1024 ** 3,
    });
  });

  it("refuses a cap of 0 or above 10000 and a clone size above 8 GiB", () => {
    expect(RuntimeConfigSchema.safeParse({ projects: { maxPerTeam: 0 } }).success).toBe(false);
    expect(RuntimeConfigSchema.safeParse({ projects: { maxPerTeam: 10001 } }).success).toBe(false);
    expect(RuntimeConfigSchema.safeParse({ projects: { maxPerTeam: 10000 } }).success).toBe(true);
    expect(RuntimeConfigSchema.safeParse({ projects: { cloneMaxBytes: 8 * 1024 ** 3 + 1 } }).success).toBe(
      false,
    );
    expect(RuntimeConfigSchema.safeParse({ projects: { cloneMaxBytes: 8 * 1024 ** 3 } }).success).toBe(true);
    expect(RuntimeConfigSchema.safeParse({ projects: { root: "x".repeat(4097) } }).success).toBe(false);
  });
});

describe("Browser opt-in on this device (07.13, D-10, PD-18, PD-27)", () => {
  it("is off by default; on from the file; OCW_ALLOW_BROWSER wins; the sandbox is on unless the owner says container", async () => {
    expect(resolveBrowser({}, {})).toEqual({ optIn: false, source: "default", sandbox: "on" });
    const parsed = await loadConfig(home(), {});
    expect(parsed.browser).toEqual({ optIn: false, sandbox: "on" });
    expect(resolveBrowser(parsed, {})).toEqual({ optIn: false, source: "default", sandbox: "on" });
    const on = RuntimeConfigSchema.parse({ browser: { optIn: true } });
    expect(resolveBrowser(on, {})).toEqual({ optIn: true, source: "config", sandbox: "on" });
    expect(resolveBrowser(on, { OCW_ALLOW_BROWSER: "0" })).toEqual({
      optIn: false,
      source: "env",
      sandbox: "on",
    });
    expect(resolveBrowser(on, { OCW_ALLOW_BROWSER: "false" }).optIn).toBe(false);
    expect(resolveBrowser({}, { OCW_ALLOW_BROWSER: "1" })).toEqual({
      optIn: true,
      source: "env",
      sandbox: "on",
    });
    expect(resolveBrowser({}, { OCW_ALLOW_BROWSER: "true" }).optIn).toBe(true);
    // Anything else is not a decision: the file decides.
    expect(resolveBrowser(on, { OCW_ALLOW_BROWSER: "yes" })).toEqual({
      optIn: true,
      source: "config",
      sandbox: "on",
    });

    const container = RuntimeConfigSchema.parse({ browser: { optIn: true, sandbox: "container" } });
    expect(resolveBrowser(container, {}).sandbox).toBe("container");
    expect(resolveBrowser(on, { OCW_BROWSER_SANDBOX: "container" }).sandbox).toBe("container");
    expect(resolveBrowser(container, { OCW_BROWSER_SANDBOX: "on" }).sandbox).toBe("on");
    expect(resolveBrowser(on, { OCW_BROWSER_SANDBOX: "off" }).sandbox).toBe("on");
    for (const sandbox of ["off", "none", "no-sandbox", true]) {
      expect(
        RuntimeConfigSchema.safeParse({ browser: { optIn: true, sandbox } }).success,
        String(sandbox),
      ).toBe(false);
    }
  });

  it("setBrowserOptIn writes browser.optIn atomically (0600) and keeps every other key, the sandbox mode included", async () => {
    const h = home();
    writeFileSync(
      join(h, "runtime.json"),
      JSON.stringify({
        serverUrl: "https://ocw.example.com",
        fullAccess: { optIn: true },
        browser: { sandbox: "container" },
      }),
    );
    await setBrowserOptIn(h, true);
    const file = join(h, "runtime.json");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      serverUrl: "https://ocw.example.com",
      fullAccess: { optIn: true },
      browser: { sandbox: "container", optIn: true },
    });
    expect((await loadConfig(h, {})).browser).toEqual({ optIn: true, sandbox: "container" });
    await setBrowserOptIn(h, false);
    expect((await loadConfig(h, {})).browser.optIn).toBe(false);
    const broken = home();
    writeFileSync(join(broken, "runtime.json"), "{ not json");
    await expect(setBrowserOptIn(broken, true)).rejects.toThrow(/runtime\.json/);
  });
});

describe("resolveHostKind (07.16, PD-18)", () => {
  /** A home with `install.sh`'s record and the installed bundle (`runtime/current` → `versions/<sha>`). */
  function installedHome(): string {
    const h = realpathSync(home());
    const version = join(h, "runtime", "versions", "abc");
    mkdirSync(version, { recursive: true });
    writeFileSync(join(version, "ocw-runtime.mjs"), "// bundle\n");
    symlinkSync(version, join(h, "runtime", "current"));
    writeFileSync(
      installInfoPath(h),
      JSON.stringify({
        serverUrl: "https://ocw.example.com",
        version: "1.0.0",
        sha256: "a".repeat(64),
        installedAt: new Date().toISOString(),
        nodePath: "/usr/bin/node",
      }),
    );
    return h;
  }

  it("OCW_RUNTIME_HOST desktop or service decides; any other value is ignored", async () => {
    const h = home();
    expect(await resolveHostKind({ env: { OCW_RUNTIME_HOST: "desktop" }, home: h, entry: "/x/cli.js" })).toBe(
      "desktop",
    );
    expect(await resolveHostKind({ env: { OCW_RUNTIME_HOST: "service" }, home: h, entry: "/x/cli.js" })).toBe(
      "service",
    );
    expect(
      await resolveHostKind({ env: { OCW_RUNTIME_HOST: "laptop" }, home: h, entry: "/x/cli.js" }),
    ).toBeNull();
    // The env wins over the install record.
    const installed = installedHome();
    expect(
      await resolveHostKind({
        env: { OCW_RUNTIME_HOST: "desktop" },
        home: installed,
        entry: installedBundlePath(installed),
      }),
    ).toBe("desktop");
  });

  it("service when install.json exists and the running entry is the installed bundle; null otherwise", async () => {
    const h = installedHome();
    expect(await resolveHostKind({ env: {}, home: h, entry: installedBundlePath(h) })).toBe("service");
    // The same file through its resolved version directory.
    expect(
      await resolveHostKind({
        env: {},
        home: h,
        entry: join(h, "runtime", "versions", "abc", "ocw-runtime.mjs"),
      }),
    ).toBe("service");
    expect(await resolveHostKind({ env: {}, home: h, entry: "/opt/elsewhere/cli.js" })).toBeNull();
    expect(await resolveHostKind({ env: {}, home: h, entry: undefined })).toBeNull();
    expect(await resolveHostKind({ env: {}, home: home(), entry: "/x/cli.js" })).toBeNull();
  });
});

describe("Runtime updates level on this device (07.11, D-02)", () => {
  it("defaults to automatic from runtime.json (no file, or no key)", async () => {
    const h = home();
    const config = await loadConfig(h, {});
    expect(config.runtimeUpdates).toEqual({ level: "automatic" });
    expect(resolveRuntimeUpdates(config, {})).toEqual({ level: "automatic", source: "config" });
  });

  it("reads runtimeUpdates.level from the file", async () => {
    const h = home();
    writeFileSync(join(h, "runtime.json"), JSON.stringify({ runtimeUpdates: { level: "notify" } }));
    expect(resolveRuntimeUpdates(await loadConfig(h, {}), {})).toEqual({ level: "notify", source: "config" });
  });

  it("OCW_RUNTIME_UPDATES wins over the file; an invalid value is ignored", async () => {
    const h = home();
    writeFileSync(join(h, "runtime.json"), JSON.stringify({ runtimeUpdates: { level: "automatic" } }));
    const config = await loadConfig(h, {});
    expect(resolveRuntimeUpdates(config, { OCW_RUNTIME_UPDATES: "off" })).toEqual({
      level: "off",
      source: "env",
    });
    expect(resolveRuntimeUpdates(config, { OCW_RUNTIME_UPDATES: " Notify " })).toEqual({
      level: "notify",
      source: "env",
    });
    expect(resolveRuntimeUpdates(config, { OCW_RUNTIME_UPDATES: "sometimes" })).toEqual({
      level: "automatic",
      source: "config",
    });
  });

  it("an unknown level in the file is refused like any other invalid key", async () => {
    const h = home();
    writeFileSync(join(h, "runtime.json"), JSON.stringify({ runtimeUpdates: { level: "always" } }));
    await expect(loadConfig(h, {})).rejects.toThrow();
  });

  it("setRuntimeUpdatesLevel writes runtimeUpdates.level atomically with mode 0600 and keeps every other key", async () => {
    const h = home();
    writeFileSync(
      join(h, "runtime.json"),
      JSON.stringify({
        serverUrl: "https://ocw.example.com",
        fullAccess: { optIn: true },
        runtimeUpdates: { level: "automatic" },
      }),
    );
    await setRuntimeUpdatesLevel(h, "notify");
    const file = join(h, "runtime.json");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      serverUrl: "https://ocw.example.com",
      fullAccess: { optIn: true },
      runtimeUpdates: { level: "notify" },
    });
    const config = await loadConfig(h, {});
    expect(resolveRuntimeUpdates(config, {})).toEqual({ level: "notify", source: "config" });
    expect(config.fullAccess.optIn).toBe(true);
    await setRuntimeUpdatesLevel(h, "off");
    expect(resolveRuntimeUpdates(await loadConfig(h, {}), {})).toEqual({ level: "off", source: "config" });
    // Full access written afterwards keeps the level too (one shared writer).
    await setFullAccessOptIn(h, false);
    expect(JSON.parse(readFileSync(file, "utf8")).runtimeUpdates).toEqual({ level: "off" });
  });

  it("setRuntimeUpdatesLevel creates runtime.json when missing, refuses a malformed one and an unknown level", async () => {
    const h = home();
    await setRuntimeUpdatesLevel(h, "off");
    expect(JSON.parse(readFileSync(join(h, "runtime.json"), "utf8"))).toEqual({
      runtimeUpdates: { level: "off" },
    });
    const broken = home();
    writeFileSync(join(broken, "runtime.json"), "{ not json");
    await expect(setRuntimeUpdatesLevel(broken, "notify")).rejects.toThrow(/runtime\.json/);
    expect(readFileSync(join(broken, "runtime.json"), "utf8")).toBe("{ not json");
    const list = home();
    writeFileSync(join(list, "runtime.json"), "[]");
    await expect(setRuntimeUpdatesLevel(list, "notify")).rejects.toThrow(
      "cannot update runtime.json: it is not a JSON object",
    );
    await expect(setRuntimeUpdatesLevel(h, "sometimes" as never)).rejects.toThrow();
    expect(JSON.parse(readFileSync(join(h, "runtime.json"), "utf8"))).toEqual({
      runtimeUpdates: { level: "off" },
    });
  });
});

describe("pairing records in runtime.json (07.12, D-06, PD-09)", () => {
  it("loads a runtime.json written before 07.12 unchanged (no deviceId, webUrl or pairedWith)", async () => {
    const h = home();
    writeFileSync(
      join(h, "runtime.json"),
      JSON.stringify({ serverUrl: "https://ocw.example.com", deviceName: "build-01" }),
    );
    const config = await loadConfig(h, {});
    expect(config.serverUrl).toBe("https://ocw.example.com");
    expect(config.deviceName).toBe("build-01");
    expect(config.deviceId).toBeUndefined();
    expect(config.webUrl).toBeUndefined();
    expect(config.pairedWith).toBeUndefined();
  });

  it("keeps deviceId, webUrl and pairedWith when pairing wrote them", async () => {
    const h = home();
    const pairing = {
      deviceId: "0199f0a0-0000-7000-8000-000000000001",
      webUrl: "https://ocw.example.com",
      pairedWith: { organization: "Acme", owner: "Ada Lovelace", at: "2026-10-29T10:00:00.000Z" },
    };
    writeFileSync(
      join(h, "runtime.json"),
      JSON.stringify({ serverUrl: "https://api.ocw.example.com", ...pairing }),
    );
    expect(await loadConfig(h, {})).toMatchObject(pairing);
  });

  it("refuses a webUrl that is not a URL, like any other invalid key", async () => {
    const h = home();
    writeFileSync(join(h, "runtime.json"), JSON.stringify({ webUrl: "settings/devices" }));
    await expect(loadConfig(h, {})).rejects.toThrow();
    writeFileSync(join(h, "runtime.json"), JSON.stringify({ deviceId: "build-01" }));
    await expect(loadConfig(h, {})).rejects.toThrow();
    writeFileSync(join(h, "runtime.json"), JSON.stringify({ pairedWith: { organization: "Acme" } }));
    await expect(loadConfig(h, {})).rejects.toThrow();
  });
});

describe("ProjectRegistry.resolveRef (07.12, D-07)", () => {
  /** A registry in a temp OCW home with `web` and two directories both named `api`. */
  async function registry() {
    const root = realpathSync(home());
    const ocw = join(root, "ocw");
    mkdirSync(ocw);
    for (const d of ["one/api", "two/api", "web"]) mkdirSync(join(root, d), { recursive: true });
    const reg = new ProjectRegistry(ocw);
    await reg.load();
    const api1 = await reg.add(join(root, "one", "api"));
    const api2 = await reg.add(join(root, "two", "api"));
    const web = await reg.add(join(root, "web"));
    return { root, ocw, reg, api1, api2, web };
  }

  it("finds a project by its exact localId, its directory (also through a symlink, ./ and ~/) or a unique name", async () => {
    const { root, reg, api1, api2, web } = await registry();
    expect(await reg.resolveRef(api2.localId)).toEqual(api2);
    expect(await reg.resolveRef(join(root, "one", "api"))).toEqual(api1);
    expect(await reg.resolveRef(`${join(root, "web")}/`)).toEqual(web);
    symlinkSync(join(root, "web"), join(root, "web-link"));
    expect(await reg.resolveRef(join(root, "web-link"))).toEqual(web);
    expect(await reg.resolveRef("./two/api", { cwd: root })).toEqual(api2);
    expect(await reg.resolveRef("~/one/api", { userHome: root })).toEqual(api1);
    expect(await reg.resolveRef("web")).toEqual(web);
  });

  it("still finds a project by its directory after the directory was deleted", async () => {
    const { root, reg, web } = await registry();
    rmSync(join(root, "web"), { recursive: true });
    expect(await reg.resolveRef(join(root, "web"))).toEqual(web);
  });

  it("refuses an ambiguous name listing the candidates by name and id", async () => {
    const { reg, api1, api2 } = await registry();
    await expect(reg.resolveRef("api")).rejects.toThrow(
      `ambiguous: api (${api1.localId}), api (${api2.localId}); use the id or the directory`,
    );
  });

  it("refuses a name or a directory that matches nothing, listing what is registered", async () => {
    const { root, reg, api1, web } = await registry();
    const err = (await reg.resolveRef("nope").catch((e: unknown) => e)) as Error;
    expect(err.message).toContain('no registered project matches "nope"');
    expect(err.message).toContain(`api (${api1.localId})`);
    expect(err.message).toContain(`web (${web.localId})`);
    await expect(reg.resolveRef(join(root, "elsewhere"))).rejects.toThrow("no registered project matches");
    const empty = new ProjectRegistry(home());
    await empty.load();
    await expect(empty.resolveRef("api")).rejects.toThrow(
      'no registered project matches "api"; none are registered',
    );
  });
});

describe("ProjectRegistry: projects without git", () => {
  it("registers a folder in no repository as it is, announced with git false and no branch or path", async () => {
    const root = realpathSync(home());
    const notes = join(root, "notes");
    mkdirSync(notes);
    writeFileSync(join(notes, "todo.md"), "- one\n");
    mkdirSync(join(root, "ocw"));
    const reg = new ProjectRegistry(join(root, "ocw"));
    await reg.load();
    const p = await reg.add(notes);
    expect(p).toMatchObject({ path: notes, name: "notes", gitRemote: null, defaultBranch: null, git: false });
    expect(readdirSync(notes)).toEqual(["todo.md"]);
    expect(reg.toSynced()).toEqual([
      { localId: p.localId, name: "notes", gitRemote: null, defaultBranch: null, git: false },
    ]);
    expect(JSON.stringify(reg.toSynced())).not.toContain(root);
  });

  it("a repository is announced with git true; an entry written before the flag loads and is announced without it", async () => {
    const root = realpathSync(home());
    const repo = join(root, "repo");
    mkdirSync(repo);
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    const ocw = join(root, "ocw");
    mkdirSync(ocw);
    const old = {
      localId: "lp_old",
      path: join(root, "old"),
      name: "old",
      gitRemote: null,
      defaultBranch: "main",
    };
    writeFileSync(
      join(ocw, "projects.json"),
      JSON.stringify({ projects: [{ ...old, addedAt: "2026-01-01T00:00:00.000Z" }] }),
    );
    const reg = new ProjectRegistry(ocw);
    await reg.load();
    const p = await reg.add(repo);
    expect(p).toMatchObject({ defaultBranch: "main", git: true });
    expect(reg.toSynced()).toEqual([
      { localId: "lp_old", name: "old", gitRemote: null, defaultBranch: "main" },
      { localId: p.localId, name: "repo", gitRemote: null, defaultBranch: "main", git: true },
    ]);
  });

  // Quick 261119-ngw: the server decides a bot session's worktree from the announced flag, so it is re-detected live:
  // an entry written before the flag, or a folder whose git changed since it was added, is announced as it is now.
  it("refreshGit re-detects every project's git, saves it, and leaves a missing folder as it was", async () => {
    const root = realpathSync(home());
    const ocw = join(root, "ocw");
    mkdirSync(ocw);
    const plain = join(root, "plain");
    mkdirSync(plain);
    const repo = join(root, "repo");
    mkdirSync(repo);
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    const entry = (localId: string, path: string, git?: boolean) => ({
      localId,
      path,
      name: localId,
      gitRemote: null,
      defaultBranch: null,
      ...(git === undefined ? {} : { git }),
      addedAt: "2026-01-01T00:00:00.000Z",
    });
    writeFileSync(
      join(ocw, "projects.json"),
      JSON.stringify({
        projects: [
          entry("lp_plain", plain),
          entry("lp_repo", repo, false),
          entry("lp_gone", join(root, "gone"), true),
        ],
      }),
    );
    const reg = new ProjectRegistry(ocw);
    await reg.load();
    expect(await reg.refreshGit()).toBe(true);
    expect(reg.toSynced().map((p) => [p.localId, p.git])).toEqual([
      ["lp_plain", false],
      ["lp_repo", true],
      ["lp_gone", true],
    ]);
    const saved = JSON.parse(readFileSync(join(ocw, "projects.json"), "utf8")) as {
      projects: Array<{ localId: string; git?: boolean }>;
    };
    expect(saved.projects.map((p) => p.git)).toEqual([false, true, true]);
    expect(await reg.refreshGit()).toBe(false);
  });

  // A v0.6.8 entry can name its folder through a symbolic link. Sessions bind only a canonical folder, so the
  // registry loads each entry by its real path and keeps a missing folder as it was.
  it("loads a project registered through a symbolic link by its real path", async () => {
    const root = realpathSync(home());
    const ocw = join(root, "ocw");
    mkdirSync(ocw);
    const real = join(root, "AUTOFY- EM");
    mkdirSync(join(real, "Agente_Respuestas"), { recursive: true });
    mkdirSync(join(root, "AUTOFY - VH"));
    symlinkSync("../AUTOFY- EM", join(root, "AUTOFY - VH", "EstudioMotor"));
    const linked = join(root, "AUTOFY - VH", "EstudioMotor", "Agente_Respuestas");
    const entry = (localId: string, path: string) => ({
      localId,
      path,
      name: localId,
      gitRemote: null,
      defaultBranch: null,
      addedAt: "2026-01-01T00:00:00.000Z",
    });
    writeFileSync(
      join(ocw, "projects.json"),
      JSON.stringify({ projects: [entry("lp_linked", linked), entry("lp_gone", join(root, "gone"))] }),
    );
    const reg = new ProjectRegistry(ocw);
    await reg.load();
    expect(reg.get("lp_linked")?.path).toBe(join(real, "Agente_Respuestas"));
    expect(reg.get("lp_gone")?.path).toBe(join(root, "gone"));
    expect((await reg.add(linked)).localId).toBe("lp_linked");
  });
});

describe("Terminals opt-in on this device (ADR-0203)", () => {
  it("is off until this device's own switch or its environment turns it on; the environment wins", async () => {
    expect(resolveTerminal(RuntimeConfigSchema.parse({}), {})).toEqual({ optIn: false, source: "default" });
    const dir = home();
    await setTerminalOptIn(dir, true);
    const on = await loadConfig(dir);
    expect(resolveTerminal(on, {})).toEqual({ optIn: true, source: "config" });
    expect(resolveTerminal(on, { OCW_ALLOW_TERMINAL: "0" })).toEqual({ optIn: false, source: "env" });
    expect(resolveTerminal({}, { OCW_ALLOW_TERMINAL: "true" })).toEqual({ optIn: true, source: "env" });
    // Anything else in the variable is not a yes.
    expect(resolveTerminal({}, { OCW_ALLOW_TERMINAL: "yes please" }).optIn).toBe(false);
    await setTerminalOptIn(dir, false);
    expect(resolveTerminal(await loadConfig(dir), {}).optIn).toBe(false);
  });
});
