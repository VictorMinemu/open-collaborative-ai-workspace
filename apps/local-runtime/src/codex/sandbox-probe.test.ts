import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { RuntimeInfo } from "@ocw/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WORKER_AUTH, workerEnv } from "../local-folders/adapter-guard.js";
import { CodexRuntime, type SpawnAppServer } from "./codex-runtime.js";
import { detectCodex } from "./detect.js";
import { CodexSandboxProbe, type ProbeExec } from "./sandbox-probe.js";

const success = { code: 0, stdout: "", stderr: "" };
let folder: string;
let binary: string;

beforeEach(() => {
  folder = realpathSync(mkdtempSync(join(tmpdir(), "ocw-probe-test-")));
  binary = join(folder, "codex");
  writeFileSync(binary, "synthetic CLI", { mode: 0o700 });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(folder, { recursive: true, force: true });
});

function replaceBinary() {
  const replacement = join(folder, "new-codex");
  writeFileSync(replacement, "replacement CLI", { mode: 0o700 });
  renameSync(replacement, binary);
}

function fakeDetect(sandbox: CodexSandboxProbe) {
  return detectCodex({
    codexPath: binary,
    sandbox,
    exec: async (file, args) => {
      expect(file).toBe(binary);
      if (args.join(" ") === "--version") return { ...success, stdout: "codex-cli 0.172.0" };
      if (args.join(" ") === "login status") return { ...success, stderr: "Logged in via ChatGPT" };
      throw new Error("Unexpected discovery operation");
    },
  });
}

describe("bounded Codex Linux sandbox qualification", () => {
  it.each(["system", "bundled"])(
    "runs the selected executable with a clean disposable workspace and %s helper",
    async (helper) => {
      vi.stubEnv("OCW_SESSION", "private-canary");
      vi.stubEnv("CODEX_HOME", "private-canary");
      vi.stubEnv("OPENAI_API_KEY", "private-canary");
      vi.stubEnv("HTTPS_PROXY", "private-canary");
      let cwd = "";
      const run = vi.fn<ProbeExec>(async (file, args, deadline, options) => {
        expect(file).toBe(binary);
        expect(args).toEqual([
          "-c",
          'sandbox_mode="read-only"',
          "sandbox",
          "--",
          "/usr/bin/test",
          "!",
          "-w",
          ".",
        ]);
        expect(deadline).toBeGreaterThan(0);
        expect(deadline).toBeLessThanOrEqual(10000);
        expect(options.maxBuffer).toBeLessThanOrEqual(64 * 1024);
        cwd = options.cwd;
        expect(cwd).not.toBe(folder);
        expect(options.env.HOME).toBe(cwd);
        expect(existsSync(options.env.CODEX_HOME!)).toBe(true);
        expect(options.env.TMPDIR).not.toBe(cwd);
        expect(existsSync(options.env.TMPDIR!)).toBe(true);
        expect(options.env.CODEX_HOME!.startsWith(options.env.TMPDIR!)).toBe(false);
        expect(Object.keys(options.env).sort()).toEqual(["CODEX_HOME", "HOME", "LANG", "PATH", "TMPDIR"]);
        expect(JSON.stringify(options.env)).not.toContain("private-canary");
        return { ...success, stderr: helper === "bundled" ? "synthetic bundled helper warning" : "" };
      });
      const probe = new CodexSandboxProbe({ platform: "linux", release: "6.6.1", exec: run });
      expect(probe.ready(binary)).toBe(false);
      const info = await fakeDetect(probe);
      expect(run).toHaveBeenCalledOnce();
      expect(info).toEqual({ id: "codex", installed: true, loggedIn: true, version: "0.172.0" });
      expect(probe.ready(binary)).toBe(true);
      expect(existsSync(cwd)).toBe(false);
    },
  );

  it.each([
    ["unavailable user namespace", { ...success, code: 1, stderr: "private-canary" }],
    ["missing exit status", { ...success, code: null }],
    ["output over budget", { ...success, stderr: "x".repeat(65537) }],
    ["unexpected output", { ...success, stdout: "private-canary" }],
  ] as const)("keeps a successful login separate from %s", async (_label, result) => {
    const sandbox = new CodexSandboxProbe({ platform: "linux", release: "6.6.1", exec: async () => result });
    const info = await fakeDetect(sandbox);
    expect(info).toEqual({
      id: "codex",
      installed: true,
      loggedIn: true,
      version: "0.172.0",
      unavailable: "sandbox_unavailable",
    });
    expect(RuntimeInfo.parse(info)).toEqual(info);
    expect(RuntimeInfo.safeParse({ ...info, unavailable: "private-canary" }).success).toBe(false);
    expect(RuntimeInfo.safeParse({ ...info, id: "claude-code" }).success).toBe(false);
    expect(
      RuntimeInfo.safeParse({
        ...info,
        capabilities: {
          supportsPermissionModes: ["fullAccess"],
          supportsImages: false,
          supportsResume: false,
          supportsSteer: false,
        },
      }).success,
    ).toBe(false);
    expect(sandbox.ready(binary)).toBe(false);
  });

  it("rejects WSL1 before execution and uses the Linux path on WSL2", async () => {
    const run = vi.fn<ProbeExec>(async () => success);
    const wsl1 = new CodexSandboxProbe({ platform: "linux", release: "4.4.0-19041-Microsoft", exec: run });
    expect((await fakeDetect(wsl1)).unavailable).toBe("sandbox_unavailable");
    expect(run).not.toHaveBeenCalled();
    const wsl2 = new CodexSandboxProbe({
      platform: "linux",
      release: "5.15.153.1-microsoft-standard-WSL2",
      exec: run,
    });
    expect((await fakeDetect(wsl2)).unavailable).toBeUndefined();
    expect(run).toHaveBeenCalledOnce();
  });

  it("does not require the separate Linux operation on another host", async () => {
    const run = vi.fn<ProbeExec>(async () => success);
    const sandbox = new CodexSandboxProbe({ platform: "darwin", release: "25", exec: run });
    expect((await fakeDetect(sandbox)).unavailable).toBeUndefined();
    expect(run).not.toHaveBeenCalled();
  });

  it("requires the actual transparent TCP path when requested, even with ordinary sandbox success", async () => {
    const run = vi.fn<ProbeExec>(async (_file, args) =>
      args.includes("--transparent-tcp")
        ? { ...success, code: 1, stderr: "isolated relay unavailable" }
        : success,
    );
    const ordinary = new CodexSandboxProbe({ platform: "linux", release: "6.6", exec: run });
    const transparent = new CodexSandboxProbe({
      platform: "linux",
      release: "6.6",
      exec: run,
      transparentTcp: true,
    });
    expect((await fakeDetect(ordinary)).unavailable).toBeUndefined();
    expect((await fakeDetect(transparent)).unavailable).toEqual("sandbox_unavailable");
    expect(run.mock.calls[1]?.[1]).toContain("--transparent-tcp");
  });

  it("shares concurrent inventory and catalog discovery without reporting a false sandbox refusal", async () => {
    const run = vi.fn<ProbeExec>(async () => success);
    const sandbox = new CodexSandboxProbe({ platform: "linux", release: "6.6", exec: run });
    const runtime = new CodexRuntime({
      codexPath: binary,
      sandbox,
      detect: async () => ({ id: "codex", installed: true, loggedIn: false, version: "0.172.0" }),
    });
    const [inventory, , status] = await Promise.all([runtime.detect(), runtime.catalog(), runtime.detect()]);
    expect(inventory.unavailable).toBeUndefined();
    expect(status.unavailable).toBeUndefined();
    expect(runtime.executionUnavailable).toBeUndefined();
    expect(run).toHaveBeenCalledOnce();
    run.mockResolvedValue({ ...success, code: 1 });
    expect((await runtime.detect()).unavailable).toBe("sandbox_unavailable");
    expect(runtime.executionUnavailable).toBe("sandbox_unavailable");
  });

  it("never joins a pending detection across an install refresh", async () => {
    const first = Promise.withResolvers<typeof success>();
    const active = Promise.withResolvers<void>();
    const run = vi
      .fn<ProbeExec>(async () => success)
      .mockImplementationOnce(() => {
        active.resolve();
        return first.promise;
      });
    const sandbox = new CodexSandboxProbe({ platform: "linux", release: "6.6", exec: run });
    const runtime = new CodexRuntime({
      codexPath: binary,
      sandbox,
      detect: async () => ({ id: "codex", installed: true, loggedIn: true, version: "0.172.0" }),
    });
    const old = runtime.detect();
    await active.promise;
    runtime.refreshInstall();
    expect(runtime.executionUnavailable).toBe("sandbox_unavailable");
    expect((await runtime.detect()).unavailable).toBeUndefined();
    first.resolve(success);
    expect((await old).unavailable).toBe("sandbox_unavailable");
    expect(runtime.executionUnavailable).toBeUndefined();
  });

  it("never joins old version or login evidence to a replacement binary", async () => {
    const sandbox = new CodexSandboxProbe({ platform: "linux", release: "6.6", exec: async () => success });
    const report = await detectCodex({
      codexPath: binary,
      sandbox,
      exec: async (_file, args) => {
        if (args[0] === "--version") return { ...success, stdout: "codex-cli 0.160.0" };
        replaceBinary();
        return { ...success, stderr: "Logged in via ChatGPT" };
      },
    });
    expect(report.unavailable).toBe("sandbox_unavailable");
    expect(sandbox.ready(binary)).toBe(false);
  });

  it("invalidates proof on replacement, including an executable that moves during a probe", async () => {
    let replace = false;
    const probe = new CodexSandboxProbe({
      platform: "linux",
      release: "6.6",
      exec: async () => {
        if (replace) replaceBinary();
        return success;
      },
    });
    expect((await fakeDetect(probe)).unavailable).toBeUndefined();
    expect(probe.ready(binary)).toBe(true);
    replaceBinary();
    expect(probe.ready(binary)).toBe(false);
    replace = true;
    expect((await fakeDetect(probe)).unavailable).toBe("sandbox_unavailable");
    replace = false;
    expect((await fakeDetect(probe)).unavailable).toBeUndefined();
    expect(probe.ready(binary)).toBe(true);
  });

  it("fails closed on timeout and releases the temporary profile even when the peer ignores cancellation", async () => {
    let profile = "";
    let aborted = false;
    const sandbox = new CodexSandboxProbe({
      platform: "linux",
      release: "6.6",
      timeoutMs: 20,
      exec: async (_file, _args, _timeout, opts) => {
        profile = opts.cwd;
        opts.signal.addEventListener("abort", () => {
          aborted = true;
        });
        return new Promise(() => {});
      },
    });
    expect((await fakeDetect(sandbox)).unavailable).toBe("sandbox_unavailable");
    expect(aborted).toBe(true);
    expect(profile).not.toBe("");
    expect(existsSync(profile)).toBe(false);
    expect(sandbox.ready(binary)).toBe(false);
  });

  it("a late successful child result cannot qualify a replaced install or overrule a newer failure", async () => {
    const first = Promise.withResolvers<typeof success>();
    const active = Promise.withResolvers<void>();
    let calls = 0;
    const probe = new CodexSandboxProbe({
      platform: "linux",
      release: "6.6",
      exec: async () => {
        if (++calls === 1) {
          active.resolve();
          return first.promise;
        }
        return { ...success, code: 1 };
      },
    });
    const old = fakeDetect(probe);
    await active.promise;
    probe.invalidate();
    const fresh = await fakeDetect(probe);
    expect(fresh.unavailable).toBe("sandbox_unavailable");
    first.resolve(success);
    expect((await old).unavailable).toBe("sandbox_unavailable");
    expect(probe.ready(binary)).toBe(false);
  });

  it.runIf(process.platform !== "win32")(
    "stops a hanging synthetic process group without leaving a child or retaining its diagnostics",
    async () => {
      const record = join(folder, "child-pid");
      writeFileSync(
        binary,
        `#!/usr/bin/env node
const { spawn }=require("node:child_process");
const { writeFileSync }=require("node:fs");
const child=spawn(process.execPath,["-e","setInterval(()=>{}, 1000)"],{stdio:"inherit"});
writeFileSync(${JSON.stringify(record)},String(child.pid));
setInterval(()=>{}, 1000);
`,
        { mode: 0o700 },
      );
      const probe = new CodexSandboxProbe({ platform: "linux", release: "6.6", timeoutMs: 1500 });
      const info = await fakeDetect(probe);
      expect(info.unavailable).toBe("sandbox_unavailable");
      const pid = Number(readFileSync(record, "utf8"));
      expect(pid).toBeGreaterThan(1);
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 2000 });
    },
  );

  it("refuses catalog access before using an account on an unavailable host", async () => {
    const sandbox = new CodexSandboxProbe({
      platform: "linux",
      release: "6.6",
      exec: async () => ({ ...success, code: 1 }),
    });
    const spawnAppServer = vi.fn(() => {
      throw new Error("catalog must not start");
    });
    const catalogHome = vi.fn(async () => folder);
    for (const loggedIn of [true, false]) {
      const runtime = new CodexRuntime({
        codexPath: binary,
        sandbox,
        spawnAppServer,
        catalogHome,
        detect: async () => ({ id: "codex", installed: true, loggedIn, version: "0.172.0" }),
      });
      expect(await runtime.catalog()).toBeNull();
    }
    expect(catalogHome).not.toHaveBeenCalled();
    expect(spawnAppServer).not.toHaveBeenCalled();
  });

  it.each([
    "allowed",
    "missing",
    "inactive",
    "expired",
    "wrong version",
    "wrong sentinel",
    "wrong origin",
    "wrong executable",
    "revoked after list",
  ])(
    "binds private catalog access to the verified worker and its active supervisor (%s)",
    async (scenario) => {
      const check = vi.fn(() => {
        if (scenario === "inactive" || (scenario === "revoked after list" && methods.includes("model/list")))
          throw new Error("inactive");
      });
      const methods: string[] = [];
      const baseUrl = "http://127.0.0.1:43111/v1";
      const sandbox = new CodexSandboxProbe({
        platform: "linux",
        release: "6.6",
        exec: async () => ({ ...success, code: 1 }),
      });
      const detect = vi.fn(async () => ({
        id: "codex" as const,
        installed: true,
        loggedIn: true,
        version: "0.172.0",
      }));
      const spawn = vi.fn<SpawnAppServer>(() => {
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        stdin.on("data", (data: Buffer) => {
          const message = JSON.parse(data.toString("utf8"));
          methods.push(message.method);
          if (message.id === undefined) return;
          const result = message.method === "model/list" ? { data: [], nextCursor: null } : {};
          queueMicrotask(() => stdout.write(`${JSON.stringify({ id: message.id, result })}\n`));
        });
        return { stdin, stdout, kill: () => stdout.end(), once: () => undefined };
      });
      const runtime = new CodexRuntime({
        codexPath: scenario === "wrong executable" ? binary : "/usr/bin/adapter",
        sandbox,
        detect,
        spawnAppServer: spawn,
        allowFullAccess: () => true,
        ...(scenario === "missing"
          ? {}
          : {
              folderCatalog: {
                version: scenario === "wrong version" ? "0.160.0" : "0.172.0",
                baseUrl,
                check,
              },
            }),
      });
      runtime.setCatalogCredential(
        {
          token: scenario === "wrong sentinel" ? "synthetic-invalid" : WORKER_AUTH,
          baseUrl: scenario === "wrong origin" ? "http://127.0.0.1:43112/v1" : baseUrl,
          expiresAt: new Date(Date.now() + (scenario === "expired" ? -1000 : 60000)).toISOString(),
        },
        true,
      );
      const catalog = await runtime.catalog();
      if (scenario !== "allowed") expect(catalog).toBeNull();
      if (scenario !== "missing") expect(detect).not.toHaveBeenCalled();
      if (scenario === "allowed" || scenario === "revoked after list") {
        expect(methods).toEqual(["initialize", "initialized", "model/list"]);
        expect(spawn).toHaveBeenCalledOnce();
        expect(spawn.mock.calls[0]?.[0].args).toContain("project_doc_max_bytes=0");
        expect(spawn.mock.calls[0]?.[0].args).toContain('web_search="disabled"');
        expect(spawn.mock.calls[0]?.[0].env).toEqual({
          ...workerEnv(),
          CODEX_HOME: "/home/worker/.codex",
          CODEX_OCW_PROXY_TOKEN: WORKER_AUTH,
        });
        if (scenario === "allowed") {
          expect(catalog?.permissionModes).toEqual(["plan", "default", "acceptEdits"]);
          expect(catalog?.runtimeVersion).toBe("0.172.0");
        }
      } else expect(spawn).not.toHaveBeenCalled();
      // The catalog scope never grants an ordinary session.
      await expect(
        runtime.start({ sessionId: "ordinary", cwd: folder, permissionMode: "default" }, () => undefined),
      ).rejects.toMatchObject({ code: "runtime_unavailable" });
    },
  );

  it("never admits an ordinary or elevated start under a missing, stale or failed probe", async () => {
    const sandbox = new CodexSandboxProbe({ platform: "linux", release: "6.6", exec: async () => success });
    const spawnAppServer = vi.fn(() => {
      throw new Error("unqualified spawn");
    });
    const runtime = new CodexRuntime({
      codexPath: binary,
      allowFullAccess: () => true,
      spawnAppServer,
      sandbox,
    });
    async function deny() {
      for (const permissionMode of ["plan", "default", "acceptEdits", "auto", "fullAccess"] as const) {
        await expect(
          runtime.start({ sessionId: "s1", cwd: folder, permissionMode }, () => undefined),
        ).rejects.toMatchObject({ code: "runtime_unavailable" });
      }
      expect(spawnAppServer).not.toHaveBeenCalled();
    }
    await deny();
    await fakeDetect(sandbox);
    replaceBinary();
    await deny();
    await fakeDetect(sandbox);
    runtime.refreshInstall();
    await deny();
  });
});
