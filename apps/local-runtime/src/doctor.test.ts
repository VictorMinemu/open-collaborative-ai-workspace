import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  RUNTIME_COMPATIBILITY_MANIFEST,
  type RuntimeCompatibilityManifest,
  type RuntimeDistManifest,
  type RuntimeInfo,
} from "@ocw/contracts";
import { describe, expect, it, vi } from "vitest";
import { appArmorFixLine } from "./browser/install.js";
import { CFT_VERSION } from "./browser/pins.js";
import { ProjectRegistry, RuntimeConfigSchema } from "./config.js";
import {
  createDoctorDeps,
  DaemonStatusView,
  DOCTOR_CHECK_IDS,
  type DoctorCheck,
  type DoctorCheckId,
  type DoctorDeps,
  DoctorReport,
  doctorExitCode,
  formatDoctorJson,
  formatDoctorText,
  runDoctor,
  safeLine,
} from "./doctor.js";
import type { RuntimeInstallInfo } from "./install-info.js";
import type { SelfUpdateMarker } from "./maintenance/self-update.js";
import type { ServiceEnvSummary, ServiceStatus } from "./service/types.js";
import { signedDeviceFixture } from "./testing-signed-device.js";

// ---------------------------------------------------------------- a protocol-faithful fake server

const SERVER = "https://ocw.example.com";
const HOME = "/home/build";
const TOKEN = "ocwd_SECRET123abcdefghijklmnop";
const SHA = "a".repeat(64);

const manifest = (sha = SHA, version = "0.1.0"): RuntimeDistManifest => ({
  version,
  sha256: sha,
  bytes: 1_500_000,
  file: "ocw-runtime.mjs",
  minNode: 24,
  external: [{ name: "@anthropic-ai/claude-agent-sdk", version: "0.3.282" }],
  externalLockSha256: "b".repeat(64),
  bundled: [],
  source: { repository: "https://github.com/example/ocw", commit: null },
  builtAt: "2026-10-29T10:00:00.000Z",
});

type Recorded = { method: string; path: string; authorization: string | null; body: unknown };

interface FakeServer {
  health?: number | "refused";
  version?: RuntimeDistManifest | number | "refused";
  token?: number | "refused";
}

function fakeFetch(server: FakeServer = {}): { fetch: DoctorDeps["fetch"]; requests: Recorded[] } {
  const requests: Recorded[] = [];
  const refused = (): never => {
    throw new TypeError("fetch failed", {
      cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
    });
  };
  const fetch: DoctorDeps["fetch"] = async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    requests.push({
      method: init?.method ?? "GET",
      path: url.pathname,
      authorization: headers.get("authorization"),
      body: init?.body ?? null,
    });
    if (url.pathname === "/health") {
      const h = server.health ?? 200;
      if (h === "refused") return refused();
      return Response.json(
        {
          status: h === 200 ? "ok" : "error",
          version: "0.9.0",
          checks: { db: h === 200 ? "ok" : "error", redis: "ok" },
        },
        { status: h },
      );
    }
    if (url.pathname === "/api/v1/runtime/version") {
      const v = server.version ?? manifest();
      if (v === "refused") return refused();
      if (typeof v === "number") return Response.json({ code: "not_found" }, { status: v });
      return Response.json(v);
    }
    if (url.pathname === "/api/v1/devices/token" && init?.method === "POST") {
      const t = server.token ?? 200;
      if (t === "refused") return refused();
      if (t === 200 && headers.get("authorization") === `Bearer ${TOKEN}`) {
        return Response.json({
          token: "eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiJkZXYifQ.c2lnbmF0dXJlLXNlY3JldA",
          expiresAt: "2026-10-29T10:10:00.000Z",
        });
      }
      return Response.json(
        { code: "invalid_device_token", message: "Invalid device token" },
        { status: t === 200 ? 401 : t },
      );
    }
    return Response.json({ code: "not_found" }, { status: 404 });
  };
  return { fetch, requests };
}

// ---------------------------------------------------------------- injected probes (no real CLI, server or ~/.ocw)

const install: RuntimeInstallInfo = {
  serverUrl: SERVER,
  version: "0.1.0",
  sha256: SHA,
  installedAt: "2026-10-29T09:00:00.000Z",
  nodePath: `${HOME}/.nvm/versions/node/v24.22.1/bin/node`,
};

const serviceActive: ServiceStatus = {
  manager: "systemd-user",
  installed: true,
  enabled: true,
  active: true,
  linger: true,
  account: "build",
  unitPath: "~/.config/systemd/user/ocw-runtime.service",
  nodePathExists: true,
  bundlePathExists: true,
  outdated: false,
  reason: null,
};

const claudeReady: RuntimeInfo = { id: "claude-code", installed: true, version: "2.1.300", loggedIn: true };
const codexReady: RuntimeInfo = { id: "codex", installed: true, version: "0.170.0", loggedIn: true };

function deps(
  over: Partial<DoctorDeps> = {},
  server: FakeServer = {},
): DoctorDeps & { requests: Recorded[] } {
  const { fetch, requests } = fakeFetch(server);
  const base: DoctorDeps = {
    nodeVersion: () => "24.22.1",
    account: () => "build",
    config: async () =>
      RuntimeConfigSchema.parse({
        serverUrl: SERVER,
        deviceName: "build-01",
        webUrl: "https://ocw.example.com",
        deviceId: "0b9f1c3e-8a7d-4e2b-9c1f-5d6e7f8a9b0c",
        pairedWith: { organization: "Acme", owner: "Dana Ruiz", at: "2026-10-29T09:30:00.000Z" },
      }),
    identity: async () => "valid",
    installInfo: async () => install,
    bundleSha256: async () => SHA,
    fetch,
    controlStatus: async () => ({
      paired: true,
      connected: true,
      serverUrl: SERVER,
      deviceName: "build-01",
      runtimes: [claudeReady, codexReady],
      projects: 1,
      // A 07.11+ daemon with real runtimes always runs maintenance and reports its levels.
      runtimeUpdates: {
        localLevel: "automatic",
        localLevelSource: "config",
        effectiveLevel: "automatic",
        runtimes: [],
      },
      sessions: [],
    }),
    service: async () => serviceActive,
    serviceEnv: async (): Promise<ServiceEnvSummary> => ({ status: "absent", keys: [], invalidLines: 0 }),
    detectClaude: async () => claudeReady,
    detectCodex: async () => codexReady,
    git: async () => "2.47.0",
    projects: async () => [{ name: "app", path: `${HOME}/src/app`, exists: true, isGitRepo: true }],
    updatesLevel: async () => ({ level: "automatic", source: "config" }),
    homeDir: () => HOME,
    now: () => new Date("2026-10-29T10:00:00.000Z"),
    selfUpdateMarker: async () => null,
    browser: async () => ({ optIn: false, source: "default", sandbox: "on" }),
    browserPlatform: () => "linux64",
    installedBrowser: async () => null,
    missingLibraries: async () => [],
    osRelease: async () => ({ id: "ubuntu", versionId: "24.04", idLike: ["debian"] }),
    appArmorFix: async () => null,
    inContainer: () => false,
    projectsRoot: async () => ({ state: "set_up", source: "config" }),
  };
  return { ...base, ...over, fetch: over.fetch ?? fetch, requests };
}

function check(report: DoctorReport, id: DoctorCheckId): DoctorCheck {
  const found = report.checks.find((c) => c.id === id);
  if (!found) throw new Error(`no ${id} check`);
  return found;
}

// ---------------------------------------------------------------- Task 1

describe("protected service observations", () => {
  it.each([
    ["revoked", "new identity"],
    ["locked", "Unlock"],
    ["lost", "--replace-lost-key"],
    ["unreachable", "network"],
    ["legacy", "--upgrade"],
    ["wrong_origin", "workspace"],
    ["mismatch", "identity"],
    ["unavailable", "protected"],
  ] as const)("reports %s without operator or machine details", async (state, fix) => {
    const d = deps({ identity: async () => state });
    const report = await runDoctor(d);
    const result = check(report, "pairing");
    expect(result.status).toBe(state === "unreachable" || state === "legacy" ? "warn" : "fail");
    expect(result.fix).toContain(fix);
    const rendered = JSON.stringify(report) + formatDoctorText(report);
    for (const secret of [SERVER, "build-01", "Dana Ruiz", TOKEN, HOME])
      expect(rendered.includes(secret)).toBe(false);
    expect(d.requests.every((r) => r.authorization === null && r.method === "GET")).toBe(true);
  });

  it("performs the real signed exchange read-only and refuses owner, origin and device changes before signing", async () => {
    const home = mkdtempSync(join(tmpdir(), "ocw-doctor-proof-"));
    let fixture: Awaited<ReturnType<typeof signedDeviceFixture>>;
    let refused = false;
    const server = createServer((req, res) => {
      if (refused) {
        res.writeHead(401).end();
        return;
      }
      void fixture.exchange(req, res, req.url ?? "");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      fixture = await signedDeviceFixture(origin);
      const file = join(home, "runtime.json");
      const settings = { ...fixture.config, organizationId: fixture.binding.organizationId };
      const saved = JSON.stringify(settings);
      writeFileSync(file, saved, { mode: 0o600 });
      const raw = join(home, "device-token");
      writeFileSync(raw, TOKEN, { mode: 0o600 });
      const options = {
        home,
        serverUrl: origin,
        env: { OCW_DEVICE_TOKEN: TOKEN },
        uid: 1234,
        account: "fixture",
        authority: fixture.authority,
      };
      const { probeServiceIdentity } = await import("./doctor.js");
      expect(await probeServiceIdentity(options)).toBe("valid");
      expect(await probeServiceIdentity({ ...options, account: "another" })).toBe("mismatch");
      expect(await probeServiceIdentity({ ...options, uid: 2345 })).toBe("mismatch");
      expect(await probeServiceIdentity({ ...options, serverUrl: `${origin}/other` })).toBe("wrong_origin");
      expect(await probeServiceIdentity({ ...options, serverUrl: "https://other.example.test" })).toBe(
        "wrong_origin",
      );
      for (const key of ["deviceId", "deviceKeyRef", "organizationId"]) {
        writeFileSync(file, JSON.stringify({ ...settings, [key]: randomUUID() }));
        expect(await probeServiceIdentity(options)).toBe("mismatch");
      }
      writeFileSync(file, saved);
      for (const status of ["locked", "lost"] as const) {
        expect(
          await probeServiceIdentity({
            ...options,
            authority: { ...fixture.authority, keyStatus: async () => status },
          }),
        ).toBe(status);
      }
      fixture.control.locked = true;
      expect(await probeServiceIdentity(options)).toBe("unavailable");
      fixture.control.locked = false;
      expect(fixture.counts).toMatchObject({ challenges: 1, tokens: 1, failures: 0 });
      fixture.control.substitute = "exchange";
      expect(await probeServiceIdentity(options)).toBe("mismatch");
      expect(fixture.counts.tokens).toBe(1);
      fixture.control.substitute = "token";
      expect(await probeServiceIdentity(options)).toBe("mismatch");
      fixture.control.substitute = "";
      expect(await probeServiceIdentity({ ...options, manager: "launchd" })).toBe("mismatch");
      const wait = Promise.withResolvers<void>();
      fixture.control.beforeToken = wait.promise;
      const pending = probeServiceIdentity(options);
      try {
        await vi.waitFor(() => expect(fixture.counts.tokens).toBe(3));
        writeFileSync(file, JSON.stringify({ ...settings, deviceId: randomUUID() }));
      } finally {
        wait.resolve();
      }
      expect(await pending).toBe("mismatch");
      writeFileSync(file, saved);
      refused = true;
      expect(await probeServiceIdentity(options)).toBe("revoked");
      expect(readFileSync(file, "utf8")).toBe(saved);
      expect(readFileSync(raw, "utf8")).toBe(TOKEN);
      expect(options.env.OCW_DEVICE_TOKEN).toBe(TOKEN);
      await new Promise<void>((resolve) => server.close(() => resolve()));
      expect(await probeServiceIdentity(options)).toBe("unreachable");
    } finally {
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(home, { recursive: true, force: true });
    }
  }, 15_000);

  it("verifies account-file custody without comparing the installed unit's manager (ADR-0110)", async () => {
    const home = mkdtempSync(join(tmpdir(), "ocw-doctor-file-"));
    let fixture: Awaited<ReturnType<typeof signedDeviceFixture>>;
    const server = createServer((req, res) => void fixture.exchange(req, res, req.url ?? ""));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      fixture = await signedDeviceFixture(origin, undefined, undefined, undefined, {
        account: "fixture",
        uid: 1234,
        accountFile: true,
      });
      writeFileSync(
        join(home, "runtime.json"),
        JSON.stringify({ ...fixture.config, organizationId: fixture.binding.organizationId }),
        { mode: 0o600 },
      );
      const options = {
        home,
        serverUrl: origin,
        env: {},
        uid: 1234,
        account: "fixture",
        authority: fixture.authority,
      };
      const { probeServiceIdentity } = await import("./doctor.js");
      expect(await probeServiceIdentity({ ...options, manager: "systemd-user" })).toBe("valid");
      expect(await probeServiceIdentity({ ...options, manager: "systemd-user", account: "another" })).toBe(
        "mismatch",
      );
      expect(await probeServiceIdentity({ ...options, manager: "systemd-user", uid: 2345 })).toBe("mismatch");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(home, { recursive: true, force: true });
    }
  }, 15_000);
});
describe("ocw-runtime doctor: node, runtime, pairing, server (07.12, D-05, D-06, PD-12)", () => {
  it("confirms a signed identity without operator or workspace details", async () => {
    const report = await runDoctor(deps());
    for (const id of ["node", "runtime", "pairing", "server"] as const) {
      expect(check(report, id), id).toMatchObject({ status: "ok", fix: null });
    }
    expect(check(report, "pairing").summary).toContain("protected device key");
    for (const privateValue of [SERVER, "build-01", "Acme", "Dana Ruiz"])
      expect(JSON.stringify(report).includes(privateValue)).toBe(false);
    expect(check(report, "node").summary).toContain("24.22.1");
    expect(report.link).toBeNull();
    expect(report.account).toBe("build");
    expect(report.device).toBeNull();
    expect(DoctorReport.parse(report)).toEqual(report);
  });

  it("fails Node below 24", async () => {
    const report = await runDoctor(deps({ nodeVersion: () => "22.12.0" }));
    expect(check(report, "node")).toMatchObject({ status: "fail" });
    expect(check(report, "node").fix).toContain("Install Node 24 or later");
    expect(doctorExitCode(report)).toBe(1);
  });

  it("warns when the installed bundle differs from the server's, with the re-install and restart fix", async () => {
    // Without an installed service (07.17.1: a service host gets the one-click hint, tested below).
    const report = await runDoctor(
      deps(
        { service: async () => ({ ...serviceActive, installed: false, active: null, unitPath: null }) },
        { version: manifest("b".repeat(64), "0.1.1") },
      ),
    );
    const runtime = check(report, "runtime");
    expect(runtime.status).toBe("warn");
    expect(runtime.summary).toContain("0.1.0");
    expect(runtime.summary).toContain("0.1.1");
    expect(runtime.fix).toContain("re-run the install command");
    expect(runtime.fix).toContain("`ocw-runtime service restart`");
  });

  it("never reflects a host presented as a workspace build version", async () => {
    const name = "private-service.internal.test";
    const report = await runDoctor(deps({}, { version: manifest("b".repeat(64), name) }));
    expect(JSON.stringify(report).includes(name)).toBe(false);
    expect(check(report, "runtime").status).toBe("warn");
  });

  it("warns when the version route is unreachable or missing", async () => {
    for (const version of ["refused", 404] as const) {
      const runtime = check(await runDoctor(deps({}, { version })), "runtime");
      expect(runtime.status).toBe("warn");
      expect(runtime.summary).toContain("could not compare with the server");
    }
  });

  it("is ok in a development checkout (no install record) and asks the server nothing about versions", async () => {
    const d = deps({ installInfo: async () => null, bundleSha256: async () => null });
    const runtime = check(await runDoctor(d), "runtime");
    expect(runtime).toMatchObject({ status: "ok", fix: null });
    expect(runtime.summary).toContain("development checkout");
    expect(d.requests.some((r) => r.path === "/api/v1/runtime/version")).toBe(false);
  });

  it("fails pairing without an identity and with a revoked or unknown one", async () => {
    const none = check(await runDoctor(deps({ identity: async () => "unpaired" })), "pairing");
    expect(none.status).toBe("fail");
    expect(none.summary).toContain("Not paired");
    expect(none.fix).toContain("run `ocw-runtime setup`");

    const revoked = check(await runDoctor(deps({ identity: async () => "revoked" })), "pairing");
    expect(revoked.status).toBe("fail");
    expect(revoked.fix).toContain("new identity");
  });

  it("fails the server check privately when health is refused", async () => {
    const report = await runDoctor(deps({}, { health: "refused", token: "refused", version: "refused" }));
    const server = check(report, "server");
    expect(server.status).toBe("fail");
    expect(server.summary).not.toContain(SERVER);
    expect(doctorExitCode(report)).toBe(1);
  });

  it("turns a probe that throws into that check's fail, never a crash", async () => {
    const report = await runDoctor(
      deps({
        nodeVersion: () => {
          throw new Error("boom");
        },
      }),
    );
    expect(check(report, "node")).toMatchObject({ status: "fail" });
    expect(check(report, "node").summary).not.toContain("boom");
  });

  it("prints a header, one line per check with its status word, the fix under it, the link and the counts", async () => {
    const report = await runDoctor(deps({ nodeVersion: () => "22.12.0" }, { version: 404 }));
    const text = formatDoctorText(report);
    const lines = text.split("\n");
    expect(lines[0]).toBe("ocw-runtime doctor · account build");
    const nodeLine = lines.findIndex((l) => /^\s*fail\s+node\s/.test(l));
    expect(nodeLine).toBeGreaterThan(0);
    expect(lines[nodeLine + 1]).toMatch(/^\s{4,}.*Install Node 24 or later/);
    expect(lines.some((l) => /^\s*warn\s+runtime\s/.test(l))).toBe(true);
    expect(lines.some((l) => /^\s*ok\s+pairing\s/.test(l))).toBe(true);
    expect(text).toContain("Settings › Devices");
    expect(text).not.toContain(SERVER);
    expect(text).toContain(`${report.counts.warn} warning`);
    expect(text).toMatch(/\d+ warnings?, \d+ failures?/);
  });

  it("JSON output parses through the report schema; the exit code is 0 without a fail", async () => {
    const report = await runDoctor(deps());
    const parsed = DoctorReport.parse(JSON.parse(JSON.stringify(report)));
    expect(parsed.counts.fail).toBe(0);
    expect(doctorExitCode(parsed)).toBe(0);
    expect(parsed.counts.ok + parsed.counts.warn + parsed.counts.fail).toBe(parsed.checks.length);
  });
});

// ---------------------------------------------------------------- Task 2

const notRunning = { controlStatus: async () => null };

function brokenAround(version: string): RuntimeCompatibilityManifest {
  return {
    ...RUNTIME_COMPATIBILITY_MANIFEST,
    runtimes: {
      ...RUNTIME_COMPATIBILITY_MANIFEST.runtimes,
      "claude-code": {
        ...RUNTIME_COMPATIBILITY_MANIFEST.runtimes["claude-code"],
        ranges: [
          { bounds: { min: version, maxExclusive: "9.9.9" }, status: "broken", note: "known bad" },
          ...RUNTIME_COMPATIBILITY_MANIFEST.runtimes["claude-code"].ranges,
        ],
      },
    },
  };
}

describe("ocw-runtime doctor: every other check with its fix line (07.12, D-05, D-12, PD-12)", () => {
  it("reports all fifteen checks in the PD-12 order (07.13 adds browser, 07.22 project-creation), all ok on a ready server", async () => {
    const report = await runDoctor(deps());
    expect(report.checks.map((c) => c.id)).toEqual([...DOCTOR_CHECK_IDS]);
    expect(report.checks.filter((c) => c.status !== "ok")).toEqual([]);
    expect(report.counts).toEqual({ ok: 15, warn: 0, fail: 0 });
  });

  it("daemon: connected ok, not connected warn, not running fail with a service and warn without", async () => {
    expect(check(await runDoctor(deps()), "daemon").status).toBe("ok");
    const disconnected = check(
      await runDoctor(
        deps({
          controlStatus: async () => ({ paired: true, connected: false, runtimes: [], sessions: [] }),
        }),
      ),
      "daemon",
    );
    expect(disconnected.status).toBe("warn");

    const withService = check(await runDoctor(deps(notRunning)), "daemon");
    expect(withService.status).toBe("fail");
    expect(withService.fix).toContain(
      "not running: `ocw-runtime service status`, then `ocw-runtime service logs`",
    );

    const noService = check(
      await runDoctor(
        deps({
          ...notRunning,
          service: async () => ({ ...serviceActive, installed: false, active: null, unitPath: null }),
        }),
      ),
      "daemon",
    );
    expect(noService.status).toBe("warn");
    expect(noService.fix).toContain("not running: `ocw-runtime run` or `ocw-runtime service install`");
  });

  it("service: from ServiceStatus, each state with its fix", async () => {
    const svc = async (s: Partial<ServiceStatus>) =>
      check(await runDoctor(deps({ service: async () => ({ ...serviceActive, ...s }) })), "service");

    const none = await svc({
      manager: "none",
      installed: false,
      enabled: null,
      active: null,
      linger: null,
      unitPath: null,
      nodePathExists: null,
      bundlePathExists: null,
      outdated: null,
      reason: "no systemd in this container",
    });
    expect(none.status).toBe("warn");
    expect(none.fix).toContain("`ocw-runtime run` under your own supervisor");

    expect((await svc({})).status).toBe("ok");
    expect((await svc({ active: false })).status).toBe("fail");

    const nodeGone = await svc({ nodePathExists: false });
    expect(nodeGone.status).toBe("fail");
    expect(nodeGone.fix).toBe(
      "the service's Node was removed (an nvm upgrade?): re-run `ocw-runtime service install`",
    );

    const linger = await svc({ linger: false });
    expect(linger.status).toBe("warn");
    expect(linger.fix).toContain("`sudo loginctl enable-linger build` so it runs without a login session");

    // A unit an older installer wrote (no OCW_RUNTIME_HOST=service): one line names the one command that rewrites it.
    const outdated = await svc({ outdated: true });
    expect(outdated.status).toBe("warn");
    expect(outdated.summary).toBe("The systemd user service was written by an older runtime");
    expect(outdated.fix).toBe(
      "run `ocw-runtime service install` once to rewrite it (it restarts the runtime only when no session runs)",
    );
    const outdatedSystem = await svc({ manager: "systemd-system", linger: null, outdated: true });
    expect(outdatedSystem.fix).toBe(
      "run `ocw-runtime service install --system` once and the root lines it prints, when no session runs",
    );
  });

  it("claude-code: not installed, unsupported, broken, signed out, the env token and a system account", async () => {
    const claude = async (info: Partial<RuntimeInfo>, over: Partial<DoctorDeps> = {}) =>
      check(
        await runDoctor(
          deps({ ...notRunning, detectClaude: async () => ({ ...claudeReady, ...info }), ...over }),
        ),
        "claude-code",
      );

    const missing = await claude({ installed: false, version: null, loggedIn: false });
    expect(missing.status).toBe("warn");
    expect(missing.fix).toBe(
      "The runtime installs it by itself once paired. To do it now: `ocw-runtime updates now claude-code`, or by hand as build (SERVER.md)",
    );

    const old = await claude({ version: "2.1.200" });
    expect(old.status).toBe("warn");
    expect(old.summary).toContain("older than supported");

    const broken = await claude({ version: "2.1.300" }, { compatibility: () => brokenAround("2.1.299") });
    expect(broken.status).toBe("fail");

    const signedOut = await claude({ loggedIn: false });
    expect(signedOut.status).toBe("warn");
    expect(signedOut.fix).toContain("as build");
    expect(signedOut.fix).toContain("`claude auth login`");
    expect(signedOut.fix).toContain("press c to copy the login URL");
    expect(signedOut.fix).toContain("`claude setup-token`");
    expect(signedOut.fix).toContain("CLAUDE_CODE_OAUTH_TOKEN");

    const envToken = await claude(
      { loggedIn: false },
      {
        serviceEnv: async () => ({ status: "loaded", keys: ["CLAUDE_CODE_OAUTH_TOKEN"], invalidLines: 0 }),
      },
    );
    expect(envToken.status).toBe("warn");
    expect(envToken.summary).toContain(
      "CLAUDE_CODE_OAUTH_TOKEN is set in ~/.ocw/service.env (not verifiable without a request)",
    );

    const system = await runDoctor(
      deps({
        ...notRunning,
        account: () => "root",
        detectClaude: async () => ({ ...claudeReady, loggedIn: false }),
        detectCodex: async () => ({ ...codexReady, loggedIn: false }),
        service: async () => ({
          ...serviceActive,
          manager: "systemd-system",
          account: "build",
          linger: null,
        }),
      }),
    );
    const claudeFix = check(system, "claude-code").fix ?? "";
    expect(claudeFix).toContain("`sudo -u build -i claude auth login`");
    expect(claudeFix).toContain("as build");
    expect(claudeFix).not.toContain("`claude auth login`");
    expect(check(system, "codex").fix).toContain("`sudo -u build -i codex login --device-auth`");
    expect(check(system, "codex").fix).toContain("`sudo -u build -i codex login`");
  });

  it("codex: signed out gets the device-auth line and the SSH port forward", async () => {
    const codex = check(
      await runDoctor(deps({ ...notRunning, detectCodex: async () => ({ ...codexReady, loggedIn: false }) })),
      "codex",
    );
    expect(codex.status).toBe("warn");
    expect(codex.fix).toContain("`codex login --device-auth`");
    expect(codex.fix).toContain("enable device code login in your ChatGPT security settings");
    expect(codex.fix).toContain("`ssh -L 1455:localhost:1455 build@<this server>`");
    expect(codex.fix).toContain("as build");
  });

  it("takes runtime facts from a running daemon's status without running the detectors", async () => {
    let detected = 0;
    const report = await runDoctor(
      deps({
        controlStatus: async () => ({
          paired: true,
          connected: true,
          runtimes: [{ ...claudeReady, loggedIn: false }, codexReady],
          sessions: [],
        }),
        detectClaude: async () => {
          detected += 1;
          return claudeReady;
        },
        detectCodex: async () => {
          detected += 1;
          return codexReady;
        },
      }),
    );
    expect(detected).toBe(0);
    expect(check(report, "claude-code").status).toBe("warn");
    expect(check(report, "runtimes")).toMatchObject({ status: "ok" });
    expect(check(report, "runtimes").summary).toContain("Codex");
  });

  it("uses the daemon's installed compatibility when it reports one", async () => {
    const report = await runDoctor(
      deps({
        controlStatus: async () => ({
          paired: true,
          connected: true,
          runtimes: [claudeReady, codexReady],
          runtimeUpdates: {
            localLevel: "automatic",
            effectiveLevel: "automatic",
            runtimes: [{ runtime: "claude-code", installedCompatibility: "broken" }],
          },
          sessions: [],
        }),
      }),
    );
    expect(check(report, "claude-code").status).toBe("fail");
  });

  it("updates: reports what the running daemon does, not this shell's environment (07.12-11)", async () => {
    const running = (runtimeUpdates?: DaemonStatusView["runtimeUpdates"]) =>
      deps({
        controlStatus: async () => ({
          paired: true,
          connected: true,
          runtimes: [claudeReady, codexReady],
          ...(runtimeUpdates ? { runtimeUpdates } : {}),
          sessions: [],
        }),
        // This shell would say "automatic"; the daemon's answer must win.
        updatesLevel: async () => ({ level: "automatic", source: "config" }),
      });

    // A daemon that manages no updates (fake runtime, or a runtime older than 07.11) updates nothing.
    const none = check(await runDoctor(running()), "updates");
    expect(none.status).toBe("warn");
    expect(none.summary).toContain("The running runtime does not manage CLI updates");
    expect(none.fix).toContain("`ocw-runtime service restart`");

    // The daemon got OCW_RUNTIME_UPDATES=off from its own environment (supervisor or service.env).
    const offFromEnv = check(
      await runDoctor(
        running({ localLevel: "off", localLevelSource: "env", effectiveLevel: "off", runtimes: [] }),
      ),
      "updates",
    );
    expect(offFromEnv.status).toBe("warn");
    expect(offFromEnv.summary).toBe("Runtime CLI updates are off (from OCW_RUNTIME_UPDATES)");
    expect(offFromEnv.fix).toContain("OCW_RUNTIME_UPDATES");

    const automatic = check(
      await runDoctor(
        running({
          localLevel: "automatic",
          localLevelSource: "config",
          effectiveLevel: "automatic",
          runtimes: [],
        }),
      ),
      "updates",
    );
    expect(automatic).toMatchObject({ status: "ok", summary: "Runtime CLI updates: automatic", fix: null });
  });

  it("runtimes: fails when nothing is installed and signed in", async () => {
    const report = await runDoctor(
      deps({
        ...notRunning,
        detectClaude: async () => ({ ...claudeReady, loggedIn: false }),
        detectCodex: async () => ({ id: "codex", installed: false, version: null, loggedIn: false }),
      }),
    );
    expect(check(report, "runtimes").status).toBe("fail");
    expect(doctorExitCode(report)).toBe(1);
  });

  it("git: the version line and whether members can copy repositories from Git (07.22-13, Pitfall 6)", async () => {
    const recent = check(await runDoctor(deps({ git: async () => "2.57.0" })), "git");
    expect(recent).toMatchObject({ status: "ok", summary: "git 2.57.0 · Git copies: available", fix: null });
    const exact = check(await runDoctor(deps({ git: async () => "2.56.1" })), "git");
    expect(exact.summary).toBe("git 2.56.1 · Git copies: available");
    // An older line's fixed release copies too (CVE-2026-111760 backports).
    const line = check(await runDoctor(deps({ git: async () => "2.50.2" })), "git");
    expect(line.summary).toBe("git 2.50.2 · Git copies: available");
    const old = check(await runDoctor(deps({ git: async () => "2.54.0" })), "git");
    expect(old.status).toBe("ok");
    expect(old.summary).toBe("git 2.54.0 · Git copies are off: git 2.56.1 or newer is needed");
    expect(old.fix).toBe(
      "Update git to 2.56.1 or newer (or 2.50.2, 2.51.3, 2.52.1, 2.53.1, 2.54.1 or 2.55.1 on those lines), then restart the runtime, to let members copy repositories",
    );
    const distro = check(await runDoctor(deps({ git: async () => "2.43.0" })), "git");
    expect(distro.summary).toBe("git 2.43.0 · Git copies are off: git 2.56.1 or newer is needed");
    const unknown = check(await runDoctor(deps({ git: async () => "(unknown version)" })), "git");
    expect(unknown.summary).toBe("git (unknown version) · Git copies are off: git 2.56.1 or newer is needed");
  });

  it("git, projects, updates and service-env", async () => {
    const git = check(await runDoctor(deps({ git: async () => null })), "git");
    expect(git.status).toBe("fail");
    expect(git.fix).toContain("Install git");

    const none = check(await runDoctor(deps({ projects: async () => [] })), "projects");
    expect(none.status).toBe("warn");
    expect(none.fix).toBe("Register a repository: `ocw-runtime add-project <dir>`");

    const gone = check(
      await runDoctor(
        deps({
          projects: async () => [
            { name: "app", path: `${HOME}/src/app`, exists: true, isGitRepo: true },
            { name: "payments", path: "/srv/repos/payments", exists: false, isGitRepo: false },
          ],
        }),
      ),
      "projects",
    );
    expect(gone.status).toBe("fail");
    expect(gone.fix).toContain("payments:");
    expect(gone.fix).toContain("`ocw-runtime remove-project payments`");

    // A project without git is a valid Work Zone project: ok, with a short note.
    const noGit = check(
      await runDoctor(
        deps({
          projects: async () => [
            { name: "app", path: `${HOME}/src/app`, exists: true, isGitRepo: true },
            { name: "notes", path: `${HOME}/notes`, exists: true, isGitRepo: false },
          ],
        }),
      ),
      "projects",
    );
    expect(noGit.status).toBe("ok");
    expect(noGit.summary).toBe("2 registered: app (~/src/app), notes (~/notes, no git)");

    const off = check(
      await runDoctor(
        deps({ ...notRunning, updatesLevel: async () => ({ level: "off", source: "config" }) }),
      ),
      "updates",
    );
    expect(off.status).toBe("warn");
    expect(off.fix).toContain("`ocw-runtime updates automatic`");
    const notify = check(
      await runDoctor(
        deps({ ...notRunning, updatesLevel: async () => ({ level: "notify", source: "env" }) }),
      ),
      "updates",
    );
    expect(notify.status).toBe("ok");
    expect(notify.summary).toContain("notify");

    const env = async (s: ServiceEnvSummary) =>
      check(await runDoctor(deps({ serviceEnv: async () => s })), "service-env");
    const absent = await env({ status: "absent", keys: [], invalidLines: 0 });
    expect(absent.status).toBe("ok");
    expect(absent.summary).toContain("not used");
    const loaded = await env({
      status: "loaded",
      keys: ["CLAUDE_CODE_OAUTH_TOKEN", "HTTPS_PROXY"],
      invalidLines: 0,
    });
    expect(loaded.status).toBe("ok");
    expect(loaded.summary).toContain("CLAUDE_CODE_OAUTH_TOKEN, HTTPS_PROXY");
    const refused = await env({ status: "refused_mode", keys: [], invalidLines: 0 });
    expect(refused.status).toBe("fail");
    expect(refused.fix).toContain("chmod 600 ~/.ocw/service.env");
    expect((await env({ status: "loaded", keys: ["A"], invalidLines: 2 })).status).toBe("warn");
  });
});

describe("ocw-runtime doctor says what serves each runtime (07.18.1 D-12, D-13)", () => {
  const POOL = { source: "pool" as const, strategy: "failover" as const, ready: 2 };
  const withSources = (
    claude: Record<string, unknown>,
    codex: Record<string, unknown> = { source: "device_login" },
    runtimes = [
      { ...claudeReady, loggedIn: false },
      { ...codexReady, loggedIn: false },
    ],
  ) =>
    deps({
      controlStatus: async () =>
        DaemonStatusView.parse({
          paired: true,
          connected: true,
          runtimes,
          accountSources: { "claude-code": claude, codex },
          sessions: [],
        }),
    });

  it("preserves a sandbox refusal from daemon status even with a working pool and login", async () => {
    const report = await runDoctor(
      withSources({ source: "device_login" }, POOL, [{ ...codexReady, unavailable: "sandbox_unavailable" }]),
    );
    expect(check(report, "codex")).toMatchObject({
      status: "fail",
      summary: expect.stringContaining("sandbox"),
    });
    expect(check(report, "codex").fix).toContain("user namespaces");
    expect(check(report, "runtimes").status).toBe("fail");
    expect(check(report, "runtimes").summary).not.toContain("signed in");
  });

  it("a signed-out Claude Code the pool serves is ok: Org account pool, and counts as ready", async () => {
    const report = await runDoctor(withSources(POOL));
    expect(check(report, "claude-code")).toMatchObject({
      status: "ok",
      summary: "Claude Code 2.1.300, Org account pool",
    });
    expect(check(report, "runtimes")).toMatchObject({ status: "ok" });
    expect(check(report, "runtimes").summary).toContain("Claude Code");
    // Codex (signed out, device login) keeps its sign-in warning.
    expect(check(report, "codex").status).toBe("warn");
  });

  it("update_needed warns with the update sentence", async () => {
    const report = await runDoctor(withSources({ source: "update_needed" }));
    const claude = check(report, "claude-code");
    expect(claude.status).toBe("warn");
    expect(claude.summary).toContain("Update Tandem on this device to use the account pool");
    expect(check(report, "runtimes").status).toBe("fail");
  });

  it("review clients IN-04: no pool account ready warns with that sentence, even when signed in, and is not ready", async () => {
    const report = await runDoctor(
      withSources({ source: "none", resetsAt: null }, { source: "device_login" }, [
        claudeReady,
        { ...codexReady, loggedIn: false },
      ]),
    );
    const claude = check(report, "claude-code");
    expect(claude.status).toBe("warn");
    expect(claude.summary).toContain("No pool account is ready");
    expect(claude.summary).not.toContain("signed in as");
    expect(check(report, "runtimes").status).toBe("fail");
  });

  it("review clients IN-03: a source value from another build loses only the sources, never the daemon status", () => {
    const view = DaemonStatusView.parse({
      paired: true,
      connected: true,
      runtimes: [claudeReady],
      accountSources: { "claude-code": { source: "something_new" }, codex: { source: "device_login" } },
      sessions: [],
    });
    expect(view.paired).toBe(true);
    expect(view.accountSources).toBeUndefined();
  });

  it("without accountSources (an older daemon) the device's own login decides as before", async () => {
    const report = await runDoctor(
      deps({
        controlStatus: async () => ({
          paired: true,
          connected: true,
          runtimes: [{ ...claudeReady, loggedIn: false }, codexReady],
          sessions: [],
        }),
      }),
    );
    expect(check(report, "claude-code").status).toBe("warn");
    expect(check(report, "claude-code").summary).toContain("not signed in");
  });
});

describe("createDoctorDeps (07.12, PD-12)", () => {
  it("builds the real probes over a temp home with no daemon and yields a full report", async () => {
    const home = mkdtempSync(join(tmpdir(), "ocw-doctor-"));
    const repo = mkdtempSync(join(tmpdir(), "ocw-doctor-repo-"));
    try {
      writeFileSync(
        join(home, "runtime.json"),
        JSON.stringify({ serverUrl: SERVER, deviceName: "temp-box", webUrl: "https://ocw.example.com" }),
      );
      writeFileSync(join(home, "device-token"), `${TOKEN}\n`, { mode: 0o600 });
      execFileSync("git", ["init", "-q", repo]);
      const registry = new ProjectRegistry(home);
      await registry.load();
      await registry.add(repo, "temp-repo");

      const { fetch, requests } = fakeFetch();
      const d = createDoctorDeps(home, {
        service: async () => ({
          ...serviceActive,
          manager: "none",
          installed: false,
          active: null,
          reason: "test",
        }),
        serviceEnv: async () => ({ status: "absent", keys: [], invalidLines: 0 }),
        detectClaude: async () => claudeReady,
        detectCodex: async () => codexReady,
        fetch,
      });
      const report = await runDoctor(d);
      expect(report.checks.map((c) => c.id)).toEqual([...DOCTOR_CHECK_IDS]);
      expect(report.device).toBeNull();
      // A token without a recorded device id (older than 07.12) has no stable identity.
      expect(check(report, "pairing").status).toBe("fail");
      expect(check(report, "pairing").summary).toContain("Legacy");
      expect(readFileSync(join(home, "device-token"), "utf8").trim()).toBe(TOKEN);
      expect(check(report, "runtime").summary).toContain("development checkout");
      expect(check(report, "daemon").status).toBe("warn");
      expect(check(report, "git").status).toBe("ok");
      expect(check(report, "projects")).toMatchObject({ status: "ok" });
      expect(check(report, "projects").summary).toContain("temp-repo");
      expect(requests.map((r) => r.path).sort()).toEqual(["/health"]);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------- 07.22 (D-04, D-12, T-07.22-05-02)

describe("doctor project-creation: whether this device creates project folders, never where (07.22-05)", () => {
  it("set up (runtime.json or the environment), off with the command, or the refusal with its way out", async () => {
    expect(check(await runDoctor(deps()), "project-creation")).toEqual({
      id: "project-creation",
      status: "ok",
      summary: "Project creation: set up",
      fix: null,
    });
    const fromEnv = await runDoctor(deps({ projectsRoot: async () => ({ state: "set_up", source: "env" }) }));
    expect(check(fromEnv, "project-creation").summary).toBe(
      "Project creation: set up (set by OCW_PROJECTS_ROOT)",
    );
    const off = check(
      await runDoctor(deps({ projectsRoot: async () => ({ state: "off" }) })),
      "project-creation",
    );
    expect(off.status).toBe("warn");
    expect(off.summary).toBe("Project creation is off: run `ocw-runtime projects-root <dir>`");
    const refused = check(
      await runDoctor(
        deps({ projectsRoot: async () => ({ state: "refused", source: "config", reason: "not_writable" }) }),
      ),
      "project-creation",
    );
    expect(refused.status).toBe("warn");
    expect(refused.summary).toBe(
      "This device cannot write to that folder: pick a folder its user can write to.",
    );
    expect(refused.fix).toContain("ocw-runtime projects-root <dir>");
    const envRefused = check(
      await runDoctor(
        deps({ projectsRoot: async () => ({ state: "refused", source: "env", reason: "missing" }) }),
      ),
      "project-creation",
    );
    expect(envRefused.fix).toContain("OCW_PROJECTS_ROOT");
  });

  it("the real probe reads runtime.json and the environment, and the output never names the folder", async () => {
    const userHome = realpathSync(mkdtempSync(join(tmpdir(), "ocw-doctor-proot-")));
    try {
      const home = join(userHome, ".ocw");
      const root = join(userHome, "ocw-projects");
      mkdirSync(home);
      mkdirSync(root);
      writeFileSync(join(home, "runtime.json"), JSON.stringify({ serverUrl: SERVER, projects: { root } }));
      const probes = {
        service: async () => ({ ...serviceActive, manager: "none" as const, installed: false, active: null }),
        serviceEnv: async (): Promise<ServiceEnvSummary> => ({ status: "absent", keys: [], invalidLines: 0 }),
        detectClaude: async () => claudeReady,
        detectCodex: async () => codexReady,
        fetch: fakeFetch().fetch,
        homeDir: () => userHome,
      };
      const set = await runDoctor(createDoctorDeps(home, probes, { OCW_RUNTIME_HOST: "service" }));
      expect(check(set, "project-creation").summary).toBe("Project creation: set up");
      for (const out of [formatDoctorText(set), formatDoctorJson(set)]) expect(out).not.toContain(root);
      writeFileSync(join(home, "runtime.json"), JSON.stringify({ serverUrl: SERVER }));
      const off = await runDoctor(createDoctorDeps(home, probes, { OCW_RUNTIME_HOST: "service" }));
      expect(check(off, "project-creation").status).toBe("warn");
      const env = await runDoctor(
        createDoctorDeps(home, probes, { OCW_RUNTIME_HOST: "service", OCW_PROJECTS_ROOT: root }),
      );
      expect(check(env, "project-creation").summary).toBe(
        "Project creation: set up (set by OCW_PROJECTS_ROOT)",
      );
      for (const out of [formatDoctorText(env), formatDoctorJson(env)]) expect(out).not.toContain(root);
    } finally {
      rmSync(userHome, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------- 07.17.1 (runtime self-update, D-07, PD-20)

const PREVIOUS_SHA = `0123456789ab${"c".repeat(52)}`;
const updateMarker: SelfUpdateMarker = {
  runId: "5b0f6a52-3c1e-4c55-9f0d-0f8f3f6c2a11",
  commandId: null,
  trigger: "manual",
  from: { version: "0.3.1", sha256: PREVIOUS_SHA },
  to: { version: "0.3.2", sha256: `abcdef012345${"d".repeat(52)}` },
  startedAt: "2026-10-29T09:55:00.000Z",
};
const STUCK = "The runtime did not come back after updating to 0.3.2 (abcdef012345)";
const STUCK_FIX =
  "Run `ocw-runtime updates off`, then point ~/.ocw/runtime/current back to versions/0123456789ab and run " +
  "`ocw-runtime service restart`; re-running the install command helps only once the workspace serves a fixed build";

describe("ocw-runtime doctor names an update that did not come back (07.17.1, D-07, PD-20)", () => {
  const withMarker = { selfUpdateMarker: async () => updateMarker };

  it("daemon: a marker with no running daemon names the update and the way back", async () => {
    const daemon = check(await runDoctor(deps({ ...notRunning, ...withMarker })), "daemon");
    expect(daemon).toEqual({ id: "daemon", status: "fail", summary: STUCK, fix: STUCK_FIX });
  });

  it("service: a marker with the unit failed or inactive names the update the same way", async () => {
    for (const active of [false, null]) {
      const service = check(
        await runDoctor(
          deps({ ...notRunning, ...withMarker, service: async () => ({ ...serviceActive, active }) }),
        ),
        "service",
      );
      expect(service).toEqual({ id: "service", status: "fail", summary: STUCK, fix: STUCK_FIX });
    }
  });

  it("review IN-02: the way back names the runtime's own OCW_HOME, not a hard-coded ~/.ocw", async () => {
    const daemon = check(
      await runDoctor(deps({ ...notRunning, ...withMarker, ocwHome: () => `${HOME}/srv/ocw` })),
      "daemon",
    );
    expect(daemon.fix).toContain("point ~/srv/ocw/runtime/current back to versions/0123456789ab");
    expect(daemon.fix?.startsWith("Run `ocw-runtime updates off`")).toBe(true);
    const outside = check(
      await runDoctor(deps({ ...notRunning, ...withMarker, ocwHome: () => "/srv/ocw" })),
      "daemon",
    );
    expect(outside.fix).toContain("point <outside home>/runtime/current back to");
  });

  it("a marker while the daemon runs is the normal boot window: the 07.12 findings stay", async () => {
    const report = await runDoctor(deps(withMarker));
    expect(check(report, "daemon").status).toBe("ok");
    expect(check(report, "service").status).toBe("ok");
  });

  it("without a marker the 07.12 findings are exactly as before", async () => {
    expect(check(await runDoctor(deps(notRunning)), "daemon")).toEqual({
      id: "daemon",
      status: "fail",
      summary: "The runtime is not running although its service is installed",
      fix: "not running: `ocw-runtime service status`, then `ocw-runtime service logs`",
    });
    const inactive = check(
      await runDoctor(deps({ ...notRunning, service: async () => ({ ...serviceActive, active: false }) })),
      "service",
    );
    expect(inactive.summary).toBe("The systemd user service is installed but not running");
  });

  it("runtime: a behind runtime on a service host points at the one-click update; other hosts keep the 07.12 hint", async () => {
    const behind = { version: manifest("b".repeat(64), "0.1.1") };
    const onService = check(await runDoctor(deps({}, behind)), "runtime");
    expect(onService.status).toBe("warn");
    expect(onService.fix).toBe(
      "Update it from Settings › Devices (Runtime › Update), or re-run the install command",
    );

    const noService = check(
      await runDoctor(
        deps(
          { service: async () => ({ ...serviceActive, installed: false, active: null, unitPath: null }) },
          behind,
        ),
      ),
      "runtime",
    );
    expect(noService.fix).toBe(
      "re-run the install command from Settings › Devices, then `ocw-runtime service restart` when no session runs",
    );
  });

  it("keeps DOCTOR_CHECK_IDS and the report schema, and the new lines are safe to paste", async () => {
    expect([...DOCTOR_CHECK_IDS]).toEqual([
      "node",
      "runtime",
      "pairing",
      "server",
      "daemon",
      "service",
      "claude-code",
      "codex",
      "runtimes",
      "browser",
      "git",
      "projects",
      "project-creation",
      "updates",
      "service-env",
    ]);
    const report = await runDoctor(
      deps(
        { ...notRunning, ...withMarker, service: async () => ({ ...serviceActive, active: false }) },
        { version: manifest("b".repeat(64), "0.1.1") },
      ),
    );
    expect(DoctorReport.parse(JSON.parse(formatDoctorJson(report)))).toEqual(report);
    for (const out of [formatDoctorText(report), formatDoctorJson(report)]) {
      expect(out).not.toContain(`${HOME}/`);
      expect(out).not.toContain("ocwd_SECRET");
      expect(out).not.toMatch(/\/(tmp|opt|usr|var|Users|private|srv)\//);
    }
  });
});

// ---------------------------------------------------------------- Task 3

describe("doctor output is safe to paste (07.12, D-05, principle 7, T-07.12-05-01..03)", () => {
  const ENV_VALUE = "sk-ant-oat01-SECRETvalue123";
  const JWT = "eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiJkZXZpY2UifQ.c2lnbmF0dXJlLXNlY3JldA";

  function planted(): DoctorDeps & { requests: Recorded[] } {
    return deps({
      controlStatus: async () => null,
      projects: async () => [
        { name: "payments", path: "/srv/repos/payments", exists: true, isGitRepo: true },
        { name: "app", path: `${HOME}/src/app`, exists: true, isGitRepo: true },
      ],
      git: async () => {
        throw new Error(`spawn failed at /opt/secret/path/git with ${TOKEN}`);
      },
      detectClaude: async () => {
        throw new Error(
          `auth status said CLAUDE_CODE_OAUTH_TOKEN=${ENV_VALUE} in ${HOME}/.claude/.credentials.json`,
        );
      },
      detectCodex: async () => {
        throw new Error(`proxy replied Authorization: Bearer ${JWT}`);
      },
      service: async () => ({
        ...serviceActive,
        manager: "none",
        installed: false,
        active: null,
        unitPath: null,
        reason: `no systemd; tried /run/systemd/system and ${HOME}/.config/systemd/user`,
      }),
      serviceEnv: async () => ({ status: "loaded", keys: ["CLAUDE_CODE_OAUTH_TOKEN"], invalidLines: 0 }),
    });
  }

  it("never prints a token, a JWT, a service.env value or an absolute path outside the home", async () => {
    const report = await runDoctor(planted());
    const text = formatDoctorText(report);
    const json = formatDoctorJson(report);
    for (const out of [text, json]) {
      for (const forbidden of [
        "ocwd_SECRET",
        "sk-ant-oat01-SECRET",
        "/srv/repos",
        "/opt/secret",
        "/run/systemd",
        `${HOME}/`,
        "Bearer ey",
        "eyJhbGciOiJFZERTQSJ9",
      ]) {
        expect(out, forbidden).not.toContain(forbidden);
      }
    }
    const projects = check(report, "projects").summary;
    expect(projects).toContain("payments (<outside home>)");
    expect(projects).toContain("app (~/src/app)");
    expect(check(report, "claude-code").summary).toBe("Could not run this check.");
    expect(text).not.toContain(".credentials.json");
    expect(DoctorReport.parse(JSON.parse(json))).toEqual(report);
  });

  it("uses only unsigned public health and version probes outside the protected exchange", async () => {
    const d = planted();
    await runDoctor(d);
    expect(d.requests.map((r) => `${r.method} ${r.path}`).sort()).toEqual([
      "GET /api/v1/runtime/version",
      "GET /health",
    ]);
    for (const r of d.requests) {
      expect(r.body).toBeNull();
      expect(r.authorization).toBeNull();
    }
  });

  it("safeLine redacts, keeps the home relative, hides other absolute paths, keeps URLs and is idempotent", () => {
    const line =
      `token ${TOKEN} at /srv/repos/x (see ${HOME}/src/app and '/opt/a b'), ` +
      "https://ocw.example.com/settings/devices, http://127.0.0.1:4290/health, ~/.ocw/service.env, src/app, " +
      `Bearer ${JWT} /etc/systemd/system/ocw-runtime.service`;
    const once = safeLine(line, HOME);
    expect(once).not.toContain("ocwd_SECRET");
    expect(once).not.toContain("/srv/repos");
    expect(once).not.toContain("/opt/a");
    expect(once).not.toContain(HOME);
    expect(once).toContain("~/src/app");
    expect(once).toContain("<outside home>");
    expect(once).toContain("https://ocw.example.com/settings/devices");
    expect(once).toContain("http://127.0.0.1:4290/health");
    expect(once).toContain("~/.ocw/service.env");
    expect(once).toContain(" src/app");
    expect(once).toContain("/etc/systemd/system/ocw-runtime.service");
    expect(once).not.toContain(JWT);
    expect(safeLine(once, HOME)).toBe(once);
  });
});

// ---------------------------------------------------------------- 07.13-06 (D-06, D-10, PD-18, Pitfall 4)

describe("doctor browser: what the Work Zone browser needs, with one fix line (07.13-06)", () => {
  const EXE = `${HOME}/.ocw/browsers/${CFT_VERSION}/chrome-headless-shell`;
  const installed: DoctorDeps["installedBrowser"] = async () => ({
    version: CFT_VERSION,
    platform: "linux64",
    dir: `${HOME}/.ocw/browsers/${CFT_VERSION}`,
    executable: EXE,
  });
  const on: DoctorDeps["browser"] = async () => ({ optIn: true, source: "config", sandbox: "on" });
  const container: DoctorDeps["browser"] = async () => ({
    optIn: true,
    source: "config",
    sandbox: "container",
  });
  const browserCheck = async (over: Partial<DoctorDeps>) => {
    const report = await runDoctor(deps(over));
    for (const out of [formatDoctorText(report), formatDoctorJson(report)]) {
      expect(out).not.toContain(`${HOME}/`);
    }
    return check(report, "browser");
  };

  it("off: ok, with the line that turns it on", async () => {
    expect(await browserCheck({})).toEqual({
      id: "browser",
      status: "ok",
      summary: "Browser: off on this device",
      fix: "To let Work Zone sessions use a browser here: `ocw-runtime browser on`",
    });
  });

  it("on and not installed: warn, it installs on first use (or now)", async () => {
    const c = await browserCheck({ browser: on });
    expect(c.status).toBe("warn");
    expect(c.summary).toContain("installs on first use");
    expect(c.fix).toBe("To fetch it now: `ocw-runtime browser install`");
  });

  it("installed with missing Linux libraries: fail with the apt line for this distribution", async () => {
    const c = await browserCheck({
      browser: on,
      installedBrowser: installed,
      missingLibraries: async () => ["libasound.so.2", "libnss3.so"],
    });
    expect(c.status).toBe("fail");
    expect(c.summary).toContain("libasound.so.2, libnss3.so");
    expect(c.fix).toBe("sudo apt-get install -y libasound2t64 libnss3");
    const debian = await browserCheck({
      browser: on,
      installedBrowser: installed,
      missingLibraries: async () => ["libasound.so.2", "libnss3.so"],
      osRelease: async () => ({ id: "debian", versionId: "12", idLike: [] }),
    });
    expect(debian.fix).toBe("sudo apt-get install -y libasound2 libnss3");
    const fedora = await browserCheck({
      browser: on,
      installedBrowser: installed,
      missingLibraries: async () => ["libnss3.so"],
      osRelease: async () => ({ id: "fedora", versionId: "41", idLike: [] }),
    });
    expect(fedora.status).toBe("fail");
    expect(fedora.fix).toBe("Install the packages that provide libnss3.so with your package manager");
  });

  it("Ubuntu's AppArmor user-namespace restriction: fail with the profile line, home-relative", async () => {
    const reader = async (path: string) =>
      path === "/proc/sys/kernel/apparmor_restrict_unprivileged_userns" ? "1\n" : null;
    const c = await browserCheck({
      browser: on,
      installedBrowser: installed,
      appArmorFix: (exe) => appArmorFixLine(exe, reader, HOME),
    });
    expect(c.status).toBe("fail");
    expect(c.summary).toContain("AppArmor");
    expect(c.fix).toContain(`"@{HOME}/.ocw/browsers/${CFT_VERSION}/chrome-headless-shell"`);
    expect(c.fix).toContain("sudo tee /etc/apparmor.d/ocw-chrome-headless-shell");
    expect(c.fix).toContain("sudo apparmor_parser -r /etc/apparmor.d/ocw-chrome-headless-shell");
  });

  it("sandbox container: fail outside a container, warn inside one (never an automatic fallback)", async () => {
    const outside = await browserCheck({ browser: container, installedBrowser: installed });
    expect(outside.status).toBe("fail");
    expect(outside.summary).toContain("not running in a container");
    expect(outside.fix).toContain("OCW_BROWSER_SANDBOX");
    const inside = await browserCheck({
      browser: container,
      installedBrowser: installed,
      inContainer: () => true,
      // The AppArmor restriction does not apply: Chromium's sandbox is off here.
      appArmorFix: async () => "printf … | sudo tee /etc/apparmor.d/ocw-chrome-headless-shell",
    });
    expect(inside.status).toBe("warn");
    expect(inside.summary).toContain("Chromium sandbox off inside this container");
  });

  it("everything fine: ok with the version; no pinned build for this machine: fail", async () => {
    expect(await browserCheck({ browser: on, installedBrowser: installed })).toEqual({
      id: "browser",
      status: "ok",
      summary: `Browser: on · Chrome for Testing ${CFT_VERSION}`,
      fix: null,
    });
    const unsupported = await browserCheck({ browser: on, browserPlatform: () => null });
    expect(unsupported.status).toBe("fail");
    expect(unsupported.summary).toContain("no Chrome for Testing build");
  });
});
