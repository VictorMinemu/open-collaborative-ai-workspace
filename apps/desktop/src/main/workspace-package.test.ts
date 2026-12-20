import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import {
  assertPackageMode,
  inspectWorkspacePackage,
  verifyWorkspacePackage,
} from "../../scripts/workspace-artifact";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const hash = (data: string) => createHash("sha256").update(data).digest("hex");
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ocw-artifact-")));
  roots.push(root);
  const output = join(root, "release", "mac-arm64", "OCW.app", "Contents");
  const executable = join(output, "MacOS", "OCW");
  const resources = join(output, "Resources");
  const main = "OCW_PACKAGED_LOGIN_TEST_ENTRY";
  const dist = join(root, "dist");
  function put(path: string, content: string) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content, { mode: 0o700 });
  }
  put(executable, "packaged");
  put(join(dist, "main/index.cjs"), main);
  put(join(dist, "main/build-flags.json"), '{"releaseBuild":false}');
  put(join(dist, "renderer/workspace/assets.json"), '{"version":1}');
  put(join(resources, "app.asar"), `${main}{"releaseBuild":false}{"version":1}`);
  const daemon = {
    file: "ocw-runtime.mjs",
    sha256: hash("daemon"),
    bytes: 6,
    checkoutHelpers: [],
    folderHelpers: [],
  };
  for (const dir of [dist, resources]) {
    put(join(dir, "daemon/manifest.json"), JSON.stringify(daemon));
    put(join(dir, "daemon/ocw-runtime.mjs"), "daemon");
  }
  const input = {
    root,
    platform: "darwin",
    arch: "arm64",
    mode: "proof",
    source: hash("source"),
    fixture: hash("fixture"),
    tools: hash("tools"),
  } as const;
  return { input, executable, resources, put };
}
it("selects only the exact packaged binary and binds every launch to the current inputs", () => {
  const { input, executable, put } = fixture();
  const frozen = inspectWorkspacePackage(input);
  expect(verifyWorkspacePackage(input, frozen)).toBe(executable);
  for (const key of ["source", "tools", "fixture"])
    expect(() => verifyWorkspacePackage({ ...input, [key]: hash("changed") }, frozen)).toThrow();
  put(executable, "replacement");
  expect(() => verifyWorkspacePackage(input, frozen)).toThrow();
});
it("rejects ambiguous output, missing launch permission, linked and incomplete executables", () => {
  const { input, executable, put } = fixture();
  put(join(input.root, "release", "old", "OCW.app", "Contents", "MacOS", "OCW"), "other");
  expect(() => inspectWorkspacePackage(input)).toThrow();
  rmSync(join(input.root, "release", "old"), { recursive: true });
  if (process.platform !== "win32") {
    chmodSync(executable, 0o600);
    expect(() => inspectWorkspacePackage(input)).toThrow();
    copyFileSync(executable, join(input.root, "outside"));
    chmodSync(join(input.root, "outside"), 0o700);
    rmSync(executable);
    symlinkSync(join(input.root, "outside"), executable);
    expect(() => inspectWorkspacePackage(input)).toThrow();
  }
  rmSync(executable);
  expect(() => inspectWorkspacePackage(input)).toThrow();
});
it("rejects changed archives and daemons before launch, even on a second inspection", () => {
  const { input, resources, put } = fixture();
  const frozen = inspectWorkspacePackage(input);
  put(join(resources, "app.asar"), "wrong");
  expect(() => verifyWorkspacePackage(input, frozen)).toThrow();
  expect(() => inspectWorkspacePackage(input)).toThrow();
  const other = fixture();
  other.put(join(other.resources, "daemon", "ocw-runtime.mjs"), "other");
  expect(() => inspectWorkspacePackage(other.input)).toThrow();
});
it("separates compiled proof, ordinary and release builds with no runtime selector", () => {
  for (const mode of ["ordinary", "release"] as const) {
    expect(() => assertPackageMode(Buffer.from("plain"), mode)).not.toThrow();
    for (const snippet of [
      "OCW_PACKAGED_LOGIN_TEST_ENTRY",
      "--proof-entry",
      "OCW_WORKSPACE_PROOF",
      "workspace-proof.ts",
    ]) {
      expect(() => assertPackageMode(Buffer.from(snippet), mode)).toThrow();
    }
  }
  expect(() => assertPackageMode(Buffer.from("plain"), "proof")).toThrow();
  expect(() => assertPackageMode(Buffer.from("OCW_PACKAGED_LOGIN_TEST_ENTRY"), "proof")).not.toThrow();
});

it("binds the staged development shell, renderer and daemon to one measured build", async () => {
  const { developmentDigest } = await import(
    new URL("../../scripts/packaged-workspace.mjs", import.meta.url).href
  );
  const base = realpathSync(mkdtempSync(join(tmpdir(), "ocw-development-")));
  roots.push(base);
  const paths = [
    "desktop/package.json",
    "desktop/dist/main/index.cjs",
    "desktop/dist/renderer/workspace/index.html",
    "local-runtime/ocw-runtime.mjs",
  ].map((name) => join(base, name));
  for (const path of paths) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "baseline");
  }
  const first = developmentDigest(base);
  expect(first).toMatch(/^[a-f0-9]{64}$/);
  for (const path of paths) {
    writeFileSync(path, "changed");
    expect(developmentDigest(base)).not.toBe(first);
    writeFileSync(path, "baseline");
  }
  expect(developmentDigest(base)).toBe(first);
});

it("accepts only the exact adoption scenario in the ordinary installed shell", () => {
  // Exercise the real parser. The release environment is forbidden on this
  // test runner and stops validation before the machine lock or build.
  const scenario = "daemon-adoption.e2e.ts";
  const check = (entry: string, ...specs: string[]) => {
    const attempt = spawnSync(
      process.execPath,
      [fileURLToPath(new URL("../../scripts/packaged-workspace.mjs", import.meta.url)), entry, ...specs],
      {
        env: { OCW_RELEASE_BUILD: "1", SystemRoot: process.env.SystemRoot },
        encoding: "utf8",
        stdio: ["ignore", "ignore", "pipe"],
        timeout: 4000,
      },
    );
    expect(attempt.status).toBe(1);
    if (attempt.stderr?.includes("Error: Unexpected build environment")) return "accepted";
    if (attempt.stderr?.includes("Error: Choose the package entry")) return "refused";
    return "unexpected";
  };
  for (const spec of [
    "workspace-auth",
    "workspace-session",
    "workspace-routes",
    "workspace-viewers",
    "mini-app",
  ]) {
    for (const mode of ["--ordinary", "--proof-entry"])
      expect(check(mode, `${spec}.e2e.ts`)).toBe("accepted");
  }
  for (const spec of ["quick-chat", "workspace-windows", "power"]) {
    expect(check("--ordinary", `${spec}.e2e.ts`)).toBe("accepted");
    expect(check("--proof-entry", `${spec}.e2e.ts`)).toBe("refused");
  }
  const continuity = "desktop-continuity.e2e.ts";
  expect(check("--development", continuity)).toBe("accepted");
  expect(check("--ordinary", continuity)).toBe("refused");
  expect(check("--proof-entry", continuity)).toBe("refused");
  expect(check("--development", scenario)).toBe("refused");
  expect(check("--development", continuity, continuity)).toBe("refused");
  expect(check("--development", continuity, "power.e2e.ts")).toBe("refused");
  expect(check("--ordinary", scenario)).toBe("accepted");
  expect(check("--proof-entry", scenario)).toBe("refused");
  expect(check("--ordinary", scenario, scenario)).toBe("refused");
  expect(check("--ordinary", "daemon-adoption-extra.e2e.ts")).toBe("refused");
});

it("counts installed modules, styles and navigations even with missing custom scheme timing entries", async () => {
  const login = "ocw-app://workspace/login";
  const module = { type: "module", src: "ocw-app://workspace/assets/index-1.js" };
  const css = { href: "ocw-app://workspace/assets/index-2.css", disabled: false };
  const resources: string[] = [];
  const theme = {
    type: "text/plain",
    id: "ocw-installed-theme",
    src: "",
    hasAttribute: (name: string) => name === "src" && theme.src !== "",
  };
  const scripts = [{ ...module, id: "", hasAttribute: (name: string) => name === "src" }, theme];
  const mounted = { childElementCount: 2, contains: (item: unknown) => item === theme };
  const docs = [{ name: login }];
  vi.stubGlobal("location", { href: login });
  vi.stubGlobal("performance", {
    now: performance.now.bind(performance),
    getEntriesByType: (kind: string) => (kind === "navigation" ? docs : resources.map((name) => ({ name }))),
  });
  vi.stubGlobal("document", {
    scripts,
    styleSheets: [css],
    querySelectorAll: () => [css],
    getElementById: () => mounted,
  });
  vi.doMock("@playwright/test", () => ({ expect }));
  try {
    const { packageResources } = await import("../../e2e/support/workspace-application.js");
    const page = {
      waitForLoadState: async () => {},
      locator: () => ({ first: () => ({ waitFor: async () => {} }) }),
      evaluate: async (fn: (login: string) => unknown, url: string) => fn(url),
    } as unknown as Parameters<typeof packageResources>[0];
    const record = vi.fn();
    await expect(packageResources(page, record)).resolves.toBeUndefined();
    expect(record).toHaveBeenCalledWith(465, [2, 1, 1, 1, 1, 1, 0, 0, 0, 1]);
    scripts.push({ ...theme, id: "extra" });
    await expect(packageResources(page)).rejects.toThrow();
    scripts.pop();
    for (const type of ["", "module", "text/javascript", "application/json"]) {
      theme.type = type;
      await expect(packageResources(page)).rejects.toThrow();
    }
    theme.type = "text/plain";
    theme.id = "other";
    await expect(packageResources(page)).rejects.toThrow();
    theme.id = "ocw-installed-theme";
    theme.src = "ocw-app://workspace/assets/other.js";
    await expect(packageResources(page)).rejects.toThrow();
    theme.src = "";
    scripts[0]!.src = "https://workspace.invalid/index.js";
    await expect(packageResources(page)).rejects.toThrow();
    scripts[0]!.src = "ocw-app://workspace/assets/index-1.js";
    css.disabled = true;
    await expect(packageResources(page)).rejects.toThrow();
    css.disabled = false;
    mounted.childElementCount = 1;
    await expect(packageResources(page)).rejects.toThrow();
    mounted.childElementCount = 2;
    resources.push("https://workspace.invalid/assets/other.js");
    await expect(packageResources(page)).rejects.toThrow();
    resources.length = 0;
    docs.push({ name: login });
    await expect(packageResources(page)).rejects.toThrow();
  } finally {
    vi.unstubAllGlobals();
    vi.doUnmock("@playwright/test");
  }
});

it("retains the launched process when Playwright drops its Electron handle on close", async () => {
  vi.doMock("@playwright/test", () => ({ expect }));
  try {
    const { trackDesktopProcess } = await import("../../e2e/support/workspace-application.js");
    function session() {
      let disposed = false;
      const child: { exitCode: number | null; signalCode: NodeJS.Signals | null; stderr: null } = {
        exitCode: null,
        signalCode: null,
        stderr: null,
      };
      const application = {
        process: vi.fn(() => {
          if (disposed) throw Error("Disposed Electron handle");
          return child;
        }),
        close: vi.fn(async () => {
          if (disposed) throw Error("Unexpected second close");
          disposed = true;
        }),
      };
      return { child, application, run: trackDesktopProcess(application) };
    }
    const success = session();
    expect(success.run.active()).toBe(true);
    await success.run.close();
    expect(success.run.active()).toBe(false);
    await success.run.close();
    expect(success.application.process).toHaveBeenCalledOnce();
    expect(success.application.close).toHaveBeenCalledOnce();
    const interrupted = session();
    interrupted.child.signalCode = "SIGTERM";
    expect(interrupted.run.active()).toBe(false);
    await interrupted.run.close();
    expect(interrupted.application.close).not.toHaveBeenCalled();
    const exited = session();
    exited.child.exitCode = 1;
    expect(exited.run.active()).toBe(false);
    await exited.run.close();
    expect(exited.application.close).not.toHaveBeenCalled();
    const pending = session();
    await Promise.all([pending.run.close(), pending.run.close()]);
    expect(pending.application.close).toHaveBeenCalledOnce();
  } finally {
    vi.doUnmock("@playwright/test");
  }
});

it("uses an idle observation only as a diagnostic after a native focus check fails", async () => {
  const failure = new Error("Focus was not acquired");
  let focused = false;
  vi.resetModules();
  vi.doMock("@playwright/test", () => ({
    expect: {
      poll: (observe: () => Promise<boolean>) => ({
        toBe: async (expected: boolean) => {
          if ((await observe()) !== expected) throw failure;
        },
      }),
    },
  }));
  try {
    const { expectWindowFocus } = await import("../../e2e/support/workspace-application.js");
    let idle = "locked";
    const probe = vi.fn(() => {
      if (idle === "failure") throw new Error("Status unavailable");
      return idle;
    });
    const application = {
      evaluate: async (read: (electron: { powerMonitor: { getSystemIdleState: () => string } }) => unknown) =>
        read({ powerMonitor: { getSystemIdleState: probe } }),
    } as unknown as Parameters<typeof expectWindowFocus>[0];
    const checks = Array<number>(27).fill(0);
    checks[0] = 111;
    const run = () => expectWindowFocus(application, checks, async () => focused);
    focused = true;
    await run();
    expect(probe).not.toHaveBeenCalled();
    expect(checks[26]).toBe(0);
    focused = false;
    for (const [value, marker] of [
      ["locked", 3],
      ["active", 2],
      ["idle", 2],
      ["unknown", 4],
      ["failure", 4],
    ] as const) {
      idle = value;
      await expect(run()).rejects.toBe(failure);
      expect(checks[0]).toBe(111);
      expect(checks[26]).toBe(marker);
    }
  } finally {
    vi.doUnmock("@playwright/test");
    vi.resetModules();
  }
});
